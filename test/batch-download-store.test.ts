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

function okPdf(paperId: string, status = 'downloaded'): Response {
  return new Response(
    JSON.stringify({ ok: true, data: { paperId, status, bytes: 10 } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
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
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

function items(n: number) {
  return Array.from({ length: n }, (_, i) => ({ paperId: `p${i + 1}`, title: `Title ${i + 1}` }))
}

test('批量下载：开始后重新 stage 不会重置回 setup 或清空进度，且全部 20 篇都会处理完', async () => {
  const taskId = 'test-batch-survive'
  const seen: string[] = []
  await withMockFetch(async (url, init) => {
    assert.equal(init.method, 'POST')
    const paperId = decodeURIComponent(url.split('/papers/')[1]!.split('/')[0]!)
    seen.push(paperId)
    await new Promise((resolve) => setTimeout(resolve, 15))
    if (paperId === 'p7' || paperId === 'p12') throw new Error('network down')
    return okPdf(paperId)
  }, async () => {
    // 模拟预演确认先停在 setup（带 meta.dir 以外参数）
    stageBatchDownload(taskId, items(20), { origin: 'panel' }, '/tmp/pdfs')
    assert.equal(peekBatchDownload(taskId).phase, 'setup')
    confirmBatchDownload(taskId)
    await waitFor(() => peekBatchDownload(taskId).running === true)

    // 运行中途外部再次 stage（例如用户又点了一次入口）：不得重置进度或清掉 running。
    stageBatchDownload(taskId, items(20), { origin: 'panel' }, '/tmp/pdfs')
    const mid = peekBatchDownload(taskId)
    assert.equal(mid.phase, 'running')
    assert.equal(mid.running, true)

    await waitFor(() => peekBatchDownload(taskId).running === false)
    const snap = peekBatchDownload(taskId)
    assert.equal(seen.length, 20, '20 篇都应发起请求')
    assert.equal(snap.phase, 'running', '完成后保持 started，不回退到“开始下载”')
    assert.equal(Object.values(snap.downloads).filter((d) => d.state === 'downloaded').length, 18)
    assert.equal(Object.values(snap.downloads).filter((d) => d.state === 'failed').length, 2)
  })
})

test('批量下载：单请求挂死超时后 worker 继续推进，不会把整批卡在半路', async () => {
  const taskId = 'test-batch-timeout'
  const attempted: string[] = []
  await withMockFetch(async (url, init) => {
    const paperId = decodeURIComponent(url.split('/papers/')[1]!.split('/')[0]!)
    attempted.push(paperId)
    // p1 永不响应，直到 signal 被中止；模拟挂死的连接。
    if (paperId === 'p1') {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }
    return okPdf(paperId)
  }, async () => {
    let summary: { ok: number; failed: number; canceled: boolean } | undefined
    stageBatchDownload(
      taskId,
      items(6),
      { origin: 'panel', autoStart: true, dir: '/tmp/pdfs' },
      '',
      {
        itemTimeoutMs: 120,
        timeoutError: '超时提示',
        onDone: (s) => { summary = s },
      },
    )
    await waitFor(() => summary !== undefined, 3000)
    const snap = peekBatchDownload(taskId)
    assert.equal(attempted.length, 6)
    assert.equal(summary?.ok, 5)
    assert.equal(summary?.failed, 1)
    assert.equal(summary?.canceled, false)
    assert.equal(snap.downloads.p1?.state, 'failed')
    assert.equal(snap.downloads.p1?.error, '超时提示')
    assert.equal(snap.downloads.p6?.state, 'downloaded')
  })
})

test('批量下载：取消后中止在途请求，未完成的回落为待下载而非失败', async () => {
  const taskId = 'test-batch-cancel'
  await withMockFetch(async (url, init) => {
    const paperId = decodeURIComponent(url.split('/papers/')[1]!.split('/')[0]!)
    if (paperId === 'p1' || paperId === 'p2') {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }
    return okPdf(paperId)
  }, async () => {
    stageBatchDownload(taskId, items(10), { origin: 'panel', autoStart: true, dir: '/tmp/pdfs' }, '')
    await waitFor(() => peekBatchDownload(taskId).downloads.p1?.state === 'downloading')
    cancelBatchDownload(taskId)
    await waitFor(() => peekBatchDownload(taskId).running === false)
    const snap = peekBatchDownload(taskId)
    assert.equal(snap.cancelled, true)
    assert.equal(snap.phase, 'running')
    assert.equal(snap.downloads.p1, undefined)
    assert.equal(snap.downloads.p2, undefined)
  })
})
