import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Paper, SearchTask } from '../src/search/types.ts'

const sourceRoot = new URL('../src/', import.meta.url).href
const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')
    ? specifier.slice(0, -3) + '.ts' : specifier, context)
} })
const { TaskStore } = await import('../src/host/tasks/store.ts')
const { TaskService } = await import('../src/host/tasks/service.ts')
const { createHandler } = await import('../src/host/router.ts')
const { saveTranslation, inheritTranslation } = await import('../src/host/tasks/translations.ts')
const { archiveRoundResults, selectRoundResults } = await import('../src/host/tasks/round-results.ts')
const { applyRisImports } = await import('../src/host/tasks/ris-imports.ts')
const { ROUTE_PREFIX, WRITE_HEADER } = await import('../src/search/config.ts')
hooks.deregister()

const retention = { retentionDays: 90, retentionCount: 120 }
function fixture(): SearchTask {
  const paper: Paper = {
    paperId: 'p1', source: 'crossref', sourceId: 's1',
    ids: { doi: '10.5555/test', pmid: '', pmcid: '', arxivId: '' },
    title: ' Original title ', abstract: '<p>Original abstract</p>\n', authors: [], year: 2025,
    venue: '', doi: '10.5555/test', url: '', citedBy: null, openAccess: false,
    pdfUrl: '', type: 'journal-article', hitSources: [{ source: 'crossref', rank: 1 }], matchedQueries: ['q1'],
  }
  const conditions = { queries: [], sources: ['crossref'] as const, openAccessOnly: false, language: 'any' as const, sort: 'relevance' as const, pageSize: 20 }
  const now = new Date().toISOString()
  return {
    id: 't1', title: 'Translation test', status: 'done', origin: 'panel', rev: 1,
    createdAt: now, updatedAt: now, pinned: false, notes: '', groups: [], states: {},
    conditions: { ...conditions, sources: ['crossref'] },
    stats: { perQuery: {}, rawHits: 1, deduped: 1, screening: { unread: 1, read: 0, included: 0, excluded: 0 } },
    result: { papers: [paper], sources: [] }, activeRoundId: 'r1',
    rounds: [{ id: 'r1', index: 1, createdAt: now, origin: 'panel', status: 'done', conditions: { ...conditions, sources: ['crossref'] } }],
  }
}
function input(task: SearchTask, showTranslation = true) {
  const paper = task.result.papers[0]
  return { title: paper.title, abstract: paper.abstract, translatedTitle: '译文标题', translatedAbstract: '译文摘要'.repeat(1200), showTranslation, roundId: 'r1' }
}

test('译文三个同级字段通过 HTTP 保存，重启恢复译文及原文显示状态，校验迟到和非法请求', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-translation-'))
  const storage = join(root, 'storages', 'dsh-plugin-litsearch')
  const store = new TaskStore(storage)
  await store.load(retention)
  const task = fixture()
  store.put(task)
  await store.save(task, true)
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  let service = new TaskService()
  let handler = createHandler(service)
  const server = createServer((req, res) => void handler(req, res))
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    service.dispose()
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(root, { recursive: true, force: true })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}${ROUTE_PREFIX}/tasks/t1`
  async function save(body: object, status = 200) {
    const response = await fetch(base + '/papers/p1/translation', {
      method: 'POST', headers: { [WRITE_HEADER]: '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal(response.status, status, await response.text())
  }
  await save(input(task))
  const disk = JSON.parse(await readFile(join(storage, 'tasks/t1.json'), 'utf8')).task
  assert.equal(disk.result.papers[0].translatedTitle, '译文标题')
  assert.equal(disk.result.papers[0].translatedAbstract, input(task).translatedAbstract)
  assert.equal(disk.result.papers[0].showTranslation, true)
  assert.equal(disk.result.papers[0].title, task.result.papers[0].title)
  service.dispose()
  service = new TaskService()
  handler = createHandler(service)
  const results = await (await fetch(base + '/results')).json()
  assert.equal(results.data.papers[0].showTranslation, true)
  const detail = await (await fetch(base + '/papers/p1')).json()
  assert.equal(detail.data.paper.translatedTitle, '译文标题')
  assert.equal(detail.data.activeRoundId, 'r1')
  await save(input(task, false))
  service.dispose()
  service = new TaskService()
  handler = createHandler(service)
  const restored = await service.results('t1')
  assert.equal(restored.papers[0].showTranslation, false)
  assert.equal(restored.papers[0].translatedAbstract, input(task).translatedAbstract)
  await save({ ...input(task), title: 'Changed title' }, 409)
  await save({ ...input(task), roundId: 'r2' }, 409)
  await save({ ...input(task), showTranslation: 'false' }, 400)
  await save({ ...input(task), translatedTitle: '' }, 400)
  assert.equal((await service.results('t1')).papers[0].showTranslation, false)
})

test('轮次恢复、RIS 重建与重启均保留译文；原文改变不沿用旧译文', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-translation-round-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const task = fixture()
  saveTranslation(task, 'p1', input(task))
  archiveRoundResults(task)
  const round = task.rounds[0]
  task.result = { papers: [], sources: [] }
  task.activeRoundId = 'r2'
  selectRoundResults(task, round)
  assert.equal(task.result.papers[0].showTranslation, true)
  const changed = { ...task.result.papers[0], abstract: 'new abstract' }
  delete changed.translatedTitle
  inheritTranslation(changed, task.result.papers[0])
  assert.equal(changed.translatedTitle, undefined)

  const imported = structuredClone(task.result.papers[0])
  task.risImports = [{ id: 'batch1', importedAt: task.createdAt, fileName: 'test.ris', database: 'Test', searchedAt: '', query: '', total: 1, added: 1, matched: 0, failed: 0, issues: [],
    rows: [{ paperId: imported.paperId, line: 1, rawType: 'JOUR', metadata: imported }] }]
  task.result = { papers: [], sources: [] }
  applyRisImports(task)
  saveTranslation(task, 'p1', input(task, false))
  applyRisImports(task)
  const store = new TaskStore(root)
  await store.load(retention)
  store.put(task)
  await store.save(task, true)
  const reopened = new TaskStore(root)
  await reopened.load(retention)
  const restored = await reopened.loadTask('t1')
  assert.equal(restored?.result.papers[0].translatedTitle, '译文标题')
  assert.equal(restored?.result.papers[0].showTranslation, false)
})
