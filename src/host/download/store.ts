/**
 * 批次与缺失报告的独立持久化：`<storageRoot>/download-batches/` 与 `<storageRoot>/missing-reports/`。
 *
 * 与任务文件分离，不因单篇下载导致 `task.rev` 递增就重写整批；写盘全部串行、
 * 临时文件 + rename 原子替换。
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { MissingFullTextReport } from '../../search/fulltext.js'
import type { DownloadBatch, DownloadBatchItemStatus, DownloadBatchSummary } from '../../search/types.js'
import { storageRoot } from '../paths.js'

const INDEX_VERSION = 1

interface BatchIndex {
  version: number
  batches: DownloadBatchSummary[]
}

interface ReportIndexEntry {
  id: string
  taskId: string
  batchId?: string
  scope: MissingFullTextReport['scope']
  createdAt: string
  denominator: number
  confirmedAtCreation: number
}

interface ReportIndex {
  version: number
  reports: ReportIndexEntry[]
}

export class DownloadBatchStore {
  readonly root: string
  private readonly dir: string
  private readonly indexFile: string
  private readonly summaries = new Map<string, DownloadBatchSummary>()
  private chain: Promise<void> = Promise.resolve()

  constructor(root = storageRoot()) {
    this.root = root
    this.dir = join(root, 'download-batches')
    this.indexFile = join(this.dir, 'index.json')
  }

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    try {
      const parsed = JSON.parse(await readFile(this.indexFile, 'utf8')) as Partial<BatchIndex>
      if (Array.isArray(parsed.batches)) {
        for (const summary of parsed.batches) {
          if (typeof summary?.id === 'string' && typeof summary.taskId === 'string') {
            this.summaries.set(summary.id, summary)
          }
        }
      }
    } catch {
      // 索引缺失 / 损坏：按批次文件重建。
      const names = await readdir(this.dir).catch(() => [] as string[])
      for (const name of names) {
        if (!name.endsWith('.json') || name === 'index.json') continue
        const batch = await this.readFile(join(this.dir, name))
        if (batch !== null) this.summaries.set(batch.id, summarize(batch))
      }
      await this.writeIndex().catch(() => undefined)
    }
  }

  list(taskId?: string): DownloadBatchSummary[] {
    const all = [...this.summaries.values()]
    return all
      .filter((summary) => taskId === undefined || summary.taskId === taskId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  summary(id: string): DownloadBatchSummary | undefined {
    return this.summaries.get(id)
  }

  async loadBatch(id: string): Promise<DownloadBatch | null> {
    const batch = await this.readFile(this.batchFile(id))
    if (batch === null) return null
    if (batch.id !== id) return null
    return batch
  }

  async save(batch: DownloadBatch): Promise<void> {
    this.summaries.set(batch.id, summarize(batch))
    await this.enqueue(async () => {
      await mkdir(this.dir, { recursive: true })
      await atomicWrite(this.batchFile(batch.id), JSON.stringify(batch, null, 2))
      await this.writeIndex()
    })
  }

  async remove(id: string): Promise<void> {
    this.summaries.delete(id)
    await this.enqueue(async () => {
      await rm(this.batchFile(id), { force: true })
      await this.writeIndex()
    })
  }

  async removeTask(taskId: string): Promise<void> {
    const ids = this.list(taskId).map((summary) => summary.id)
    for (const id of ids) await this.remove(id)
  }

  /** 保留策略：每任务最近 perTask 个、全局最近 total 个。 */
  async prune(perTask = 10, total = 50): Promise<void> {
    const all = this.list()
    const keptPerTask = new Map<string, number>()
    const keep = new Set<string>()
    for (const summary of all) {
      if (summary.status === 'running' || summary.status === 'queued') {
        keep.add(summary.id)
        continue
      }
      const count = keptPerTask.get(summary.taskId) ?? 0
      if (count >= perTask || keep.size >= total) continue
      keptPerTask.set(summary.taskId, count + 1)
      keep.add(summary.id)
    }
    for (const summary of all) {
      if (!keep.has(summary.id)) await this.remove(summary.id)
    }
  }

  flush(): Promise<void> {
    return this.chain
  }

  private batchFile(id: string): string {
    return join(this.dir, `${id}.json`)
  }

  private async readFile(path: string): Promise<DownloadBatch | null> {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as DownloadBatch
      if (typeof parsed.id !== 'string' || !Array.isArray(parsed.items)) return null
      return parsed
    } catch {
      return null
    }
  }

  private async writeIndex(): Promise<void> {
    const index: BatchIndex = { version: INDEX_VERSION, batches: this.list() }
    await atomicWrite(this.indexFile, JSON.stringify(index))
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.chain.then(operation, operation)
    this.chain = next.catch((error: unknown) => {
      console.warn('[dsh-plugin-litsearch] 下载批次写盘失败：', error)
    })
    return next
  }
}

export class MissingReportStore {
  readonly root: string
  private readonly dir: string
  private readonly indexFile: string
  private readonly index = new Map<string, ReportIndexEntry>()
  private chain: Promise<void> = Promise.resolve()

  constructor(root = storageRoot()) {
    this.root = root
    this.dir = join(root, 'missing-reports')
    this.indexFile = join(this.dir, 'index.json')
  }

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    try {
      const parsed = JSON.parse(await readFile(this.indexFile, 'utf8')) as Partial<ReportIndex>
      for (const entry of parsed.reports ?? []) {
        if (typeof entry?.id === 'string') this.index.set(entry.id, entry)
      }
    } catch {
      // 索引缺失时由后续写入重建。
    }
  }

  list(taskId?: string): ReportIndexEntry[] {
    return [...this.index.values()]
      .filter((entry) => taskId === undefined || entry.taskId === taskId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async loadReport(id: string): Promise<MissingFullTextReport | null> {
    try {
      const parsed = JSON.parse(await readFile(this.reportFile(id), 'utf8')) as MissingFullTextReport
      return typeof parsed.id === 'string' && parsed.groups !== undefined ? parsed : null
    } catch {
      return null
    }
  }

  async saveReport(report: MissingFullTextReport): Promise<void> {
    this.index.set(report.id, {
      id: report.id,
      taskId: report.taskId,
      ...(report.batchId === undefined ? {} : { batchId: report.batchId }),
      scope: report.scope,
      createdAt: report.createdAt,
      denominator: report.denominator,
      confirmedAtCreation: report.confirmedAtCreation,
    })
    await this.enqueue(async () => {
      await mkdir(this.dir, { recursive: true })
      await atomicWrite(this.reportFile(report.id), JSON.stringify(report, null, 2))
      const entries = [...this.index.values()]
      await atomicWrite(this.indexFile, JSON.stringify({ version: INDEX_VERSION, reports: entries }))
    })
  }

  async removeTask(taskId: string): Promise<void> {
    const entries = this.list(taskId)
    for (const entry of entries) {
      this.index.delete(entry.id)
      await this.enqueue(async () => {
        await rm(this.reportFile(entry.id), { force: true })
      })
    }
    if (entries.length > 0) {
      await this.enqueue(async () => {
        const remaining = [...this.index.values()]
        await atomicWrite(this.indexFile, JSON.stringify({ version: INDEX_VERSION, reports: remaining }))
      })
    }
  }

  /** 每任务保留最近 keep 份报告。 */
  async prune(keep = 5): Promise<void> {
    const byTask = new Map<string, ReportIndexEntry[]>()
    for (const entry of this.list()) {
      const list = byTask.get(entry.taskId) ?? []
      list.push(entry)
      byTask.set(entry.taskId, list)
    }
    for (const entries of byTask.values()) {
      for (const entry of entries.slice(keep)) {
        this.index.delete(entry.id)
        await this.enqueue(async () => {
          await rm(this.reportFile(entry.id), { force: true })
        })
      }
    }
  }

  flush(): Promise<void> {
    return this.chain
  }

  private reportFile(id: string): string {
    return join(this.dir, `${id}.json`)
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.chain.then(operation, operation)
    this.chain = next.catch((error: unknown) => {
      console.warn('[dsh-plugin-litsearch] 缺失报告写盘失败：', error)
    })
    return next
  }
}

export function summarize(batch: DownloadBatch): DownloadBatchSummary {
  return {
    id: batch.id,
    taskId: batch.taskId,
    roundId: batch.roundId,
    origin: batch.origin,
    ...(batch.commandId === undefined ? {} : { commandId: batch.commandId }),
    scopeLabel: batch.scopeLabel,
    status: batch.status,
    ...(batch.pauseReason === undefined ? {} : { pauseReason: batch.pauseReason }),
    total: batch.total,
    counts: countItems(batch),
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
    ...(batch.finishedAt === undefined ? {} : { finishedAt: batch.finishedAt }),
    ...(batch.reportId === undefined ? {} : { reportId: batch.reportId }),
  }
}

export function countItems(batch: DownloadBatch): Record<DownloadBatchItemStatus, number> {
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
  for (const item of batch.items) counts[item.status] += 1
  return counts
}

async function atomicWrite(file: string, body: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, body, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}
