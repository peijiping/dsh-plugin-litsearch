import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { SaveSubmission, SubmissionComparison, SubmissionPaper, SubmissionPreview, SubmissionSnapshot, SubmissionSummary } from '../src/search/submission.ts'

const source = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(context.parentURL?.startsWith(source) && specifier.startsWith('.') && specifier.endsWith('.js')
      ? specifier.slice(0, -3) + '.ts' : specifier, context)
  },
})
const { createHandler } = await import('../src/host/router.ts')
const { TaskService } = await import('../src/host/tasks/service.ts')
const { compareSubmission, distinctSubmissionPapers } = await import('../src/host/tasks/submission-compare.ts')
const { getSettings, setSettingsReader, ROUTE_PREFIX, WRITE_HEADER } = await import('../src/search/config.ts')
hook.deregister()

test('投稿清单通过实际 HTTP 归档跨任务结果和选用材料，返修对比与重启后均可读取', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-submission-'))
  const dataDir = join(root, 'storages', 'dsh-plugin-litsearch')
  const previousHome = process.env.DSH_HOME
  const settings = getSettings()
  const liveFetch = globalThis.fetch
  process.env.DSH_HOME = root
  await mkdir(join(dataDir, 'tasks'), { recursive: true })
  // Avoid probing/migrating the user's live task store.
  await writeFile(join(dataDir, 'tasks', 'isolated.json'), '{}')
  setSettingsReader(() => ({ ...settings, autoDownloadPdf: false, pdfRoot: join(root, 'pdfs') }))
  const paper = (title: string, suffix: string) => ({ title: [title], DOI: '10.5555/' + suffix, type: 'journal-article' })
  const a = paper('Exercise Trial', 'exercise')
  const b = paper('Adherence Analysis', 'adherence')
  const c = paper('Follow-up Report', 'follow-up')
  const correction = paper('Corrected Adherence Analysis', 'correction')
  const supplement = Buffer.from('Measure,Value\nWalk distance,320\n')
  const pdf = Buffer.from('%PDF-1.4\nexample original text\nstartxref\n0\n%%EOF\n')
  const updatedPdf = Buffer.from('%PDF-1.4\nupdated text with new data\nstartxref\n0\n%%EOF\n')
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname === 'www.ebi.ac.uk' || url.hostname === 'www.ebi.ac.uk:443') {
      return Promise.resolve(new Response('fixture timeout', { status: 504 }))
    }
    if (url.hostname !== 'api.crossref.org') return liveFetch(input, init)
    const query = url.searchParams.get('query.bibliographic') ?? url.searchParams.get('query') ?? ''
    const items = query.includes('revision') ? [a, c, correction] : query.includes('secondary') ? [b] : [a]
    return Promise.resolve(Response.json({ message: { 'total-results': items.length, items } }))
  }

  let service = new TaskService()
  let handler = createHandler(service)
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  t.after(async () => {
    service.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    globalThis.fetch = liveFetch
    setSettingsReader(() => settings)
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port + ROUTE_PREFIX
  async function request<T>(path: string, payload?: object, status = 200): Promise<T> {
    const response = await liveFetch(base + path, payload && {
      method: 'POST', headers: { 'content-type': 'application/json', [WRITE_HEADER]: '1' }, body: JSON.stringify(payload),
    })
    const json = await response.json()
    assert.equal(response.status, status, JSON.stringify(json))
    return (json.ok ? json.data : json.error) as T
  }
  async function upload(path: string, contents: Buffer, type: string): Promise<void> {
    const response = await liveFetch(base + path, {
      method: 'POST', headers: { 'content-type': type, [WRITE_HEADER]: '1' }, body: contents,
    })
    assert.equal(response.status, 200, await response.text())
  }
  const first = await service.create({ query: 'initial', sources: ['crossref'], origin: 'panel', runNow: false })
  const second = await service.create({ query: 'secondary', sources: ['crossref'], origin: 'panel', runNow: false })
  await service.run(first.id)
  await service.run(second.id)
  const paperId = (await service.get(first.id)).result.papers[0].paperId
  const path = '/tasks/' + first.id
  const paperPath = path + '/papers/' + paperId
  await request(path + '/annotate', { papers: [{ paperId, screening: 'included' }] })
  await request(paperPath + '/report-notes', {
    screeningReason: 'Matches inclusion criteria', readVersion: 'journal v1', studyId: 'Trial-001', studyBasis: 'Publisher registration',
  })
  await upload(paperPath + '/material', pdf, 'application/pdf')
  await upload(paperPath + '/report-file?role=supplement&name=appendix.csv', supplement, 'application/octet-stream')
  await upload(paperPath + '/report-file?role=correction&name=unused.txt', Buffer.from('not selected'), 'application/octet-stream')

  const refs = [first, second].map((task) => ({ taskId: task.id, roundId: 'r1' }))
  function saveInput(preview: SubmissionPreview, id: string): SaveSubmission {
    return {
      id, name: 'First submission', projectId: first.id,
      rounds: preview.rounds.map(({ taskId, roundId, rev }) => ({ taskId, roundId, rev })),
      materials: preview.papers.flatMap((entry) => entry.materials.flatMap((file) =>
        file.role !== 'correction' && file.token ? [{ key: file.key, token: file.token }] : [])),
    }
  }
  const preview = await request<SubmissionPreview>('/submissions/preview', { rounds: refs })
  assert.equal(preview.papers.length, 2)
  assert.equal(preview.papers[0].positions[0].source, 'crossref')
  assert.equal(preview.papers[0].notes?.readVersion, 'journal v1')
  assert.equal(preview.papers[0].materials.length, 3)
  const taskState = (await service.get(first.id)).states[paperId]
  taskState.zoteroTransfers = [{
    baseUrl: 'http://127.0.0.1:23119', targetName: 'Research archive', targetId: 'target',
    library: 'user', collectionKey: 'COLLECTION', collection: 'done',
    parent: { status: 'done', key: 'ITEM' }, attachment: { status: 'done', key: 'PDF' },
  }]
  const oldPath = taskState.pdfFile!
  await writeFile(oldPath, updatedPdf)
  const failure = await request<{ message: string }>('/submissions', saveInput(preview, 'initial'), 409)
  assert.match(failure.message, /附件/u)
  assert.deepEqual(await request('/submissions'), [])

  await writeFile(oldPath, pdf)
  const retry = saveInput(await request('/submissions/preview', { rounds: refs }), 'initial')
  const saved = await Promise.all([
    request<SubmissionSummary>('/submissions', retry, 201),
    request<SubmissionSummary>('/submissions', retry, 201),
  ])
  assert.deepEqual(saved[0], saved[1])
  assert.equal(saved[0].paperCount, 2)
  assert.equal(saved[0].materialCount, 2)
  const savedPath = '/submissions/' + first.id + '/initial'
  const before = await request<SubmissionSnapshot>(savedPath)
  assert.deepEqual(before.papers[0].materials.map((file) => file.role), ['main', 'supplement'])
  assert.equal(before.papers[0].screening, 'included')
  assert.equal(before.papers[0].notes?.readVersion, 'journal v1')
  assert.deepEqual(before.papers[0].zotero, [{
    target: 'Research archive', library: 'user', collectionKey: 'COLLECTION', itemKey: 'ITEM', attachmentKeys: ['PDF'],
  }])
  assert.equal(before.rounds[0].conditions.queries[0].text, 'initial')
  await request('/submissions', { ...retry, name: 'Different content' }, 409)
  assert.equal((await request<SubmissionSummary[]>('/submissions')).length, 1)

  await request(path + '/annotate', { papers: [{ paperId, screening: 'excluded' }] })
  await upload(paperPath + '/material', updatedPdf, 'application/pdf')
  await service.update(first.id, { conditions: { queries: [{ text: 'revision' }], sources: ['crossref', 'europepmc'] } })
  await service.run(first.id)
  const revised = await service.get(first.id)
  const newCorrection = revised.result.papers.find((entry) => entry.doi === correction.DOI)!
  await request(path + '/papers/' + newCorrection.paperId + '/report-notes', {
    versionOf: b.DOI, versionBasis: 'Publisher correction DOI',
  })
  const report = await request<SubmissionComparison>(savedPath + '/compare', { rounds: [{ taskId: first.id, roundId: 'r2' }] })
  assert.deepEqual(report.added.map((entry) => entry.paper.doi), [c.DOI])
  assert.equal(report.common[0].previous.screening, 'included')
  assert.deepEqual(report.missing.map((entry) => entry.paper.doi), [b.DOI])
  assert.deepEqual(report.versions.map((entry) => [entry.current.paper.doi, entry.basis]), [[correction.DOI, 'Publisher correction DOI']])
  assert.ok(report.needsFullText.some((entry) => entry.paper.doi === c.DOI))
  assert.ok(report.current[0].sources.some((entry) => entry.id === 'europepmc' && !entry.ok))
  assert.equal(report.previous[0].conditions.queries[0].text, 'initial')
  assert.equal(report.current[0].conditions.queries[0].text, 'revision')

  const ris = Buffer.from('TY  - JOUR\nTI  - Later import\nDO  - 10.5555/later\nER  - ')
  const imports = await request<{ fingerprint: string }>(path + '/ris/preview', {
    content: ris.toString('base64'), database: 'Later batch', fileName: 'later.ris',
  })
  await request(path + '/ris/commit', {
    content: ris.toString('base64'), database: 'Later batch', fileName: 'later.ris', fingerprint: imports.fingerprint,
  })
  const historical = await request<SubmissionPreview>('/submissions/preview', { rounds: [refs[0]] })
  assert.deepEqual(historical.papers.map((entry) => [entry.paper.doi, entry.screening]), [[a.DOI, 'excluded']])
  await service.selectRound(first.id, 'r1', 'switch')
  const activeHistorical = await request<SubmissionPreview>('/submissions/preview', { rounds: [refs[0]] })
  assert.deepEqual(activeHistorical.papers, historical.papers)
  assert.deepEqual(activeHistorical.rounds[0].risBatches, historical.rounds[0].risBatches)
  await service.remove(first.id)
  await service.remove(second.id)
  await service.cleanup('pdf')
  await rm(oldPath, { force: true })
  service.dispose()
  service = new TaskService()
  handler = createHandler(service)
  assert.deepEqual(await request(savedPath), before)
  for (const [index, expected] of [pdf, supplement].entries()) {
    const file = before.papers[0].materials[index]
    assert.deepEqual(await readFile(join(dataDir, 'submissions', first.id, file.path!)), expected)
    const response = await liveFetch(base + savedPath + '/materials/' + file.sha256)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-disposition') ?? '', /attachment/)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected)
  }
})

function reference(paperId: string, doi: string, pmid: string, arxivVersionId?: string): SubmissionPaper {
  return {
    taskId: 'task', roundId: 'r1', aliases: [], positions: [], zotero: [], materials: [],
    paper: {
      paperId, doi, title: 'A title', sourceId: paperId, authors: [], year: 2025, venue: '', type: 'journal-article',
      ids: { doi, pmid, pmcid: '', arxivId: arxivVersionId ? '2401.00001' : '' }, arxivVersionId,
      url: '', hitSources: [], matchedQueries: [],
    },
  }
}

test('冲突标识保留待核对，已知 arXiv 版本变化不会合并成共有', () => {
  const left = reference('a', '10.5555/a', '')
  const bridge = reference('b', '10.5555/a', '11')
  const conflict = reference('c', '10.5555/c', '11')
  assert.equal(distinctSubmissionPapers([left, bridge, conflict]).length, 2)
  const before = reference('v', '', '', '2401.00001v1')
  const after = reference('v', '', '', '2401.00001v2')
  const out = compareSubmission({ papers: [before, left], rounds: [] }, { papers: [after, conflict], rounds: [] })
  assert.equal(out.common.length, 0)
  assert.deepEqual(out.versions.map((entry) => entry.basis), ['2401.00001v1 → 2401.00001v2'])
  assert.ok(out.pending.some((entry) => entry.current === conflict && entry.previous === left))
})
