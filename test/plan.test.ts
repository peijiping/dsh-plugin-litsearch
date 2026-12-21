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
const {
  PlanValidationError,
  ackDisabledTerm,
  addManualBlock,
  addPlanItem,
  addTerm,
  answerQuestion,
  clonePlan,
  conditionsFingerprint,
  createManualPlan,
  defaultPlanSources,
  filterSourcesForTopic,
  generateBlockText,
  manualBlockConflicts,
  normalizePlan,
  parseYearRange,
  planFromConditions,
  planIsStale,
  planToConditions,
  recommendedSources,
  removeDisabledTerm,
  removePlanItem,
  removeTermFromText,
  resolveBlockText,
  restorePlanItem,
  toggleTerm,
} = await import('../src/search/plan.ts')
hook.deregister()

const NOW = new Date('2026-12-20T00:00:00Z')

function sampleRaw() {
  return {
    mode: 'ai',
    request: '大语言模型在临床决策支持中的真实应用，近五年、多中心外部验证',
    goal: { value: '了解大语言模型在临床决策支持中的真实应用', origin: 'ai' },
    constraints: [
      { id: 'c_time', field: 'time', label: '时间范围', value: '近五年', origin: 'user' },
      { id: 'c_lang', field: 'language', label: '语种范围', value: '仅英文文献', origin: 'user' },
    ],
    preferences: [{ id: 'p_multi', field: 'studyDesign', label: '研究设计', value: '多中心外部验证', origin: 'user' }],
    concepts: [
      {
        id: 'c1',
        name: '大语言模型',
        role: 'core',
        terms: [
          { id: 't1', text: '大语言模型', lang: 'zh', kind: 'word', source: 'user', enabled: true },
          { id: 't2', text: 'large language model', lang: 'en', kind: 'fullName', source: 'ai', enabled: true },
          { id: 't3', text: 'LLM', lang: 'en', kind: 'abbreviation', source: 'ai', enabled: true },
          { id: 't4', text: 'CDS', lang: 'en', kind: 'abbreviation', source: 'ai', ambiguous: true },
        ],
      },
      {
        id: 'c2',
        name: '临床决策支持',
        role: 'core',
        terms: [{ id: 't5', text: 'clinical decision support', lang: 'en', kind: 'fullName', source: 'ai', enabled: true }],
      },
    ],
    blocks: [
      { id: 'b1', name: '宽泛', role: 'broad', conceptIds: ['c1', 'c2'], tags: true, manualText: null, sources: null },
      {
        id: 'b2',
        name: '精准',
        role: 'precise',
        conceptIds: ['c1', 'c2'],
        tags: true,
        manualText: '("large language model"[tiab] OR LLM[tiab]) AND "clinical decision support"[tiab]',
        sources: ['pubmed', 'europepmc'],
        perSource: { pubmed: 'LLM[tiab] AND CDS[tiab]' },
      },
    ],
    strategy: 'review',
    sources: ['pubmed', 'europepmc', 'openalex'],
  }
}

test('normalizePlan 清洗、限制并保留方案结构', () => {
  const plan = normalizePlan(sampleRaw(), { now: NOW, planId: 'p1' })
  assert.equal(plan.planVersion, 1)
  assert.equal(plan.mode, 'ai')
  assert.equal(plan.version, 1)
  assert.equal(plan.planId, 'p1')
  assert.equal(plan.concepts[0].terms.length, 4)
  // 歧义缩写默认关闭
  assert.equal(plan.concepts[0].terms[3].enabled, false)
  assert.equal(plan.blocks[1].sources?.join(','), 'pubmed,europepmc')
  assert.equal(plan.blocks[1].perSource.pubmed, 'LLM[tiab] AND CDS[tiab]')

  assert.throws(() => normalizePlan(null), PlanValidationError)
  assert.throws(() => normalizePlan({ mode: 'unknown' }), PlanValidationError)
  assert.throws(() => normalizePlan({ mode: 'ai', concepts: [], blocks: [] }), PlanValidationError)
})

test('执行设置：normalizePlan 校验、策略默认与 planToConditions 映射', () => {
  const raw = { ...sampleRaw(), collectionMode: 'continuous', collectionLimit: 300, pageBudget: 12 }
  const plan = normalizePlan(raw, { now: NOW, planId: 'p-exec' })
  assert.equal(plan.collectionMode, 'continuous')
  assert.equal(plan.collectionLimit, 300)
  assert.equal(plan.pageBudget, 12)
  const conditions = planToConditions(plan, { now: NOW })
  assert.equal(conditions.collectionMode, 'continuous')
  assert.equal(conditions.collectionLimit, 300)
  assert.equal(conditions.pageBudget, 12)

  // 未提供时按策略推断：exhaustive → continuous，其余 → preview。
  assert.equal(normalizePlan({ ...sampleRaw(), strategy: 'exhaustive' }, { now: NOW }).collectionMode, 'continuous')
  assert.equal(normalizePlan({ ...sampleRaw(), strategy: 'quick' }, { now: NOW }).collectionMode, 'preview')
  assert.equal(createManualPlan('sleep', { now: NOW }).collectionMode, 'preview')

  assert.throws(() => normalizePlan({ ...sampleRaw(), collectionMode: 'other' }), PlanValidationError)
  assert.throws(() => normalizePlan({ ...sampleRaw(), collectionLimit: 0 }), PlanValidationError)
  assert.throws(() => normalizePlan({ ...sampleRaw(), pageBudget: 1001 }), PlanValidationError)
})

test('执行设置：planFromConditions 往返保留，变化会被指纹与 stale 检测发现', () => {
  const conditions = {
    queries: [{ id: 'q1', name: '主式', text: 'sleep AND memory', enabled: true }],
    sources: ['pubmed' as const],
    openAccessOnly: false,
    language: 'any' as const,
    sort: 'relevance' as const,
    pageSize: 20,
    collectionMode: 'continuous' as const,
    collectionLimit: 500,
    pageBudget: 20,
  }
  const plan = planFromConditions(conditions, 'derived', { now: NOW, planId: 'd-exec' })
  assert.equal(plan.collectionMode, 'continuous')
  assert.equal(plan.collectionLimit, 500)
  assert.equal(plan.pageBudget, 20)
  const roundTrip = planToConditions(plan, { now: NOW })
  assert.deepEqual(conditionsFingerprint(roundTrip), conditionsFingerprint(conditions))
  assert.equal(planIsStale(plan, conditions, { now: NOW }), false)

  // 上限变化后条件与方案不一致，stale 应能发现。
  assert.equal(planIsStale(plan, { ...conditions, collectionLimit: 800 }, { now: NOW }), true)

  // 旧方案没有执行字段时，不应因当前条件带执行设置而被误判 stale。
  const legacy = planFromConditions(
    { ...conditions, collectionMode: undefined, collectionLimit: undefined, pageBudget: undefined },
    'derived',
    { now: NOW, planId: 'd-legacy' },
  )
  delete legacy.collectionMode
  delete legacy.collectionLimit
  delete legacy.pageBudget
  assert.equal(planIsStale(legacy, conditions, { now: NOW }), false)
})

test('createManualPlan 生成 manual 方案且不调用模型', () => {
  const plan = createManualPlan('("older adults"[tiab]) AND elderly[tiab]', { now: NOW, planId: 'm1' })
  assert.equal(plan.mode, 'manual')
  assert.equal(plan.concepts.length, 0)
  assert.equal(plan.blocks.length, 1)
  assert.equal(plan.blocks[0].manualText, '("older adults"[tiab]) AND elderly[tiab]')
  assert.ok(plan.sources.length > 0)
  assert.ok(!plan.sources.includes('googlescholar'))
})

test('planFromConditions 包装既有条件为 manual/derived 方案', () => {
  const conditions = {
    queries: [
      { id: 'q1', name: '主式', text: 'sleep AND memory', enabled: true, sources: ['pubmed'] as const },
      { id: 'q2', name: '补式', text: 'sleep quality', enabled: false },
    ],
    sources: ['pubmed' as const, 'openalex' as const],
    yearFrom: 2020,
    yearTo: 2025,
    openAccessOnly: true,
    language: 'eng' as const,
    sort: 'relevance' as const,
    pageSize: 20,
  }
  const plan = planFromConditions(conditions, 'derived', { now: NOW, planId: 'd1' })
  assert.equal(plan.mode, 'derived')
  assert.equal(plan.blocks.length, 2)
  assert.equal(plan.blocks[0].manualText, 'sleep AND memory')
  assert.deepEqual(plan.blocks[0].sources, ['pubmed'])
  assert.equal(plan.blocks[1].enabled, false)
  assert.equal(plan.constraints.find((item) => item.field === 'time')?.value, '2020–2025')
  assert.equal(plan.constraints.find((item) => item.field === 'language')?.value, '仅英文文献')
  assert.equal(plan.constraints.find((item) => item.field === 'openAccess')?.value, '仅开放获取')
  const roundTrip = planToConditions(plan, { now: NOW })
  assert.deepEqual(conditionsFingerprint(roundTrip), conditionsFingerprint(conditions))
})

test('planToConditions 时间按自然年换算，偏好不进入硬过滤', () => {
  const plan = normalizePlan(sampleRaw(), { now: NOW, planId: 'p1' })
  const conditions = planToConditions(plan, { now: NOW })
  assert.equal(conditions.yearFrom, 2022)
  assert.equal(conditions.yearTo, 2026)
  assert.equal(conditions.language, 'eng')
  assert.equal(conditions.openAccessOnly, false)
  assert.deepEqual(conditions.sources, ['pubmed', 'europepmc', 'openalex'])
  // 偏好「多中心」只保存在方案中，不产生任何过滤字段
  assert.equal(plan.preferences[0].value, '多中心外部验证')
  assert.equal((conditions as unknown as Record<string, unknown>)['studyDesign'], undefined)
  assert.equal(conditions.queries.length, 2)
  assert.equal(conditions.queries[0].text, generateBlockText(plan, plan.blocks[0]))
  assert.equal(conditions.queries[1].text, plan.blocks[1].manualText)
  assert.deepEqual(conditions.queries[1].sources, ['pubmed', 'europepmc'])
  assert.equal(conditions.queries[1].perSource?.pubmed, 'LLM[tiab] AND CDS[tiab]')
  // 未选来源不会出现在条件里
  assert.ok(!conditions.queries.some((query) => query.sources?.includes('openreview' as never)))
})

test('中英文双语约束保持 any 并保留待确认，而非假装硬筛选', () => {
  const plan = normalizePlan(sampleRaw(), { now: NOW, planId: 'p2' })
  plan.constraints = plan.constraints.filter((item) => item.field !== 'language')
  plan.constraints.push({ id: 'c_lang2', field: 'language', label: '语种范围', value: '中英文文献', origin: 'user' })
  plan.openQuestions = [
    { id: 'q_lang', effect: 'language', text: '中英文文献如何落地？', options: ['不限语言', '仅中文文献（chi）', '仅英文文献（eng）'], answer: 0 },
  ]
  assert.equal(planToConditions(plan, { now: NOW }).language, 'any')
  const zh = answerQuestion(plan, 'q_lang', 1, NOW)
  assert.equal(planToConditions(zh, { now: NOW }).language, 'chi')
})

test('parseYearRange 支持近五年/近十年/月份/显式区间', () => {
  assert.deepEqual(parseYearRange('近五年', 2026), { yearFrom: 2022, yearTo: 2026 })
  assert.deepEqual(parseYearRange('近十年', 2026), { yearFrom: 2017, yearTo: 2026 })
  assert.deepEqual(parseYearRange('最近 36 个月', 2026), { yearFrom: 2024, yearTo: 2026 })
  assert.deepEqual(parseYearRange('2020–2024', 2026), { yearFrom: 2020, yearTo: 2024 })
  assert.deepEqual(parseYearRange('2023 年至今', 2026), { yearFrom: 2023, yearTo: 2026 })
  assert.deepEqual(parseYearRange('不限时间', 2026), {})
})

test('词条开关：自动式同步、手工式保留并提示差异、移除/恢复不重复', () => {
  const base = normalizePlan(sampleRaw(), { now: NOW, planId: 'p3' })
  assert.match(generateBlockText(base, base.blocks[0]), /LLM\[tiab\]/)

  const off = toggleTerm(base, 't3', false, NOW)
  // 自动块移除 LLM，手工块保留原文
  assert.doesNotMatch(generateBlockText(off, off.blocks[0]), /LLM/)
  assert.equal(off.blocks[1].manualText, base.blocks[1].manualText)
  const conflicts = manualBlockConflicts(off, 'b2')
  assert.deepEqual(conflicts.map((term) => term.id), ['t3'])
  assert.equal(manualBlockConflicts(ackDisabledTerm(off, 'b2', 't3', NOW), 'b2').length, 0)

  const removed = removeDisabledTerm(off, 'b2', 't3', NOW)
  assert.doesNotMatch(removed.blocks[1].manualText ?? '', /LLM/)
  assert.match(removed.blocks[1].manualText ?? '', /"large language model"\[tiab\]/)

  const restored = toggleTerm(off, 't3', true, NOW)
  assert.equal(restored.concepts[0].terms.length, base.concepts[0].terms.length)
  const count = generateBlockText(restored, restored.blocks[0]).match(/LLM/g)?.length ?? 0
  assert.equal(count, 1)
})

test('removeTermFromText 清理孤立 OR 与括号', () => {
  const term = { text: 'LLM', kind: 'abbreviation' as const }
  assert.equal(removeTermFromText('("large language model"[tiab] OR LLM[tiab]) AND CDSS[tiab]', term), '("large language model"[tiab]) AND CDSS[tiab]')
  assert.equal(removeTermFromText('LLM[tiab] AND CDSS[tiab]', term), 'AND CDSS[tiab]')
})

test('新增词按规范化文本去重，立即反映到自动式', () => {
  const plan = normalizePlan(sampleRaw(), { now: NOW, planId: 'p4' })
  const added = addTerm(plan, 'c2', { text: 'CDSS', kind: 'abbreviation' }, NOW)
  assert.match(generateBlockText(added, added.blocks[0]), /CDSS\[tiab\]/)
  const duplicate = addTerm(added, 'c1', { text: '  LLM ' }, NOW)
  assert.equal(duplicate, added)
})

test('删除条目进入已移除且可恢复，不丢 ID', () => {
  const plan = normalizePlan(sampleRaw(), { now: NOW, planId: 'p5' })
  const without = removePlanItem(plan, 'preferences', 'p_multi', NOW)
  assert.equal(without.preferences.length, 0)
  assert.equal(without.removed[0].id, 'p_multi')
  assert.equal(without.removed[0].prev, 'preferences')
  const restored = restorePlanItem(without, 'p_multi', NOW)
  assert.equal(restored.preferences[0].id, 'p_multi')
  assert.equal(restored.removed.length, 0)

  const added = addPlanItem(plan, 'constraints', { field: 'type', label: '文献类型', value: '仅随机对照试验' }, NOW)
  assert.equal(added.constraints.at(-1)?.origin, 'user')
})

test('手工模式与策略推荐', () => {
  const manual = createManualPlan('', { now: NOW })
  manual.blocks[0].manualText = 'sleep[tiab] AND memory[tiab]'
  const conditions = planToConditions(manual, { now: NOW })
  assert.equal(conditions.queries[0].text, 'sleep[tiab] AND memory[tiab]')
  assert.equal(conditions.queries[0].enabled, true)

  const added = addManualBlock(manual, { text: 'sleep quality' }, NOW)
  assert.equal(added.blocks.length, 2)
  assert.equal(resolveBlockText(added, added.blocks[1]), 'sleep quality')

  assert.deepEqual(recommendedSources('quick', '机器学习'), ['arxiv', 'openalex', 'semanticscholar'])
  assert.deepEqual(recommendedSources('review', '临床患者'), ['pubmed', 'europepmc', 'openalex', 'semanticscholar', 'arxiv', 'openreview'])
  assert.ok(!recommendedSources('exhaustive', '').includes('googlescholar'))

  // 非医学主题不默认推荐生物医学专用源
  const military = recommendedSources('review', '六代机隐身涂层成分')
  assert.ok(military.length > 0)
  assert.ok(!military.some((id) => ['pubmed', 'europepmc', 'pubtator'].includes(id)))
  assert.ok(!defaultPlanSources().some((id) => ['pubmed', 'europepmc', 'pubtator'].includes(id)))
  assert.deepEqual(filterSourcesForTopic(['pubmed', 'europepmc', 'openalex'], '六代机隐身涂层成分'), ['openalex'])
  assert.deepEqual(filterSourcesForTopic(['pubmed', 'europepmc', 'openalex'], '临床患者'), ['pubmed', 'europepmc', 'openalex'])
})

test('stale 检测：条件被手工修改后偏离方案映射', () => {
  const plan = normalizePlan(sampleRaw(), { now: NOW, planId: 'p6' })
  const conditions = planToConditions(plan, { now: NOW })
  assert.equal(planIsStale(plan, conditions, { now: NOW }), false)
  const edited = { ...conditions, queries: conditions.queries.map((query, index) => index === 0 ? { ...query, text: 'changed' } : query) }
  assert.equal(planIsStale(plan, edited, { now: NOW }), true)

  // 克隆隔离
  const clone = clonePlan(plan)
  clone.blocks[0].name = '改名'
  assert.notEqual(plan.blocks[0].name, '改名')
})
