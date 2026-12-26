import type { ResearchOptions } from '../search/research-options'
/**
 * Client 侧调 Host 端点（同源 fetch，前缀与 Host 的 ROUTE_PREFIX 对应）。
 *
 * 响应信封由 Host 产出：`{ok:true,data}` / `{ok:false,error}`。写操作必须带
 * 自定义标识头 + JSON content-type，Host 只认这种「非简单请求」。
 */

import { SESSION_HEADER, WRITE_HEADER } from '../search/config'
import type { CoverageCapabilitySummary } from '../search/coverage'
import type {
  FeedbackVerdict,
  RankJob,
  RankScope,
  RankingListResult,
  RankingSnapshot,
  RecommendationBatch,
  RecommendationMeta,
} from '../search/ranking'
import type {
  ReportNotes, SaveSubmission, SubmissionComparison, SubmissionMaterialRole, SubmissionPreview,
  SubmissionRoundRef, SubmissionSnapshot, SubmissionSummary,
} from '../search/submission'
import type { MissingFullTextReport, FullTextCategory, FullTextDerived, FullTextSummary } from '../search/fulltext'
import type {
  AnnotationInput,
  AnnotationResult,
  ChooseDirectoryResult,
  CleanupResult,
  CleanupScope,
  CompareResult,
  DownloadBatch,
  DownloadBatchSummary,
  DownloadScope,
  EventsPage,
  ExportFormat,
  HealthInfo,
  PanelCommandResult,
  PaperDetail,
  PaperTranslation,
  SavePaperTranslation,
  PaperSupplementResult,
  PaperEntities,
  PdfDownloadResult,
  PdfStatus,
  ProbeResult,
  ResultsPage,
  RisImportBatchSummary,
  RisImportIssue,
  RisImportMetadata,
  RisImportReport,
  SearchPlan,
  SearchRound,
  SortMode,
  SourceId,
  StorageProbeResult,
  TaskDetail,
  TaskGroup,
  TaskLanguage,
  TaskStatsReport,
  TaskSummary,
  TranslateInput,
  TranslateResult,
  ViewSnapshot,
  ZoteroProbeResult,
  ZoteroDuplicateCheckResult,
  ZoteroSyncResult,
  ZoteroTargetsResult,
  ZoteroWriteAuthorization,
} from '../search/types'

const BASE = '/dsh-litsearch/api'

/** 当前挂载的会话 id；Host 用它把任务关联到会话工作目录。 */
let sessionIdProvider: () => string | undefined = () => undefined

export function setSessionIdProvider(provider: () => string | undefined): void {
  sessionIdProvider = provider
}

function currentSessionId(): string {
  return sessionIdProvider()?.trim() ?? ''
}

/** 给请求带上会话 id；iframe 等发不了头部的场景改用查询参数。 */
function withSession(init?: RequestInit): RequestInit {
  const id = currentSessionId()
  if (id === '') return init ?? {}
  const headers = new Headers(init?.headers)
  if (!headers.has(SESSION_HEADER)) headers.set(SESSION_HEADER, id)
  return { ...init, headers }
}

/** Host 返回的错误，携带错误码。 */
export class ApiFailure extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ApiFailure'
    this.code = code
  }
}

type Envelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } }

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, withSession(init))
  } catch (error) {
    if (init?.signal?.aborted === true) throw new ApiFailure('network_error', '请求已取消')
    const message = error instanceof Error ? error.message : String(error)
    throw new ApiFailure('network_error', `无法访问 Host 端点：${message}`)
  }

  const payload = (await res.json().catch(() => null)) as Envelope<T> | null
  if (payload === null) {
    throw new ApiFailure('internal_error', `Host 返回了非 JSON 响应（HTTP ${res.status}）`)
  }
  if (!payload.ok) throw new ApiFailure(payload.error.code, payload.error.message)
  return payload.data
}

function writeInit(method: 'POST' | 'PATCH' | 'DELETE', body?: unknown): RequestInit {
  return {
    method,
    headers: {
      'content-type': 'application/json',
      [WRITE_HEADER]: '1',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

function taskPath(id: string, suffix = ''): string {
  return `/tasks/${encodeURIComponent(id)}${suffix}`
}

export interface QueryBody {
  name?: string
  text: string
  enabled?: boolean
  perSource?: Partial<Record<SourceId, string>>
  sources?: SourceId[]
}

export interface CreateTaskBody extends ResearchOptions {
  query?: string
  queries?: QueryBody[]
  title?: string
  sources?: SourceId[]
  pageSize?: number
  yearFrom?: number
  yearTo?: number
  openAccessOnly?: boolean
  language?: TaskLanguage
  types?: string[]
  sort?: SortMode
  runNow?: boolean
  plan?: SearchPlan
}

export interface GeneratePlanResult {
  plan: SearchPlan
  model: { provider: string; model: string }
}

export interface PlanDraftBody {
  plan: SearchPlan
  rev: number
  title?: string
  runNow?: boolean
}

export interface TaskConditionsPatch extends ResearchOptions {
  queries?: QueryBody[]
  sources?: SourceId[]
  pageSize?: number
  yearFrom?: number | null
  yearTo?: number | null
  openAccessOnly?: boolean
  language?: TaskLanguage
  types?: string[]
  sort?: SortMode
}

export interface TaskPatchBody {
  title?: string
  notes?: string
  pinned?: boolean
  groups?: TaskGroup[]
  conditions?: TaskConditionsPatch
  rev?: number
}

export interface ResultsQuery {
  offset?: number
  limit?: number
  sort?: SortMode
  /** 来源筛选：单个 SourceId 或逗号分隔的多个 SourceId（OR 关系）。 */
  source?: string
  yearFrom?: number
  yearTo?: number
  openAccessOnly?: boolean
  q?: string
  screening?: 'unread' | 'read' | 'included' | 'excluded'
  queryId?: string
  type?: string
  language?: TaskLanguage
  hasPdf?: boolean
  missingFullText?: boolean
  hasFullText?: boolean
  fullText?: FullTextCategory
  pdfStatus?: PdfStatus
  groupId?: string
  venue?: string
  author?: string
  newOnly?: boolean
  supplementedOnly?: boolean
  onlyRelevant?: boolean
  rankingId?: string
  recommendationBatchId?: string
}

export function fetchCoverageCapabilities(
  taskId?: string,
  signal?: AbortSignal,
  fact?: { collectionMode?: 'preview' | 'continuous'; collectionLimit?: number | null; pageBudget?: number | null },
): Promise<CoverageCapabilitySummary> {
  const params = new URLSearchParams()
  if (taskId !== undefined && taskId !== '') params.set('taskId', taskId)
  if (fact?.collectionMode !== undefined) params.set('collectionMode', fact.collectionMode)
  if (fact?.collectionLimit !== undefined && fact.collectionLimit !== null) params.set('collectionLimit', String(fact.collectionLimit))
  if (fact?.pageBudget !== undefined && fact.pageBudget !== null) params.set('pageBudget', String(fact.pageBudget))
  const suffix = params.toString() === '' ? '' : `?${params.toString()}`
  return request<CoverageCapabilitySummary>(`/coverage/capabilities${suffix}`, { signal })
}

export interface StartRankingBody {
  question: string
  scope: RankScope
  count?: number
}

export function fetchRankings(taskId: string, signal?: AbortSignal): Promise<RankingListResult> {
  return request<RankingListResult>(taskPath(taskId, '/rankings'), { signal })
}

export function startRanking(taskId: string, body: StartRankingBody): Promise<{ jobId: string }> {
  return request<{ jobId: string }>(taskPath(taskId, '/rankings'), writeInit('POST', body))
}

export function cancelRanking(taskId: string): Promise<{ canceled: boolean }> {
  return request<{ canceled: boolean }>(taskPath(taskId, '/rankings/cancel'), writeInit('POST', {}))
}

export function fetchRanking(taskId: string, rankId: string, signal?: AbortSignal): Promise<RankingSnapshot> {
  return request<RankingSnapshot>(taskPath(taskId, `/rankings/${encodeURIComponent(rankId)}`), { signal })
}

export function createRecommendationBatch(
  taskId: string,
  rankingId: string,
  topN?: number,
): Promise<RecommendationBatch> {
  return request<RecommendationBatch>(
    taskPath(taskId, `/rankings/${encodeURIComponent(rankingId)}/recommendations`),
    writeInit('POST', topN === undefined ? {} : { topN }),
  )
}

export function listRecommendations(
  taskId: string,
  signal?: AbortSignal,
): Promise<{ batches: RecommendationBatch[]; metas: RecommendationMeta[] }> {
  return request(taskPath(taskId, '/recommendations'), { signal })
}

export function fetchRecommendationBatch(
  taskId: string,
  batchId: string,
  signal?: AbortSignal,
): Promise<RecommendationBatch> {
  return request(taskPath(taskId, `/recommendations/${encodeURIComponent(batchId)}`), { signal })
}

export function setRecommendationFeedback(
  taskId: string,
  batchId: string,
  paperId: string,
  verdict: FeedbackVerdict | null,
): Promise<{ rev: number; batch: RecommendationBatch }> {
  return request(
    taskPath(taskId, `/recommendations/${encodeURIComponent(batchId)}/feedback`),
    writeInit('POST', { paperId, verdict }),
  )
}

export function regenerateRecommendation(
  taskId: string,
  batchId: string,
  input: { count?: number; topN?: number } = {},
): Promise<{ jobId: string }> {
  return request(taskPath(taskId, `/recommendations/${encodeURIComponent(batchId)}/regenerate`), writeInit('POST', input))
}

export function groupFromRecommendation(
  taskId: string,
  batchId: string,
  body: {
    scope: 'topN' | 'page' | 'selected'
    pageIndex?: number
    pageSize?: number
    paperIds?: string[]
    groupName: string
  },
): Promise<{ groupId: string; updated: number }> {
  return request(taskPath(taskId, `/recommendations/${encodeURIComponent(batchId)}/group`), writeInit('POST', body))
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthInfo> {
  return request<HealthInfo>('/health', { signal })
}

/**
 * 翻译标题与摘要。
 *
 * 引擎与目标语言默认由 Host 读设置决定（含按原文语种自动判向）；
 * 只有需要临时覆盖时才传 provider / target。
 */
export function translateTexts(
  body: TranslateInput,
  signal?: AbortSignal,
): Promise<TranslateResult> {
  return request<TranslateResult>('/translate', { ...writeInit('POST', body), signal })
}

export function fetchEvents(sinceRev: number, signal?: AbortSignal): Promise<EventsPage> {
  return request<EventsPage>(`/events?sinceRev=${encodeURIComponent(String(sinceRev))}`, { signal })
}

export function savePaperTranslation(taskId: string, paperId: string, body: SavePaperTranslation): Promise<PaperTranslation> {
  return request<PaperTranslation>(taskPath(taskId, `/papers/${encodeURIComponent(paperId)}/translation`),
    writeInit('POST', body))
}

export function finishPanelCommand(id: string, sessionId: string, accepted: boolean, error?: string): Promise<PanelCommandResult> {
  const init = writeInit('POST', { accepted, error })
  const headers = new Headers(init.headers)
  headers.set(SESSION_HEADER, sessionId)
  return request<PanelCommandResult>(`/panel/${encodeURIComponent(id)}`, { ...init, headers })
}

/** 上报给 Host 的视图快照（会话 id 与时间由请求头 / Host 填充）。 */
export type ViewSnapshotBody = Omit<ViewSnapshot, 'sessionId' | 'at'>

/** 面板把「当前页 / 当前筛选」告诉 Host，模型工具才能准确解析下载范围。 */
export function postViewSnapshot(body: ViewSnapshotBody): Promise<{ saved: boolean }> {
  return request<{ saved: boolean }>('/view', writeInit('POST', body))
}

export function listTasks(signal?: AbortSignal): Promise<TaskSummary[]> {
  return request<TaskSummary[]>('/tasks', { signal })
}

export function fetchTask(id: string, signal?: AbortSignal): Promise<TaskDetail> {
  return request<TaskDetail>(taskPath(id), { signal })
}

export function createTask(body: CreateTaskBody, signal?: AbortSignal): Promise<TaskDetail> {
  return request<TaskDetail>('/tasks', { ...writeInit('POST', body), signal })
}

/** 只生成方案：不写任务、不调用任何数据源。 */
export function generatePlan(prompt: string, signal?: AbortSignal): Promise<GeneratePlanResult> {
  return request<GeneratePlanResult>('/plan/generate', {
    ...writeInit('POST', { request: prompt }),
    signal,
  })
}

/** 把方案保存为当前任务的新轮草稿（默认 0 检索请求）。 */
export function savePlanDraft(
  taskId: string,
  body: PlanDraftBody,
  signal?: AbortSignal,
): Promise<TaskDetail> {
  return request<TaskDetail>(taskPath(taskId, '/plan-draft'), {
    ...writeInit('POST', body),
    signal,
  })
}

export function updateTask(
  id: string,
  patch: TaskPatchBody,
  signal?: AbortSignal,
): Promise<TaskDetail> {
  return request<TaskDetail>(taskPath(id), { ...writeInit('PATCH', patch), signal })
}

export function deleteTask(id: string): Promise<{ id: string }> {
  return request<{ id: string }>(taskPath(id), writeInit('DELETE'))
}

/** 打开历史时间轴时刷新轮次（详情里也带 rounds，这里用于弹窗内独立刷新）。 */
export function fetchRounds(id: string, signal?: AbortSignal): Promise<SearchRound[]> {
  return request<SearchRound[]>(taskPath(id, '/rounds'), { signal })
}

export function selectTaskRound(id: string, roundId: string, mode: 'switch' | 'draft'): Promise<TaskDetail> {
  return request<TaskDetail>(taskPath(id, `/rounds/${encodeURIComponent(roundId)}/${mode}`), writeInit('POST', {}))
}

/** 用户从任务列表点开某任务 = 进入该任务，之后的模型检索默认落在这里。 */
export function activateTask(id: string): Promise<TaskDetail> {
  return request<TaskDetail>(taskPath(id, '/activate'), writeInit('POST', {}))
}

export function runTask(id: string): Promise<TaskDetail> {
  return request<TaskDetail>(taskPath(id, '/run'), writeInit('POST', { mode: 'current' }))
}

export function collectTask(id: string): Promise<TaskDetail> {
  return request<TaskDetail>(taskPath(id, '/run'), writeInit('POST', { mode: 'collect' }))
}

export function fetchSearchReport(id: string, roundId?: string): Promise<string> {
  return request<string>(taskPath(id, '/search-report') + (roundId ? '?roundId=' + encodeURIComponent(roundId) : ''))
}

export function cancelTask(id: string): Promise<TaskDetail> {
  return request<TaskDetail>(taskPath(id, '/cancel'), writeInit('POST', {}))
}

function resultParams(query: ResultsQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.sort !== undefined) params.set('sort', query.sort)
  if (query.source !== undefined) params.set('source', query.source)
  if (query.yearFrom !== undefined) params.set('yearFrom', String(query.yearFrom))
  if (query.yearTo !== undefined) params.set('yearTo', String(query.yearTo))
  if (query.openAccessOnly === true) params.set('openAccessOnly', '1')
  if (query.q !== undefined && query.q !== '') params.set('q', query.q)
  if (query.screening !== undefined) params.set('screening', query.screening)
  if (query.queryId !== undefined && query.queryId !== '') params.set('queryId', query.queryId)
  if (query.type !== undefined && query.type !== '') params.set('type', query.type)
  if (query.language !== undefined) params.set('language', query.language)
  if (query.hasPdf === true) params.set('hasPdf', '1')
  if (query.missingFullText === true) params.set('missingFullText', '1')
  if (query.hasFullText === true) params.set('hasFullText', '1')
  if (query.fullText !== undefined) params.set('fullText', query.fullText)
  if (query.pdfStatus !== undefined) params.set('pdfStatus', query.pdfStatus)
  if (query.groupId !== undefined && query.groupId !== '') params.set('groupId', query.groupId)
  if (query.venue !== undefined && query.venue !== '') params.set('venue', query.venue)
  if (query.author !== undefined && query.author !== '') params.set('author', query.author)
  if (query.newOnly === true) params.set('new', '1')
  if (query.supplementedOnly === true) params.set('supplementedOnly', '1')
  if (query.onlyRelevant === true) params.set('onlyRelevant', '1')
  if (query.rankingId !== undefined && query.rankingId !== '') params.set('rankingId', query.rankingId)
  if (query.recommendationBatchId !== undefined && query.recommendationBatchId !== '') params.set('recommendationBatchId', query.recommendationBatchId)
  return params
}

export function fetchResults(
  id: string,
  query: ResultsQuery = {},
  signal?: AbortSignal,
): Promise<ResultsPage> {
  const suffix = resultParams(query).toString()
  return request<ResultsPage>(taskPath(id, `/results${suffix === '' ? '' : `?${suffix}`}`), {
    signal,
  })
}

export function fetchStats(
  id: string,
  query: ResultsQuery = {},
  scope: 'task' | 'filtered' = 'task',
  signal?: AbortSignal,
): Promise<TaskStatsReport> {
  const params = resultParams(query)
  params.set('scope', scope)
  return request<TaskStatsReport>(taskPath(id, `/stats?${params.toString()}`), { signal })
}

/** 设置页「逐源测试」：固定短查询探测连通性与延迟。 */
export function probeSource(source: SourceId, signal?: AbortSignal): Promise<ProbeResult> {
  return request<ProbeResult>('/settings/probe', {
    ...writeInit('POST', { source }),
    signal,
  })
}

/** 批量写入筛读 / 分组。 */
export function annotateTask(
  id: string,
  papers: readonly AnnotationInput[],
  rev?: number,
  signal?: AbortSignal,
): Promise<AnnotationResult> {
  const body: { papers: readonly AnnotationInput[]; rev?: number } = { papers }
  if (rev !== undefined) body.rev = rev
  return request<AnnotationResult>(taskPath(id, '/annotate'), {
    ...writeInit('POST', body),
    signal,
  })
}

export function supplementPaper(
  taskId: string,
  identifier: string,
  signal?: AbortSignal,
): Promise<PaperSupplementResult> {
  return request(taskPath(taskId, '/supplement'), { ...writeInit('POST', { identifier }), signal })
}

export function listRisBatches(taskId: string, signal?: AbortSignal) {
  return request<(RisImportBatchSummary & { issues: RisImportIssue[] })[]>(taskPath(taskId, '/ris'), { signal })
}

export function importRisFile(
  taskId: string,
  input: RisImportMetadata & { content: string },
  fingerprint?: string,
  signal?: AbortSignal,
): Promise<RisImportReport> {
  const operation = fingerprint === undefined ? 'preview' : 'commit'
  return request<RisImportReport>(taskPath(taskId, `/ris/${operation}`), {
    ...writeInit('POST', { ...input, fingerprint }),
    signal,
  })
}

export function associatePaperPdf(taskId: string, paperId: string, file: File): Promise<PaperDetail> {
  return request(taskPath(taskId, `/papers/${encodeURIComponent(paperId)}/material`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf', [WRITE_HEADER]: '1' },
    body: file,
  })
}

export function detachPaperPdf(taskId: string, paperId: string): Promise<PaperDetail> {
  return request(taskPath(taskId, `/papers/${encodeURIComponent(paperId)}/material`), writeInit('DELETE', {}))
}

/** 单篇论文详情（独立论文页）。 */
export function fetchPaper(
  taskId: string,
  paperId: string,
  signal?: AbortSignal,
): Promise<PaperDetail> {
  return request<PaperDetail>(
    taskPath(taskId, `/papers/${encodeURIComponent(paperId)}`),
    { signal },
  )
}

/** PubTator3 实体标注。 */
export function fetchPaperEntities(
  taskId: string,
  paperId: string,
  signal?: AbortSignal,
): Promise<PaperEntities> {
  return request<PaperEntities>(
    taskPath(taskId, `/papers/${encodeURIComponent(paperId)}/entities`),
    { signal },
  )
}

export function fetchCompare(
  id: string,
  withTaskId: string,
  signal?: AbortSignal,
): Promise<CompareResult> {
  const params = new URLSearchParams({ with: withTaskId })
  return request<CompareResult>(taskPath(id, `/compare?${params.toString()}`), { signal })
}

export function cleanupSettings(scope: CleanupScope): Promise<CleanupResult> {
  return request<CleanupResult>('/settings/cleanup', writeInit('POST', { scope }))
}

/** 测试下载目录是否可写。 */
export function probeStorage(): Promise<StorageProbeResult> {
  return request<StorageProbeResult>('/settings/storage', writeInit('POST', {}))
}

/** 测试 Zotero connector 连通性。 */
export function probeZotero(): Promise<ZoteroProbeResult> {
  return request<ZoteroProbeResult>('/settings/zotero', writeInit('POST', {}))
}

export function fetchZoteroWriteAuthorization(signal?: AbortSignal): Promise<ZoteroWriteAuthorization> {
  return request<ZoteroWriteAuthorization>('/settings/zotero/write', { signal, cache: 'no-store' })
}

export function authorizeZoteroWrite(): Promise<ZoteroWriteAuthorization> {
  return request<ZoteroWriteAuthorization>('/settings/zotero/write', writeInit('POST', {}))
}

/** 读取可写入的 Zotero 库与分类。 */
export function fetchZoteroTargets(): Promise<ZoteroTargetsResult> {
  return request<ZoteroTargetsResult>('/settings/zotero/targets', writeInit('POST', {}))
}

/** 下载单篇 PDF；`dir` 为空时由 Host 使用默认下载目录。 */
export function downloadPaperPdf(
  taskId: string,
  paperId: string,
  dir?: string,
  signal?: AbortSignal,
  commandId?: string,
): Promise<PdfDownloadResult> {
  const body = { commandId, ...(dir === undefined || dir.trim() === '' ? {} : { dir: dir.trim() }) }
  return request<PdfDownloadResult>(
    taskPath(taskId, `/papers/${encodeURIComponent(paperId)}/download`),
    { ...writeInit('POST', body), signal },
  )
}

export function cancelTransfer(commandId: string): Promise<{ canceled: boolean }> {
  return request(`/transfer/${encodeURIComponent(commandId)}`, writeInit('POST', {}))
}

/** 弹出宿主系统的「选择文件夹」对话框，返回绝对路径。 */
export function chooseDownloadDir(defaultPath?: string): Promise<ChooseDirectoryResult> {
  return request<ChooseDirectoryResult>(
    '/files/choose-directory',
    writeInit('POST', defaultPath === undefined || defaultPath.trim() === ''
      ? {}
      : { defaultPath: defaultPath.trim() }),
  )
}

/** 同步前查目标目录里的重复文献（Host 查不了时返回 ok=false，不阻塞同步）。 */
export function checkZoteroDuplicates(
  taskId: string,
  paperIds: readonly string[],
  target: { id: string; name?: string },
): Promise<ZoteroDuplicateCheckResult> {
  return request<ZoteroDuplicateCheckResult>(
    taskPath(taskId, '/zotero/check'),
    writeInit('POST', {
      paperIds,
      target: target.id,
      ...(target.name === undefined ? {} : { targetName: target.name }),
    }),
  )
}

export function syncZotero(
  taskId: string,
  paperIds: readonly string[],
  target?: { id: string; name?: string; filesEditable?: boolean },
  commandId?: string,
): Promise<ZoteroSyncResult> {
  return request<ZoteroSyncResult>(
    taskPath(taskId, '/zotero'),
    writeInit('POST', {
      paperIds,
      commandId,
      ...(target === undefined
        ? {}
        : {
            target: target.id,
            ...(target.name === undefined ? {} : { targetName: target.name }),
            ...(target.filesEditable === undefined
              ? {}
              : { targetFilesEditable: target.filesEditable }),
          }),
    }),
  )
}

/** 点击「查看已下载」前确认本地文件仍在（页面加载后可能被删除）。 */
export function recheckPaperPdf(
  taskId: string,
  paperId: string,
): Promise<{ exists: boolean; status?: FullTextDerived }> {
  return request<{ exists: boolean; status?: FullTextDerived }>(
    taskPath(taskId, `/papers/${encodeURIComponent(paperId)}/recheck`),
    writeInit('POST', {}),
  )
}

export interface StartDownloadBatchInput {
  paperIds?: string[]
  scope?: DownloadScope
  snapshot?: {
    selectedIds?: string[]
    roundId?: string
    orderHash?: string
    recommendationBatchId?: string
    rankingSnapshotId?: string
  }
  dir?: string
  origin?: 'panel' | 'model'
  commandId?: string
  scopeLabel?: string
}

export function startDownloadBatch(taskId: string, input: StartDownloadBatchInput): Promise<DownloadBatch> {
  return request<DownloadBatch>(taskPath(taskId, '/download-batches'), writeInit('POST', input))
}

export function fetchDownloadBatches(
  taskId: string,
  status: 'active' | 'all' = 'active',
  signal?: AbortSignal,
): Promise<DownloadBatchSummary[]> {
  return request<DownloadBatchSummary[]>(
    taskPath(taskId, `/download-batches?status=${status}`),
    { signal, cache: 'no-store' },
  )
}

export function fetchDownloadBatch(taskId: string, batchId: string, signal?: AbortSignal): Promise<DownloadBatch> {
  return request<DownloadBatch>(
    taskPath(taskId, `/download-batches/${encodeURIComponent(batchId)}`),
    { signal, cache: 'no-store' },
  )
}

export function pauseDownloadBatch(taskId: string, batchId: string): Promise<DownloadBatch> {
  return request<DownloadBatch>(
    taskPath(taskId, `/download-batches/${encodeURIComponent(batchId)}/pause`),
    writeInit('POST', {}),
  )
}

export function resumeDownloadBatch(taskId: string, batchId: string): Promise<DownloadBatch> {
  return request<DownloadBatch>(
    taskPath(taskId, `/download-batches/${encodeURIComponent(batchId)}/resume`),
    writeInit('POST', {}),
  )
}

export function cancelDownloadBatch(taskId: string, batchId: string): Promise<DownloadBatch> {
  return request<DownloadBatch>(
    taskPath(taskId, `/download-batches/${encodeURIComponent(batchId)}/cancel`),
    writeInit('POST', {}),
  )
}

export function retryDownloadBatch(
  taskId: string,
  batchId: string,
): Promise<{ batch: DownloadBatch; enqueued: number; skipped: { needsPermission: number; review: number; notFound: number } }> {
  return request(
    taskPath(taskId, `/download-batches/${encodeURIComponent(batchId)}/retry`),
    writeInit('POST', { onlyRecoverable: true }),
  )
}

export function retryDownloadBatchItem(taskId: string, batchId: string, paperId: string): Promise<DownloadBatch> {
  return request<DownloadBatch>(
    taskPath(
      taskId,
      `/download-batches/${encodeURIComponent(batchId)}/items/${encodeURIComponent(paperId)}/retry`,
    ),
    writeInit('POST', {}),
  )
}

export function fetchMissingReport(
  taskId: string,
  opts: { batchId?: string; scope?: 'batch' | 'selection' | 'task'; paperIds?: string[]; reportId?: string } = {},
  signal?: AbortSignal,
): Promise<MissingFullTextReport> {
  const params = new URLSearchParams()
  if (opts.batchId !== undefined && opts.batchId !== '') params.set('batchId', opts.batchId)
  if (opts.scope !== undefined) params.set('scope', opts.scope)
  if (opts.reportId !== undefined && opts.reportId !== '') params.set('reportId', opts.reportId)
  if (opts.paperIds !== undefined && opts.paperIds.length > 0) params.set('paperIds', opts.paperIds.join(','))
  const query = params.toString()
  return request<MissingFullTextReport>(
    taskPath(taskId, `/missing-report${query === '' ? '' : `?${query}`}`),
    { signal, cache: 'no-store' },
  )
}

export function generateMissingReport(
  taskId: string,
  opts: { batchId?: string; scope?: 'batch' | 'selection' | 'task'; paperIds?: string[] } = {},
): Promise<MissingFullTextReport> {
  return request<MissingFullTextReport>(
    taskPath(taskId, '/missing-report'),
    writeInit('POST', {
      ...(opts.batchId === undefined ? {} : { batchId: opts.batchId }),
      ...(opts.scope === undefined ? {} : { scope: opts.scope }),
      ...(opts.paperIds === undefined ? {} : { paperIds: opts.paperIds }),
    }),
  )
}

export function listMissingReports(
  taskId: string,
  signal?: AbortSignal,
): Promise<Array<{ id: string; batchId?: string; scope: string; createdAt: string; denominator: number; confirmedAtCreation: number }>> {
  return request(
    taskPath(taskId, '/missing-reports'),
    { signal, cache: 'no-store' },
  )
}

export function resolveMissingReportAction(
  taskId: string,
  reportId: string,
  paperId: string,
  action: 'retry' | 'open' | 'associate',
): Promise<{
  report: MissingFullTextReport
  openUrl?: string
  requiresUpload?: boolean
  result?: { status: PdfStatus; error?: string }
}> {
  return request(
    taskPath(taskId, `/missing-report/${encodeURIComponent(reportId)}/resolve`),
    writeInit('POST', { paperId, action }),
  )
}

export function missingReportExportUrl(
  taskId: string,
  reportId: string,
  format: 'csv' | 'md',
): string {
  return `${BASE}/tasks/${encodeURIComponent(taskId)}/missing-report/${encodeURIComponent(reportId)}/export?format=${format}`
}

export function reviewPaperIdentity(
  taskId: string,
  paperId: string,
  decision: 'confirm' | 'reject' | 'later',
  note?: string,
): Promise<{ status: FullTextDerived }> {
  return request(
    taskPath(taskId, `/papers/${encodeURIComponent(paperId)}/identity-review`),
    writeInit('POST', { decision, ...(note === undefined || note === '' ? {} : { note }) }),
  )
}

export function fetchFullTextSummary(taskId: string, signal?: AbortSignal): Promise<FullTextSummary> {
  return request<FullTextSummary>(taskPath(taskId, '/fulltext-summary'), { signal, cache: 'no-store' })
}

/** 在系统文件管理器中定位已下载的 PDF（打开所在文件夹并选中文件）。 */
export function revealLocalFile(path: string): Promise<{ path: string }> {
  return request<{ path: string }>('/files/reveal', writeInit('POST', { path }))
}

/** Europe PMC 全文 HTML 地址（用于 iframe）。 */
export function paperFullTextUrl(taskId: string, paperId: string): string {
  return `${BASE}/tasks/${encodeURIComponent(taskId)}/papers/${encodeURIComponent(paperId)}/fulltext`
}

/** 导出下载地址（GET，浏览器直接保存文件）。 */
export function exportUrl(
  id: string,
  format: ExportFormat,
  query: ResultsQuery = {},
  ids?: readonly string[],
): string {
  const params = resultParams({ ...query, offset: undefined, limit: undefined })
  params.set('taskId', id)
  params.set('format', format)
  if (ids !== undefined && ids.length > 0) params.set('ids', ids.join(','))
  const suffix = params.toString()
  return `${BASE}/export${suffix === '' ? '' : `?${suffix}`}`
}

export function fetchRoundReport(id: string, round: string, signal?: AbortSignal) {
  return request<import('../search/evidence').RoundReport>(taskPath(id,'/rounds/'+encodeURIComponent(round)),{ signal })
}

export function changeRound(id: string, round: string, operation: 'next' | 'review', body: Record<string, unknown>) {
  return request<import('../search/evidence').RoundReport>(taskPath(id,'/rounds/'+encodeURIComponent(round)+'/'+operation),writeInit('POST',body))
}

function submissionPath(projectId: string, id: string): string {
  return `/submissions/${encodeURIComponent(projectId)}/${encodeURIComponent(id)}`
}

export function fetchSubmissionRounds(taskId: string, signal?: AbortSignal): Promise<SearchRound[]> {
  return request(taskPath(taskId, '/submission-rounds'), { signal })
}

export function listSubmissions(signal?: AbortSignal): Promise<SubmissionSummary[]> {
  return request('/submissions', { signal })
}

export function previewSubmission(rounds: SubmissionRoundRef[], signal?: AbortSignal): Promise<SubmissionPreview> {
  return request('/submissions/preview', { ...writeInit('POST', { rounds }), signal })
}

export function saveSubmission(input: SaveSubmission): Promise<SubmissionSummary> {
  return request('/submissions', writeInit('POST', input))
}

export function fetchSubmission(projectId: string, id: string, signal?: AbortSignal): Promise<SubmissionSnapshot> {
  return request(submissionPath(projectId, id), { signal })
}

export function compareSubmission(projectId: string, id: string, rounds: SubmissionRoundRef[], signal?: AbortSignal): Promise<SubmissionComparison> {
  return request(submissionPath(projectId, id) + '/compare', { ...writeInit('POST', { rounds }), signal })
}

export function submissionMaterialUrl(projectId: string, id: string, sha256: string): string {
  return BASE + submissionPath(projectId, id) + '/materials/' + encodeURIComponent(sha256)
}

function reportPath(taskId: string, paperId: string, action: string): string {
  return taskPath(taskId, `/papers/${encodeURIComponent(paperId)}/${action}`)
}

export function saveReportNotes(taskId: string, paperId: string, notes: ReportNotes, rev: number): Promise<{ saved: boolean; rev: number }> {
  return request(reportPath(taskId, paperId, 'report-notes'), writeInit('POST', { ...notes, rev }))
}

export function uploadReportFile(taskId: string, paperId: string, role: Exclude<SubmissionMaterialRole, 'main'>, file: File): Promise<{ saved: boolean }> {
  const query = new URLSearchParams({ role, name: file.name })
  return request(reportPath(taskId, paperId, 'report-file') + '?' + query, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', [WRITE_HEADER]: '1' },
    body: file,
  })
}

export function removeReportFile(taskId: string, paperId: string, role: SubmissionMaterialRole, sha256: string): Promise<{ saved: boolean }> {
  const query = new URLSearchParams({ role, sha256 })
  return request(reportPath(taskId, paperId, 'report-file') + '?' + query, writeInit('DELETE'))
}
