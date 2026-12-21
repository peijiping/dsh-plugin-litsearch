import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const sourceRoot = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { TaskService } = await import('../src/host/tasks/service.ts')
const { createHandler } = await import('../src/host/router.ts')
const { literatureTools } = await import('../src/host/tools.ts')
const { createManualPlan, normalizePlan } = await import('../src/search/plan.ts')
const { ROUTE_PREFIX, WRITE_HEADER, getSettings, setSettingsReader } = await import('../src/search/config.ts')
const { SOURCE_IDS } = await import('../src/search/types.ts')
hook.deregister()

function planPayload() {
  return {
    mode: 'ai',
    request: '大语言模型在临床决策支持中的真实应用，近五年、多中心外部验证',
    goal: { value: '了解大语言模型在临床决策支持中的真实应用', origin: 'ai' },
    constraints: [{ field: 'time', label: '时间范围', value: '近五年', origin: 'user' }],
    preferences: [{ field: 'studyDesign', label: '研究设计', value: '多中心外部验证', origin: 'user' }],
    concepts: [
      {
        id: 'c1',
        name: '大语言模型',
        role: 'core',
        terms: [
          { text: 'large language model', lang: 'en', kind: 'fullName', source: 'ai', enabled: true },
          { text: 'LLM', lang: 'en', kind: 'abbreviation', source: 'ai', enabled: true },
        ],
      },
    ],
    blocks: [
      { id: 'b1', name: '宽泛', role: 'broad', conceptIds: ['c1'], tags: true },
      { id: 'b2', name: '补充', role: 'supplement', conceptIds: ['c1'], tags: false, sources: ['pubmed'] },
    ],
    strategy: 'review',
    sources: ['pubmed', 'europepmc', 'openalex'],
  }
}

test('新任务统一带方案；草稿 0 请求；方案新轮草稿并发冲突；路由与工具闭环', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-plan-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  await mkdir(join(root, 'storages', 'dsh-plugin-litsearch', 'tasks'), { recursive: true })
  await writeFile(join(root, 'storages', 'dsh-plugin-litsearch', 'tasks', 'isolated.json'), '{}')
  const settings = getSettings()
  setSettingsReader(() => ({ ...settings, autoDownloadPdf: false }))
  const originalFetch = globalThis.fetch
  let providerFetchCount = 0
  globalThis.fetch = (input, init) => {
    const url = String(input)
    if (url.includes('127.0.0.1') || url.includes('localhost')) return originalFetch(input, init)
    providerFetchCount += 1
    return Promise.reject(new Error('测试不允许数据源请求'))
  }
  const service = new TaskService()
  let generatedRequest = ''
  const generatePlan = async (request: string) => {
    generatedRequest = request
    const plan = normalizePlan(planPayload(), { mode: 'ai', request, model: { provider: 'fake', model: 'fake-model' } })
    return { plan, model: { provider: 'fake', model: 'fake-model' } }
  }
  const server = createServer((req, res) => void handler(req, res))
  const handler = createHandler(service, { generatePlan })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port + ROUTE_PREFIX
  t.after(async () => {
    globalThis.fetch = originalFetch
    setSettingsReader(() => settings)
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    service.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const route = async (path: string, body?: Record<string, unknown>, expected = 200) => {
    const response = await fetch(
      base + path,
      body === undefined
        ? undefined
        : {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json', [WRITE_HEADER]: '1' },
          },
    )
    const envelope = await response.json()
    assert.equal(response.status, expected, JSON.stringify(envelope))
    return envelope.data
  }

  // 1. 直接查（对话 literature_search 路径）创建的任务自动带 manual 方案，不额外调模型
  const direct = await service.create({ origin: 'model', query: 'sleep[tiab] AND memory[tiab]', sources: ['pubmed'], runNow: false })
  assert.equal(direct.plan?.mode, 'manual')
  assert.equal(direct.plan?.blocks[0].manualText, 'sleep[tiab] AND memory[tiab]')
  assert.equal(direct.plan?.blocks[0].role, 'manual')
  assert.equal(generatedRequest, '')

  // 1.1 方案草稿未显式给标题时，自动生成的方案标题替换检索式兜底标题
  const renamed = await service.savePlanDraft(
    direct.id,
    normalizePlan({ ...planPayload(), title: 'AI 生成标题' }, { mode: 'ai' }),
    { rev: direct.rev, runNow: false, origin: 'model' },
  )
  assert.equal(renamed.title, 'AI 生成标题')

  // 2. POST /plan/generate 只生成方案，不写任务、不调用数据源
  const before = (await service.list()).length
  const generated = await route('/plan/generate', { request: '先给我一个大语言模型临床决策支持的检索方案' })
  assert.equal(generated.plan.mode, 'ai')
  assert.equal(generatedRequest, '先给我一个大语言模型临床决策支持的检索方案')
  assert.equal((await service.list()).length, before)
  assert.equal(providerFetchCount, 0)

  // 3. POST /tasks 带 plan + runNow:false → 新任务草稿，0 检索请求
  const created = await route('/tasks', { plan: generated.plan, title: '临床大模型', runNow: false }, 201)
  assert.equal(created.status, 'draft')
  assert.equal(created.plan.mode, 'ai')
  assert.equal(created.planMetadata.version, 1)
  assert.equal(created.planMetadata.stale, false)
  assert.ok(created.conditions.queries.length === 2)
  assert.deepEqual(created.conditions.queries[1].sources, ['pubmed'])
  assert.equal(created.conditions.yearFrom, new Date().getFullYear() - 4)
  assert.equal(created.conditions.yearTo, new Date().getFullYear())
  assert.equal(providerFetchCount, 0)

  // 3.0 方案中的执行设置（检索方式 / 上限 / 页数预算）映射到任务条件
  const execPlan = {
    ...generated.plan,
    collectionMode: 'continuous',
    collectionLimit: 321,
    pageBudget: 7,
  }
  const withExec = await route('/tasks', { plan: execPlan, title: '执行设置', runNow: false }, 201)
  assert.equal(withExec.conditions.collectionMode, 'continuous')
  assert.equal(withExec.conditions.collectionLimit, 321)
  assert.equal(withExec.conditions.pageBudget, 7)
  assert.equal(withExec.planMetadata.stale, false)
  assert.equal(providerFetchCount, 0)

  // 3.0.1 仅调整执行设置时原地更新当前轮，不新建轮次
  const execDraft = await route('/tasks/' + withExec.id + '/plan-draft', {
    plan: { ...execPlan, collectionLimit: 999 },
    rev: withExec.rev,
  })
  assert.equal(execDraft.rounds.length, 1)
  assert.equal(execDraft.conditions.collectionLimit, 999)
  assert.equal(execDraft.plan.collectionLimit, 999)
  assert.equal(execDraft.rounds[0].conditions.collectionLimit, 999)
  assert.equal(execDraft.planMetadata.stale, false)
  const execDraft2 = await route('/tasks/' + withExec.id + '/plan-draft', {
    plan: { ...execPlan, collectionLimit: 1000 },
    rev: execDraft.rev,
  })
  assert.equal(execDraft2.rounds.length, 1)
  assert.equal(execDraft2.rounds[0].id, execDraft.rounds[0].id)
  assert.equal(execDraft2.conditions.collectionLimit, 1000)
  assert.equal(providerFetchCount, 0)

  // 3.1 未显式给标题时，新建任务优先使用方案自动生成的标题
  const titled = await route('/tasks', { plan: { ...generated.plan, title: '大模型临床决策支持证据' }, runNow: false }, 201)
  assert.equal(titled.title, '大模型临床决策支持证据')

  // 4. GET /tasks/:id 返回方案与 stale 元数据；直接改条件后 stale=true 且方案原文保留
  const fetched = await route('/tasks/' + created.id)
  assert.equal(fetched.plan.planId, generated.plan.planId)
  assert.equal(fetched.planMetadata.stale, false)
  const updated = await fetch(base + '/tasks/' + created.id, {
    method: 'PATCH',
    body: JSON.stringify({
      rev: created.rev,
      conditions: { queries: [{ text: 'changed query' }], sources: ['pubmed'] },
    }),
    headers: { 'content-type': 'application/json', [WRITE_HEADER]: '1' },
  }).then((res) => res.json())
  assert.equal(updated.ok, true)
  assert.equal(updated.data.planMetadata.stale, true)
  assert.equal(updated.data.plan.request, fetched.plan.request)

  // 5. POST /tasks/:id/plan-draft：新轮草稿，旧轮条件保留，0 请求
  const manual = createManualPlan('("older adults"[tiab] OR elderly[tiab]) AND health[tiab]', {
    sources: ['pubmed', 'europepmc'],
  })
  const draft = await route('/tasks/' + created.id + '/plan-draft', {
    plan: manual,
    rev: updated.data.rev,
  })
  assert.equal(draft.status, 'draft')
  assert.equal(draft.activeRoundId, 'r1')
  assert.equal(draft.rounds.length, 1)
  assert.equal(draft.plan.mode, 'manual')
  assert.equal(draft.rounds[0].planSnapshot?.mode, 'manual')
  assert.equal(draft.conditions.queries[0].text, manual.blocks[0].manualText)
  assert.equal(draft.planMetadata.stale, false)
  assert.equal(providerFetchCount, 0)

  // 6. rev 冲突返回 409，不覆盖
  await route('/tasks/' + created.id + '/plan-draft', { plan: manual, rev: updated.data.rev }, 409)
  assert.equal(providerFetchCount, 0)

  // 7. 内部旧路径（fromTaskId 派生）带 derived 方案
  const derived = await service.create({
    origin: 'panel',
    query: 'sleep quality',
    sources: ['pubmed'],
    runNow: false,
    fromTaskId: direct.id,
  })
  assert.equal(derived.plan?.mode, 'derived')

  // 8. 模型工具 literature_plan：生成方案并保存为草稿，不检索
  const tools = literatureTools(service, { generatePlan })
  const planTool = tools.find((tool) => tool.name === 'literature_plan')
  assert.ok(planTool !== undefined)
  const toolBefore = (await service.list()).length
  const output = await planTool.execute(
    { request: '先给我方案：老年数字素养干预', newTask: true, title: '数字素养干预' },
    { agent: { id: 'session-plan-test' }, signal: undefined } as never,
  )
  assert.match(output.text, /已生成检索方案并保存为草稿/)
  assert.match(output.text, /本次检索请求 0 次/)
  assert.match(output.text, /mode=manual|mode=ai/)
  assert.equal((await service.list()).length, toolBefore + 1)
  assert.equal(providerFetchCount, 0)
})
