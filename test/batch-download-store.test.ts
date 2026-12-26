import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const sourceRoot = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.')) {
      if (specifier.endsWith('.js')) return next(specifier.slice(0, -3) + '.ts', context)
      if (!/\.[a-z]+$/iu.test(specifier)) return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})
const {
  cancelBatchDownload,
  confirmBatchDownload,
  peekBatchDownload,
  stageBatchDownload,
} = await import('../src/client/batchDownloadStore.ts')
hook.deregister()

type FetchHandler = (url: string, init: RequestInit, index: number) => Promise<Response>

function json(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

interface MockItem {
  paperId: string
  title?: string
  status: string
  attempts?: number
  retryable?: boolean
  error?: string
  reason?: string
}

function mockBatch(
  id: string,
  status: string,
  items: MockItem[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    taskId: 'task',
    roundId: null,
    origin: 'panel',
    scopeLabel: 'test',
    scope: 'selected',
    targetDir: '/tmp/pdfs',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status,
    total: items.length,
    concurrency: 5,
    items: items.map((item) => ({
      title: `Title ${item.paperId}`,
      source: 'pubmed',
      attempts: 1,
      ...item,
    })),
    ...extra,
  }
}

async function withMockFetch(handler: FetchHandler, run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch
  let index = 0
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url
    const current = index
    index += 1
    return handler(url, init ?? {}, current)
  }) as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = original
  }
}

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function items(n: number) {
  return Array.from({ length: n }, (_, i) => ({ paperId: `p${i + 1}`, title: `Title ${i + 1}` }))
}

test('Host 批次适配：confirm 创建批次并按轮询更新，完成后只回调一次 onDone', async () => {
  const taskId = 'test-batch-poll'
  let postBody: Record<string, unknown> | undefined
  let getCount = 0
  await withMockFetch(async (url, init) => {
    if (init.method === 'POST' && url.endsWith('/download-batches')) {
      postBody = JSON.parse(String(init.body)) as Record<string, unknown>
      return json(mockBatch('db1', 'running', [
        { paperId: 'p1', status: 'pending' },
        { paperId: 'p2', status: 'pending' },
        { paperId: 'p3', status: 'pending' },
      ]))
    }
    if ((init.method ?? 'GET') === 'GET' && url.includes('/download-batches/db1')) {
      getCount += 1
      if (getCount === 1) {
        return json(mockBatch('db1', 'running', [
          { paperId: 'p1', status: 'saved' },
          { paperId: 'p2', status: 'downloading' },
          { paperId: 'p3', status: 'pending' },
        ]))
      }
      return json(mockBatch('db1', 'completed', [
        { paperId: 'p1', status: 'saved', file: { path: '/tmp/pdfs/p1.pdf', savedAt: 'now' } },
        { paperId: 'p2', status: 'saved' },
        { paperId: 'p3', status: 'retryable', retryable: true, error: '网络超时', reason: 'failed' },
      ]))
    }
    throw new Error(`unexpected fetch ${init.method ?? 'GET'} ${url}`)
  }, async () => {
    try {
      let summary: { ok: number; failed: number; canceled: boolean; manual: number } | undefined
      stageBatchDownload(taskId, items(3), { origin: 'panel' }, '/tmp/pdfs')
      assert.equal(peekBatchDownload(taskId).phase, 'setup')
      confirmBatchDownload(taskId, {
        pollMs: 10,
        onDone: (s) => {
          summary = s
        },
      })
      await waitFor(() => peekBatchDownload(taskId).running === true)
      // 运行中再次 stage 不得重置进度。
      stageBatchDownload(taskId, items(3), { origin: 'panel' }, '/tmp/pdfs')
      assert.equal(peekBatchDownload(taskId).phase, 'running')
      await waitFor(() => summary !== undefined)
      const snap = peekBatchDownload(taskId)
      assert.deepEqual(postBody?.paperIds, ['p1', 'p2', 'p3'])
      assert.equal(postBody?.dir, '/tmp/pdfs')
      assert.equal(snap.running, false)
      assert.equal(snap.batchId, 'db1')
      assert.equal(snap.batchStatus, 'completed')
      assert.equal(snap.downloads.p1?.state, 'downloaded')
      assert.equal(snap.downloads.p3?.state, 'failed')
      assert.equal(snap.downloads.p3?.error, '网络超时')
      assert.equal(summary?.ok, 2)
      assert.equal(summary?.failed, 1)
      assert.equal(summary?.canceled, false)
      assert.equal(getCount, 2)
    } finally {
      cancelBatchDownload(taskId)
    }
  })
})

test('Host 批次适配：cancel 调用宿主取消并停止轮询', async () => {
  const taskId = 'test-batch-cancel'
  let cancelCalled = false
  await withMockFetch(async (url, init) => {
    if (init.method === 'POST' && url.endsWith('/download-batches')) {
      return json(mockBatch('db2', 'running', [
        { paperId: 'p1', status: 'downloading' },
        { paperId: 'p2', status: 'pending' },
      ]))
    }
    if (init.method === 'POST' && url.endsWith('/download-batches/db2/cancel')) {
      cancelCalled = true
      return json(mockBatch('db2', 'canceled', [
        { paperId: 'p1', status: 'canceled' },
        { paperId: 'p2', status: 'canceled' },
      ], { finishedAt: 'now' }))
    }
    if ((init.method ?? 'GET') === 'GET' && url.includes('/download-batches/db2')) {
      return json(mockBatch('db2', 'running', [
        { paperId: 'p1', status: 'downloading' },
        { paperId: 'p2', status: 'pending' },
      ]))
    }
    throw new Error(`unexpected fetch ${init.method ?? 'GET'} ${url}`)
  }, async () => {
    try {
      stageBatchDownload(
        taskId,
        items(2),
        { origin: 'panel', autoStart: true, dir: '/tmp/pdfs' },
        '',
        { pollMs: 60_000 },
      )
      await waitFor(() => peekBatchDownload(taskId).batchId === 'db2')
      assert.equal(peekBatchDownload(taskId).running, true)
      cancelBatchDownload(taskId)
      await waitFor(() => cancelCalled)
      await waitFor(() => peekBatchDownload(taskId).cancelled === true)
      const snap = peekBatchDownload(taskId)
      assert.equal(snap.running, false)
      assert.equal(snap.batchStatus, 'canceled')
      assert.equal(snap.downloads.p1, undefined)
      assert.equal(snap.downloads.p2, undefined)
    } finally {
      cancelBatchDownload(taskId)
    }
  })
})

test('Host 批次适配：新开批次清空旧 batchId 与 pauseReason，启动中取消不会复活', async () => {
  const taskId = 'test-batch-reset-and-inflight-cancel'
  let resolveSecondStart: ((res: Response) => void) | undefined
  const canceledIds: string[] = []
  let startCalls = 0
  await withMockFetch(async (url, init) => {
    if (init.method === 'POST' && url.endsWith('/download-batches')) {
      startCalls += 1
      if (startCalls === 1) {
        return json(mockBatch('db-old', 'completed', [{ paperId: 'p1', status: 'saved' }], { pauseReason: 'user-paused' }))
      }
      return await new Promise<Response>((resolve) => {
        resolveSecondStart = resolve
      })
    }
    if (init.method === 'POST' && url.endsWith('/cancel')) {
      const m = /\/download-batches\/([^/]+)\/cancel$/u.exec(url)
      if (m?.[1] !== undefined) canceledIds.push(m[1])
      return json(mockBatch(m?.[1] ?? 'db-new', 'canceled', [{ paperId: 'p1', status: 'canceled' }], { finishedAt: 'now' }))
    }
    throw new Error(`unexpected fetch ${init.method ?? 'GET'} ${url}`)
  }, async () => {
    // 1. 先跑完一个旧批次（带 pauseReason）
    stageBatchDownload(taskId, items(1), { origin: 'panel', autoStart: true, dir: '/tmp/pdfs' }, '', { pollMs: 60_000 })
    await waitFor(() => peekBatchDownload(taskId).batchId === 'db-old')
    assert.equal(peekBatchDownload(taskId).pauseReason, 'user-paused')

    // 2. 新开批次必须清空旧 batchId / pauseReason / batchStatus
    stageBatchDownload(taskId, items(2), { origin: 'panel' }, '/tmp/pdfs')
    const staged = peekBatchDownload(taskId)
    assert.equal(staged.batchId, undefined)
    assert.equal(staged.pauseReason, undefined)
    assert.equal(staged.batchStatus, undefined)

    // 3. 确认启动后在 POST 返回前立即取消：不得发到旧批次，且新批次返回后立即被取消
    confirmBatchDownload(taskId, { pollMs: 60_000 })
    await waitFor(() => resolveSecondStart !== undefined)
    cancelBatchDownload(taskId)
    assert.deepEqual(canceledIds, [])
    resolveSecondStart!(json(mockBatch('db-new', 'running', [{ paperId: 'p1', status: 'downloading' }])))
    await waitFor(() => canceledIds.includes('db-new'))
    await waitFor(() => peekBatchDownload(taskId).batchStatus === 'canceled')
    const finalSnap = peekBatchDownload(taskId)
    assert.equal(finalSnap.running, false)
    assert.equal(finalSnap.cancelled, true)
    assert.equal(finalSnap.pauseReason, undefined)
  })
})
