import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
const { literatureTools } = await import('../src/host/tools.ts')
const { getSettings, setSettingsReader, ROUTE_PREFIX, SESSION_HEADER, WRITE_HEADER } = await import('../src/search/config.ts')
hooks.deregister()

test('模型和面板使用同一会话、历史轮次、补录、PDF 与实际下载结果', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-model-'))
  const oldHome = process.env.DSH_HOME
  const oldSettings = getSettings()
  const originalFetch = globalThis.fetch
  process.env.DSH_HOME = root
  const isolated = join(root, 'storages', 'dsh-plugin-litsearch', 'tasks')
  await mkdir(isolated, { recursive: true })
  await writeFile(join(isolated, 'isolated.json'), '{}')
  setSettingsReader(() => ({ ...oldSettings, pdfRoot: join(root, 'pdfs'), autoDownloadPdf: false, ncbiApiKey: 'fixture-key' }))
  const pdf = Buffer.from('%PDF-1.4\nstartxref\n0\n%%EOF\n')
  const ris = Buffer.from('TY  - JOUR\nTI  - Imported from chat\nDO  - 10.5555/chat-ris\nER  -\nTY  - JOUR\nER  -\n')
  const appendix = Buffer.from('Appendix from chat')
  const fakeDoi = '10.5555/model-supplement'
  let upstream = 0
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname === 'api.crossref.org') {
      upstream += 1
      return Promise.resolve(Response.json({
        message: url.pathname === '/works' ? { 'total-results': 1, items: [
          { DOI: '10.5555/result-' + upstream, title: ['Search record ' + upstream] },
        ] } : { DOI: fakeDoi, title: ['Supplemented paper'] },
      }))
    }
    return originalFetch(input, init)
  }
  const service = new TaskService()
  const handler = createHandler(service)
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    service.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    globalThis.fetch = originalFetch
    setSettingsReader(() => oldSettings)
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(root, { recursive: true, force: true })
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = 'http://127.0.0.1:' + addr.port + ROUTE_PREFIX
  const command = (verb: string, path: string, session: string, body?: unknown) => originalFetch(base + path, {
    method: verb,
    headers: { [SESSION_HEADER]: session, ...(body === undefined ? {} : {
      [WRITE_HEADER]: '1', 'content-type': 'application/json',
    }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, ...await res.json() }))
  let update: unknown
  let attachmentName: string | undefined
  const definitions = literatureTools(service, {
    updateSettings: async (patch, reset) => { update = { patch, reset } },
    sessionFiles: () => ({
      async open(id) {
        assert.equal(id, 'session-a')
        return {
          async close() {},
          async read() {
            return { events: ['old.pdf', 'references.ris', 'appendix.txt', 'latest.pdf'].map((name) => ({
              type: 'user/message',
              data: { source: { kind: 'user' }, content: [
                { type: 'file', attachment: { attachmentId: 'sha256:' + name, name, bytes: name.endsWith('.ris') ? ris.length : name.endsWith('.txt') ? appendix.length : pdf.length } },
              ] },
            })) }
          },
        }
      },
    }),
    attachments: () => ({
      async *readFileStream(ref) {
        attachmentName = ref.name
        const bytes = ref.name.endsWith('.ris') ? ris : ref.name.endsWith('.txt') ? appendix : pdf
        yield bytes.subarray(0, 5)
        yield bytes.subarray(5)
      },
    }),
  })
  const call = async (tool: string, args: Record<string, unknown>, session = 'session-a') => {
    const definition = definitions.find((entry) => entry.name === 'literature_' + tool)
    assert.ok(definition, tool)
    return (await definition.execute(args, { agent: { id: session } })).text
  }
  const a = await service.create({ query: 'First query', sources: ['crossref'], title: 'Task A', origin: 'panel', runNow: false })
  await service.run(a.id)
  await service.update(a.id, { conditions: { queries: [{ text: 'Second query' }], yearFrom: 2020 } })
  await service.run(a.id)
  const b = await service.create({ query: 'Other query', sources: ['crossref'], title: 'Task B', origin: 'panel', runNow: false })
  await command('POST', `tasks/${a.id}/activate`, 'session-a', {})
  await command('POST', `tasks/${b.id}/activate`, 'session-b', {})
  assert.match(await call('task', { action: 'current' }), /Task A/)
  assert.match(await call('task', { action: 'current' }, 'session-b'), /Task B/)

  const queriesBefore = upstream
  assert.match(await call('round', { action: 'switch', round: 1 }), /第 1 轮/)
  assert.match(await call('task', { action: 'get' }), /Search record 1/)
  assert.equal(upstream, queriesBefore)
  const report = JSON.parse(await call('round', { action: 'report', round: 1 }))
  assert.equal(report.conditions.queries[0].text, 'First query')
  assert.equal(report.runs[0].source, 'crossref')
  const switchedEvent = await command('GET', 'events?sinceRev=0', 'session-a')
  const switchView = switchedEvent.data.panel.find((entry: { action: string }) => entry.action === 'view')
  assert.equal(switchView.roundId, 'r1')
  assert.equal((await command('GET', 'events?sinceRev=0', 'session-b')).data.panel, undefined)

  assert.match(await call('task', { action: 'supplement', identifier: fakeDoi, round: 1 }), /补录成功/)
  assert.match(await call('task', { action: 'supplement', identifier: fakeDoi }), /无需补录/)
  await assert.rejects(call('task', { action: 'supplement', identifier: fakeDoi, round: 2 }), /不是当前轮/)
  const filtered = await call('task', { action: 'get', supplementedOnly: true })
  assert.match(filtered, /手工补录.*Supplemented paper/)
  assert.doesNotMatch(filtered, /Search record 1/)
  const detail = JSON.parse(await call('paper', { action: 'get', identifier: fakeDoi }))
  assert.equal(detail.taskId, a.id)
  const attachment = JSON.parse(await call('paper', { action: 'attachPdf', identifier: fakeDoi }))
  assert.equal(attachmentName, 'latest.pdf')
  assert.deepEqual(await readFile(attachment.path), pdf)

  assert.equal((await command('POST', 'view', 'session-a', {
    taskId: a.id, pageIndex: 0, pageSize: 20, total: 2, roundId: 'r1', selectedIds: [detail.paper.paperId], rev: a.rev,
  })).status, 200)
  assert.match(await call('scope', { scope: 'selected' }), /Supplemented paper/)
  const download = await call('download', { scope: 'selected', reason: '已勾选', dir: dirname(attachment.path) })
  const batchId = download.match(/batchId=([\w-]+)/)?.[1]
  const commandId = download.match(/commandId=([\w-]+)/)?.[1]
  assert.ok(batchId)
  assert.ok(commandId)
  const transfer = async () => JSON.parse(await call('transfer', { action: 'status', batchId }))
  let batchStatus = await transfer()
  assert.equal(batchStatus.total, 1)
  const waitStart = Date.now()
  while (batchStatus.status !== 'completed' && Date.now() - waitStart < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    batchStatus = await transfer()
  }
  assert.equal(batchStatus.status, 'completed')
  // 测试 PDF 没有可提取文本：保存成功但身份无法确认，归为 saved-unverified。
  assert.equal(batchStatus.counts.saved + batchStatus.counts['saved-unverified'], 1)
  const dl = await command('POST', `tasks/${a.id}/papers/${detail.paper.paperId}/download`, 'session-a', {})
  assert.equal(dl.data.skipped, true)
  await assert.rejects(call('transfer', { action: 'status', commandId }, 'session-b'), /没有这条/)
  assert.equal(JSON.parse(await call('paper', { action: 'detachPdf', identifier: fakeDoi })).associated, false)

  // 模型导入与面板读取、面板导入与模型读取，均复用同一业务和事件。
  const attachments = JSON.parse(await call('import', { action: 'attachments' }))
  assert.deepEqual(attachments.map((entry: { name: string }) => entry.name), ['references.ris'])
  const importArgs = { attachment: 'references.ris', database: 'External library', searchedAt: '2026-11-29', query: 'original strategy' }
  const preview = JSON.parse(await call('import', { action: 'preview', ...importArgs }))
  assert.equal(preview.added, 1)
  assert.equal(preview.issues.length, 1)
  assert.equal((await service.get(a.id)).result.papers.some((paper) => paper.doi === '10.5555/chat-ris'), false)
  await assert.rejects(call('import', { action: 'commit', ...importArgs }), /fingerprint/)
  await assert.rejects(call('import', { action: 'preview', ...importArgs, searchedAt: '2026-02-30' }), /有效/)
  await assert.rejects(call('import', { action: 'commit', ...importArgs, fingerprint: 'a'.repeat(64) }), /重新预览/)
  const imported = JSON.parse(await call('import', { action: 'commit', ...importArgs, fingerprint: preview.fingerprint }))
  assert.equal(imported.added, 1)
  assert.match(await call('task', { action: 'get' }), /Imported from chat/)
  const batches = await command('GET', `tasks/${a.id}/ris`, 'session-a')
  assert.equal(batches.data[0].database, 'External library')
  assert.equal(batches.data[0].issues[0].code, 'missingTitle')
  const duplicateImport = await command('POST', `tasks/${a.id}/ris/commit`, 'session-a', {
    ...importArgs, content: ris.toString('base64'), fileName: 'references.ris', fingerprint: preview.fingerprint,
  })
  assert.equal(duplicateImport.data.alreadyImported, true)
  assert.equal(JSON.parse(await call('import', { action: 'batches' })).length, 1)
  assert.equal((await command('GET', 'events?sinceRev=0', 'session-b')).data.panel, undefined)

  let reportDetail = JSON.parse(await call('report', { action: 'get', paperId: detail.paper.paperId }))
  const noteRev = reportDetail.rev
  reportDetail = JSON.parse(await call('report', { action: 'notes', paperId: detail.paper.paperId, rev: noteRev, notes: {
    readVersion: 'Published version', studyId: 'Study A', studyBasis: 'Same registered trial',
  } }))
  const paperRoute = `tasks/${a.id}/papers/${detail.paper.paperId}`
  const panelNotes = await command('POST', paperRoute + '/report-notes', 'session-a', {
    rev: reportDetail.rev, readVersion: 'Published version', studyId: 'Study A', studyBasis: 'Same registered trial', screeningReason: 'Eligible population',
  })
  assert.equal(panelNotes.status, 200)
  await assert.rejects(call('report', { action: 'notes', paperId: detail.paper.paperId, rev: noteRev, notes: { readVersion: 'stale' } }), /变化/)
  reportDetail = JSON.parse(await call('report', { action: 'get', paperId: detail.paper.paperId }))
  assert.equal(reportDetail.state.submissionNotes.screeningReason, 'Eligible population')
  const changed = JSON.parse(await call('report', { action: 'notes', paperId: detail.paper.paperId, rev: reportDetail.rev, notes: { readVersion: 'Verified final version' } }))
  assert.equal(changed.state.submissionNotes.screeningReason, 'Eligible population')
  const reportWithFile = JSON.parse(await call('report', { action: 'attachFile', paperId: detail.paper.paperId, attachment: 'appendix.txt', role: 'supplement' }))
  const hash = reportWithFile.state.reportMaterials[0].sha256
  assert.equal((await command('GET', paperRoute, 'session-a')).data.state.reportMaterials[0].sha256, hash)

  const submissionRounds = JSON.parse(await call('submission', { action: 'rounds' }))
  assert.equal(submissionRounds.taskId, a.id)
  const refs = [{ taskId: a.id, roundId: 'r1' }]
  const submissionPreview = JSON.parse(await call('submission', { action: 'preview', rounds: refs }))
  const materials = submissionPreview.papers.flatMap((entry: { materials: { key: string; token: string }[] }) => entry.materials)
    .filter((entry: { token: string }) => entry.token).map(({ key, token }: { key: string; token: string }) => ({ key, token }))
  assert.equal(materials.length, 1)
  const saveArgs = { projectId: a.id, id: submissionPreview.requestId, name: 'Model submission', rounds: submissionPreview.rounds.map(({ taskId, roundId, rev }: { taskId: string; roundId: string; rev: number }) => ({ taskId, roundId, rev })), materials }
  const saved = JSON.parse(await call('submission', { action: 'save', ...saveArgs }))
  assert.equal(saved.materialCount, 1)
  assert.deepEqual(JSON.parse(await call('submission', { action: 'save', ...saveArgs })), saved)
  const panelSnapshot = await command('GET', `submissions/${a.id}/${saved.id}`, 'session-a')
  assert.equal(panelSnapshot.data.papers.find((entry: { paper: { paperId: string } }) => entry.paper.paperId === detail.paper.paperId).notes.readVersion, 'Verified final version')
  const exported = JSON.parse(await call('submission', { action: 'material', projectId: a.id, id: saved.id, sha256: hash }))
  assert.deepEqual(await readFile(exported.path), appendix)
  const modelList = JSON.parse(await call('submission', { action: 'list', limit: 1 }))
  assert.equal(modelList.items[0].id, saved.id)
  const pagedSnapshot = JSON.parse(await call('submission', { action: 'get', projectId: a.id, id: saved.id, limit: 1 }))
  assert.equal(pagedSnapshot.items.length, 1)
  assert.ok(pagedSnapshot.total > 1)
  assert.equal(pagedSnapshot.nextOffset, 1)
  await call('report', { action: 'removeFile', paperId: detail.paper.paperId, role: 'supplement', sha256: hash })
  // 冻结后的附件仍可读取，旧预览不能保存成新清单。
  assert.deepEqual(await readFile(JSON.parse(await call('submission', { action: 'material', projectId: a.id, id: saved.id, sha256: hash })).path), appendix)
  await assert.rejects(call('submission', { action: 'save', ...saveArgs, id: 'stale-preview' }), /重新预览/)
  const comparison = JSON.parse(await call('submission', { action: 'compare', projectId: a.id, id: saved.id, rounds: refs, category: 'common' }))
  assert.ok(comparison.counts.common > 0)
  assert.equal(comparison.counts.missing, 0)
  // 模型对比结果、页面基准和轮次保持一致；展示状态在客户端确认之前仍是 pending。
  assert.equal(comparison.panelStatus, 'pending')
  assert.equal(JSON.parse(await call('panel', { action: 'status', commandId: comparison.commandId })).status, 'pending')
  const comparisonEvents = await command('GET', 'events?sinceRev=0', 'session-a')
  const submissionCommand = comparisonEvents.data.panel.find((entry: { commandId: string }) => entry.commandId === comparison.commandId)
  assert.equal(submissionCommand.comparison.mode, 'submission')
  assert.equal(submissionCommand.comparison.baseline.id, saved.id)
  assert.equal(submissionCommand.comparison.category, 'common')
  const panelComparison = await command('POST', `submissions/${a.id}/${saved.id}/compare`, 'session-a', { rounds: refs })
  assert.deepEqual(submissionCommand.comparison.report, panelComparison.data)
  const countComparisonCommands = async () => (await command('GET', 'events?sinceRev=0', 'session-a')).data.panel.filter((entry: { action: string }) => entry.action === 'comparison').length
  const commandCount = await countComparisonCommands()
  await call('submission', { action: 'compare', projectId: a.id, id: saved.id, rounds: refs, category: 'common', offset: 1 })
  assert.equal(await countComparisonCommands(), commandCount)
  const comparisonContext = { mode: 'submission', projectId: a.id, id: saved.id, rounds: refs, category: 'common' }
  const snapshot = { taskId: a.id, pageIndex: 0, pageSize: 20, total: a.result.papers.length, roundId: 'r1', rev: a.rev, selectedIds: [], comparison: comparisonContext }
  assert.equal((await command('POST', 'view', 'session-a', snapshot)).status, 200)
  assert.deepEqual(JSON.parse(await call('panel', { action: 'view' })).snapshot.comparison, comparisonContext)
  assert.equal((await command('POST', `panel/${comparison.commandId}`, 'session-b', { accepted: true })).status, 404)
  assert.equal((await command('POST', `panel/${comparison.commandId}`, 'session-a', { accepted: true })).data.status, 'done')
  assert.equal(JSON.parse(await call('panel', { action: 'status', commandId: comparison.commandId })).status, 'done')
  assert.equal((await command('POST', 'view', 'session-a', { ...snapshot, comparison: { mode: 'invalid' } })).status, 400)
  const beforeCompareSearches = upstream
  const taskComparison = await call('task', { action: 'compare', withTaskId: b.id })
  const taskComparisonId = taskComparison.match(/commandId=([\w-]+)/)?.[1]
  assert.ok(taskComparisonId)
  const taskComparisonEvents = await command('GET', 'events?sinceRev=0', 'session-a')
  const taskComparisonCommand = taskComparisonEvents.data.panel.find((entry: { commandId: string }) => entry.commandId === taskComparisonId)
  assert.equal(taskComparisonCommand.comparison.mode, 'task')
  assert.equal(taskComparisonCommand.comparison.report.withTaskId, b.id)
  const taskPanelReport = await command('GET', `tasks/${a.id}/compare?with=${b.id}`, 'session-a')
  assert.deepEqual(taskComparisonCommand.comparison.report, taskPanelReport.data)
  assert.equal(upstream, beforeCompareSearches)
  assert.equal((await command('POST', 'view', 'session-a', { ...snapshot, comparison: { mode: 'task', withTaskId: b.id } })).status, 200)
  assert.deepEqual(JSON.parse(await call('panel', { action: 'view' })).snapshot.comparison, { mode: 'task', withTaskId: b.id })
  assert.equal((await command('GET', 'events?sinceRev=0', 'session-b')).data.panel, undefined)
  const panelPreview = await command('POST', 'submissions/preview', 'session-a', { rounds: refs })
  const panelSave = await command('POST', 'submissions', 'session-a', {
    projectId: a.id, id: 'panel-submission', name: 'Panel submission', materials: [],
    rounds: panelPreview.data.rounds.map(({ taskId, roundId, rev }: { taskId: string; roundId: string; rev: number }) => ({ taskId, roundId, rev })),
  })
  assert.equal(panelSave.status, 201)
  assert.equal(JSON.parse(await call('submission', { action: 'get', projectId: a.id, id: 'panel-submission' })).name, 'Panel submission')
  const researchEvents = await command('GET', 'events?sinceRev=0', 'session-a')
  assert.ok(researchEvents.data.panel.some((entry: { action: string; submissionSaved?: boolean }) => entry.action === 'research' && entry.submissionSaved))

  const beforeDraft = upstream
  assert.match(await call('round', { action: 'draft', round: 2 }), /第 3 轮草稿/)
  assert.equal(a.conditions.yearFrom, 2020)
  assert.equal(a.status, 'draft')
  assert.deepEqual(a.result.papers.map((paper) => paper.doi), ['10.5555/chat-ris']) // RIS 为任务级来源，草稿也保留
  assert.match(await call('round', { action: 'newTask', round: 2, title: 'Independent copy' }), /Independent copy/)
  assert.equal(upstream, beforeDraft)
  const copy = await service.currentTask('session-a')
  assert.notEqual(copy?.id, a.id)
  assert.deepEqual(copy?.conditions, a.conditions)

  assert.doesNotMatch(await call('settings', { action: 'get' }), /fixture-key/)
  await call('settings', { action: 'update', patch: { defaultPageSize: 24 }, reset: ['defaultSort'] })
  assert.deepEqual(update, { patch: { defaultPageSize: 24 }, reset: ['defaultSort'] })
  const deletion = await call('settings', { action: 'deleteTask', taskId: copy?.id })
  const deletionId = deletion.match(/commandId=([\w-]+)/)?.[1]
  assert.ok(deletionId)
  assert.equal((await command('POST', `panel/${deletionId}`, 'session-b', { accepted: true })).status, 404)
  assert.equal((await service.get(copy!.id)).title, 'Independent copy')
  assert.equal((await command('POST', `panel/${deletionId}`, 'session-a', { accepted: true })).data.status, 'done')
  assert.equal((await command('POST', `panel/${deletionId}`, 'session-a', { accepted: true })).data.status, 'done')
  await assert.rejects(service.get(copy!.id), /不存在/)
})
