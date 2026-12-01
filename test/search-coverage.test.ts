import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { ProviderPage } from '../src/search/evidence.ts'
import type { PaperRecord } from '../src/search/types.ts'

const root = new URL('../src/', import.meta.url).href
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(root) && specifier.startsWith('.') && specifier.endsWith('.js')) return next(specifier.slice(0, -3) + '.ts', context)
  return next(specifier, context)
} })
const { pubmed } = await import('../src/search/providers/pubmed.ts')
const { summarizeSearch, reproductionChecks } = await import('../src/search/completeness.ts')
const { readResearchOptions } = await import('../src/search/research-options.ts')
const { inspectQuery } = await import('../src/search/query-adapter.ts')
const { TaskService } = await import('../src/host/tasks/service.ts')
const { PROVIDERS } = await import('../src/search/providers/index.ts')
const { setSettingsReader, getSettings } = await import('../src/search/config.ts')
const { cloneConditions } = await import('../src/host/tasks/rounds.ts')
const { createHandler } = await import('../src/host/router.ts')
const { literatureTools } = await import('../src/host/tools.ts')
hook.deregister()

const record = (id: number): PaperRecord => ({ source: 'europepmc', sourceId: String(id), ids: { doi: `10.1234/study${id}`, pmid: String(id), pmcid: '', arxivId: '' }, doi: `10.1234/study${id}`, title: `Study ${id}`, authors: [], year: 2024, venue: '', url: `https://europepmc.org/article/MED/${id}`, abstract: '', citedBy: null, openAccess: true, pdfUrl: '', type: 'Journal Article' })
const xml = (ids: string[]) => '<PubmedArticleSet>' + ids.map((id) => `<PubmedArticle><MedlineCitation><PMID>${id}</PMID><Article><ArticleTitle>Study ${id}</ArticleTitle></Article></MedlineCitation></PubmedArticle>`).join('') + '</PubmedArticleSet>'
const options = { limit: 2, timeoutMs: 1000, contactEmail: '', yearFrom: 2024, yearTo: 2024 }

test('PubMed preserves totals, order, invalid details, warnings, and follows retstart', async (t) => {
  const original = globalThis.fetch
  const requests: URL[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input)); requests.push(url)
    if (url.pathname.endsWith('efetch.fcgi')) return new Response(xml(url.searchParams.get('id')!.split(',').filter((id) => id !== '2')))
    const offset = Number(url.searchParams.get('retstart'))
    return Response.json({ esearchresult: { count: '3', idlist: offset === 0 ? ['1', '2'] : ['3'], querytranslation: 'halitosis[All Fields]', warninglist: { outputmessages: ['Review translation'] } } })
  }
  t.after(() => { globalThis.fetch = original })
  const first = await pubmed.searchPage!('halitosis', options, null)
  assert.equal(first.reportedTotal, 3)
  assert.equal(first.returned, 2)
  assert.equal(first.normalized, 1)
  assert.deepEqual(first.entries[1], { sourceId: '2', reason: 'missingDetails' })
  assert.equal(first.queryTranslation, 'halitosis[All Fields]')
  assert.deepEqual(first.warnings, ['Review translation'])
  assert.deepEqual(first.next, { kind: 'offset', value: 2 })
  const second = await pubmed.searchPage!('halitosis', options, first.next)
  assert.equal(second.next, null)
  assert.equal(requests.filter((r) => r.pathname.endsWith('esearch.fcgi'))[1].searchParams.get('retstart'), '2')
})

test('PubMed splits >10,000 matches into non-overlapping date ranges and restores cursor', async (t) => {
  const original = globalThis.fetch
  const searches: URL[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('efetch.fcgi')) return new Response(xml(url.searchParams.get('id')!.split(',')))
    searches.push(url)
    const from = url.searchParams.get('mindate')!, to = url.searchParams.get('maxdate')!
    const broad = from === '2024' || (from === '2024-01-01' && to === '2024-12-31')
    return Response.json({ esearchresult: { count: broad ? '12000' : '1', idlist: [from.startsWith('2024-01') ? '1' : '2'] } })
  }
  t.after(() => { globalThis.fetch = original })
  const first = await pubmed.searchPage!('topic', options, null)
  assert.equal(first.reportedTotal, 12000)
  assert.equal(first.next?.kind, 'cursor')
  const next = JSON.parse(JSON.stringify(first.next))
  const second = await pubmed.searchPage!('topic', options, next)
  assert.equal(second.reportedTotal, 12000)
  assert.equal(second.next, null)
  const leaf = searches.filter((r) => r.searchParams.get('mindate')?.length === 10 && r.searchParams.get('maxdate') !== '2024-12-31')
  assert.equal(leaf[0].searchParams.get('mindate'), '2024-01-01')
  assert.equal(searches.at(-1)!.searchParams.get('maxdate'), '2024-12-31')
  assert.ok(leaf[0].searchParams.get('maxdate')! < searches.at(-1)!.searchParams.get('mindate')!)
})

test('PubMed refuses malformed and prematurely empty responses rather than reporting zero', async (t) => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async () => Response.json({ esearchresult: { idlist: [] } })
  await assert.rejects(pubmed.searchPage!('x', options, null), /无法识别/u)
  globalThis.fetch = async () => Response.json({ esearchresult: { count: '4', idlist: [] } })
  await assert.rejects(pubmed.searchPage!('x', options, null), /未确认取全/u)
})

test('continuous collection, budgets, resume after reload, model tools and reproduction records', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'litsearch-coverage-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  await mkdir(join(dir, 'storages/dsh-plugin-litsearch/tasks'), { recursive: true })
  await writeFile(join(dir, 'storages/dsh-plugin-litsearch/tasks/isolated.json'), '{}')
  const settings = getSettings()
  setSettingsReader(() => ({ ...settings, autoDownloadPdf: false }))
  const original = PROVIDERS.europepmc.searchPage
  const calls: number[] = []
  PROVIDERS.europepmc.searchPage = async (_q, _o, cursor): Promise<ProviderPage> => {
    const offset = cursor?.kind === 'offset' ? cursor.value : 0
    calls.push(offset)
    return { entries: [{ record: record(offset + 1) }], reportedTotal: 4, returned: 1, normalized: 1, next: offset < 3 ? { kind: 'offset', value: offset + 1 } : null }
  }
  let service = new TaskService()
  t.after(async () => {
    service.dispose(); await service['store'].flush(); PROVIDERS.europepmc.searchPage = original; setSettingsReader(() => settings)
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  })
  const task = await service.create({ query: 'sleep', sources: ['europepmc'], origin: 'panel', runNow: false, collectionMode: 'continuous', collectionLimit: 2, pageBudget: 1 })
  await service.run(task.id)
  assert.deepEqual(calls, [0])
  let detail = await service.getDetail(task.id)
  assert.equal(detail.completeness?.state, 'incomplete')
  assert.equal(detail.completeness?.runs[0].stopReason, 'pageBudget')
  assert.equal(detail.completeness?.runs[0].reportedTotal, 4)
  const roundId = detail.activeRoundId
  await service.run(task.id, 'collect')
  detail = await service.getDetail(task.id)
  assert.equal(detail.activeRoundId, roundId)
  assert.equal(detail.completeness?.saved, 2)
  assert.equal(detail.completeness?.runs[0].stopReason, 'taskLimit')
  await service.update(task.id, { conditions: { collectionLimit: 5, pageBudget: 10 } })
  service.dispose()
  await service['store'].flush()
  service = new TaskService()
  await service.run(task.id, 'collect')
  detail = await service.getDetail(task.id)
  assert.deepEqual(calls, [0, 1, 2, 3])
  assert.equal(detail.completeness?.state, 'complete')
  assert.equal(detail.completeness?.saved, 4)
  assert.equal(detail.activeRoundId, roundId)
  assert.equal(detail.rounds.length, 1)
  // Model gets the same source total and scope as the panel.
  const tool = literatureTools(service).find((tool) => tool.name === 'literature_task')!
  const result = await tool.execute({ action: 'get', id: task.id }, { agent: { id: 'coverage-test' } } as never)
  assert.match(result.text, /来源报告总命中 4/u)
  assert.match(result.text, /执行结束不等于全部取完/u)
  const plan = { reference: 'Review DOI', databases: ['PubMed', 'Scopus'], platform: 'Ovid', searchDate: '2020-12-01', dateFrom: '', dateTo: '2020-12-01', language: 'English', types: '', query: 'Original expression', expectedDeduped: 2943 }
  await service.update(task.id, { conditions: { reproduction: plan } })
  const cloned = cloneConditions((await service.get(task.id)).conditions)
  cloned.reproduction!.databases.push('Cochrane')
  assert.equal((await service.get(task.id)).conditions.reproduction!.databases.length, 2)
  // Reports describe the executed round, not conditions edited after execution.
  let report = await service.searchReport(task.id)
  assert.doesNotMatch(report, /Review DOI/u)
  await service.run(task.id, 'new')
  report = await service.searchReport(task.id)
  assert.match(report, /2943/u)
  assert.match(report, /覆盖存在差异/u)
  assert.match(report, /不宣称复现成功/u)
  await service.update(task.id, { conditions: { queries: [{ text: 'sleep[tiab]' }] } })
  await assert.rejects(service.run(task.id, 'collect'), /检索条件已变更/u)
  await assert.rejects(service.run(task.id, 'new'), /专用表达式/u)
})

test('query review and research parameters are conservative and validate budgets', () => {
  assert.ok(inspectQuery('pubtator', { text: 'sleep NOT child' }).issues.includes('boolean'))
  assert.ok(inspectQuery('europepmc', { text: 'sleep[tiab]' }).issues.includes('pubmedSyntax'))
  assert.ok(inspectQuery('crossref', { text: 'sleep NOT child', perSource: { crossref: 'sleep' } }).issues.includes('unverified'))
  assert.ok(!inspectQuery('crossref', { text: 'sleep NOT child', perSource: { crossref: 'sleep' } }).issues.includes('boolean'))
  assert.throws(() => readResearchOptions({ collectionLimit: 0 }))
  assert.throws(() => readResearchOptions({ pageBudget: Infinity }))
  assert.throws(() => readResearchOptions({ reproduction: { searchDate: '2024-02-31' } }))
  assert.deepEqual(readResearchOptions({ reproduction: null }), { reproduction: null })
  assert.equal(summarizeSearch().state, 'unknown')
  const dateConditions = { queries: [{ text: 'new query', enabled: true }], sources: ['pubmed'], pageSize: 20, openAccessOnly: false, language: 'any', sort: 'relevance', yearTo: 2024, reproduction: readResearchOptions({ reproduction: { dateTo: '2020-12-31', language: 'English', query: 'old query' } }).reproduction }
  const differences = reproductionChecks(dateConditions as never, [], '2026-12-01T00:00:00Z')
  assert.ok(differences.filter((r) => ['dateRange', 'language', 'query'].includes(r.key)).every((r) => r.status === 'different'))
  const c = { queries: [], sources: ['pubmed'], pageSize: 20, openAccessOnly: false, language: 'any', sort: 'relevance', reproduction: readResearchOptions({ reproduction: { databases: ['PubMed', 'Scopus'] } }).reproduction } as const
  const checks = reproductionChecks(c as never, [{ database: 'Scopus' } as never])
  assert.deepEqual(checks.slice(0, 2).map((c) => c.actual), ['online', 'imported'])
  assert.ok(checks.filter((c) => c.key !== 'database').every((c) => c.status === 'unknown'))
})

test('collection pauses without losing committed pages, retries failed page, and counts overlapping queries separately', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'litsearch-collect-'))
  const original = PROVIDERS.europepmc.searchPage
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  await mkdir(join(dir, 'storages/dsh-plugin-litsearch/tasks'), { recursive: true })
  await writeFile(join(dir, 'storages/dsh-plugin-litsearch/tasks/isolated.json'), '{}')
  const service = new TaskService()
  t.after(async () => { service.dispose(); await service['store'].flush(); PROVIDERS.europepmc.searchPage = original; if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome; await rm(dir, { recursive: true, force: true }) })
  let calls = 0
  let pause = false
  let started: () => void = () => {}
  PROVIDERS.europepmc.searchPage = async (_q, options, input) => {
    calls++
    const offset = input?.kind === 'offset' ? input.value : 0
    if (pause && offset === 1) {
      started()
      await new Promise((_, reject) => options.signal!.addEventListener('abort', () => reject(new Error('canceled')), { once: true }))
    }
    return { entries: [{ record: record(offset + 1) }], reportedTotal: 2, returned: 1, normalized: 1, next: offset === 0 ? { kind: 'offset', value: 1 } : null }
  }
  const task = await service.create({ origin: 'panel', query: 'sleep', sources: ['europepmc'], runNow: false })
  await service.run(task.id)
  pause = true
  const pending = new Promise<void>((resolve) => { started = resolve })
  const collecting = service.run(task.id, 'collect')
  await pending
  await service.cancel(task.id)
  await collecting
  let detail = await service.getDetail(task.id)
  assert.equal(detail.completeness?.saved, 1)
  assert.equal(detail.completeness?.state, 'incomplete')
  assert.equal(detail.completeness?.runs[0].stopReason, 'canceled')
  pause = false
  await service.run(task.id, 'collect')
  detail = await service.getDetail(task.id)
  assert.equal(detail.completeness?.saved, 2)
  assert.equal(detail.completeness?.state, 'complete')
  assert.equal(calls, 3)
  const report = await service.roundReport(task.id, detail.activeRoundId!)
  assert.equal(report.round.evidence!.runs[0].pages[1].attempts.length, 2)
  await service.update(task.id, { conditions: { queries: [{ text: 'sleep' }, { text: 'memory' }], collectionMode: 'continuous', pageBudget: 10 } })
  await service.run(task.id, 'new')
  detail = await service.getDetail(task.id)
  assert.equal(detail.completeness?.runs.length, 2)
  assert.deepEqual(detail.completeness?.runs.map((r) => r.reportedTotal), [2, 2])
  assert.equal(detail.completeness?.observed, 4)
  assert.equal(detail.completeness?.merged, 2)
  assert.equal(detail.completeness?.saved, 2)
})

test('last-page over-limit papers stay incomplete and can be restored by raising the budget without refetching', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'litsearch-overlimit-'))
  const original = PROVIDERS.europepmc.searchPage
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  await mkdir(join(dir, 'storages/dsh-plugin-litsearch/tasks'), { recursive: true })
  await writeFile(join(dir, 'storages/dsh-plugin-litsearch/tasks/isolated.json'), '{}')
  const service = new TaskService()
  t.after(async () => { service.dispose(); await service['store'].flush(); PROVIDERS.europepmc.searchPage = original; if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome; await rm(dir, { recursive: true, force: true }) })
  let calls = 0
  PROVIDERS.europepmc.searchPage = async () => { calls++; return { entries: [{ record: record(1) }, { record: record(2) }], reportedTotal: 2, returned: 2, normalized: 2, next: null } }
  const task = await service.create({ origin: 'panel', query: 'topic', sources: ['europepmc'], collectionLimit: 1, runNow: false })
  await service.run(task.id)
  const detail = await service.getDetail(task.id)
  assert.equal(detail.completeness?.state, 'incomplete')
  assert.equal(detail.completeness?.afterMergeFilter, 2)
  assert.equal(detail.completeness?.saved, 1)
  await service.update(task.id, { conditions: { collectionLimit: 3 } })
  await service.run(task.id, 'collect')
  assert.equal((await service.getDetail(task.id)).completeness?.saved, 2)
  assert.equal((await service.getDetail(task.id)).completeness?.state, 'complete')
  assert.equal(calls, 1)
})

test('HTTP exposes budgets, async collection, reproduction validation, import provenance and downloadable report', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'litsearch-coverage-http-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  await mkdir(join(dir, 'storages/dsh-plugin-litsearch/tasks'), { recursive: true })
  await writeFile(join(dir, 'storages/dsh-plugin-litsearch/tasks/isolated.json'), '{}')
  const original = PROVIDERS.europepmc.searchPage
  PROVIDERS.europepmc.searchPage = async (_q, _o, input) => {
    const offset = input?.kind === 'offset' ? input.value : 0
    return { entries: [{ record: record(offset + 1) }], reportedTotal: 2, returned: 1, normalized: 1, next: offset ? null : { kind: 'offset', value: 1 } }
  }
  const service = new TaskService()
  const handler = createHandler(service)
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = `http://127.0.0.1:${addr.port}/dsh-litsearch/api/`
  t.after(async () => {
    server.close(); service.dispose(); await service['store'].flush()
    PROVIDERS.europepmc.searchPage = original
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  })
  const request = async (path: string, body?: Record<string, unknown>, method = body ? 'POST' : 'GET', expected = 200) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-dsh-litsearch-write': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const result = await res.json()
    assert.equal(res.status, expected, JSON.stringify(result))
    return result.data
  }
  const task = await request('tasks', { query: 'topic', sources: ['europepmc'], runNow: false, pageBudget: 1, collectionLimit: 10, reproduction: { databases: ['PubMed', 'Scopus'], expectedDeduped: 2943 } }, 'POST', 201)
  assert.equal(task.conditions.pageBudget, 1)
  await request(`tasks/${task.id}/run`, { mode: 'current' }, 'POST', 202)
  await service.waitUntilIdle(task.id, 5000)
  const first = await request(`tasks/${task.id}`)
  assert.equal(first.completeness.runs[0].reportedTotal, 2)
  await request(`tasks/${task.id}/run`, { mode: 'collect' }, 'POST', 202)
  await service.waitUntilIdle(task.id, 5000)
  assert.equal((await request(`tasks/${task.id}`)).completeness.saved, 2)
  const content = Buffer.from('TY  - JOUR\nTI  - Imported Scopus paper\nDO  - 10.1234/external\nER  - \n').toString('base64')
  const metadata = { fileName: 'scopus.ris', database: 'Scopus', platform: 'Elsevier', searchedAt: '2024-12-01', query: 'TITLE-ABS-KEY(halitosis)', reportedTotal: 200, exportedCount: 5, filters: 'English, 2020–2024', content }
  const preview = await request(`tasks/${task.id}/ris/preview`, metadata)
  await request(`tasks/${task.id}/ris/commit`, { ...metadata, fingerprint: preview.fingerprint })
  const batches = await request(`tasks/${task.id}/ris`)
  assert.equal(batches[0].reportedTotal, 200)
  assert.equal(batches[0].exportedCount, 5)
  assert.equal(batches[0].platform, 'Elsevier')
  const secondSource = { ...metadata, database: 'Web of Science', platform: 'Clarivate' }
  const secondPreview = await request(`tasks/${task.id}/ris/preview`, secondSource)
  assert.notEqual(secondPreview.fingerprint, preview.fingerprint)
  await request(`tasks/${task.id}/ris/commit`, { ...secondSource, fingerprint: secondPreview.fingerprint })
  assert.equal((await request(`tasks/${task.id}/ris`)).length, 2)
  assert.equal((await service.results(task.id)).total, 3)
  const importedPaper = (await service.results(task.id)).papers.find((p) => p.doi === '10.1234/external')!
  assert.equal((await service.paperDetail(task.id, importedPaper.paperId)).risOrigins?.length, 2)
  const report = await request(`tasks/${task.id}/search-report`)
  assert.match(report, /2943/u)
  assert.match(report, /声明导出数量与文件题录数量不一致/u)
  assert.match(report, /TITLE-ABS-KEY/u)
  assert.match(report, /外部数据库导入（任务级批次，另计）/u)
  const md = await service.export(task.id, 'markdown')
  assert.match(md.content, /检索执行记录/u)
  await request(`tasks/${task.id}`, { conditions: { pageBudget: 0 } }, 'PATCH', 400)
  await request(`tasks/${task.id}`, { conditions: { queries: [{ text: 'sleep[tiab]' }] } }, 'PATCH')
  await request(`tasks/${task.id}/run`, { mode: 'collect' }, 'POST', 400)
  await request(`tasks/${task.id}/run`, { mode: 'current' }, 'POST', 400)
  await request(`tasks/${task.id}`, { conditions: { reproduction: null } }, 'PATCH')
  assert.equal((await request(`tasks/${task.id}`)).conditions.reproduction, null)
})

test('PubMed marks an unsplittable single-day API limit without claiming exhaustion', async (t) => {
  const original = globalThis.fetch
  let requestedMax = ''
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('efetch.fcgi')) return new Response(xml(['10000']))
    requestedMax = url.searchParams.get('retmax')!
    return Response.json({ esearchresult: { count: '10002', idlist: ['10000'] } })
  }
  t.after(() => { globalThis.fetch = original })
  const cursor = { kind: 'cursor' as const, value: JSON.stringify({ version: 1, total: 10002, ranges: [{ from: '2024-01-01', to: '2024-01-01', offset: 9999 }] }) }
  const page = await pubmed.searchPage!('topic', options, cursor)
  assert.equal(requestedMax, '1')
  assert.equal(page.stopReason, 'apiLimit')
  assert.equal(page.reportedTotal, 10002)
  assert.equal(page.next, null)
})

test('a one-page budget rotates across sources and query blocks on repeated resumes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'litsearch-fair-budget-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  await mkdir(join(dir, 'storages/dsh-plugin-litsearch/tasks'), { recursive: true })
  await writeFile(join(dir, 'storages/dsh-plugin-litsearch/tasks/isolated.json'), '{}')
  const originals = { pubmed: PROVIDERS.pubmed.searchPage, europepmc: PROVIDERS.europepmc.searchPage }
  const calls: string[] = []
  for (const source of ['pubmed', 'europepmc'] as const) {
    PROVIDERS[source].searchPage = async (query, _options, input) => {
      const offset = input?.kind === 'offset' ? input.value : 0
      calls.push(`${query}:${source}:${offset}`)
      const n = (source === 'pubmed' ? 100 : 200) + (query === 'second' ? 10 : 0) + offset
      return { entries: [{ record: { ...record(n), source } }], reportedTotal: 10, returned: 1, normalized: 1, next: { kind: 'offset', value: offset + 1 } }
    }
  }
  const service = new TaskService()
  t.after(async () => {
    service.dispose(); await service['store'].flush()
    for (const source of ['pubmed', 'europepmc'] as const) PROVIDERS[source].searchPage = originals[source]
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  })
  const task = await service.create({ origin: 'panel', queries: [{ text: 'first' }, { text: 'second' }], sources: ['pubmed', 'europepmc'], runNow: false, collectionMode: 'continuous', collectionLimit: 100, pageBudget: 1 })
  await service.run(task.id)
  for (let i = 0; i < 7; i++) await service.run(task.id, 'collect')
  assert.deepEqual(calls, [
    'first:pubmed:0', 'first:europepmc:0', 'second:pubmed:0', 'second:europepmc:0',
    'first:pubmed:1', 'first:europepmc:1', 'second:pubmed:1', 'second:europepmc:1',
  ])
  const detail = await service.getDetail(task.id)
  assert.equal(detail.rounds.length, 1)
  assert.equal(detail.completeness?.saved, 8)
  assert.deepEqual(detail.completeness?.runs.map((r) => r.pages), [2, 2, 2, 2])
})
