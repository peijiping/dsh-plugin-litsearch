import { SearchCoverage } from './SearchCoverage'
/**
 * 任务 tab 正文：一个独立 tab 承载一次检索任务。
 *
 * 任务 id 从 tab 的资源地址解析（不依赖 layout 恢复的 params）；正文自己轮询
 * 运行中的任务，完成即停。关闭 tab 时 `tab.signal` 中止请求。
 */

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'

import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'

import type {
  AnnotationInput,
  ComparisonContext,
  PanelCommand,
  Paper,
  Screening,
  SortMode,
  TaskDetail,
  TaskStatsReport,
} from '../search/types'
import type { RankingListResult, RankingSnapshot } from '../search/ranking'
import {
  chooseDownloadDir,
  exportUrl,
  fetchPaper,
  fetchRanking,
  fetchRankings,
  fetchSearchReport,
  fetchTask,
  finishPanelCommand,
  supplementPaper,
  fetchStats,
  postViewSnapshot,
  type ResultsQuery,
  type ViewSnapshotBody,
} from './api'
import { RankDialog } from './RankDialog'
import { rememberTaskTitle, forgetTask } from './autoOpen'
import { CompareTab } from './CompareTab'
import { ConditionEditor } from './ConditionEditor'
import { ConditionSummary } from './ConditionSummary'
import { paperSummary, paperText, papersSummary, papersText, taskSummary, taskText } from './compose'
import { markConsumed, usePendingDownloadCommands } from './downloadCommandStore'
import { DownloadDialog, type BatchDownloadItem } from './DownloadDialog'
import { DownloadBatchBar } from './DownloadBatchBar'
import { MissingReportDialog } from './MissingReportDialog'
import { PdfIdentityDialog } from './PdfIdentityDialog'
import {
  cancelBatchDownload,
  closeBatchDownload,
  confirmBatchDownload,
  fillBatchItemTitles,
  isBatchDialogOwner,
  pauseBatchDownload,
  peekBatchDownload,
  refreshActiveBatch,
  registerBatchDialogOwner,
  resumeBatchDownload,
  retryBatchItem,
  retryRecoverableBatch,
  setBatchDir,
  stageBatchDownload,
  useBatchDownload,
  type BatchMeta,
  type RunHooks,
} from './batchDownloadStore'
import { NoticeBar } from './NoticeBar'
import { RisTools } from './RisTools'
import { ZoteroSyncDialog, type ZoteroCommandMeta } from './ZoteroSyncDialog'
import { markZoteroConsumed, usePendingZoteroCommands } from './zoteroCommandStore'
import { FullTextTab } from './FullTextTab'
import { GroupsTab } from './GroupsTab'
import {
  AlertIcon,
  ChatIcon,
  ChevronDownIcon,
  HistoryIcon,
  RunIcon,
  SpinnerIcon,
  SwitchIcon,
  ZoteroIcon,
} from './icons'
import { insertQuote, type InputActions } from './inline'
import { useHealth } from './health'
import { tpl, type Translate } from './locales'
import { NewTaskPlanPage } from './NewTaskPlanPage'
import { NotesTab } from './NotesTab'
import { OverviewTab } from './OverviewTab'
import { Pager } from './Pager'
import { RunProgressPanel } from './RunProgressPanel'
import { consumePanelCommand, usePanelCommands } from './panelCommands'
import { PaperCard } from './PaperCard'
import { BulkActionButton, BulkDownloadButton } from './BulkButtons'
import { RoundsDialog } from './RoundsDialog'
import { TaskFilters, FilterToggleButton, ActiveFilterChips, activeFilterCount } from './TaskFilters'
import { TaskListDialog } from './TaskListDialog'
import { SubmissionDialog } from './SubmissionDialog'
import { SubmissionCompare } from './SubmissionCompare'
import type { SubmissionSummary } from '../search/submission'
import {
  ACCENT,
  ERROR,
  linkButtonStyle,
  linkStyle,
  listStyle,
  panelStyle,
  statusStyle,
  titleStyle,
  toastErrorStyle,
  toastStackStyle,
  toastStyle,
} from './styles'
import { RESULT_PAGE_SIZE, useTask } from './useTask'

/** 任务 tab 的资源地址前缀（与 index.ts 的 openTask 一致）。 */
export const TASK_ADDRESS_PREFIX = 'dsh-resource://litsearch-task/'

type TabKey = 'results' | 'overview' | 'fulltext' | 'groups' | 'notes' | 'compare'

/** `useTabInfo` 中本组件用到的部分。 */
interface TabInfoLike {
  tab: {
    contentId?: string
    navigation?: { address?: string; params?: unknown }
    signal: AbortSignal
  }
}

interface Props {
  t: Translate
  useTabInfo(): TabInfoLike
  inputActions?: InputActions
  onOpenPaper?: (taskId: string, paperId: string, title: string) => void
  /** 从任务列表弹窗切换到另一个任务（宿主按地址去重，重复打开只聚焦）。 */
  onOpenTask?: (id: string, title: string) => void
  /** 当前任务被删除且没有别的任务可切换时，由宿主关闭这个任务 tab。 */
  onCloseTask?: (taskId: string) => void
  /** 从任务列表弹窗进入「新建检索任务」界面（宿主把任务页替换为新建主页）。 */
  onNewTask?: () => void
  /** 切换前记录的上一个任务；当前任务失效时可一键切回，避免困在错误页。 */
  currentSession?(): string | undefined
  getPreviousTask?: () => { id: string; title: string } | null
  /** 已下载文献：先复核文件仍在，再在右侧面板预览本地 PDF。 */
  onOpenLocal?: (taskId: string, paperId: string, path: string) => void
  /** 已下载文献：在系统文件管理器中定位 PDF。 */
  onRevealLocal?: (path: string) => void
}

export function taskIdFromAddress(address: string): string | null {
  if (!address.startsWith(TASK_ADDRESS_PREFIX)) return null
  const encoded = address.slice(TASK_ADDRESS_PREFIX.length)
  if (encoded === '' || encoded.includes('/')) return null
  try {
    return decodeURIComponent(encoded)
  } catch {
    return null
  }
}

function parseTaskId(info: TabInfoLike): string | null {
  return taskIdFromAddress(info.tab.navigation?.address || info.tab.contentId || '')
}

function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

/** `ResultsQuery` 的扁平投影：只保留已生效、可序列化的筛选值（不含排序，排序由视图快照单独携带）。 */
function snapshotFilters(filters: ResultsQuery): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(filters)) {
    if (
      key === 'offset' ||
      key === 'limit' ||
      key === 'sort' ||
      key === 'rankingId' ||
      key === 'recommendationBatchId'
    ) continue
    if (value === undefined || value === null || value === '' || value === false) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value
    }
  }
  return out
}

export function TaskPane({
  t,
  useTabInfo,
  inputActions,
  onOpenPaper,
  onOpenTask,
  onCloseTask,
  onNewTask,
  getPreviousTask,
  currentSession,
  onOpenLocal,
  onRevealLocal,
}: Props): ReactElement {
  const info = useTabInfo()
  const taskId = parseTaskId(info)
  const [filters, setFilters] = useState<ResultsQuery>({})
  const [tab, setTab] = useState<TabKey>('results')
  const [modelSupplement, setModelSupplement] = useState<(SupplementFeedback & { roundId?: string }) | null>(null)
  const panelCommands = usePanelCommands()
  const processingPanel = useRef(false)
  const sendingViewAck = useRef(false)
  const [viewCommand, setViewCommand] = useState<Extract<PanelCommand, { action: 'view' }> | null>(null)
  // 推荐批次（B04）已从面板下线：忽略遗留的 recommendationBatchId，回落到排序快照或普通排序。
  const viewFilters = useMemo<ResultsQuery>(() => {
    if (filters.recommendationBatchId === undefined) return filters
    const next = { ...filters }
    delete next.recommendationBatchId
    return next
  }, [filters])
  const view = useTask(taskId, info.tab.signal, RESULT_PAGE_SIZE, viewFilters)
  const health = useHealth()
  const bodyRef = useRef<HTMLDivElement>(null)
  const [toast, setToast] = useState<{
    text: string
    tone: 'info' | 'error'
    ms: number
  } | null>(null)
  const notify = (
    text: string,
    tone: 'info' | 'error' = 'info',
    ms = 4000,
  ): void => {
    setToast({ text, tone, ms })
  }
  /** 批量下载执行器住在模块级 store（按 taskId 隔离），组件卸载/重开弹窗不丢进度。 */
  const batch = useBatchDownload(taskId)
  const paneOwnerId = useId()
  useEffect(() => {
    if (taskId === null) return
    return registerBatchDialogOwner(taskId, paneOwnerId)
  }, [taskId, paneOwnerId])
  const ownsBatchDialog = isBatchDialogOwner(taskId, paneOwnerId)
  const downloads = batch.downloads
  const batchRunning = batch.running
  const batchBusy = batch.busy
  const [batchPicking, setBatchPicking] = useState(false)
  const [reportOpen, setReportOpen] = useState(false)
  const [reportBatchId, setReportBatchId] = useState<string | undefined>(undefined)
  const [reportReportId, setReportReportId] = useState<string | undefined>(undefined)
  const [identityPaperId, setIdentityPaperId] = useState<string | null>(null)
  /** Zotero 同步弹窗：单篇与批量共用，先选目标目录再同步，并展示逐篇结果。 */
  const [zoteroItems, setZoteroItems] = useState<readonly BatchDownloadItem[]>([])
  const [zoteroOpen, setZoteroOpen] = useState(false)
  /** 模型发起的同步：范围说明、原话与目标目录；手动操作时为 undefined。 */
  const [zoteroMeta, setZoteroMeta] = useState<ZoteroCommandMeta | undefined>(undefined)
  /** 待消费的模型指令；tab 未挂载时由模块级 store 暂存，focus 拉起后再消费。 */
  const pendingCommands = usePendingDownloadCommands(taskId)
  const pendingZoteroCommands = usePendingZoteroCommands(taskId)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  /** 结果页里见过的文献：跨页选中的条目做「加入对话」时要能拿到论文详情。 */
  const papersByIdRef = useRef<Map<string, Paper>>(new Map())
  const ids = [...selected]
  const [editingConditions, setEditingConditions] = useState(false)
  const [editingPlan, setEditingPlan] = useState(false)
  const [adjustingLimit, setAdjustingLimit] = useState(false)
  const [risFallback, setRisFallback] = useState<{
    ids: readonly string[]
    message: string
  } | null>(null)
  const [showRounds, setShowRounds] = useState(false)
  const [showSearchDetails, setShowSearchDetails] = useState(false)
  const [showSupplement, setShowSupplement] = useState(false)
  const [researchResult, setResearchResult] = useState<string | null>(null)
  const [showSubmission, setShowSubmission] = useState(false)
  const [modelComparison, setModelComparison] = useState<Extract<PanelCommand, { action: 'comparison' }> | null>(null)
  const [comparisonContext, setComparisonContext] = useState<ComparisonContext>()
  const comparisonAck = useRef<string | null>(null)
  const [compareMode, setCompareMode] = useState<'task' | 'submission'>('task')
  const [comparisonBaseline, setComparisonBaseline] = useState<SubmissionSummary>()
  const [showTaskList, setShowTaskList] = useState(false)
  /** 任务级全文统计：结果页覆盖率横幅与全文页台账共用同一份数据。 */
  const [overview, setOverview] = useState<TaskStatsReport | null>(null)
  const [filterOpen, setFilterOpen] = useState(false)
  const [rankDialogOpen, setRankDialogOpen] = useState(false)
  const [rankList, setRankList] = useState<RankingListResult>({ jobs: [], rankings: [] })
  const [rankTick, setRankTick] = useState(0)
  const [rankSnapshot, setRankSnapshot] = useState<RankingSnapshot | null>(null)
  const rankDoneJobs = useRef<Set<string>>(new Set())

  const detail = view.detail
  const activeRoundId = detail?.activeRoundId
  const filterCount = useMemo(() => activeFilterCount(filters), [filters])
  const filterActive = filterCount > 0
  // 排序只换顺序、不换结果集合，翻页更不该清空已选；只有换任务或改其它筛选条件才重置。
  const selectionScope = JSON.stringify({ ...filters, sort: undefined })

  useEffect(() => {
    setSelected(new Set())
  }, [taskId, activeRoundId, selectionScope])

  useEffect(() => {
    papersByIdRef.current.clear()
  }, [taskId, activeRoundId])

  // 每翻到一页就把文献并入缓存，跨页选中的条目在别的页上也能取到详情。
  useEffect(() => {
    for (const paper of view.page?.papers ?? []) papersByIdRef.current.set(paper.paperId, paper)
  }, [view.page])

  useEffect(() => {
    // 批量下载状态按 taskId 存在模块 store 里：切走不打断原任务的批次，也不误开新弹窗。
    setBatchPicking(false)
    setReportOpen(false)
    setIdentityPaperId(null)
  }, [taskId])

  // 读取 Host 活动 / 中断批次（只恢复展示，不自动执行）；模型直接创建批次时也能及时发现。
  useEffect(() => {
    if (taskId === null) return
    let stopped = false
    const refresh = (): void => {
      if (!stopped) void refreshActiveBatch(taskId)
    }
    refresh()
    const timer = setInterval(refresh, 2500)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [taskId])

  useEffect(() => {
    setEditingConditions(false)
    setEditingPlan(false)
    setAdjustingLimit(false)
    setShowSearchDetails(false)
    setShowSupplement(false)
    setRisFallback(null)
  }, [taskId, activeRoundId])

  useEffect(() => {
    if (detail !== null) rememberTaskTitle(detail.id, detail.title)
  }, [detail])

  // 任务已不存在：清掉本地标题 / 待打开缓存，标签标题回退为默认文案。
  useEffect(() => {
    if (taskId !== null && view.errorCode === 'not_found') forgetTask(taskId)
  }, [taskId, view.errorCode])

  // rev 变化（下载、筛读、重跑）后重取覆盖率，保证横幅与全文页一致。
  useEffect(() => {
    if (taskId === null) return undefined
    const controller = new AbortController()
    void fetchStats(taskId, {}, 'task', controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) setOverview(report)
      })
      .catch(() => {
        if (!controller.signal.aborted) setOverview(null)
      })
    return () => controller.abort()
  }, [taskId, detail?.rev])

  // 切任务或轮次时清掉覆盖率，避免横幅短暂显示旧数据。
  useEffect(() => {
    setOverview(null)
  }, [taskId, activeRoundId])

  const activeRankingId = filters.rankingId

  // B01：评估任务进度与快照元数据；运行中 1 秒刷新一次。
  useEffect(() => {
    if (taskId === null) {
      setRankList({ jobs: [], rankings: [] })
      return undefined
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    void (async () => {
      try {
        const result = await fetchRankings(taskId, controller.signal)
        if (controller.signal.aborted) return
        setRankList(result)
        const job = result.jobs[0]
        if (job?.status === 'running') {
          timer = setTimeout(() => setRankTick((value) => value + 1), 1000)
        } else if (job?.status === 'done' && !rankDoneJobs.current.has(job.jobId)) {
          rankDoneJobs.current.add(job.jobId)
          view.reload()
        }
      } catch {
        // 评估进度失败不阻塞结果页。
      }
    })()
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, detail?.rev, rankTick])

  // B01：加载当前排序快照；失效或错误时清空快照数据并提示。
  useEffect(() => {
    if (taskId === null || activeRankingId === undefined) {
      setRankSnapshot(null)
      return undefined
    }
    const controller = new AbortController()
    void (async () => {
      try {
        const snapshot = await fetchRanking(taskId, activeRankingId, controller.signal)
        if (!controller.signal.aborted) setRankSnapshot(snapshot)
      } catch (error) {
        if (controller.signal.aborted) return
        setRankSnapshot(null)
        notify(messageOf(error), 'error', 6000)
      }
    })()
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, activeRankingId, detail?.rev])

  // 切轮 / 切换任务：清空排序快照与推荐批次筛选。
  useEffect(() => {
    setFilters((previous) => {
      if (previous.rankingId === undefined && previous.recommendationBatchId === undefined) return previous
      const next = { ...previous }
      delete next.rankingId
      delete next.recommendationBatchId
      return next
    })
  }, [taskId, activeRoundId])

  useEffect(() => {
    if (toast === null) return
    const timer = setTimeout(() => setToast(null), toast.ms)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => setToast(null), [taskId])

  // 翻页或切换 tab 后回到内容顶部，避免停在上一页的滚动位置。
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 })
  }, [view.pageIndex, tab, activeRoundId])

  const insert = (paper: Paper): void => {
    const outcome = insertQuote(inputActions, paperText(t, paper), paperSummary(t, paper))
    if (outcome === 'inserted') notify(t('result.inserted'))
    else notify(t(outcome === 'no-editor' ? 'error.noEditor' : 'error.draftChanged'))
  }

  /** 跨页选中也要整批插入：优先用翻页时缓存的论文，缺的再按 id 补详情。 */
  const insertMany = (): void => {
    if (taskId === null || ids.length === 0) return
    const known = papersByIdRef.current
    const finish = (): void => {
      const papers = ids
        .map((paperId) => known.get(paperId))
        .filter((paper): paper is Paper => paper !== undefined)
      if (papers.length === 0) return
      const outcome = insertQuote(inputActions, papersText(t, papers), papersSummary(t, papers))
      if (outcome === 'inserted') notify(tpl(t('bulk.inserted'), { n: papers.length }))
      else notify(t(outcome === 'no-editor' ? 'error.noEditor' : 'error.draftChanged'))
    }
    const missing = ids.filter((paperId) => !known.has(paperId))
    if (missing.length === 0) {
      finish()
      return
    }
    void Promise.all(
      missing.map((paperId) =>
        fetchPaper(taskId, paperId)
          .then((loaded) => {
            known.set(paperId, loaded.paper)
          })
          .catch(() => undefined),
      ),
    ).then(finish)
  }

  /** 把任务 id 与当前条件带入会话草稿，新会话也能续接同一任务。 */
  const insertTask = (): void => {
    if (detail === null) return
    const outcome = insertQuote(inputActions, taskText(t, detail), taskSummary(t, detail))
    if (outcome === 'inserted') notify(t('task.inserted'))
    else notify(t(outcome === 'no-editor' ? 'error.noEditor' : 'error.draftChanged'))
  }

  /** 单篇下载也走批量弹窗：先确认保存目录，再开始下载。 */
  const downloadPaper = (paper: Paper): void => {
    if (taskId === null) return
    const source = paper.hitSources[0]?.source ?? paper.source ?? 'ris'
    const meta = [paper.venue, paper.year === null ? '' : String(paper.year)]
      .filter((part) => part !== '')
      .join(' · ')
    stageDownload([
      {
        paperId: paper.paperId,
        title: paper.title,
        source,
        ...(meta === '' ? {} : { meta }),
      },
    ])
  }

  /** 单篇 / 批量 / 模型指令共用一个弹窗：先选 Zotero 目录，再逐篇同步。 */
  const openZotero = (
    nextItems: readonly BatchDownloadItem[],
    meta?: ZoteroCommandMeta,
  ): void => {
    if (taskId === null || nextItems.length === 0) return
    setZoteroItems(nextItems)
    setZoteroMeta(meta)
    setZoteroOpen(true)
  }

  const zoteroPaper = (paper: Paper): void => {
    openZotero([{ paperId: paper.paperId, title: paper.title }])
  }

  const toggleSelect = (paperId: string): void => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(paperId)) next.delete(paperId)
      else next.add(paperId)
      return next
    })
  }

  /** 本页全选用并集：翻页可累加，不会把其它页已选的文献冲掉。 */
  const selectPage = (pageIds: readonly string[]): void => {
    if (pageIds.length === 0) return
    setSelected((previous) => {
      const next = new Set(previous)
      for (const paperId of pageIds) next.add(paperId)
      return next
    })
  }

  /** 取消全选：清空所有已选（含其它页）。 */
  const clearSelection = (): void => setSelected(new Set())

  const annotateMany = (patch: Partial<Pick<AnnotationInput, 'screening' | 'groupId'>>): void => {
    if (ids.length === 0) return
    // 改完筛选状态就清空选中：命中的文献可能被当前筛选移出列表，
    // 残留的选中会让批量条一直挂在那里。
    void view.annotate(ids.map((paperId) => ({ paperId, ...patch }))).then(() => {
      setSelected(new Set())
    })
  }

  /** Host 单次最多注解 50 篇，对比页整批纳入时分段提交。 */
  const includeMany = (paperIds: readonly string[]): void => {
    if (paperIds.length === 0) return
    void (async () => {
      for (let index = 0; index < paperIds.length; index += 50) {
        await view.annotate(
          paperIds.slice(index, index + 50).map((paperId) => ({ paperId, screening: 'included' })),
        )
      }
    })()
  }

  const batchRunHooks = (): RunHooks => ({
    timeoutError: t('batch.itemTimeout'),
    onDone: ({ ok, manual, failed, canceled }) => {
      if (canceled) return
      notify(
        tpl(t('bulk.downloadDone'), { ok, manual, failed }),
        failed > 0 ? 'error' : 'info',
        8000,
      )
      view.reload()
    },
  })

  /**
   * 打开下载框（或按 meta 直接开跑）。执行与状态保存在模块级 batchDownloadStore，
   * 同一任务已在跑时只把弹窗重新打开，不替换清单、不重置进度。
   */
  const stageDownload = (
    entries: readonly BatchDownloadItem[],
    meta: BatchMeta = { origin: 'panel' },
  ): void => {
    stageBatchDownload(taskId, entries, meta, detail?.downloadDir ?? '', batchRunHooks())
  }

  /** 用户确认目录后开始下载；此后弹窗直接显示进度。 */
  const confirmDownload = (): void => {
    if (batch.phase !== 'setup' || taskId === null || batch.running) return
    const dir = batch.dir.trim()
    if (dir !== '' && !looksLikeAbsoluteDir(dir)) {
      notify(t('batch.dirInvalid'), 'error', 6000)
      return
    }
    confirmBatchDownload(taskId, batchRunHooks())
  }

  /** 结果页选中项：标题优先取当前页，跨页选中的文献再异步补详情。 */
  const downloadMany = (): void => {
    if (taskId === null || ids.length === 0) return
    const known = new Map<string, string>()
    for (const paper of view.page?.papers ?? []) known.set(paper.paperId, paper.title)
    stageDownload(ids.map((paperId) => ({ paperId, title: known.get(paperId) ?? '' })))
    const missing = ids.filter((paperId) => !known.has(paperId))
    if (missing.length === 0) return
    void Promise.all(
      missing.map((paperId) =>
        fetchPaper(taskId, paperId)
          .then((loaded) => ({ id: paperId, title: loaded.paper.title }))
          .catch(() => undefined),
      ),
    ).then((loadedList) => {
      const titles = new Map<string, string>()
      for (const entry of loadedList) {
        if (entry !== undefined) titles.set(entry.id, entry.title)
      }
      fillBatchItemTitles(taskId, titles)
    })
  }

  /** 只有显式的「取消下载」才中止；关闭弹窗仍只隐藏，后台继续跑完。 */
  const cancelBatch = (): void => cancelBatchDownload(taskId)

  /** 关闭弹窗：选目录阶段释放占用，下载中只隐藏、后台继续跑完。 */
  const closeBatch = (): void => closeBatchDownload(taskId)

  /** 调宿主原生选目录框；结果回填到输入框，用户仍可手动编辑。 */
  const pickBatchDir = (): void => {
    if (batchPicking || taskId === null) return
    setBatchPicking(true)
    void chooseDownloadDir(batch.dir.trim() === '' ? batch.defaultDir : batch.dir)
      .then((result) => {
        if (result.cancelled) return
        if (result.path !== undefined && result.path !== '') setBatchDir(taskId, result.path)
      })
      .catch((error: unknown) => {
        notify(tpl(t('batch.pickFailed'), { message: messageOf(error) }), 'error', 8000)
      })
      .finally(() => setBatchPicking(false))
  }

  // 先上报已加载的页，再确认模型翻页完成，后续按页操作就能读到新视图。
  useEffect(() => {
    if (taskId === null || (viewCommand !== null && viewCommand.sessionId !== currentSession?.())) return undefined
    if (viewCommand !== null && view.error !== null && !view.loading) {
      void finishPanelCommand(viewCommand.commandId, viewCommand.sessionId, false, view.error).catch(() => undefined)
      processingPanel.current = false
      setViewCommand(null)
      consumePanelCommand(viewCommand.commandId)
      return undefined
    }
    if (view.detail === null || view.page === null || view.loading || view.page.rev !== view.detail.rev) return undefined
    const body: ViewSnapshotBody = {
      taskId,
      pageIndex: view.pageIndex,
      pageSize: view.pageSize,
      total: view.page.total,
      ...(filters.sort === undefined ? {} : { sort: filters.sort }),
      filters: snapshotFilters(filters),
      pagePaperIds: view.page.papers.map((paper) => paper.paperId),
      selectedIds: [...selected],
      roundId: view.detail.activeRoundId,
      ...(view.page.order?.rankingId === undefined ? {} : { rankingSnapshotId: view.page.order.rankingId }),
      ...(view.page.order?.batchId === undefined ? {} : { recommendationBatchId: view.page.order.batchId }),
      ...(view.page.order?.orderHash === undefined ? {} : { orderHash: view.page.order.orderHash }),
      rev: view.page.rev,
      comparison: tab === 'compare' ? comparisonContext : undefined,
    }
    const timer = setTimeout(() => {
      if (document.hidden || (viewCommand !== null && (viewCommand.sessionId !== currentSession?.() || sendingViewAck.current))) return
      if (viewCommand !== null) sendingViewAck.current = true
      void (async () => {
        try {
          const { saved } = await postViewSnapshot(body)
          if (saved && modelComparison && body.comparison && modelComparison.sessionId === currentSession?.() &&
            comparisonAck.current !== modelComparison.commandId) {
            const expected = modelComparison.comparison
            const reached = expected.mode === 'task' ? body.comparison.mode === 'task' && body.comparison.withTaskId === expected.report.withTaskId :
              body.comparison.mode === 'submission' && body.comparison.projectId === expected.baseline.projectId && body.comparison.id === expected.baseline.id &&
              body.comparison.category === expected.category && JSON.stringify(body.comparison.rounds) === JSON.stringify(expected.report.current.map(({ taskId, roundId }) => ({ taskId, roundId })))
            comparisonAck.current = modelComparison.commandId
            try {
              await finishPanelCommand(modelComparison.commandId, modelComparison.sessionId, reached, reached ? undefined : t('rounds.resultsUnavailable'))
            } finally {
              processingPanel.current = false
              consumePanelCommand(modelComparison.commandId)
            }
          }
          if (viewCommand !== null) {
            const reached = saved && (viewCommand.page ?? 1) === body.pageIndex + 1 && viewCommand.roundId === body.roundId
            await finishPanelCommand(viewCommand.commandId, viewCommand.sessionId, reached,
              reached ? undefined : t('rounds.resultsUnavailable'))
          }
        } catch (error) {
          if (modelComparison && modelComparison.sessionId === currentSession?.() && comparisonAck.current !== modelComparison.commandId) {
            comparisonAck.current = modelComparison.commandId
            await finishPanelCommand(modelComparison.commandId, modelComparison.sessionId, false, messageOf(error)).catch(() => undefined)
            processingPanel.current = false
            consumePanelCommand(modelComparison.commandId)
          }
          if (viewCommand !== null) {
            await finishPanelCommand(viewCommand.commandId, viewCommand.sessionId, false, messageOf(error)).catch(() => undefined)
          }
        } finally {
          if (viewCommand !== null) {
            sendingViewAck.current = false
            processingPanel.current = false
            setViewCommand(null)
            consumePanelCommand(viewCommand.commandId)
          }
        }
      })()
    }, 400)
    return () => clearTimeout(timer)
  }, [taskId, view.detail, view.page, view.loading, view.error, view.pageIndex, view.pageSize, filters, selected, viewCommand, currentSession, t, modelComparison, comparisonContext, tab])

  useEffect(() => {
    if (taskId === null || processingPanel.current) return
    const command = panelCommands.find((entry) =>
      (entry.action === 'comparison' || entry.action === 'view' || (entry.action === 'research' && researchResult === null) || (entry.action === 'supplement' && modelSupplement === null)) &&
      entry.taskId === taskId && entry.sessionId === currentSession?.())
    if (command === undefined || (command.action !== 'view' && command.action !== 'supplement' && command.action !== 'research' && command.action !== 'comparison')) return
    processingPanel.current = true
    void (async () => {
      let awaitingView = false
      try {
        if (command.action === 'comparison') {
          setCompareMode(command.comparison.mode)
          setComparisonBaseline(command.comparison.mode === 'submission' ? command.comparison.baseline : undefined)
          setModelComparison(command)
          setShowSubmission(false)
          setShowRounds(false)
          setTab('compare')
          awaitingView = true
          return
        } else if (command.action === 'research') {
          setResearchResult(command.message)
          view.reload()
        } else if (command.action === 'supplement') {
          setTab('results')
          setModelSupplement({ status: command.status, message: command.message, roundId: command.roundId })
          view.reload()
        } else {
          const next = await fetchTask(taskId, info.tab.signal)
          if (command.sessionId !== currentSession?.() || info.tab.signal?.aborted === true) {
            throw new Error(t('task.openFailed').replace('{message}', taskId))
          }
          if (command.roundId !== next.activeRoundId) throw new Error(t('rounds.resultsUnavailable'))
          const nextFilters = command.reset ? {} : command.filters as ResultsQuery | undefined
          if (nextFilters !== undefined) setFilters(nextFilters)
          setTab(command.tab ?? 'results')
          setShowRounds(false)
          view.showRound(next, (command.page ?? 1) - 1, nextFilters)
          awaitingView = true
          setViewCommand(command)
          return
        }
        await finishPanelCommand(command.commandId, command.sessionId, true)
      } catch (error) {
        const message = messageOf(error)
        await finishPanelCommand(command.commandId, command.sessionId, false, message).catch(() => undefined)
        notify(message, 'error')
      } finally {
        if (!awaitingView) {
          processingPanel.current = false
          consumePanelCommand(command.commandId)
        }
      }
    })()
  }, [taskId, panelCommands, modelSupplement, researchResult, currentSession, info.tab.signal])

  // 消费模型下载指令：始终串行。上一轮没跑完（含停在选目录）就留在 store
  // 队列里，空闲后自动接着处理下一条，不丢也不重复。
  useEffect(() => {
    if (taskId === null || peekBatchDownload(taskId).busy || batchBusy || batchRunning) return
    const command = pendingCommands[0]
    if (command === undefined) return
    if (command.paperIds.length === 0) {
      markConsumed(command.commandId)
      notify(t('batch.empty'))
      return
    }
    const byId = new Map(command.items.map((item) => [item.paperId, item]))
    const items: BatchDownloadItem[] = command.paperIds.map((paperId) => {
      const item = byId.get(paperId)
      return {
        paperId,
        title: item?.title ?? papersByIdRef.current.get(paperId)?.title ?? '',
        ...(item?.source === undefined ? {} : { source: item.source }),
        ...(item?.meta === undefined ? {} : { meta: item.meta }),
      }
    })
    markConsumed(command.commandId)
    stageDownload(items, {
      origin: 'model',
      commandId: command.commandId,
      scopeLabel: command.scopeLabel,
      reason: command.reason,
      ...(command.dir === undefined ? {} : { dir: command.dir }),
    })
    // stageDownload 每次渲染都是新函数，故意不进依赖：占用状态靠
    // peekBatchDownload(taskId).busy 同步拦截，空闲后靠 batchBusy 变化重新消费队列。
  }, [taskId, pendingCommands, batchBusy, batchRunning])

  // 消费模型 Zotero 指令：同步弹窗同时只能跑一批，弹窗开着时指令留在队列里，
  // 关闭后自动接着消费下一条（与下载队列互不干扰）。tab 未挂载时由 store 暂存。
  useEffect(() => {
    if (taskId === null || zoteroOpen) return
    const command = pendingZoteroCommands[0]
    if (command === undefined) return
    if (command.paperIds.length === 0) {
      markZoteroConsumed(command.commandId)
      notify(t('zotero.dialog.modelEmpty'))
      return
    }
    const byId = new Map(command.items.map((item) => [item.paperId, item]))
    const items: BatchDownloadItem[] = command.paperIds.map((paperId) => {
      const item = byId.get(paperId)
      return {
        paperId,
        title: item?.title ?? papersByIdRef.current.get(paperId)?.title ?? '',
        ...(item?.source === undefined ? {} : { source: item.source }),
        ...(item?.meta === undefined ? {} : { meta: item.meta }),
      }
    })
    markZoteroConsumed(command.commandId)
    openZotero(items, {
      origin: 'model',
      commandId: command.commandId,
      scopeLabel: command.scopeLabel,
      reason: command.reason,
      ...(command.target === undefined ? {} : { initialTarget: command.target }),
      autoStart: command.autoStart,
    })
    // openZotero 每次渲染都是新函数，故意不进依赖：zoteroOpen 变化即代表
    // 弹窗已关闭，可以消费下一条；运行中的弹窗靠 zoteroOpen 拦截。
  }, [taskId, pendingZoteroCommands, zoteroOpen])

  const zoteroIds = (paperIds: readonly string[]): void => {
    if (taskId === null || paperIds.length === 0) return
    // 标题优先取当前页与已加载过的文献；跨页未加载的先留空，由弹窗显示「无标题」。
    const known = new Map<string, string>()
    for (const paper of view.page?.papers ?? []) known.set(paper.paperId, paper.title)
    for (const paper of papersByIdRef.current.values()) {
      if (!known.has(paper.paperId)) known.set(paper.paperId, paper.title)
    }
    openZotero(paperIds.map((paperId) => ({ paperId, title: known.get(paperId) ?? '' })))
  }

  const zoteroMany = (): void => zoteroIds(ids)

  const taskListDialog = (
    <TaskListDialog
      t={t}
      open={showTaskList}
      onClose={() => setShowTaskList(false)}
      currentTaskId={taskId}
      onOpenTask={onOpenTask ?? (() => undefined)}
      {...(onNewTask === undefined ? {} : { onCreateNew: onNewTask })}
      onCurrentRemoved={(fallback) => {
        if (fallback !== null) onOpenTask?.(fallback.id, fallback.title)
        else if (taskId !== null) onCloseTask?.(taskId)
      }}
    />
  )

  // 切换前预检没拦住（例如在别处被删）或布局恢复指向了已清理的任务：
  // 不展示裸报错，改为「任务不存在」卡片 + 明确的恢复入口。
  const missing = taskId === null || view.errorCode === 'not_found'
  const back = getPreviousTask?.() ?? null

  // 方案编辑器：与新建页同一个组件，载入 task.plan；保存为当前任务的新轮草稿。
  if (editingPlan && detail !== null && taskId !== null && detail.plan !== undefined) {
    return (
      <div className="ls-root ls-task-panel" style={TASK_PANEL_STYLE}>
        <NoticeBar t={t} />
        <NewTaskPlanPage
          key={`${detail.id}:${detail.plan.planId}:${detail.plan.version}:${detail.rev}`}
          t={t}
          {...(health === null ? {} : { defaultLimit: health.settings.taskMaxPapers })}
          initialPlan={{
            ...detail.plan,
            ...(detail.plan.collectionMode === undefined && detail.conditions.collectionMode !== undefined
              ? { collectionMode: detail.conditions.collectionMode }
              : {}),
            ...(detail.plan.collectionLimit === undefined && detail.conditions.collectionLimit !== undefined
              ? { collectionLimit: detail.conditions.collectionLimit }
              : {}),
            ...(detail.plan.pageBudget === undefined && detail.conditions.pageBudget !== undefined
              ? { pageBudget: detail.conditions.pageBudget }
              : {}),
          }}
          {...(adjustingLimit ? { initialStep: 3, focusLimit: true } : {})}
          taskContext={{ id: detail.id, title: detail.title, rev: detail.rev }}
          onOpenTask={onOpenTask ?? (() => undefined)}
          onCancel={() => setEditingPlan(false)}
          onSaved={() => {
            setEditingPlan(false)
            setEditingConditions(false)
            notify(t('condition.saved'))
            view.reload()
          }}
        />
        {taskListDialog}
      </div>
    )
  }

  if (detail === null || taskId === null) {
    return (
      <div className="ls-root" style={MISSING_PANEL_STYLE}>
        <NoticeBar t={t} />
        {view.loading && !missing ? (
          <div style={statusStyle}>{t('task.loading')}</div>
        ) : missing ? (
          <>
            <div style={MISSING_CARD_STYLE}>
              <div style={MISSING_TITLE_STYLE}>{t('task.notFound')}</div>
              {taskId !== null && (
                <div style={statusStyle}>{tpl(t('task.missingId'), { id: taskId })}</div>
              )}
              <div style={statusStyle}>{t('task.missingHint')}</div>
              <div style={MISSING_ACTIONS_STYLE}>
                {back !== null && back.id !== taskId && (
                  <Button className="ls-btn ls-btn-primary ls-btn-compact"
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => onOpenTask?.(back.id, back.title)}
                  >
                    {t('task.backToPrevious')}
                  </Button>
                )}
                <Button className="ls-btn ls-btn-ghost ls-btn-compact"
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => setShowTaskList(true)}
                >
                  {t('task.openList')}
                </Button>
                {taskId !== null && (
                  <Button className="ls-btn ls-btn-text ls-btn-compact"
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => onCloseTask?.(taskId)}
                  >
                    {t('task.closeTab')}
                  </Button>
                )}
              </div>
            </div>
            {taskListDialog}
          </>
        ) : (
          <>
            <div style={{ ...statusStyle, color: ERROR }}>{view.error ?? t('task.notFound')}</div>
            <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={() => view.reload()}>
              {t('task.retry')}
            </Button>
          </>
        )}
      </div>
    )
  }

  const active = detail.status === 'running' || detail.status === 'queued'
  const isEmptyDraft = detail.status === 'draft' && detail.result.totalLoaded === 0
  /** 执行查询按钮的忙碌态：任务在跑，或本轮重跑请求尚未返回。 */
  const running = active || view.busy
  const roundCount = detail.roundCount ?? 0
  const failed = detail.result.sources.filter((source) => !source.ok && !source.skipped)
  const skipped = detail.result.sources.filter((source) => source.skipped)
  const page = view.page
  const pageIds = page?.papers.map((paper) => paper.paperId) ?? []
  const rankItemById = new Map((rankSnapshot?.items ?? []).map((item) => [item.paperId, item]))
  const latestRanking = rankList.rankings.at(-1)
  const activeRankingMeta = activeRankingId === undefined
    ? undefined
    : rankList.rankings.find((meta) => meta.id === activeRankingId)
  const rankSortCount = (activeRankingId === undefined
    ? undefined
    : activeRankingMeta?.counts.evaluated ?? (rankSnapshot?.id === activeRankingId ? rankSnapshot.counts.evaluated : undefined))
    ?? latestRanking?.counts.evaluated ?? rankSnapshot?.counts.evaluated ?? 0
  // 快照下拉：新的在前；若当前 rankingId 不在列表中（如跨轮残留）也补一项兜底。
  const rankingSnapshots = rankList.rankings.slice().reverse()
  const hasActiveRankingOption = activeRankingId === undefined
    || rankList.rankings.some((meta) => meta.id === activeRankingId)
  /** 当前生效的排序：AI 推荐 / 面板选择 / 任务默认。 */
  const sortValue: string = activeRankingId !== undefined
    ? '__ai__'
    : filters.sort ?? detail.conditions.sort
  const startRankingFromDialog = (): void => {
    setRankTick((value) => value + 1)
  }
  // 覆盖率恒为任务级口径（scope=task），不随结果页筛选变化。
  const coverage = overview?.fullText
  const overviewAvailable =
    coverage === undefined ? 0 : coverage.available + coverage.downloaded + coverage.htmlOnly
  const overviewRate =
    overview === null || overview.loaded === 0
      ? 0
      : Math.round((overviewAvailable / overview.loaded) * 100)

  // 右栏：当前轮次的进度 / 结果与提醒。
  const rounds = detail.rounds ?? []
  const currentRound = rounds.find((round) => round.id === activeRoundId) ?? rounds.at(-1)
  const collectionModeLabel = t((currentRound?.conditions ?? detail.conditions).collectionMode === 'continuous'
    ? 'research.continuous' : 'research.preview')
  const currentRoundNo = currentRound?.index ?? roundCount
  const roundLine = active
    ? currentRoundNo > 0
      ? detail.progress === undefined
        ? tpl(t('task.roundRunning'), { round: currentRoundNo })
        : tpl(t('task.roundRunningDetail'), {
            round: currentRoundNo,
            i: detail.progress.queryIndex,
            n: detail.progress.queryTotal,
          })
      : detail.progress === undefined
        ? t('task.running')
        : tpl(t('task.progress'), {
            i: detail.progress.queryIndex,
            n: detail.progress.queryTotal,
          })
    : currentRoundNo > 0
      ? tpl(t('task.roundLine'), {
          round: currentRoundNo,
          status: t(`task.status.${currentRound?.status ?? detail.status}`),
          date: formatDate(currentRound?.startedAt ?? currentRound?.createdAt ?? detail.createdAt),
        })
      : tpl(t('task.roundStatusLine'), {
          status: t(`task.status.${detail.status}`),
          date: formatDate(detail.createdAt),
        })
  const statsLine = tpl(t('task.resultStats'), {
    raw: detail.stats.rawHits,
    deduped: detail.stats.deduped,
    loaded: detail.result.totalLoaded,
  })
  const failedLine = failed
    .map((source) =>
      tpl(t('error.sourceFailed'), {
        source: t(`source.${source.id}`),
        message: source.error ?? '',
      }),
    )
    .join('；')
  const skippedLine = tpl(t('task.sourceSkipped'), {
    sources: skipped.map((source) => t(`source.${source.id}`)).join(t('task.sourceListSeparator')),
  })

  // tab 用非 button 容器渲染：宿主的 button 全局样式会给未选中项画出深色底线。
  const tabItems: { key: TabKey; label: string }[] = [
    { key: 'results', label: tpl(t('tab.results'), { n: page?.total ?? detail.result.totalLoaded }) },
    { key: 'overview', label: t('tab.overview') },
    { key: 'fulltext', label: t('tab.fulltext') },
    { key: 'groups', label: t('tab.groups') },
    { key: 'notes', label: t('tab.notes') },
    { key: 'compare', label: t('tab.compare') },
  ]

  return (
    <div className="ls-root ls-task-panel" style={TASK_PANEL_STYLE}>
      <NoticeBar t={t} />
      <header className="ls-task-head" style={HEADER_STYLE}>
        <div style={HEADER_TOP_STYLE}>
          <div style={HEADER_LEAD_STYLE}>
            <div className="ls-page-title" style={HEADER_TITLE_STYLE}>
              {detail.title}
            </div>
            <Button
              variant="outline"
              size="sm"
              type="button"
              className="ls-btn ls-btn-quiet ls-task-switch"
              style={HEADER_BTN_STYLE}
              title={t('taskList.switch')}
              aria-label={t('taskList.switch')}
              onClick={() => setShowTaskList(true)}
            >
              <SwitchIcon />
            </Button>
          </div>
          <div className="ls-task-actions" style={HEADER_ACTIONS_STYLE}>
            <Button
              variant="outline"
              size="sm"
              type="button"
              className="ls-btn ls-btn-ghost"
              style={HEADER_BTN_STYLE}
              title={running ? t('task.running') : t('task.runQueryHint')}
              disabled={running}
              onClick={() => {
                void view.rerun()
              }}
            >
              <span style={RUN_ICON_STYLE} aria-hidden>
                {running ? <SpinnerIcon /> : <RunIcon />}
              </span>
              {t('task.runQuery')}
            </Button>
            <Button variant="outline" size="sm" type="button" style={HEADER_BTN_STYLE}
              className="ls-btn ls-btn-ghost" onClick={() => setShowSubmission(true)}>
              {t('submission.create')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              type="button"
              className="ls-btn ls-btn-ghost"
              style={HEADER_BTN_STYLE}
              title={t('rounds.open')}
              onClick={() => setShowRounds(true)}
            >
              <HistoryIcon />
              {currentRoundNo > 0
                ? tpl(t('task.roundsButton'), { round: currentRoundNo })
                : t('rounds.open')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              type="button"
              className="ls-btn ls-btn-quiet"
              style={HEADER_BTN_STYLE}
              title={t('task.insertToChatHint')}
              onClick={insertTask}
            >
              <ChatIcon />
              {t('task.insertToChat')}
            </Button>
          </div>
        </div>
        {detail.plan !== undefined ? (
          <TaskPlanSummary
            t={t}
            detail={detail}
            disabled={active}
            collectionModeLabel={collectionModeLabel}
            onEdit={() => { setAdjustingLimit(false); setEditingPlan(true) }}
          />
        ) : (
          <div className="ls-task-condition-line">
            <span>{detail.conditions.sources.map((source) => t(`source.${source}`)).join(' / ')}</span>
            <span>{detail.conditions.yearFrom === undefined && detail.conditions.yearTo === undefined
              ? t('condition.year.any')
              : detail.conditions.yearFrom === undefined
                ? tpl(t('condition.year.to'), { n: detail.conditions.yearTo! })
                : detail.conditions.yearTo === undefined
                  ? tpl(t('condition.year.from'), { n: detail.conditions.yearFrom })
                  : tpl(t('condition.year.range'), { from: detail.conditions.yearFrom, to: detail.conditions.yearTo })}</span>
            <span className="ls-task-collection-mode" title={`${t('research.mode')}：${collectionModeLabel}`}>
              {collectionModeLabel}
            </span>
            <Button className="ls-btn ls-btn-text" type="button" variant="outline" size="sm"
              disabled={active}
              onClick={() => { setAdjustingLimit(false); setEditingConditions(true) }}>
              {t('condition.edit')}
            </Button>
          </div>
        )}
        <SearchCoverage key={detail.id} t={t} detail={detail} active={active}
          open={showSearchDetails} onOpenChange={setShowSearchDetails}
          statusLine={active ? roundLine : undefined}
          onEditConditions={() => {
            setAdjustingLimit(true)
            detail.plan !== undefined ? setEditingPlan(true) : setEditingConditions(true)
          }}
          onChange={() => view.reload()}>
          <div className="ls-search-detail-meta">
            <p>{tpl(t('task.meta'), { origin: t(`task.origin.${detail.origin}`), date: formatDate(detail.createdAt) })}</p>
            <p>{roundLine}</p>
            {!isEmptyDraft && <p>{statsLine}</p>}
            {failed.length > 0 && <p style={{ color: ERROR }}>{failedLine}</p>}
            {skipped.length > 0 && <p>{skippedLine}</p>}
            {detail.error !== undefined && <p style={{ color: ERROR }}>{detail.error}</p>}
          </div>
          <details>
            <summary>{t('condition.details')}</summary>
            <ConditionSummary t={t} conditions={currentRound?.conditions ?? detail.conditions}
              {...(detail.fromTaskId === undefined ? {} : { fromTaskId: detail.fromTaskId })} />
          </details>
          {!!detail.steps?.length && <details>
            <summary>{t('task.progress.fetchDetails')}</summary>
            <RunProgressPanel t={t} steps={detail.steps} expanded />
          </details>}
        </SearchCoverage>
        {!active && (detail.error !== undefined || failed.length > 0) && (
          <div className="ls-task-error" role="alert">{detail.error ?? failedLine}</div>
        )}
      </header>

      {editingConditions && detail.plan === undefined && (
        <ConditionEditor
          t={t}
          detail={detail}
          focusLimit={adjustingLimit}
          onCancel={() => {
            setEditingConditions(false)
          }}
          onSaved={() => {
            setEditingConditions(false)
            notify(t('condition.saved'))
            view.reload()
          }}
        />
      )}

      {(toast !== null || risFallback !== null) && (
        <div style={toastStackStyle}>
          {toast !== null && (
            <div
              role={toast.tone === 'error' ? 'alert' : 'status'}
              style={{
                ...toastStyle,
                ...(toast.tone === 'error' ? toastErrorStyle : null),
              }}
            >
              {toast.text}
            </div>
          )}

          {risFallback !== null && (
            <div style={RIS_FALLBACK_STYLE}>
              <span style={{ minWidth: 0 }}>
                {tpl(t('pdf.zoteroFallback'), { message: risFallback.message })}
              </span>
              <a
                href={exportUrl(taskId, 'ris', {}, risFallback.ids)}
                download
                style={RIS_FALLBACK_LINK_STYLE}
              >
                {t('pdf.zoteroFallbackLink')}
              </a>
              <button
                type="button"
                style={RIS_FALLBACK_BUTTON_STYLE}
                onClick={() => setRisFallback(null)}
              >
                {t('pdf.zoteroFallbackDismiss')}
              </button>
            </div>
          )}
        </div>
      )}

      {view.error !== null && detail.result.totalLoaded > 0 && (
        <div style={{ ...statusStyle, color: ERROR }}>{view.error}</div>
      )}

      <div className="ls-seg ls-task-tabs" style={TAB_ROW_STYLE}>
        {tabItems.map((item) => (
          <div
            key={item.key}
            className="ls-seg-item"
            role="tab"
            aria-selected={tab === item.key}
            aria-current={tab === item.key ? 'page' : undefined}
            tabIndex={0}
            style={tab === item.key ? TAB_ACTIVE_STYLE : TAB_STYLE}
            onClick={() => setTab(item.key)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                setTab(item.key)
                return
              }
              // 隐藏了滚动条，方向键是窄面板里唯一可靠的切换方式。
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault()
                const sibling =
                  event.key === 'ArrowRight'
                    ? event.currentTarget.nextElementSibling
                    : event.currentTarget.previousElementSibling
                if (sibling instanceof HTMLElement) {
                  sibling.focus()
                  sibling.click()
                }
              }
            }}
          >
            {item.label}
          </div>
        ))}
      </div>

      <DownloadBatchBar
        t={t}
        taskId={taskId}
        hooks={batchRunHooks()}
        onOpenReport={(id) => {
          setReportBatchId(undefined)
          setReportReportId(id)
          setReportOpen(true)
        }}
      />

      <div ref={bodyRef} style={SCROLL_BODY_STYLE}>
        {tab === 'results' ? (
        <>
          {modelSupplement !== null && (
            <SupplementResultDialog
              t={t}
              feedback={modelSupplement}
              onClose={() => setModelSupplement(null)}
              onViewSupplements={modelSupplement.roundId !== detail.activeRoundId ? undefined : () => {
                setFilters({ supplementedOnly: true })
                setModelSupplement(null)
              }}
            />
          )}
          {isEmptyDraft ? (
            <>
              <div className="ls-draft-tools"><RisTools key={`ris:${taskId}`} t={t} taskId={taskId} onSupplement={() => setShowSupplement(true)}
                onCommitted={() => { view.goToPage(0); view.reload() }} /></div>
              <div style={statusStyle}>{t('task.draftEmpty')}</div>
            </>
          ) : (
            <div className="ls-results-toolbar" style={COVERAGE_WRAP_STYLE}>
              <div className="ls-results-toolbar-row" style={COVERAGE_ROW_STYLE}>
                {(detail.stats.supplemented ?? 0) > 0 && (
                  <span>{tpl(t('supplement.count'), { n: detail.stats.supplemented ?? 0 })}</span>
                )}
                {overview !== null && (
                  <button
                    type="button"
                    title={t('fulltext.btnMissingReport')}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--ls-accent-ink)',
                      cursor: 'pointer',
                      padding: 0,
                      fontSize: 12,
                      fontWeight: 600,
                    }}
                    onClick={() => {
                      setReportBatchId(undefined)
                      setReportReportId(undefined)
                      setReportOpen(true)
                    }}
                  >
                    {tpl(t('fulltext.coverageBar'), {
                      available: overviewAvailable,
                      total: overview.loaded,
                      rate: overviewRate,
                    })}
                  </button>
                )}
                {detail.fromTaskId !== undefined && (
                  <NewOnlyPill t={t} filters={filters} onChange={setFilters} />
                )}
                <FilterToggleButton
                  t={t}
                  count={filterCount}
                  onClick={() => setFilterOpen(true)}
                />
                <ActiveFilterChips
                  t={t}
                  value={filters}
                  queries={detail.conditions.queries}
                  groups={detail.groups}
                  onChange={setFilters}
                />
                <div className="ls-results-actions">
                  <Button
                    className="ls-btn ls-btn-ghost ls-btn-compact"
                    type="button"
                    variant="outline"
                    size="sm"
                    title={t('rank.openHint')}
                    onClick={() => setRankDialogOpen(true)}
                  >
                    {t('rank.open')}
                  </Button>
                  <RisTools key={`ris:${taskId}`} t={t} taskId={taskId} onSupplement={() => setShowSupplement(true)}
                    onCommitted={() => { view.goToPage(0); view.reload() }} />
                  <ExportMenu t={t} taskId={taskId} filters={filters} onDownloadSearchLog={async () => {
                    try {
                      const report = await fetchSearchReport(detail.id, detail.activeRoundId)
                      const url = URL.createObjectURL(new Blob([report], { type: 'text/markdown;charset=utf-8' }))
                      const link = document.createElement('a')
                      link.href = url
                      link.download = `${detail.id}-${detail.activeRoundId ?? 'draft'}-search.md`
                      link.click()
                      setTimeout(() => URL.revokeObjectURL(url), 1000)
                    } catch (error) { notify(messageOf(error), 'error', 6000) }
                  }} />
                </div>
              </div>
            </div>
          )}
          <TaskFilters
            t={t}
            value={filters}
            sources={detail.conditions.sources}
            queries={detail.conditions.queries}
            groups={detail.groups}
            stats={overview}
            screeningCounts={detail.stats.screening}
            open={!isEmptyDraft && filterOpen}
            onOpenChange={setFilterOpen}
            onChange={setFilters}
          />

          {page !== null && page.total > 0 && (
            <>
              <div style={PAGE_TOOLBAR_ROW_STYLE}>
                <div style={PAGE_TOOLBAR_LEFT_STYLE}>
                  <label style={PAGE_SORT_LABEL_STYLE}>
                    <span>{t('filter.sort')}</span>
                    <select
                      style={PAGE_SORT_SELECT_STYLE}
                      value={sortValue}
                      onChange={(event) => {
                        const next = event.target.value
                        if (next === '__ai__') {
                          if (latestRanking === undefined) return
                          setFilters((previous) => ({
                            ...previous,
                            sort: undefined,
                            rankingId: latestRanking.id,
                            recommendationBatchId: undefined,
                          }))
                          return
                        }
                        const mode = next as SortMode
                        // 与任务默认排序一致时不写进筛选对象，避免多出一条生效条件。
                        setFilters((previous) => {
                          const updated = { ...previous }
                          delete updated.rankingId
                          delete updated.recommendationBatchId
                          return {
                            ...updated,
                            sort: mode === detail.conditions.sort ? undefined : mode,
                          }
                        })
                      }}
                    >
                      {latestRanking !== undefined && (
                        <option value="__ai__">{tpl(t('rank.sortOption'), { n: rankSortCount })}</option>
                      )}
                      {SORT_MODES.map((mode) => (
                        <option key={mode} value={mode}>
                          {t(`sort.${mode}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    style={PAGE_TOOLBAR_ACTION_STYLE}
                    title={t('bulk.selectPageHint')}
                    onClick={() => selectPage(pageIds)}
                  >
                    {t('bulk.selectPage')}
                  </button>
                  <button
                    type="button"
                    style={
                      selected.size === 0
                        ? PAGE_TOOLBAR_ACTION_DISABLED_STYLE
                        : PAGE_TOOLBAR_ACTION_STYLE
                    }
                    disabled={selected.size === 0}
                    title={t('bulk.unselectAllHint')}
                    onClick={clearSelection}
                  >
                    {t('bulk.unselectAll')}
                  </button>
                  {selected.size > 0 && (
                    <span style={PAGE_TOOLBAR_COUNT_STYLE} title={t('bulk.keepHint')}>
                      {tpl(t('bulk.count'), { n: selected.size })}
                    </span>
                  )}
                </div>
                <Pager
                  t={t}
                  index={view.pageIndex}
                  count={view.pageCount}
                  total={page.total}
                  onChange={view.goToPage}
                />
              </div>
              {activeRankingId !== undefined && rankList.rankings.length > 0 && (
                <div style={PAGE_SNAPSHOT_ROW_STYLE}>
                  <label
                    style={{ ...PAGE_SORT_LABEL_STYLE, flex: 1, minWidth: 0 }}
                    title={rankSnapshot?.id === activeRankingId
                      ? tpl(t('rank.bannerQuestion'), { question: rankSnapshot.question })
                      : activeRankingMeta?.question}
                  >
                    <span>{t('rank.snapshotLabel')}</span>
                    <select
                      style={PAGE_SNAPSHOT_SELECT_STYLE}
                      value={activeRankingId}
                      onChange={(event) => {
                        const nextId = event.target.value
                        if (nextId === '' || nextId === activeRankingId) return
                        setFilters((previous) => ({
                          ...previous,
                          sort: undefined,
                          rankingId: nextId,
                          recommendationBatchId: undefined,
                        }))
                      }}
                    >
                      {!hasActiveRankingOption && <option value={activeRankingId}>{activeRankingId}</option>}
                      {rankingSnapshots.map((meta, index) => {
                        const shortQuestion = meta.question.length > 48
                          ? `${meta.question.slice(0, 48)}…`
                          : meta.question
                        return (
                          <option key={meta.id} value={meta.id}>
                            {tpl(t('rank.snapshotOption'), {
                              time: formatSnapshotTime(meta.createdAt),
                              question: shortQuestion,
                              n: meta.counts.evaluated,
                            }) + (index === 0 ? t('rank.snapshotLatest') : '')}
                          </option>
                        )
                      })}
                    </select>
                  </label>
                </div>
              )}
            </>
          )}

          {selected.size > 0 && (
            <BulkBar
              t={t}
              taskId={taskId}
              count={selected.size}
              ids={ids}
              pageIds={pageIds}
              groups={detail.groups}
              busy={view.busy}
              filters={filters}
              onClear={clearSelection}
              onSelectPage={selectPage}
              onAnnotate={annotateMany}
              onInsert={insertMany}
              onDownload={downloadMany}
              onZotero={zoteroMany}
              batchRunning={batchRunning}
              {...(detail.downloadDir === undefined || onRevealLocal === undefined
                ? {}
                : { downloadDir: detail.downloadDir, onRevealDir: onRevealLocal })}
            />
          )}
          {active ? (
            detail.steps !== undefined && detail.steps.length > 0 ? (
              <RunProgressPanel t={t} steps={detail.steps} />
            ) : (
              // 旧任务兜底：没有步骤数据时保留原单行提示。
              <div style={ROUND_RESULTS_HINT_STYLE} role="status" aria-live="polite">
                <span style={ROUND_RESULTS_ICON_STYLE} aria-hidden>
                  <SpinnerIcon />
                </span>
                <span>
                  {currentRoundNo > 0
                    ? tpl(t('task.roundRunningResults'), { round: currentRoundNo })
                    : t('task.running')}
                </span>
              </div>
            )
          ) : page !== null && page.papers.length > 0 ? (
            <>
              <ul style={listStyle}>
                {page.papers.map((paper) => (
                  <li key={paper.paperId}>
                    <PaperCard
                      paper={paper}
                      t={t}
                      taskId={taskId}
                      roundId={activeRoundId}
                      state={detail.states[paper.paperId]}
                      groups={detail.groups}
                      busy={view.busy}
                      {...(detail.downloadDir === undefined
                        ? {}
                        : { downloadDir: detail.downloadDir })}
                      {...(downloads[paper.paperId] === undefined
                        ? {}
                        : { download: downloads[paper.paperId] })}
                      {...(onOpenLocal === undefined ? {} : { onOpenLocal })}
                      {...(onRevealLocal === undefined ? {} : { onRevealLocal })}
                      selected={selected.has(paper.paperId)}
                      onToggleSelect={toggleSelect}
                      onInsert={insert}
                      onAnnotate={(input) => {
                        void view.annotate([input])
                      }}
                      onDownload={downloadPaper}
                      onZotero={zoteroPaper}
                      onManageGroups={() => setTab('groups')}
                      {...(activeRankingId === undefined
                        ? {}
                        : {
                            rankReason: {
                              score: rankItemById.get(paper.paperId)?.score ?? null,
                              ...(rankItemById.get(paper.paperId)?.state === undefined
                                ? {}
                                : { state: rankItemById.get(paper.paperId)!.state }),
                              ...(rankItemById.get(paper.paperId)?.verdict === undefined
                                ? {}
                                : { verdict: rankItemById.get(paper.paperId)!.verdict }),
                            },
                          })}
                      {...(onOpenPaper === undefined
                        ? {}
                        : {
                            onOpenPaper: (item: Paper) =>
                              onOpenPaper(taskId, item.paperId, item.title),
                          })}
                    />
                  </li>
                ))}
              </ul>
              <Pager
                t={t}
                index={view.pageIndex}
                count={view.pageCount}
                total={page.total}
                onChange={view.goToPage}
              />
            </>
          ) : (
            !isEmptyDraft && !view.loading && (
              <div style={statusStyle}>
                {filterActive ? t('filter.noMatch') : t('task.empty')}
              </div>
            )
          )}
        </>
      ) : tab === 'overview' ? (
        <OverviewTab
          t={t}
          taskId={taskId}
          rev={detail.rev}
          filters={filters}
          filterActive={filterActive}
          onPick={(patch) => {
            setFilters((previous) => ({ ...previous, ...patch }))
            setTab('results')
          }}
          onOpenReport={() => {
            setReportBatchId(undefined)
            setReportReportId(undefined)
            setReportOpen(true)
          }}
        />
      ) : tab === 'fulltext' ? (
        <FullTextTab
          t={t}
          taskId={taskId}
          rev={detail.rev}
          states={detail.states}
          stats={overview}
          groups={detail.groups}
          screeningCounts={detail.stats.screening}
          downloads={downloads}
          busy={view.busy}
          batchRunning={batchRunning}
          onDownload={downloadPaper}
          {...(detail.downloadDir === undefined ? {} : { downloadDir: detail.downloadDir })}
          {...(onOpenLocal === undefined ? {} : { onOpenLocal })}
          {...(onRevealLocal === undefined ? {} : { onRevealLocal })}
          onRevealDir={onRevealLocal}
          onZotero={zoteroPaper}
          onBatchDownload={(papers) =>
            stageDownload(
              papers.map((paper) => ({ paperId: paper.paperId, title: paper.title })),
            )
          }
          onBatchZotero={(papers) => zoteroIds(papers.map((paper) => paper.paperId))}
          onShowInResults={(viewKey, ledgerFilter) => {
            // 清空其他筛选，保证按钮上写的篇数就是跳过去能看到的篇数；
            // 台账自己的筛读 / 分组条件一并带过去。
            const nextView =
              viewKey === 'missing'
                ? { missingFullText: true }
                : viewKey === 'reachable'
                  ? { hasFullText: true }
                  : viewKey.startsWith('fulltext:')
                    ? { fullText: viewKey.slice('fulltext:'.length) as import('../search/fulltext').FullTextCategory }
                    : { pdfStatus: viewKey as import('../search/types').PdfStatus }
            setFilters({
              ...nextView,
              ...(ledgerFilter.screening === undefined ? {} : { screening: ledgerFilter.screening }),
              ...(ledgerFilter.groupId === undefined ? {} : { groupId: ledgerFilter.groupId }),
            })
            setTab('results')
          }}
          onOpenReport={() => {
            setReportBatchId(undefined)
            setReportReportId(undefined)
            setReportOpen(true)
          }}
          onReviewIdentity={(paperId) => setIdentityPaperId(paperId)}
        />
      ) : tab === 'groups' ? (
        <GroupsTab
          t={t}
          taskId={taskId}
          detail={detail}
          onSaved={view.reload}
          onNotify={notify}
          {...(filters.groupId === undefined ? {} : { activeGroupId: filters.groupId })}
          onPickGroup={(groupId) => {
            setFilters((previous) => ({ ...previous, groupId }))
            setTab('results')
          }}
        />
      ) : tab === 'notes' ? (
        <NotesTab t={t} taskId={taskId} detail={detail} onSaved={view.reload} onNotify={notify} />
      ) : (
          <div style={{ display: 'grid', gap: 10 }}>
            <div className="ls-compare-modes" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <Button className={`ls-btn ls-btn-compact ${compareMode === 'task' ? 'ls-btn-primary' : 'ls-btn-ghost'}`} type="button" size="sm" variant={compareMode === 'task' ? 'primary' : 'outline'}
                aria-pressed={compareMode === 'task'} onClick={() => setCompareMode('task')}>{t('submission.taskCompare')}</Button>
              <Button className={`ls-btn ls-btn-compact ${compareMode === 'submission' ? 'ls-btn-primary' : 'ls-btn-ghost'}`} type="button" size="sm" variant={compareMode === 'submission' ? 'primary' : 'outline'}
                aria-pressed={compareMode === 'submission'} onClick={() => setCompareMode('submission')}>{t('submission.compare')}</Button>
            </div>
            {compareMode === 'submission' ? (
              <SubmissionCompare key={taskId + ':' + (modelComparison?.commandId ?? comparisonBaseline?.projectId + ':' + comparisonBaseline?.id)}
                t={t} taskId={taskId} title={detail.title} activeRound={currentRound} initial={comparisonBaseline} onContext={setComparisonContext}
                initialReport={modelComparison?.comparison.mode === 'submission' ? modelComparison.comparison.report : undefined}
                initialCategory={modelComparison?.comparison.mode === 'submission' ? modelComparison.comparison.category : undefined}
                onOpenPaper={onOpenPaper} />
            ) : (
              <CompareTab
                key={modelComparison?.commandId ?? taskId}
                onContext={setComparisonContext}
                initialReport={modelComparison?.comparison.mode === 'task' ? modelComparison.comparison.report : undefined}
                t={t}
                taskId={taskId}
                rev={detail.rev}
                busy={view.busy}
                {...(detail.fromTaskId === undefined ? {} : { fromTaskId: detail.fromTaskId })}
                onInclude={includeMany}
                onOnlyNew={() => {
                  setFilters((previous) => ({ ...previous, newOnly: true }))
                  setTab('results')
                }}
              />
            )}
          </div>
        )}
      </div>

      <DownloadDialog
        t={t}
        open={batch.open && ownsBatchDialog}
        items={batch.items}
        states={detail.states}
        downloads={batch.downloads}
        origin={batch.meta.origin}
        scopeLabel={batch.meta.scopeLabel}
        reason={batch.meta.reason}
        cancelled={batch.cancelled}
        started={batch.phase === 'running'}
        dir={batch.dir}
        defaultDir={batch.defaultDir}
        picking={batchPicking}
        onDirChange={(value) => setBatchDir(taskId, value)}
        onPickDir={pickBatchDir}
        onConfirm={confirmDownload}
        onCancel={cancelBatch}
        onClose={closeBatch}
        {...(batch.hostItems === undefined ? {} : { hostItems: batch.hostItems })}
        {...(batch.batchStatus === undefined ? {} : { batchStatus: batch.batchStatus })}
        {...(batch.pauseReason === undefined ? {} : { pauseReason: batch.pauseReason })}
        {...(batch.reportId === undefined ? {} : { reportId: batch.reportId })}
        {...(batch.error === undefined ? {} : { errorMessage: batch.error })}
        onPause={() => pauseBatchDownload(taskId)}
        onResume={() => resumeBatchDownload(taskId, batchRunHooks())}
        onRetryRecoverable={() => retryRecoverableBatch(taskId, batchRunHooks())}
        onRetryItem={(paperId) => retryBatchItem(taskId, paperId, batchRunHooks())}
        onReviewIdentity={(paperId) => setIdentityPaperId(paperId)}
        {...(batch.reportId === undefined
          ? {}
          : {
              onOpenReport: () => {
                setReportBatchId(batch.batchId)
                setReportReportId(batch.reportId)
                setReportOpen(true)
              },
            })}
      />
      {taskId !== null && (
        <MissingReportDialog
          t={t}
          taskId={taskId}
          open={reportOpen}
          {...(reportBatchId === undefined ? {} : { batchId: reportBatchId })}
          {...(reportReportId === undefined ? {} : { reportId: reportReportId })}
          onClose={() => setReportOpen(false)}
          onReviewIdentity={(paperId) => setIdentityPaperId(paperId)}
        />
      )}
      {taskId !== null && (
        <PdfIdentityDialog
          t={t}
          taskId={taskId}
          paperId={identityPaperId}
          open={identityPaperId !== null}
          {...(onOpenLocal === undefined
            ? {}
            : { onOpenLocal: (paperId, path) => onOpenLocal(taskId, paperId, path) })}
          onClose={() => setIdentityPaperId(null)}
          onDone={() => view.reload()}
        />
      )}
      <ZoteroSyncDialog
        t={t}
        open={zoteroOpen}
        taskId={taskId}
        items={zoteroItems}
        states={detail.states}
        meta={zoteroMeta}
        onClose={() => {
          setZoteroOpen(false)
        }}
        onDone={(failedIds) => {
          // 同步结果已写回 Host 并广播新 rev，卡片状态会随详情更新。
          if (failedIds.length === 0) return
          setRisFallback({
            ids: failedIds,
            message: t('zotero.dialog.failFallback'),
          })
        }}
      />
      <RoundsDialog
        t={t}
        open={showRounds}
        onClose={() => setShowRounds(false)}
        taskId={taskId}
        detail={detail}
        busy={running}
        onChange={() => view.reload()}
        onSwitch={(next) => {
          setFilters({})
          setTab('results')
          view.showRound(next)
        }}
        onCreate={onOpenTask}
      />
      {showSupplement && <SupplementBox key={taskId} t={t} taskId={taskId} disabled={active}
        onClose={() => setShowSupplement(false)}
        onAdded={() => { view.goToPage(0); view.reload() }}
        onViewSupplements={() => { setShowSupplement(false); setFilters({ supplementedOnly: true }) }} />}
      {researchResult !== null && (
        <Modal className="ls-root ls-modal" open title={t('research.result')} contentClassName="ls-root" onClose={() => setResearchResult(null)}>
          <p role="status" style={{ whiteSpace: 'pre-wrap' }}>{researchResult}</p>
          <Button className="ls-btn ls-btn-ghost" type="button" onClick={() => setResearchResult(null)}>{t('submission.ok')}</Button>
        </Modal>
      )}
      {showSubmission && (
        <SubmissionDialog key={taskId} t={t} origin={{ id: taskId, title: detail.title, round: currentRound }}
          onClose={() => setShowSubmission(false)} onCompare={(saved) => {
            setModelComparison(null)
            setComparisonBaseline(saved)
            setCompareMode('submission')
            setTab('compare')
            setShowSubmission(false)
          }} />
      )}
      {rankDialogOpen && taskId !== null && (
        <RankDialog
          t={t}
          taskId={taskId}
          defaultQuestion={(detail?.plan?.goal.value ?? '').trim() || (detail?.title ?? '').trim()}
          open={rankDialogOpen}
          onClose={() => setRankDialogOpen(false)}
          rankings={rankList.rankings}
          {...(rankList.jobs[0] === undefined ? {} : { job: rankList.jobs[0] })}
          filterProjection={(() => {
            const { rankingId: _rankingId, recommendationBatchId: _batchId, ...rest } = filters
            return snapshotFilters(rest)
          })()}
          selectedIds={ids}
          onStarted={startRankingFromDialog}
          onPickRanking={(id) => setFilters((previous) => ({ ...previous, rankingId: id, recommendationBatchId: undefined }))}
        />
      )}
      {taskListDialog}
    </div>
  )
}

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
}

/** 首行显示任务名称和切换按钮，其余操作放在下一行。 */
const HEADER_TOP_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'stretch',
  gap: 8,
  minWidth: 0,
}

/** 切换按钮紧跟任务名称；长标题可收缩换行。 */
const HEADER_LEAD_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
}

/** 长标题在首行内自然换行。 */
const HEADER_TITLE_STYLE: CSSProperties = {
  minWidth: 0,
  textAlign: 'left',
  overflowWrap: 'anywhere',
}

/** 头部操作按钮不参与压缩，避免文字被挤成多行。 */
const HEADER_BTN_STYLE: CSSProperties = {
  flexShrink: 0,
}

/** 头部操作区：窄面板下允许换行，避免按钮被裁掉。 */
const HEADER_ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-start',
  flexWrap: 'wrap',
  gap: 8,
  minWidth: 0,
}

/** 执行查询按钮的图标：常态绿色播放键，执行中换成绿色转圈。 */
const RUN_ICON_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: 'currentColor',
}

const ROUND_TEXT_STYLE: CSSProperties = {
  minWidth: 0,
  wordBreak: 'break-word',
}

const SCREENINGS: readonly Screening[] = ['unread', 'read', 'included', 'excluded']
const SORT_MODES: readonly SortMode[] = ['relevance', 'citations', 'year']
const EXPORT_FORMATS = ['csv', 'ris', 'bibtex', 'md'] as const

interface SupplementFeedback {
  status: 'added' | 'existing' | 'failed'
  message: string
}

function SupplementResultDialog({ t, feedback, onClose, onViewSupplements }: {
  t: Translate
  feedback: SupplementFeedback
  onClose(): void
  onViewSupplements?: () => void
}): ReactElement {
  const title = t(`supplement.${feedback.status}Title`)
  return (
    <Modal className="ls-root ls-modal" open headless title={title} contentClassName="ls-root" onClose={() => undefined}>
      <div style={{ padding: '20px 20px 0' }}>
        <h2 style={{ margin: 0 }}>{title}</h2>
        <p style={{ margin: '10px 0 20px', maxHeight: '50dvh', overflowY: 'auto', overflowWrap: 'anywhere' }}>
          {feedback.message}
        </p>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          {feedback.status === 'added' && onViewSupplements !== undefined && (
            <Button className="ls-btn ls-btn-ghost" type="button" variant="outline" onClick={onViewSupplements}>{t('supplement.viewAll')}</Button>
          )}
          <Button className="ls-btn ls-btn-primary" type="button" variant="primary" data-modal-autofocus onClick={onClose}>{t('supplement.confirm')}</Button>
        </div>
      </div>
    </Modal>
  )
}

/** 在结果页按标识补录，提交后等待用户确认结果。 */
function SupplementBox({ t, taskId, disabled, onAdded, onViewSupplements, onClose }: {
  t: Translate
  taskId: string
  disabled: boolean
  onClose(): void
  onAdded(): void
  onViewSupplements(): void
}): ReactElement {
  const [identifier, setIdentifier] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<SupplementFeedback | null>(null)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  async function submit(): Promise<void> {
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    try {
      const result = await supplementPaper(taskId, identifier, controller.signal)
      if (controller.signal.aborted) return
      if ('paper' in result) {
        setIdentifier('')
        setFeedback({
          status: result.status,
          message: tpl(t(`supplement.${result.status}`), { title: result.paper.title }),
        })
        if (result.status === 'added') onAdded()
      } else {
        setFeedback({ status: 'failed', message: t(`supplement.${result.status}`) })
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setFeedback({ status: 'failed', message: messageOf(error) })
      }
    } finally {
      pending.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return (
    <>
      {feedback === null && <Modal open className="ls-root ls-search-details-modal ls-modal" title={t('supplement.add')}
        closeLabel={t('rounds.close')} onClose={() => { if (!busy) onClose() }}>
      <form
        className="ls-result-supplement"
        onSubmit={(event) => {
          event.preventDefault()
          if (!disabled && feedback === null && pending.current === null && identifier.trim() !== '') void submit()
        }}
      >
        <input
          className="ls-input"
          aria-label={t('supplement.identifier')}
          placeholder="DOI / PMID / arXiv ID"
          maxLength={512}
          value={identifier}
          onChange={(event) => setIdentifier(event.target.value)}
          disabled={disabled || busy}
        />
        <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="submit" variant="outline" size="sm" disabled={disabled || busy || identifier.trim() === ''}>
          {t(busy ? 'supplement.working' : 'supplement.add')}
        </Button>
      </form>
      </Modal>}
      {feedback !== null && (
        <SupplementResultDialog
          t={t}
          feedback={feedback}
          onClose={onClose}
          onViewSupplements={() => { setFeedback(null); onViewSupplements() }}
        />
      )}
    </>
  )
}

/** 「仅看新增」快捷按钮。 */
function NewOnlyPill({
  t,
  filters,
  onChange,
}: {
  t: Translate
  filters: ResultsQuery
  onChange(next: ResultsQuery): void
}): ReactElement {
  return (
    <div style={SCREENING_PILLS_STYLE}>
      <button
        type="button"
        style={filters.newOnly === true ? SCREENING_PILL_ACTIVE : SCREENING_PILL}
        onClick={() => onChange({ ...filters, newOnly: filters.newOnly === true ? undefined : true })}
      >
        {t('ledger.newOnly')}
      </button>
    </div>
  )
}

/** 「导出 ▾」下拉：点开后才展开各格式链接，给筛选条件让出横向空间。 */
function ExportMenu({
  t,
  taskId,
  filters,
  onDownloadSearchLog,
}: {
  t: Translate
  taskId: string
  filters: ResultsQuery
  onDownloadSearchLog(): Promise<void>
}): ReactElement {
  const [open, setOpen] = useState(false)
  const [downloadingLog, setDownloadingLog] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return undefined
    const closeOnOutside = (event: MouseEvent): void => {
      if (ref.current !== null && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', closeOnOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('mousedown', closeOnOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  return (
    <div ref={ref} style={EXPORT_ROW_STYLE} title={t('export.hint')}>
      <span style={EXPORT_DIVIDER_STYLE} aria-hidden>
        |
      </span>
      <button
        type="button"
        style={EXPORT_TOGGLE_STYLE}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {t('ledger.export')}
        <ChevronDownIcon />
      </button>
      {open && (
        <div role="menu" style={EXPORT_MENU_STYLE}>
          {EXPORT_FORMATS.map((format) => (
            <a
              key={format}
              role="menuitem"
              style={EXPORT_MENU_ITEM_STYLE}
              href={exportUrl(taskId, format, filters)}
              download
              onClick={() => setOpen(false)}
            >
              {t(`export.${format}`)}
            </a>
          ))}
          {(['missing-csv', 'missing-md'] as const).map((format) => (
            <a
              key={format}
              role="menuitem"
              style={EXPORT_MENU_ITEM_STYLE}
              href={exportUrl(taskId, format, filters)}
              download
              onClick={() => setOpen(false)}
            >
              {t(`export.${format}`)}
            </a>
          ))}
          <button type="button" role="menuitem" disabled={downloadingLog}
            style={{ ...EXPORT_MENU_ITEM_STYLE, background: 'none', border: 0, textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit' }}
            onClick={() => {
              setDownloadingLog(true)
              void onDownloadSearchLog().finally(() => { setDownloadingLog(false); setOpen(false) })
            }}>
            {downloadingLog ? t('coverage.reportLoading') : t('coverage.download')}
          </button>
        </div>
      )}
    </div>
  )
}

/** 选中多篇后的批量操作条：筛读、分组、下载、Zotero、按选中导出。 */
function BulkBar({
  t,
  taskId,
  count,
  ids,
  pageIds,
  groups,
  busy,
  batchRunning,
  downloadDir,
  onRevealDir,
  filters,
  onClear,
  onSelectPage,
  onAnnotate,
  onInsert,
  onDownload,
  onZotero,
}: {
  t: Translate
  taskId: string
  count: number
  ids: readonly string[]
  pageIds: readonly string[]
  groups: readonly { id: string; name: string }[]
  busy: boolean
  /** 批量下载进行中：按钮禁用，避免再起一轮重复下载。 */
  batchRunning: boolean
  /** 下载目录；给了才在批量下载按钮右侧画下三角。 */
  downloadDir?: string
  onRevealDir?: (path: string) => void
  filters: ResultsQuery
  onClear(): void
  onSelectPage(pageIds: readonly string[]): void
  onAnnotate(patch: Partial<Pick<AnnotationInput, 'screening' | 'groupId'>>): void
  onInsert(): void
  onDownload(): void
  onZotero(): void
}): ReactElement {
  return (
    <div style={BULK_STYLE}>
      <div style={BULK_ROW_STYLE}>
        <strong style={{ fontSize: 12 }}>{tpl(t('bulk.count'), { n: count })}</strong>
        <button type="button" style={linkButtonStyle} onClick={() => onSelectPage(pageIds)}>
          {t('bulk.selectPage')}
        </button>
        <button type="button" style={linkButtonStyle} onClick={onClear}>
          {t('bulk.clear')}
        </button>
      </div>
      <div style={BULK_ROW_STYLE}>
        <select
          style={BULK_SELECT_STYLE}
          value=""
          disabled={busy}
          aria-label={t('bulk.setScreening')}
          onChange={(event) => {
            const value = event.target.value
            if (value !== '') onAnnotate({ screening: value as Screening })
          }}
        >
          <option value="">{t('bulk.setScreening')}</option>
          {SCREENINGS.map((screening) => (
            <option key={screening} value={screening}>
              {t(`screening.${screening}`)}
            </option>
          ))}
        </select>
        <select
          style={BULK_SELECT_STYLE}
          value=""
          disabled={busy}
          aria-label={t('bulk.setGroup')}
          title={groups.length === 0 ? t('annotate.groupHint') : t('bulk.setGroup')}
          onChange={(event) => {
            const value = event.target.value
            if (value !== '') onAnnotate({ groupId: value === '__none__' ? null : value })
          }}
        >
          <option value="">{t('bulk.setGroup')}</option>
          <option value="__none__">{t('bulk.removeGroup')}</option>
          {groups.map((group) => (
            <option key={group.id} value={group.id}>
              {group.name}
            </option>
          ))}
        </select>
        <BulkActionButton icon={<ChatIcon />} label={t('bulk.insert')} onClick={onInsert} />
        <BulkDownloadButton
          t={t}
          label={t('bulk.download')}
          onClick={onDownload}
          disabled={busy || batchRunning}
          {...(downloadDir === undefined || onRevealDir === undefined
            ? {}
            : { downloadDir, onReveal: onRevealDir })}
        />
        <BulkActionButton
          icon={<ZoteroIcon />}
          label={t('bulk.zotero')}
          onClick={onZotero}
          disabled={busy}
        />
      </div>
      <div style={BULK_ROW_STYLE}>
        <span style={{ fontSize: 12, color: 'var(--ls-ink-3)' }}>{t('bulk.export')}</span>
        {EXPORT_FORMATS.map((format) => (
          <a
            key={format}
            style={EXPORT_LINK_STYLE}
            href={exportUrl(taskId, format, filters, ids)}
            download
          >
            {t(`export.${format}`)}
          </a>
        ))}
      </div>
    </div>
  )
}

/** 任务页方案摘要：版本、模式、映射概况、草稿状态与 stale 提示。 */
function TaskPlanSummary({ t, detail, disabled, collectionModeLabel, onEdit }: {
  t: Translate
  detail: TaskDetail
  disabled: boolean
  collectionModeLabel: string
  onEdit(): void
}): ReactElement {
  const plan = detail.plan
  if (plan === undefined) return <></>
  const metadata = detail.planMetadata
  const enabledBlocks = detail.conditions.queries.filter((query) => query.enabled && query.text.trim() !== '').length
  const totalBlocks = detail.conditions.queries.length
  const yearFrom = detail.conditions.yearFrom
  const yearTo = detail.conditions.yearTo
  const yearText =
    yearFrom === undefined && yearTo === undefined
      ? ''
      : yearFrom === undefined
        ? tpl(t('condition.year.to'), { n: yearTo! })
        : yearTo === undefined
          ? tpl(t('condition.year.from'), { n: yearFrom })
          : tpl(t('condition.year.range'), { from: yearFrom, to: yearTo })
  const languageLabel =
    detail.conditions.language === 'chi'
      ? t('plan.confirm.langZh')
      : detail.conditions.language === 'eng'
        ? t('plan.confirm.langEng')
        : t('plan.confirm.langAny')
  return (
    <section className="ls-task-plan" style={PLAN_CARD_STYLE} aria-label={t('plan.summary.title')}>
      <div style={PLAN_HEAD_STYLE}>
        <span style={PLAN_TITLE_STYLE}>{t('plan.summary.title')}</span>
        <span style={PLAN_BADGE_STYLE}>{tpl(t('plan.summary.version'), { n: plan.version })}</span>
        <span style={PLAN_BADGE_STYLE}>{t(`plan.summary.mode.${plan.mode}`)}</span>
        {plan.model !== undefined && (
          <span style={PLAN_MUTED_STYLE}>
            {plan.model.provider}/{plan.model.model}
          </span>
        )}
        <div style={{ flex: 1 }} />
        <Button variant="ghost" size="sm" type="button" disabled={disabled} onClick={onEdit}>
          {t('plan.summary.edit')}
        </Button>
      </div>
      {plan.request !== '' && (
        <div style={PLAN_REQUEST_STYLE} title={plan.request}>
          {t('plan.summary.request')}：{plan.request}
        </div>
      )}
      <div style={PLAN_META_STYLE}>
        <span>{tpl(t('plan.confirm.mappingBlocksValue'), { enabled: enabledBlocks, total: totalBlocks })}</span>
        <span>
          {t('plan.confirm.mappingSources')}：{detail.conditions.sources.map((source) => t(`source.${source}`)).join(' / ')}
        </span>
        <span className="ls-task-collection-mode" title={`${t('research.mode')}：${collectionModeLabel}`}>
          {collectionModeLabel}
        </span>
        <span>
          {t('plan.confirm.mappingLanguage')}：{languageLabel}
        </span>
        {yearText !== '' && (
          <span>
            {t('plan.confirm.mappingTime')}：{yearText}
          </span>
        )}
        {plan.preferences.length > 0 && (
          <span>{tpl(t('plan.confirm.mappingPrefsValue'), { n: plan.preferences.length })}</span>
        )}
      </div>
      {detail.status === 'draft' && (
        <div style={PLAN_DRAFT_STYLE}>
          {t('plan.summary.draft')} · {t('plan.summary.zeroRequests')}
        </div>
      )}
      {metadata?.stale === true && <div style={PLAN_STALE_STYLE}>{t('plan.summary.stale')}</div>}
    </section>
  )
}

const PLAN_CARD_STYLE: CSSProperties = {
  marginTop: 8,
  padding: '8px 10px',
  borderRadius: 10,
  border: '1px solid var(--ls-line)',
  background: 'var(--ls-surface-2)',
  display: 'flex',
  flexDirection: 'column',
  gap: 5,
}
const PLAN_HEAD_STYLE: CSSProperties = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }
const PLAN_TITLE_STYLE: CSSProperties = { fontSize: 12.5, fontWeight: 650, color: 'var(--ls-ink-1)' }
const PLAN_BADGE_STYLE: CSSProperties = {
  fontSize: 10.5,
  lineHeight: 1.3,
  padding: '2px 6px',
  borderRadius: 999,
  border: '1px solid var(--ls-line)',
  color: 'var(--ls-ink-2)',
  background: 'var(--ls-surface)',
  whiteSpace: 'nowrap',
}
const PLAN_MUTED_STYLE: CSSProperties = { fontSize: 11, color: 'var(--ls-ink-3)' }
const PLAN_REQUEST_STYLE: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.5,
  color: 'var(--ls-ink-1)',
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
}
const PLAN_META_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 8,
  fontSize: 11.5,
  color: 'var(--ls-ink-2)',
}
const PLAN_DRAFT_STYLE: CSSProperties = {
  fontSize: 11.5,
  color: 'var(--ls-accent)',
  fontWeight: 600,
}
const PLAN_STALE_STYLE: CSSProperties = {
  fontSize: 11.5,
  lineHeight: 1.5,
  color: 'var(--ls-warn)',
  background: 'var(--ls-warn-soft)',
  borderRadius: 6,
  padding: '5px 8px',
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 下载目录只接受绝对路径或 `~/`；相对路径由 Host 拒绝，这里先在前端拦下。 */
function looksLikeAbsoluteDir(value: string): boolean {
  return (
    value === '~' ||
    value.startsWith('~/') ||
    value.startsWith('/') ||
    value.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/u.test(value)
  )
}

/** 结果页「检索还在进行」的提示条：蓝色高亮块 + 旋转图标。 */
const ROUND_RESULTS_HINT_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  marginTop: 2,
  padding: '9px 11px',
  borderRadius: 8,
  border: '1px solid var(--ls-accent-line-strong)',
  background: 'var(--ls-accent-soft-2)',
  fontSize: 12.5,
  fontWeight: 500,
  lineHeight: 1.45,
  color: 'var(--ls-accent-ink)',
}

const ROUND_RESULTS_ICON_STYLE: CSSProperties = {
  display: 'inline-flex',
  flexShrink: 0,
}

const RIS_FALLBACK_STYLE: CSSProperties = {
  ...toastStyle,
  pointerEvents: 'auto',
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  borderLeft: '3px solid var(--ls-warn)',
}
const RIS_FALLBACK_LINK_STYLE: CSSProperties = {
  color: 'var(--ls-accent-ink)',
  fontSize: 12,
  textDecoration: 'underline',
  textUnderlineOffset: 2,
}
const RIS_FALLBACK_BUTTON_STYLE: CSSProperties = {
  ...linkButtonStyle,
  textDecoration: 'none',
}

// 外观集中在 theme.ts 的 .ls-task-tabs，保留现有键盘切换与水平滚动。
const TAB_ROW_STYLE: CSSProperties = {
  flexShrink: 0,
}
const TAB_STYLE: CSSProperties = {
  flex: '0 0 auto',
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  userSelect: 'none',
}
const TAB_ACTIVE_STYLE: CSSProperties = {
  ...TAB_STYLE,
}
const SCREENING_PILLS_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 4,
}
const SCREENING_PILL: CSSProperties = {
  fontSize: 12,
  padding: '2px 8px',
  borderRadius: 10,
  border: '1px solid var(--ls-line-strong)',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}
const SCREENING_PILL_ACTIVE: CSSProperties = {
  ...SCREENING_PILL,
  borderColor: ACCENT,
  color: 'var(--ls-accent-ink)',
  fontWeight: 500,
}
const EXPORT_ROW_STYLE: CSSProperties = {
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'nowrap',
  whiteSpace: 'nowrap',
  gap: 8,
  marginLeft: 'auto',
  fontSize: 12,
}
/** 「导出」入口：保留文案，右侧下三角提示可展开。 */
const EXPORT_TOGGLE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 2,
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'var(--ls-accent-ink)',
  fontSize: 12,
  lineHeight: 1.4,
  cursor: 'pointer',
}
const EXPORT_MENU_STYLE: CSSProperties = {
  position: 'absolute',
  top: '100%',
  right: 0,
  marginTop: 3,
  zIndex: 40,
  display: 'flex',
  flexDirection: 'column',
  minWidth: 120,
  padding: 2,
  borderRadius: 10,
  border: '1px solid var(--ls-line)',
  background: 'var(--ls-surface)',
  boxShadow: 'var(--ls-shadow-2)',
}
const EXPORT_MENU_ITEM_STYLE: CSSProperties = {
  padding: '5px 8px',
  borderRadius: 4,
  color: 'var(--ls-ink-1)',
  fontSize: 12,
  lineHeight: 1.4,
  textDecoration: 'none',
  whiteSpace: 'nowrap',
}
/** 导出区与前文之间的竖线分隔。 */
const EXPORT_DIVIDER_STYLE: CSSProperties = {
  opacity: 0.3,
  marginRight: -2,
}
const EXPORT_LINK_STYLE: CSSProperties = {
  color: 'var(--ls-accent-ink)',
  textDecoration: 'none',
  fontSize: 12,
}
const BULK_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  padding: '4px 6px',
  borderRadius: 6,
  background: 'var(--ls-accent-soft)',
  border: '1px solid var(--ls-accent-line)',
}
const BULK_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
}
const BULK_SELECT_STYLE: CSSProperties = {
  fontSize: 12,
  padding: '2px 4px',
  borderRadius: 4,
  border: '1px solid var(--ls-line-strong)',
  background: 'transparent',
  color: 'inherit',
  maxWidth: 140,
}

const COVERAGE_WRAP_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '0 0 8px',
  borderBottom: '1px solid var(--ls-line)',
  fontSize: 12,
  color: 'var(--ls-ink-2)',
}
const COVERAGE_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
}
// 任务面板占满 tab 高度，正文区自己滚动：宿主只给固定高度，不负责滚动长列表。
const TASK_PANEL_STYLE: CSSProperties = {
  ...panelStyle,
  position: 'relative',
  height: '100%',
  minHeight: 0,
  boxSizing: 'border-box',
}
const SCROLL_BODY_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  overflowX: 'hidden',
}

/** 任务缺失时的整页容器：保留滚动与最小高度，不把宿主 tab 撑坏。 */
const MISSING_PANEL_STYLE: CSSProperties = {
  ...TASK_PANEL_STYLE,
  overflowY: 'auto',
}
const MISSING_CARD_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '14px 14px',
  borderRadius: 12,
  border: '1px solid var(--ls-line)',
  background: 'var(--ls-surface-2)',
}
const MISSING_TITLE_STYLE: CSSProperties = {
  fontSize: 15,
  fontWeight: 600,
  lineHeight: 1.45,
  color: ERROR,
}
const MISSING_ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  marginTop: 2,
}

/** 排序（含本页全选 / 取消全选）与翻页同一行：操作靠左，翻页（含总篇数）靠右。 */
const PAGE_TOOLBAR_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  gap: 8,
  padding: '2px 0',
}
const PAGE_TOOLBAR_LEFT_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
}
const PAGE_TOOLBAR_ACTION_STYLE: CSSProperties = {
  ...linkButtonStyle,
  fontSize: 12,
  whiteSpace: 'nowrap',
}
const PAGE_TOOLBAR_ACTION_DISABLED_STYLE: CSSProperties = {
  ...PAGE_TOOLBAR_ACTION_STYLE,
  opacity: 0.4,
  cursor: 'default',
}
const PAGE_TOOLBAR_COUNT_STYLE: CSSProperties = {
  fontSize: 12,
  color: 'var(--ls-ink-3)',
  whiteSpace: 'nowrap',
}
const PAGE_SORT_LABEL_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  fontSize: 12,
  color: 'var(--ls-ink-2)',
}
const PAGE_SORT_SELECT_STYLE: CSSProperties = {
  fontSize: 12,
  padding: '2px 4px',
  borderRadius: 4,
  border: '1px solid var(--ls-line-strong)',
  background: 'transparent',
  color: 'inherit',
}
const PAGE_SNAPSHOT_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  padding: '0 0 4px',
}
const PAGE_SNAPSHOT_SELECT_STYLE: CSSProperties = {
  ...PAGE_SORT_SELECT_STYLE,
  flex: 1,
  minWidth: 0,
}

/** 快照下拉时间：`MM-DD HH:mm`（本地时区，窄栏紧凑显示）。 */
function formatSnapshotTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
