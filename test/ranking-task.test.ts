import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { PaperRecord } from '../src/search/types.ts'
import type { ProviderPage } from '../src/search/evidence.ts'

const root = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { TaskService } = await import('../src/host/tasks/service.ts')
const { RankService } = await import('../src/host/rank/service.ts')
const { createHandler } = await import('../src/host/router.ts')
const { literatureTools } = await import('../src/host/tools.ts')
const { PROVIDERS } = await import('../src/search/providers/index.ts')
const { getSettings, setSettingsReader, ROUTE_PREFIX, WRITE_HEADER } = await import('../src/search/config.ts')
const { rankOrderHash, orderHash } = await import('../src/search/ranking.ts')
hook.deregister()

const record = (id: number): PaperRecord => ({
  source: 'europepmc',
  sourceId: String(id),
  ids: { doi: `10.1234/r${id}`, pmid: String(id), pmcid: '', arxivId: '' },
  doi: `10.1234/r${id}`,
  title: `Study ${id}`,
  authors: [],
  year: 2024,
  venue: '',
  url: `https://europepmc.org/article/MED/${id}`,
  abstract: id === 4 ? '' : `Abstract for study ${id} about sleep memory`,
  citedBy: null,
  openAccess: true,
  pdfUrl: '',
  type: 'Journal Article',
})

function dynamicLlm(state: { mode: 'normal' | 'hang' } = { mode: 'normal' }) {
  return {
    listProviders: () => [{ id: 'fake' }],
    listModels: async () => [{ id: 'fake-model' }],
    async prepareCall() {
      return {
        config: { temperature: 0 },
        stream: (options: Record<string, unknown>) => {
          const signal = options['signal'] as AbortSignal | undefined
          if (state.mode === 'hang') {
            return {
              async *[Symbol.asyncIterator]() {
                await new Promise<void>((_resolve, reject) => {
                  const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
                  if (signal?.aborted === true) abort()
                  else signal?.addEventListener('abort', abort, { once: true })
                })
              },
            }
          }
          const messages = options['messages'] as { content: { text?: string }[] }[]
          const user = messages[0]?.content?.map((part) => part.text ?? '').join('') ?? ''
          const system = String(options['system'] ?? '')
          let output: string
          if (system.includes('学术文献推荐理由助手')) {
            output = JSON.stringify({
              entries: [
                { group: 'matches', claim: '主题', explanation: '与睡眠记忆相关', evidence: { field: 'abstract', quote: 'Abstract for study' } },
                { group: 'matches', claim: '线索', explanation: '编造的引文', evidence: { field: 'abstract', quote: 'not present in abstract' } },
                { group: 'matches', claim: '研究设计', explanation: '随机对照试验', evidence: { field: 'title', quote: 'Study' } },
              ],
            })
          } else {
            const match = user.match(/候选论文[^\n]*\n(\[[\s\S]*?\])\n\n请输出/u)
            const candidates = match === null ? [] : JSON.parse(match[1]!) as { paperId: string }[]
            const scores = [70, 90, 90, 50, 40]
            output = JSON.stringify({
              items: candidates.map((candidate, index) => ({
                paperId: candidate.paperId,
                score: scores[index] ?? 50,
                verdict: `judgment ${index}`,
              })).concat([{ paperId: 'ghost', score: 99 }]),
            })
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text-delta', text: '```json\n' + output + '\n```' }
            },
          }
        },
      }
    },
  }
}

async function pollJob(service: InstanceType<typeof TaskService>, taskId: string, timeoutMs = 3000) {
  const started = Date.now()
  for (;;) {
    const result = await service.listRankings(taskId)
    const job = result.jobs[0]
    if (job === undefined || job.status !== 'running') return { job, result }
    if (Date.now() - started > timeoutMs) throw new Error('ranking job timeout')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function setup(t: test.TestContext, llmState: { mode: 'normal' | 'hang' } = { mode: 'normal' }) {
  const dir = await mkdtemp(join(tmpdir(), 'litsearch-rank-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  await mkdir(join(dir, 'storages/dsh-plugin-litsearch/tasks'), { recursive: true })
  await writeFile(join(dir, 'storages/dsh-plugin-litsearch/tasks/isolated.json'), '{}')
  const settings = getSettings()
  setSettingsReader(() => ({ ...settings, autoDownloadPdf: false }))
  const original = PROVIDERS.europepmc.searchPage
  PROVIDERS.europepmc.searchPage = async (): Promise<ProviderPage> => ({
    entries: [1, 2, 3, 4].map((id) => ({ record: record(id) })),
    reportedTotal: 4,
    returned: 4,
    normalized: 4,
    next: null,
  })
  const llm = dynamicLlm(llmState)
  const rankService = new RankService({ getLlm: () => llm, llm, timeoutMs: 2_000 })
  const service = new TaskService({ rankService })
  t.after(async () => {
    service.dispose()
    await service['store'].flush()
    PROVIDERS.europepmc.searchPage = original
    setSettingsReader(() => settings)
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  })
  const task = await service.create({ origin: 'panel', query: 'sleep', sources: ['europepmc'], runNow: false })
  await service.run(task.id)
  const ready = await service.get(task.id)
  assert.equal(ready.result.papers.length, 4)
  return { service, taskId: task.id, roundId: ready.activeRoundId!, papers: ready.result.papers, llmState }
}

test('B01+ B02 + B04：排序快照、理由核对、推荐批次、反馈、重新推荐、建组与工具/路由', async (t) => {
  const { service, taskId, roundId, papers } = await setup(t)
  const started = await service.startRanking(taskId, { question: '  睡眠  与记忆  ', scope: { kind: 'task' }, count: 10 })
  assert.match(started.jobId, /^rj_/u)
  const { job, result } = await pollJob(service, taskId)
  assert.equal(job?.status, 'done')
  assert.equal(job?.totalBatches, 1)
  assert.equal(job?.insufficient, 1)
  assert.equal(job?.failed, 0)
  assert.equal(result.rankings.length, 1)
  const meta = result.rankings[0]!
  assert.equal(meta.counts.scope, 4)
  assert.equal(meta.counts.evaluated, 4)
  assert.equal(meta.counts.sufficient, 3)
  assert.equal(meta.counts.insufficient, 1)
  assert.equal(meta.counts.unevaluated, 0)
  assert.equal(meta.question, '睡眠 与记忆')
  assert.equal(meta.roundId, roundId)

  const snapshot = await service.getRanking(taskId, meta.id)
  // 候选 1/2/3 得分为 70/90/90：同分按 originalIndex 升序，信息不足（4）附后。
  assert.deepEqual(snapshot.items.map((item) => [item.paperId, item.state, item.score]), [
    [papers[1]!.paperId, 'evaluated', 90],
    [papers[2]!.paperId, 'evaluated', 90],
    [papers[0]!.paperId, 'evaluated', 70],
    [papers[3]!.paperId, 'insufficient', null],
  ])
  assert.equal(snapshot.items[0]!.originalIndex, 1)
  assert.equal(snapshot.items[1]!.originalIndex, 2)
  assert.equal(snapshot.items[3]!.originalIndex, 3)

  const rankedPage = await service.results(taskId, { rankingId: meta.id, limit: 10 })
  assert.deepEqual(rankedPage.papers.map((paper) => paper.paperId), snapshot.items.map((item) => item.paperId))
  assert.equal(rankedPage.order?.rankingId, meta.id)
  assert.equal(rankedPage.order?.orderHash, rankOrderHash(roundId, snapshot))

  // 视图快照校验 orderHash；错误的指纹被拒绝，正确指纹可解析。
  const viewBase = {
    taskId,
    pageIndex: 0,
    pageSize: 20,
    total: 4,
    filters: {},
    pagePaperIds: rankedPage.papers.map((paper) => paper.paperId),
    selectedIds: [],
    roundId,
    rankingSnapshotId: meta.id,
    orderHash: rankedPage.order!.orderHash!,
    rev: rankedPage.rev,
  }
  assert.equal(await service.saveViewSnapshot('sess-rank', viewBase), true)
  assert.equal(await service.saveViewSnapshot('sess-rank', { ...viewBase, orderHash: 'bad-hash' }), false)
  const resolved = await service.resolveViewSnapshot('sess-rank', taskId)
  assert.equal(resolved.snapshot?.orderHash, viewBase.orderHash)

  // B02 理由卡：Host 核对引文、未命中归入 unknown、摘要未报告研究设计归入 unknown。
  const explained = await service.explainPaper(taskId, meta.id, papers[0]!.paperId)
  assert.equal(explained.stale, false)
  assert.equal(explained.basis, 'abstract')
  assert.equal(explained.entries[0]!.group, 'matches')
  assert.equal(explained.entries[0]!.evidence?.verified, true)
  assert.ok((explained.entries[0]!.evidence?.offset ?? -1) >= 0)
  assert.equal(explained.entries[1]!.group, 'unknown')
  assert.equal(explained.entries[1]!.evidence?.verified, false)
  assert.equal(explained.entries[2]!.group, 'unknown')
  assert.match(explained.entries[2]!.note ?? '', /摘要未报告/u)
  const again = await service.explainPaper(taskId, meta.id, papers[0]!.paperId)
  assert.equal(again.createdAt, explained.createdAt)
  const fresh = await service.getRanking(taskId, meta.id)
  assert.equal(fresh.reasonCards?.[papers[0]!.paperId]?.stale, false)

  // B04 推荐批次与反馈。
  const batch = await service.createBatch(taskId, { rankingId: meta.id, topN: 2 })
  assert.equal(batch.topN, 2)
  assert.deepEqual(batch.orderedPaperIds, snapshot.items.map((item) => item.paperId))
  const batchPage = await service.results(taskId, { recommendationBatchId: batch.id, limit: 10 })
  assert.deepEqual(batchPage.papers.map((paper) => paper.paperId), batch.orderedPaperIds)
  assert.equal(batchPage.order?.batchId, batch.id)
  assert.equal(batchPage.order?.orderHash, orderHash(roundId, batch.orderedPaperIds))
  const validBatchView = {
    ...viewBase,
    recommendationBatchId: batch.id,
    orderHash: batchPage.order!.orderHash!,
  }
  delete (validBatchView as { rankingSnapshotId?: string }).rankingSnapshotId
  assert.equal(await service.saveViewSnapshot('sess-batch', validBatchView), true)
  assert.equal(await service.saveViewSnapshot('sess-batch', { ...validBatchView, orderHash: 'wrong' }), false)

  const feedback = await service.setFeedback(taskId, batch.id, batch.orderedPaperIds[0]!, 'aligned')
  assert.equal(feedback.batch.feedback[batch.orderedPaperIds[0]!]?.verdict, 'aligned')
  const afterFeedback = await service.get(taskId)
  // 反馈不改变正式筛读状态。
  assert.equal(afterFeedback.states[batch.orderedPaperIds[0]!]?.screening, undefined)
  await service.setFeedback(taskId, batch.id, batch.orderedPaperIds[1]!, 'offTopic')
  await service.setFeedback(taskId, batch.id, batch.orderedPaperIds[0]!, null)
  assert.equal(Object.keys((await service.getBatch(taskId, batch.id)).feedback).length, 1)

  // 按反馈重新推荐：生成新快照与新批次，旧批次保留。
  const regen = await service.regenerateBatch(taskId, batch.id, { count: 4, topN: 2 })
  assert.match(regen.jobId, /^rj_/u)
  const regenerated = await pollJob(service, taskId)
  assert.equal(regenerated.job?.status, 'done')
  assert.ok(regenerated.job?.batchId !== undefined)
  assert.equal(regenerated.result.rankings.length, 2)
  const batches = await service.listRecommendations(taskId)
  assert.equal(batches.metas.length, 2)
  const newBatch = await service.getBatch(taskId, regenerated.job!.batchId!)
  assert.equal(newBatch.basis?.fromBatchId, batch.id)
  assert.deepEqual(newBatch.basis?.offTopic, [batch.orderedPaperIds[1]!])
  assert.equal((await service.getBatch(taskId, batch.id)).feedback[batch.orderedPaperIds[1]!]?.verdict, 'offTopic')

  // 整批建组（同名分组复用）。
  const grouped = await service.groupFromBatch(taskId, newBatch.id, { scope: 'topN', groupName: '优先精读' })
  assert.equal(grouped.updated, 2)
  const groupedTask = await service.get(taskId)
  assert.equal(groupedTask.groups.find((group) => group.id === grouped.groupId)?.name, '优先精读')
  assert.equal(groupedTask.states[newBatch.orderedPaperIds[0]!]?.groupId, grouped.groupId)
  const groupedAgain = await service.groupFromBatch(taskId, newBatch.id, { scope: 'page', pageIndex: 0, pageSize: 1, groupName: '优先精读' })
  assert.equal(groupedAgain.groupId, grouped.groupId)

  // 模型工具 literature_rank 与 literature_sources / searchReport 的共享摘要。
  const tools = literatureTools(service)
  const rankTool = tools.find((tool) => tool.name === 'literature_rank')!
  const statusText = (await rankTool.execute({ action: 'status', taskId }, { agent: { id: 'rank-test' } } as never)).text
  assert.match(statusText, /排序快照/u)
  assert.match(statusText, new RegExp(meta.id, 'u'))
  const explainText = (await rankTool.execute({ action: 'explain', taskId, rankingId: meta.id, paperId: papers[0]!.paperId }, { agent: { id: 'rank-test' } } as never)).text
  assert.match(explainText, /已核对/u)
  assert.match(explainText, /未核对/u)
  const recommendText = (await rankTool.execute({ action: 'recommend', taskId, rankingId: meta.id, topN: 2 }, { agent: { id: 'rank-test' } } as never)).text
  assert.match(recommendText, /已生成推荐批次/u)
  const feedbackText = (await rankTool.execute({ action: 'feedback', taskId, batchId: batch.id, paperId: batch.orderedPaperIds[0]!, verdict: 'clear' }, { agent: { id: 'rank-test' } } as never)).text
  assert.match(feedbackText, /已记录反馈/u)
  const listText = (await rankTool.execute({ action: 'list', taskId }, { agent: { id: 'rank-test' } } as never)).text
  assert.match(listText, /推荐批次/u)
  const sourcesText = (await tools.find((tool) => tool.name === 'literature_sources')!.execute({}, { agent: { id: 'rank-test' } } as never)).text
  assert.match(sourcesText, /覆盖能力/u)
  assert.match(sourcesText, /限制来源/u)
  const report = await service.searchReport(taskId)
  assert.match(report, /来源覆盖能力/u)
  assert.match(report, /下一步建议/u)

  // 模型范围工具读取视图快照：按排序顺序预览；orderHash 失配时提示刷新右侧栏。
  const scopeTool = tools.find((tool) => tool.name === 'literature_scope')!
  const scopeText = (await scopeTool.execute({ taskId, scope: 'currentPage' }, { agent: { id: 'sess-rank' } } as never)).text
  for (const paperId of rankedPage.papers.map((paper) => paper.paperId)) {
    assert.match(scopeText, new RegExp(paperId, 'u'))
  }
  service['views'].set('sess-stale', { ...viewBase, orderHash: 'stale-hash', sessionId: 'sess-stale', at: Date.now() })
  const staleText = (await scopeTool.execute({ taskId, scope: 'currentPage' }, { agent: { id: 'sess-stale' } } as never)).text
  assert.match(staleText, /面板视图已过期，请刷新右侧栏后重试/u)

  // HTTP 路由：coverage/capabilities、rankings、recommendations、reason。
  const handler = createHandler(service)
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}${ROUTE_PREFIX}`
  const coverageResponse = await fetch(`${base}/coverage/capabilities?taskId=${taskId}&collectionMode=continuous`)
  const coverageBody = await coverageResponse.json() as { ok: boolean; data: { sources: unknown[]; task: { collectionMode: string } } }
  assert.equal(coverageBody.ok, true)
  assert.equal(coverageBody.data.sources.length > 5, true)
  assert.equal(coverageBody.data.task.collectionMode, 'continuous')
  const rankingsResponse = await fetch(`${base}/tasks/${taskId}/rankings`)
  const rankingsBody = await rankingsResponse.json() as { ok: boolean; data: { rankings: unknown[] } }
  assert.equal(rankingsBody.ok, true)
  assert.equal(rankingsBody.data.rankings.length, 2)
  const reasonResponse = await fetch(`${base}/tasks/${taskId}/rankings/${meta.id}/reasons`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [WRITE_HEADER]: '1' },
    body: JSON.stringify({ paperId: papers[0]!.paperId }),
  })
  const reasonBody = await reasonResponse.json() as { ok: boolean; data: { stale: boolean; entries: unknown[] } }
  assert.equal(reasonBody.ok, true)
  assert.equal(reasonBody.data.stale, false)
  assert.equal(reasonBody.data.entries.length, 3)

  // 切换轮次后：旧批次仍可回看，但旧轮次的视图快照 / 批次选择不可应用到新结果。
  await service.run(taskId, 'new')
  await service.waitUntilIdle(taskId, 5_000)
  assert.ok((await service.listRecommendations(taskId)).metas.length >= 2)
  assert.equal((await service.getBatch(taskId, batch.id)).feedback[batch.orderedPaperIds[1]!]?.verdict, 'offTopic')
  assert.equal(await service.saveViewSnapshot('sess-old-round', validBatchView), false)
  assert.equal(await service.saveViewSnapshot('sess-old-round', { ...viewBase, roundId: (await service.get(taskId)).activeRoundId }), false)
})

test('literature_rank start：省略 question/scope 自动回退、等待返回排名、view 范围与自动同步面板', async (t) => {
  const { service, taskId, roundId, papers } = await setup(t)
  const tools = literatureTools(service)
  const rankTool = tools.find((tool) => tool.name === 'literature_rank')!
  const exec = { agent: { id: 'sess-rank-model' } } as never

  // 1) 不传 question / scope，不推面板：回退任务目标，直接返回排序后的结果。
  const basic = (await rankTool.execute({ action: 'start', applyToPanel: false }, exec)).text
  assert.match(basic, /未指定 question，自动回退/u)
  assert.match(basic, /评估完成：rankingId=rk_/u)
  const pos1 = basic.indexOf(`paperId: ${papers[1]!.paperId}`)
  const pos2 = basic.indexOf(`paperId: ${papers[2]!.paperId}`)
  const pos0 = basic.indexOf(`paperId: ${papers[0]!.paperId}`)
  const pos3 = basic.indexOf(`paperId: ${papers[3]!.paperId}`)
  assert.ok(pos1 > 0 && pos1 < pos2 && pos2 < pos0 && pos0 < pos3, `排名顺序应为 90/90/70/信息不足，实际：${basic}`)
  assert.match(basic, /\[90 分\]/u)
  assert.match(basic, /\[信息不足\]/u)

  // status 不传 rankingId 时自动回显最近完成快照的排名。
  const statusText = (await rankTool.execute({ action: 'status', limit: 2 }, exec)).text
  assert.match(statusText, /\[90 分\]/u)
  assert.doesNotMatch(statusText, new RegExp(`paperId: ${papers[0]!.paperId}`, 'u'))

  // 2) 模型显式 question + scope=view：使用面板当前筛选而非全任务。
  const viewFilters = { q: 'Study 2' }
  assert.equal(await service.saveViewSnapshot('sess-rank-model', {
    taskId,
    pageIndex: 0,
    pageSize: 20,
    total: 1,
    filters: viewFilters,
    pagePaperIds: [papers[1]!.paperId],
    selectedIds: [],
    roundId,
    rev: 1,
  }), true)
  const viewRun = (await rankTool.execute({ action: 'start', question: '只关注第二个研究', applyToPanel: false }, exec)).text
  assert.match(viewRun, /question=「|研究目标「只关注第二个研究」/u)
  assert.match(viewRun, /已评估 1 篇/u)

  // 3) applyToPanel=true：完成后下发 view 指令携带 rankingId 与面板筛选，并等待面板确认。
  let sentView: Record<string, unknown> | undefined
  const origRequestPanel = service.requestPanel.bind(service)
  service.requestPanel = (sid, op, execute) => {
    if (op.action === 'view') sentView = op as unknown as Record<string, unknown>
    const commandId = origRequestPanel(sid, op, execute)
    if (op.action === 'view' && sid !== undefined) {
      setTimeout(() => { void service.finishPanel(commandId, sid, true) }, 30)
    }
    return commandId
  }
  try {
    // 重新上报一次面板筛选，确保视图快照未被上一次 setCurrentTask 清理。
    await service.saveViewSnapshot('sess-rank-model', {
      taskId,
      pageIndex: 0,
      pageSize: 20,
      total: 1,
      filters: viewFilters,
      pagePaperIds: [papers[1]!.paperId],
      selectedIds: [],
      roundId,
      rev: 1,
    })
    const synced = (await rankTool.execute({ action: 'start', count: 4 }, exec)).text
    assert.match(synced, /右侧栏已自动切换到本次排序结果/u)
    assert.ok(sentView !== undefined, '应向右侧栏下发 view 指令')
    const filters = sentView!['filters'] as Record<string, unknown>
    assert.equal(sentView!['roundId'], roundId)
    assert.equal(filters['q'], 'Study 2')
    assert.match(String(filters['rankingId']), /^rk_/u)
    assert.equal(filters['sort'], undefined)
  } finally {
    service.requestPanel = origRequestPanel
  }

  // 4) 显式超长 question 在边界报错，不静默截断用户原话。
  await assert.rejects(
    rankTool.execute({ action: 'start', question: '长'.repeat(301) }, exec),
    /超过 300 字上限/u,
  )
})

test('取消评估不写快照；切换轮次会中止运行中的评估', async (t) => {
  const state: { mode: 'normal' | 'hang' } = { mode: 'hang' }
  const { service, taskId } = await setup(t, state)
  const started = await service.startRanking(taskId, { question: 'q', scope: { kind: 'task' }, count: 4 })
  assert.match(started.jobId, /^rj_/u)
  // 等待运行开始
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal((await service.listRankings(taskId)).jobs[0]?.status, 'running')
  const cancelled = await service.cancelRanking(taskId)
  assert.equal(cancelled.canceled, true)
  const afterCancel = await service.listRankings(taskId)
  assert.equal(afterCancel.jobs[0]?.status, 'canceled')
  assert.equal(afterCancel.rankings.length, 0)

  // 再次启动后切换轮次（新轮）自动中止且不写快照。
  state.mode = 'hang'
  await service.startRanking(taskId, { question: 'q2', scope: { kind: 'task' }, count: 4 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  await service.run(taskId, 'new')
  await service.waitUntilIdle(taskId, 5_000)
  await new Promise((resolve) => setTimeout(resolve, 30))
  const afterRound = await service.listRankings(taskId)
  assert.equal(afterRound.jobs[0]?.status, 'canceled')
  assert.equal(afterRound.rankings.length, 0)
})
