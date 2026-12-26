/**
 * D03：批量下载订阅适配器（Host 批次为准）。
 *
 * 本文件不再执行下载循环：选目录确认后调用 Host 创建批次，随后只做 1s 轮询与
 * 快照投影，保留原有快照形状让 DownloadDialog / TaskPane 少改。浏览器刷新或宿主
 * 重启后，通过 `refreshActiveBatch` 读取 Host 批次即可继续展示。
 */

import { useSyncExternalStore } from 'react'

import {
  cancelDownloadBatch,
  cancelTransfer,
  fetchDownloadBatch,
  fetchDownloadBatches,
  pauseDownloadBatch,
  resumeDownloadBatch,
  retryDownloadBatch,
  retryDownloadBatchItem,
  startDownloadBatch,
} from './api'
import type {
  DownloadBatch,
  DownloadBatchItem,
  DownloadBatchItemStatus,
  DownloadBatchStatus,
  PdfFailureReason,
} from '../search/types'
import type { BatchDownloadItem } from './DownloadDialog'
import type { PdfDownloadUi } from './pdfActions'

export interface BatchMeta {
  commandId?: string
  origin: 'panel' | 'model'
  scopeLabel?: string
  reason?: string
  /** 模型点名了保存目录时直接开跑；缺省则先停在选目录阶段。 */
  dir?: string
  /** 调用方已完成确认（如下载预演点「确认下载」），用默认目录直接开跑。 */
  autoStart?: boolean
}

export type BatchPhase = 'setup' | 'running'

export interface BatchDownloadSnapshot {
  readonly items: readonly BatchDownloadItem[]
  readonly meta: BatchMeta
  /** setup = 选目录待确认；running = 已开始（含已完成）。 */
  readonly phase: BatchPhase
  readonly open: boolean
  readonly running: boolean
  /** 弹窗占用中（选目录中或下载中），模型指令在此期间排队。 */
  readonly busy: boolean
  readonly cancelled: boolean
  readonly dir: string
  readonly defaultDir: string
  readonly downloads: Readonly<Record<string, PdfDownloadUi>>
  /** Host 批次关联与主机状态。 */
  readonly batchId?: string
  readonly batchStatus?: DownloadBatchStatus
  readonly pauseReason?: DownloadBatch['pauseReason']
  readonly reportId?: string
  readonly hostItems?: readonly DownloadBatchItem[]
  readonly hostBatch?: DownloadBatch
  readonly error?: string
}

export interface BatchDoneSummary {
  ok: number
  manual: number
  failed: number
  canceled: boolean
}

export interface RunHooks {
  /** 完成或取消时回调一次；弹窗 toast 与统计文案由调用方生成。 */
  onDone?(summary: BatchDoneSummary): void
  /** 单篇下载超时提示（保留给旧调用方，Host 批次由服务端控制超时）。 */
  timeoutError?: string
  /** 测试可注入更短轮询间隔；默认 1000ms。 */
  itemTimeoutMs?: number
  pollMs?: number
}

export const BATCH_CONCURRENCY = 5
export const BATCH_ITEM_TIMEOUT_MS = 5 * 60_000
const POLL_MS = 1000

const EMPTY_META: BatchMeta = { origin: 'panel' }
const EMPTY_SNAPSHOT: BatchDownloadSnapshot = {
  items: [],
  meta: EMPTY_META,
  phase: 'setup',
  open: false,
  running: false,
  busy: false,
  cancelled: false,
  dir: '',
  defaultDir: '',
  downloads: {},
}

const snapshots = new Map<string, BatchDownloadSnapshot>()
const pollTimers = new Map<string, ReturnType<typeof setTimeout>>()
const startSeq = new Map<string, number>()
const dialogOwners = new Map<string, string[]>()
const notified = new Set<string>()
const hooksByTask = new Map<string, RunHooks>()
let version = 0
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getVersion(): number {
  return version
}

function bump(): void {
  version += 1
  for (const listener of listeners) listener()
}

function update(taskId: string, patch: Partial<BatchDownloadSnapshot>): BatchDownloadSnapshot {
  const prev = snapshots.get(taskId) ?? EMPTY_SNAPSHOT
  const next = { ...prev, ...patch }
  next.busy = next.running || (next.open && next.phase === 'setup')
  snapshots.set(taskId, next)
  bump()
  return next
}

export function peekBatchDownload(taskId: string | null): BatchDownloadSnapshot {
  if (taskId === null) return EMPTY_SNAPSHOT
  return snapshots.get(taskId) ?? EMPTY_SNAPSHOT
}

export function useBatchDownload(taskId: string | null): BatchDownloadSnapshot {
  useSyncExternalStore(subscribe, getVersion, getVersion)
  return peekBatchDownload(taskId)
}

/** 同一 taskId 可能挂在多个任务 tab 里；只让最近挂载/激活的 tab 渲染下载弹窗，避免双层 DOM。 */
export function registerBatchDialogOwner(taskId: string, ownerId: string): () => void {
  const list = dialogOwners.get(taskId) ?? []
  const next = [...list.filter((id) => id !== ownerId), ownerId]
  dialogOwners.set(taskId, next)
  bump()
  return () => {
    const current = dialogOwners.get(taskId)
    if (current === undefined) return
    const remaining = current.filter((id) => id !== ownerId)
    if (remaining.length === 0) dialogOwners.delete(taskId)
    else dialogOwners.set(taskId, remaining)
    bump()
  }
}

export function isBatchDialogOwner(taskId: string | null, ownerId: string): boolean {
  if (taskId === null) return false
  const list = dialogOwners.get(taskId)
  if (list === undefined || list.length === 0) return true
  return list[list.length - 1] === ownerId
}

function uniqueEntries(entries: readonly BatchDownloadItem[]): BatchDownloadItem[] {
  const seen = new Set<string>()
  const out: BatchDownloadItem[] = []
  for (const entry of entries) {
    if (seen.has(entry.paperId)) continue
    seen.add(entry.paperId)
    out.push({ ...entry })
  }
  return out
}

function dirValue(dir: string | undefined, fallback: string): string | undefined {
  const value = (dir ?? fallback).trim()
  return value === '' ? undefined : value
}

/** 打开下载弹窗并进入选目录阶段（或按 meta 直接开跑）。 */
export function stageBatchDownload(
  taskId: string | null,
  entries: readonly BatchDownloadItem[],
  meta: BatchMeta,
  defaultDir: string,
  hooks?: RunHooks,
): void {
  if (taskId === null || entries.length === 0) return
  if (peekBatchDownload(taskId).running) {
    update(taskId, { open: true })
    return
  }
  const list = uniqueEntries(entries)
  if (list.length === 0) return
  if (hooks !== undefined) hooksByTask.set(taskId, hooks)
  stopPoll(taskId)
  startSeq.set(taskId, (startSeq.get(taskId) ?? 0) + 1)
  update(taskId, {
    items: list,
    meta: { ...meta },
    phase: 'setup',
    open: true,
    running: false,
    cancelled: false,
    dir: meta.dir ?? defaultDir,
    defaultDir,
    downloads: {},
    batchId: undefined,
    batchStatus: undefined,
    pauseReason: undefined,
    reportId: undefined,
    hostItems: undefined,
    hostBatch: undefined,
    error: undefined,
  })
  if (meta.dir !== undefined || meta.autoStart === true) {
    startHostBatch(taskId, dirValue(meta.dir, defaultDir), hooks)
  }
}

/** 用户在选目录弹窗点「开始下载」。 */
export function confirmBatchDownload(taskId: string | null, hooks?: RunHooks): void {
  const snap = peekBatchDownload(taskId)
  if (taskId === null || snap.phase !== 'setup' || snap.running || snap.items.length === 0) return
  startHostBatch(taskId, dirValue(undefined, snap.dir), hooks)
}

export function setBatchDir(taskId: string | null, dir: string): void {
  if (taskId === null) return
  if (peekBatchDownload(taskId).running) return
  update(taskId, { dir })
}

export function fillBatchItemTitles(taskId: string | null, titles: ReadonlyMap<string, string>): void {
  if (taskId === null || titles.size === 0) return
  const snap = peekBatchDownload(taskId)
  if (snap.items.length === 0) return
  let changed = false
  const items = snap.items.map((item) => {
    const title = titles.get(item.paperId)
    if (title === undefined || title === item.title) return item
    changed = true
    return { ...item, title }
  })
  if (changed) update(taskId, { items })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 创建 Host 批次并开始轮询；确认动作和模型自动开跑共用。 */
export function startHostBatch(
  taskId: string | null,
  dir?: string,
  hooks?: RunHooks,
): void {
  if (taskId === null) return
  const snap = peekBatchDownload(taskId)
  if (snap.running || snap.items.length === 0) return
  if (hooks !== undefined) hooksByTask.set(taskId, hooks)
  const useHooks = hooks ?? hooksByTask.get(taskId)
  const resolvedDir = dir ?? dirValue(undefined, snap.dir)
  stopPoll(taskId)
  const seq = (startSeq.get(taskId) ?? 0) + 1
  startSeq.set(taskId, seq)
  update(taskId, {
    phase: 'running',
    open: true,
    running: true,
    cancelled: false,
    batchId: undefined,
    batchStatus: undefined,
    pauseReason: undefined,
    reportId: undefined,
    hostItems: undefined,
    hostBatch: undefined,
    error: undefined,
  })
  void (async () => {
    try {
      const batch = await startDownloadBatch(taskId, {
        paperIds: snap.items.map((item) => item.paperId),
        ...(resolvedDir === undefined ? {} : { dir: resolvedDir }),
        ...(snap.meta.commandId === undefined ? {} : { commandId: snap.meta.commandId }),
        ...(snap.meta.scopeLabel === undefined ? {} : { scopeLabel: snap.meta.scopeLabel }),
        origin: snap.meta.origin,
      })
      if (startSeq.get(taskId) !== seq) {
        // 启动期间用户已取消或开启新批次：立即取消刚创建的 Host 批次。
        void cancelDownloadBatch(taskId, batch.id)
          .then((canceled) => {
            if (peekBatchDownload(taskId).batchId === undefined) applyBatch(taskId, canceled, useHooks)
          })
          .catch(() => undefined)
        return
      }
      applyBatch(taskId, batch, useHooks)
      if (batch.status === 'running' || batch.status === 'queued') schedulePoll(taskId, useHooks)
    } catch (error) {
      if (startSeq.get(taskId) !== seq) return
      update(taskId, { phase: 'setup', running: false, error: messageOf(error) })
    }
  })()
}

/** 手动拉取一次批次详情（测试与刷新按钮用）。 */
export async function pollBatch(taskId: string, hooks?: RunHooks): Promise<BatchDownloadSnapshot> {
  const snap = peekBatchDownload(taskId)
  if (snap.batchId === undefined) return snap
  try {
    const batch = await fetchDownloadBatch(taskId, snap.batchId)
    applyBatch(taskId, batch, hooks ?? hooksByTask.get(taskId))
  } catch {
    // 保留当前快照，下一轮轮询重试。
  }
  return peekBatchDownload(taskId)
}

/** 任务打开时恢复活动 / 中断批次的展示（不自动执行）。 */
export async function refreshActiveBatch(taskId: string, hooks?: RunHooks): Promise<void> {
  if (hooks !== undefined) hooksByTask.set(taskId, hooks)
  const existing = peekBatchDownload(taskId)
  if (existing.running) return
  try {
    const active = await fetchDownloadBatches(taskId, 'active')
    const summary = active[0]
    if (summary === undefined) return
    const batch = await fetchDownloadBatch(taskId, summary.id)
    applyBatch(taskId, batch, hooks ?? hooksByTask.get(taskId), { keepOpen: existing.open })
    if (batch.status === 'running' || batch.status === 'queued') schedulePoll(taskId, hooks ?? hooksByTask.get(taskId))
  } catch {
    // 宿主不可达时忽略，不影响面板。
  }
}

export function pauseBatchDownload(taskId: string | null): void {
  if (taskId === null) return
  const snap = peekBatchDownload(taskId)
  if (snap.batchId === undefined) return
  stopPoll(taskId)
  void pauseDownloadBatch(taskId, snap.batchId)
    .then((batch) => applyBatch(taskId, batch))
    .catch((error: unknown) => update(taskId, { error: messageOf(error) }))
}

export function resumeBatchDownload(taskId: string | null, hooks?: RunHooks): void {
  if (taskId === null) return
  const snap = peekBatchDownload(taskId)
  if (snap.batchId === undefined) return
  const useHooks = hooks ?? hooksByTask.get(taskId)
  void resumeDownloadBatch(taskId, snap.batchId)
    .then((batch) => {
      applyBatch(taskId, batch, useHooks)
      schedulePoll(taskId, useHooks)
    })
    .catch((error: unknown) => update(taskId, { error: messageOf(error) }))
}

export function retryRecoverableBatch(taskId: string | null, hooks?: RunHooks): void {
  if (taskId === null) return
  const snap = peekBatchDownload(taskId)
  if (snap.batchId === undefined) return
  const useHooks = hooks ?? hooksByTask.get(taskId)
  void retryDownloadBatch(taskId, snap.batchId)
    .then((result) => {
      applyBatch(taskId, result.batch, useHooks)
      if (result.batch.status === 'running') schedulePoll(taskId, useHooks)
    })
    .catch((error: unknown) => update(taskId, { error: messageOf(error) }))
}

export function retryBatchItem(taskId: string | null, paperId: string, hooks?: RunHooks): void {
  if (taskId === null) return
  const snap = peekBatchDownload(taskId)
  if (snap.batchId === undefined) return
  const useHooks = hooks ?? hooksByTask.get(taskId)
  void retryDownloadBatchItem(taskId, snap.batchId, paperId)
    .then((batch) => {
      applyBatch(taskId, batch, useHooks)
      if (batch.status === 'running') schedulePoll(taskId, useHooks)
    })
    .catch((error: unknown) => update(taskId, { error: messageOf(error) }))
}

export function cancelBatchDownload(taskId: string | null, hooks?: RunHooks): void {
  if (taskId === null) return
  const snap = peekBatchDownload(taskId)
  stopPoll(taskId)
  startSeq.set(taskId, (startSeq.get(taskId) ?? 0) + 1)
  if (snap.meta.commandId !== undefined) void cancelTransfer(snap.meta.commandId).catch(() => undefined)
  if (snap.batchId !== undefined) {
    void cancelDownloadBatch(taskId, snap.batchId)
      .then((batch) => applyBatch(taskId, batch, hooks ?? hooksByTask.get(taskId)))
      .catch(() => {
        // 取消失败（如批次刚好已结束）：以 Host 最新状态为准，避免界面卡在旧快照。
        void fetchDownloadBatch(taskId, snap.batchId as string)
          .then((batch) => applyBatch(taskId, batch, hooks ?? hooksByTask.get(taskId)))
          .catch(() => update(taskId, { running: false, error: '取消失败，请刷新后重试' }))
      })
    return
  }
  update(taskId, { cancelled: true, running: false })
}

export function closeBatchDownload(taskId: string | null): void {
  if (taskId === null) return
  const snap = peekBatchDownload(taskId)
  if (!snap.running && snap.phase === 'setup' && snap.meta.commandId !== undefined) {
    void cancelTransfer(snap.meta.commandId).catch(() => undefined)
  }
  update(taskId, { open: false })
}

/** 从批次条重新打开下载弹窗。 */
export function openBatchDownload(taskId: string | null): void {
  if (taskId === null) return
  if (peekBatchDownload(taskId).batchId === undefined) return
  update(taskId, { open: true })
}

/** 应用 Host 批次状态到快照；完成后至多触发一次 onDone。 */
function applyBatch(
  taskId: string,
  batch: DownloadBatch,
  hooks?: RunHooks,
  opts: { keepOpen?: boolean } = {},
): void {
  const downloads = downloadsOf(batch)
  const terminal =
    batch.status === 'completed' || batch.status === 'canceled' || batch.status === 'failed'
  update(taskId, {
    phase: 'running',
    ...(opts.keepOpen === undefined ? {} : { open: opts.keepOpen }),
    running: batch.status === 'running' || batch.status === 'queued',
    cancelled: batch.status === 'canceled',
    batchId: batch.id,
    batchStatus: batch.status,
    pauseReason: batch.pauseReason,
    reportId: batch.reportId,
    hostItems: batch.items,
    hostBatch: batch,
    downloads,
  })
  if (!terminal || notified.has(batch.id)) return
  notified.add(batch.id)
  stopPoll(taskId)
  const counts = countsOf(batch.items)
  hooks?.onDone?.({
    ok: counts.saved + counts['saved-unverified'],
    manual: counts['needs-permission'] + counts['web-only'] + counts.review,
    failed: counts.retryable + counts['not-found'],
    canceled: batch.status === 'canceled',
  })
}

function countsOf(items: readonly DownloadBatchItem[]): Record<DownloadBatchItemStatus, number> {
  const counts: Record<DownloadBatchItemStatus, number> = {
    pending: 0,
    downloading: 0,
    saved: 0,
    'saved-unverified': 0,
    'web-only': 0,
    'needs-permission': 0,
    retryable: 0,
    'not-found': 0,
    review: 0,
    canceled: 0,
  }
  for (const item of items) counts[item.status] += 1
  return counts
}

function downloadsOf(batch: DownloadBatch): Record<string, PdfDownloadUi> {
  const downloads: Record<string, PdfDownloadUi> = {}
  for (const item of batch.items) {
    if (item.status === 'downloading') {
      downloads[item.paperId] = { state: 'downloading' }
      continue
    }
    if (item.status === 'saved' || item.status === 'saved-unverified' || item.status === 'review') {
      downloads[item.paperId] = {
        state: 'downloaded',
        ...(item.file?.path === undefined ? {} : { path: item.file.path }),
      }
      continue
    }
    if (
      item.status === 'needs-permission' ||
      item.status === 'web-only' ||
      item.status === 'retryable' ||
      item.status === 'not-found'
    ) {
      downloads[item.paperId] = {
        state: 'failed',
        error: item.error ?? statusFallback(item.status),
        ...(pdfReasonOf(item) === undefined ? {} : { reason: pdfReasonOf(item) as PdfFailureReason }),
        ...(item.links === undefined ? {} : { links: item.links }),
      }
    }
  }
  return downloads
}

function pdfReasonOf(item: DownloadBatchItem): PdfFailureReason | undefined {
  switch (item.status) {
    case 'needs-permission':
      return item.reason === 'blocked' ? 'blocked' : 'paywalled'
    case 'web-only':
      return 'not-pdf'
    case 'not-found':
      return item.reason === 'not-pdf' ? 'not-pdf' : item.reason === 'no-candidate' ? 'no-candidate' : undefined
    case 'retryable':
      return item.reason === undefined || item.reason === 'auth' || item.reason === 'missing-file' ||
        item.reason === 'identity-conflict' || item.reason === 'unknown'
        ? 'failed'
        : item.reason
    default:
      return undefined
  }
}

function statusFallback(status: DownloadBatchItemStatus): string {
  switch (status) {
    case 'needs-permission':
      return '需要登录或机构权限'
    case 'web-only':
      return '仅有网页全文'
    case 'retryable':
      return '暂时失败，可重试'
    case 'not-found':
      return '未找到可后台下载的 PDF'
    default:
      return '下载失败'
  }
}

function schedulePoll(taskId: string, hooks?: RunHooks): void {
  stopPoll(taskId)
  const interval = Math.max(50, hooks?.pollMs ?? POLL_MS)
  const tick = (): void => {
    const snap = peekBatchDownload(taskId)
    if (snap.batchId === undefined || !snap.running) return
    const timer = setTimeout(() => {
      void pollBatch(taskId, hooks).then(() => {
        const latest = peekBatchDownload(taskId)
        if (latest.batchStatus === 'running' || latest.batchStatus === 'queued') tick()
      })
    }, interval)
    pollTimers.set(taskId, timer)
  }
  tick()
}

function stopPoll(taskId: string): void {
  const timer = pollTimers.get(taskId)
  if (timer !== undefined) {
    clearTimeout(timer)
    pollTimers.delete(taskId)
  }
}
