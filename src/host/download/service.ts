/**
 * D03 / D04：Host 下载批次服务。
 *
 * 批次先落盘再执行；暂停 / 取消中止在途请求，只重试可恢复项；重启只恢复
 * 任务清单与文件复核，不自动联网、不重放旧模型命令。单篇下载复用
 * `TaskService.downloadPdf`，通过进程内路径锁与单篇按钮互斥。
 */

import { access, mkdir, stat, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { randomUUID } from 'node:crypto'

import { SearchError } from '../../search/errors.js'
import { activeRoundOf } from '../tasks/rounds.js'
import { deriveFullTextStatus } from '../../search/fulltext.js'
import type {
  DownloadBatch,
  DownloadBatchItem,
  DownloadBatchItemStatus,
  DownloadBatchStatus,
  DownloadBatchSummary,
  DownloadScope,
  Paper,
  PdfDownloadResult,
  SearchTask,
} from '../../search/types.js'
import { hostCoolingMs } from '../pdf/throttle.js'
import { isValidPdfFile, readableFilename, resolvePdfRoot } from '../pdf/store.js'
import { resolveDownloadDir } from '../pdf/root.js'
import { countItems, DownloadBatchStore } from './store.js'

export const BATCH_MAX_ITEMS = 500
export const BATCH_CONCURRENCY = 5
const AUTO_RETRY_DELAY_MS = 1_000
const NOTIFY_THROTTLE_MS = 400

export interface BatchSnapshotInput {
  selectedIds?: string[]
  roundId?: string
  orderHash?: string
  recommendationBatchId?: string
  rankingSnapshotId?: string
}

export interface DownloadBatchStartInput {
  paperIds?: string[]
  scope?: DownloadScope
  snapshot?: BatchSnapshotInput
  dir?: string
  origin?: 'panel' | 'model'
  commandId?: string
  scopeLabel?: string
}

export interface DownloadBatchDeps {
  root: string
  getTask(taskId: string): Promise<SearchTask | undefined>
  downloadPaper(taskId: string, paperId: string, dir: string, signal: AbortSignal): Promise<PdfDownloadResult>
  notify(taskId: string): void
  onFinished?(batch: DownloadBatch): Promise<void>
}

export interface DownloadBatchRetryResult {
  batch: DownloadBatch
  enqueued: number
  skipped: { needsPermission: number; review: number; notFound: number }
}

interface Runtime {
  controller: AbortController
  workers: Promise<void>[]
}

let batchSeq = 0

export class DownloadBatchService {
  private readonly store: DownloadBatchStore
  private readonly batches = new Map<string, DownloadBatch>()
  private readonly runtimes = new Map<string, Runtime>()
  private readonly lastNotify = new Map<string, number>()
  private readonly deps: DownloadBatchDeps

  constructor(deps: DownloadBatchDeps) {
    this.deps = deps
    this.store = new DownloadBatchStore(deps.root)
  }

  async restore(): Promise<void> {
    await this.store.load()
    const active = this.store
      .list()
      .filter((summary) => ['queued', 'running', 'paused', 'interrupted'].includes(summary.status))
    for (const summary of active) {
      const batch = await this.store.loadBatch(summary.id)
      if (batch === null) continue
      let changed = false
      if (batch.status === 'queued' || batch.status === 'running') {
        batch.status = 'interrupted'
        batch.pauseReason = 'host-shutdown'
        changed = true
      }
      const task = await this.deps.getTask(batch.taskId)
      if (task === undefined) {
        await this.store.remove(batch.id)
        continue
      }
      const roundId = activeRoundOf(task)?.id ?? null
      if (batch.roundId !== roundId && batch.status !== 'completed' && batch.status !== 'canceled') {
        if (batch.status !== 'paused' || batch.pauseReason !== 'round-changed') {
          batch.status = 'paused'
          batch.pauseReason = 'round-changed'
          changed = true
        }
      }
      const writable = await dirWritable(batch.targetDir, false)
      if (!writable && batch.status !== 'completed' && batch.status !== 'canceled') {
        if (batch.status !== 'paused' || batch.pauseReason !== 'dir-unwritable') {
          batch.status = 'paused'
          batch.pauseReason = 'dir-unwritable'
          changed = true
        }
      }
      const byId = new Map(task.result.papers.map((paper) => [paper.paperId, paper]))
      for (const item of batch.items) {
        const paper = byId.get(item.paperId)
        if (item.file?.path !== undefined) {
          if (await isValidPdfFile(item.file.path)) {
            const derived = paper === undefined ? undefined : deriveFullTextStatus(paper, task.states[item.paperId])
            if (derived?.category === 'verified-file' && item.status !== 'saved') {
              item.status = 'saved'
              changed = true
            }
          } else {
            delete item.file
            item.status = 'pending'
            item.reason = 'missing-file'
            item.error = '文件已移走或损坏，可重下'
            item.retryable = true
            item.action = 'retry'
            changed = true
          }
          continue
        }
        if (['pending', 'downloading', 'saved', 'saved-unverified'].includes(item.status)) {
          if (item.status === 'downloading') {
            item.status = 'pending'
            changed = true
          }
          if (paper === undefined) continue
          const candidate = join(batch.targetDir, readableFilename(paper))
          if (await isValidPdfFile(candidate)) {
            const info = await stat(candidate).catch(() => null)
            const derived = deriveFullTextStatus(paper, task.states[item.paperId])
            item.file = {
              path: candidate,
              ...(info === null ? {} : { bytes: info.size }),
              savedAt: new Date().toISOString(),
            }
            item.status = derived.category === 'verified-file' ? 'saved' : 'saved-unverified'
            item.recovered = true
            item.retryable = false
            item.action = derived.category === 'verified-file' ? 'none' : 'reviewIdentity'
            delete item.error
            changed = true
          } else if (task.states[item.paperId]?.pdfEvidence?.file !== undefined) {
            item.status = 'retryable'
            item.retryable = true
            item.reason = 'missing-file'
            item.error = '文件已移走，可重下'
            item.action = 'retry'
            changed = true
          }
        }
      }
      if (changed) {
        batch.updatedAt = new Date().toISOString()
        await this.store.save(batch)
      }
      this.batches.set(batch.id, batch)
    }
    await this.store.prune()
  }

  async start(taskId: string, input: DownloadBatchStartInput): Promise<DownloadBatch> {
    const task = await this.deps.getTask(taskId)
    if (task === undefined) throw new SearchError('not_found', '任务不存在')
    const running = this.store
      .list(taskId)
      .find((summary) => summary.status === 'running' || summary.status === 'queued')
    if (running !== undefined) {
      throw new SearchError('conflict', '已有下载批次在进行，请等待完成或先取消')
    }
    const rawIds = input.paperIds ?? input.snapshot?.selectedIds ?? []
    const seen = new Set<string>()
    const ids: string[] = []
    for (const raw of rawIds) {
      const id = raw.trim()
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
    const byId = new Map(task.result.papers.map((paper) => [paper.paperId, paper]))
    const validIds = ids.filter((id) => byId.has(id))
    if (validIds.length === 0) throw new SearchError('bad_request', '没有可下载的文献')
    if (validIds.length > BATCH_MAX_ITEMS) {
      throw new SearchError('bad_request', `单批最多 ${BATCH_MAX_ITEMS} 篇，请分批下载`)
    }
    const rawDir = input.dir?.trim() ?? ''
    let targetDir: string
    if (rawDir !== '') {
      const resolved = resolveDownloadDir(rawDir)
      if (resolved === null) {
        throw new SearchError('bad_request', '下载目录必须是绝对路径（可用 ~ 表示主目录）')
      }
      targetDir = resolved
    } else {
      targetDir = resolvePdfRoot(task.workspace)
    }
    if (!(await dirWritable(targetDir, true))) {
      throw new SearchError('bad_request', '目标目录不可写或无法创建，请重新选择目录')
    }
    const now = new Date().toISOString()
    const items: DownloadBatchItem[] = validIds.map((id) => {
      const paper = byId.get(id) as Paper
      const meta = [paper.venue, paper.year === null ? '' : String(paper.year)]
        .filter((part) => part !== '')
        .join(' · ')
      return {
        paperId: id,
        title: paper.title,
        source: paper.hitSources[0]?.source ?? paper.source ?? 'ris',
        ...(meta === '' ? {} : { meta }),
        status: 'pending',
        attempts: 0,
      }
    })
    const batch: DownloadBatch = {
      id: `db_${Date.now()}_${++batchSeq}_${randomUUID().slice(0, 6)}`,
      taskId,
      roundId: activeRoundOf(task)?.id ?? null,
      origin: input.origin ?? 'panel',
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      scopeLabel: input.scopeLabel ?? `共 ${items.length} 篇`,
      scope: input.scope ?? 'selected',
      targetDir,
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      total: items.length,
      concurrency: BATCH_CONCURRENCY,
      items,
      ...(input.snapshot === undefined
        ? {}
        : {
            snapshot: {
              ...(input.snapshot.roundId === undefined ? {} : { roundId: input.snapshot.roundId }),
              ...(input.snapshot.orderHash === undefined ? {} : { orderHash: input.snapshot.orderHash }),
              ...(input.snapshot.recommendationBatchId === undefined
                ? {}
                : { recommendationBatchId: input.snapshot.recommendationBatchId }),
              ...(input.snapshot.rankingSnapshotId === undefined
                ? {}
                : { rankingSnapshotId: input.snapshot.rankingSnapshotId }),
            },
          }),
    }
    await this.store.save(batch)
    batch.status = 'running'
    batch.updatedAt = new Date().toISOString()
    await this.store.save(batch)
    this.batches.set(batch.id, batch)
    this.launch(batch)
    this.notify(taskId, true)
    return withCounts(batch)
  }

  async list(taskId: string, status: 'active' | 'all' = 'all'): Promise<DownloadBatchSummary[]> {
    const all = this.store.list(taskId)
    const filtered =
      status === 'active'
        ? all.filter((summary) => ['queued', 'running', 'paused', 'interrupted'].includes(summary.status))
        : all
    return filtered.slice(0, 10)
  }

  async get(taskId: string, batchId: string): Promise<DownloadBatch> {
    return withCounts(await this.require(taskId, batchId))
  }

  async pause(taskId: string, batchId: string, reason: DownloadBatch['pauseReason'] = 'user'): Promise<DownloadBatch> {
    const batch = await this.require(taskId, batchId)
    if (batch.status !== 'running' && batch.status !== 'queued') {
      throw new SearchError('conflict', '只有进行中的批次可以暂停')
    }
    batch.status = 'paused'
    batch.pauseReason = reason
    batch.updatedAt = new Date().toISOString()
    this.abortRuntime(batch, 'pending')
    await this.store.save(batch)
    this.notify(taskId, true)
    return withCounts(batch)
  }

  async resume(taskId: string, batchId: string): Promise<DownloadBatch> {
    const batch = await this.require(taskId, batchId)
    if (batch.status !== 'paused' && batch.status !== 'interrupted') {
      throw new SearchError('conflict', '只有已暂停或中断的批次可以继续')
    }
    const task = await this.deps.getTask(taskId)
    if (task === undefined) throw new SearchError('not_found', '任务已删除')
    const roundId = activeRoundOf(task)?.id ?? null
    if (batch.roundId !== roundId) {
      batch.pauseReason = 'round-changed'
      batch.updatedAt = new Date().toISOString()
      await this.store.save(batch)
      throw new SearchError('conflict', '轮次已切换，请重新发起下载')
    }
    if (!(await dirWritable(batch.targetDir, false))) {
      batch.pauseReason = 'dir-unwritable'
      batch.updatedAt = new Date().toISOString()
      await this.store.save(batch)
      throw new SearchError('conflict', '目标目录不可写，请重新选择目录新建批次')
    }
    batch.status = 'running'
    delete batch.pauseReason
    delete batch.finishedAt
    batch.updatedAt = new Date().toISOString()
    for (const item of batch.items) {
      if (item.status === 'canceled') continue
      if (item.status === 'downloading') item.status = 'pending'
    }
    await this.store.save(batch)
    this.batches.set(batch.id, batch)
    this.launch(batch)
    this.notify(taskId, true)
    return withCounts(batch)
  }

  async cancel(taskId: string, batchId: string): Promise<DownloadBatch> {
    const batch = await this.require(taskId, batchId)
    // 已结束的批次再取消视为幂等成功，让客户端拿到最终状态，而不是卡在旧快照。
    if (batch.status === 'completed' || batch.status === 'canceled') return withCounts(batch)
    batch.status = 'canceled'
    delete batch.pauseReason
    batch.updatedAt = new Date().toISOString()
    batch.finishedAt = batch.updatedAt
    this.abortRuntime(batch, 'canceled')
    for (const item of batch.items) {
      if (item.status === 'pending' || item.status === 'downloading') item.status = 'canceled'
    }
    await this.store.save(batch)
    this.notify(taskId, true)
    await this.finish(batch)
    return withCounts(batch)
  }

  async retry(taskId: string, batchId: string): Promise<DownloadBatchRetryResult> {
    const batch = await this.require(taskId, batchId)
    const skipped = { needsPermission: 0, review: 0, notFound: 0 }
    if (batch.status === 'running' || batch.status === 'queued') {
      return { batch: withCounts(batch), enqueued: 0, skipped }
    }
    const now = Date.now()
    let enqueued = 0
    for (const item of batch.items) {
      if (
        item.status === 'retryable' &&
        item.retryable === true &&
        (item.nextRetryAt === undefined || Date.parse(item.nextRetryAt) <= now)
      ) {
        item.status = 'pending'
        delete item.nextRetryAt
        delete item.error
        enqueued += 1
      } else if (item.status === 'needs-permission') {
        skipped.needsPermission += 1
      } else if (item.status === 'review' || item.status === 'saved-unverified') {
        skipped.review += 1
      } else if (item.status === 'not-found' || item.status === 'web-only') {
        skipped.notFound += 1
      }
    }
    if (enqueued > 0) {
      batch.status = 'running'
      delete batch.finishedAt
      delete batch.pauseReason
      batch.updatedAt = new Date().toISOString()
      await this.store.save(batch)
      this.batches.set(batch.id, batch)
      this.launch(batch)
      this.notify(taskId, true)
    }
    return { batch: withCounts(batch), enqueued, skipped }
  }

  async retryItem(taskId: string, batchId: string, paperId: string): Promise<DownloadBatch> {
    const batch = await this.require(taskId, batchId)
    const item = batch.items.find((entry) => entry.paperId === paperId)
    if (item === undefined) throw new SearchError('not_found', '批次里没有这篇文献')
    if (item.status === 'pending' || item.status === 'downloading') {
      return withCounts(batch)
    }
    if (item.status === 'needs-permission') {
      throw new SearchError('conflict', '该项需要登录或机构权限，不能自动重试')
    }
    if (item.status === 'review' || item.status === 'saved-unverified') {
      throw new SearchError('conflict', '该项身份待核对，请先核对文件')
    }
    if (item.status === 'saved') {
      throw new SearchError('conflict', '该项已保存，无需重试')
    }
    if (item.status === 'not-found' || item.status === 'web-only') {
      throw new SearchError('conflict', '未找到可自动重试的候选')
    }
    if (item.status !== 'retryable' || item.retryable !== true) {
      throw new SearchError('conflict', '该项当前不可重试')
    }
    if (item.nextRetryAt !== undefined && Date.parse(item.nextRetryAt) > Date.now()) {
      const seconds = Math.max(1, Math.ceil((Date.parse(item.nextRetryAt) - Date.now()) / 1000))
      throw new SearchError('conflict', `该域名限流冷却中，约 ${seconds} 秒后可重试`)
    }
    item.status = 'pending'
    delete item.nextRetryAt
    delete item.error
    batch.updatedAt = new Date().toISOString()
    if (batch.status !== 'running' && batch.status !== 'queued') {
      batch.status = 'running'
      delete batch.finishedAt
      delete batch.pauseReason
      await this.store.save(batch)
      this.batches.set(batch.id, batch)
      this.launch(batch)
    } else {
      await this.store.save(batch)
    }
    this.notify(taskId, true)
    return withCounts(batch)
  }

  async removeTask(taskId: string): Promise<void> {
    for (const [id, batch] of this.batches) {
      if (batch.taskId !== taskId) continue
      this.abortRuntime(batch, 'canceled')
      this.batches.delete(id)
    }
    await this.store.removeTask(taskId)
  }

  dispose(): void {
    for (const batch of this.batches.values()) {
      if (batch.status === 'running' || batch.status === 'queued') {
        batch.status = 'interrupted'
        batch.pauseReason = 'host-shutdown'
        this.abortRuntime(batch, 'pending')
        void this.store.save(batch).catch(() => undefined)
      }
    }
  }

  private launch(batch: DownloadBatch): void {
    if (this.runtimes.has(batch.id)) return
    const controller = new AbortController()
    const runtime: Runtime = { controller, workers: [] }
    this.runtimes.set(batch.id, runtime)
    const loop = async (): Promise<void> => {
      const concurrency = Math.max(1, Math.min(batch.concurrency || BATCH_CONCURRENCY, batch.items.length))
      runtime.workers = Array.from({ length: concurrency }, () => this.worker(batch, runtime))
      try {
        await Promise.all(runtime.workers)
      } finally {
        if (this.runtimes.get(batch.id) === runtime) this.runtimes.delete(batch.id)
      }
      if (batch.status !== 'running') return
      const hasPending = batch.items.some((item) => item.status === 'pending' || item.status === 'downloading')
      if (hasPending) return
      batch.status = 'completed'
      batch.finishedAt = new Date().toISOString()
      batch.updatedAt = batch.finishedAt
      delete batch.pauseReason
      await this.store.save(batch)
      this.notify(batch.taskId, true)
      await this.finish(batch)
    }
    void loop().catch((error: unknown) => {
      console.warn('[dsh-plugin-litsearch] 下载批次循环异常：', error)
    })
  }

  private async worker(batch: DownloadBatch, runtime: Runtime): Promise<void> {
    for (;;) {
      if (runtime.controller.signal.aborted || batch.status !== 'running') return
      const pick = pickPending(batch)
      if (pick === 'none') return
      if (pick === 'wait') {
        await sleep(250, runtime.controller.signal)
        continue
      }
      await this.processItem(batch, pick, runtime)
    }
  }

  private async processItem(
    batch: DownloadBatch,
    item: DownloadBatchItem,
    runtime: Runtime,
  ): Promise<void> {
    if (item.status !== 'pending') return
    item.status = 'downloading'
    item.attempts += 1
    item.lastAttemptAt = new Date().toISOString()
    delete item.error
    delete item.nextRetryAt
    batch.updatedAt = new Date().toISOString()
    await this.store.save(batch)
    let result: PdfDownloadResult | undefined
    let thrown: unknown
    try {
      result = await this.deps.downloadPaper(batch.taskId, item.paperId, batch.targetDir, runtime.controller.signal)
    } catch (error) {
      thrown = error
    }
    if (runtime.controller.signal.aborted) {
      if (item.status === 'downloading') {
        item.status = batch.status === 'canceled' ? 'canceled' : 'pending'
      }
      await this.store.save(batch)
      return
    }
    if (result === undefined) {
      const message = thrown instanceof Error ? thrown.message : String(thrown)
      item.status = 'retryable'
      item.retryable = true
      item.reason = 'failed'
      item.error = message
      item.action = 'retry'
    } else {
      applyResult(batch, item, result)
    }
    batch.updatedAt = new Date().toISOString()
    await this.store.save(batch)
    this.notify(batch.taskId, false)
    // 批次层最多自动重试 1 次（1s 退避）；之后由用户点击「只重试可恢复项」。
    if (
      item.status === 'retryable' &&
      item.retryable === true &&
      item.attempts === 1 &&
      batch.status === 'running' &&
      !runtime.controller.signal.aborted
    ) {
      item.status = 'pending'
      item.nextRetryAt = new Date(Date.now() + AUTO_RETRY_DELAY_MS).toISOString()
      await this.store.save(batch)
    }
  }

  private abortRuntime(batch: DownloadBatch, mode: 'pending' | 'canceled'): void {
    const runtime = this.runtimes.get(batch.id)
    if (runtime !== undefined) {
      runtime.controller.abort()
      this.runtimes.delete(batch.id)
    }
    for (const item of batch.items) {
      if (item.status === 'downloading') {
        item.status = mode === 'canceled' ? 'canceled' : 'pending'
      } else if (mode === 'canceled' && item.status === 'pending') {
        item.status = 'canceled'
      }
    }
  }

  private async finish(batch: DownloadBatch): Promise<void> {
    if (this.deps.onFinished === undefined) return
    try {
      await this.deps.onFinished(batch)
    } catch (error) {
      console.warn('[dsh-plugin-litsearch] 批次收尾生成报告失败：', error)
    }
  }

  private async require(taskId: string, batchId: string): Promise<DownloadBatch> {
    let batch = this.batches.get(batchId)
    if (batch === undefined) {
      const loaded = await this.store.loadBatch(batchId)
      if (loaded !== null) {
        batch = loaded
        this.batches.set(loaded.id, loaded)
      }
    }
    if (batch === undefined || batch.taskId !== taskId) {
      throw new SearchError('not_found', '下载批次不存在')
    }
    return batch
  }

  private notify(taskId: string, force: boolean): void {
    const now = Date.now()
    const last = this.lastNotify.get(taskId) ?? 0
    if (!force && now - last < NOTIFY_THROTTLE_MS) return
    this.lastNotify.set(taskId, now)
    try {
      this.deps.notify(taskId)
    } catch {
      // 事件发布失败不影响批次执行。
    }
  }

  /** 供 TaskService 在创建缺失报告后回填批次关联。 */
  async attachReport(batchId: string, reportId: string): Promise<void> {
    const batch = this.batches.get(batchId) ?? (await this.store.loadBatch(batchId))
    if (batch === null || batch === undefined) return
    batch.reportId = reportId
    this.batches.set(batch.id, batch)
    await this.store.save(batch)
  }

  async loadBatch(batchId: string): Promise<DownloadBatch | null> {
    return this.batches.get(batchId) ?? this.store.loadBatch(batchId)
  }

  async findByCommand(taskId: string, commandId: string): Promise<DownloadBatch | null> {
    const summary = this.store.list(taskId).find((entry) => entry.commandId === commandId)
    if (summary === undefined) return null
    return this.loadBatch(summary.id)
  }

  /** 供测试 / 服务读取落盘批次。 */
  get storeHandle(): DownloadBatchStore {
    return this.store
  }
}

function pickPending(batch: DownloadBatch): DownloadBatchItem | 'wait' | 'none' {
  const now = Date.now()
  let waiting = false
  for (const item of batch.items) {
    if (item.status !== 'pending') continue
    if (item.nextRetryAt !== undefined && Date.parse(item.nextRetryAt) > now) {
      waiting = true
      continue
    }
    return item
  }
  return waiting ? 'wait' : 'none'
}

function applyResult(batch: DownloadBatch, item: DownloadBatchItem, result: PdfDownloadResult): void {
  const now = new Date().toISOString()
  if (result.links !== undefined && result.links.length > 0) {
    item.links = result.links.slice(0, 3).map((link) => ({ ...link }))
  }
  if (result.channels !== undefined) {
    item.channels = result.channels.slice(-8).map((channel) => ({ ...channel }))
  }
  if (result.status === 'downloaded') {
    const identity = result.evidence?.identity?.state
    if (identity === 'conflict') {
      item.status = 'review'
      item.retryable = false
      item.reason = 'identity-conflict'
      item.action = 'reviewIdentity'
      item.error = result.error ?? '正文 DOI 与记录不一致，需核对文件'
      return
    }
    item.status = identity === 'matched' ? 'saved' : 'saved-unverified'
    item.retryable = false
    item.action = identity === 'matched' ? 'none' : 'reviewIdentity'
    if (result.path !== undefined) {
      item.file = {
        path: result.path,
        ...(result.bytes > 0 ? { bytes: result.bytes } : {}),
        savedAt: now,
      }
    }
    delete item.error
    delete item.reason
    delete item.nextRetryAt
    return
  }
  item.error = result.error ?? '下载失败'
  const kind = result.status
  const reason = result.reason
  if (kind === 'html-only') {
    item.status = 'web-only'
    item.retryable = false
    item.reason = 'not-pdf'
    item.action = 'openOriginal'
    return
  }
  if (kind === 'paywalled' || kind === 'blocked' || reason === 'paywalled' || reason === 'blocked') {
    item.status = 'needs-permission'
    item.retryable = false
    item.reason = kind === 'blocked' || reason === 'blocked' ? 'blocked' : 'paywalled'
    item.action = 'openOriginal'
    return
  }
  if (reason === 'not-pdf') {
    item.status = 'not-found'
    item.retryable = false
    item.reason = 'not-pdf'
    item.action = 'openOriginal'
    return
  }
  if (reason === 'no-candidate') {
    item.status = 'not-found'
    item.retryable = false
    item.reason = 'no-candidate'
    item.action = 'associateLocal'
    return
  }
  item.status = 'retryable'
  item.retryable = true
  item.reason = reason ?? 'failed'
  item.action = 'retry'
  let cooling = 0
  for (const attempt of result.attempts ?? []) {
    const ms = hostCoolingMs(attempt.host)
    if (ms > cooling) cooling = ms
  }
  if (cooling > 0) {
    item.nextRetryAt = new Date(Date.now() + cooling).toISOString()
  } else {
    delete item.nextRetryAt
  }
  if (batch.status !== 'running') {
    // 仅占位，保持类型稳定。
  }
}

function withCounts(batch: DownloadBatch): DownloadBatch {
  return { ...batch, counts: countItems(batch) }
}

export function itemStatusLabel(status: DownloadBatchItemStatus): string {
  return status
}

export function batchTerminal(status: DownloadBatchStatus): boolean {
  return status === 'completed' || status === 'canceled' || status === 'failed'
}

async function dirWritable(dir: string, create: boolean): Promise<boolean> {
  try {
    if (create) await mkdir(dir, { recursive: true })
    const info = await stat(dir)
    if (!info.isDirectory()) return false
    await access(dir, 2) // W_OK
    if (create) {
      const probe = join(dir, `.write-test-${process.pid}-${Date.now()}`)
      try {
        await writeFile(probe, 'ok', 'utf8')
      } finally {
        await rm(probe, { force: true }).catch(() => undefined)
      }
    }
    return true
  } catch {
    return false
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
