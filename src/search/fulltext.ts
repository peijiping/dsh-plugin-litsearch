/**
 * 全文状态派生、覆盖率汇总与缺失报告分组（纯函数，Host 与 Client 共用）。
 *
 * 唯一事实源是 `PaperState.pdfEvidence`（D01 新增）；旧任务的 `pdfStatus` 仅作兼容
 * 投影。七类展示状态互斥、每篇只计一类，只有「身份已确认且文件有效」或「成功读取
 * 网页全文」进入已核实分子。本文件不得引入任何 Node 内置模块。
 */

import type {
  OaLocation,
  Paper,
  PaperState,
  PdfFailureReason,
  PdfStatus,
  SearchTask,
} from './types.js'

export type FullTextCategory =
  | 'verified-file'
  | 'web-verified'
  | 'saved-unverified'
  | 'candidate'
  | 'needs-permission'
  | 'failed'
  | 'none'

export const FULL_TEXT_CATEGORIES: readonly FullTextCategory[] = [
  'verified-file',
  'web-verified',
  'saved-unverified',
  'candidate',
  'needs-permission',
  'failed',
  'none',
]

export type MissingGroup =
  | 'notAttempted'
  | 'temporaryFailure'
  | 'webOnly'
  | 'needsPermission'
  | 'notFound'
  | 'identityReview'

export const MISSING_GROUPS: readonly MissingGroup[] = [
  'notAttempted',
  'temporaryFailure',
  'webOnly',
  'needsPermission',
  'notFound',
  'identityReview',
]

export interface FullTextDerived {
  category: FullTextCategory
  /** 是否进入「已核实全文」分子（verified-file / web-verified）。 */
  confirmed: boolean
  /** 是否可重试（只对暂时性失败为 true）。 */
  retryable: boolean
  /** 最近一次核实时间（ISO）；从未核实为 null。 */
  checkedAt: string | null
  /** 最近一次尝试时间（ISO）；从未尝试为 null。 */
  lastAttemptAt: string | null
  /** 是否缺少已核实全文（= !confirmed）。 */
  missing: boolean
  /** 面向用户的一句话原因 / 依据。 */
  note?: string
  /** 对应的缺失报告分组；已确认为 null。 */
  missingGroup?: MissingGroup | null
}

export interface FullTextSummary {
  total: number
  categories: Record<FullTextCategory, number>
  confirmed: { file: number; web: number; union: number; rate: number | null }
  /** 未核实总数 = total - confirmed.union */
  missing: number
  /** 最近一次证据时间（ISO）；没有任何证据时为 null。 */
  lastCheckedAt: string | null
  totalHintNote?: string
}

export interface MissingFullTextItem {
  paperId: string
  title: string
  ids: { doi?: string; pmid?: string; pmcid?: string; arxivId?: string }
  landingUrl?: string
  group: MissingGroup
  reason: string
  lastAttemptAt?: string
  suggestedAction: 'retry' | 'openOriginal' | 'findOaVersion' | 'associateLocal' | 'reviewIdentity' | 'none'
  resolvedAt?: string
}

export interface MissingFullTextReport {
  id: string
  taskId: string
  roundId: string | null
  batchId?: string
  scope: 'batch' | 'selection' | 'task'
  createdAt: string
  /** 冻结分母；生成后不改写。 */
  denominator: number
  /** 分组快照（按生成时状态）；六组合计 = 未补齐条目。 */
  groups: Record<MissingGroup, MissingFullTextItem[]>
  confirmedAtCreation: number
  /** 补齐记录：paperId → resolvedAt；当前待办 = denominator - confirmed - resolved。 */
  resolutions: Record<string, string>
  previousIds?: string[]
}

export function emptyMissingGroups(): Record<MissingGroup, MissingFullTextItem[]> {
  return {
    notAttempted: [],
    temporaryFailure: [],
    webOnly: [],
    needsPermission: [],
    notFound: [],
    identityReview: [],
  }
}

function latestIso(...values: Array<string | null | undefined>): string | null {
  let latest: string | null = null
  for (const value of values) {
    if (typeof value === 'string' && value !== '' && (latest === null || value > latest)) {
      latest = value
    }
  }
  return latest
}

/** 论文是否带有任何可尝试的全文候选（标识 / 直链 / OA 位置）。 */
export function hasFullTextCandidate(paper: Paper): boolean {
  return (
    paper.pdfUrl !== '' ||
    (paper.oaLocations?.length ?? 0) > 0 ||
    paper.ids.pmcid.trim() !== '' ||
    paper.ids.arxivId.trim() !== '' ||
    paper.doi.trim() !== ''
  )
}

function hasWebCandidate(paper: Paper): boolean {
  return (paper.oaLocations ?? []).some((location) => location.kind === 'html' && location.oa)
}

function detailOfFailure(reason: PdfFailureReason | string | undefined, detail?: string): string {
  if (detail !== undefined && detail !== '') return detail
  switch (reason) {
    case 'no-candidate':
      return '未找到可后台下载的开放获取 PDF'
    case 'paywalled':
      return '需要订阅或机构权限'
    case 'blocked':
      return '出版商拒绝后台访问或要求登录'
    case 'not-pdf':
      return '返回内容不是 PDF（可能是 HTML 摘要页）'
    case 'auth':
      return '需要登录或机构认证'
    case 'missing-file':
      return '文件已移走，可重下'
    case 'identity-conflict':
      return '正文 DOI 与记录不一致'
    default:
      return '下载失败'
  }
}

/**
 * 派生唯一的展示状态；优先级严格按方案 6.1。
 *
 * 旧任务没有 `pdfEvidence` 时按旧 `pdfStatus` + 论文标识映射：
 * `downloaded` → `saved-unverified`（无身份证据，不计入已核实分子）、
 * `available` / `html-only` → `candidate`、`paywalled` / `blocked` → `needs-permission`、
 * `failed` / `missing` → `failed`、`unknown` → 有标识 `candidate` 否则 `none`。
 */
export function deriveFullTextStatus(paper: Paper, state?: PaperState): FullTextDerived {
  const ev = state?.pdfEvidence
  const legacy = state?.pdfStatus
  const file = ev?.file
  const identity = ev?.identity
  const failure = ev?.failure
  const web = ev?.web

  const filePresent =
    file !== undefined && file.exists !== false && file.format !== 'invalid' && file.format !== 'unreadable'
  const legacyDownloaded = file === undefined && legacy === 'downloaded'
  const identityState =
    identity?.state ?? (legacy === 'downloaded' ? 'unverified' : undefined)

  const checkedAt = latestIso(
    identity?.decidedAt,
    file?.checkedAt,
    web?.readAt,
    ev?.checkedAt,
  )
  const lastAttemptAt = latestIso(ev?.lastAttemptAt, failure?.at)
  const hasFailure = failure !== undefined

  const base = {
    checkedAt,
    lastAttemptAt,
  }

  // 1) 已保存且身份确认的有效文件
  if (filePresent && identityState === 'matched') {
    const webAt = web?.verified === true ? `；网页读取 ${web.readAt}` : ''
    return {
      ...base,
      category: 'verified-file',
      confirmed: true,
      retryable: false,
      missing: false,
      note: `已核实文件${webAt}`,
      missingGroup: null,
    }
  }

  // 2) 真实读取成功的网页全文（无已确认文件）
  if (!filePresent && web?.verified === true) {
    return {
      ...base,
      category: 'web-verified',
      confirmed: true,
      retryable: false,
      missing: false,
      note: `已读取网页全文（${web.provider}，${web.readAt}），尚未保存 PDF`,
      missingGroup: null,
    }
  }

  // 3) 文件已保存但身份未核实 / 未知 / 冲突
  if ((filePresent || legacyDownloaded) && (identityState === undefined || identityState !== 'matched')) {
    const conflict = identityState === 'conflict'
    return {
      ...base,
      category: 'saved-unverified',
      confirmed: false,
      retryable: false,
      missing: true,
      note: conflict
        ? '文件已保存，但正文 DOI 与记录不一致，需核对'
        : identityState === 'unknown'
          ? '文件已保存，但无法确认正文身份，需核对'
          : '文件已保存，身份未核实',
      missingGroup: 'identityReview',
    }
  }

  // 4) 需权限：订阅墙 / 登录 / 人机验证 / 机构认证
  const failureReason = failure?.reason
  if (
    failureReason === 'paywalled' ||
    failureReason === 'blocked' ||
    failureReason === 'auth' ||
    (!hasFailure && (legacy === 'paywalled' || legacy === 'blocked'))
  ) {
    return {
      ...base,
      category: 'needs-permission',
      confirmed: false,
      retryable: false,
      missing: true,
      note: detailOfFailure(failureReason ?? (legacy === 'blocked' ? 'blocked' : 'paywalled'), failure?.detail),
      missingGroup: 'needsPermission',
    }
  }

  // 5) 暂时失败 / 文件已移走 / 不可恢复失败（与缺失报告分组口径严格一致）
  if (hasFailure || legacy === 'failed' || legacy === 'missing' || file?.exists === false) {
    const reason = failure?.reason ?? (file?.exists === false || legacy === 'missing' ? 'missing-file' : 'failed')
    const retryable = isRetryableReason(reason)
    const note = detailOfFailure(reason, failure?.detail)
    const webOnly = !retryable && (legacy === 'html-only' || hasWebCandidate(paper))
    const category: FullTextCategory = retryable ? 'failed' : webOnly ? 'candidate' : 'none'
    return {
      ...base,
      category,
      confirmed: false,
      retryable,
      missing: true,
      note,
      missingGroup: retryable ? 'temporaryFailure' : webOnly ? 'webOnly' : 'notFound',
    }
  }

  // 6) 有候选但尚未成功
  if (hasFullTextCandidate(paper) || legacy === 'available' || legacy === 'html-only' || legacy === 'unknown') {
    const note = candidateNote(paper, legacy)
    const webOnly = legacy === 'html-only'
    return {
      ...base,
      category: 'candidate',
      confirmed: false,
      retryable: false,
      missing: true,
      note,
      missingGroup: webOnly ? 'webOnly' : lastAttemptAt === null ? 'notAttempted' : 'webOnly',
    }
  }

  // 7) 没有任何候选
  return {
    ...base,
    category: 'none',
    confirmed: false,
    retryable: false,
    missing: true,
    note: '未找到可用的全文候选',
    missingGroup: 'notFound',
  }
}

function candidateNote(paper: Paper, legacy: PdfStatus | undefined): string {
  if (legacy === 'html-only') return '仅有网页候选，尚未读取'
  if (paper.pdfUrl !== '') return '有 PDF 直链，尚未验证'
  if (paper.ids.pmcid.trim() !== '') return '有 PMCID，可读网页，尚未读取'
  if (paper.ids.arxivId.trim() !== '') return '有 arXiv 记录，尚未读取'
  if (paper.doi.trim() !== '') return '有 DOI，尚未查找全文'
  return '仅有全文候选，尚未尝试'
}

export function isRetryableReason(reason: string | undefined): boolean {
  return (
    reason === 'failed' ||
    reason === 'missing-file' ||
    reason === undefined
  )
}

export function retryableOf(derived: FullTextDerived): boolean {
  return derived.retryable === true
}

/** 缺失报告分组：与 deriveFullTextStatus 的结果一一对应，互斥。 */
export function missingGroupOf(derived: FullTextDerived): MissingGroup | null {
  return derived.confirmed ? null : derived.missingGroup ?? 'notFound'
}

/** 按派生状态汇总覆盖率；七类互斥、合计 = total，0 篇时 rate 为 null。 */
export function summarizeFullText(
  papers: readonly Paper[],
  states: Readonly<Record<string, PaperState>>,
): FullTextSummary {
  const categories: Record<FullTextCategory, number> = {
    'verified-file': 0,
    'web-verified': 0,
    'saved-unverified': 0,
    candidate: 0,
    'needs-permission': 0,
    failed: 0,
    none: 0,
  }
  let lastCheckedAt: string | null = null
  for (const paper of papers) {
    const derived = deriveFullTextStatus(paper, states[paper.paperId])
    categories[derived.category] += 1
    if (derived.checkedAt !== null && (lastCheckedAt === null || derived.checkedAt > lastCheckedAt)) {
      lastCheckedAt = derived.checkedAt
    }
  }
  const total = papers.length
  const file = categories['verified-file']
  const web = categories['web-verified']
  const union = file + web
  return {
    total,
    categories,
    confirmed: {
      file,
      web,
      union,
      rate: total === 0 ? null : Math.round((union / total) * 1000) / 1000,
    },
    missing: total - union,
    lastCheckedAt,
    ...(total === 0 ? { totalHintNote: '暂无可统计文献' } : {}),
  }
}

/** 稳定落地页：DOI / 公开原文页 / PMC / arXiv，过滤签名与凭证参数。 */
export function stableLandingUrl(
  paper: Pick<Paper, 'doi' | 'url' | 'ids'>,
): string | undefined {
  const doi = paper.doi.trim()
  if (doi !== '') return `https://doi.org/${doi}`
  const url = paper.url.trim()
  if (isSafeLandingUrl(url)) return url
  const pmcid = paper.ids.pmcid.trim()
  if (pmcid !== '') {
    const normalized = /^\d+$/u.test(pmcid) ? `PMC${pmcid}` : pmcid
    return `https://pmc.ncbi.nlm.nih.gov/articles/${normalized}/`
  }
  const arxiv = paper.ids.arxivId.trim()
  if (arxiv !== '') return `https://arxiv.org/abs/${arxiv}`
  return undefined
}

const SENSITIVE_QUERY = /(?:^|[?&])(?:token|signature|sig|expires|expiry|key|api_key|access_token|auth)=/iu

export function isSafeLandingUrl(raw: string): boolean {
  if (raw === '') return false
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    url.hash = ''
    return !SENSITIVE_QUERY.test(url.search)
  } catch {
    return false
  }
}

/** 单篇缺失项：按派生状态生成稳定的展示依据与建议动作。 */
export function missingItemOf(paper: Paper, state?: PaperState): MissingFullTextItem | null {
  const derived = deriveFullTextStatus(paper, state)
  if (derived.confirmed) return null
  const group = missingGroupOf(derived) ?? 'notFound'
  const landing = stableLandingUrl(paper)
  const ids: MissingFullTextItem['ids'] = {}
  if (paper.doi.trim() !== '') ids.doi = paper.doi.trim()
  if (paper.ids.pmid.trim() !== '') ids.pmid = paper.ids.pmid.trim()
  if (paper.ids.pmcid.trim() !== '') ids.pmcid = paper.ids.pmcid.trim()
  if (paper.ids.arxivId.trim() !== '') ids.arxivId = paper.ids.arxivId.trim()
  return {
    paperId: paper.paperId,
    title: paper.title,
    ids,
    ...(landing === undefined ? {} : { landingUrl: landing }),
    group,
    reason: derived.note ?? defaultReason(group),
    ...(derived.lastAttemptAt === null ? {} : { lastAttemptAt: derived.lastAttemptAt }),
    suggestedAction: actionOf(group, paper, derived),
  }
}

function defaultReason(group: MissingGroup): string {
  switch (group) {
    case 'notAttempted':
      return '尚未尝试获取全文'
    case 'temporaryFailure':
      return '暂时失败，可重试'
    case 'webOnly':
      return '仅有网页全文，未保存 PDF'
    case 'needsPermission':
      return '需要登录或机构权限'
    case 'identityReview':
      return '文件已保存，身份待核对'
    default:
      return '未找到可后台下载的开放获取 PDF'
  }
}

function actionOf(
  group: MissingGroup,
  paper: Paper,
  derived: FullTextDerived,
): MissingFullTextItem['suggestedAction'] {
  switch (group) {
    case 'temporaryFailure':
      return derived.retryable ? 'retry' : 'openOriginal'
    case 'webOnly':
      return 'findOaVersion'
    case 'needsPermission':
      return 'openOriginal'
    case 'identityReview':
      return 'reviewIdentity'
    case 'notFound':
      return 'openOriginal'
    case 'notAttempted':
      return paper.pdfUrl !== '' || paper.ids.pmcid !== '' || paper.ids.arxivId !== '' ? 'retry' : 'openOriginal'
  }
}

/** 生成缺失清单项（按任务结果顺序；只含未确认全文的论文）。 */
export function collectMissingItems(
  papers: readonly Paper[],
  states: Readonly<Record<string, PaperState>>,
): MissingFullTextItem[] {
  const items: MissingFullTextItem[] = []
  for (const paper of papers) {
    const item = missingItemOf(paper, states[paper.paperId])
    if (item !== null) items.push(item)
  }
  return items
}

export interface BuildMissingReportInput {
  id: string
  taskId: string
  roundId: string | null
  batchId?: string
  scope: MissingFullTextReport['scope']
  createdAt: string
  /** 冻结清单（paperId 有序）。 */
  paperIds: readonly string[]
  papers: readonly Paper[]
  states: Readonly<Record<string, PaperState>>
  previousIds?: string[]
}

/**
 * 按冻结清单生成报告：分母固定为清单长度，六组合计 = 未补齐条目。
 */
export function buildMissingReport(input: BuildMissingReportInput): MissingFullTextReport {
  const wanted = new Set(input.paperIds)
  const selected = input.papers.filter((paper) => wanted.has(paper.paperId))
  const groups = emptyMissingGroups()
  const resolutions: Record<string, string> = {}
  let confirmed = 0
  for (const paper of selected) {
    const derived = deriveFullTextStatus(paper, input.states[paper.paperId])
    if (derived.confirmed) {
      confirmed += 1
      continue
    }
    const item = missingItemOf(paper, input.states[paper.paperId])
    if (item !== null) groups[item.group].push(item)
  }
  const report: MissingFullTextReport = {
    id: input.id,
    taskId: input.taskId,
    roundId: input.roundId,
    ...(input.batchId === undefined ? {} : { batchId: input.batchId }),
    scope: input.scope,
    createdAt: input.createdAt,
    denominator: input.paperIds.length,
    groups,
    confirmedAtCreation: confirmed,
    resolutions,
    ...(input.previousIds === undefined || input.previousIds.length === 0
      ? {}
      : { previousIds: input.previousIds }),
  }
  return report
}

/**
 * 读取报告时的动态投影：已补齐项移出待办并写入 resolutions；已补齐又丢失的项回到待办。
 * 不改写旧报告快照，返回新的只读副本供展示与导出。
 */
export function refreshMissingReport(
  report: MissingFullTextReport,
  papers: readonly Paper[],
  states: Readonly<Record<string, PaperState>>,
): MissingFullTextReport {
  const byId = new Map(papers.map((paper) => [paper.paperId, paper]))
  const groups = emptyMissingGroups()
  const resolutions: Record<string, string> = { ...report.resolutions }
  const now = new Date().toISOString()
  const allItems = MISSING_GROUPS.flatMap((group) => report.groups[group])
  for (const snapshot of allItems) {
    const paper = byId.get(snapshot.paperId)
    if (paper === undefined) continue
    const derived = deriveFullTextStatus(paper, states[paper.paperId])
    if (derived.confirmed) {
      if (resolutions[snapshot.paperId] === undefined) resolutions[snapshot.paperId] = now
      continue
    }
    // 补齐后再次丢失：回到待办，移除补齐记录，但旧报告快照不改写。
    if (resolutions[snapshot.paperId] !== undefined) delete resolutions[snapshot.paperId]
    const current = missingItemOf(paper, states[paper.paperId])
    if (current !== null) groups[current.group].push(current)
    else groups[snapshot.group].push(snapshot)
  }
  return {
    ...report,
    groups,
    resolutions,
  }
}

/** 当前待办 = 分母 - 已确认篇数（已补齐项不再计入）。 */
export function missingPendingCount(
  report: MissingFullTextReport,
  papers: readonly Paper[],
  states: Readonly<Record<string, PaperState>>,
): { confirmed: number; pending: number; resolved: number } {
  const refreshed = refreshMissingReport(report, papers, states)
  const pending = MISSING_GROUPS.reduce((sum, group) => sum + refreshed.groups[group].length, 0)
  const resolved = pending === 0 ? 0 : Object.keys(refreshed.resolutions).length
  return {
    confirmed: report.denominator - pending,
    pending,
    resolved,
  }
}

/** 从落地页与候选里选出稳定外链（过滤签名 / 凭证参数）。 */
export function safeLinksOf(locations: readonly OaLocation[] | undefined): OaLocation[] {
  if (locations === undefined) return []
  return locations.filter((location) => isSafeLandingUrl(location.url) || location.url.startsWith('https://doi.org/'))
}

/** 任务的缺失统计（供模型工具与概览使用）。 */
export function missingSummary(
  task: Pick<SearchTask, 'result' | 'states'>,
): { total: number; missing: number; confirmed: number; byGroup: Record<MissingGroup, number> } {
  const summary = summarizeFullText(task.result.papers, task.states)
  const byGroup: Record<MissingGroup, number> = {
    notAttempted: 0,
    temporaryFailure: 0,
    webOnly: 0,
    needsPermission: 0,
    notFound: 0,
    identityReview: 0,
  }
  for (const item of collectMissingItems(task.result.papers, task.states)) {
    byGroup[item.group] += 1
  }
  return {
    total: summary.total,
    missing: summary.missing,
    confirmed: summary.confirmed.union,
    byGroup,
  }
}
