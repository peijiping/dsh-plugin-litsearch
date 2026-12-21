import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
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
const { PlanService } = await import('../src/host/plan/service.ts')
hook.deregister()

const VALID_OUTPUT = JSON.stringify({
  title: '大语言模型临床决策支持外部验证',
  goal: { value: '评估大语言模型在临床决策支持中的外部验证证据', origin: 'ai' },
  population: { field: 'population', label: '研究对象', value: '临床决策支持中的大语言模型', origin: 'ai' },
  constraints: [
    { field: 'time', label: '时间范围', value: '近五年', origin: 'user' },
    { field: 'language', label: '语种范围', value: '中英文文献', origin: 'user' },
  ],
  preferences: [{ field: 'studyDesign', label: '研究设计', value: '多中心外部验证', origin: 'user' }],
  exclusions: [],
  openQuestions: [
    { text: '“中英文文献”如何落地？', options: ['不限语言，词表同时保留中英文词', '仅中文文献（chi）', '仅英文文献（eng）'], effect: 'language' },
  ],
  concepts: [
    {
      id: 'c1',
      name: '大语言模型',
      role: 'core',
      terms: [
        { text: '大语言模型', lang: 'zh', kind: 'word', source: 'user', enabled: true },
        { text: 'large language model', lang: 'en', kind: 'fullName', source: 'ai', enabled: true },
        { text: 'LLM', lang: 'en', kind: 'abbreviation', source: 'ai', enabled: true },
        { text: 'CDS', lang: 'en', kind: 'abbreviation', source: 'ai', ambiguous: true },
      ],
    },
  ],
  blocks: [{ id: 'b1', name: '宽泛', role: 'broad', conceptIds: ['c1'], tags: true }],
  strategy: 'review',
  sources: ['pubmed', 'europepmc', 'openalex'],
})

function fakeLlm(output: string, opts: { hang?: boolean; fail?: Error } = {}) {
  return {
    calls: [] as unknown[],
    listProviders: () => [{ id: 'deepseek-account' }],
    listModels: async () => [{ id: 'deepseek-chat' }],
    async prepareCall(config: unknown) {
      return {
        config: { temperature: 0 },
        stream: (options: Record<string, unknown>) => {
          this.calls.push({ config, options })
          if (opts.fail !== undefined) {
            return {
              async *[Symbol.asyncIterator]() {
                throw opts.fail
              },
            }
          }
          if (opts.hang === true) {
            const signal = options['signal'] as AbortSignal | undefined
            return {
              async *[Symbol.asyncIterator]() {
                await new Promise<void>((_resolve, reject) => {
                  const abort = () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))
                  if (signal?.aborted === true) abort()
                  else signal?.addEventListener('abort', abort, { once: true })
                })
              },
            }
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

test('PlanService 生成合法方案：只返回方案与模型，不写任务', async () => {
  const llm = fakeLlm(VALID_OUTPUT)
  const service = new PlanService({ getLlm: () => llm, llm })
  const result = await service.generate('我想看大语言模型在临床决策支持中的真实应用，近五年、多中心外部验证')
  assert.equal(result.model.provider, 'deepseek-account')
  assert.equal(result.model.model, 'deepseek-chat')
  assert.equal(result.plan.mode, 'ai')
  assert.equal(result.plan.title, '大语言模型临床决策支持外部验证')
  assert.equal(result.plan.planVersion, 1)
  assert.equal(result.plan.version, 1)
  assert.ok(result.plan.request.includes('大语言模型'))
  assert.equal(result.plan.concepts[0]?.terms.length, 4)
  // 歧义缩写默认关闭
  assert.equal(result.plan.concepts[0]?.terms.find((term) => term.text === 'CDS')?.enabled, false)
  // 时间保留原话，不擅自换算；语义偏好保留在 preferences
  assert.equal(result.plan.constraints.find((item) => item.field === 'time')?.value, '近五年')
  assert.equal(result.plan.preferences[0]?.value, '多中心外部验证')
  assert.equal(result.plan.model?.provider, 'deepseek-account')
  assert.equal(llm.calls.length, 1)
})

test('PlanService 保留模型输出的执行设置，并在省略时按策略推断', async () => {
  const base = JSON.parse(VALID_OUTPUT) as Record<string, unknown>
  const llm = fakeLlm(
    JSON.stringify({
      ...base,
      strategy: 'exhaustive',
      collectionMode: 'continuous',
      collectionLimit: 800,
      pageBudget: 15,
    }),
  )
  const service = new PlanService({ getLlm: () => llm, llm })
  const result = await service.generate('尽量取全近五年相关文献')
  assert.equal(result.plan.collectionMode, 'continuous')
  assert.equal(result.plan.collectionLimit, 800)
  assert.equal(result.plan.pageBudget, 15)
  const call = llm.calls[0] as { options?: { system?: string } }
  assert.match(call.options?.system ?? '', /collectionMode/)
  assert.match(call.options?.system ?? '', /collectionLimit/)
  assert.match(call.options?.system ?? '', /pageBudget/)

  const inferred = fakeLlm(JSON.stringify({ ...base, strategy: 'exhaustive' }))
  const fallback = await new PlanService({ getLlm: () => inferred, llm: inferred }).generate('尽量取全')
  assert.equal(fallback.plan.collectionMode, 'continuous')
  assert.equal(fallback.plan.collectionLimit, undefined)
  assert.equal(fallback.plan.pageBudget, undefined)
})

test('PlanService 对非法 JSON / 空方案报错且不返回半成品', async () => {
  const bad = new PlanService({ getLlm: () => fakeLlm('not json') })
  await assert.rejects(() => bad.generate('临床研究'), /不是合法 JSON/)
  const empty = new PlanService({ getLlm: () => fakeLlm('{}') })
  await assert.rejects(() => empty.generate('临床研究'), /方案不完整|没有可用的检索块/)
  const missing = new PlanService({ getLlm: () => undefined })
  await assert.rejects(() => missing.generate('临床研究'), /没有可用的模型/)
})

test('PlanService 非医学主题剔除生物医学专用来源', async () => {
  const base = JSON.parse(VALID_OUTPUT) as Record<string, unknown>
  const llm = fakeLlm(JSON.stringify({ ...base, sources: ['pubmed', 'europepmc', 'openalex', 'arxiv'] }))
  const service = new PlanService({ getLlm: () => llm, llm })
  const result = await service.generate('帮我检索一下六代机隐身涂层成分相关的文献，近5年的时间')
  assert.deepEqual(result.plan.sources, ['openalex', 'arxiv'])

  const onlyBio = fakeLlm(JSON.stringify({ ...base, sources: ['pubmed', 'europepmc'] }))
  const fallback = await new PlanService({ getLlm: () => onlyBio, llm: onlyBio }).generate('军工隐身涂层材料')
  assert.ok(fallback.plan.sources.length > 0)
  assert.ok(!fallback.plan.sources.some((id) => ['pubmed', 'europepmc', 'pubtator'].includes(id)))
})

test('PlanService 无 PubMed/Europe PMC 来源时关闭字段标签', async () => {
  const base = JSON.parse(VALID_OUTPUT) as Record<string, unknown>
  const llm = fakeLlm(JSON.stringify({ ...base, sources: ['openalex', 'crossref'] }))
  const result = await new PlanService({ getLlm: () => llm, llm }).generate('六代机隐身涂层')
  assert.equal(result.plan.blocks[0]?.tags, false)

  const withPubMed = fakeLlm(VALID_OUTPUT)
  const kept = await new PlanService({ getLlm: () => withPubMed, llm: withPubMed }).generate('临床研究')
  assert.equal(kept.plan.blocks[0]?.tags, true)
})

test('PlanService 超时与取消返回明确错误', async () => {
  const slowLlm = fakeLlm('', { hang: true })
  const slow = new PlanService({ getLlm: () => slowLlm, llm: slowLlm, timeoutMs: 20 })
  await assert.rejects(() => slow.generate('临床研究'), /超时/)

  const llm = fakeLlm('', { hang: true })
  const controller = new AbortController()
  const cancelled = new PlanService({ getLlm: () => llm, llm, timeoutMs: 5_000 })
  const pending = cancelled.generate('临床研究', { signal: controller.signal })
  controller.abort()
  await assert.rejects(() => pending, /取消/)
})
