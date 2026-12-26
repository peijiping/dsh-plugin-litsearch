import { readResearchOptions, type ResearchOptions } from '../../search/research-options.js'
import { renderSearchReport } from '../../search/completeness.js'
/**
 * TaskService：任务工作台的唯一事实源。
 *
 * 负责校验/规范化任务条件、维护内存与磁盘状态、串行化执行并广播 rev。
 * 模型工具与面板 HTTP 路由都只调用这里，保证两边操作同一份状态。
 */

import { randomUUID, createHash } from 'node:crypto'
import type { SavePaperTranslation, PaperTranslation } from '../../search/types.js'
import { saveTranslation } from './translations.js'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import {
  buildMissingReport,
  deriveFullTextStatus,
  missingGroupOf,
  refreshMissingReport,
  stableLandingUrl,
  summarizeFullText,
  type MissingFullTextReport,
  type MissingGroup,
} from '../../search/fulltext.js'
import { DownloadBatchService, type DownloadBatchStartInput } from '../download/service.js'
import { MissingReportStore, countItems } from '../download/store.js'
import { renderMissingCsv, renderMissingMarkdown } from '../export/missing.js'
import { withPdfLock } from '../pdf/lock.js'
import { extractPdfIdentity, matchPdfIdentity } from '../pdf/identity.js'

import { DEFAULT_TASK_MAX_ROUNDS, MAX_LIMIT, getSettings } from '../../search/config.js'
import {
  clonePlan,
  normalizePlan,
  planFromConditions,
  planToConditions,
  PlanValidationError,
  searchConditionsFingerprint,
} from '../../search/plan.js'
import { makePaperId } from '../../search/identity.js'
import { relevanceFromPlan } from '../../search/relevance.js'
import { lookupPaper, matchesIdentifier, parseIdentifier } from '../../search/lookup.js'
import { SearchError } from '../../search/errors.js'
import type { ReportNotes, SubmissionMaterialRole } from '../../search/submission.js'
import {
  RANK_BATCH_SIZE,
  RANK_DEFAULT_COUNT,
  RANK_MAX_BATCHES,
  RANK_MAX_COUNT,
  RANK_MAX_QUESTION_CHARS,
  RANK_MAX_SNAPSHOTS,
  RANK_PROMPT_VERSION,
  applyBatchOrder,
  applyRankingSort,
  buildBatchOrder,
  buildRankOrder,
  candidateFingerprint,
  clampTopN,
  materialOf,
  normalizeQuestion,
  orderHash,
  rankOrderHash,
  rankOrderIds,
  reasonIsStale,
  textFingerprint,
  toRankingMeta,
  toRecommendationMeta,
  type FeedbackVerdict,
  type RankItem,
  type RankJob,
  type RankScope,
  type RankingCounts,
  type RankingListResult,
  type RankingSnapshot,
  type ReasonCard,
  type ReasonCardResult,
  type RecommendationBatch,
} from '../../search/ranking.js'
import type { RankService } from '../rank/service.js'
import { toPaperFilter } from './download.js'
import { pruneRoundBindings } from './ranking-store.js'
import { cooldownUntil, sourceHealthList } from '../../search/health.js'
import { PROVIDER_INFOS } from '../../search/providers/index.js'
import { searchSources } from '../../search/aggregate.js'
import { arxivHtmlUrl, epmcXmlUrlByPmcid, fullTextHtml, htmlToFragment, jatsToHtml } from '../../search/oa.js'
import { fetchPmcXml, resolvePmcid } from '../../search/pmc.js'
import { fetchPubtatorEntities } from '../../search/pubtator-entities.js'
import type {
  AnnotationInput,
  AnnotationResult,
  CleanupResult,
  CleanupScope,
  CompareResult,
  DownloadBatch,
  DownloadBatchSummary,
  DownloadCommand,
  EventsPage,
  ExportFile,
  ExportFormat,
  FullTextEvidence,
  HealthInfo,
  PanelCommand,
  PanelCommandResult,
  PanelOperation,
  Paper,
  PaperDetail,
  PaperEntities,
  PaperState,
  PaperSupplementResult,
  PdfDownloadResult,
  PdfStatus,
  ProbeResult,
  QueryBlock,
  ResultsPage,
  RisImportMetadata,
  RisImportReport,
  SearchPlan,
  SearchRound,
  SearchTask,
  PdfIdentityState,
  SortMode,
  SourceId,
  StorageProbeResult,
  TaskConditions,
  TaskDetail,
  TaskGroup,
  TaskLanguage,
  TaskOrigin,
  TaskStatsReport,
  TaskSummary,
  ViewSnapshot,
  ZoteroCommand,
  ZoteroDuplicateCheckResult,
  ZoteroProbeResult,
  ZoteroSyncResult,
  ZoteroTransfer,
  ZoteroSyncItemResult,
  ZoteroTargetsResult,
} from '../../search/types.js'
import { SOURCE_IDS } from '../../search/types.js'
import { TaskEvents } from '../events.js'
import { TransferLog } from '../transfer-log.js'
import { buildExport, type ExportContext } from '../export/index.js'
import {
  cleanupPdfCache,
  epmcFullTextAvailable,
  persistPdf,
  probePdfRoot,
  prunePdfCache,
  readSavedPdf,
  readableFilename,
  resolvePdf,
  resolvePdfRoot,
} from '../pdf/store.js'
import { hasPdfTrailer, looksLikePdf } from '../pdf/guard.js'
import { applySupplements, resultSupplements } from './supplements.js'
import { isFileInDir, resolveDownloadDir } from '../pdf/root.js'
import { storageRoot } from '../paths.js'
import { ZoteroWriteAccess } from '../zotero/write.js'
import { ZoteroResume } from '../zotero/resume.js'
import { ZoteroConnector } from '../zotero/connector.js'
import { fetchExistingIndex, localApiBase, matchExisting, resolveTarget } from '../zotero/local.js'
import { normalizeWorkspace } from '../workspace.js'
import { compareTasks } from './compare.js'
import { filterPapers, sortPapers, type PaperFilter } from './filter.js'
import type { Review, RoundReport } from '../../search/evidence.js'
import { digest, sameConditions } from './page-evidence.js'
import { rebuildRound, resolvePaperId } from './paper-groups.js'
import { archiveRoundResults, createDraftRound, savedRoundPapers, selectRoundResults } from './round-results.js'
import { applyRisImports, planRisImport, risBatchSummary, sameRisIdentity } from './ris-imports.js'
import { parseRis } from './ris-parser.js'
import { activeRoundOf, cloneConditions, finishRound, hasRoundResults, roundStats, startRound } from './rounds.js'
import { TaskRunner, type PageTarget } from './runner.js'
import { computeStats } from './stats.js'
import { applyAnnotations, countScreening, emptyState, normalizeGroups } from './states.js'
import { TaskStore } from './store.js'
import { listSubmissionRounds } from './submission-capture.js'
import { SubmissionStore } from './submission-store.js'
import { Submissions } from './submissions.js'
import { coverageCapabilityFor } from './coverage.js'
import { reportRecord } from './task-migration.js'
import { cloneRound, roundsOf, toDetail, toSummary } from './summary.js'

const MAX_QUERIES = 20
const MAX_TITLE = 120
const MAX_PAGE_LIMIT = 200
const MAX_TYPES = 20
const PROBE_QUERY = 'machine learning'

/** 已下载文件存在性检查的短缓存：详情轮询时不必反复 stat 同一批文件。 */
const PDF_EXISTS_TTL_MS = 10_000
const pdfExistsCache = new Map<string, { exists: boolean; at: number }>()

/** 右侧栏视图快照有效期：面板长时间不动时不拿旧页码替模型算「当前页」。 */
const VIEW_TTL_MS = 30 * 60 * 1000

/** 最多保留多少个会话的视图快照，超出按上报时间淘汰最旧的。 */
const MAX_VIEWS = 64

async function pdfFileExists(filePath: string): Promise<boolean> {
  const cached = pdfExistsCache.get(filePath)
  if (cached !== undefined && Date.now() - cached.at < PDF_EXISTS_TTL_MS) return cached.exists
  const exists = await stat(filePath)
    .then((info) => info.isFile())
    .catch(() => false)
  pdfExistsCache.set(filePath, { exists, at: Date.now() })
  return exists
}

/**
 * 已下载的 PDF 可能被用户在文件管理器里删掉（也可能从废纸篓恢复）：
 * 每次读取任务时校准状态，删除后回到 `missing`，点击即可重新下载。
 */
async function reconcilePdfFiles(task: SearchTask): Promise<boolean> {
  const downloads = Object.entries(task.states).filter(
    ([, state]) =>
      state.pdfFile !== undefined &&
      (state.pdfStatus === 'downloaded' || state.pdfStatus === 'missing'),
  )
  if (downloads.length === 0) return false
  const checks = await Promise.all(
    downloads.map(async ([paperId, state]) => ({
      paperId,
      exists: await pdfFileExists(state.pdfFile ?? ''),
    })),
  )
  let changed = false
  for (const { paperId, exists } of checks) {
    const current = task.states[paperId]
    if (current === undefined) continue
    if (current.pdfStatus === 'downloaded' && !exists) {
      task.states[paperId] = { ...current, pdfStatus: 'missing' }
      changed = true
    } else if (current.pdfStatus === 'missing' && exists) {
      task.states[paperId] = { ...current, pdfStatus: 'downloaded' }
      changed = true
    }
  }
  return changed
}

/**
 * D05：旧任务只有 `pdfFile`、没有 `pdfEvidence.identity` 时，打开核对弹窗按需提取本机证据供人工对照；
 * 只读预览不改写落盘状态，且 `state` 保持 `unverified` 等待用户确认。
 */
async function attachLegacyIdentityPreview(paper: Paper, state: PaperState): Promise<PaperState> {
  if (state.pdfEvidence?.identity !== undefined) return state
  const filePath = state.pdfEvidence?.file?.path ?? state.pdfFile ?? state.pdfMaterial?.path
  if (filePath === undefined) return state
  let bytes: Buffer
  try {
    bytes = await readFile(filePath)
  } catch {
    return state
  }
  const now = new Date().toISOString()
  const extraction = extractPdfIdentity(bytes)
  const matched = matchPdfIdentity(extraction, paper, now)
  const prevEvidence = state.pdfEvidence ?? {}
  return {
    ...state,
    pdfEvidence: {
      ...prevEvidence,
      file: prevEvidence.file ?? {
        path: filePath,
        sha256: extraction.sha256,
        bytes: bytes.length,
        savedAt: now,
        exists: true,
        checkedAt: now,
        format: 'pdf',
      },
      identity: {
        ...matched,
        state: 'unverified',
      },
    },
  }
}

export interface QueryInput {
  name?: string
  text: string
  perSource?: QueryBlock['perSource']
  /** 块级来源范围；缺省跟随任务已选来源。 */
  sources?: SourceId[]
  enabled?: boolean
}

export interface CreateTaskInput extends ResearchOptions {
  title?: string
  query?: string
  queries?: QueryInput[]
  sources?: SourceId[]
  pageSize?: number
  yearFrom?: number
  yearTo?: number
  openAccessOnly?: boolean
  language?: TaskLanguage
  types?: string[]
  sort?: SortMode
  origin: TaskOrigin
  fromTaskId?: string
  /** 发起方所在会话的工作目录；下载默认落在这里。 */
  workspace?: string
  runNow?: boolean
  /** 标准检索方案；提供时由方案映射检索条件（统一新建入口）。 */
  plan?: unknown
  /** 无 plan 时把既有条件包装成的方案来源（缺省 manual）。 */
  planMode?: 'manual' | 'derived'
}

export type CreateFromPlanInput = {
  plan: unknown
  title?: string
  runNow: boolean
  origin: TaskOrigin
  workspace?: string
} & (
  | { target: { kind: 'newTask' } }
  | { target: { kind: 'roundDraft'; taskId: string; baseRev: number } }
)

export interface SavePlanDraftOptions {
  rev: number
  title?: string
  runNow?: boolean
  origin?: TaskOrigin
  workspace?: string
}

export interface TaskPatch {
  title?: string
  notes?: string
  pinned?: boolean
  groups?: TaskGroup[]
  conditions?: ResearchOptions & {
    queries?: QueryInput[]
    sources?: SourceId[]
    pageSize?: number
    yearFrom?: number | null
    yearTo?: number | null
    openAccessOnly?: boolean
    language?: TaskLanguage
    types?: string[] | null
    sort?: SortMode
  }
}

export interface ResultsFilter extends PaperFilter {
  offset?: number
  limit?: number
  sort?: SortMode
  /** B01：按排序快照重排当前筛选结果。 */
  rankingId?: string
  /** B04：只看该推荐批次并按批次顺序展示。 */
  recommendationBatchId?: string
}

export interface TaskServiceDeps {
  /** B01/B02 模型服务；不注入时排序 / 理由接口报模型不可用。 */
  rankService?: RankService
}

export interface RankingStartInput {
  question: string
  scope: RankScope
  count?: number
  /** 据上一批反馈重新推荐时的约束。 */
  basis?: { fromBatchId: string; aligned: string[]; offTopic: string[] }
  /** 评估完成时自动生成推荐批次（重新推荐用）。 */
  batch?: { topN: number; fromBatchId?: string }
}

export interface RecommendationGroupInput {
  scope: 'topN' | 'page' | 'selected'
  pageIndex?: number
  pageSize?: number
  paperIds?: string[]
  groupName: string
}

export interface TaskListFilter {
  q?: string
  origin?: TaskOrigin
  pinned?: boolean
}

export class TaskService {
  readonly ready: Promise<void>

  private readonly store = new TaskStore()

  readonly submissions = new Submissions(
    new SubmissionStore(() => this.store.root),
    (id) => this.get(id),
    () => getSettings().pdfMaxMb * 1024 * 1024,
  )

  private readonly events = new TaskEvents()
  readonly transfers = new TransferLog()

  private readonly runner = new TaskRunner()
  private readonly switchingRounds = new Set<string>()
  private readonly zoteroWrite = new ZoteroWriteAccess(storageRoot())
  private readonly zoteroSyncQueue = new Map<string, Promise<unknown>>()
  private readonly rankService: RankService | undefined
  /** B01：每个任务当前 / 最近一次评估任务（内存，不落盘）。 */
  private readonly rankJobs = new Map<string, { job: RankJob; controller: AbortController; roundId: string }>()
  /** D03：Host 下载批次服务。 */
  private readonly batchService: DownloadBatchService
  /** D09：缺失全文报告存储。 */
  private readonly reportStore = new MissingReportStore(storageRoot())
  private reportSeq = 0

  zoteroAuthorization(authorize = false) {
    const settings = getSettings()
    if (!settings.zoteroEnabled) throw new SearchError('bad_request', 'Zotero 同步已在设置中关闭')
    return authorize
      ? this.zoteroWrite.authorize(settings.zoteroBaseUrl)
      : this.zoteroWrite.status(settings.zoteroBaseUrl)
  }

  /**
   * 每个会话最近一次的右侧栏视图快照（内存、不落盘）。
   *
   * 模型工具跑在 Host 侧看不到界面，靠它把「当前页」「当前筛选全部」算准；
   * 宿主重启即失效，与事件日志 rev 的生命周期一致。
   */
  private readonly views = new Map<string, ViewSnapshot>()
  private readonly sessionTasks = new Map<string, string>()
  private readonly panelCommands = new Map<string, {
    command: PanelCommand
    result: PanelCommandResult
    execute?: () => Promise<string>
  }>()

  /**
   * 全局「当前任务」：最后一次使用或打开的任务。
   *
   * 不按对话、也不按时间过期——同一主题的后续检索必须在原任务里加一轮，
   * 跨对话、宿主重启都成立。只有用户显式新建任务或点开别的任务时才会改变。
   */
  private currentTaskId: string | undefined

  private currentTaskAt = 0

  constructor(deps: TaskServiceDeps = {}) {
    this.rankService = deps.rankService
    this.batchService = new DownloadBatchService({
      root: this.store.root,
      getTask: async (taskId) => this.tryGet(taskId),
      downloadPaper: (taskId, paperId, dir, signal) =>
        this.downloadPdf(taskId, paperId, undefined, dir, signal),
      notify: (taskId) => {
        const task = this.store.cached(taskId)
        if (task !== undefined) this.events.publish(toSummary(task))
      },
      onFinished: async (batch) => {
        await this.ensureBatchReport(batch)
      },
    })
    this.ready = this.restore()
  }

  /**
   * 先加载任务索引，再恢复「当前任务」快照。
   *
   * 快照缺失或指向已删除任务时，自举为最近更新的任务，避免下一轮检索
   * 又新建一个同名任务。
   */
  private async restore(): Promise<void> {
    try {
      await this.store.load({
        retentionDays: getSettings().taskRetentionDays,
        retentionCount: getSettings().taskRetentionCount,
      })
    } catch (error) {
      console.warn('[dsh-plugin-litsearch] 任务目录加载失败：', error)
    }
    // 与任务自动清理同批执行：按总量上限修剪 PDF 去重缓存（0 表示关闭）。
    await this.trimPdfCache()
    await this.reportStore.load()
    await this.batchService.restore()
    let restored = false
    try {
      const snapshot = await this.store.loadCurrent()
      if (
        snapshot?.current !== undefined &&
        this.store.summary(snapshot.current.taskId) !== undefined
      ) {
        this.currentTaskId = snapshot.current.taskId
        this.currentTaskAt = snapshot.current.at
        restored = true
      }
    } catch (error) {
      console.warn('[dsh-plugin-litsearch] 当前任务快照加载失败：', error)
    }
    if (!restored) this.bootstrapCurrentTask()
  }

  /** 按设置的总量上限修剪 PDF 去重缓存；失败只告警，不阻断启动。 */
  private async trimPdfCache(): Promise<void> {
    const maxMb = getSettings().pdfCacheMaxMb
    if (maxMb <= 0) return
    try {
      const outcome = await prunePdfCache(this.store.root, maxMb * 1024 * 1024)
      if (outcome.removed > 0) {
        console.info(
          `[dsh-plugin-litsearch] PDF 缓存已修剪：删除 ${outcome.removed} 个文件，释放 ${Math.round(outcome.freedBytes / 1024 / 1024)} MB（上限 ${maxMb} MB）`,
        )
      }
    } catch (error) {
      console.warn('[dsh-plugin-litsearch] PDF 缓存修剪失败：', error)
    }
  }

  /** 没有可用快照时，把最近更新的任务设为当前任务并落盘。 */
  private bootstrapCurrentTask(): void {
    const latest = this.store.list()[0]
    if (latest === undefined) {
      // 任务已全部删除：清掉快照里的旧 id，避免 current.json 指向不存在的任务。
      this.currentTaskId = undefined
      this.currentTaskAt = 0
      this.persistCurrent()
      return
    }
    this.currentTaskId = latest.id
    this.currentTaskAt = Date.parse(latest.updatedAt) || Date.now()
    this.persistCurrent()
  }

  get globalRev(): number {
    return this.events.currentRev
  }

  get root(): string {
    return this.store.root
  }

  isRunning(id: string): boolean {
    return this.runner.isRunning(id) || this.switchingRounds.has(id)
  }

  health(): HealthInfo {
    const settings = getSettings()
    return {
      ok: true,
      globalRev: this.events.currentRev,
      sources: [...PROVIDER_INFOS],
      sourceHealth: sourceHealthList(),
      keys: {
        ncbi: settings.ncbiApiKey !== '',
        openalex: settings.openalexApiKey !== '',
        s2: settings.s2ApiKey !== '',
        serpapi: settings.serpApiKey !== '',
      },
      keyLengths: {
        ncbi: settings.ncbiApiKey.length,
        openalex: settings.openalexApiKey.length,
        s2: settings.s2ApiKey.length,
        serpapi: settings.serpApiKey.length,
      },
      settings: {
        defaultSources: [...settings.defaultSources],
        defaultPageSize: settings.defaultPageSize,
        taskMaxPapers: settings.taskMaxPapers,
        defaultSort: settings.defaultSort,
        defaultLanguage: settings.defaultLanguage,
        autoOpenTaskTab: settings.autoOpenTaskTab,
        maxTaskTabs: settings.maxTaskTabs,
      },
      fullText: {
        pdfRoot: settings.pdfRoot.trim() === '' ? '' : resolvePdfRoot(),
        pdfMaxMb: settings.pdfMaxMb,
        autoDownload: settings.autoDownloadPdf,
        epmcFulltext: settings.enableEpmcFulltext,
        pmcFulltext: settings.enablePmcFulltext,
        oaLookup: settings.enableOaLookup,
        arxivHtml: settings.enableArxivHtml,
        pdfTimeoutMs: settings.pdfTimeoutMs,
        pdfRetryCount: settings.pdfRetryCount,
        pdfPerHostConcurrency: settings.pdfPerHostConcurrency,
      },
      zotero: {
        enabled: settings.zoteroEnabled,
        baseUrl: settings.zoteroBaseUrl,
        attachPdf: settings.zoteroAttachPdf,
        tag: settings.zoteroTag,
      },
      storageDir: this.store.root,
    }
  }

  async eventsSince(sinceRev: number, sessionId?: string): Promise<EventsPage> {
    await this.ready
    const page = this.events.since(sinceRev, sessionId)
    if (page.panel !== undefined) {
      page.panel = page.panel.filter((command) => this.panelCommands.get(command.commandId)?.result.status === 'pending' &&
        Date.now() - command.at <= 10 * 60_000)
    }
    return page
  }

  async list(filter: TaskListFilter = {}): Promise<TaskSummary[]> {
    await this.ready
    const needle = filter.q?.trim().toLowerCase() ?? ''
    return this.store.list().filter((task) => {
      if (filter.origin !== undefined && task.origin !== filter.origin) return false
      if (filter.pinned !== undefined && task.pinned !== filter.pinned) return false
      if (needle !== '' && !task.title.toLowerCase().includes(needle)) return false
      return true
    })
  }

  async get(id: string): Promise<SearchTask> {
    await this.ready
    const task = this.store.cached(id) ?? (await this.store.loadTask(id))
    if (task === undefined) throw new SearchError('not_found', `任务不存在：${id}`)
    // 旧版本落盘的任务没有 rounds，所有读路径统一补成数组。
    if (!Array.isArray(task.rounds)) task.rounds = []
    if (!Array.isArray(task.rankings)) task.rankings = []
    if (!Array.isArray(task.recommendations)) task.recommendations = []
    return task
  }

  async getDetail(id: string, workspace?: string): Promise<TaskDetail> {
    const task = await this.get(id)
    if (await reconcilePdfFiles(task)) await this.store.save(task)
    const target = normalizeWorkspace(workspace) ?? normalizeWorkspace(task.workspace)
    return { ...toDetail(task), downloadDir: resolvePdfRoot(target) }
  }

  /** 任务内轮次历史（时间升序、深拷贝）。 */
  async getRounds(id: string): Promise<SearchRound[]> {
    return roundsOf(await this.get(id)).map(cloneRound)
  }

  async submissionRounds(id: string): Promise<SearchRound[]> {
    return listSubmissionRounds(await this.get(id))
  }

  async selectRound(id: string, roundId: string, mode: 'switch' | 'draft', origin: TaskOrigin = 'panel'): Promise<void> {
    const task = await this.get(id)
    if (this.isRunning(id)) throw new SearchError('conflict', '任务正在执行操作，请稍后调整轮次')
    if (mode === 'switch' && activeRoundOf(task)?.id === roundId) return
    this.abortRankingJob(id)
    const index = task.rounds.findIndex((round) => round.id === roundId)
    const round = task.rounds[index]
    if (!round) throw new SearchError('not_found', '轮次不存在')
    if (mode === 'switch' && !hasRoundResults(round)) {
      throw new SearchError('conflict', '本轮仅保留历史汇总，无法切换查询结果')
    }
    this.switchingRounds.add(id)
    try {
      await this.store.checkpoint(task, (draft) => {
        const source = draft.rounds[index]
        if (mode === 'draft') createDraftRound(draft, source, origin)
        else selectRoundResults(draft, source)
      })
      for (const [sessionId, view] of this.views) {
        if (view.taskId === id) this.views.delete(sessionId)
      }
      this.setCurrentTask(id)
      this.events.publish(toSummary(task))
    } finally {
      this.switchingRounds.delete(id)
    }
  }

  async roundReport(id: string, roundId: string): Promise<RoundReport> {
    const task = await this.get(id)
    const original = task.rounds.find(r => r.id === roundId)
    if (!original) throw new SearchError('not_found','轮次不存在')
    const { resultSnapshot: _snapshot, ...roundData } = original
    const round = structuredClone(roundData)
    const records: RoundReport['records'] = {}
    for (const run of round.evidence?.runs ?? []) {
      run.progress.next = null
      for (const page of run.pages) {
        page.input = null
        if (!page.committed) continue
        page.committed.next = null
        for (const hit of page.committed.hits) {
          if (hit.status === 'invalid' || records[hit.recordId]) continue
          const record = task.records?.[hit.recordId]
          if (record) records[hit.recordId] = reportRecord(record)
        }
      }
    }
    for (const review of round.evidence?.reviews ?? []) {
      review.stateCandidates = review.stateCandidates?.map(({ originalPaperId, state }) => ({
        originalPaperId,
        state: { screening: state.screening },
      }))
    }
    const aliases = (task.paperAliases ?? []).filter(a => a.recordIds.some(key => records[key]) &&
      Number(a.sinceRound.slice(1)) <= original.index)
    const isCurrent = original.id === activeRoundOf(task)?.id
    return { taskId:id, rev:task.rev, round, records, aliases, isCurrent,
      canContinue:!!original.evidence && isCurrent && !this.isRunning(id) && sameConditions(original,task) }
  }

  async continuePage(id: string, target: PageTarget, origin: TaskOrigin = 'panel'): Promise<void> {
    const task = await this.get(id)
    await this.begin(task, 'more', origin, undefined, target)
  }

  async reviewIdentity(id: string, roundId: string, subject: string, action: 'split' | 'keepSeparate' | 'linkVersions' | 'resolveScreening', rev: number, choice?: string): Promise<void> {
    const task = await this.get(id)
    await this.store.checkpoint(task,draft => {
      if (this.isRunning(id) || draft.rev !== rev) throw new SearchError('conflict','任务已更新，请重新打开明细')
      const round = activeRoundOf(draft)
      if (round?.id !== roundId || !round.evidence) throw new SearchError('conflict','仅当前轮次可复核')
      const ev = round.evidence
      let item = ev.reviews.find(r => r.id === subject)
      const decision: Review['decisions'][number] = { at:new Date().toISOString(),action,note:'' }
      if (action === 'split') {
        const group = ev.groups.find(g => g.paperId === subject)
        if (!group || group.members.length < 2) throw new SearchError('conflict','此题录没有可拆分的来源成员')
        const members = [...group.members].sort()
        item = { id:digest(['manualSplit',members]), reason:'manualSplit',paperIds:[subject],
          recordIds:members,evidence:['用户将来源成员分别保留'],decisions:[] }
        decision.recordGroups = members.map(id => [id])
        decision.originalPaperId = subject
        const paper = draft.result.papers.find(p => p.paperId === subject)
        decision.anchorRecordId = members.find(id => draft.records?.[id]?.source === paper?.source &&
          draft.records?.[id]?.sourceId === paper?.sourceId) ?? members[0]
        ev.reviews.push(item)
      }
      if (!item || item.decisions.length) throw new SearchError('conflict','复核项不存在或已处理')
      if (action === 'resolveScreening') {
        const candidate = item.stateCandidates?.find(c => c.originalPaperId === choice)
        if (!candidate || item.reason !== 'screeningConflict') throw new SearchError('bad_request','请选择原有筛读结论')
        const paperId = item.paperIds[0]
        decision.chosenState = { screening:candidate.state.screening }
        draft.states[paperId] = { ...draft.states[paperId], screening:candidate.state.screening }
      } else if (item.reason === 'screeningConflict') throw new SearchError('bad_request','请确认筛读结论')
      item.decisions.push(decision)
      rebuildRound(draft, round, resultSupplements(draft))
      const finishedAt = round.finishedAt
      finishRound(round,draft)
      round.finishedAt = finishedAt
    })
    this.events.publish(toSummary(task))
  }

  /**
   * 当前任务：最近一次使用或打开的任务。
   *
   * 没有时间窗口、也不区分对话；只要任务还在就一直有效。任务被全部删除后
   * 返回 undefined，由调用方决定是否新建。
   */
  async currentTask(sessionId?: string): Promise<SearchTask | undefined> {
    await this.ready
    const localId = sessionId === undefined ? undefined :
      this.sessionTasks.get(sessionId) ?? this.views.get(sessionId)?.taskId
    if (localId !== undefined) return this.tryGet(localId)
    if (this.currentTaskId === undefined) return undefined
    const task = await this.tryGet(this.currentTaskId)
    if (task !== undefined) return task
    this.currentTaskId = undefined
    this.bootstrapCurrentTask()
    if (this.currentTaskId === undefined) return undefined
    return this.tryGet(this.currentTaskId)
  }

  /** 记住最近使用的任务（下一次模型检索默认落在这里）。 */
  setCurrentTask(id: string, sessionId?: string): void {
    if (sessionId) {
      if (this.sessionTasks.get(sessionId) !== id) this.views.delete(sessionId)
      this.sessionTasks.delete(sessionId)
      this.sessionTasks.set(sessionId, id)
      if (this.sessionTasks.size > MAX_VIEWS) {
        const oldest = this.sessionTasks.keys().next().value
        if (oldest !== undefined) this.sessionTasks.delete(oldest)
      }
    }
    this.currentTaskId = id
    this.currentTaskAt = Date.now()
    this.persistCurrent()
  }

  /**
   * 请求客户端打开/聚焦某任务 tab（面板被关掉时重新打开）。
   * `force` 表示用户显式要求切换，客户端不再受「自动打开任务」开关限制。
   */
  focusTask(id: string, title: string, sessionId?: string, force?: boolean): void {
    this.events.requestFocus(id, title, sessionId, force)
  }

  requestPanel(sessionId: string | undefined, operation: PanelOperation, execute?: () => Promise<string>): string {
    if (!sessionId) throw new SearchError('bad_request', '此操作需要一个打开的 DSH 会话')
    const command: PanelCommand = { ...operation, sessionId, commandId: randomUUID(), at: Date.now() }
    this.panelCommands.set(command.commandId, { command, result: { status: 'pending', text: '等待右侧栏处理' }, execute })
    if (this.panelCommands.size > 150) {
      const oldest = this.panelCommands.keys().next().value
      if (oldest !== undefined) this.panelCommands.delete(oldest)
    }
    this.events.publishPanel(command)
    return command.commandId
  }

  panelResult(id: string, sessionId?: string): PanelCommandResult {
    const entry = this.panelCommands.get(id)
    if (entry === undefined || entry.command.sessionId !== sessionId) {
      throw new SearchError('not_found', '此会话没有这条面板指令')
    }
    if (entry.result.status === 'pending' && Date.now() - entry.command.at > 10 * 60_000) {
      entry.result = { status: 'canceled', text: '面板指令已过期' }
      delete entry.execute
    }
    return entry.result
  }

  async finishPanel(id: string, sessionId: string, accepted: boolean, error?: string): Promise<PanelCommandResult> {
    const result = this.panelResult(id, sessionId)
    if (result.status !== 'pending') return result
    const entry = this.panelCommands.get(id)!
    if (!accepted || error !== undefined) {
      entry.result = error === undefined
        ? { status: 'canceled', text: '已取消操作' }
        : { status: 'failed', text: error }
    } else {
      entry.result = { status: 'running', text: '正在执行' }
      try {
        entry.result = { status: 'done', text: await entry.execute?.() ?? '面板已处理' }
      } catch (error) {
        entry.result = { status: 'failed', text: error instanceof Error ? error.message : String(error) }
      }
    }
    delete entry.execute
    return entry.result
  }

  /** 下发一条模型批量下载指令；右侧栏轮询 /events 拿增量后自行执行。 */
  publishDownloadCommand(command: DownloadCommand, roundId: string | null = null): void {
    this.transfers.add('download', command, roundId)
    this.events.publishDownload(command)
  }

  /** 下发一条模型批量存入 Zotero 指令；与下载指令走独立的事件日志。 */
  publishZoteroCommand(command: ZoteroCommand, roundId: string | null = null): void {
    this.transfers.add('zotero', command, roundId)
    this.events.publishZotero(command)
  }

  /**
   * 面板上报当前视图。会话 id 以请求头为准覆盖 body，防止伪造别的会话的视图；
   * 时间也由 Host 重置，避免客户端时钟偏差影响过期判断。
   */
  async saveViewSnapshot(sessionId: string, snapshot: ViewSnapshot): Promise<boolean> {
    if (sessionId === '' || snapshot.taskId === '') return false
    const localId = this.sessionTasks.get(sessionId)
    if (localId !== undefined && localId !== snapshot.taskId) return false
    const orderCheck = await this.checkViewOrder(snapshot)
    if (!orderCheck.ok) return false
    if (snapshot.roundId !== undefined) {
      const task = await this.tryGet(snapshot.taskId)
      if (task !== undefined && (activeRoundOf(task)?.id ?? '') !== snapshot.roundId) return false
    }
    this.views.set(sessionId, { ...snapshot, sessionId, at: Date.now() })
    if (this.views.size <= MAX_VIEWS) return true
    let oldestKey: string | undefined
    let oldestAt = Number.MAX_SAFE_INTEGER
    for (const [key, value] of this.views) {
      if (value.at < oldestAt) {
        oldestAt = value.at
        oldestKey = key
      }
    }
    if (oldestKey !== undefined) this.views.delete(oldestKey)
    return true
  }

  /** 取该会话在该任务上的最近视图；过期、跨任务或 rev 超前都视为不可信。 */
  async getViewSnapshot(
    sessionId: string | undefined,
    taskId: string,
  ): Promise<ViewSnapshot | undefined> {
    await this.ready
    if (sessionId === undefined || sessionId === '') return undefined
    const snapshot = this.views.get(sessionId)
    if (snapshot === undefined || snapshot.taskId !== taskId) return undefined
    if (Date.now() - snapshot.at > VIEW_TTL_MS) {
      this.views.delete(sessionId)
      return undefined
    }
    // 每下载一篇都会让 rev +1，因此只做「快照不比任务更新」的宽松校验。
    const task = await this.tryGet(taskId)
    if (task === undefined || snapshot.rev > task.rev ||
      (snapshot.roundId !== undefined && snapshot.roundId !== activeRoundOf(task)?.id)) return undefined
    return snapshot
  }

  private persistCurrent(): void {
    void this.store.saveCurrent({
      version: 1,
      ...(this.currentTaskId === undefined
        ? {}
        : { current: { taskId: this.currentTaskId, at: this.currentTaskAt } }),
    })
  }

  /** 用户从任务列表点开某任务 = 进入该任务，之后的模型检索默认落在这里。 */
  async activate(id: string, workspace?: string, sessionId?: string): Promise<SearchTask> {
    const task = await this.get(id)
    await this.applyWorkspace(task, workspace)
    this.setCurrentTask(task.id, sessionId)
    return task
  }

  /** 记下任务最近一次所在的工作目录；只改变下载落点，不改变 rev。 */
  private async applyWorkspace(task: SearchTask, workspace?: string): Promise<void> {
    const next = normalizeWorkspace(workspace)
    if (next === undefined || next === task.workspace) return
    task.workspace = next
    await this.store.save(task)
  }

  /** 等待该任务当前这一轮结束；返回是否确实已空闲。 */
  async waitUntilIdle(id: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.runner.isRunning(id)) return true
    if (isAborted(signal)) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      await Promise.race([
        this.runner.wait(id),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs))
        }),
        ...(signal === undefined
          ? []
          : [
              new Promise<void>((resolve) => {
                onAbort = () => resolve()
                signal.addEventListener('abort', onAbort, { once: true })
              }),
            ]),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort)
      }
    }
    return !this.runner.isRunning(id)
  }

  async create(input: CreateTaskInput): Promise<SearchTask> {
    await this.ready
    if (input.plan !== undefined) {
      return await this.createFromPlan({
        plan: input.plan,
        ...(input.title === undefined ? {} : { title: input.title }),
        target: { kind: 'newTask' },
        runNow: input.runNow !== false,
        origin: input.origin,
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      })
    }
    const settings = getSettings()
    const conditions = this.readConditions(input, settings)
    const title = readTitle(input.title, conditions)
    const mode = input.fromTaskId !== undefined ? 'derived' : (input.planMode ?? 'manual')
    const plan = this.ensurePlanForNewTask(conditions, mode)
    const task = await this.insertNewTask({
      conditions,
      plan,
      title,
      origin: input.origin,
      ...(input.fromTaskId === undefined ? {} : { fromTaskId: input.fromTaskId }),
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    })

    if (input.runNow !== false) {
      void this.begin(task, 'new').catch((error: unknown) => {
        console.warn('[dsh-plugin-litsearch] 任务执行失败：', error)
      })
    }
    return task
  }

  /** 所有内部新建路径都把既有条件包装成标准方案，保证新任务必带 plan。 */
  ensurePlanForNewTask(conditions: TaskConditions, mode: 'manual' | 'derived' = 'manual'): SearchPlan {
    return planFromConditions(conditions, mode, { now: new Date() })
  }

  /** 统一创建入口：由方案生成条件、写入任务（或当前任务新轮草稿），再按需显式执行。 */
  async createFromPlan(input: CreateFromPlanInput): Promise<SearchTask> {
    await this.ready
    const plan = this.readPlan(input.plan)
    const conditions = this.conditionsForPlan(plan)
    if (input.target.kind === 'newTask') {
      const title = readTitle(input.title ?? plan.title, conditions)
      const task = await this.insertNewTask({
        conditions,
        plan,
        title,
        origin: input.origin,
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      })
      if (input.runNow) {
        void this.begin(task, 'new').catch((error: unknown) => {
          console.warn('[dsh-plugin-litsearch] 任务执行失败：', error)
        })
      }
      return task
    }
    return await this.savePlanDraft(input.target.taskId, plan, {
      rev: input.target.baseRev,
      ...(input.title === undefined ? {} : { title: input.title }),
      runNow: input.runNow,
      origin: input.origin,
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    })
  }

  /**
   * 把方案保存为当前任务的新轮草稿（旧轮结果保留可切换）。
   * 默认零检索请求；只有显式 `runNow: true` 才启动执行。
   */
  async savePlanDraft(
    taskId: string,
    planInput: unknown,
    opts: SavePlanDraftOptions,
  ): Promise<SearchTask> {
    const task = await this.get(taskId)
    if (this.isRunning(taskId)) {
      throw new SearchError('conflict', '任务正在运行，请等待完成或先取消')
    }
    if (opts.rev !== task.rev) {
      throw new SearchError('conflict', `任务已被更新（当前 rev=${task.rev}），请刷新后重试`)
    }
    const plan = this.readPlan(planInput)
    const conditions = this.conditionsForPlan(plan)
    const title = opts.title?.trim() ?? ''
    const planTitle = plan.title?.trim() ?? ''
    if (title !== '') task.title = title.slice(0, MAX_TITLE)
    // 未显式指定标题且当前任务名仍是检索式兜底时，采用方案自动生成的标题。
    else if (planTitle !== '' && task.title === readTitle(undefined, task.conditions)) {
      task.title = planTitle.slice(0, MAX_TITLE)
    }
    const origin = opts.origin ?? 'panel'
    const source = activeRoundOf(task)
    const executionOnly =
      source !== undefined &&
      searchConditionsFingerprint(source.conditions) === searchConditionsFingerprint(conditions)
    if (executionOnly && source !== undefined) {
      // 仅调整检索方式 / 上限 / 页数预算：原地更新当前轮，保留已有结果，便于同轮续取。
      task.conditions = cloneConditions(conditions)
      task.plan = plan
      source.conditions = cloneConditions(conditions)
      source.planSnapshot = clonePlan(plan)
      if (source.evidence !== undefined) {
        source.evidence.taskMaxPapers = conditions.collectionLimit ?? getSettings().taskMaxPapers
      }
    } else {
      if (source !== undefined) {
        createDraftRound(task, source, origin)
      } else {
        task.status = 'draft'
        task.error = undefined
        task.progress = undefined
        task.steps = undefined
        task.result = { papers: [], sources: [] }
        task.stats = {
          rawHits: 0,
          deduped: 0,
          perQuery: {},
          screening: countScreening(task.result.papers, task.states),
        }
        const round = startRound(task, origin, DEFAULT_TASK_MAX_ROUNDS)
        round.status = 'draft'
        applyRisImports(task)
        round.stats = roundStats(task)
      }
      task.conditions = cloneConditions(conditions)
      task.plan = plan
      const round = activeRoundOf(task)
      if (round !== undefined) {
        round.conditions = cloneConditions(conditions)
        round.planSnapshot = clonePlan(plan)
        round.status = 'draft'
      }
      task.status = 'draft'
    }
    const workspace = normalizeWorkspace(opts.workspace)
    if (workspace !== undefined) task.workspace = workspace
    task.rev += 1
    task.updatedAt = new Date().toISOString()
    await this.store.save(task)
    this.events.publish(toSummary(task))
    this.setCurrentTask(task.id)
    if (opts.runNow === true) {
      const resume =
        executionOnly &&
        conditions.collectionMode === 'continuous' &&
        source?.evidence !== undefined
      void this.begin(task, resume ? 'collect' : 'new').catch((error: unknown) => {
        console.warn('[dsh-plugin-litsearch] 任务执行失败：', error)
      })
    }
    return task
  }

  private readPlan(raw: unknown): SearchPlan {
    try {
      return normalizePlan(raw, { now: new Date() })
    } catch (error) {
      if (error instanceof PlanValidationError) throw new SearchError('bad_request', error.message)
      throw error
    }
  }

  private conditionsForPlan(plan: SearchPlan): TaskConditions {
    const settings = getSettings()
    let conditions: TaskConditions
    try {
      conditions = planToConditions(plan, {
        now: new Date(),
        base: {
          pageSize: settings.defaultPageSize,
          sort: settings.defaultSort,
        },
      })
    } catch (error) {
      if (error instanceof PlanValidationError) throw new SearchError('bad_request', error.message)
      throw error
    }
    if (!conditions.queries.some((query) => query.enabled && query.text.trim() !== '')) {
      throw new SearchError('bad_request', '请至少启用一条非空检索式')
    }
    return conditions
  }

  private async insertNewTask(input: {
    conditions: TaskConditions
    plan: SearchPlan
    title: string
    origin: TaskOrigin
    fromTaskId?: string
    workspace?: string
  }): Promise<SearchTask> {
    const inherited =
      input.fromTaskId === undefined ? undefined : await this.get(input.fromTaskId)
    const workspace = normalizeWorkspace(input.workspace)
    const now = new Date().toISOString()
    const task: SearchTask = {
      id: `t${Date.now().toString(36)}${randomUUID().slice(0, 6)}`,
      title: input.title,
      conditions: input.conditions,
      plan: input.plan,
      status: 'draft',
      origin: input.origin,
      rev: 1,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      notes: '',
      groups: [],
      stats: {
        perQuery: {},
        rawHits: 0,
        deduped: 0,
        screening: { unread: 0, read: 0, included: 0, excluded: 0 },
      },
      result: { papers: [], sources: [] },
      rounds: [],
      states: inherited === undefined ? {} : inheritStates(inherited),
      ...(workspace === undefined ? {} : { workspace }),
      ...(input.fromTaskId === undefined ? {} : { fromTaskId: input.fromTaskId }),
    }
    this.store.put(task)
    await this.store.save(task)
    // 新建的任务就是「当前任务」：后续检索默认在它里面加轮次。
    this.setCurrentTask(task.id)
    this.events.publish(toSummary(task))
    return task
  }

  async update(id: string, patch: TaskPatch, expectedRev?: number): Promise<SearchTask> {
    const task = await this.get(id)
    if (expectedRev !== undefined && expectedRev !== task.rev) {
      throw new SearchError('conflict', `任务已被更新（当前 rev=${task.rev}），请刷新后重试`)
    }
    if (this.isRunning(id)) {
      throw new SearchError('conflict', '任务正在运行，请等待完成或先取消')
    }

    if (patch.title !== undefined) {
      const title = patch.title.trim()
      if (title === '') throw new SearchError('bad_request', '任务标题不能为空')
      task.title = title.slice(0, MAX_TITLE)
    }
    if (patch.notes !== undefined) task.notes = patch.notes
    if (patch.pinned !== undefined) task.pinned = patch.pinned
    if (patch.groups !== undefined) {
      const groups = normalizeGroups(patch.groups) ?? []
      task.groups = groups
      // 删除分组后，原来归入它的论文回到未分组，而不是指向不存在的 id。
      const ids = new Set(groups.map((group) => group.id))
      for (const state of Object.values(task.states)) {
        if (state.groupId !== undefined && !ids.has(state.groupId)) delete state.groupId
      }
    }
    if (patch.conditions !== undefined) {
      const rawPatch = patch.conditions
      const execTouched =
        rawPatch.collectionMode !== undefined ||
        rawPatch.collectionLimit !== undefined ||
        rawPatch.pageBudget !== undefined
      task.conditions = mergeConditions(task.conditions, rawPatch)
      // 旧任务没有方案时补一份派生方案；已有方案保留，由详情 stale 提示条件已手工修改。
      if (task.plan === undefined) {
        task.plan = planFromConditions(task.conditions, 'derived', { now: new Date() })
      } else if (execTouched) {
        // 执行设置由条件编辑器直接修改时同步回方案，避免方案被误判为 stale。
        task.plan = {
          ...task.plan,
          ...(rawPatch.collectionMode === undefined ? {} : { collectionMode: rawPatch.collectionMode }),
          ...(rawPatch.collectionLimit === undefined ? {} : { collectionLimit: rawPatch.collectionLimit }),
          ...(rawPatch.pageBudget === undefined ? {} : { pageBudget: rawPatch.pageBudget }),
          updatedAt: new Date().toISOString(),
        }
      }
      const round = activeRoundOf(task)
      if (round !== undefined) {
        if (round.status === 'draft') round.conditions = cloneConditions(task.conditions)
        else if (execTouched) {
          round.conditions = {
            ...round.conditions,
            ...(rawPatch.collectionMode === undefined ? {} : { collectionMode: rawPatch.collectionMode }),
            ...(rawPatch.collectionLimit === undefined ? {} : { collectionLimit: rawPatch.collectionLimit }),
            ...(rawPatch.pageBudget === undefined ? {} : { pageBudget: rawPatch.pageBudget }),
          }
        }
        if (execTouched && round.evidence !== undefined) {
          round.evidence.taskMaxPapers =
            task.conditions.collectionLimit ?? getSettings().taskMaxPapers
        }
      }
    }

    task.rev += 1
    task.updatedAt = new Date().toISOString()
    await this.store.save(task)
    this.events.publish(toSummary(task))
    return task
  }

  async remove(id: string): Promise<void> {
    const task = await this.get(id)
    // 先等这一轮收尾（finally 里还会落一次盘），再删文件，避免任务被写回。
    if (this.runner.cancel(task.id)) await this.runner.wait(task.id)
    await this.store.remove(task.id)
    // 模型工具导出到 <storage>/out/<taskId>/ 的文件随任务一起清掉。
    await rm(join(this.store.root, 'out', task.id), { recursive: true, force: true })
    await this.batchService.removeTask(task.id)
    await this.reportStore.removeTask(task.id)
    this.events.remove(task.id)
    this.transfers.remove(task.id)
    for (const [key, value] of this.views) {
      if (value.taskId === task.id) this.views.delete(key)
    }
    if (this.currentTaskId !== task.id) return
    this.currentTaskId = undefined
    this.bootstrapCurrentTask()
  }

  /**
   * 启动执行：new 开新轮，current 重跑当前轮，more 继续取页；结束后返回最新任务。
   *
   * 任务已缓存时同步登记运行态，调用方紧接着调 `waitUntilIdle` 也不会误判为空闲。
   */
  run(
    id: string,
    mode: 'new' | 'more' | 'current' | 'collect' = 'new',
    origin: TaskOrigin = 'panel',
    workspace?: string,
  ): Promise<SearchTask> {
    const cached = this.store.cached(id)
    if (cached !== undefined) {
      try {
        return this.begin(cached, mode, origin, workspace)
      } catch (error) {
        return Promise.reject(error)
      }
    }
    return this.get(id).then((task) => this.begin(task, mode, origin, workspace))
  }

  /**
   * 在同一任务内开新一轮：全量替换检索条件后执行，**不新建任务、不新开 tab**。
   *
   * 与 `update` 的增量 patch 不同，这里按 CreateTaskInput 重算条件，缺省项回落到
   * 当前设置而不是沿用旧值，保证「提交完整新条件」的语义明确。
   */
  async rerun(id: string, input: CreateTaskInput, origin: TaskOrigin): Promise<SearchTask> {
    const task = await this.get(id)
    if (this.isRunning(id)) {
      throw new SearchError('conflict', '任务正在运行，请等待当前轮次结束')
    }
    const nextTitle = input.title?.trim() ?? ''
    if (nextTitle !== '') task.title = nextTitle.slice(0, MAX_TITLE)
    const conditions = this.readConditions(input, getSettings())
    task.conditions = conditions
    if (task.plan === undefined) {
      task.plan = planFromConditions(conditions, 'derived', { now: new Date() })
    }
    const workspace = normalizeWorkspace(input.workspace)
    if (workspace !== undefined) task.workspace = workspace
    task.rev += 1
    task.updatedAt = new Date().toISOString()
    await this.store.save(task)
    this.events.publish(toSummary(task))
    this.setCurrentTask(task.id)
    return this.begin(task, 'new', origin)
  }

  async validateRun(id: string, mode: 'new' | 'more' | 'current' | 'collect'): Promise<void> {
    const task = await this.get(id)
    if (this.isRunning(id)) throw new SearchError('conflict', '任务正在运行')
    if (mode === 'collect') {
      const round = activeRoundOf(task)
      if (!round?.evidence || !sameConditions(round, task)) throw new SearchError('conflict', '检索条件已变更，请先执行当前条件再续取')
    }
  }

  async cancel(id: string): Promise<SearchTask> {
    const task = await this.get(id)
    if (!this.runner.cancel(id)) throw new SearchError('conflict', '任务未在运行')
    return task
  }

  async results(id: string, filter: ResultsFilter = {}): Promise<ResultsPage> {
    const task = await this.get(id)
    const limit = clampInt(filter.limit ?? task.conditions.pageSize, 1, MAX_PAGE_LIMIT)
    const offset = clampInt(filter.offset ?? 0, 0, Number.MAX_SAFE_INTEGER)
    const filtered = filterPapers(task, await this.withBaseFilter(task, filter))
    let papers: Paper[]
    let order: ResultsPage['order']
    if (filter.recommendationBatchId !== undefined) {
      const batch = (task.recommendations ?? []).find((item) => item.id === filter.recommendationBatchId)
      if (batch === undefined) throw new SearchError('not_found', '推荐批次不存在或已被清理')
      papers = applyBatchOrder(filtered, batch)
      order = {
        batchId: batch.id,
        rankingId: batch.rankingSnapshotId,
        orderHash: orderHash(batch.roundId, batch.orderedPaperIds),
      }
    } else if (filter.rankingId !== undefined) {
      const snapshot = (task.rankings ?? []).find((item) => item.id === filter.rankingId)
      if (snapshot === undefined) throw new SearchError('not_found', '排序快照不存在或已被清理')
      papers = applyRankingSort(filtered, snapshot)
      order = { rankingId: snapshot.id, orderHash: rankOrderHash(snapshot.roundId, snapshot) }
    } else {
      sortPapers(filtered, filter.sort ?? task.conditions.sort)
      papers = filtered
    }

    return {
      taskId: task.id,
      rev: task.rev,
      total: papers.length,
      offset,
      limit,
      ...(order === undefined ? {} : { order }),
      // 旧任务的结果未落盘相关性；返回时按当前方案词表现算补齐，不影响存储。
      papers: papers.slice(offset, offset + limit).map((paper) => {
        const relevance = relevanceFromPlan(paper, task.plan)
        const merged = relevance === paper.relevance || relevance === undefined ? paper : { ...paper, relevance }
        return { ...merged, fullText: deriveFullTextStatus(merged, task.states[paper.paperId]) }
      }),
    }
  }

  async stats(
    id: string,
    filter: PaperFilter = {},
    scope: 'task' | 'filtered' = 'task',
  ): Promise<TaskStatsReport> {
    const task = await this.get(id)
    const base = await this.baseInfo(task)
    const resolved = base === undefined ? filter : await this.withBaseFilter(task, filter)
    return computeStats(task, resolved, scope, base)
  }

  /** 写入筛读 / 分组；返回新的 rev 与命中条数。 */
  async savePaperTranslation(id: string, paperId: string, input: SavePaperTranslation): Promise<PaperTranslation> {
    const task = await this.get(id)
    await this.store.checkpoint(task, (draft) => {
      if (input.roundId !== undefined && activeRoundOf(draft)?.id !== input.roundId) {
        throw new SearchError('conflict', '当前检索轮次已切换，请在当前轮次重新操作')
      }
      saveTranslation(draft, resolvePaperId(draft, paperId), input)
    })
    this.events.publish(toSummary(task))
    return {
      translatedTitle: input.translatedTitle,
      translatedAbstract: input.translatedAbstract,
      showTranslation: input.showTranslation,
    }
  }

  async annotate(
    id: string,
    inputs: readonly AnnotationInput[],
    expectedRev?: number,
  ): Promise<AnnotationResult> {
    const task = await this.get(id)
    if (expectedRev !== undefined && expectedRev !== task.rev) {
      throw new SearchError('conflict', `任务已被更新（当前 rev=${task.rev}），请刷新后重试`)
    }
    const outcome = applyAnnotations(task, inputs.map(input => ({ ...input, paperId:resolvePaperId(task,input.paperId.trim()) })))
    task.states = outcome.states
    task.stats.screening = countScreening(task.result.papers, task.states)
    task.rev += 1
    task.updatedAt = new Date().toISOString()
    await this.store.save(task)
    this.events.publish(toSummary(task))
    return { taskId: task.id, rev: task.rev, updated: outcome.updated }
  }

  async compare(id: string, withTaskId: string): Promise<CompareResult> {
    if (withTaskId.trim() === '') throw new SearchError('bad_request', '缺少对比任务 id')
    if (withTaskId === id) throw new SearchError('bad_request', '不能与自身对比')
    const task = await this.get(id)
    const base = await this.get(withTaskId)
    return compareTasks(task, base)
  }

  /** 生成导出内容；`paperIds` 为空表示按当前筛选导出全部。 */
  async export(
    id: string,
    format: ExportFormat,
    filter: PaperFilter = {},
    paperIds?: readonly string[],
  ): Promise<ExportFile> {
    if (format === 'missing-csv' || format === 'missing-md') {
      const report = await this.missingReport(id)
      return this.exportMissingReport(id, report.id, format)
    }
    const task = await this.get(id)
    const resolved = await this.withBaseFilter(task, filter)
    let papers = filterPapers(task, resolved)
    if (paperIds !== undefined && paperIds.length > 0) {
      const wanted = new Set(paperIds)
      papers = papers.filter((paper) => wanted.has(paper.paperId))
    }
    const base = task.fromTaskId === undefined ? undefined : await this.tryGet(task.fromTaskId)
    const context: ExportContext = { task, papers, generatedAt: new Date() }
    if (base !== undefined) context.base = base
    return buildExport(context, format)
  }

  /** 把导出内容写到 `<storage>/out/<taskId>/`，供模型工具返回落盘路径。 */
  async exportToDisk(
    id: string,
    format: ExportFormat,
    filter: PaperFilter = {},
    paperIds?: readonly string[],
    batchId?: string,
  ): Promise<{ path: string; file: ExportFile; count: number }> {
    const task = await this.get(id)
    if (format === 'missing-csv' || format === 'missing-md') {
      const report = await this.missingReport(id, batchId === undefined ? { scope: 'task' } : { batchId })
      const file = await this.exportMissingReport(id, report.id, format)
      const dir = join(this.store.root, 'out', task.id)
      await mkdir(dir, { recursive: true })
      const path = join(dir, file.filename)
      await writeFile(path, file.content, 'utf8')
      return { path, file, count: report.denominator }
    }
    const file = await this.export(id, format, filter, paperIds)
    const dir = join(this.store.root, 'out', task.id)
    await mkdir(dir, { recursive: true })
    const path = join(dir, file.filename)
    await writeFile(path, file.content, 'utf8')
    let papers = filterPapers(task, await this.withBaseFilter(task, filter))
    if (paperIds !== undefined && paperIds.length > 0) {
      const wanted = new Set(paperIds)
      papers = papers.filter((paper) => wanted.has(paper.paperId))
    }
    return { path, file, count: papers.length }
  }

  async searchReport(id: string, roundId?: string): Promise<string> {
    const task = await this.get(id)
    const round = roundId ? task.rounds.find((r) => r.id === roundId) : activeRoundOf(task)
    if (roundId && !round) throw new SearchError('not_found', '轮次不存在')
    return renderSearchReport(task, round, this.coverageCapability(task))
  }

  /** C01：来源覆盖能力摘要；带任务 / 采集方式时附限制判断。 */
  coverageCapability(task?: SearchTask, fact?: import('../../search/coverage.js').CoverageTaskFact) {
    return coverageCapabilityFor(task, fact)
  }

  // ---- B01：语义排序快照 ----------------------------------------------------

  async listRankings(id: string): Promise<RankingListResult> {
    const task = await this.get(id)
    const current = this.rankJobs.get(id)?.job
    return {
      jobs: current === undefined ? [] : [{ ...current }],
      rankings: (task.rankings ?? []).map(toRankingMeta),
    }
  }

  async cancelRanking(id: string): Promise<{ canceled: boolean }> {
    const entry = this.rankJobs.get(id)
    if (entry === undefined || entry.job.status !== 'running') return { canceled: false }
    entry.job.status = 'canceled'
    entry.controller.abort()
    return { canceled: true }
  }

  private abortRankingJob(id: string): void {
    const entry = this.rankJobs.get(id)
    if (entry === undefined || entry.job.status !== 'running') return
    entry.job.status = 'canceled'
    entry.controller.abort()
  }

  /** 按 scope 取候选（保持任务结果的 RRF 原序）。 */
  private resolveRankCandidates(task: SearchTask, scope: RankScope): Paper[] {
    if (scope.kind === 'task') return [...task.result.papers]
    if (scope.kind === 'filter') return filterPapers(task, toPaperFilter(scope.filter ?? {}))
    if (scope.kind === 'selected') {
      const wanted = new Set((scope.paperIds ?? []).filter((item): item is string => typeof item === 'string'))
      return task.result.papers.filter((paper) => wanted.has(paper.paperId))
    }
    throw new SearchError('bad_request', '排序范围无效')
  }

  async startRanking(id: string, input: RankingStartInput): Promise<{ jobId: string }> {
    const task = await this.get(id)
    if (this.isRunning(id)) throw new SearchError('conflict', '本轮检索尚未结束')
    const existing = this.rankJobs.get(id)
    if (existing?.job.status === 'running') throw new SearchError('conflict', '已有评估在进行')
    const question = normalizeQuestion(typeof input.question === 'string' ? input.question : '')
    if (question === '') throw new SearchError('bad_request', '请填写研究目标')
    if (Array.from(question).length > RANK_MAX_QUESTION_CHARS) {
      throw new SearchError('bad_request', `研究目标过长（上限 ${RANK_MAX_QUESTION_CHARS} 字）`)
    }
    if (input.count !== undefined && (!Number.isInteger(input.count) || input.count < 1 || input.count > RANK_MAX_COUNT)) {
      throw new SearchError('bad_request', `评估篇数必须是 1..${RANK_MAX_COUNT} 的整数`)
    }
    if (input.scope === null || typeof input.scope !== 'object' || !['task', 'filter', 'selected'].includes(input.scope.kind)) {
      throw new SearchError('bad_request', '排序范围无效')
    }
    const candidates = this.resolveRankCandidates(task, input.scope)
    if (candidates.length === 0) throw new SearchError('bad_request', '当前范围没有可评估的论文')
    const requestedCount = Math.min(input.count ?? RANK_DEFAULT_COUNT, candidates.length, RANK_MAX_COUNT)
    const evaluatedCandidates = candidates.slice(0, requestedCount)
    const papersById = new Map(evaluatedCandidates.map((paper) => [paper.paperId, paper]))
    const items: RankItem[] = evaluatedCandidates.map((paper, index) => {
      const sufficient = paper.abstract.trim() !== ''
      return {
        paperId: paper.paperId,
        state: sufficient ? 'evaluated' : 'insufficient',
        score: null,
        originalIndex: index,
        textFingerprint: textFingerprint(`${paper.title}\n${paper.abstract}`),
      }
    })
    const evaluables = evaluatedCandidates.filter((paper) => paper.abstract.trim() !== '')
    const batches: Paper[][] = []
    for (let index = 0; index < evaluables.length; index += RANK_BATCH_SIZE) {
      batches.push(evaluables.slice(index, index + RANK_BATCH_SIZE))
    }
    const insufficientCount = items.filter((item) => item.state === 'insufficient').length
    const roundId = activeRoundOf(task)?.id ?? ''
    const jobId = `rj_${Date.now()}_${randomUUID().slice(0, 6)}`
    const controller = new AbortController()
    const job: RankJob = {
      jobId,
      status: 'running',
      totalBatches: batches.length,
      doneBatches: 0,
      evaluated: insufficientCount,
      insufficient: insufficientCount,
      failed: 0,
      startedAt: new Date().toISOString(),
    }
    const entry = { job, controller, roundId }
    this.rankJobs.set(id, entry)
    const candidatesHash = candidateFingerprint(candidates.map((paper) => paper.paperId))
    void this.runRankingJob(task.id, entry, input, {
      question,
      scope: input.scope,
      requestedCount,
      roundId,
      candidatesHash,
      items,
      batches,
      papersById,
      scopeSize: candidates.length,
    }).catch((error: unknown) => {
      console.warn('[dsh-plugin-litsearch] 评估任务异常：', error)
      if (entry.job.status === 'running') {
        entry.job.status = 'failed'
        entry.job.error = error instanceof Error ? error.message : String(error)
      }
    })
    return { jobId }
  }

  private async runRankingJob(
    taskId: string,
    entry: { job: RankJob; controller: AbortController; roundId: string },
    input: RankingStartInput,
    plan: {
      question: string
      scope: RankScope
      requestedCount: number
      roundId: string
      candidatesHash: string
      items: RankItem[]
      batches: Paper[][]
      papersById: Map<string, Paper>
      scopeSize: number
    },
  ): Promise<void> {
    const { job, controller, roundId } = entry
    const items = plan.items.map((item) => ({ ...item }))
    const byPaperId = new Map(items.map((item) => [item.paperId, item]))
    let model: { provider: string; model: string } | undefined
    let lastError: string | undefined
    for (const batch of plan.batches) {
      if (controller.signal.aborted || job.status === 'canceled') return
      const task = await this.tryGet(taskId)
      if (task === undefined || (activeRoundOf(task)?.id ?? '') !== roundId) {
        job.status = 'canceled'
        controller.abort()
        return
      }
      if (this.rankService === undefined) {
        lastError = '模型不可用：宿主没有可用的模型服务'
        for (const paper of batch) {
          const item = byPaperId.get(paper.paperId)
          if (item !== undefined) { item.state = 'failed'; item.score = null }
        }
        job.failed += batch.length
        job.evaluated += batch.length
        job.doneBatches += 1
        continue
      }
      try {
        const result = await this.rankService.evaluateBatch(
          plan.question,
          batch.map((paper) => ({ paperId: paper.paperId, title: paper.title, abstract: paper.abstract })),
          {
            signal: controller.signal,
            ...(input.basis === undefined ? {} : { context: buildBasisContext(input.basis, plan.papersById) }),
          },
        )
        if (controller.signal.aborted || (job.status as string) === 'canceled') return
        model = result.model
        for (const paper of batch) {
          const item = byPaperId.get(paper.paperId)
          if (item === undefined) continue
          const scored = result.items.find((row) => row.paperId === paper.paperId)
          if (scored === undefined) {
            item.state = 'failed'
            item.score = null
          } else {
            item.state = 'evaluated'
            item.score = scored.score
            if (scored.verdict !== undefined) item.verdict = scored.verdict
            else delete item.verdict
          }
        }
      } catch (error) {
        if (controller.signal.aborted || (job.status as string) === 'canceled' || (error instanceof Error && error.name === 'AbortError')) return
        lastError = error instanceof Error ? error.message : String(error)
        for (const paper of batch) {
          const item = byPaperId.get(paper.paperId)
          if (item !== undefined) {
            item.state = 'failed'
            item.score = null
          }
        }
      }
      const failedInBatch = batch.filter((paper) => byPaperId.get(paper.paperId)?.state === 'failed').length
      job.failed += failedInBatch
      job.evaluated += batch.length
      job.doneBatches += 1
    }
    if (controller.signal.aborted || job.status === 'canceled') return
    const task = await this.tryGet(taskId)
    if (task === undefined || (activeRoundOf(task)?.id ?? '') !== roundId) {
      job.status = 'canceled'
      return
    }
    const sortedItems = buildRankOrder({ items })
    const sufficient = sortedItems.filter((item) => item.state === 'evaluated').length
    const failed = sortedItems.filter((item) => item.state === 'failed').length
    const insufficient = sortedItems.filter((item) => item.state === 'insufficient').length
    const counts: RankingCounts = {
      scope: plan.scopeSize,
      evaluated: items.length,
      sufficient,
      insufficient,
      failed,
      unevaluated: Math.max(0, task.result.papers.length - items.length),
    }
    const createdAt = new Date().toISOString()
    const snapshotId = `rk_${Date.now()}_${randomUUID().slice(0, 6)}`
    const snapshot: RankingSnapshot = {
      id: snapshotId,
      taskId,
      roundId,
      createdAt,
      question: plan.question,
      scope: plan.scope,
      requestedCount: plan.requestedCount,
      candidatesHash: plan.candidatesHash,
      model: model ?? { provider: '', model: '' },
      promptVersion: RANK_PROMPT_VERSION,
      counts,
      items: sortedItems,
    }
    let newBatch: RecommendationBatch | undefined
    if (input.batch !== undefined) {
      const topN = clampTopN(input.batch.topN, sortedItems.length)
      newBatch = {
        id: `rb_${Date.now()}_${randomUUID().slice(0, 6)}`,
        taskId,
        roundId,
        rankingSnapshotId: snapshotId,
        createdAt,
        topN,
        orderedPaperIds: buildBatchOrder(snapshot, topN),
        feedback: {},
        ...(input.basis === undefined ? {} : { basis: input.basis }),
        ...(model === undefined ? {} : { model }),
      }
    }
    try {
      await this.store.checkpoint(task, (draft) => {
        if ((activeRoundOf(draft)?.id ?? '') !== roundId) return false
        draft.rankings = [...(draft.rankings ?? []), snapshot].slice(-RANK_MAX_SNAPSHOTS)
        if (newBatch !== undefined) {
          draft.recommendations = [...(draft.recommendations ?? []), newBatch].slice(-RANK_MAX_BATCHES)
        }
      })
    } catch (error) {
      job.status = 'failed'
      job.error = error instanceof Error ? error.message : String(error)
      return
    }
    if (this.rankJobs.get(taskId) !== entry) return
    job.status = 'done'
    job.rankingId = snapshotId
    if (newBatch !== undefined) job.batchId = newBatch.id
    job.evaluated = counts.evaluated
    job.insufficient = counts.insufficient
    job.failed = counts.failed
    if (lastError !== undefined && sufficient === 0 && failed > 0) job.error = lastError
    this.events.publish(toSummary(task))
  }

  async getRanking(id: string, rankId: string): Promise<RankingSnapshot> {
    const task = await this.get(id)
    const snapshot = (task.rankings ?? []).find((item) => item.id === rankId)
    if (snapshot === undefined) throw new SearchError('not_found', '排序快照不存在或已被清理')
    const clone = structuredClone(snapshot)
    const byId = new Map(task.result.papers.map((paper) => [paper.paperId, paper]))
    if (clone.reasonCards !== undefined) {
      for (const [paperId, card] of Object.entries(clone.reasonCards)) {
        const paper = byId.get(paperId)
        card.stale = paper === undefined ? true : reasonIsStale(card, materialOf(paper))
      }
    }
    return clone
  }

  async explainPaper(
    id: string,
    rankId: string,
    paperId: string,
    opts: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<ReasonCardResult> {
    const task = await this.get(id)
    const snapshot = (task.rankings ?? []).find((item) => item.id === rankId)
    if (snapshot === undefined) throw new SearchError('not_found', '排序快照不存在或已被清理')
    if (!snapshot.items.some((item) => item.paperId === paperId)) {
      throw new SearchError('not_found', '该论文不在排序快照中')
    }
    const paper = task.result.papers.find((item) => item.paperId === paperId)
    if (paper === undefined) throw new SearchError('not_found', '任务里没有这篇文献')
    const material = materialOf(paper)
    const existing = snapshot.reasonCards?.[paperId]
    if (existing !== undefined && opts.force !== true && !reasonIsStale(existing, material)) {
      return { ...structuredClone(existing), stale: false }
    }
    if (this.rankService === undefined) {
      throw new SearchError('upstream_error', '模型不可用：宿主没有可用的模型服务')
    }
    const basis = paper.abstract.trim() === '' ? 'title' : 'abstract'
    const outcome = await this.rankService.explainPaper(
      snapshot.question,
      { paperId, title: paper.title, abstract: paper.abstract },
      { ...(opts.signal === undefined ? {} : { signal: opts.signal }), basis },
    )
    const card: ReasonCard = {
      rankingId: rankId,
      paperId,
      createdAt: new Date().toISOString(),
      model: outcome.model,
      material,
      basis: outcome.basis,
      entries: outcome.entries,
    }
    await this.store.checkpoint(task, (draft) => {
      const target = (draft.rankings ?? []).find((item) => item.id === rankId)
      if (target === undefined) throw new SearchError('not_found', '排序快照不存在或已被清理')
      target.reasonCards = { ...(target.reasonCards ?? {}), [paperId]: card }
    })
    this.events.publish(toSummary(task))
    return { ...card, stale: false }
  }

  // ---- B04：推荐批次、反馈与分组 ----------------------------------------------

  async createBatch(id: string, input: { rankingId: string; topN?: number }): Promise<RecommendationBatch> {
    const task = await this.get(id)
    const snapshot = (task.rankings ?? []).find((item) => item.id === input.rankingId)
    if (snapshot === undefined) throw new SearchError('not_found', '排序快照不存在或已被清理')
    const currentRound = activeRoundOf(task)?.id ?? ''
    if (snapshot.roundId !== currentRound) {
      throw new SearchError('conflict', '排序快照属于旧轮次，请在当前轮次重新评估')
    }
    const count = snapshot.items.length
    if (count === 0) throw new SearchError('bad_request', '排序快照没有可推荐的论文')
    const topN = clampTopN(input.topN, count)
    const batch: RecommendationBatch = {
      id: `rb_${Date.now()}_${randomUUID().slice(0, 6)}`,
      taskId: id,
      roundId: snapshot.roundId,
      rankingSnapshotId: snapshot.id,
      createdAt: new Date().toISOString(),
      topN,
      orderedPaperIds: buildBatchOrder(snapshot, topN),
      feedback: {},
      model: snapshot.model,
    }
    await this.store.checkpoint(task, (draft) => {
      draft.recommendations = [...(draft.recommendations ?? []), batch].slice(-RANK_MAX_BATCHES)
    })
    this.events.publish(toSummary(task))
    return batch
  }

  async listRecommendations(id: string): Promise<{ batches: RecommendationBatch[]; metas: ReturnType<typeof toRecommendationMeta>[] }> {
    const task = await this.get(id)
    const batches = (task.recommendations ?? []).map((batch) => structuredClone(batch))
    return { batches, metas: (task.recommendations ?? []).map(toRecommendationMeta) }
  }

  async getBatch(id: string, batchId: string): Promise<RecommendationBatch> {
    const task = await this.get(id)
    const batch = (task.recommendations ?? []).find((item) => item.id === batchId)
    if (batch === undefined) throw new SearchError('not_found', '推荐批次不存在或已被清理')
    return structuredClone(batch)
  }

  async setFeedback(
    id: string,
    batchId: string,
    paperId: string,
    verdict: FeedbackVerdict | null,
  ): Promise<{ rev: number; batch: RecommendationBatch }> {
    const task = await this.get(id)
    const exists = (task.recommendations ?? []).find((item) => item.id === batchId)
    if (exists === undefined) throw new SearchError('not_found', '推荐批次不存在或已被清理')
    if (!exists.orderedPaperIds.includes(paperId)) {
      throw new SearchError('bad_request', '该论文不在当前推荐批次中')
    }
    if (verdict !== null && verdict !== 'aligned' && verdict !== 'offTopic') {
      throw new SearchError('bad_request', '反馈只能是 aligned / offTopic / null')
    }
    await this.store.checkpoint(task, (draft) => {
      const batch = (draft.recommendations ?? []).find((item) => item.id === batchId)
      if (batch === undefined) throw new SearchError('not_found', '推荐批次不存在或已被清理')
      const feedback = { ...batch.feedback }
      if (verdict === null) delete feedback[paperId]
      else feedback[paperId] = { paperId, verdict, at: new Date().toISOString() }
      batch.feedback = feedback
    })
    this.events.publish(toSummary(task))
    const updated = (task.recommendations ?? []).find((item) => item.id === batchId)
    if (updated === undefined) throw new SearchError('not_found', '推荐批次不存在或已被清理')
    return { rev: task.rev, batch: structuredClone(updated) }
  }

  async regenerateBatch(
    id: string,
    batchId: string,
    input: { count?: number; topN?: number } = {},
  ): Promise<{ jobId: string }> {
    const task = await this.get(id)
    const batch = (task.recommendations ?? []).find((item) => item.id === batchId)
    if (batch === undefined) throw new SearchError('not_found', '推荐批次不存在或已被清理')
    const snapshot = (task.rankings ?? []).find((item) => item.id === batch.rankingSnapshotId)
    if (snapshot === undefined) throw new SearchError('not_found', '排序快照不存在或已被清理')
    const aligned: string[] = []
    const offTopic: string[] = []
    for (const entry of Object.values(batch.feedback)) {
      if (entry.verdict === 'aligned') aligned.push(entry.paperId)
      else if (entry.verdict === 'offTopic') offTopic.push(entry.paperId)
    }
    return this.startRanking(id, {
      question: snapshot.question,
      scope: snapshot.scope,
      count: input.count ?? snapshot.requestedCount,
      basis: { fromBatchId: batch.id, aligned, offTopic },
      batch: { topN: input.topN ?? batch.topN, fromBatchId: batch.id },
    })
  }

  async groupFromBatch(
    id: string,
    batchId: string,
    input: RecommendationGroupInput,
  ): Promise<{ groupId: string; updated: number }> {
    const task = await this.get(id)
    const batch = (task.recommendations ?? []).find((item) => item.id === batchId)
    if (batch === undefined) throw new SearchError('not_found', '推荐批次不存在或已被清理')
    const name = (input.groupName ?? '').trim().slice(0, 60)
    if (name === '') throw new SearchError('bad_request', '请填写分组名称')
    let paperIds: string[]
    if (input.scope === 'topN') {
      paperIds = batch.orderedPaperIds.slice(0, batch.topN)
    } else if (input.scope === 'page') {
      const pageSize = clampInt(input.pageSize ?? 20, 1, 200)
      const pageIndex = clampInt(input.pageIndex ?? 0, 0, Number.MAX_SAFE_INTEGER)
      paperIds = batch.orderedPaperIds.slice(pageIndex * pageSize, pageIndex * pageSize + pageSize)
    } else if (input.scope === 'selected') {
      const wanted = new Set((input.paperIds ?? []).filter((item): item is string => typeof item === 'string'))
      const known = new Set(batch.orderedPaperIds)
      const invalid = [...wanted].filter((item) => !known.has(item))
      if (invalid.length > 0) throw new SearchError('conflict', '所选文献不在当前推荐批次中，请刷新后重试')
      paperIds = batch.orderedPaperIds.filter((item) => wanted.has(item))
    } else {
      throw new SearchError('bad_request', '分组范围无效')
    }
    if (paperIds.length === 0) throw new SearchError('bad_request', '没有可加入分组的文献')
    const existing = task.groups.find((group) => group.name.trim() === name)
    const groupId = existing?.id ?? `g_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`
    let updated = 0
    await this.store.checkpoint(task, (draft) => {
      if (existing === undefined && !draft.groups.some((group) => group.id === groupId)) {
        draft.groups.push({ id: groupId, name, order: draft.groups.length })
      }
      let states = draft.states
      for (let index = 0; index < paperIds.length; index += 50) {
        const chunk = paperIds.slice(index, index + 50)
        const outcome = applyAnnotations(
          { ...draft, states },
          chunk.map((paperId) => ({ paperId, groupId })),
        )
        states = outcome.states
        updated += outcome.updated
      }
      draft.states = states
    })
    this.events.publish(toSummary(task))
    return { groupId, updated }
  }

  /** 视图快照的排序 / 批次一致性校验；返回是否仍有效与失败原因。 */
  async checkViewOrder(snapshot: ViewSnapshot): Promise<{ ok: true } | { ok: false; reason: string }> {
    const task = await this.tryGet(snapshot.taskId)
    if (task === undefined) return { ok: false, reason: '任务不存在' }
    const currentRound = activeRoundOf(task)?.id ?? ''
    if (snapshot.recommendationBatchId !== undefined) {
      const batch = (task.recommendations ?? []).find((item) => item.id === snapshot.recommendationBatchId)
      if (batch === undefined) return { ok: false, reason: '推荐批次不存在或已被清理' }
      if (snapshot.roundId !== undefined && snapshot.roundId !== batch.roundId) return { ok: false, reason: '推荐批次属于其他轮次' }
      if (batch.roundId !== currentRound) return { ok: false, reason: '推荐批次属于旧轮次' }
      const expected = orderHash(batch.roundId, batch.orderedPaperIds)
      if (snapshot.orderHash !== undefined && snapshot.orderHash !== expected) {
        return { ok: false, reason: '推荐批次顺序已变化' }
      }
      if (snapshot.orderHash === undefined && snapshot.pagePaperIds.length > 0) {
        return { ok: false, reason: '缺少视图顺序指纹' }
      }
    }
    if (snapshot.rankingSnapshotId !== undefined) {
      const ranking = (task.rankings ?? []).find((item) => item.id === snapshot.rankingSnapshotId)
      if (ranking === undefined) return { ok: false, reason: '排序快照不存在或已被清理' }
      if (ranking.roundId !== currentRound) return { ok: false, reason: '排序快照属于旧轮次' }
      const expected = rankOrderHash(ranking.roundId, ranking)
      if (snapshot.orderHash !== undefined && snapshot.orderHash !== expected) {
        return { ok: false, reason: '排序顺序已变化' }
      }
    }
    return { ok: true }
  }

  /** 读取视图快照并校验排序 / 批次一致性；失效时返回 undefined 并清理。 */
  async resolveViewSnapshot(
    sessionId: string | undefined,
    taskId: string,
  ): Promise<{ snapshot?: ViewSnapshot; problem?: 'missing' | 'stale' }> {
    const snapshot = await this.getViewSnapshot(sessionId, taskId)
    if (snapshot === undefined) return { problem: 'missing' }
    const check = await this.checkViewOrder(snapshot)
    if (check.ok) return { snapshot }
    if (sessionId !== undefined) this.views.delete(sessionId)
    return { problem: 'stale' }
  }

  /** 按视图快照的排序 / 批次重排论文，供结果端点与下载范围共用。 */
  applyViewOrder(task: SearchTask, papers: readonly Paper[], snapshot: ViewSnapshot | undefined): Paper[] {
    if (snapshot === undefined) return [...papers]
    if (snapshot.recommendationBatchId !== undefined) {
      const batch = (task.recommendations ?? []).find((item) => item.id === snapshot.recommendationBatchId)
      if (batch !== undefined) return applyBatchOrder(papers, batch)
    }
    if (snapshot.rankingSnapshotId !== undefined) {
      const ranking = (task.rankings ?? []).find((item) => item.id === snapshot.rankingSnapshotId)
      if (ranking !== undefined) return applyRankingSort(papers, ranking)
    }
    return [...papers]
  }

  async exportRoundReport(id: string, roundId: string): Promise<string> {
    const report = await this.roundReport(id, roundId)
    const dir = join(this.store.root, 'out', report.taskId)
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${report.taskId}-${report.round.id}.json`)
    await writeFile(path, JSON.stringify(report, null, 2), 'utf8')
    return path
  }

  /** 设置页清理：任务文件与 PDF 缓存。 */
  async cleanup(scope: CleanupScope): Promise<CleanupResult> {
    if (scope === 'pdf') {
      const outcome = await cleanupPdfCache(this.store.root)
      return {
        scope,
        removed: outcome.removed,
        freedBytes: outcome.freedBytes,
        remaining: this.store.list().length,
      }
    }
    const tasks = await this.store.cleanupUnpinned((id) => this.remove(id))
    const pdf =
      scope === 'all' ? await cleanupPdfCache(this.store.root) : { removed: 0, freedBytes: 0 }
    return {
      scope,
      removed: tasks.removed + pdf.removed,
      freedBytes: tasks.freedBytes + pdf.freedBytes,
      remaining: this.store.list().length,
    }
  }

  /**
   * 「查看已下载」前的存在性检查：页面加载后文件可能被删除或移走。
   * 缺失时把状态改为 `missing` 并更新 `pdfEvidence.file` 与核实时间，所有面板随即刷新。
   */
  async recheckPdf(id: string, paperId: string): Promise<{ exists: boolean; status?: ReturnType<typeof deriveFullTextStatus> }> {
    const task = await this.get(id)
    paperId = resolvePaperId(task,paperId)
    const paper = findPaper(task, paperId)
    const state = task.states[paperId]
    const filePath = state?.pdfFile ?? state?.pdfEvidence?.file?.path
    if (state === undefined || filePath === undefined) {
      return {
        exists: false,
        ...(state === undefined ? {} : { status: deriveFullTextStatus(paper, state) }),
      }
    }
    pdfExistsCache.delete(filePath)
    const exists = await pdfFileExists(filePath)
    const now = new Date().toISOString()
    const evidence: FullTextEvidence = { ...(state.pdfEvidence ?? {}) }
    evidence.file = {
      ...(evidence.file ?? { path: filePath, savedAt: now }),
      path: filePath,
      exists,
      checkedAt: now,
      format: exists ? 'pdf' : evidence.file?.format ?? 'pdf',
    }
    evidence.checkedAt = now
    let pdfStatus = state.pdfStatus
    if (exists && state.pdfStatus === 'missing') pdfStatus = 'downloaded'
    if (!exists && state.pdfStatus !== 'missing') pdfStatus = 'missing'
    if (pdfStatus !== state.pdfStatus || state.pdfEvidence?.file?.exists !== exists) {
      await this.commitPdfState(task, paperId, {
        ...state,
        ...(pdfStatus === undefined ? {} : { pdfStatus }),
        pdfEvidence: evidence,
      })
    }
    const latest = task.states[paperId] ?? state
    return { exists, status: deriveFullTextStatus(paper, latest) }
  }

  /** D01：整任务口径的派生全文覆盖率汇总。 */
  async fullTextSummary(id: string): Promise<ReturnType<typeof summarizeFullText>> {
    const task = await this.get(id)
    return summarizeFullText(task.result.papers, task.states)
  }

  /** D05：PDF 正文身份人工复核（确认 / 不是这篇 / 稍后处理）。 */
  async reviewPdfIdentity(
    id: string,
    paperId: string,
    decision: 'confirm' | 'reject' | 'later',
    note?: string,
  ): Promise<{ state: PaperState; status: ReturnType<typeof deriveFullTextStatus> }> {
    const task = await this.get(id)
    paperId = resolvePaperId(task, paperId)
    const paper = findPaper(task, paperId)
    const state = task.states[paperId]
    if (state === undefined) throw new SearchError('not_found', '该文献没有可核对的 PDF')
    // 旧任务的 downloaded 只有 state.pdfFile（或 pdfMaterial.path），没有 pdfEvidence.file：按旧文件补一份证据再核对。
    const now = new Date().toISOString()
    let evidence: FullTextEvidence = state.pdfEvidence ?? {}
    if (evidence.file === undefined) {
      const fallbackPath = state.pdfFile ?? state.pdfMaterial?.path
      if (fallbackPath === undefined) throw new SearchError('bad_request', '该文献没有已保存的 PDF 文件')
      evidence = { ...evidence, file: { path: fallbackPath, savedAt: now, format: 'pdf' } }
    }
    const existing = evidence.identity
    const checks = existing?.checks ?? []
    const decidedBy = 'user' as const
    if (decision === 'reject') {
      const next: PaperState = { ...state }
      delete next.pdfFile
      delete next.pdfStatus
      delete next.pdfMaterial
      const nextEvidence: FullTextEvidence = { ...evidence }
      delete nextEvidence.file
      delete nextEvidence.identity
      nextEvidence.failure = {
        reason: 'identity-conflict',
        detail: note ?? '人工核验：文件不是这篇论文，可重新下载',
        at: now,
        attempts: [],
        channels: [],
      }
      nextEvidence.checkedAt = now
      nextEvidence.lastAttemptAt = now
      next.pdfEvidence = nextEvidence
      await this.commitPdfState(task, paperId, next)
      return { state: next, status: deriveFullTextStatus(paper, next) }
    }
    const identityState: PdfIdentityState =
      decision === 'confirm' ? 'matched' : existing?.state === 'matched' ? 'matched' : 'unknown'
    const identity = {
      ...(existing ?? { checks: [], decidedAt: now, decidedBy }),
      state: identityState,
      checks,
      decidedAt: now,
      decidedBy,
      ...(note === undefined || note === '' ? {} : { note }),
    }
    const next: PaperState = {
      ...state,
      ...(decision === 'confirm' ? { pdfStatus: 'downloaded' as PdfStatus } : {}),
      pdfEvidence: {
        ...evidence,
        identity,
        checkedAt: now,
      },
    }
    await this.commitPdfState(task, paperId, next)
    return { state: next, status: deriveFullTextStatus(paper, next) }
  }

  // ---- D03 / D04：Host 下载批次 ---------------------------------------------

  async downloadBatchStart(id: string, input: DownloadBatchStartInput): Promise<DownloadBatch> {
    await this.get(id)
    return this.batchService.start(id, input)
  }

  async downloadBatchList(id: string, status: 'active' | 'all' = 'all'): Promise<DownloadBatchSummary[]> {
    await this.get(id)
    return this.batchService.list(id, status)
  }

  async downloadBatchGet(id: string, batchId: string): Promise<DownloadBatch> {
    await this.get(id)
    return this.batchService.get(id, batchId)
  }

  async downloadBatchPause(id: string, batchId: string): Promise<DownloadBatch> {
    await this.get(id)
    return this.batchService.pause(id, batchId)
  }

  async downloadBatchResume(id: string, batchId: string): Promise<DownloadBatch> {
    await this.get(id)
    return this.batchService.resume(id, batchId)
  }

  async downloadBatchCancel(id: string, batchId: string): Promise<DownloadBatch> {
    await this.get(id)
    return this.batchService.cancel(id, batchId)
  }

  async downloadBatchRetry(id: string, batchId: string): Promise<{ batch: DownloadBatch; enqueued: number; skipped: { needsPermission: number; review: number; notFound: number } }> {
    await this.get(id)
    return this.batchService.retry(id, batchId)
  }

  async downloadBatchRetryItem(id: string, batchId: string, paperId: string): Promise<DownloadBatch> {
    const task = await this.get(id)
    return this.batchService.retryItem(id, batchId, resolvePaperId(task, paperId))
  }

  /** 模型工具：按 batchId 或 commandId 读取 Host 批次（重启后仍可读）。 */
  async downloadBatchFind(
    id: string,
    opts: { batchId?: string; commandId?: string },
  ): Promise<DownloadBatch | undefined> {
    await this.get(id)
    try {
      if (opts.batchId !== undefined) return await this.batchService.get(id, opts.batchId)
      if (opts.commandId !== undefined) {
        const found = await this.batchService.findByCommand(id, opts.commandId)
        return found === null ? undefined : { ...found, counts: countItems(found) }
      }
    } catch {
      return undefined
    }
    return undefined
  }

  // ---- D09：缺失全文报告 ----------------------------------------------------

  private async ensureBatchReport(batch: DownloadBatch): Promise<MissingFullTextReport | undefined> {
    const task = await this.tryGet(batch.taskId)
    if (task === undefined) return undefined
    return this.createMissingReport(task, { batchId: batch.id, scope: 'batch' })
  }

  private async createMissingReport(
    task: SearchTask,
    opts: { batchId?: string; scope: MissingFullTextReport['scope']; paperIds?: string[] },
  ): Promise<MissingFullTextReport> {
    let paperIds = opts.paperIds
    if (paperIds === undefined) {
      if (opts.batchId !== undefined) {
        const batch = await this.batchService.loadBatch(opts.batchId)
        if (batch === null || batch.taskId !== task.id) {
          throw new SearchError('not_found', '下载批次不存在')
        }
        paperIds = batch.items.map((item) => item.paperId)
      } else {
        paperIds = task.result.papers.map((paper) => paper.paperId)
      }
    }
    const previous = this.reportStore.list(task.id)[0]
    const id = `mr_${Date.now()}_${++this.reportSeq}_${randomUUID().slice(0, 6)}`
    const report = buildMissingReport({
      id,
      taskId: task.id,
      roundId: activeRoundOf(task)?.id ?? null,
      ...(opts.batchId === undefined ? {} : { batchId: opts.batchId }),
      scope: opts.scope,
      createdAt: new Date().toISOString(),
      paperIds,
      papers: task.result.papers,
      states: task.states,
      ...(previous === undefined ? {} : { previousIds: [previous.id].slice(0, 5) }),
    })
    await this.reportStore.saveReport(report)
    await this.reportStore.prune(5)
    if (opts.batchId !== undefined) await this.batchService.attachReport(opts.batchId, id)
    return report
  }

  async missingReport(
    id: string,
    opts: { batchId?: string; scope?: MissingFullTextReport['scope']; paperIds?: string[]; reportId?: string } = {},
  ): Promise<MissingFullTextReport> {
    const task = await this.get(id)
    if (opts.reportId !== undefined) {
      const stored = await this.reportStore.loadReport(opts.reportId)
      if (stored === null || stored.taskId !== task.id) throw new SearchError('not_found', '缺失报告不存在')
      return refreshMissingReport(stored, task.result.papers, task.states)
    }
    if (opts.batchId !== undefined) {
      const batch = await this.batchService.loadBatch(opts.batchId)
      if (batch === null || batch.taskId !== task.id) {
        throw new SearchError('not_found', '下载批次不存在')
      }
      if (batch.reportId !== undefined) {
        const existing = await this.reportStore.loadReport(batch.reportId)
        if (existing !== null && existing.taskId === task.id) {
          return refreshMissingReport(existing, task.result.papers, task.states)
        }
      }
      const created = await this.createMissingReport(task, { batchId: batch.id, scope: 'batch' })
      return refreshMissingReport(created, task.result.papers, task.states)
    }
    const scope = opts.scope ?? 'task'
    const created = await this.createMissingReport(task, {
      scope,
      ...(opts.paperIds === undefined ? {} : { paperIds: opts.paperIds }),
    })
    return refreshMissingReport(created, task.result.papers, task.states)
  }

  async listMissingReports(id: string): Promise<Array<{
    id: string
    batchId?: string
    scope: MissingFullTextReport['scope']
    createdAt: string
    denominator: number
    confirmedAtCreation: number
  }>> {
    await this.get(id)
    return this.reportStore.list(id).map((entry) => ({
      id: entry.id,
      ...(entry.batchId === undefined ? {} : { batchId: entry.batchId }),
      scope: entry.scope,
      createdAt: entry.createdAt,
      denominator: entry.denominator,
      confirmedAtCreation: entry.confirmedAtCreation,
    }))
  }

  async resolveMissingReport(
    id: string,
    reportId: string,
    input: { paperId: string; action: 'retry' | 'open' | 'associate' },
  ): Promise<{
    report: MissingFullTextReport
    openUrl?: string
    requiresUpload?: boolean
    result?: { status: PdfStatus; error?: string }
  }> {
    const task = await this.get(id)
    const report = await this.reportStore.loadReport(reportId)
    if (report === null || report.taskId !== task.id) throw new SearchError('not_found', '缺失报告不存在')
    const paperId = resolvePaperId(task, input.paperId)
    const refreshed = refreshMissingReport(report, task.result.papers, task.states)
    const inReport = Object.values(refreshed.groups).some((items) =>
      items.some((item) => item.paperId === paperId),
    )
    if (!inReport) throw new SearchError('not_found', '该文献不在当前报告中或已补齐')
    if (input.action === 'open') {
      const paper = findPaper(task, paperId)
      const url = stableLandingUrl(paper)
      return { report: refreshed, ...(url === undefined ? {} : { openUrl: url }) }
    }
    if (input.action === 'associate') {
      return { report: refreshed, requiresUpload: true }
    }
    // retry：优先把批次中的可恢复项重新入队，否则单篇重试。
    const batch = report.batchId === undefined ? null : await this.batchService.loadBatch(report.batchId)
    let result: { status: PdfStatus; error?: string } | undefined
    if (batch !== null && batch.taskId === task.id) {
      try {
        await this.batchService.retryItem(task.id, batch.id, paperId)
      } catch (error) {
        if (!(error instanceof SearchError) || error.code !== 'conflict') throw error
        const single = await this.downloadPdf(task.id, paperId, undefined, batch.targetDir)
        result = { status: single.status, ...(single.error === undefined ? {} : { error: single.error }) }
      }
    } else {
      const single = await this.downloadPdf(task.id, paperId)
      result = { status: single.status, ...(single.error === undefined ? {} : { error: single.error }) }
    }
    const latestTask = await this.get(id)
    return {
      report: refreshMissingReport(report, latestTask.result.papers, latestTask.states),
      ...(result === undefined ? {} : { result }),
    }
  }

  async exportMissingReport(
    id: string,
    reportId: string,
    format: 'missing-csv' | 'missing-md',
  ): Promise<ExportFile> {
    const task = await this.get(id)
    const stored = await this.reportStore.loadReport(reportId)
    if (stored === null || stored.taskId !== task.id) throw new SearchError('not_found', '缺失报告不存在')
    const report = refreshMissingReport(stored, task.result.papers, task.states)
    const date = new Date().toISOString().slice(0, 10)
    const stem = `missing-${task.id}-${reportId}-${date}`
    return format === 'missing-csv'
      ? { filename: `${stem}.csv`, mime: 'text/csv; charset=utf-8', content: renderMissingCsv(report) }
      : { filename: `${stem}.md`, mime: 'text/markdown; charset=utf-8', content: renderMissingMarkdown(report, task) }
  }

  /** 下载单篇 PDF；失败时写入失败状态与证据，若有 EPMC 全文则降级为 html-only。 */
  async downloadPdf(
    id: string,
    paperId: string,
    workspace?: string,
    dir?: string,
    signal?: AbortSignal,
  ): Promise<PdfDownloadResult> {
    const task = await this.get(id)
    paperId = resolvePaperId(task,paperId)
    findPaper(task, paperId)
    const target = normalizeWorkspace(workspace) ?? normalizeWorkspace(task.workspace)
    if (target !== undefined) task.workspace = target
    // 显式目录（弹窗选择 / 模型指令）允许位于工作空间之外；只要求绝对路径。
    const rawDir = dir?.trim() ?? ''
    let explicitDir: string | undefined
    if (rawDir !== '') {
      const resolved = resolveDownloadDir(rawDir)
      if (resolved === null) {
        throw new SearchError('bad_request', '下载目录必须是绝对路径（可用 ~ 表示主目录）')
      }
      explicitDir = resolved
    }
    const root = explicitDir ?? resolvePdfRoot(target)
    const lockKeys = [`pdf:${id}:${paperId}`, `pdf:${id}:${root}:${paperId}`]
    return withPdfLock(lockKeys, async () => {
      if (isAborted(signal)) throw abortError()
      // 等锁期间状态可能已被另一入口更新（单篇按钮 / 批次 / 自动下载），重新读取。
      const current = await this.get(id)
      const paper = findPaper(current, paperId)
      const settings = getSettings()
      const existing = current.states[paperId]?.pdfFile ?? current.states[paperId]?.pdfEvidence?.file?.path
      if (existing !== undefined && isFileInDir(existing, root) && (await pdfFileExists(existing))) {
        const size = await stat(existing).then((info) => info.size).catch(() => 0)
        const now = new Date().toISOString()
        const prev = current.states[paperId]
        if (prev !== undefined && (prev.pdfStatus !== 'downloaded' || prev.pdfEvidence?.file?.exists === false)) {
          const evidence: FullTextEvidence = { ...(prev.pdfEvidence ?? {}) }
          evidence.file = {
            ...(evidence.file ?? { path: existing, savedAt: now }),
            path: existing,
            exists: true,
            checkedAt: now,
            format: 'pdf',
            ...(size > 0 ? { bytes: size } : {}),
          }
          evidence.checkedAt = now
          await this.commitPdfState(current, paperId, {
            ...prev,
            pdfStatus: 'downloaded',
            pdfFile: existing,
            pdfEvidence: evidence,
          })
        }
        const latest = current.states[paperId]
        return {
          paperId,
          status: 'downloaded',
          bytes: size,
          filename: basename(existing),
          path: existing,
          skipped: true,
          ...(latest?.pdfEvidence === undefined ? {} : { evidence: latest.pdfEvidence }),
        }
      }

      try {
        const resolution = await resolvePdf(paper, signal)
        if (isAborted(signal)) throw abortError()
        if (!resolution.ok || resolution.buffer === undefined) {
          const pmcid = await this.ensureFullTextPmcid(paper, settings)
          const webFullText =
            (settings.enableEpmcFulltext && epmcFullTextAvailable(paper)) ||
            (settings.enablePmcFulltext && pmcid !== '')
          const fallback = webFullText ? 'html-only' : resolution.status
          const now = new Date().toISOString()
          const prev = current.states[paperId]
          const evidence: FullTextEvidence = {
            ...(prev?.pdfEvidence ?? {}),
            failure: {
              reason: resolution.reason ?? 'failed',
              ...(resolution.error === undefined ? {} : { detail: resolution.error }),
              at: now,
              attempts: resolution.attempts,
              channels: resolution.channels ?? [],
            },
            lastAttemptAt: now,
            checkedAt: now,
          }
          await this.commitPdfState(current, paperId, {
            ...(prev ?? emptyState()),
            pdfStatus: fallback,
            pdfError: resolution.error ?? '下载失败',
            pdfEvidence: evidence,
          })
          const result: PdfDownloadResult = {
            paperId,
            status: fallback,
            bytes: 0,
            error: resolution.error ?? '下载失败',
            ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
            ...(resolution.links.length === 0 ? {} : { links: resolution.links }),
            ...(resolution.attempts.length === 0 ? {} : { attempts: resolution.attempts }),
            ...(resolution.lookup === undefined ? {} : { lookup: resolution.lookup }),
            ...(resolution.channels === undefined ? {} : { channels: resolution.channels }),
            evidence,
          }
          return result
        }

        if (isAborted(signal)) throw abortError()
        const now = new Date().toISOString()
        const prev = current.states[paperId]
        const extraction = extractPdfIdentity(resolution.buffer)
        const identity = matchPdfIdentity(extraction, paper, now)
        const existingConfirmed =
          prev?.pdfEvidence?.identity?.state === 'matched' &&
          prev.pdfFile !== undefined &&
          (await pdfFileExists(prev.pdfFile))
        if (existingConfirmed && identity.state !== 'matched') {
          // D05：不覆盖已确认正文、不改变已确认状态；新文件仅作为本次尝试/复核依据返回。
          const freshEvidence: FullTextEvidence = {
            ...(prev?.pdfEvidence ?? {}),
            file: {
              path: prev?.pdfFile ?? '',
              ...(prev?.pdfEvidence?.file?.sha256 === undefined
                ? {}
                : { sha256: prev.pdfEvidence.file.sha256 }),
              savedAt: prev?.pdfEvidence?.file?.savedAt ?? now,
              exists: true,
              checkedAt: now,
              format: 'pdf',
            },
            identity,
            lastAttemptAt: now,
            checkedAt: now,
          }
          delete freshEvidence.failure
          await this.commitPdfState(current, paperId, {
            ...(prev as PaperState),
            pdfEvidence: {
              ...(prev?.pdfEvidence ?? {}),
              lastAttemptAt: now,
              checkedAt: now,
            },
          })
          const result: PdfDownloadResult = {
            paperId,
            status: 'downloaded',
            bytes: resolution.buffer.length,
            ...(prev?.pdfFile === undefined
              ? {}
              : { filename: basename(prev.pdfFile), path: prev.pdfFile }),
            evidence: freshEvidence,
          }
          if (resolution.url !== undefined) result.url = resolution.url
          if (resolution.links.length > 0) result.links = resolution.links
          if (resolution.attempts.length > 0) result.attempts = resolution.attempts
          if (resolution.lookup !== undefined) result.lookup = resolution.lookup
          if (resolution.channels !== undefined) result.channels = resolution.channels
          return result
        }
        const saved = await persistPdf(
          resolution.buffer,
          this.store.root,
          paper,
          target,
          explicitDir,
        )
        const freshEvidence: FullTextEvidence = {
          ...(prev?.pdfEvidence ?? {}),
          file: {
            path: saved.filePath,
            sha256: saved.sha256,
            bytes: saved.bytes,
            savedAt: now,
            exists: true,
            checkedAt: now,
            format: 'pdf',
          },
          identity,
          lastAttemptAt: now,
          checkedAt: now,
        }
        delete freshEvidence.failure
        await this.commitPdfState(current, paperId, {
          ...(prev ?? emptyState()),
          pdfStatus: 'downloaded',
          pdfFile: saved.filePath,
          pdfEvidence: freshEvidence,
        })
        const result: PdfDownloadResult = {
          paperId,
          status: 'downloaded',
          bytes: saved.bytes,
          filename: saved.filename,
          path: saved.filePath,
          evidence: freshEvidence,
        }
        if (resolution.url !== undefined) result.url = resolution.url
        if (resolution.links.length > 0) result.links = resolution.links
        if (resolution.attempts.length > 0) result.attempts = resolution.attempts
        if (resolution.lookup !== undefined) result.lookup = resolution.lookup
        if (resolution.channels !== undefined) result.channels = resolution.channels
        return result
      } catch (error) {
        if (isAborted(signal)) throw error
        // 之前下载成功过也一样：本次抛错就按失败落库，并清掉旧路径。
        const detail = error instanceof Error ? error.message : String(error)
        const now = new Date().toISOString()
        const prev = current.states[paperId]
        const evidence: FullTextEvidence = {
          ...(prev?.pdfEvidence ?? {}),
          failure: {
            reason: 'failed',
            detail,
            at: now,
            attempts: [],
            channels: [],
          },
          lastAttemptAt: now,
          checkedAt: now,
        }
        await this.commitPdfState(current, paperId, {
          ...(prev ?? emptyState()),
          pdfStatus: 'failed',
          pdfError: detail,
          pdfEvidence: evidence,
        })
        return { paperId, status: 'failed', bytes: 0, error: detail, evidence }
      }
    })
  }

  /** 网页全文：Europe PMC → PubMed Central → arXiv，最终都转成安全 HTML。 */
  async fullText(id: string, paperId: string): Promise<string> {
    const task = await this.get(id)
    paperId = resolvePaperId(task,paperId)
    const paper = findPaper(task, paperId)
    const settings = getSettings()
    // EPMC 与 PMC 都需要 PMCID；缺 PMCID 时用一次 ELink 按 PMID 反查。
    const pmcid = await this.ensureFullTextPmcid(paper, settings)
    const epmcUrl = settings.enableEpmcFulltext ? epmcXmlUrlByPmcid(pmcid) : null
    const pmcAvailable = settings.enablePmcFulltext && pmcid !== ''
    const arxivUrl = settings.enableArxivHtml ? arxivHtmlUrl(paper) : null
    if (epmcUrl === null && !pmcAvailable && arxivUrl === null) {
      const message =
        !settings.enableEpmcFulltext && !settings.enablePmcFulltext && !settings.enableArxivHtml
          ? '网页全文兜底已在设置中关闭'
          : '这篇文献没有可用的网页全文（Europe PMC / PMC / arXiv）'
      throw new SearchError('not_found', message)
    }

    let html: string | undefined
    let failure: unknown
    let provider: 'europepmc' | 'pmc' | 'arxiv' = 'europepmc'
    if (epmcUrl !== null) {
      try {
        // EPMC 的 JATS 全文经常 10s+，通用搜索超时对单篇阅读过紧。
        const xml = await fetchEpmcXml(epmcUrl, Math.max(settings.requestTimeoutMs, 30_000))
        html = fullTextHtml(paper, jatsToHtml(xml), 'Europe PMC')
        provider = 'europepmc'
      } catch (error) {
        failure = error
      }
    }
    if (html === undefined && pmcAvailable) {
      try {
        const xml = await fetchPmcXml(pmcid, {
          contactEmail: settings.contactEmail,
          ncbiApiKey: settings.ncbiApiKey,
          timeoutMs: Math.max(settings.requestTimeoutMs, 30_000),
        })
        html = fullTextHtml(paper, jatsToHtml(xml), 'PubMed Central')
        provider = 'pmc'
      } catch (error) {
        failure = failure ?? error
      }
    }
    if (html === undefined && arxivUrl !== null) {
      try {
        const page = await fetchHtmlPage(arxivUrl, Math.max(settings.requestTimeoutMs, 20_000))
        html = fullTextHtml(paper, htmlToFragment(page), 'arXiv')
        provider = 'arxiv'
      } catch (error) {
        failure = failure ?? error
      }
    }
    if (html === undefined) {
      throw failure instanceof Error
        ? failure
        : new SearchError('not_found', '网页全文获取失败')
    }

    const now = new Date().toISOString()
    const prev = task.states[paperId]
    const recorded = prev?.pdfStatus
    const evidence: FullTextEvidence = {
      ...(prev?.pdfEvidence ?? {}),
      web: {
        provider,
        readAt: now,
        contentHash: createHash('sha256').update(html).digest('hex'),
        verified: true,
      },
      checkedAt: now,
    }
    const nextStatus =
      paper.pdfUrl === '' && (recorded === undefined || recorded === 'unknown' || recorded === 'failed' || recorded === 'html-only')
        ? 'html-only'
        : recorded
    await this.commitPdfState(task, paperId, {
      ...(prev ?? emptyState()),
      ...(nextStatus === undefined ? {} : { pdfStatus: nextStatus }),
      pdfEvidence: evidence,
    }).catch(() => undefined)
    return html
  }

  async supplement(id: string, input: string, expectedRoundId?: string | null): Promise<PaperSupplementResult> {
    const identifier = parseIdentifier(input)
    const assertIdle = (task: SearchTask): void => {
      if (this.isRunning(id) || task.status === 'running' || task.status === 'queued') {
        throw new SearchError('conflict', '检索尚未完成，请等待结果更新后再补录')
      }
    }
    const task = await this.get(id)
    assertIdle(task)
    const roundId = activeRoundOf(task)?.id
    if (expectedRoundId !== undefined && (roundId ?? null) !== expectedRoundId) {
      throw new SearchError('conflict', '当前轮次已变化，请重新确认补录目标')
    }
    const findExisting = (current: SearchTask) =>
      current.result.papers.find((paper) => matchesIdentifier(paper, identifier))
    const existing = findExisting(task)
    if (existing !== undefined) return { status: 'existing', paper: existing }

    const outcome = await lookupPaper(identifier)
    const current = await this.get(id)
    assertIdle(current)
    if (activeRoundOf(current)?.id !== roundId) {
      throw new SearchError('conflict', '查询轮次已切换，请在要补录的轮次重试')
    }
    const concurrentMatch = findExisting(current)
    if (concurrentMatch !== undefined) return { status: 'existing', paper: concurrentMatch }
    if (!('paper' in outcome)) return outcome

    const { paper } = outcome
    // PMID 查到的正式题录有时还能提供 DOI，复用只有 DOI 的现有结果。
    if (identifier.kind === 'pmid' && paper.ids.doi !== '') {
      const sameDoi = current.result.papers.find((record) =>
        record.ids.pmid === '' && matchesIdentifier(record, { kind: 'doi', id: paper.ids.doi }),
      )
      if (sameDoi !== undefined) return { status: 'existing', paper: sameDoi }
    }

    const supplements = resultSupplements(current)
    const savedEntry = current.supplements?.find((record) => matchesIdentifier(record, identifier))
    const entry: Paper = savedEntry ?? {
      ...paper,
      ...(current.result.papers.some((record) => record.paperId === paper.paperId)
        ? { paperId: makePaperId(`supplement:${identifier.kind}:${identifier.id}`) }
        : {}),
      supplement: { ...identifier, addedAt: new Date().toISOString() },
    }
    if (savedEntry === undefined) current.supplements = [entry, ...(current.supplements ?? [])]
    applySupplements(current, current.result.roundPapers ?? current.result.papers, [entry, ...supplements])
    await this.saveResearchChange(current)
    return { status: 'added', paper: findPaper(current, entry.paperId) }
  }

  async risBatches(id: string) {
    const task = await this.get(id)
    return (task.risImports ?? []).map((batch) => ({ ...risBatchSummary(batch), issues: batch.issues }))
  }

  async importRis(id: string, bytes: Buffer, metadata: RisImportMetadata, fingerprint?: string): Promise<RisImportReport> {
    const task = await this.get(id)
    const parsed = parseRis(bytes)
    const provenance = (m: RisImportMetadata) => [m.database.trim().toLowerCase(), m.searchedAt, m.query.trim(), m.platform?.trim() ?? '', m.filters?.trim() ?? '', m.reportedTotal ?? null, m.exportedCount ?? null]
    const batchId = digest([parsed.fingerprint, provenance(metadata)])
    const isSameBatch = (batch: NonNullable<SearchTask['risImports']>[number]) =>
      batch.id === batchId || (batch.id === parsed.fingerprint && digest(provenance(batch)) === digest(provenance(metadata)))
    const previous = () => task.risImports?.find(isSameBatch)
    if (fingerprint !== undefined && fingerprint !== batchId && fingerprint !== previous()?.id) {
      throw new SearchError('conflict', 'RIS 文件或来源条件已更换，请重新预览')
    }
    const importedAt = new Date().toISOString()
    const plan = (current: SearchTask) => ({
      ...planRisImport(current, parsed, metadata, importedAt,
        current.rounds.filter((round) => round.id !== activeRoundOf(current)?.id)
          .flatMap((round) => savedRoundPapers(current, round))),
      id: batchId, contentFingerprint: parsed.fingerprint,
    })
    const report = (batch: NonNullable<SearchTask['risImports']>[number], alreadyImported: boolean): RisImportReport => ({
      fingerprint: batch.id,
      rev: task.rev,
      total: batch.total,
      added: alreadyImported ? 0 : batch.added,
      matched: alreadyImported ? batch.rows.length : batch.matched,
      issues: batch.issues,
      alreadyImported,
    })
    const existing = previous()
    if (existing) return report(existing, true)
    if (fingerprint === undefined) return report(plan(task), false)
    if (!parsed.rows.length) throw new SearchError('bad_request', '没有可导入的有效 RIS 题录')

    let committed: ReturnType<typeof planRisImport> | undefined
    await this.store.checkpoint(task, (draft) => {
      if (draft.risImports?.some(isSameBatch)) return false
      committed = plan(draft)
      draft.risImports = [...(draft.risImports ?? []), committed]
      applyRisImports(draft)
    })
    if (!committed) {
      const duplicate = previous()
      if (duplicate) return report(duplicate, true)
      throw new SearchError('conflict', '未能确认 RIS 导入结果，请刷新任务')
    }
    this.events.publish(toSummary(task))
    return report(committed, false)
  }

  async associatePdf(id: string, paperId: string, bytes: Buffer, workspace?: string, expectedRoundId?: string | null): Promise<PaperDetail> {
    if (bytes.length > getSettings().pdfMaxMb * 1024 * 1024 ||
        !looksLikePdf(bytes.subarray(0, 1_024)) || !hasPdfTrailer(bytes.subarray(-2_048))) {
      throw new SearchError('bad_request', '文件不是完整 PDF，或超过设置中的 PDF 大小上限')
    }
    const task = await this.get(id)
    const assertRound = (): void => {
      if (expectedRoundId !== undefined && (activeRoundOf(task)?.id ?? null) !== expectedRoundId) {
        throw new SearchError('conflict', '当前轮次已变化，请重新确认要关联的论文')
      }
    }
    assertRound()
    paperId = resolvePaperId(task,paperId)
    const paper = findPaper(task, paperId)
    const dir = join(resolvePdfRoot(normalizeWorkspace(workspace) ?? task.workspace), 'attachments', paperId)
    const saved = await persistPdf(bytes, this.store.root, paper, workspace, dir, true)
    await this.get(id)
    assertRound()
    findPaper(task, paperId)
    const current = task.states[paperId] ?? emptyState()
    const existing = current.pdfMaterial
    const previousPath = existing?.previousPath ??
      (existing === undefined && current.pdfFile !== saved.filePath ? current.pdfFile : undefined)
    const material = existing?.sha256 === saved.sha256 && existing.path === saved.filePath ? existing : {
      sha256: saved.sha256, path: saved.filePath, acquiredAt: new Date().toISOString(),
      source: 'local' as const, role: 'main' as const,
      ...(previousPath === undefined ? {} : { previousPath }),
    }
    const now = new Date().toISOString()
    const extraction = extractPdfIdentity(bytes)
    const identity = matchPdfIdentity(extraction, paper, now)
    const prevEvidence = current.pdfEvidence
    const evidence: FullTextEvidence = {
      ...(prevEvidence ?? {}),
      file: {
        path: saved.filePath,
        sha256: saved.sha256,
        bytes: saved.bytes,
        savedAt: now,
        exists: true,
        checkedAt: now,
        format: 'pdf',
      },
      identity,
      lastAttemptAt: now,
      checkedAt: now,
    }
    delete evidence.failure
    const next: PaperState = {
      ...current,
      pdfFile: saved.filePath,
      pdfStatus: 'downloaded',
      pdfMaterial: material,
      pdfEvidence: evidence,
    }
    delete next.pdfError
    task.states[paperId] = next
    pdfExistsCache.set(saved.filePath, { exists: true, at: Date.now() })
    await this.saveResearchChange(task)
    return this.paperDetail(id, paperId, workspace)
  }

  async detachPdf(id: string, paperId: string, workspace?: string): Promise<PaperDetail> {
    const task = await this.get(id)
    paperId = resolvePaperId(task,paperId)
    findPaper(task, paperId)
    const state = task.states[paperId]
    if (state?.pdfMaterial !== undefined) {
      const next = { ...state }
      if (next.pdfFile === state.pdfMaterial.path) {
        delete next.pdfFile
        delete next.pdfStatus
        if (state.pdfMaterial.previousPath !== undefined) {
          next.pdfFile = state.pdfMaterial.previousPath
          next.pdfStatus = 'downloaded'
        }
      }
      delete next.pdfMaterial
      if (next.pdfFile === undefined && next.pdfEvidence !== undefined) {
        const evidence: FullTextEvidence = { ...next.pdfEvidence }
        delete evidence.file
        delete evidence.identity
        next.pdfEvidence = evidence
      }
      task.states[paperId] = next
      await this.saveResearchChange(task)
    }
    return this.paperDetail(id, paperId, workspace)
  }

  async updateReportNotes(id: string, paperId: string, notes: ReportNotes, rev?: number): Promise<number> {
    if (notes.versionOf) parseIdentifier(notes.versionOf)
    return this.editReport(id, paperId, (state, task) => {
      if (rev !== undefined && task.rev !== rev) throw new SearchError('conflict', '论文状态已变化，请刷新后重试')
      state.submissionNotes = notes
    })
  }

  async attachReportFile(id: string, paperId: string, role: Exclude<SubmissionMaterialRole, 'main'>, name: string, bytes: Buffer): Promise<void> {
    if (bytes.length === 0) throw new SearchError('bad_request', '附件为空')
    const task = await this.get(id)
    findPaper(task, resolvePaperId(task, paperId))
    const sha256 = await this.submissions.store.putMaterial(bytes)
    await this.editReport(id, paperId, (state) => {
      const materials = state.reportMaterials ?? []
      if (materials.some((file) => file.sha256 === sha256 && file.role === role)) return
      state.reportMaterials = [...materials, { role, name, sha256 }]
    })
  }

  async detachReportFile(id: string, paperId: string, role: SubmissionMaterialRole, sha256: string): Promise<void> {
    await this.editReport(id, paperId, (state) => {
      state.reportMaterials = state.reportMaterials?.filter((file) => file.sha256 !== sha256 || file.role !== role)
    })
  }

  private async editReport(id: string, paperId: string, edit: (state: PaperState, task: SearchTask) => void): Promise<number> {
    const task = await this.get(id)
    await this.store.checkpoint(task, (draft) => {
      const resolved = resolvePaperId(draft, paperId)
      findPaper(draft, resolved)
      const state = draft.states[resolved] ?? emptyState()
      edit(state, draft)
      draft.states[resolved] = state
    })
    this.events.publish(toSummary(task))
    return task.rev
  }

  private async saveResearchChange(task: SearchTask): Promise<void> {
    task.rev += 1
    task.updatedAt = new Date().toISOString()
    await this.store.save(task, true)
    this.events.publish(toSummary(task))
  }

  /** 单篇论文详情：独立论文页使用，含任务标题与分组。 */
  async paperDetail(id: string, paperId: string, workspace?: string): Promise<PaperDetail> {
    const task = await this.get(id)
    paperId = resolvePaperId(task,paperId)
    if (await reconcilePdfFiles(task)) await this.store.save(task)
    const paper = findPaper(task, paperId)
    const target = normalizeWorkspace(workspace) ?? normalizeWorkspace(task.workspace)
    const detail: PaperDetail = {
      activeRoundId: activeRoundOf(task)?.id,
      taskId: task.id,
      taskTitle: task.title,
      rev: task.rev,
      paper,
      groups: task.groups,
      downloadDir: resolvePdfRoot(target),
    }
    const state = task.states[paperId]
    if (state !== undefined) {
      detail.state = await attachLegacyIdentityPreview(paper, state)
    }
    if (paper.risBatchIds?.length) {
      detail.searchOrigins = searchOriginsOf(task, paper)
      detail.risOrigins = (task.risImports ?? []).flatMap((batch) =>
        batch.rows.filter((row) => row.paperId === paperId).map(({ line, rawType }) => ({
          ...risBatchSummary(batch), line, rawType,
        })),
      )
    }
    return detail
  }

  /** PubTator3 实体标注；无 PMID 时明确告知不可标注。 */
  async entities(id: string, paperId: string, signal?: AbortSignal): Promise<PaperEntities> {
    const task = await this.get(id)
    paperId = resolvePaperId(task,paperId)
    const paper = findPaper(task, paperId)
    const pmid = paper.ids.pmid
    if (pmid === '') {
      throw new SearchError('not_found', '这篇文献没有 PMID，PubTator 无法标注')
    }
    const settings = getSettings()
    // 全文标注的 BioC JSON 可能较大，沿用全文的 30s 下限。
    const entities = await fetchPubtatorEntities(
      pmid,
      Math.max(settings.requestTimeoutMs, 30_000),
      signal,
    )
    return { paperId, pmid, entities, fetchedAt: new Date().toISOString() }
  }

  /** 测试 Zotero connector 是否可达，并返回当前选中的分类。 */
  async zoteroProbe(): Promise<ZoteroProbeResult> {
    const settings = getSettings()
    try {
      return await new ZoteroConnector(settings.zoteroBaseUrl).probe()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 可写入的 Zotero 库与分类，供同步弹窗选择目标目录。 */
  async zoteroTargets(): Promise<ZoteroTargetsResult> {
    const settings = getSettings()
    try {
      return await new ZoteroConnector(settings.zoteroBaseUrl).listTargets()
    } catch (error) {
      return { ok: false, targets: [], error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 查目标 Zotero 目录里是否已有这些文献，供同步弹窗默认跳过。
   *
   * 走 Zotero Local API（只读）。Local API 未开启、目录无法唯一定位等任何
   * 失败都 fail-open：返回 `ok=false` 与原因，调用方照常同步，绝不阻塞。
   */
  async zoteroDuplicates(
    id: string,
    paperIds?: readonly string[],
    target?: { id: string; name?: string },
  ): Promise<ZoteroDuplicateCheckResult> {
    const settings = getSettings()
    if (!settings.zoteroEnabled) throw new SearchError('bad_request', 'Zotero 同步已在设置中关闭')
    const task = await this.get(id)
    const wanted =
      paperIds === undefined || paperIds.length === 0
        ? task.result.papers.slice(0, 50)
        : paperIds.map((paperId) => findPaper(task, paperId))
    if (wanted.length === 0) throw new SearchError('bad_request', '没有可同步的文献')
    if (target === undefined || target.id === '') {
      return { ok: false, duplicates: [], note: '未选择目标目录，已跳过重复检查' }
    }

    const label = target.name === undefined ? '目标目录' : `「${target.name}」`
    try {
      const listed = await new ZoteroConnector(settings.zoteroBaseUrl).listTargets()
      if (!listed.ok) {
        return {
          ok: false,
          duplicates: [],
          note: `无法读取 Zotero 目录（${listed.error ?? '未知错误'}），已跳过重复检查`,
        }
      }
      const apiBase = localApiBase(settings.zoteroBaseUrl)
      const resolved = await resolveTarget(apiBase, listed.targets, target.id)
      if (!resolved.ok) {
        return { ok: false, duplicates: [], note: `${resolved.error}，已跳过重复检查` }
      }
      const index = await fetchExistingIndex(apiBase, resolved.prefix, resolved.collectionKey)
      const duplicates = wanted.flatMap((paper) => {
        const matchedBy = matchExisting(paper, index)
        return matchedBy === undefined ? [] : [{ paperId: paper.paperId, matchedBy }]
      })
      if (duplicates.length === 0) return { ok: true, duplicates }
      return {
        ok: true,
        duplicates,
        note: `${label}里已有 ${duplicates.length} 篇本次要同步的文献，默认不再重复存入`,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, duplicates: [], note: `重复检查失败（${message}），本次按正常流程同步` }
    }
  }

  /** 把选中论文同步到 Zotero（含本地 PDF 附件），并记录每篇的同步状态。 */
  async zoteroSync(
    id: string,
    paperIds?: readonly string[],
    workspace?: string,
    target?: { id: string; name?: string; filesEditable?: boolean },
    attachmentOnly = false,
  ): Promise<ZoteroSyncResult> {
    const settings = getSettings()
    if (!settings.zoteroEnabled) throw new SearchError('bad_request', 'Zotero 同步已在设置中关闭')
    const task = await this.get(id)
    const workspaceDir = normalizeWorkspace(workspace) ?? normalizeWorkspace(task.workspace)
    const wanted =
      paperIds === undefined || paperIds.length === 0
        ? task.result.papers.slice(0, 50)
        : paperIds.map((paperId) => findPaper(task, paperId))
    if (wanted.length === 0) throw new SearchError('bad_request', '没有可同步的文献')

    const baseUrl = settings.zoteroBaseUrl
    const connector = new ZoteroConnector(baseUrl)
    const listed = await connector.listTargets()
    if (!listed.ok) throw new SearchError('network_error', listed.error ?? '无法读取 Zotero 的目标分类')
    const selected = listed.targets.find((entry) => entry.id === (target?.id ?? listed.current?.id))
    if (selected === undefined) throw new SearchError('bad_request', '请重新选择可写的 Zotero 目标分类')

    const serverId = await this.zoteroWrite.serverId(baseUrl).catch(() => undefined)
    const targetScope = await resolveTarget(localApiBase(baseUrl), listed.targets, selected.id).catch(() => undefined)
    const scope = targetScope?.ok === true ? targetScope : undefined
    if (serverId !== undefined && scope === undefined) {
      throw new SearchError('bad_request', '无法唯一确定 Zotero 的目标库或分类，请刷新并核对目标')
    }
    const queueKey = serverId === undefined ? baseUrl : `${serverId}:${scope?.prefix ?? ''}`
    const items = await Promise.all(wanted.map((paper) => {
      const previous = this.zoteroSyncQueue.get(queueKey) ?? Promise.resolve()
      const next = previous.catch(() => {}).then(async (): Promise<ZoteroSyncItemResult> => {
        await this.get(id)
        const state = task.states[paper.paperId] ?? emptyState()
        const matching = state.zoteroTransfers?.find((entry) =>
          entry.targetId === selected.id && (
            (entry.serverId !== undefined && entry.serverId === serverId) ||
            (entry.serverId === undefined && entry.baseUrl === baseUrl)
          ),
        )
        if (attachmentOnly && (
          scope === undefined || serverId === undefined || selected.filesEditable === false ||
          matching?.parent.key === undefined || matching.parent.status !== 'done' ||
          matching.collection !== 'done' || matching.attachment.status === 'done'
        )) {
          return { paperId: paper.paperId, ok: false, attached: false,
            parentSaved: matching?.parent.status === 'done',
            error: '目标分类不可写、题录未核验，或该篇已完成附件同步' }
        }
        const transfer: ZoteroTransfer = matching === undefined ? {
          baseUrl, serverId, targetId: selected.id, targetName: selected.name,
          library: scope?.prefix, collectionKey: scope?.collectionKey,
          parent: { status: 'pending' }, collection: 'pending', attachment: { status: 'pending' },
          legacy: (state.zoteroTransfers?.length ?? 0) === 0 && state.zoteroStatus !== undefined,
        } : {
          ...structuredClone(matching), baseUrl, serverId, targetName: selected.name,
          library: scope?.prefix, collectionKey: scope?.collectionKey,
        }
        if (transfer.legacy && transfer.parent.key === undefined &&
            scope?.prefix !== undefined && matching?.library !== undefined && matching.library !== scope.prefix) {
          throw new SearchError('conflict', 'Zotero 目标库已发生变化，请在 Zotero 中核对原条目')
        }
        const group = task.groups.find((entry) => entry.id === state.groupId)
        const tags = group === undefined ? [] : [group.name]
        const attach = attachmentOnly || settings.zoteroAttachPdf
        // 上一次同步已核验为题录 + 分类 + 附件齐全：本次再点只做核对，界面要明确告知无需重复同步。
        const alreadySynced = !attachmentOnly && matching !== undefined && matching.error === undefined &&
          matching.parent.status === 'done' && matching.collection === 'done' &&
          ['done', 'skipped'].includes(matching.attachment.status)
        const recordedPdf = state.pdfMaterial?.path ?? state.pdfFile
        const identityState = state.pdfEvidence?.identity?.state
        const singlePaperSync = paperIds !== undefined && paperIds.length === 1
        const batchSync = paperIds !== undefined && paperIds.length > 1
        let identityBlock: string | undefined
        let effectiveAttach = attach && selected.filesEditable !== false
        if (effectiveAttach && recordedPdf !== undefined) {
          if (identityState === 'conflict') {
            effectiveAttach = false
            identityBlock = 'PDF 正文 DOI 与记录不一致，未自动上传附件，请先核对文件'
          } else if (identityState === 'unknown' && !singlePaperSync) {
            effectiveAttach = false
            identityBlock = 'PDF 正文身份无法确认，未自动上传附件，请单篇同步或先核对文件'
          } else if ((identityState === undefined || identityState === 'unverified') && !singlePaperSync) {
            effectiveAttach = false
            identityBlock = 'PDF 正文身份未核实，未自动上传附件，请单篇同步或先核对文件'
          }
        }
        const pdfPath = effectiveAttach ? await this.ensureLocalPdf(paper, workspaceDir, recordedPdf) : recordedPdf
        if (identityBlock !== undefined) {
          transfer.attachment = { status: 'skipped', ...(pdfPath === undefined ? {} : { path: pdfPath }) }
          transfer.error = identityBlock
        }
        const save = (progress: ZoteroTransfer) => this.setZoteroTransfer(task, paper.paperId, progress)
        if (scope !== undefined && serverId !== undefined) {
          const material = state.pdfMaterial
          const expectedSha256 = material?.path === pdfPath ? material?.sha256 : undefined
          await new ZoteroResume(this.zoteroWrite, baseUrl, serverId, scope.prefix).sync(
            transfer, paper, tags, settings.zoteroTag, effectiveAttach,
            pdfPath, save, expectedSha256, attachmentOnly,
          )
        } else if (scope !== undefined && matching === undefined && !transfer.legacy &&
                   !state.zoteroTransfers?.some((entry) => entry.baseUrl === baseUrl)) {
          // 老版 Connector 首次导入。先保存待核对状态，失联后禁止盲目再次创建。
          let blocked = false
          try {
            const index = await fetchExistingIndex(localApiBase(baseUrl), scope.prefix)
            blocked = matchExisting(paper, index) !== undefined
          } catch {
            blocked = true
          }
          transfer.parent.status = 'check'
          transfer.legacy = true
          await save(transfer)
          if (blocked) {
            transfer.error = '目标分类已有候选题录，请在 Zotero 中核对原条目并按需补附件'
          } else {
            const result = await connector.sync([{ paper, tags, pdfPath }], {
              baseUrl, attachPdf: effectiveAttach, tag: settings.zoteroTag,
              targetId: selected.id, targetName: selected.name,
              onCheckpoint: async (stage) => {
                if (stage === 'attachment') {
                  transfer.attachment = { status: 'done', path: pdfPath, sha256: state.pdfMaterial?.sha256 }
                } else if (stage === 'parent') {
                  transfer.parent.status = 'done'
                } else {
                  transfer.collection = 'done'
                }
                await save(transfer)
              },
            })
            const item = result.items[0]
            transfer.parent.status = item?.parentSaved === true ? 'done' : 'check'
            transfer.collection = item?.ok === true ? 'done' : 'check'
            if (!item?.attached) {
              transfer.attachment = { status: effectiveAttach ? 'pending' : 'skipped', path: pdfPath }
            }
            transfer.error = item?.error ?? (result.messages.length > 0 ? result.messages.join('；') : undefined)
          }
        } else {
          transfer.error = '目前无法核验 Zotero 中的题录，请在目标分类按标题或标识核对；如需自动补传，请开启 Zotero 10 的本地 API 和写权限'
          if (pdfPath !== undefined) transfer.error += `（本地 PDF：${pdfPath}）`
        }
        if (identityBlock !== undefined && transfer.attachment.status !== 'done') {
          transfer.attachment = { status: 'skipped', ...(pdfPath === undefined ? {} : { path: pdfPath }) }
          transfer.error = identityBlock
        } else if (attach && selected.filesEditable === false && transfer.parent.status === 'done' &&
            transfer.attachment.status !== 'done') {
          transfer.attachment = { status: 'pending', path: pdfPath }
          transfer.error ??= `目标分类不可写入附件，请在 Zotero 中补传${pdfPath ? `（本地 PDF：${pdfPath}）` : ''}`
        }
        await save(transfer)
        const attached = transfer.attachment.status === 'done'
        const ok = transfer.parent.status === 'done' && transfer.collection === 'done' &&
          (!attachmentOnly || attached) && (attached || transfer.attachment.status === 'skipped' ||
            (transfer.attachment.status === 'pending' && pdfPath === undefined)) && transfer.error === undefined
        return { paperId: paper.paperId, ok, attached, parentSaved: transfer.parent.status === 'done',
          transfer, ...(ok ? {} : { error: transfer.error ?? '题录已处理，PDF 尚待获取或补传' }),
          ...(ok && alreadySynced
            ? { note: matching?.attachment.status === 'done'
              ? 'Zotero 中已有该条目及 PDF，无需重复同步'
              : 'Zotero 中已有该条目，无需重复同步' }
            : {}),
          ...(identityBlock === undefined ? {} : { note: identityBlock }),
        }
      }).finally(() => {
        if (this.zoteroSyncQueue.get(queueKey) === next) this.zoteroSyncQueue.delete(queueKey)
      })
      this.zoteroSyncQueue.set(queueKey, next)
      return next
    }))
    const failed = items.filter((item) => !item.ok)
    return {
      ok: failed.length === 0, items, failed: failed.length,
      saved: items.filter((item) => item.parentSaved).length,
      attached: items.filter((item) => item.attached).length,
      messages: failed.map((item) => item.error ?? 'Zotero 同步待核对'),
    }
  }

  private async setZoteroTransfer(task: SearchTask, paperId: string, transfer: ZoteroTransfer): Promise<void> {
    if (this.store.summary(task.id) === undefined) throw new SearchError('not_found', '任务已删除')
    const state = task.states[paperId] ?? emptyState()
    const previous = state.zoteroTransfers ?? []
    const { sha256 } = transfer.attachment
    if (sha256 !== undefined) {
      transfer.attachments = { ...transfer.attachments, [sha256]: { ...transfer.attachment } }
    }
    const error = transfer.error ?? (transfer.attachment.status === 'pending' ? 'PDF 尚待获取或补传' : undefined)
    const complete = transfer.parent.status === 'done' && transfer.collection === 'done' &&
      ['done', 'skipped'].includes(transfer.attachment.status) && error === undefined
    task.states[paperId] = {
      ...state,
      zoteroTransfers: [
        ...previous.filter((entry) => entry.targetId !== transfer.targetId ||
          (entry.serverId !== undefined ? entry.serverId !== transfer.serverId : entry.baseUrl !== transfer.baseUrl)),
        structuredClone(transfer),
      ],
      zoteroCollection: transfer.targetName,
      zoteroStatus: complete ? 'synced' : transfer.parent.status === 'done' ? 'partial' : 'failed',
      zoteroError: error,
    }
    await this.saveResearchChange(task)
  }

  /** 下载目录可写性测试（设置页）。 */
  async storageProbe(workspace?: string): Promise<StorageProbeResult> {
    const outcome = await probePdfRoot(workspace)
    if (outcome.writable) return { ok: true, root: outcome.root, writable: true }
    return {
      ok: false,
      root: outcome.root,
      writable: false,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    }
  }

  private async ensureLocalPdf(
    paper: Paper,
    workspace?: string,
    recordedPath?: string,
  ): Promise<string | undefined> {
    if (recordedPath !== undefined) {
      const recorded = await readSavedPdf(recordedPath)
      if (recorded !== null) return recordedPath
    }
    const localPath = join(resolvePdfRoot(workspace), readableFilename(paper))
    if ((await readSavedPdf(localPath)) !== null) return localPath
    const resolution = await resolvePdf(paper).catch(() => null)
    if (resolution === null || !resolution.ok || resolution.buffer === undefined) return undefined
    const saved = await persistPdf(resolution.buffer, this.store.root, paper, workspace)
    return saved.filePath
  }

  /**
   * 取 PMCID；论文自带时直接返回，否则按 PMID 用 ELink 反查。
   *
   * 查到后写回 `paper.ids.pmcid`：调用方随后的 `setPdfState` 会把任务一并落盘，
   * 卡片与论文页也能立即显示 PMC 入口。
   */
  private async ensureFullTextPmcid(
    paper: Paper,
    settings: ReturnType<typeof getSettings>,
  ): Promise<string> {
    const known = paper.ids.pmcid.trim()
    if (known !== '') return known
    if (!settings.enableEpmcFulltext && !settings.enablePmcFulltext) return ''
    if (paper.ids.pmid.trim() === '') return ''
    const pmcid = await resolvePmcid(paper, {
      contactEmail: settings.contactEmail,
      ncbiApiKey: settings.ncbiApiKey,
      timeoutMs: Math.min(settings.requestTimeoutMs, 12_000),
    }).catch(() => '')
    if (pmcid !== '') paper.ids.pmcid = pmcid
    return pmcid
  }

  private async commitPdfState(task: SearchTask, paperId: string, next: PaperState): Promise<void> {
    // 下载进行中任务被删除：不再写回，也不向客户端广播已删除的任务。
    if (this.store.summary(task.id) === undefined) return
    if (next.pdfStatus === 'downloaded' && next.pdfFile !== undefined) {
      pdfExistsCache.set(next.pdfFile, { exists: true, at: Date.now() })
    }
    task.states[paperId] = next
    task.rev += 1
    task.updatedAt = new Date().toISOString()
    await this.store.save(task)
    this.events.publish(toSummary(task))
  }

  private async setPdfState(
    task: SearchTask,
    paperId: string,
    patch: { pdfStatus?: PdfStatus; pdfError?: string; pdfFile?: string; pdfEvidence?: FullTextEvidence },
  ): Promise<void> {
    const current = task.states[paperId] ?? emptyState()
    const next: PaperState = { ...current }
    if (patch.pdfStatus !== undefined) next.pdfStatus = patch.pdfStatus
    if (patch.pdfError === undefined) delete next.pdfError
    else next.pdfError = patch.pdfError.slice(0, 300)
    if (patch.pdfFile === undefined) delete next.pdfFile
    else next.pdfFile = patch.pdfFile.slice(0, 1024)
    if (patch.pdfEvidence !== undefined) next.pdfEvidence = patch.pdfEvidence
    await this.commitPdfState(task, paperId, next)
  }

  /** 单源诊断：用固定短查询测一次连通性与延迟（不受冷却影响）。 */
  async probe(source: SourceId): Promise<ProbeResult> {
    if (!SOURCE_IDS.includes(source)) {
      throw new SearchError('bad_request', `未知数据源：${source}`)
    }
    const settings = getSettings()
    const started = Date.now()
    const result: ProbeResult = { target: source, ok: false, latencyMs: 0, count: 0 }
    try {
      const [outcome] = await searchSources({
        query: PROBE_QUERY,
        sources: [source],
        limit: 1,
        openAccessOnly: false,
        contactEmail: settings.contactEmail,
        timeoutMs: Math.min(settings.requestTimeoutMs, 20_000),
        bypassCooldown: true,
      })
      result.latencyMs = Date.now() - started
      if (outcome === undefined || !outcome.ok) {
        result.error = outcome?.error ?? '未返回结果'
      } else {
        result.ok = true
        result.count = outcome.records.length
      }
    } catch (error) {
      result.latencyMs = Date.now() - started
      result.error = error instanceof Error ? error.message : String(error)
    }
    const until = cooldownUntil(source)
    if (until > Date.now()) result.cooldownUntil = new Date(until).toISOString()
    return result
  }

  private async tryGet(id: string): Promise<SearchTask | undefined> {
    try {
      return await this.get(id)
    } catch {
      return undefined
    }
  }

  private async baseInfo(
    task: SearchTask,
  ): Promise<{ paperIds: ReadonlySet<string>; rev: number } | undefined> {
    if (task.fromTaskId === undefined) return undefined
    const base = await this.tryGet(task.fromTaskId)
    if (base === undefined) return undefined
    return { paperIds: new Set(base.result.papers.map((paper) => paper.paperId)), rev: base.rev }
  }

  /**
   * 供模型下载工具复用：`newOnly` 需要基准任务的论文集合才能与界面口径一致。
   * 直接暴露给工具层，避免下载范围解析和 `/results` 出现两套过滤逻辑。
   */
  async resolveDownloadFilter(id: string, filter: PaperFilter): Promise<PaperFilter> {
    return this.withBaseFilter(await this.get(id), filter)
  }

  /** `newOnly` 需要基准任务的论文集合；基准已删除时忽略该条件。 */
  private async withBaseFilter<T extends PaperFilter>(task: SearchTask, filter: T): Promise<T> {
    if (filter.newOnly !== true || task.fromTaskId === undefined) return filter
    const base = await this.tryGet(task.fromTaskId)
    if (base === undefined) return filter
    return {
      ...filter,
      newPaperIds: new Set(base.result.papers.map((paper) => paper.paperId)),
    }
  }

  dispose(): void {
    this.runner.cancelAll()
    for (const entry of this.rankJobs.values()) {
      if (entry.job.status === 'running') {
        entry.job.status = 'canceled'
        entry.controller.abort()
      }
    }
    void this.store.flush()
  }

  private begin(
    task: SearchTask,
    mode: 'new' | 'more' | 'current' | 'collect',
    origin: TaskOrigin = task.origin,
    workspace?: string,
    target?: PageTarget,
  ): Promise<SearchTask> {
    if (this.isRunning(task.id)) {
      throw new SearchError('conflict', '任务正在运行')
    }
    if (mode === 'new' || mode === 'current') this.abortRankingJob(task.id)
    const nextWorkspace = normalizeWorkspace(workspace)
    if (nextWorkspace !== undefined && nextWorkspace !== task.workspace) {
      task.workspace = nextWorkspace
      void this.store.save(task)
    }
    if (mode === 'more' && !target) {
      const round = activeRoundOf(task)
      const eligible = round?.evidence?.runs.filter(r => ['ready','error','rateLimited','timeout','canceled'].includes(r.progress.stopReason))
      if (!round || eligible?.length !== 1) throw new SearchError('bad_request','请在轮次执行明细中选择可继续的来源')
      const run = eligible[0]
      target = { roundId:round.id,queryId:run.queryId,source:run.source,pageNo:run.progress.lastCommittedPage+1 }
    }
    const queries = task.conditions.queries.filter(
      (query) => query.enabled && query.text.trim() !== '',
    )
    if (queries.length === 0) throw new SearchError('bad_request', '没有启用的检索式')

    if (mode === 'collect') {
      const round = activeRoundOf(task)
      if (!round?.evidence || !sameConditions(round, task)) throw new SearchError('conflict', '检索条件已变更，请先执行当前条件再续取')
    }

    const done = this.runner.start(
      task,
      {
        checkpoint: (current, change) => this.store.checkpoint(current,change),
        publish: (current) => {
          // 删除后这一轮收尾仍会 publish，跳过已删除任务，避免客户端又去打开它。
          if (this.store.summary(current.id) !== undefined) {
            this.events.publish(toSummary(current))
          }
        },
      },
      origin, target, mode === 'current', mode === 'collect',
    )
    return done.then(() => {
      if (getSettings().autoDownloadPdf) {
        void this.autoDownloadPdfs(task).catch((error: unknown) => {
          console.warn('[dsh-plugin-litsearch] 自动下载 PDF 失败：', error)
        })
      }
      return task
    })
  }

  /** 任务完成后按设置自动下载少量开放获取 PDF（上限 10 篇，避免长时间占用网络）。 */
  private async autoDownloadPdfs(task: SearchTask): Promise<void> {
    const targets = task.result.papers
      .filter((paper) => paper.pdfUrl !== '' || paper.ids.pmcid !== '' || paper.ids.arxivId !== '')
      .slice(0, 10)
    for (const paper of targets) {
      // 任务中途被删除时停止后续下载，避免继续往用户下载目录写文件。
      if (this.store.summary(task.id) === undefined) return
      const state = task.states[paper.paperId]
      const derived = deriveFullTextStatus(paper, state)
      if (derived.confirmed) continue
      await this.downloadPdf(task.id, paper.paperId, task.workspace).catch(() => undefined)
    }
  }

  private readConditions(
    input: CreateTaskInput,
    settings: ReturnType<typeof getSettings>,
  ): TaskConditions {
    const queries = normalizeQueries(input.query, input.queries)
    const sources = normalizeSources(input.sources, settings.defaultSources)
    const condition: TaskConditions = {
      ...readResearchOptions(input as unknown as Record<string, unknown>),
      queries,
      sources,
      openAccessOnly: input.openAccessOnly === true,
      language: input.language ?? settings.defaultLanguage,
      sort: input.sort ?? settings.defaultSort,
      pageSize: clampInt(input.pageSize ?? settings.defaultPageSize, 1, MAX_LIMIT),
    }
    if (input.yearFrom !== undefined) condition.yearFrom = input.yearFrom
    if (input.yearTo !== undefined) condition.yearTo = input.yearTo
    const types = normalizeTypes(input.types)
    if (types !== undefined) condition.types = types
    if (condition.yearFrom !== undefined && condition.yearTo !== undefined && condition.yearFrom > condition.yearTo) {
      throw new SearchError('bad_request', '起始年份不能晚于结束年份')
    }
    return condition
  }
}

function buildBasisContext(
  basis: { fromBatchId: string; aligned: string[]; offTopic: string[] },
  papersById: ReadonlyMap<string, Paper>,
): string[] {
  const label = (paperId: string): string => {
    const paper = papersById.get(paperId)
    return paper === undefined ? paperId : `${paperId}（${paper.title.slice(0, 120)}）`
  }
  const lines: string[] = ['参考用户对上一批推荐的反馈，重排相关度，但不得排除用户未标记的论文：']
  if (basis.aligned.length > 0) {
    lines.push(`- 用户标记为「符合方向」：${basis.aligned.slice(0, 20).map(label).join('；')}`)
  }
  if (basis.offTopic.length > 0) {
    lines.push(`- 用户标记为「偏题」：${basis.offTopic.slice(0, 20).map(label).join('；')}`)
  }
  return lines
}

function mergeConditions(
  current: TaskConditions,
  patch: NonNullable<TaskPatch['conditions']>,
): TaskConditions {
  const next: TaskConditions = {
    ...current,
    ...readResearchOptions(patch as Record<string, unknown>),
    queries: patch.queries === undefined ? current.queries : normalizeQueries(undefined, patch.queries),
    sources: normalizeSources(patch.sources, current.sources),
    pageSize: clampInt(patch.pageSize ?? current.pageSize, 1, MAX_LIMIT),
    openAccessOnly: patch.openAccessOnly ?? current.openAccessOnly,
    language: patch.language ?? current.language,
    sort: patch.sort ?? current.sort,
  }
  if (patch.yearFrom === null) delete next.yearFrom
  else if (patch.yearFrom !== undefined) next.yearFrom = patch.yearFrom
  if (patch.yearTo === null) delete next.yearTo
  else if (patch.yearTo !== undefined) next.yearTo = patch.yearTo
  if (patch.types === null) delete next.types
  else if (patch.types !== undefined) {
    const types = normalizeTypes(patch.types)
    if (types === undefined) delete next.types
    else next.types = types
  }
  if (next.yearFrom !== undefined && next.yearTo !== undefined && next.yearFrom > next.yearTo) {
    throw new SearchError('bad_request', '起始年份不能晚于结束年份')
  }
  return next
}

function normalizeQueries(query: string | undefined, queries: QueryInput[] | undefined): QueryBlock[] {
  const raw: QueryInput[] = []
  if (queries !== undefined && queries.length > 0) raw.push(...queries)
  else if (query !== undefined && query.trim() !== '') raw.push({ text: query })
  if (raw.length === 0) throw new SearchError('bad_request', '请至少提供一条检索式')
  if (raw.length > MAX_QUERIES) {
    throw new SearchError('bad_request', `检索式最多 ${MAX_QUERIES} 条`)
  }

  return raw.map((input, index) => {
    const text = input.text.trim()
    if (text === '') throw new SearchError('bad_request', `第 ${index + 1} 条检索式为空`)
    const name = input.name?.trim() ?? ''
    const blockSources = SOURCE_IDS.filter((id) => input.sources?.includes(id) === true)
    return {
      id: `q${index + 1}`,
      name: name === '' ? `检索式 ${index + 1}` : name,
      text,
      enabled: input.enabled !== false,
      ...(input.perSource === undefined ? {} : { perSource: { ...input.perSource } }),
      ...(blockSources.length === 0 ? {} : { sources: blockSources }),
    }
  })
}

function normalizeSources(
  requested: readonly string[] | undefined,
  fallback: readonly SourceId[],
): SourceId[] {
  const wanted = requested === undefined || requested.length === 0 ? fallback : requested
  const valid = SOURCE_IDS.filter((id) => wanted.includes(id))
  return valid.length === 0 ? [...SOURCE_IDS] : valid
}

function normalizeTypes(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined
  const seen = new Set<string>()
  for (const raw of values) {
    const value = raw.trim().slice(0, 40)
    if (value !== '') seen.add(value)
    if (seen.size >= MAX_TYPES) break
  }
  return seen.size === 0 ? undefined : [...seen]
}

function readTitle(title: string | undefined, conditions: TaskConditions): string {
  const explicit = title?.trim() ?? ''
  if (explicit !== '') return explicit.slice(0, MAX_TITLE)
  const first = conditions.queries[0]?.text ?? '未命名检索'
  const suffix = conditions.queries.length > 1 ? ` 等 ${conditions.queries.length} 条` : ''
  const base = first.length > 60 ? `${first.slice(0, 60)}…` : first
  return `${base}${suffix}`.slice(0, MAX_TITLE)
}

function inheritStates(base: SearchTask): Record<string, PaperState> {
  const states: Record<string, PaperState> = {}
  for (const [paperId, state] of Object.entries(base.states)) {
    // 分组是任务内概念，继承时只带筛读状态。
    const next: PaperState = { screening: state.screening }
    states[paperId] = next
  }
  return states
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(Math.floor(value), min), max)
}

function searchOriginsOf(task: SearchTask, paper: Paper): NonNullable<PaperDetail['searchOrigins']> {
  return task.rounds.flatMap((round) => {
    const candidates = savedRoundPapers(task, round).filter((entry) => entry.matchedQueries.length > 0)
    const exact = candidates.find((entry) => entry.paperId === paper.paperId)
    const matches = exact ? [exact] : candidates.filter((entry) => sameRisIdentity(entry, paper))
    if (matches.length !== 1) return []
    const matched = matches[0]
    const position = { roundId: round.id, roundIndex: round.index }
    const members = new Set(round.evidence?.groups.find((group) => group.paperId === matched.paperId)?.members)
    if (!members.size) return matched.hitSources.map((hit) => ({ ...position, source: hit.source }))
    return (round.evidence?.runs ?? []).flatMap((run) => {
      if (!run.pages.some((page) => page.committed?.hits.some((hit) => hit.status === 'kept' && members.has(hit.recordId)))) {
        return []
      }
      return [{
        ...position,
        source: run.source,
        query: round.conditions.queries.find((query) => query.id === run.queryId)?.text,
      }]
    })
  })
}

function findPaper(task: SearchTask, paperId: string): Paper {
  const resolved = resolvePaperId(task,paperId)
  const paper = task.result.papers.find((entry) => entry.paperId === resolved)
  if (paper === undefined) throw new SearchError('not_found', `任务里没有这篇文献：${paperId}`)
  return paper
}

/** 抓取 arXiv HTML 全文页（体积与超时都设上限，返回纯文本交给转义层）。 */
async function fetchHtmlPage(url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(5_000, timeoutMs))
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      },
    })
    if (!response.ok) {
      const code = response.status === 404 ? 'not_found' : 'upstream_error'
      throw new SearchError(code, `arXiv 全文返回 HTTP ${response.status}`)
    }
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > 6 * 1024 * 1024) {
      throw new SearchError('bad_request', 'arXiv 全文超过 6 MB，已跳过')
    }
    const text = await response.text()
    if (text.length > 6 * 1024 * 1024) {
      throw new SearchError('bad_request', 'arXiv 全文超过 6 MB，已跳过')
    }
    if (!/<body/iu.test(text)) {
      throw new SearchError('not_found', 'arXiv 没有可用的 HTML 全文')
    }
    return text
  } catch (error) {
    if (error instanceof SearchError) throw error
    if (controller.signal.aborted) {
      throw new SearchError('timeout', 'arXiv 全文请求超时')
    }
    throw new SearchError(
      'network_error',
      error instanceof Error ? error.message : String(error),
    )
  } finally {
    clearTimeout(timer)
  }
}

async function fetchEpmcXml(url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(5_000, timeoutMs))
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/xml,text/xml;q=0.9,*/*;q=0.5' },
    })
    if (!response.ok) {
      const code = response.status === 404 ? 'not_found' : 'upstream_error'
      throw new SearchError(code, `Europe PMC 返回 HTTP ${response.status}`)
    }
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > 6 * 1024 * 1024) {
      throw new SearchError('bad_request', 'Europe PMC 全文超过 6 MB，已跳过')
    }
    const text = await response.text()
    if (text.length > 6 * 1024 * 1024) {
      throw new SearchError('bad_request', 'Europe PMC 全文超过 6 MB，已跳过')
    }
    if (!text.includes('<body')) {
      throw new SearchError('not_found', 'Europe PMC 没有可用的全文 XML')
    }
    return text
  } catch (error) {
    if (error instanceof SearchError) throw error
    if (controller.signal.aborted) {
      throw new SearchError('timeout', 'Europe PMC 全文请求超时')
    }
    throw new SearchError(
      'network_error',
      error instanceof Error ? error.message : String(error),
    )
  } finally {
    clearTimeout(timer)
  }
}

function abortError(): Error {
  const error = new Error('请求已取消')
  error.name = 'AbortError'
  return error
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}
