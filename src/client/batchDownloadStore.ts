/**
 * 批量下载执行器与状态存储（模块级、按 taskId 隔离）。
 *
 * 为什么不放在 TaskPane 组件 state 里：
 * 下载循环往往持续数分钟，期间标签页切换、原位替换或宿主重挂载都会卸载
 * TaskPane。一旦执行器和 UI 状态跟着组件销毁，就会留下无人接管的孤儿循环，
 * 而重新打开的弹窗退回「开始下载」、把正在下的篇目显示成未下载。
 * 这里让循环和进度脱离组件生命周期；同一 taskId 全局只跑一批，组件只订阅快照。
 */

import { useSyncExternalStore } from 'react'

import { cancelTransfer, downloadPaperPdf } from './api'
import { isManualPdfFailure } from '../search/types'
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
  /** 单篇下载超时提示（由调用方按当前语言传入）。 */
  timeoutError?: string
  /** 测试可注入更短的超时；默认 BATCH_ITEM_TIMEOUT_MS。 */
  itemTimeoutMs?: number
}

export const BATCH_CONCURRENCY = 5
/** 单篇从发起到响应的最长等待；超时只结束前端等待，Host 侧已完成的落盘仍会随后同步过来。 */
export const BATCH_ITEM_TIMEOUT_MS = 5 * 60_000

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
const controllers = new Map<string, { controller: AbortController; runId: number }>()
let runSeq = 0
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

/** 去重并保留顺序，避免同一篇在同一批里重复下载或重复计数。 */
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

/**
 * 打开下载弹窗并进入选目录阶段（或按 meta 直接开跑）。
 * 若该任务已有批次在跑，只把弹窗叫回来，不替换清单、不重置进度。
 */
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
  })
  if (meta.dir !== undefined || meta.autoStart === true) {
    runBatch(taskId, dirValue(meta.dir, defaultDir), hooks)
  }
}

function dirValue(dir: string | undefined, fallback: string): string | undefined {
  const value = (dir ?? fallback).trim()
  return value === '' ? undefined : value
}

/** 用户在选目录弹窗点「开始下载」。 */
export function confirmBatchDownload(taskId: string | null, hooks?: RunHooks): void {
  const snap = peekBatchDownload(taskId)
  if (taskId === null || snap.phase !== 'setup' || snap.running || snap.items.length === 0) return
  runBatch(taskId, dirValue(undefined, snap.dir), hooks)
}

export function setBatchDir(taskId: string | null, dir: string): void {
  if (taskId === null) return
  if (peekBatchDownload(taskId).running) return
  update(taskId, { dir })
}

/** 跨页选中项异步补到标题后回填清单；只改标题，不影响下载状态。 */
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

export function cancelBatchDownload(taskId: string | null): void {
  if (taskId === null) return
  const active = controllers.get(taskId)
  active?.controller.abort()
  const snap = peekBatchDownload(taskId)
  if (snap.meta.commandId !== undefined) void cancelTransfer(snap.meta.commandId).catch(() => undefined)
  update(taskId, { cancelled: true })
}

/** 关闭弹窗只隐藏界面：下载中后台继续跑完；选目录阶段释放占用让模型队列继续。 */
export function closeBatchDownload(taskId: string | null): void {
  if (taskId === null) return
  const snap = peekBatchDownload(taskId)
  if (!snap.running && snap.phase === 'setup' && snap.meta.commandId !== undefined) {
    void cancelTransfer(snap.meta.commandId).catch(() => undefined)
  }
  update(taskId, { open: false })
}

/** 从错误对象提取可读消息（与 TaskPane 的 messageOf 保持一致）。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function downloadOne(
  taskId: string,
  paperId: string,
  dir: string | undefined,
  outerSignal: AbortSignal,
  commandId: string | undefined,
  timeoutMs: number,
  timeoutError: string,
): Promise<
  | { kind: 'result'; result: Awaited<ReturnType<typeof downloadPaperPdf>> }
  | { kind: 'timeout'; error: string }
  | { kind: 'aborted' }
> {
  const linked = new AbortController()
  let timedOut = false
  const onOuterAbort = (): void => linked.abort()
  if (outerSignal.aborted) linked.abort()
  else outerSignal.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    linked.abort()
  }, timeoutMs)
  try {
    const result = await downloadPaperPdf(taskId, paperId, dir, linked.signal, commandId)
    return { kind: 'result', result }
  } catch (error: unknown) {
    if (outerSignal.aborted) return { kind: 'aborted' }
    if (timedOut) return { kind: 'timeout', error: timeoutError }
    return { kind: 'timeout', error: messageOf(error) }
  } finally {
    clearTimeout(timer)
    outerSignal.removeEventListener('abort', onOuterAbort)
  }
}

function runBatch(taskId: string, dir: string | undefined, hooks?: RunHooks): void {
  const snap = peekBatchDownload(taskId)
  const entries = snap.items
  if (entries.length === 0 || snap.running) return

  const controller = new AbortController()
  const runId = ++runSeq
  controllers.set(taskId, { controller, runId })
  const isCurrent = (): boolean => controllers.get(taskId)?.runId === runId

  update(taskId, {
    phase: 'running',
    open: true,
    running: true,
    cancelled: false,
    dir: dir ?? '',
    downloads: {},
  })

  const timeoutError = hooks?.timeoutError ?? '下载请求超时，已跳过本篇，可稍后重试'
  const timeoutMs = Math.max(100, hooks?.itemTimeoutMs ?? BATCH_ITEM_TIMEOUT_MS)

  const setItem = (paperId: string, value: PdfDownloadUi | undefined): void => {
    if (!isCurrent()) return
    const prev = snapshots.get(taskId)?.downloads ?? {}
    const next = { ...prev }
    if (value === undefined) delete next[paperId]
    else next[paperId] = value
    update(taskId, { downloads: next })
  }

  let ok = 0
  let manualCount = 0
  let failedCount = 0
  let cursor = 0

  const runOne = async (paperId: string): Promise<void> => {
    setItem(paperId, { state: 'downloading' })
    const outcome = await downloadOne(
      taskId,
      paperId,
      dir,
      controller.signal,
      snap.meta.commandId,
      timeoutMs,
      timeoutError,
    )
    if (outcome.kind === 'aborted') {
      // 被取消的篇不算失败，回到待下载状态。
      setItem(paperId, undefined)
      return
    }
    if (outcome.kind === 'timeout') {
      failedCount += 1
      setItem(paperId, { state: 'failed', error: outcome.error ?? timeoutError })
      return
    }
    const { result } = outcome
    if (result.status === 'downloaded') {
      ok += 1
      setItem(paperId, {
        state: 'downloaded',
        ...(result.path === undefined ? {} : { path: result.path }),
        ...(result.skipped === true ? { skipped: true } : {}),
      })
    } else {
      if (isManualPdfFailure(result.reason)) manualCount += 1
      else failedCount += 1
      setItem(paperId, {
        state: 'failed',
        error: result.error ?? result.status,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      })
    }
  }

  const worker = async (): Promise<void> => {
    while (cursor < entries.length) {
      if (controller.signal.aborted) return
      const entry = entries[cursor]
      cursor += 1
      if (entry !== undefined) await runOne(entry.paperId)
    }
  }

  void (async () => {
    try {
      await Promise.all(
        Array.from({ length: Math.min(BATCH_CONCURRENCY, entries.length) }, () => worker()),
      )
    } finally {
      if (isCurrent()) update(taskId, { running: false })
    }
    if (isCurrent()) {
      controllers.delete(taskId)
      hooks?.onDone?.({
        ok,
        manual: manualCount,
        failed: failedCount,
        canceled: controller.signal.aborted,
      })
    }
  })().catch(() => {
    // 兜底防未处理拒绝：确保锁一定释放。
    if (isCurrent()) {
      controllers.delete(taskId)
      update(taskId, { running: false })
    }
  })
}
