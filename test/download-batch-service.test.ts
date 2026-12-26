import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const sourceRoot = new URL('../src/', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.')) {
      if (specifier.endsWith('.js')) return next(specifier.slice(0, -3) + '.ts', context)
      if (!/\.[a-z]+$/iu.test(specifier)) return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { DownloadBatchService } = await import('../src/host/download/service.ts')
const { DownloadBatchStore } = await import('../src/host/download/store.ts')
const { readableFilename } = await import('../src/host/pdf/store.ts')
hooks.deregister()
import type { DownloadBatchDeps } from '../src/host/download/service.ts'
import type { DownloadBatch, Paper, PdfDownloadResult, SearchTask } from '../src/search/types.ts'

function paper(id: string): Paper {
  return {
    source: 'openalex',
    sourceId: id,
    ids: { doi: '', pmid: '', pmcid: '', arxivId: '' },
    title: `Paper ${id}`,
    authors: ['Ada Lovelace'],
    year: 2024,
    venue: 'Journal',
    doi: '',
    url: '',
    abstract: '',
    citedBy: null,
    openAccess: true,
    pdfUrl: '',
    type: 'journal-article',
    paperId: id,
    hitSources: [{ source: 'openalex', rank: 1 }],
    matchedQueries: ['q1'],
  }
}

function makeTask(root: string, ids: string[]): SearchTask {
  return {
    id: 't1',
    title: 'Task',
    workspace: root,
    result: { papers: ids.map(paper) },
    states: {},
    rounds: [],
    activeRoundId: 'r1',
  } as unknown as SearchTask
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 2000): Promise<void> {
  const start = Date.now()
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('D03/D04 批次：分类落盘、只重试可恢复项、单篇重试 409', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-batch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const task = makeTask(root, ['p1', 'p2', 'p3', 'p4', 'p5'])
  const finished: DownloadBatch[] = []
  let p3Attempts = 0
  const deps: DownloadBatchDeps = {
    root,
    getTask: async (id) => (id === 't1' ? task : undefined),
    downloadPaper: async (_taskId, paperId): Promise<PdfDownloadResult> => {
      if (paperId === 'p1') {
        return {
          paperId,
          status: 'downloaded',
          bytes: 10,
          path: join(root, 'p1.pdf'),
          evidence: {
            identity: { state: 'matched', checks: [], decidedAt: 'now', decidedBy: 'auto' },
          },
        }
      }
      if (paperId === 'p2') return { paperId, status: 'downloaded', bytes: 10, path: join(root, 'p2.pdf') }
      if (paperId === 'p3') {
        p3Attempts += 1
        if (p3Attempts <= 2) {
          return { paperId, status: 'failed', bytes: 0, reason: 'failed', error: '超时', attempts: [] }
        }
        return {
          paperId,
          status: 'downloaded',
          bytes: 10,
          path: join(root, 'p3.pdf'),
          evidence: { identity: { state: 'matched', checks: [], decidedAt: 'now', decidedBy: 'auto' } },
        }
      }
      if (paperId === 'p4') return { paperId, status: 'blocked', bytes: 0, reason: 'blocked', error: '需订阅', attempts: [] }
      return { paperId, status: 'failed', bytes: 0, reason: 'no-candidate', error: '无候选', attempts: [] }
    },
    notify: () => undefined,
    onFinished: async (batch) => {
      finished.push(batch)
    },
  }
  const service = new DownloadBatchService(deps)
  await service.restore()
  const batch = await service.start('t1', { paperIds: ['p1', 'p2', 'p3', 'p4', 'p5'], dir: root })
  await waitFor(() => finished.length === 1)
  const done = await service.get('t1', batch.id)
  const byId = new Map(done.items.map((item) => [item.paperId, item]))
  assert.equal(done.status, 'completed')
  assert.equal(byId.get('p1')?.status, 'saved')
  assert.equal(byId.get('p2')?.status, 'saved-unverified')
  assert.equal(byId.get('p3')?.status, 'retryable')
  assert.equal(byId.get('p3')?.retryable, true)
  assert.equal(byId.get('p4')?.status, 'needs-permission')
  assert.equal(byId.get('p4')?.retryable, false)
  assert.equal(byId.get('p5')?.status, 'not-found')
  // 批次层已自动重试过一次（p3 attempts=2），不再自动重试。
  assert.equal(byId.get('p3')?.attempts, 2)

  const retried = await service.retry('t1', batch.id)
  assert.equal(retried.enqueued, 1)
  assert.deepEqual(retried.skipped, { needsPermission: 1, review: 1, notFound: 1 })
  await waitFor(() => finished.length === 2)
  const afterRetry = await service.get('t1', batch.id)
  const p3 = afterRetry.items.find((item) => item.paperId === 'p3')
  assert.equal(p3?.status, 'saved')
  await assert.rejects(() => service.retryItem('t1', batch.id, 'p4'), /权限/u)
  await assert.rejects(() => service.retryItem('t1', batch.id, 'p1'), /已保存/u)
})

test('D04 批次：暂停中止在途请求并保留 attempts，继续后完成', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-batch-pause-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const task = makeTask(root, ['p1', 'p2', 'p3', 'p4'])
  const finished: DownloadBatch[] = []
  let calls = 0
  const deps: DownloadBatchDeps = {
    root,
    getTask: async (id) => (id === 't1' ? task : undefined),
    downloadPaper: async (_taskId, paperId, _dir, signal): Promise<PdfDownloadResult> => {
      calls += 1
      if (calls <= 4) {
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return {
        paperId,
        status: 'downloaded',
        bytes: 10,
        path: join(root, `${paperId}.pdf`),
        evidence: { identity: { state: 'matched', checks: [], decidedAt: 'now', decidedBy: 'auto' } },
      }
    },
    notify: () => undefined,
    onFinished: async (batch) => {
      finished.push(batch)
    },
  }
  const service = new DownloadBatchService(deps)
  await service.restore()
  const batch = await service.start('t1', { paperIds: ['p1', 'p2', 'p3', 'p4'], dir: root })
  await waitFor(() => calls >= 4)
  const paused = await service.pause('t1', batch.id)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pauseReason, 'user')
  assert.equal(paused.items.filter((item) => item.status === 'pending').length, 4)
  // 在途请求被中止，不继续启动新项。
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(calls, 4)
  await service.resume('t1', batch.id)
  await waitFor(() => finished.length === 1)
  const done = await service.get('t1', batch.id)
  assert.equal(done.status, 'completed')
  assert.equal(done.items.every((item) => item.status === 'saved'), true)
  assert.equal(done.items.every((item) => item.attempts >= 1), true)
})

test('D03 重启恢复：running → interrupted，已落盘文件收编，缺失文件回待下载，不自动联网', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-batch-restore-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const task = makeTask(root, ['p1', 'p2', 'p3'])
  const targetDir = join(root, 'pdfs')
  await import('node:fs/promises').then((fs) => fs.mkdir(targetDir, { recursive: true }))
  const p1Path = join(targetDir, readableFilename(paper('p1')))
  await writeFile(p1Path, '%PDF-1.4\nstartxref\n0\n%%EOF\n', 'latin1')

  const store = new DownloadBatchStore(root)
  await store.load()
  const saved: DownloadBatch = {
    id: 'db-restore',
    taskId: 't1',
    roundId: null,
    origin: 'panel',
    scopeLabel: '3 篇',
    scope: 'selected',
    targetDir,
    createdAt: 'now',
    updatedAt: 'now',
    status: 'running',
    total: 3,
    concurrency: 2,
    items: [
      { paperId: 'p1', title: 'Paper p1', status: 'downloading', attempts: 1 },
      { paperId: 'p2', title: 'Paper p2', status: 'downloading', attempts: 1 },
      { paperId: 'p3', title: 'Paper p3', status: 'saved', attempts: 1, file: { path: join(targetDir, 'gone.pdf'), savedAt: 'now' } },
    ],
  }
  await store.save(saved)

  let networkCalls = 0
  const service = new DownloadBatchService({
    root,
    getTask: async (id) => (id === 't1' ? task : undefined),
    downloadPaper: async () => {
      networkCalls += 1
      throw new Error('恢复不应自动联网')
    },
    notify: () => undefined,
  })
  await service.restore()
  const restored = await service.get('t1', 'db-restore')
  assert.equal(restored.status, 'interrupted')
  assert.equal(restored.pauseReason, 'host-shutdown')
  const byId = new Map(restored.items.map((item) => [item.paperId, item]))
  assert.equal(byId.get('p1')?.status, 'saved-unverified')
  assert.equal(byId.get('p1')?.recovered, true)
  assert.equal(byId.get('p1')?.file?.path, p1Path)
  assert.equal(byId.get('p2')?.status, 'pending')
  assert.equal(byId.get('p3')?.status, 'pending')
  assert.equal(byId.get('p3')?.reason, 'missing-file')
  assert.equal(byId.get('p3')?.file, undefined)
  assert.equal(networkCalls, 0)
})

test('D04 幂等取消：已结束批次再次 cancel 直接返回最终态而不抛 409', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-batch-idempotent-'))
  const targetDir = join(root, 'pdfs')
  await mkdir(targetDir, { recursive: true })
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const task = makeTask(root, ['p1'])
  const service = new DownloadBatchService({
    root,
    getTask: async (id) => (id === 't1' ? task : undefined),
    downloadPaper: async () => ({
      paperId: 'p1',
      status: 'downloaded',
      filePath: join(targetDir, 'p1.pdf'),
    }),
    notify: () => undefined,
  })
  const started = await service.start('t1', { paperIds: ['p1'], dir: targetDir, origin: 'panel' })
  await waitFor(async () => (await service.get('t1', started.id)).status === 'completed')
  const after = await service.cancel('t1', started.id)
  assert.equal(after.status, 'completed')
})
