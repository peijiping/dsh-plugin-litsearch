import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const source = new URL('../src/', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(context.parentURL?.startsWith(source) && specifier.startsWith('.') && specifier.endsWith('.js')
      ? specifier.slice(0, -3) + '.ts' : specifier, context)
  },
})
const { TaskService } = await import('../src/host/tasks/service.ts')
const { createHandler } = await import('../src/host/router.ts')
const { getSettings, setSettingsReader, ROUTE_PREFIX, WRITE_HEADER } = await import('../src/search/config.ts')
hooks.deregister()

test('面板执行查询重跑当前轮次，历史轮次、草稿和首次执行均保持正确编号', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-rerun-'))
  const oldHome = process.env.DSH_HOME
  const oldSettings = getSettings()
  const originalFetch = globalThis.fetch
  process.env.DSH_HOME = root
  const tasksDir = join(root, 'storages', 'dsh-plugin-litsearch', 'tasks')
  await mkdir(tasksDir, { recursive: true })
  await writeFile(join(tasksDir, 'isolated.json'), '{}')
  setSettingsReader(() => ({ ...oldSettings, autoDownloadPdf: false }))
  let calls = 0
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname !== 'api.crossref.org') return originalFetch(input, init)
    calls += 1
    return Promise.resolve(Response.json({ message: { 'total-results': 1, items: [
      { DOI: '10.5555/rerun-' + calls, title: ['Result ' + calls] },
    ] } }))
  }
  const service = new TaskService()
  const handler = createHandler(service)
  const server = createServer((req, res) => void handler(req, res))
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    service.dispose()
    globalThis.fetch = originalFetch
    setSettingsReader(() => oldSettings)
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(root, { recursive: true, force: true })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const task = await service.create({ origin: 'panel', query: 'sleep', sources: ['crossref'], runNow: false })
  const rerun = async () => {
    const response = await originalFetch(`http://127.0.0.1:${address.port}${ROUTE_PREFIX}/tasks/${task.id}/run`, {
      method: 'POST',
      headers: { [WRITE_HEADER]: '1', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'current' }),
    })
    assert.equal(response.status, 202, await response.text())
    assert.equal(await service.waitUntilIdle(task.id, 10_000), true)
    return service.get(task.id)
  }
  const first = await rerun()
  assert.deepEqual(first.rounds.map((round) => round.id), ['r1'])
  assert.equal(first.result.papers[0].title, 'Result 1')
  const createdAt = first.rounds[0].createdAt
  const second = await rerun()
  assert.equal(calls, 2)
  assert.equal(second.activeRoundId, 'r1')
  assert.equal(second.rounds.length, 1)
  assert.equal(second.rounds[0].createdAt, createdAt)
  assert.equal(second.result.papers[0].title, 'Result 2')
  assert.equal(second.rounds[0].evidence!.runs[0].pages.length, 1)

  // 显式新建并执行草稿仍复用草稿编号。
  await service.selectRound(task.id, 'r1', 'draft')
  const third = await rerun()
  assert.deepEqual(third.rounds.map((round) => round.id), ['r1', 'r2'])
  await service.selectRound(task.id, 'r1', 'switch')
  const laterRound = structuredClone((await service.get(task.id)).rounds[1])
  const historical = await rerun()
  assert.equal(historical.activeRoundId, 'r1')
  assert.deepEqual(historical.rounds.map((round) => round.id), ['r1', 'r2'])
  assert.equal(historical.result.papers[0].title, 'Result 4')
  assert.deepEqual(historical.rounds[1], laterRound)
  await service.selectRound(task.id, 'r2', 'switch')
  assert.equal((await service.get(task.id)).result.papers[0].title, 'Result 3')
  await service.selectRound(task.id, 'r1', 'switch')
  assert.equal((await service.get(task.id)).result.papers[0].title, 'Result 4')
})
