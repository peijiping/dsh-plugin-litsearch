/**
 * 检索方案（SearchPlan）：纯类型 + 纯函数。
 *
 * 所有新建任务都带一份标准方案；方案只描述用户意图与检索块，真正执行仍然
 * 使用唯一的 `TaskConditions`。本文件不引入任何 Node 模块，Client 与 Host 共用。
 */

import { SOURCE_IDS } from './types.js'
import type {
  PlanCollectionMode,
  PlanMode,
  PlanOrigin,
  TermKind,
  TermSource,
  ConceptTerm,
  ConceptGroup,
  BlockRole,
  PlanItem,
  PlanQuestion,
  PlanQueryBlock,
  SearchPlan,
  SearchStrategy,
  SortMode,
  SourceId,
  TaskConditions,
  TaskLanguage,
  QueryBlock,
} from './types.js'

export const PLAN_VERSION = 1

const LIMITS = {
  request: 2_000,
  title: 80,
  goal: 500,
  item: 300,
  conceptName: 80,
  termText: 120,
  blockName: 80,
  blockText: 4_000,
  items: 20,
  questions: 10,
  concepts: 8,
  terms: 20,
  blocks: 5,
} as const

const PLAN_MODES: readonly PlanMode[] = ['ai', 'manual', 'derived']
const ORIGINS: readonly PlanOrigin[] = ['user', 'ai']
const TERM_KINDS: readonly TermKind[] = ['word', 'fullName', 'abbreviation', 'spellingVariant']
const TERM_SOURCES: readonly TermSource[] = ['user', 'ai', 'thesaurus']
const BLOCK_ROLES: readonly BlockRole[] = ['broad', 'precise', 'supplement', 'manual']
const STRATEGIES: readonly SearchStrategy[] = ['quick', 'review', 'exhaustive']
const COLLECTION_MODES: readonly PlanCollectionMode[] = ['preview', 'continuous']
const EXECUTION_LIMITS = { collectionLimit: 50_000, pageBudget: 1_000 } as const
const ITEM_LISTS = ['constraints', 'preferences', 'exclusions'] as const

export class PlanValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlanValidationError'
  }
}

export interface NormalizePlanOptions {
  mode?: PlanMode
  request?: string
  planId?: string
  model?: { provider: string; model: string }
  now?: Date
  version?: number
}

export interface PlanToConditionsOptions {
  now?: Date
  base?: Partial<TaskConditions>
}

export interface ManualPlanOptions {
  now?: Date
  planId?: string
  sources?: readonly SourceId[]
}

/** 仅覆盖生物医学与临床的专用来源。 */
const BIOMEDICAL_SOURCES: readonly SourceId[] = ['pubmed', 'europepmc', 'pubtator']

/** 默认勾选的数据源：多学科免费源（不含生物医学专用源；Google Scholar 始终不默认勾选）。 */
const DEFAULT_PLAN_SOURCES: readonly SourceId[] = [
  'openalex',
  'crossref',
  'semanticscholar',
  'arxiv',
  'doaj',
  'openaire',
]

export function defaultPlanSources(): SourceId[] {
  return [...DEFAULT_PLAN_SOURCES]
}

/** 方案深拷贝：所有可编辑对象/数组都与原对象隔离。 */
export function clonePlan(plan: SearchPlan): SearchPlan {
  return JSON.parse(JSON.stringify(plan)) as SearchPlan
}

export function newPlanId(prefix = 'plan'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function fail(message: string): never {
  throw new PlanValidationError(message)
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined
}

function readPlanInteger(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    fail(`${field} 必须是 1–${max} 的整数`)
  }
  return value
}

function isSource(value: unknown): value is SourceId {
  return typeof value === 'string' && (SOURCE_IDS as readonly string[]).includes(value)
}

/** 术语规范化：NFKC + 折叠空白 + 英文小写，用于去重与冲突匹配。 */
export function normalizeTermText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase()
}

function normalizeSourceList(raw: unknown): SourceId[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<SourceId>()
  for (const value of raw) {
    if (isSource(value)) seen.add(value)
  }
  return SOURCE_IDS.filter((id) => seen.has(id))
}

const CS_HINT =
  /(计算机|算法|机器学习|深度学习|软件|编译|分布式|自然语言处理|多模态|视觉|图像分割|影像分割|鲁棒性|预印本|顶会|machine learning|deep learning|computer vision|multimodal|segmentation|robustness|preprint|neuromorphic)/iu
const BIO_HINT =
  /(临床|医学|医疗|患者|健康|疾病|护理|老年|药理|流行病|循证|基因|细胞|蛋白|生物|医药|疫苗|免疫|肿瘤|癌|病毒|细菌|手术|药物|pubmed|clinical|medical|patient|health|disease|biomedical|gene|cell|protein|bio|vaccine|immune|cancer|tumor|virus|drug|surgery)/iu
const ENG_HINT =
  /(军工|国防|军事|武器|兵器|导弹|雷达|隐身|战机|飞机|航空|航天|火箭|卫星|舰船|船舶|坦克|装甲|弹药|推进|燃烧|材料|合金|涂层|机械|制造|化工|能源|电池|电子|电路|通信|信号|光学|激光|声学|物理|化学|military|defense|weapon|missile|radar|stealth|aircraft|aerospace|aviation|satellite|naval|armor|material|alloy|coating|mechanical|manufacturing|chemistry|physics|optics|laser|energy)/iu

export type PlanDomain = 'cs' | 'bio' | 'eng' | 'generic'

export function inferPlanDomain(text: string): PlanDomain {
  if (BIO_HINT.test(text)) return 'bio'
  if (CS_HINT.test(text)) return 'cs'
  if (ENG_HINT.test(text)) return 'eng'
  return 'generic'
}

/** 主题明显非生物医学（计算机 / 工程 / 军工等）时，返回 true。 */
export function isClearlyNonBiomedicalTopic(text: string): boolean {
  return !BIO_HINT.test(text) && (CS_HINT.test(text) || ENG_HINT.test(text))
}

/** 剔除主题明显不相关的生物医学专用来源；返回空数组时由调用方回落默认来源。 */
export function filterSourcesForTopic(sources: readonly SourceId[], topic: string): SourceId[] {
  if (!isClearlyNonBiomedicalTopic(topic)) return [...sources]
  return sources.filter((id) => !BIOMEDICAL_SOURCES.includes(id))
}

/** 策略对应的推荐数据源（规则表；Google Scholar 永不被自动推荐）。 */
export function recommendedSources(strategy: SearchStrategy, request = ''): SourceId[] {
  const domain = inferPlanDomain(request)
  if (strategy === 'exhaustive') {
    return domain === 'bio' ? [...SOURCE_IDS.filter((id) => id !== 'googlescholar')] : [...DEFAULT_PLAN_SOURCES]
  }
  if (strategy === 'quick') {
    if (domain === 'cs') return ['arxiv', 'openalex', 'semanticscholar']
    if (domain === 'bio') return ['pubmed', 'europepmc', 'openalex']
    return ['openalex', 'crossref', 'semanticscholar']
  }
  if (domain === 'cs') {
    return ['arxiv', 'openreview', 'openalex', 'semanticscholar', 'crossref']
  }
  if (domain === 'bio') {
    return ['pubmed', 'europepmc', 'openalex', 'semanticscholar', 'arxiv', 'openreview']
  }
  return ['openalex', 'crossref', 'semanticscholar', 'arxiv', 'doaj', 'openaire']
}

function uniqueId(raw: unknown, fallback: string, used: Set<string>): string {
  const text = asText(raw).slice(0, 80)
  let candidate = text !== '' ? text : fallback
  if (used.has(candidate)) {
    let index = 2
    while (used.has(`${candidate}-${index}`)) index += 1
    candidate = `${candidate}-${index}`
  }
  used.add(candidate)
  return candidate
}

function readItem(raw: unknown, index: number, used: Set<string>, prefix: string): PlanItem | null {
  if (!isRecord(raw)) return null
  const value = asText(raw['value']).slice(0, LIMITS.item)
  if (value === '') return null
  const field = asText(raw['field']).slice(0, 40) || 'other'
  const label = asText(raw['label']).slice(0, 40) || field
  const item: PlanItem = {
    id: uniqueId(raw['id'], `${prefix}_${index + 1}`, used),
    field,
    label,
    value,
    origin: oneOf(raw['origin'], ORIGINS) ?? 'ai',
  }
  if (raw['editedByUser'] === true) item.editedByUser = true
  const note = asText(raw['note']).slice(0, 200)
  if (note !== '') item.note = note
  return item
}

function readItems(raw: unknown, prefix: string, used: Set<string>): PlanItem[] {
  if (!Array.isArray(raw)) return []
  const items: PlanItem[] = []
  for (const entry of raw) {
    if (items.length >= LIMITS.items) break
    const item = readItem(entry, items.length, used, prefix)
    if (item !== null) items.push(item)
  }
  return items
}

function readQuestion(raw: unknown, index: number, used: Set<string>): PlanQuestion | null {
  if (!isRecord(raw)) return null
  const text = asText(raw['text']).slice(0, 400)
  if (text === '') return null
  const options = Array.isArray(raw['options'])
    ? raw['options'].map((option) => asText(option).slice(0, 160)).filter((option) => option !== '').slice(0, 6)
    : []
  if (options.length === 0) return null
  const question: PlanQuestion = {
    id: uniqueId(raw['id'], `q_${index + 1}`, used),
    text,
    options,
  }
  const answer = raw['answer']
  if (typeof answer === 'number' && Number.isInteger(answer) && answer >= 0 && answer < options.length) {
    question.answer = answer
  }
  const effect = asText(raw['effect']).slice(0, 40)
  if (effect !== '') question.effect = effect
  return question
}

function readTerm(raw: unknown, index: number, used: Set<string>): ConceptTerm | null {
  if (!isRecord(raw)) return null
  const text = asText(raw['text']).slice(0, LIMITS.termText)
  if (text === '') return null
  const key = normalizeTermText(text)
  if (used.has(key)) return null
  used.add(key)
  const lang =
    raw['lang'] === 'zh' || raw['lang'] === 'en' || raw['lang'] === 'other'
      ? raw['lang']
      : /[\u3400-\u9fff]/u.test(text)
        ? 'zh'
        : 'en'
  const ambiguous = raw['ambiguous'] === true
  const term: ConceptTerm = {
    id: uniqueId(raw['id'], `t_${index + 1}`, new Set()),
    text,
    lang,
    kind: oneOf(raw['kind'], TERM_KINDS) ?? 'word',
    source: oneOf(raw['source'], TERM_SOURCES) ?? 'ai',
    enabled: typeof raw['enabled'] === 'boolean' ? raw['enabled'] : !ambiguous,
  }
  if (ambiguous) term.ambiguous = true
  const note = asText(raw['note']).slice(0, 200)
  if (note !== '') term.note = note
  return term
}

function readConcept(raw: unknown, index: number, usedIds: Set<string>, termIndex: { n: number }): ConceptGroup | null {
  if (!isRecord(raw)) return null
  const name = asText(raw['name']).slice(0, LIMITS.conceptName)
  if (name === '') return null
  const usedTerms = new Set<string>()
  const terms: ConceptTerm[] = []
  if (Array.isArray(raw['terms'])) {
    for (const entry of raw['terms']) {
      if (terms.length >= LIMITS.terms) break
      termIndex.n += 1
      const term = readTerm(entry, termIndex.n, usedTerms)
      if (term !== null) terms.push(term)
    }
  }
  if (terms.length === 0) return null
  return {
    id: uniqueId(raw['id'], `c${index + 1}`, usedIds),
    name,
    role: raw['role'] === 'supplement' ? 'supplement' : 'core',
    terms,
  }
}

function readManualText(raw: unknown): string | null {
  if (raw === null) return null
  if (typeof raw !== 'string') return null
  return raw.trim().slice(0, LIMITS.blockText)
}

/**
 * 校验并规范化任意来源的方案对象（AI 输出 / Client 草稿 / 旧数据）。
 *
 * 结构错误抛出 `PlanValidationError`；可修复的问题（缺 id、越界、未知来源）在
 * 限制范围内被清洗，避免把半成品写进任务。
 */
export function normalizePlan(raw: unknown, opts: NormalizePlanOptions = {}): SearchPlan {
  if (!isRecord(raw)) fail('方案必须是 JSON 对象')
  const now = opts.now ?? new Date()
  const nowIso = now.toISOString()

  const rawMode = raw['mode']
  const mode = opts.mode ?? oneOf(rawMode, PLAN_MODES)
  if (mode === undefined) {
    if (rawMode !== undefined) fail('mode 只能是 ai / manual / derived')
  }
  const resolvedMode: PlanMode = mode ?? 'manual'
  if (opts.mode !== undefined && rawMode !== undefined && mode === undefined) fail('mode 不合法')

  const request = (opts.request ?? (typeof raw['request'] === 'string' ? raw['request'] : ''))
    .trim()
    .slice(0, LIMITS.request)

  const goalRaw = isRecord(raw['goal']) ? raw['goal'] : {}
  const goalValue = (typeof goalRaw['value'] === 'string' ? goalRaw['value'] : '').trim().slice(0, LIMITS.goal)
  const goalOrigin = oneOf(goalRaw['origin'], ORIGINS) ?? 'ai'
  const goal: SearchPlan['goal'] = {
    value: goalValue,
    origin: goalOrigin,
    ...(goalRaw['editedByUser'] === true ? { editedByUser: true } : {}),
  }

  const usedIds = new Set<string>()
  const population =
    readItem(raw['population'], 0, usedIds, 'pop') ?? {
      id: uniqueId('pop', 'pop', usedIds),
      field: 'population',
      label: '研究对象',
      value: '',
      origin: 'user',
    }
  const constraints = readItems(raw['constraints'], 'c', usedIds)
  const preferences = readItems(raw['preferences'], 'p', usedIds)
  const exclusions = readItems(raw['exclusions'], 'e', usedIds)

  const removed: SearchPlan['removed'] = []
  if (Array.isArray(raw['removed'])) {
    for (const entry of raw['removed']) {
      if (removed.length >= LIMITS.items) break
      const item = readItem(entry, removed.length, usedIds, 'r')
      if (item === null || !isRecord(entry)) continue
      const prev = oneOf(entry['prev'], ITEM_LISTS) ?? 'preferences'
      removed.push({ ...item, prev })
    }
  }

  const openQuestions: PlanQuestion[] = []
  const usedQuestionIds = new Set<string>()
  if (Array.isArray(raw['openQuestions'])) {
    for (const entry of raw['openQuestions']) {
      if (openQuestions.length >= LIMITS.questions) break
      const question = readQuestion(entry, openQuestions.length, usedQuestionIds)
      if (question !== null) openQuestions.push(question)
    }
  }

  const conceptIds = new Set<string>()
  const termIndex = { n: 0 }
  const concepts: ConceptGroup[] = []
  if (Array.isArray(raw['concepts'])) {
    for (const entry of raw['concepts']) {
      if (concepts.length >= LIMITS.concepts) break
      const concept = readConcept(entry, concepts.length, conceptIds, termIndex)
      if (concept !== null) concepts.push(concept)
    }
  }

  const strategy = oneOf(raw['strategy'], STRATEGIES) ?? 'review'
  const rawCollectionMode = raw['collectionMode']
  let collectionMode: PlanCollectionMode
  if (rawCollectionMode === undefined || rawCollectionMode === null) {
    collectionMode = strategy === 'exhaustive' ? 'continuous' : 'preview'
  } else {
    const parsed = oneOf(rawCollectionMode, COLLECTION_MODES)
    if (parsed === undefined) fail('collectionMode 只能是 preview / continuous')
    collectionMode = parsed
  }
  const collectionLimit = readPlanInteger(
    raw['collectionLimit'],
    'collectionLimit',
    EXECUTION_LIMITS.collectionLimit,
  )
  const pageBudget = readPlanInteger(raw['pageBudget'], 'pageBudget', EXECUTION_LIMITS.pageBudget)
  const conceptByName = new Map(concepts.map((concept) => [normalizeTermText(concept.name), concept.id]))
  const knownConceptIds = new Set(concepts.map((concept) => concept.id))

  const usedBlockIds = new Set<string>()
  const blocks: PlanQueryBlock[] = []
  if (Array.isArray(raw['blocks'])) {
    for (const entry of raw['blocks']) {
      if (blocks.length >= LIMITS.blocks) break
      if (!isRecord(entry)) continue
      const rawConceptIds = Array.isArray(entry['conceptIds']) ? entry['conceptIds'] : []
      const mappedIds = new Set<string>()
      for (const value of rawConceptIds) {
        if (typeof value !== 'string') continue
        if (knownConceptIds.has(value)) mappedIds.add(value)
        else {
          const byName = conceptByName.get(normalizeTermText(value))
          if (byName !== undefined) mappedIds.add(byName)
        }
      }
      const role = oneOf(entry['role'], BLOCK_ROLES) ?? (concepts.length > 0 ? 'broad' : 'manual')
      const manualText = readManualText(entry['manualText'])
      const conceptList = concepts.map((concept) => concept.id).filter((id) => mappedIds.has(id))
      if ((manualText === null || manualText === '') && conceptList.length === 0) continue
      const perSource: Partial<Record<SourceId, string>> = {}
      if (isRecord(entry['perSource'])) {
        for (const [key, value] of Object.entries(entry['perSource'])) {
          if (isSource(key) && typeof value === 'string' && value.trim() !== '') {
            perSource[key] = value.trim().slice(0, LIMITS.blockText)
          }
        }
      }
      const rawSources = normalizeSourceList(entry['sources'])
      const block: PlanQueryBlock = {
        id: uniqueId(entry['id'], `b${blocks.length + 1}`, usedBlockIds),
        name: asText(entry['name']).slice(0, LIMITS.blockName) || `检索块 ${blocks.length + 1}`,
        role,
        enabled: entry['enabled'] !== false,
        conceptIds: conceptList,
        tags: entry['tags'] === true,
        manualText,
        perSource,
        sources: rawSources.length > 0 ? rawSources : null,
      }
      if (Array.isArray(entry['ackDisabled'])) {
        const acked = entry['ackDisabled'].filter((id): id is string => typeof id === 'string')
        if (acked.length > 0) block.ackDisabled = [...new Set(acked)]
      }
      blocks.push(block)
    }
  }
  if (blocks.length === 0) {
    if (concepts.length > 0) {
      blocks.push({
        id: 'b1',
        name: '宽泛 · 主问题',
        role: 'broad',
        enabled: true,
        conceptIds: concepts.map((concept) => concept.id),
        tags: true,
        manualText: null,
        perSource: {},
        sources: null,
      })
    } else if (resolvedMode !== 'manual') {
      fail('方案没有可用的检索块')
    }
  }

  let sources = normalizeSourceList(raw['sources'])
  if (sources.length === 0) sources = recommendedSources(strategy, request)

  const modelRaw = opts.model ?? (isRecord(raw['model']) ? raw['model'] : undefined)
  const model =
    isRecord(modelRaw) && asText(modelRaw['provider']) !== '' && asText(modelRaw['model']) !== ''
      ? { provider: asText(modelRaw['provider']).slice(0, 80), model: asText(modelRaw['model']).slice(0, 120) }
      : undefined

  const createdAt =
    typeof raw['createdAt'] === 'string' && !Number.isNaN(Date.parse(raw['createdAt']))
      ? raw['createdAt']
      : nowIso
  const version =
    typeof raw['version'] === 'number' && Number.isInteger(raw['version']) && raw['version'] >= 1
      ? raw['version']
      : opts.version ?? 1
  const planId =
    (opts.planId ?? asText(raw['planId'])).slice(0, 80) || newPlanId()

  const title = asText(raw['title']).replace(/\s+/gu, ' ').slice(0, LIMITS.title)

  const plan: SearchPlan = {
    planVersion: PLAN_VERSION,
    planId,
    version,
    mode: resolvedMode,
    request,
    goal,
    population,
    constraints,
    preferences,
    exclusions,
    removed,
    openQuestions,
    concepts,
    strategy,
    collectionMode,
    ...(collectionLimit === undefined ? {} : { collectionLimit }),
    ...(pageBudget === undefined ? {} : { pageBudget }),
    blocks,
    sources,
    createdAt,
    updatedAt: nowIso,
  }
  if (title !== '') plan.title = title
  if (model !== undefined) plan.model = model
  return plan
}

/** 手工起点：不调用模型，直接生成一个可编辑手工块的标准方案。 */
export function createManualPlan(initialText = '', opts: ManualPlanOptions = {}): SearchPlan {
  const now = opts.now ?? new Date()
  const text = initialText.trim().slice(0, LIMITS.blockText)
  const sources = normalizeSourceList(opts.sources)
  return {
    planVersion: PLAN_VERSION,
    planId: opts.planId ?? newPlanId('manual'),
    version: 1,
    mode: 'manual',
    request: text.slice(0, LIMITS.request),
    goal: { value: '', origin: 'user' },
    population: { id: 'pop', field: 'population', label: '研究对象', value: '', origin: 'user' },
    constraints: [],
    preferences: [],
    exclusions: [],
    removed: [],
    openQuestions: [],
    concepts: [],
    strategy: 'review',
    collectionMode: 'preview',
    blocks: [
      {
        id: 'b1',
        name: '手工检索式',
        role: 'manual',
        enabled: true,
        conceptIds: [],
        tags: false,
        manualText: text,
        perSource: {},
        sources: null,
      },
    ],
    sources: sources.length > 0 ? sources : defaultPlanSources(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  }
}

function yearText(conditions: TaskConditions): string {
  if (conditions.yearFrom !== undefined && conditions.yearTo !== undefined) {
    return `${conditions.yearFrom}–${conditions.yearTo}`
  }
  if (conditions.yearFrom !== undefined) return `${conditions.yearFrom} 年至今`
  if (conditions.yearTo !== undefined) return `截至 ${conditions.yearTo}`
  return ''
}

const LANGUAGE_TEXT: Record<TaskLanguage, string> = {
  any: '不限语言',
  eng: '仅英文文献',
  chi: '仅中文文献',
  jpn: '仅日文文献',
  kor: '仅韩文文献',
  fre: '仅法文文献',
  ger: '仅德文文献',
  spa: '仅西班牙文文献',
  rus: '仅俄文文献',
  ita: '仅意大利文文献',
  por: '仅葡萄牙文文献',
}

/** 既有条件 → 标准方案（用于直查、轮次复制、导入、旧任务升级）。 */
export function planFromConditions(
  conditions: TaskConditions,
  mode: 'manual' | 'derived' = 'derived',
  opts: { now?: Date; planId?: string } = {},
): SearchPlan {
  const now = opts.now ?? new Date()
  const constraints: PlanItem[] = []
  const time = yearText(conditions)
  if (time !== '') {
    constraints.push({ id: 'c_time', field: 'time', label: '时间范围', value: time, origin: 'user' })
  }
  if (conditions.language !== 'any') {
    constraints.push({
      id: 'c_language',
      field: 'language',
      label: '语种范围',
      value: LANGUAGE_TEXT[conditions.language],
      origin: 'user',
    })
  }
  if (conditions.openAccessOnly) {
    constraints.push({ id: 'c_oa', field: 'openAccess', label: '开放获取', value: '仅开放获取', origin: 'user' })
  }
  const blocks: PlanQueryBlock[] = conditions.queries.map((query, index) => ({
    id: query.id || `b${index + 1}`,
    name: query.name || `检索式 ${index + 1}`,
    role: 'manual',
    enabled: query.enabled,
    conceptIds: [],
    tags: false,
    manualText: query.text,
    perSource: query.perSource === undefined ? {} : { ...query.perSource },
    sources: query.sources !== undefined && query.sources.length > 0 ? [...query.sources] : null,
  }))
  const request = conditions.queries
    .map((query) => query.text)
    .join('\n')
    .slice(0, LIMITS.request)
  return {
    planVersion: PLAN_VERSION,
    planId: opts.planId ?? newPlanId(mode),
    version: 1,
    mode,
    request,
    goal: { value: '', origin: 'ai' },
    population: { id: 'pop', field: 'population', label: '研究对象', value: '', origin: 'user' },
    constraints,
    preferences: [],
    exclusions: [],
    removed: [],
    openQuestions: [],
    concepts: [],
    strategy: conditions.collectionMode === 'continuous' ? 'exhaustive' : 'review',
    collectionMode: conditions.collectionMode ?? 'preview',
    ...(conditions.collectionLimit === undefined ? {} : { collectionLimit: conditions.collectionLimit }),
    ...(conditions.pageBudget === undefined ? {} : { pageBudget: conditions.pageBudget }),
    blocks,
    sources: [...conditions.sources],
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  }
}

// ---- 词表与表达式 ----------------------------------------------------------

/** 单个词条在表达式中的写法：缩写原样，含空格/CJK 的加引号，可带 `[tiab]`。 */
export function termExpression(term: Pick<ConceptTerm, 'text' | 'kind'>, tags: boolean): string {
  const text = term.text.trim()
  const needsQuote = /[\s\u3400-\u9fff]/u.test(text)
  const body = term.kind === 'abbreviation' ? text : needsQuote ? `"${text}"` : text
  return tags ? `${body}[tiab]` : body
}

function conceptExpression(concept: ConceptGroup | undefined, tags: boolean): string {
  if (concept === undefined) return ''
  const parts = [
    ...new Set(
      concept.terms
        .filter((term) => term.enabled && term.text.trim() !== '')
        .map((term) => termExpression(term, tags)),
    ),
  ]
  if (parts.length === 0) return ''
  return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`
}

/** 自动检索块表达式：组内 OR、组间 AND；手工块不参与重算。 */
export function generateBlockText(
  plan: Pick<SearchPlan, 'concepts'>,
  block: Pick<PlanQueryBlock, 'conceptIds' | 'tags'>,
): string {
  const lookup = new Map(plan.concepts.map((concept) => [concept.id, concept]))
  return block.conceptIds
    .map((id) => conceptExpression(lookup.get(id), block.tags))
    .filter((part) => part !== '')
    .join(' AND ')
}

/** 方案块的可编辑文本：手工块优先，否则按词表生成。 */
export function resolveBlockText(
  plan: Pick<SearchPlan, 'concepts'>,
  block: PlanQueryBlock,
): string {
  if (block.manualText !== null) return block.manualText
  return generateBlockText(plan, block)
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

export function textHasTerm(text: string, term: Pick<ConceptTerm, 'text'>): boolean {
  if (text === '') return false
  const needle = escapeRegExp(term.text.trim()).replace(/\s+/gu, '\\s+')
  if (needle === '') return false
  if (/^[A-Za-z0-9-]+$/u.test(term.text.trim())) {
    return new RegExp(`(^|[^A-Za-z0-9])${needle}([^A-Za-z0-9]|$)`, 'iu').test(text)
  }
  return new RegExp(needle, 'iu').test(text)
}

/** 手工式中仍保留、但词条已被关闭且用户未确认保留的差异。 */
export function manualBlockConflicts(plan: SearchPlan, blockId: string): ConceptTerm[] {
  const block = plan.blocks.find((entry) => entry.id === blockId)
  if (block === undefined || block.manualText === null) return []
  const acked = new Set(block.ackDisabled ?? [])
  const terms = plan.concepts.flatMap((concept) => concept.terms)
  const seen = new Set<string>()
  return terms.filter((term) => {
    if (term.enabled || acked.has(term.id)) return false
    const key = normalizeTermText(term.text)
    if (seen.has(key)) return false
    if (!textHasTerm(block.manualText ?? '', term)) return false
    seen.add(key)
    return true
  })
}

/** 温和地从手工式中移除一个词条，并清理孤立的 OR / 括号。 */
export function removeTermFromText(text: string, term: Pick<ConceptTerm, 'text' | 'kind'>): string {
  const trimmed = term.text.trim()
  if (trimmed === '') return text
  const body = escapeRegExp(trimmed).replace(/\s+/gu, '\\s+')
  const cjk = /[\u3400-\u9fff]/u.test(trimmed)
  const word =
    term.kind === 'abbreviation'
      ? body
      : cjk
        ? `(?:"${body}"|${body})`
        : `(?:"${body}"|\\b${body}\\b)`
  const token = `(?:${word})(?:\\[[^\\]]+\\])?`
  let out = text.replace(new RegExp(`(?:\\s+OR\\s+)?${token}`, 'iu'), '')
  out = out.replace(/\(\s*OR\s+/gu, '(').replace(/\s+OR\s*\)/gu, ')').replace(/\(\s*\)/gu, '')
  return out
    .replace(/\s+/gu, ' ')
    .replace(/\(\s+/gu, '(')
    .replace(/\s+\)/gu, ')')
    .trim()
}

function touch(plan: SearchPlan, now: Date): SearchPlan {
  return { ...plan, updatedAt: now.toISOString() }
}

export function toggleTerm(
  plan: SearchPlan,
  termId: string,
  enabled?: boolean,
  now: Date = new Date(),
): SearchPlan {
  let changed = false
  const concepts = plan.concepts.map((concept) => ({
    ...concept,
    terms: concept.terms.map((term) => {
      if (term.id !== termId) return term
      const next = enabled ?? !term.enabled
      if (next === term.enabled) return term
      changed = true
      return { ...term, enabled: next }
    }),
  }))
  if (!changed) return plan
  // 词条状态变化后清空各块确认记录，让差异重新显现。
  const blocks = plan.blocks.map((block) =>
    block.ackDisabled === undefined ? block : { ...block, ackDisabled: [] },
  )
  return touch({ ...plan, concepts, blocks }, now)
}

export function addTerm(
  plan: SearchPlan,
  conceptId: string,
  input: { text: string; lang?: ConceptTerm['lang']; kind?: TermKind; source?: TermSource },
  now: Date = new Date(),
): SearchPlan {
  const text = input.text.trim().slice(0, LIMITS.termText)
  if (text === '') return plan
  const key = normalizeTermText(text)
  const exists = plan.concepts.some((concept) =>
    concept.terms.some((term) => normalizeTermText(term.text) === key),
  )
  if (exists) return plan
  const used = new Set(plan.concepts.flatMap((concept) => concept.terms.map((term) => term.id)))
  const lang = input.lang ?? (/[\u3400-\u9fff]/u.test(text) ? 'zh' : 'en')
  const kind = input.kind ?? 'word'
  const concepts = plan.concepts.map((concept) => {
    if (concept.id !== conceptId || concept.terms.length >= LIMITS.terms) return concept
    return {
      ...concept,
      terms: [
        ...concept.terms,
        {
          id: uniqueId(undefined, `t_${Date.now().toString(36)}`, used),
          text,
          lang,
          kind,
          source: input.source ?? 'user',
          enabled: true,
        },
      ],
    }
  })
  return touch({ ...plan, concepts }, now)
}

export function removeTerm(
  plan: SearchPlan,
  conceptId: string,
  termId: string,
  now: Date = new Date(),
): SearchPlan {
  const concepts = plan.concepts
    .map((concept) =>
      concept.id === conceptId
        ? { ...concept, terms: concept.terms.filter((term) => term.id !== termId) }
        : concept,
    )
    .filter((concept) => concept.terms.length > 0)
  const validIds = new Set(concepts.map((concept) => concept.id))
  const blocks = plan.blocks.map((block) => ({
    ...block,
    conceptIds: block.conceptIds.filter((id) => validIds.has(id)),
    ...(block.ackDisabled === undefined
      ? {}
      : { ackDisabled: block.ackDisabled.filter((id) => id !== termId) }),
  }))
  return touch({ ...plan, concepts, blocks }, now)
}

export function setBlockManual(
  plan: SearchPlan,
  blockId: string,
  manualText: string | null,
  now: Date = new Date(),
): SearchPlan {
  const blocks = plan.blocks.map((block) => {
    if (block.id !== blockId) return block
    const next: PlanQueryBlock = { ...block, manualText, ackDisabled: [] }
    if (manualText === null) next.ackDisabled = []
    return next
  })
  return touch({ ...plan, blocks }, now)
}

export function updateBlock(
  plan: SearchPlan,
  blockId: string,
  patch: Partial<Pick<PlanQueryBlock, 'name' | 'enabled' | 'tags' | 'sources' | 'manualText' | 'perSource'>>,
  now: Date = new Date(),
): SearchPlan {
  const blocks = plan.blocks.map((block) => {
    if (block.id !== blockId) return block
    const next: PlanQueryBlock = { ...block, ...patch }
    if (patch.sources !== undefined) {
      next.sources = patch.sources === null || patch.sources.length === 0 ? null : [...new Set(patch.sources)]
    }
    if (patch.perSource !== undefined) next.perSource = { ...patch.perSource }
    return next
  })
  return touch({ ...plan, blocks }, now)
}

export function addManualBlock(
  plan: SearchPlan,
  input: { name?: string; text?: string } = {},
  now: Date = new Date(),
): SearchPlan {
  if (plan.blocks.length >= LIMITS.blocks) return plan
  const used = new Set(plan.blocks.map((block) => block.id))
  const block: PlanQueryBlock = {
    id: uniqueId(undefined, `b${plan.blocks.length + 1}`, used),
    name: input.name?.trim().slice(0, LIMITS.blockName) || `手工检索式 ${plan.blocks.length + 1}`,
    role: 'manual',
    enabled: true,
    conceptIds: [],
    tags: false,
    manualText: (input.text ?? '').trim().slice(0, LIMITS.blockText),
    perSource: {},
    sources: null,
  }
  return touch({ ...plan, blocks: [...plan.blocks, block] }, now)
}

export function removeBlock(plan: SearchPlan, blockId: string, now: Date = new Date()): SearchPlan {
  if (plan.blocks.length <= 1) return plan
  return touch({ ...plan, blocks: plan.blocks.filter((block) => block.id !== blockId) }, now)
}

/** 找出互为包含关系的启用检索块（概念集合相同或一方包含另一方）。 */
export function overlappingBlockPairs(plan: Pick<SearchPlan, 'blocks'>): [string, string][] {
  const active = plan.blocks.filter((block) => block.enabled && block.conceptIds.length > 0)
  const pairs: [string, string][] = []
  for (let left = 0; left < active.length; left += 1) {
    for (let right = left + 1; right < active.length; right += 1) {
      const a = new Set(active[left]?.conceptIds ?? [])
      const b = new Set(active[right]?.conceptIds ?? [])
      if (a.size === 0 || b.size === 0) continue
      const aInB = [...a].every((id) => b.has(id))
      const bInA = [...b].every((id) => a.has(id))
      if (aInB || bInA) pairs.push([active[left]!.id, active[right]!.id])
    }
  }
  return pairs
}

export function removeDisabledTerm(
  plan: SearchPlan,
  blockId: string,
  termId: string,
  now: Date = new Date(),
): SearchPlan {
  const term = plan.concepts.flatMap((concept) => concept.terms).find((entry) => entry.id === termId)
  if (term === undefined) return plan
  const blocks = plan.blocks.map((block) =>
    block.id === blockId && block.manualText !== null
      ? { ...block, manualText: removeTermFromText(block.manualText, term) }
      : block,
  )
  return touch({ ...plan, blocks }, now)
}

export function ackDisabledTerm(
  plan: SearchPlan,
  blockId: string,
  termId: string,
  now: Date = new Date(),
): SearchPlan {
  const blocks = plan.blocks.map((block) => {
    if (block.id !== blockId) return block
    const acked = new Set(block.ackDisabled ?? [])
    acked.add(termId)
    return { ...block, ackDisabled: [...acked] }
  })
  return touch({ ...plan, blocks }, now)
}

export function answerQuestion(
  plan: SearchPlan,
  questionId: string,
  answer: number | undefined,
  now: Date = new Date(),
): SearchPlan {
  const openQuestions = plan.openQuestions.map((question) => {
    if (question.id !== questionId) return question
    const next: PlanQuestion = { ...question }
    if (answer === undefined || !Number.isInteger(answer) || answer < 0 || answer >= question.options.length) {
      delete next.answer
    } else next.answer = answer
    return next
  })
  return touch({ ...plan, openQuestions }, now)
}

export type PlanItemList = (typeof ITEM_LISTS)[number]

export function addPlanItem(
  plan: SearchPlan,
  list: PlanItemList,
  input: { field: string; label: string; value: string },
  now: Date = new Date(),
): SearchPlan {
  const value = input.value.trim().slice(0, LIMITS.item)
  if (value === '' || plan[list].length >= LIMITS.items) return plan
  const used = new Set([
    plan.population.id,
    ...plan.constraints.map((item) => item.id),
    ...plan.preferences.map((item) => item.id),
    ...plan.exclusions.map((item) => item.id),
    ...plan.removed.map((item) => item.id),
  ])
  const item: PlanItem = {
    id: uniqueId(undefined, `${list[0]}_${Date.now().toString(36)}`, used),
    field: input.field.trim().slice(0, 40) || 'other',
    label: input.label.trim().slice(0, 40) || '其他要求',
    value,
    origin: 'user',
  }
  return touch({ ...plan, [list]: [...plan[list], item] }, now)
}

export function editPlanItem(
  plan: SearchPlan,
  itemId: string,
  value: string,
  now: Date = new Date(),
): SearchPlan {
  const nextValue = value.trim().slice(0, LIMITS.item)
  if (nextValue === '') return plan
  const edit = (item: PlanItem): PlanItem =>
    item.id === itemId ? { ...item, value: nextValue, editedByUser: true } : item
  return touch(
    {
      ...plan,
      population: plan.population.id === itemId ? edit(plan.population) : plan.population,
      constraints: plan.constraints.map(edit),
      preferences: plan.preferences.map(edit),
      exclusions: plan.exclusions.map(edit),
    },
    now,
  )
}

export function removePlanItem(
  plan: SearchPlan,
  list: PlanItemList,
  itemId: string,
  now: Date = new Date(),
): SearchPlan {
  const target = plan[list].find((item) => item.id === itemId)
  if (target === undefined) return plan
  const remaining = plan[list].filter((item) => item.id !== itemId)
  const removed: SearchPlan['removed'] = [...plan.removed, { ...target, prev: list }]
  return touch({ ...plan, [list]: remaining, removed }, now)
}

export function restorePlanItem(
  plan: SearchPlan,
  itemId: string,
  now: Date = new Date(),
): SearchPlan {
  const target = plan.removed.find((item) => item.id === itemId)
  if (target === undefined) return plan
  const removed = plan.removed.filter((item) => item.id !== itemId)
  const { prev, ...item } = target
  const list: PlanItemList = ITEM_LISTS.includes(prev as PlanItemList)
    ? (prev as PlanItemList)
    : 'preferences'
  if (plan[list].length >= LIMITS.items) return plan
  return touch({ ...plan, removed, [list]: [...plan[list], item] }, now)
}

export function setGoal(
  plan: SearchPlan,
  value: string,
  now: Date = new Date(),
): SearchPlan {
  return touch(
    { ...plan, goal: { value: value.trim().slice(0, LIMITS.goal), origin: plan.goal.origin, editedByUser: true } },
    now,
  )
}

// ---- 方案 → 执行条件 --------------------------------------------------------

const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

function parseCount(text: string): number | undefined {
  if (/^\d+$/u.test(text)) return Number(text)
  let total = 0
  let current = 0
  let seen = false
  for (const char of text) {
    if (char in CHINESE_DIGITS) {
      current = CHINESE_DIGITS[char] as number
      seen = true
    } else if (char === '十') {
      total += (current === 0 ? 1 : current) * 10
      current = 0
      seen = true
    } else if (char === '百') {
      total += (current === 0 ? 1 : current) * 100
      current = 0
      seen = true
    } else return undefined
  }
  return seen ? total + current : undefined
}

/** 把「近五年 / 近 36 个月 / 2020–2024」换算为自然年范围（含今年）。 */
export function parseYearRange(
  value: string,
  currentYear: number = new Date().getFullYear(),
): { yearFrom?: number; yearTo?: number } {
  const text = value.trim()
  if (text === '' || /不限|任意|全部时间|all time/iu.test(text)) return {}
  const since = text.match(/(\d{4})\s*年?\s*(?:至今|到现在|present|now)/iu)
  if (since !== null) return { yearFrom: Number(since[1]), yearTo: currentYear }
  const explicit = text.match(/(\d{4})\s*(?:年)?\s*[-–—~至到]\s*(\d{4})\s*年?/u)
  if (explicit !== null) {
    const from = Number(explicit[1])
    const to = Number(explicit[2])
    if (from <= to) return { yearFrom: from, yearTo: to }
  }
  if (/今年|本年/u.test(text)) return { yearFrom: currentYear, yearTo: currentYear }
  const months = text.match(/(?:近|最近|过去)\s*([一二两三四五六七八九十百\d]+)\s*个?月/u)
  if (months !== null) {
    const count = parseCount(months[1] ?? '')
    if (count !== undefined && count > 0) {
      const years = Math.max(1, Math.ceil(count / 12))
      return { yearFrom: currentYear - years + 1, yearTo: currentYear }
    }
  }
  const years = text.match(/(?:近|最近|过去)\s*([一二两三四五六七八九十百\d]+)\s*年/u)
  if (years !== null) {
    const count = parseCount(years[1] ?? '')
    if (count !== undefined && count > 0) {
      return { yearFrom: currentYear - count + 1, yearTo: currentYear }
    }
  }
  const single = text.match(/^(\d{4})$/u)
  if (single !== null) {
    const year = Number(single[1])
    return { yearFrom: year, yearTo: year }
  }
  return {}
}

function mapLanguage(plan: SearchPlan): TaskLanguage {
  const question = plan.openQuestions.find((entry) => entry.effect === 'language')
  if (question?.answer !== undefined) {
    const option = question.options[question.answer] ?? ''
    if (/仅中文|只中文|中文文献/u.test(option)) return 'chi'
    if (/仅英文|只英文|英文文献/u.test(option)) return 'eng'
    return 'any'
  }
  const constraint = plan.constraints.find((item) => item.field === 'language')
  const value = constraint?.value ?? ''
  if (/中英文|双语|不限/u.test(value)) return 'any'
  if (/仅中文|只中文|中文文献|仅限中文/u.test(value)) return 'chi'
  if (/仅英文|只英文|英文文献|仅限英文/u.test(value)) return 'eng'
  return 'any'
}

function mapOpenAccess(plan: SearchPlan): boolean {
  const item = plan.constraints.find((entry) => entry.field === 'openAccess')
  if (item === undefined) return false
  return !/不限|否|全部|no|false/iu.test(item.value)
}

/**
 * 方案 → 可执行条件（Host 权威实现，Client 预览调用同一函数）。
 *
 * 偏好（preferences）不进入硬过滤；无法精确执行的约束保留在方案与待确认中。
 */
export function planToConditions(
  plan: SearchPlan,
  opts: PlanToConditionsOptions = {},
): TaskConditions {
  const now = opts.now ?? new Date()
  const currentYear = now.getFullYear()
  const timeItem = plan.constraints.find((item) => item.field === 'time')
  let range: { yearFrom?: number; yearTo?: number } = {}
  if (timeItem !== undefined) range = parseYearRange(timeItem.value, currentYear)
  if (range.yearFrom === undefined && range.yearTo === undefined) {
    const question = plan.openQuestions.find((entry) => entry.effect === 'time')
    if (question?.answer !== undefined) {
      range = parseYearRange(question.options[question.answer] ?? '', currentYear)
    }
  }
  const base = opts.base ?? {}
  const queries: QueryBlock[] = []
  for (const block of plan.blocks) {
    const text = resolveBlockText(plan, block).trim()
    if (text === '') continue
    const query: QueryBlock = {
      id: block.id,
      name: block.name || `检索式 ${queries.length + 1}`,
      text,
      enabled: block.enabled,
    }
    const perSource: Partial<Record<SourceId, string>> = {}
    for (const id of SOURCE_IDS) {
      const override = block.perSource[id]
      if (typeof override === 'string' && override.trim() !== '') perSource[id] = override.trim()
    }
    if (Object.keys(perSource).length > 0) query.perSource = perSource
    if (block.sources !== null && block.sources.length > 0) query.sources = [...block.sources]
    queries.push(query)
  }
  let sources = normalizeSourceList(plan.sources)
  if (sources.length === 0) sources = recommendedSources(plan.strategy, plan.request)
  const language = mapLanguage(plan)
  const openAccessOnly = mapOpenAccess(plan) || base.openAccessOnly === true
  const collectionMode = plan.collectionMode ?? base.collectionMode
  const collectionLimit = plan.collectionLimit ?? base.collectionLimit
  const pageBudget = plan.pageBudget ?? base.pageBudget
  const conditions: TaskConditions = {
    ...(collectionMode === undefined ? {} : { collectionMode }),
    ...(collectionLimit === undefined ? {} : { collectionLimit }),
    ...(pageBudget === undefined ? {} : { pageBudget }),
    queries,
    sources,
    ...(range.yearFrom === undefined ? {} : { yearFrom: range.yearFrom }),
    ...(range.yearTo === undefined ? {} : { yearTo: range.yearTo }),
    openAccessOnly,
    language,
    ...(base.types === undefined ? {} : { types: [...base.types] }),
    sort: (base.sort ?? 'relevance') as SortMode,
    pageSize: base.pageSize ?? 20,
  }
  if (conditions.yearFrom !== undefined && conditions.yearTo !== undefined && conditions.yearFrom > conditions.yearTo) {
    throw new PlanValidationError('起始年份不能晚于结束年份')
  }
  return conditions
}

/**
 * 可执行条件指纹：只覆盖会影响检索请求的字段（不含标题、排序、分页设置）。
 * 用于判断当前条件是否仍与方案映射结果一致（stale）。
 */
function searchConditionsPayload(conditions: TaskConditions) {
  return {
    queries: conditions.queries.map((query) => ({
      id: query.id,
      enabled: query.enabled,
      text: query.text,
      perSource: query.perSource ?? {},
      sources: query.sources ?? null,
    })),
    sources: [...conditions.sources],
    yearFrom: conditions.yearFrom ?? null,
    yearTo: conditions.yearTo ?? null,
    openAccessOnly: conditions.openAccessOnly,
    language: conditions.language,
    types: conditions.types ?? null,
  }
}

/** 仅检索范围（检索式 / 来源 / 过滤）指纹，不含执行设置。 */
export function searchConditionsFingerprint(conditions: TaskConditions): string {
  return JSON.stringify(searchConditionsPayload(conditions))
}

export function conditionsFingerprint(conditions: TaskConditions): string {
  return JSON.stringify({
    ...searchConditionsPayload(conditions),
    collectionMode: conditions.collectionMode ?? 'preview',
    collectionLimit: conditions.collectionLimit ?? null,
    pageBudget: conditions.pageBudget ?? null,
  })
}

/** 任务当前条件是否已偏离方案映射结果。 */
export function planIsStale(
  plan: SearchPlan,
  conditions: TaskConditions,
  opts: { now?: Date } = {},
): boolean {
  try {
    // 旧方案可能没有执行设置字段，此时沿用当前条件，避免升级后被误判为 stale。
    const mapped = planToConditions(plan, {
      ...opts,
      base: {
        ...(conditions.collectionMode === undefined ? {} : { collectionMode: conditions.collectionMode }),
        ...(conditions.collectionLimit === undefined ? {} : { collectionLimit: conditions.collectionLimit }),
        ...(conditions.pageBudget === undefined ? {} : { pageBudget: conditions.pageBudget }),
      },
    })
    return conditionsFingerprint(mapped) !== conditionsFingerprint(conditions)
  } catch {
    return true
  }
}

/** 方案摘要的中性文本，供工具输出与调试使用。 */
export function summarizePlan(plan: SearchPlan, now: Date = new Date()): string {
  const conditions = planToConditions(plan, { now })
  const parts: string[] = []
  if (plan.goal.value !== '') parts.push(`目标：${plan.goal.value}`)
  const range = yearText(conditions)
  if (range !== '') parts.push(`时间：${range}`)
  if (conditions.language !== 'any') parts.push(`语种：${LANGUAGE_TEXT[conditions.language]}`)
  if (plan.preferences.length > 0) {
    parts.push(`优先考虑（不作硬过滤）：${plan.preferences.map((item) => item.value).join('、')}`)
  }
  if (plan.constraints.length > 0) {
    parts.push(`必须满足：${plan.constraints.map((item) => `${item.label}=${item.value}`).join('；')}`)
  }
  const blocks = conditions.queries
    .map((query) => `[${query.enabled ? '启用' : '停用'}] ${query.name}: ${query.text}`)
    .join('\n')
  if (blocks !== '') parts.push(`检索块：\n${blocks}`)
  parts.push(`来源：${conditions.sources.join(', ')}`)
  parts.push(`策略：${plan.strategy}`)
  const collectionMode = conditions.collectionMode ?? 'preview'
  parts.push(`检索方式：${collectionMode === 'continuous' ? '分页检索' : '首页检索'}`)
  if (conditions.collectionLimit !== undefined) parts.push(`保存上限：${conditions.collectionLimit}`)
  if (collectionMode === 'continuous' && conditions.pageBudget !== undefined) {
    parts.push(`页数预算：${conditions.pageBudget}`)
  }
  if (plan.openQuestions.some((question) => question.answer === undefined)) {
    parts.push(`待确认：${plan.openQuestions.filter((q) => q.answer === undefined).length} 项`)
  }
  return parts.join('\n')
}
