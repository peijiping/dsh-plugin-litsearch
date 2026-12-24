/**
 * C01 覆盖能力摘要与逐来源建议（纯逻辑，Client / Host 共用）。
 *
 * 本文件不引入任何 Node 模块：只做类型、能力判断与文案规则，数据来源由调用方
 * 注入（Provider 实际能力、设置密钥状态、运行时冷却时间、任务采集方式）。
 */

import type { RunCompleteness, SearchCompleteness } from './completeness.js'
import { SOURCE_CAPABILITIES, type CredentialCapability } from './source-capabilities.js'
import { SOURCE_IDS, type SourceId } from './types.js'

export type LimitOrigin = 'provider' | 'config' | 'runtime' | 'selection' | 'budget'

export interface SourceCapabilityView {
  id: SourceId
  /** 必需 Key 缺失等配置问题时为 false。 */
  available: boolean
  availableNote?: string
  /** Provider 声明能力：continuous / firstPageOnly。 */
  declaredPagination: 'continuous' | 'firstPageOnly'
  /** 实际可翻页：Provider.searchPage 存在且 firstPageOnly !== true。 */
  pageableNow: boolean
  /** 限制首要来源；null 表示当前没有限制。 */
  limitOrigin: LimitOrigin | null
  limitNote?: string
  credentials: CredentialCapability
  keyConfigured?: boolean
  /** 来自 health.ts 的运行时冷却（ISO 时间）。 */
  cooldownUntil?: string
  /** 静态声明与实际 Provider 能力不一致时的测试告警。 */
  warning?: string
}

export interface CoverageCapabilitySummary {
  sources: SourceCapabilityView[]
  task: {
    collectionMode: 'preview' | 'continuous'
    collectionLimit: number | null
    pageBudget: number | null
  }
}

export interface CoverageProviderFact {
  id: SourceId
  /** 实际可翻页：Provider.searchPage 存在且 firstPageOnly !== true。 */
  pageable: boolean
}

export interface CoverageTaskFact {
  collectionMode?: 'preview' | 'continuous'
  collectionLimit?: number | null
  pageBudget?: number | null
}

export interface BuildCoverageInput {
  providers: readonly CoverageProviderFact[]
  /** 每个来源的密钥是否已配置（只含需要密钥的源）。 */
  keyConfigured?: Partial<Record<SourceId, boolean>>
  /** 运行时冷却截止时间（ISO 或 epoch ms）。 */
  cooldownUntil?: Partial<Record<SourceId, string | number>>
  /** 当前时间（epoch ms）；用于判断冷却与生成说明。 */
  now?: number
  task?: CoverageTaskFact | null
}

export type RunAdviceAction =
  | 'continue'
  | 'retryAfter'
  | 'adjustLimit'
  | 'externalLookup'
  | 'changeQuery'
  | 'none'

export interface RunAdvice {
  action: RunAdviceAction
  label: string
  detail: string
  retryAfter?: string
  targetPageNo?: number
}

function cooldownIso(value: string | number | undefined, now: number): string | undefined {
  if (value === undefined) return undefined
  const ms = typeof value === 'number' ? value : Date.parse(value)
  if (!Number.isFinite(ms) || ms <= now) return undefined
  return new Date(ms).toISOString()
}

/**
 * 生成能力摘要。
 *
 * 限制来源优先级：config（不可用） > provider（未接入续页） > selection（首页试搜）
 * > runtime（限流冷却） > null。静态声明与 Provider 实际能力不一致时以实际为准并记入告警。
 */
export function buildCoverageCapability(input: BuildCoverageInput): CoverageCapabilitySummary {
  const now = input.now ?? Date.now()
  const actual = new Map(input.providers.map((provider) => [provider.id, provider.pageable]))
  const taskMode = input.task?.collectionMode === 'continuous' ? 'continuous' : input.task?.collectionMode === 'preview' ? 'preview' : undefined
  const sources = SOURCE_IDS.map((id): SourceCapabilityView => {
    const caps = SOURCE_CAPABILITIES[id]
    const pageableNow = actual.get(id) ?? caps.pagination === 'continuous'
    const declaredPagination = caps.pagination
    const warning =
      declaredPagination === 'continuous' && !pageableNow
        ? '静态声明支持续页，但当前 Provider 未实现 searchPage，按实际能力处理'
        : declaredPagination === 'firstPageOnly' && pageableNow
          ? '静态声明仅首页，但当前 Provider 已实现 searchPage，按实际能力处理'
          : undefined
    const credentials = caps.credentials
    const keyConfigured = credentials === 'none' ? undefined : input.keyConfigured?.[id]
    const missingKey = credentials === 'requiredKey' && keyConfigured === false
    const cooldown = cooldownIso(input.cooldownUntil?.[id], now)

    let limitOrigin: LimitOrigin | null = null
    let limitNote: string | undefined
    if (missingKey) {
      limitOrigin = 'config'
      limitNote = id === 'googlescholar' ? '缺少 SerpAPI Key' : '缺少必需 Key'
    } else if (!pageableNow) {
      limitOrigin = 'provider'
      limitNote = '未接入续页 · 仅首页'
    } else if (taskMode === 'preview') {
      limitOrigin = 'selection'
      limitNote = '当前为首页试搜'
    } else if (cooldown !== undefined) {
      limitOrigin = 'runtime'
      limitNote = `来源限流，${new Date(cooldown).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 后可重试`
    }

    // 非首要约束写进 limitNote 补充说明，摘要始终只展示首要来源。
    const extras: string[] = []
    if (limitOrigin !== null && limitOrigin !== 'runtime' && cooldown !== undefined) {
      extras.push('当前处于限流冷却')
    }
    const note = [limitNote, ...extras].filter((part): part is string => part !== undefined && part !== '').join('；')

    return {
      id,
      available: !missingKey,
      ...(missingKey ? { availableNote: limitNote } : {}),
      declaredPagination,
      pageableNow,
      limitOrigin,
      ...(note === '' ? {} : { limitNote: note }),
      credentials,
      ...(keyConfigured === undefined ? {} : { keyConfigured }),
      ...(cooldown === undefined ? {} : { cooldownUntil: cooldown }),
      ...(warning === undefined ? {} : { warning }),
    }
  })
  return {
    sources,
    task: {
      collectionMode: taskMode ?? 'preview',
      collectionLimit: input.task?.collectionLimit ?? null,
      pageBudget: input.task?.pageBudget ?? null,
    },
  }
}

function adviceFromRun(run: RunCompleteness, now: number): RunAdvice {
  const detailWith = (base: string, extra?: string): string => (extra === undefined || extra === '' ? base : `${base}；${extra}`)
  const sourceLabel = run.source
  switch (run.stopReason) {
    case 'exhausted':
      return {
        action: 'externalLookup',
        label: '外部补查建议（已翻完）',
        detail: detailWith(
          run.complete ? '来源分页已取完，可调整检索式或在外部数据库 / 其他来源补查' : '来源分页已取完但存在未核对项，建议检查警告或在外部数据库补查',
          run.reportedTotal === null ? '来源未报告总命中，已按分页取完' : undefined,
        ),
      }
    case 'firstPageOnly':
      return {
        action: 'externalLookup',
        label: '在可连续来源补查',
        detail: '限制来自插件 · 未接入续页；建议改用支持续页的来源或在外部数据库补查',
      }
    case 'rateLimited': {
      const retryMs = run.retryAfter === undefined ? 0 : Date.parse(run.retryAfter)
      if (Number.isFinite(retryMs) && retryMs > now) {
        const time = new Date(retryMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
        return {
          action: 'retryAfter',
          label: `冷却后重试（${time} 后可重试）`,
          detail: '正在限流冷却，冷却结束前不可重试',
          retryAfter: new Date(retryMs).toISOString(),
        }
      }
      return {
        action: 'continue',
        label: '继续取回下一页',
        detail: '冷却已结束，可继续取回',
        ...(run.pages > 0 ? { targetPageNo: run.pages + 1 } : {}),
      }
    }
    case 'pageBudget':
      return { action: 'adjustLimit', label: '调整页数预算后继续', detail: '本次页数预算已用完；调大 pageBudget 后可继续收集' }
    case 'taskLimit':
      return { action: 'adjustLimit', label: '调大保存上限后继续', detail: '达到保存篇数上限；调大 collectionLimit 后可继续收集' }
    case 'ready':
      return {
        action: 'continue',
        label: '继续取回下一页',
        detail: '仍有下一页可获取',
        targetPageNo: run.pages + 1,
      }
    case 'timeout':
    case 'error':
      if (run.pages > 0) {
        return {
          action: 'continue',
          label: '重试该来源',
          detail: run.stopReason === 'timeout'
            ? '请求超时，已提交页保留；可重试下一页'
            : '请求失败，已提交页保留；可重试下一页',
          targetPageNo: run.pages + 1,
        }
      }
      return {
        action: 'changeQuery',
        label: '按当前条件重开一轮',
        detail: '首页失败，无法从中间页续取；可调整检索式后重开一轮',
      }
    case 'cursorExpired':
    case 'duplicatePage':
      return {
        action: 'changeQuery',
        label: '按当前条件重开一轮',
        detail:
          run.stopReason === 'cursorExpired'
            ? '游标不可恢复，不能自动循环续取；请按当前条件重开一轮'
            : '来源返回重复页，已停止；请按当前条件重开一轮',
      }
    case 'apiLimit':
      return {
        action: 'changeQuery',
        label: '缩小日期范围后分段检索',
        detail: '达到接口访问上限；请缩小日期范围后分段检索',
      }
    case 'canceled':
      return {
        action: 'continue',
        label: '继续收集',
        detail: '用户已暂停，可继续收集',
        ...(run.pages > 0 ? { targetPageNo: run.pages + 1 } : {}),
      }
    default:
      return { action: 'none', label: '', detail: '' }
  }
}

/** 单条执行记录的建议（不修改入参）。 */
export function adviseRun(run: RunCompleteness, now = Date.now()): RunAdvice {
  return adviceFromRun(run, now)
}

/** 按来源 / 检索块去重汇总的逐源建议；面板、报告与模型工具共用。 */
export function adviseRuns(
  summary: Pick<SearchCompleteness, 'runs'>,
  now = Date.now(),
): RunAdvice[] {
  const seen = new Set<string>()
  const advices: RunAdvice[] = []
  for (const run of summary.runs) {
    const advice = adviceFromRun(run, now)
    if (advice.action === 'none') continue
    const key = `${run.source}|${run.queryId}|${advice.action}|${advice.retryAfter ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    advices.push({
      ...advice,
      detail: `${SOURCE_LABEL[run.source] ?? run.source}（${run.queryId}）：${advice.detail}`,
    })
  }
  return advices
}

const SOURCE_LABEL: Record<string, string> = {
  pubmed: 'PubMed',
  europepmc: 'Europe PMC',
  openalex: 'OpenAlex',
  crossref: 'Crossref',
  semanticscholar: 'Semantic Scholar',
  arxiv: 'arXiv',
  pubtator: 'PubTator',
  doaj: 'DOAJ',
  openreview: 'OpenReview',
  openaire: 'OpenAIRE',
  googlescholar: 'Google Scholar',
}

/** 面板、搜索报告与工具输出共用的建议行。 */
export function adviceLines(advices: readonly RunAdvice[]): string[] {
  return advices
    .filter((advice) => advice.action !== 'none')
    .map((advice) => `- 下一步（${advice.action}）：${advice.label}。${advice.detail}`)
}
