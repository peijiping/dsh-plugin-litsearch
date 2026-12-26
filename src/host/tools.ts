import { readResearchOptions, type ResearchOptions } from '../search/research-options.js'
import { completenessLines, summarizeSearch } from '../search/completeness.js'
/**
 * 模型侧工具：直接注册进 dsh 工具表（不经过外部 MCP）。
 *
 * - `literature_search`：一个研究主题 = 一个任务 = 一个 tab。默认复用「当前
 *   任务」并在其中开新一轮（当前任务是持久化的最近使用任务，跨对话、宿主重启
 *   都有效）；只有用户明确要求新任务时才新建。等待最多 25 秒后把任务头部与前
 *   若干条结果交给模型，并明确要求本轮到此为止、只给完善建议、不发起下一轮。
 * - `literature_sources`：列出已接入的数据源与能力，便于模型决定后续策略。
 * - `literature_task`：读取/修改已保存任务（含轮次历史），写入筛读与分组，
 *   做新老对比与统计。
 * - `literature_export`：把任务（按筛选）导出为 CSV / RIS / BibTeX / Markdown 并落盘。
 * - `literature_download`：把自然语言下载请求解析成已校验的 paperId 清单，
 *   通过事件下发给右侧栏，由右侧栏复用批量下载弹窗执行并逐篇展示。
 * - `literature_zotero`：与下载共用范围解析，改为让右侧栏复用 Zotero 同步
 *   弹窗；对话里点名目录且匹配成功才自动开跑，否则由用户选目录。
 *
 * 参数在边界做一次校验（模型输出不可信），服务层仍会再兜底。
 */

import { randomUUID } from 'node:crypto'

import { MAX_LIMIT, getSettings } from '../search/config.js'
import { SearchError } from '../search/errors.js'
import { asRecord } from '../search/normalize.js'
import { summarizePlan } from '../search/plan.js'
import {
  RANK_MAX_QUESTION_CHARS,
  buildRankOrder,
  normalizeQuestion,
  type RankJob,
  type RankScope,
  type RankingSnapshot,
} from '../search/ranking.js'
import { PROVIDER_INFOS } from '../search/providers/index.js'
import { SOURCE_COVERAGE } from '../search/source-capabilities.js'
import type {
  AnnotationInput,
  CompareResult,
  DownloadCommand,
  DownloadScope,
  ExportFormat,
  PageBase,
  Paper,
  PaperState,
  PdfStatus,
  ResultsPage,
  Screening,
  SearchRound,
  SearchTask,
  SortMode,
  SourceId,
  TaskDetail,
  TaskGroup,
  TaskLanguage,
  TaskStatsReport,
  TaskSummary,
  ViewSnapshot,
  ZoteroCommand,
  ZoteroTarget,
} from '../search/types.js'
import { RESULT_PAGE_SIZE, SOURCE_IDS, TASK_LANGUAGES } from '../search/types.js'
import {
  describePages,
  mergeDownloadFilter,
  resolveDownloadScope,
  toPaperFilter,
  type DownloadScopeResult,
} from './tasks/download.js'
import { filterPapers, pdfStatusOf, sortPapers, type PaperFilter } from './tasks/filter.js'
import { activeRoundOf } from './tasks/rounds.js'
import type { QueryInput, TaskPatch, TaskService } from './tasks/service.js'
import { resolveDownloadDir } from './pdf/root.js'
import { describeZoteroTargets, matchZoteroTarget } from './zotero/match.js'
import { resolveSessionWorkspace } from './workspace.js'
import { modelOperations, modelTask, type ModelOperationDeps } from './model-operations.js'

/** 模型侧最多等多久；超时后任务继续跑，只返回当前进度与已有结果。 */
const MODEL_WAIT_MS = 25_000

/** 交给模型的条数（UI 走分页端点，不受此限制）。 */
const TOOL_PAPER_LIMIT = 10

/** 复用任务时，最多等多久让上一轮跑完；超时直接返回提示，绝不新建任务。 */
const WAIT_PREVIOUS_MS = 12_000

const SORT_MODES: readonly SortMode[] = ['relevance', 'citations', 'year']
const LANGUAGES = TASK_LANGUAGES
const SCREENINGS: readonly Screening[] = ['unread', 'read', 'included', 'excluded']
const EXPORT_FORMATS: readonly ExportFormat[] = ['csv', 'ris', 'bibtex', 'md', 'missing-csv', 'missing-md']
const DOWNLOAD_SCOPES: readonly DownloadScope[] = [
  'ids',
  'currentPage',
  'selected',
  'pages',
  'currentView',
  'all',
  'group',
  'filters',
]
const PAGE_BASES: readonly PageBase[] = ['view', 'filtered']
/** `fields=ids` 时一次最多回多少条 id（与 `literature_task` 的 limit 上限一致）。 */
const IDS_LIMIT = 200
const PDF_STATUSES: readonly PdfStatus[] = [
  'unknown',
  'available',
  'downloaded',
  'missing',
  'html-only',
  'paywalled',
  'blocked',
  'failed',
]
const TASK_ACTIONS = [
  'current',
  'list',
  'activate',
  'get',
  'update',
  'run',
  'collect',
  'searchReport',
  'rounds',
  'annotate',
  'supplement',
  'compare',
  'stats',
] as const

/**
 * 每轮检索结束后的强约束尾句。
 *
 * 这是「模型可以建议完善检索、但不许自己立刻进入下一轮」的工具契约：
 * 既写在工具 description 里，也附在每次返回末尾，覆盖 `literature_task run`
 * 这条可能的旁路。
 */
const NO_AUTO_NEXT_ROUND =
  '本轮到此结束：请基于上面的结果给用户一份「如何完善检索」的建议（例如收窄或扩展检索式、调整年份/类型/数据源），但【禁止】自行发起下一次检索，不要再次调用 literature_search，也不要用 literature_task run 或 collect 绕过。只有当用户查看结果后明确要求调整（在对话框里说明，或在右侧栏改条件）时，才可在同一任务内发起下一轮，并保持 taskId 不变或省略以复用当前任务。'

/** `ctx.tools` 的最小结构接口（真实类型由 dsh 装配，不在本包类型面内）。 */
export interface ToolsService {
  register(definition: unknown): () => void
}

/** 执行时附带的上下文：取消信号 + 发起调用的会话。 */
interface ToolRunExec {
  signal?: AbortSignal
  /** 当前会话；用于把聚焦请求送回发起检索的那个对话。 */
  agent?: { id: string }
}

interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: { text: string }) => Array<{ type: 'text'; text: string }>
  }
  execute: (args: unknown, exec: ToolRunExec) => Promise<{ text: string }>
}

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args: unknown, value: { text: string }): Array<{ type: 'text'; text: string }> => [
    { type: 'text', text: value.text },
  ],
}

const RESEARCH_PROPERTIES = {
  collectionMode: { type: 'string', enum: ['preview', 'continuous'], description: 'preview 快速预览（默认）：每个「检索式 × 数据源」只取首页；continuous 连续收集：按篇数上限与页数预算逐页收集，可续取。仅在用户明确要求连续收集/尽量取全时选择 continuous。' },
  collectionLimit: { type: 'integer', minimum: 1, maximum: 50000, description: '本轮在线检索最多保存篇数，缺省用插件设置。' },
  pageBudget: { type: 'integer', minimum: 1, maximum: 1000, description: '一次连续收集最多请求的逻辑页数（所有来源合计），缺省 100，可暂停后续取。' },

} as const

const SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    ...RESEARCH_PROPERTIES,
    title: {
      type: 'string',
      description:
        '任务名称。仅新建任务时有效，请用能概括研究主题的短句自己命名（如「口臭治疗方案文献」）。复用已有任务时忽略。',
    },
    taskId: {
      type: 'string',
      description:
        '要复用的已有任务 id。同一主题的后续检索必须复用同一个任务；通常省略即可复用「当前任务」（最近一次使用或打开的任务，跨对话持续有效），也可用 literature_task list 查到 id 后显式指定。指定后不会新建任务、不会新开 tab。',
    },
    newTask: {
      type: 'boolean',
      description:
        '仅当用户明确要求「新建一个查询任务」，或研究主题与当前任务明显不同时才设为 true（此时请同时给 title）。同一主题改检索式（如加宽年份、换同义词）时绝对不要设 true。',
    },
    query: {
      type: 'string',
      description: '单条检索关键词，支持英文或中文；英文主题词召回更好。与 queries 至少给一个。',
    },
    queries: {
      type: 'array',
      maxItems: 20,
      description:
        '多条具名检索式：一次跑完、跨式去重，适合把主题拆成同义词/子问题。提供时忽略 query。',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '检索式文本。' },
          name: { type: 'string', description: '检索式名称，用于进度与贡献统计。' },
          enabled: { type: 'boolean', description: '是否启用，默认 true。' },
          perSource: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: '按数据源覆写检索式语法（key 为数据源 id）。',
          },
          sources: {
            type: 'array',
            items: { type: 'string', enum: [...SOURCE_IDS] },
            description: '可选：该检索式只在这些来源生效；省略表示跟随 sources。',
          },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
    types: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string' },
      description: '文献类型过滤（如 journal-article、review、preprint），精确匹配。',
    },
    sources: {
      type: 'array',
      items: { type: 'string', enum: [...SOURCE_IDS] },
      description: `要查询的数据源：${SOURCE_IDS.join(', ')}；省略表示默认数据源（googlescholar 需配置 SerpAPI Key，默认关闭）。pubmed / europepmc / pubtator 仅覆盖生物医学与临床，军工、工程、材料、计算机等非医学主题不要选择。`,
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_LIMIT,
      description: `每个来源取多少条，默认由插件配置决定，最大 ${MAX_LIMIT}。`,
    },
    yearFrom: { type: 'integer', minimum: 1, description: '起始出版年份（含）。' },
    yearTo: { type: 'integer', minimum: 1, description: '结束出版年份（含）。' },
    openAccessOnly: {
      type: 'boolean',
      description: '只返回开放获取文献。',
    },
    language: {
      type: 'string',
      enum: [...LANGUAGES],
      description: '语言筛选：any 不限、eng 英文、chi 中文。',
    },
    sort: {
      type: 'string',
      enum: [...SORT_MODES],
      description: '排序：relevance 相关度、citations 被引次数、year 出版年份。',
    },
  },
  additionalProperties: false,
}

const PLAN_PARAMETERS = {
  type: 'object',
  properties: {
    request: {
      type: 'string',
      description: '用户的研究需求原话（保留其偏好、时间范围与硬条件；不要自行改写成检索式）。',
    },
    title: {
      type: 'string',
      description: '新建任务时的标题；省略时优先使用方案自动生成的标题，再回落到检索式。',
    },
    taskId: {
      type: 'string',
      description: '可选：把方案保存为该任务的新轮草稿（旧轮结果保留，不检索）。',
    },
    newTask: {
      type: 'boolean',
      description: 'true = 保存为独立新任务草稿；省略时复用当前任务或新建。',
    },
  },
  required: ['request'],
  additionalProperties: false,
} as const

const TASK_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...TASK_ACTIONS],
      description:
        'current 读「当前任务」（推荐在执行检索/任务操作前先调用，确认这个对话正在用哪个任务，无需 id）；list 列任务；activate 切换「当前任务」并在右侧栏打开/聚焦该任务 tab（只切换、不检索，id 必填）；get 读条件与结果；update 改条件/标题/笔记/分组；run 重跑（仅在用户明确要求进入下一轮时使用）；collect 在当前轮按预算继续收集（用户明确要求时）；searchReport 读检索记录与原条件对照；rounds 读该任务的检索轮次历史；annotate 写筛读/分组；supplement 按用户提供的 DOI、PMID 或 arXiv ID 逐项核对后补录；compare 与旧任务对比；stats 读语料统计。',
    },
    id: { type: 'string', description: '任务 id。省略时使用本会话任务；activate 必填。' },
    withTaskId: { type: 'string', description: 'compare 时的基准任务 id。' },
    round: { type: 'integer', minimum: 1, description: 'supplement 可核对目标轮号；指定轮次可先用 literature_round switch 切换。' },
    identifier: { type: 'string', description: 'supplement 时用户提供的 DOI、PMID 或 arXiv ID，可含版本。' },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: 'get / list 返回条数，默认 30。',
    },
    offset: { type: 'integer', minimum: 0, description: '结果分页偏移。' },
    screening: { type: 'string', enum: [...SCREENINGS], description: '按筛读状态过滤。' },
    groupId: { type: 'string', description: '按任务内分组过滤。' },
    queryId: { type: 'string', description: '按检索式 id 过滤命中文献。' },
    q: { type: 'string', description: '标题/摘要关键词。' },
    hasPdf: {
      type: 'boolean',
      description: 'get 时只看有 PDF 直链或已下载的文献；引用「有 PDF 的那批」前先用它核对。',
    },
    missingFullText: { type: 'boolean', description: 'get 时只看尚无可用全文的文献。' },
    hasFullText: {
      type: 'boolean',
      description: 'get 时只看可获取全文的文献（含 PDF 直链、已下载与 HTML 全文）。',
    },
    pdfStatus: { type: 'string', enum: [...PDF_STATUSES], description: '按全文状态精确过滤。' },
    yearFrom: { type: 'integer', minimum: 1, maximum: 3000, description: '起始年份。' },
    yearTo: { type: 'integer', minimum: 1, maximum: 3000, description: '截止年份。' },
    source: { type: 'string', enum: [...SOURCE_IDS], description: '只看该数据源命中的文献。' },
    type: { type: 'string', description: '文献类型（精确匹配）。' },
    language: { type: 'string', enum: [...TASK_LANGUAGES], description: '语言码。' },
    venue: { type: 'string', description: '期刊/出处（精确匹配）。' },
    author: { type: 'string', description: '作者全名（精确匹配）。' },
    newOnly: { type: 'boolean', description: '只看相对基准任务新增的文献。' },
    supplementedOnly: { type: 'boolean', description: '只看手工补录的文献。' },
    fields: {
      type: 'string',
      enum: ['full', 'ids'],
      description:
        'get 的返回格式。full（默认）= 条件 + 摘要 + paperId，适合阅读；ids = 每条只回「paperId｜标题｜是否有 PDF」，一次最多 200 条，适合列出清单或核对范围（配 offset 翻页）。',
    },
    scope: {
      type: 'string',
      enum: ['task', 'filtered'],
      description: 'stats 的口径：task 全任务、filtered 当前筛选。',
    },
    patch: {
      type: 'object',
      description: 'update 时的修改内容。',
      properties: {
        title: { type: 'string' },
        notes: { type: 'string', description: '任务级研究笔记，覆盖写入。' },
        pinned: { type: 'boolean' },
        groups: {
          type: 'array',
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['id', 'name'],
            additionalProperties: false,
          },
        },
        conditions: {
          type: 'object',
          properties: {
            ...RESEARCH_PROPERTIES,
            queries: SEARCH_PARAMETERS.properties.queries,
            sources: SEARCH_PARAMETERS.properties.sources,
            pageSize: SEARCH_PARAMETERS.properties.limit,
            yearFrom: SEARCH_PARAMETERS.properties.yearFrom,
            yearTo: SEARCH_PARAMETERS.properties.yearTo,
            openAccessOnly: SEARCH_PARAMETERS.properties.openAccessOnly,
            language: SEARCH_PARAMETERS.properties.language,
            types: SEARCH_PARAMETERS.properties.types,
            sort: SEARCH_PARAMETERS.properties.sort,
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    papers: {
      type: 'array',
      maxItems: 50,
      description: 'annotate 时的逐篇写入（筛读 / 分组）。',
      items: {
        type: 'object',
        properties: {
          paperId: { type: 'string' },
          screening: { type: 'string', enum: [...SCREENINGS] },
          groupId: { type: ['string', 'null'] },
        },
        required: ['paperId'],
        additionalProperties: false,
      },
    },
  },
  required: ['action'],
  additionalProperties: false,
}

const EXPORT_PARAMETERS = {
  type: 'object',
  properties: {
    taskId: { type: 'string', description: '要导出的任务 id。' },
    format: {
      type: 'string',
      enum: [...EXPORT_FORMATS],
      description: 'csv 全量台账；ris / bibtex 供文献管理器；md 为分层检索报告；missing-csv / missing-md 为缺失全文补齐清单（可配 batchId，否则用整个任务）。',
    },
    batchId: { type: 'string', description: '导出缺失全文清单时限定到某个下载批次；省略则按整个任务。' },
    paperIds: {
      type: 'array',
      maxItems: 1500,
      items: { type: 'string' },
      description: '只导出指定论文；省略则按筛选导出。',
    },
    screening: { type: 'string', enum: [...SCREENINGS] },
    groupId: { type: 'string' },
    queryId: { type: 'string' },
  },
  required: ['taskId', 'format'],
  additionalProperties: false,
}

/**
 * 下载范围参数的字段名一律沿用 `ResultsQuery` / `PaperFilter`，让模型下载与
 * 界面筛选共用同一套口径；这里不引入任何新的条件表达式。
 */
const DOWNLOAD_PARAMETERS = {
  type: 'object',
  properties: {
    taskId: { type: 'string', description: '要下载的任务 id；省略则用当前任务。' },
    scope: {
      type: 'string',
      enum: [...DOWNLOAD_SCOPES],
      description:
        '下载范围，按用户话术选择：ids = 用户点名了具体文献且你已从工具结果看到确切 paperId；selected = 「右侧栏勾选的文献」；currentPage = 「当前页/这一页」；pages = 用户给了明确页码（「第 2 页」「第 4–5 页」），必须同时给 pages；currentView = 「当前全部/当前筛选下全部」（含跨页，默认，不等于整个任务）；all = 用户明确说「整个任务/所有文献/不管筛选」；group = 「xx 分组」（必须同时给 groupId）；filters = 用户给了年份、开放获取、关键词、来源、筛读状态等条件。',
    },
    pages: {
      type: 'array',
      maxItems: 20,
      items: { type: 'integer', minimum: 1, maximum: 500 },
      description:
        'scope=pages 时的页码，1-based，指用户在右侧栏看到的那一页（每页 20 条，按当前排序与筛选），不是任务条件的「每源条数」。例：「第二页」→ [2]；「第 4–5 页」→ [4,5]。页码由宿主按面板上报的视图快照换算成 paperId，你不要自己算 offset 或搬 id。',
    },
    pageBase: {
      type: 'string',
      enum: [...PAGE_BASES],
      description:
        '页码的基准，默认 view。view = 先按面板当前筛选/排序切页，再在页内套 hasPdf 等附加条件（「第二页里有 PDF 的文献」用这个）；filtered = 先把附加条件合并进筛选再切页（「有 PDF 的文献的第 2 页」用这个）。',
    },
    reason: {
      type: 'string',
      description: '一句话复述用户要下载的范围（会显示在右侧批量下载框里），必填。',
    },
    paperIds: {
      type: 'array',
      maxItems: 1500,
      items: { type: 'string' },
      description:
        'scope=ids 时的确切 paperId 列表。只能填你在工具返回的「paperId:」行里看到的 id，禁止编造或猜测；其余 id 会被忽略。',
    },
    q: { type: 'string', description: '标题/摘要关键词，用于「下载关于 xx 的文献」。' },
    rankingId: { type: 'string', description: '可选：当前面板使用排序快照 id（与面板视图一致时使用）。' },
    recommendationBatchId: { type: 'string', description: '可选：当前面板使用推荐批次 id（与面板视图一致时使用）。' },
    groupId: { type: 'string', description: '任务内分组 id；scope=group 时必填。' },
    queryId: { type: 'string', description: '只下某条检索式命中的文献。' },
    source: { type: 'string', enum: [...SOURCE_IDS], description: '只下该数据源命中的文献。' },
    yearFrom: { type: 'integer', minimum: 1, maximum: 3000, description: '起始年份。' },
    yearTo: { type: 'integer', minimum: 1, maximum: 3000, description: '截止年份。' },
    openAccessOnly: {
      type: 'boolean',
      description: '仅上游标记为开放获取的文献；与 hasPdf 不等价，不要同时默认开启。',
    },
    hasPdf: {
      type: 'boolean',
      description:
        '仅有 PDF 直链或已下载的文献。「下载当前页的所有 pdf 文献」用这个；付费墙文献会被跳过。',
    },
    missingFullText: { type: 'boolean', description: '只下尚无可用全文的文献。' },
    supplementedOnly: { type: 'boolean', description: '只处理手工补录的文献。' },
    hasFullText: {
      type: 'boolean',
      description: '只下可获取全文的文献（含 PDF 直链、已下载与 HTML 全文）。',
    },
    pdfStatus: {
      type: 'string',
      enum: [...PDF_STATUSES],
      description: '按全文状态精确筛选（如只要 missing 或 failed 的重试）。',
    },
    screening: { type: 'string', enum: [...SCREENINGS], description: '按筛读状态过滤。' },
    type: { type: 'string', description: '文献类型（精确匹配）。' },
    language: { type: 'string', enum: [...TASK_LANGUAGES], description: '语言码。' },
    venue: { type: 'string', description: '期刊/出处（精确匹配）。' },
    author: { type: 'string', description: '作者全名（精确匹配）。' },
  },
  required: ['scope', 'reason'],
  additionalProperties: false,
}

/** 下载工具额外支持的保存目录；Zotero 同步没有文件系统目录，不共用这个字段。 */
const DOWNLOAD_DIR_PROPERTY = {
  type: 'string',
  description:
    '用户明确指定的保存目录（如「下载到 ~/Downloads/论文」「保存到 /Users/me/文献」）。必须是绝对路径，或用 ~/ 表示主目录；不要把相对路径、猜测的路径或不存在的目录传进来。省略时右侧栏会弹出下载框、默认当前目录，由用户确认或改选（也可选工作空间之外的任意目录）。跳过按目录判断：记录里的文件已在本次目标目录中才跳过，换到新目录会重新下载并把记录路径改为本次结果（不复制旧文件）。',
} as const

const DOWNLOAD_TOOL_PARAMETERS = {
  ...DOWNLOAD_PARAMETERS,
  properties: {
    ...DOWNLOAD_PARAMETERS.properties,
    dir: DOWNLOAD_DIR_PROPERTY,
  },
}

/**
 * Zotero 同步的范围字段与下载**完全一致**（同一个 schema 展开），只把文案
 * 换成同步语境；额外多一个 `collection`。这样两个工具不会各自演化出一套
 * 筛选口径，模型学到的字段也能直接迁移。
 */
const ZOTERO_PARAMETERS = {
  ...DOWNLOAD_PARAMETERS,
  properties: {
    ...DOWNLOAD_PARAMETERS.properties,
    taskId: { type: 'string', description: '要同步的任务 id；省略则用当前任务。' },
    scope: {
      type: 'string',
      enum: [...DOWNLOAD_SCOPES],
      description:
        '同步范围，按用户话术选择：ids = 用户点名了具体文献且你已从工具结果看到确切 paperId；selected = 「右侧栏勾选的文献」；currentPage = 「当前页/这一页」；pages = 用户给了明确页码（「第 2 页」「第 4–5 页」），必须同时给 pages；currentView = 「当前全部/当前筛选下全部」（含跨页，默认，不等于整个任务）；all = 用户明确说「整个任务/所有文献/不管筛选」；group = 「xx 分组」（必须同时给 groupId）；filters = 用户给了年份、开放获取、关键词、来源、筛读状态等条件。',
    },
    pages: {
      type: 'array',
      maxItems: 20,
      items: { type: 'integer', minimum: 1, maximum: 500 },
      description:
        'scope=pages 时的页码，1-based，指用户在右侧栏看到的那一页（每页 20 条，按当前排序与筛选），不是任务条件的「每源条数」。例：「第二页」→ [2]；「第 4–5 页」→ [4,5]。页码由宿主按面板上报的视图快照换算成 paperId，你不要自己算 offset 或搬 id。',
    },
    pageBase: {
      type: 'string',
      enum: [...PAGE_BASES],
      description:
        '页码的基准，默认 view。view = 先按面板当前筛选/排序切页，再在页内套 hasPdf 等附加条件（「第二页里有 PDF 的文献」用这个）；filtered = 先把附加条件合并进筛选再切页（「有 PDF 的文献的第 2 页」用这个）。',
    },
    reason: {
      type: 'string',
      description: '一句话复述用户要同步的范围（会显示在右侧同步弹窗里），必填。',
    },
    paperIds: {
      type: 'array',
      maxItems: 1500,
      items: { type: 'string' },
      description:
        'scope=ids 时的确切 paperId 列表。只能填你在工具返回的「paperId:」行里看到的 id，禁止编造或猜测；其余 id 会被忽略。',
    },
    collection: {
      type: 'string',
      description:
        '用户点名的 Zotero 目标目录（名称或 id，如「综述」「C15」）。省略时右侧栏会弹出同步框、加载好文献，由用户自己选目录再点「同步」；填了则宿主按名称/ id 精确匹配，唯一命中时自动选中并立即开始，找不到或有歧义时本工具不下发指令并返回可用目录清单，让你在对话里向用户确认。不确定目录名就不要猜，直接省略本字段。',
    },
    q: { type: 'string', description: '标题/摘要关键词，用于「同步关于 xx 的文献」。' },
    queryId: { type: 'string', description: '只同步某条检索式命中的文献。' },
    source: { type: 'string', enum: [...SOURCE_IDS], description: '只同步该数据源命中的文献。' },
    hasPdf: {
      type: 'boolean',
      description: '仅有 PDF 直链或已下载的文献（这类才会带 PDF 附件）。',
    },
    missingFullText: { type: 'boolean', description: '只同步尚无可用全文的文献。' },
    hasFullText: {
      type: 'boolean',
      description: '只同步可获取全文的文献（含 PDF 直链、已下载与 HTML 全文）。',
    },
  },
  required: ['scope', 'reason'],
  additionalProperties: false,
}

/**
 * `literature_scope` 的参数：与下载 / 同步的范围字段**完全同构**，只把 reason
 * 设为可选（预览不产生指令，不需要复述）。同构是有意的：模型核对过一次范围后，
 * 直接把这套参数搬给 literature_download / literature_zotero 即可，不会再出现
 * 「预览的口径」和「执行的口径」两套。
 */
const SCOPE_PARAMETERS = {
  ...DOWNLOAD_TOOL_PARAMETERS,
  properties: {
    ...DOWNLOAD_TOOL_PARAMETERS.properties,
    reason: { type: 'string', description: '可选：一句话复述当前范围，仅用于回显。' },
  },
  required: ['scope'],
  additionalProperties: false,
}

interface TaskArgs {
  round?: number
  supplementedOnly?: boolean
  action: (typeof TASK_ACTIONS)[number]
  id?: string
  identifier?: string
  withTaskId?: string
  limit?: number
  offset?: number
  /** get 的过滤条件，与下载工具的筛选字段同一套口径。 */
  screening?: Screening
  groupId?: string
  queryId?: string
  q?: string
  hasPdf?: boolean
  missingFullText?: boolean
  hasFullText?: boolean
  pdfStatus?: PdfStatus
  yearFrom?: number
  yearTo?: number
  source?: SourceId
  type?: string
  language?: TaskLanguage
  venue?: string
  author?: string
  newOnly?: boolean
  /** get 的返回格式；`ids` 只回 paperId + 标题 + 是否有 PDF。 */
  fields?: 'full' | 'ids'
  scope?: 'task' | 'filtered'
  patch?: TaskPatch
  papers?: AnnotationInput[]
}

interface ExportArgs {
  taskId: string
  format: ExportFormat
  paperIds?: string[]
  screening?: Screening
  groupId?: string
  queryId?: string
  batchId?: string
}

interface DownloadArgs {
  taskId?: string
  scope: DownloadScope
  reason: string
  /** 用户点名的保存目录（绝对路径或 `~/...`）；缺省时弹窗默认当前目录。 */
  dir?: string
  paperIds?: string[]
  /** `scope='pages'` 时 1-based 页码。 */
  pages?: number[]
  /** 页码基准，默认 `view`。 */
  pageBase?: PageBase
  /** 模型显式给出的附加条件（视图筛选由服务层另行合并）。 */
  filter: PaperFilter
  rankingId?: string
  recommendationBatchId?: string
}

/** Zotero 同步 = 同一套范围参数 + 可选的对话里点名的目标目录。 */
interface ZoteroArgs extends DownloadArgs {
  collection?: string
}

interface SearchArgs extends ResearchOptions {
  query: string
  /** 新建任务时的名称；复用时可选（传了会顺手改名）。 */
  title?: string
  /** 显式指定要复用的任务 id。 */
  taskId?: string
  /** 主题变了，强制新建任务。 */
  newTask?: boolean
  queries?: QueryInput[]
  types?: string[]
  sources?: SourceId[]
  pageSize?: number
  yearFrom?: number
  yearTo?: number
  openAccessOnly?: boolean
  language?: TaskLanguage
  sort?: SortMode
}

/** 构造本插件注册的全部工具（每次注册都新造定义，便于整体替换）。 */
export function literatureTools(service: TaskService, deps: ModelOperationDeps = {}): ToolDefinition[] {
  return [
    {
      name: 'literature_search',
      description:
        '检索免费开放学术文献。并发查询 OpenAlex、Crossref、Semantic Scholar、arXiv、DOAJ、OpenAIRE 等多学科源；PubMed / Europe PMC / PubTator 仅覆盖生物医学与临床，非医学主题不要选择。跨源与跨检索式去重合并成一篇文献一条，返回标题、作者、年份、出处、DOI、被引次数、开放获取状态与摘要，支持一次提交多条检索式（queries）。' +
        '【任务模型】一个研究主题 = 一个任务 = 一个右侧栏 tab；一个对话只保留一个任务 tab。若不确定这个对话当前用哪个任务，先调用 literature_task（action=current）查清再执行。默认复用「当前任务」并在同一任务内开新一轮：任务 id 不变、tab 不变，结果替换为最新一轮，已有的已读/纳入/排除/备注按文献身份保留；绝不会新建任务或新开 tab。当前任务优先取当前会话右侧栏打开的任务；没有会话记录时使用宿主持久化的最近任务；用户从右侧栏点开别的任务会切换当前任务，用户要求切换时也可用 literature_task action=activate 切换（不要靠再检索一次来切换）。只有用户明确要求新建查询任务，或研究主题与当前任务明显不同时，才传 newTask=true 并用 title 给新任务起一个概括主题的名称；也可用 taskId 显式指定要复用的任务（先用 literature_task current/list 查 id，或让用户点右侧栏的「加入对话」把任务 id 带进对话）。每次调用请提交【完整】的新检索条件，缺省项回落到插件默认设置而非沿用旧条件。' +
        '新建任务时 Host 会自动附带一份标准检索方案（mode=manual，不额外调用模型）；若用户想先看方案再检索，请改用 literature_plan。' +
        '已有草稿并只要求开始执行时，调用 literature_task run 保留草稿条件。' +
        '【轮次约束】本轮检索结束后，只给用户一份「如何完善检索」的建议，禁止自行发起下一轮、禁止重复调用本工具；必须等用户查看结果后，在右侧栏调整条件、或在对话里明确要求调整，才可在同一任务里再搜一次。' +
        '【完整性】已取回数量不等于来源总命中；执行结束不等于取全。缺源、失败、截断或检索条件差异时，不得宣称复现成功或否定原文数量。可用 literature_task searchReport 查看记录，collect 在同轮按预算继续取回（必须用户明确要求，禁止自动循环调用）。' +
        '超过 25 秒仍在进行时会先返回当前进度，任务会继续在右侧栏完成。适合找论文、查某主题的代表作、补充参考文献。',
      parameters: SEARCH_PARAMETERS,
      output: TEXT_OUTPUT,
      async execute(args, exec): Promise<{ text: string }> {
        const input = readSearchArgs(args)
        const { title, taskId, newTask, ...conditions } = input
        const workspace = await resolveSessionWorkspace(exec.agent?.id)
        const createInput = {
          ...conditions,
          origin: 'model' as const,
          runNow: false,
          ...(workspace === undefined ? {} : { workspace }),
        }
        let task: SearchTask | undefined
        let reused = false

        if (taskId !== undefined) {
          task = await service.get(taskId)
          reused = true
        } else if (newTask !== true) {
          task = await service.currentTask(exec.agent?.id)
          reused = task !== undefined
        }

        if (task === undefined) {
          task = await service.create({
            ...createInput,
            ...(title === undefined ? {} : { title }),
          })
        } else {
          // 上一轮还在跑时先等，绝不「换一个任务重搜」——那正是多开 tab 的根因。
          const idle = await service.waitUntilIdle(task.id, WAIT_PREVIOUS_MS, exec.signal)
          if (!idle) {
            return {
              text: [
                `任务「${task.title}」（id: ${task.id}）的上一轮仍在检索中，本次调整未执行。`,
                '请勿新建任务、请勿重复检索；可用 literature_task get 查看进度，等用户查看结果并明确要求后，再在【同一个任务】里发起下一轮。',
                NO_AUTO_NEXT_ROUND,
              ].join('\n'),
            }
          }
        }

        // 让客户端把该任务 tab 打开/切到前台（右侧面板关着时重新打开）。
        service.setCurrentTask(task.id, exec.agent?.id)
        service.focusTask(task.id, task.title, exec.agent?.id)

        // 复用时不带 title：命名只属于新建任务，避免误改已有任务名。
        const running = reused
          ? service.rerun(task.id, createInput, 'model')
          : service.run(task.id, 'new', 'model')
        let outcome: 'done' | 'timeout'
        try {
          outcome = await runWithin(service, task.id, exec.signal, running)
        } catch (error) {
          if (
            error instanceof SearchError &&
            (error.code === 'conflict' || error.code === 'not_found')
          ) {
            return {
              text: [
                `任务「${task.title}」（id: ${task.id}）无法开新一轮：${error.message}`,
                '请先用 literature_task list / get 确认任务状态；不要新建任务来绕过，也不要重复检索。',
                NO_AUTO_NEXT_ROUND,
              ].join('\n'),
            }
          }
          throw error
        }
        const detail = await service.getDetail(task.id)
        const page = await service.results(task.id, { limit: TOOL_PAPER_LIMIT })
        return { text: formatTaskResult(detail, page, outcome, reused) }
      },
    },
    {
      name: 'literature_sources',
      description:
        '列出本插件已接入的文献数据源：能力（摘要、被引次数、开放获取、PDF 链接）、限流额度、检索式语法与是否需要可选 API Key。默认数据源均免费；Google Scholar 需在设置页配置 SerpAPI Key（有免费额度，超出付费），未配置时不参与检索。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: TEXT_OUTPUT,
      async execute(): Promise<{ text: string }> {
        return { text: formatSources(service.coverageCapability()) }
      },
    },
    {
      name: 'literature_plan',
      description:
        '把用户的研究需求整理成可检查、可编辑的检索方案（SearchPlan：需求拆解、概念词表、检索块与数据源）并保存为草稿；不执行检索、不产生任何数据源请求。数据源按主题学科匹配：生物医学源仅用于医学、临床、生命科学主题。' +
        '仅当用户说“先给我检索方案 / 先设计方案 / 确认后再检索”时使用；用户明确说“直接帮我查”时请改用 literature_search。' +
        '保存后请提示用户在右侧栏检查或修改方案，并自行点击「保存并开始检索」；不要自动开始检索、不要重复生成。可用 literature_task get 读取方案与 taskId。',
      parameters: PLAN_PARAMETERS,
      output: TEXT_OUTPUT,
      async execute(args, exec): Promise<{ text: string }> {
        const input = readPlanArgs(args)
        if (deps.generatePlan === undefined) {
          throw new Error('当前插件没有可用的模型服务，无法生成方案；请让用户在右侧栏手工创建')
        }
        const workspace = await resolveSessionWorkspace(exec.agent?.id)
        const generated = await deps.generatePlan(input.request, {
          ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
        })
        const { plan, model } = generated
        let task: SearchTask | undefined
        if (input.taskId !== undefined) {
          const target = await service.get(input.taskId)
          const idle = await service.waitUntilIdle(target.id, WAIT_PREVIOUS_MS, exec.signal)
          if (!idle) {
            return {
              text: `任务「${target.title}」（id: ${target.id}）仍在运行，方案尚未保存；请等待本轮结束后再保存方案。`,
            }
          }
          task = await service.savePlanDraft(target.id, plan, {
            rev: target.rev,
            ...(input.title === undefined ? {} : { title: input.title }),
            runNow: false,
            origin: 'model',
            ...(workspace === undefined ? {} : { workspace }),
          })
        } else if (input.newTask !== true) {
          const current = await service.currentTask(exec.agent?.id)
          if (current !== undefined) {
            const idle = await service.waitUntilIdle(current.id, WAIT_PREVIOUS_MS, exec.signal)
            if (idle) {
              task = await service.savePlanDraft(current.id, plan, {
                rev: current.rev,
                ...(input.title === undefined ? {} : { title: input.title }),
                runNow: false,
                origin: 'model',
                ...(workspace === undefined ? {} : { workspace }),
              })
            }
          }
        }
        if (task === undefined) {
          task = await service.createFromPlan({
            plan,
            ...(input.title === undefined ? {} : { title: input.title }),
            target: { kind: 'newTask' },
            runNow: false,
            origin: 'model',
            ...(workspace === undefined ? {} : { workspace }),
          })
        }
        service.setCurrentTask(task.id, exec.agent?.id)
        service.focusTask(task.id, task.title, exec.agent?.id)
        const detail = await service.getDetail(task.id)
        const savedPlan = detail.plan ?? plan
        return {
          text: [
            `已生成检索方案并保存为草稿（不检索）：任务「${detail.title}」（id: ${detail.id}，方案 v${savedPlan.version}，mode=${savedPlan.mode}，模型 ${model.provider}/${model.model}）。`,
            '本次检索请求 0 次，尚未开始检索；草稿不会在后台自动开始。',
            summarizePlan(savedPlan),
            '请在右侧栏检查或修改方案；用户确认后自行点击「保存并开始检索」。',
          ].join('\n'),
        }
      },
    },
    {
      name: 'literature_task',
      description:
        '读取与推进已保存的检索任务。supplement 按 DOI、PMID 或 arXiv ID 补录到本会话当前轮并显示面板反馈，可用 get + supplementedOnly 核对。轮次切换和草稿用 literature_round。current 读「当前任务」（推荐在执行任何检索/任务操作前先调用，确认这个对话正在用哪个任务；无需 id）；list 列出任务；activate 切换「当前任务」并在右侧栏打开/聚焦该任务 tab（只切换、不检索，id 必填）；get 读条件、分组、笔记与结果（可按筛读/分组/检索式/关键词/年份/来源/类型/语言/全文状态/是否有 PDF 过滤；fields=ids 时每条只回「paperId｜标题｜有无 PDF」，一次最多 200 条，适合列清单或核对范围）；update 改标题、条件、任务笔记与分组；collect 在当前轮继续收集（须用户明确要求）；searchReport 读逐源检索记录、完整性与原条件对照；rounds 读该任务的检索轮次历史（每轮时间、条件、发起方、命中数与状态）；annotate 批量写入筛读状态与分组；compare 与旧任务按论文身份对比新增/缺失；stats 读语料统计（年份、来源、期刊、作者、类型、语言）。' +
        'current / get 会回显「面板视图：第 x/y 页｜每页 20 条｜筛选…」，这是判断用户所说「第几页」的唯一依据；含页码的下载/同步请直接用 literature_download 的 scope=pages，不要靠 get 的 offset 自己拼页码。' +
        '注意：一个对话只保留一个任务 tab；用户要求切换任务（如「切到口臭那个任务」）时，先用 list / current 找到任务 id，再调用 activate——它会原位替换右侧 tab、把该任务设为「当前任务」，不发起检索；不要通过再检索一次来切换。run 会在指定任务内开新一轮检索（并把它设为当前任务），与 literature_search 一样受「用户查看结果并明确要求后才能进入下一轮」约束，不能用它绕过该约束自行加搜；也不要用 update 改完条件就立刻 run。适合在检索之后做筛选、整理与汇报。用户要求批量下载 PDF 时改用 literature_download，要求批量存入 Zotero 时改用 literature_zotero。',
      parameters: TASK_PARAMETERS,
      output: TEXT_OUTPUT,
      async execute(args, exec): Promise<{ text: string }> {
        return {
          text: await runTaskAction(service, readTaskArgs(args), exec.signal, exec.agent?.id),
        }
      },
    },
    {
      name: 'literature_export',
      description:
        '把检索任务导出为文件并返回落盘路径。csv 是全量筛读台账（含命中检索式、筛读状态、分组）；ris / bibtex 供 Zotero、EndNote 等文献管理器；md 是分层检索报告（漏斗、按分组的阅读清单、开放获取与 PDF 覆盖率、对比新增）。可按筛读状态、分组、检索式或指定 paperIds 限定范围。',
      parameters: EXPORT_PARAMETERS,
      output: TEXT_OUTPUT,
      async execute(args): Promise<{ text: string }> {
        return { text: await runExport(service, readExportArgs(args)) }
      },
    },
    {
      name: 'literature_scope',
      description:
        '只读的「范围预演」：把用户的说法（当前页 / 第 2 页 / 第 4–5 页 / 当前筛选全部 / 全部 / 分组 / 条件）算成一份 paperId 清单并回显，**不下载、不同步、不修改任何数据**。' +
        '返回：范围说明、命中篇数、按面板每页 20 条算出的总页数与本次页窗口、面板当前视图（第 x/y 页、筛选条件）、清单前 10 篇（paperId + 是否有 PDF）。' +
        '适合两种情况：(1) 用户提到了页码或范围较模糊，先预演一次确认「第 2 页」到底是哪 20 篇；(2) 执行前核对命中篇数，避免下错范围。参数与 literature_download / literature_zotero 完全一致（scope + pages + pageBase + 筛选字段），核对无误后把它们原样传给下载 / 同步工具即可，不需要搬 paperId。' +
        '注意：页码只能用 scope=pages + pages 表达（1-based，宿主按视图快照换算）；不要自己用 offset 推算页码，也不要把 ids 当页码范围。下载目录也从这里预演：带上 dir 会回显核对，但不会写盘。',
      parameters: SCOPE_PARAMETERS,
      output: TEXT_OUTPUT,
      async execute(args, exec): Promise<{ text: string }> {
        return {
          text: await runScopePreview(service, readScopeArgs(args, false), exec.agent?.id),
        }
      },
    },
    {
      name: 'literature_download',
      description:
        '在用户要求「帮我下载 XX 文献 / 下载当前页的所有 pdf 文献 / 下载 xx 分组下的文献 / 下载 xx 条件的文献 / 帮我下载当前全部文献」时调用：把范围算成一份已校验的 paperId 清单，下发给右侧栏，右侧栏会自动弹出批量下载框并立即逐篇下载，用户能看到每篇标题、来源与实时状态，也能点「取消下载」中止。' +
        '【范围怎么选】用户点名具体文献且你已在工具结果的「paperId:」行看到确切 id → scope=ids 并给 paperIds；「当前页/这一页」→ scope=currentPage；「第 2 页」「第 4–5 页」→ scope=pages 并给 pages（1-based，页码指面板上那一页，宿主换算，不要自己算 offset）；「当前全部/当前筛选下全部」→ scope=currentView（含跨页，不等于整个任务）；明确说「整个任务/所有文献/不管筛选」→ scope=all；「xx 分组」→ scope=group + groupId；给了年份、OA、关键词、来源、筛读状态等条件 → scope=filters 并填对应字段。pages 与 hasPdf 同时给时，默认先按面板切页、再在页内留下有 PDF 的（「第二页里有 PDF 的文献」）；要「有 PDF 的文献的第 2 页」则传 pageBase=filtered。' +
        '【重要】你看不到右侧栏界面，「当前页」「第 N 页」「当前筛选全部」由宿主用面板上报的视图快照 + 服务端筛选精确计算，不要自己猜页码或编造 paperId；页码不等于任务条件的「每源条数」（面板每页恒为 20 条）。范围不确定时先调 literature_scope 预演，再执行。scope=ids 时只能使用工具结果里出现过的 paperId，无效 id 会被忽略。hasPdf 表示「有 PDF 直链或已下载」，openAccessOnly 表示上游标记为开放获取，两者不等价，不要同时默认开启。' +
        '【保存目录】用户点名了保存目录（如「把第一页有 PDF 的文献下载到 ~/Downloads/论文」「保存到 /Users/me/文献」）时传 dir：绝对路径或 ~/ 开头；宿主会直接开始下载到该目录（可位于工作空间之外），用户仍能在弹窗里看到实时状态并取消。没点名目录就省略 dir，右侧栏会弹出下载框、默认当前目录，等用户确认或改选后再开始；不要为了「填满参数」猜一个目录。跳过按目录判断：记录中的文件已在本次目标目录里才跳过；换到新目录会重新下载，路径以最后一次下载为准。' +
        '本工具只下发指令、不等待下载完成，也不要重复调用同一条指令或臆测下载结果；若范围为空会返回原因而不下发。需要检索后再下载时，先按检索工具的轮次约束完成检索，再由用户明确提出下载。用户要求把文献「存入 Zotero / 同步到文献库」时改用 literature_zotero，不要用本工具。',
      parameters: DOWNLOAD_TOOL_PARAMETERS,
      output: TEXT_OUTPUT,
      async execute(args, exec): Promise<{ text: string }> {
        return { text: await runDownload(service, readScopeArgs(args), exec.agent?.id) }
      },
    },
    {
      name: 'literature_zotero',
      description:
        '在用户要求「把这批文献存入 Zotero / 存到『综述』目录 / 把当前页的文献同步到 Zotero / 把 xx 分组的文献存进 Zotero」时调用：把范围算成一份已校验的 paperId 清单，下发给右侧栏，右侧栏复用「存入 Zotero」弹窗逐篇同步，用户能看到每篇标题、来源与实时状态，也能中途取消。' +
        '【目录怎么选】用户点名了目标目录（如「综述」「C15」）→ 填 collection，宿主会在本机 Zotero 目录列表里精确匹配，唯一命中时弹窗自动选中该目录并立即开始同步；没点名 → 省略 collection，弹窗加载好文献和目录后由用户自己选目录再点「同步」（与手动操作完全一致）；匹配失败或有歧义、Zotero 没开、同步在设置里关闭时，本工具不下发指令并返回原因与可用目录清单，此时请在对话里向用户确认目录或请其检查 Zotero，绝不猜一个目录就写入。也可以先主动问一句「要存到哪个目录」，但不要把它当成必经步骤。' +
        '【范围怎么选】与 literature_download 完全相同的 8 种 scope 和筛选字段：用户点名具体文献且你已在工具结果的「paperId:」行看到确切 id → scope=ids + paperIds；「勾选的」→ selected；「当前页」→ currentPage；「第 2 页 / 第 4–5 页」→ scope=pages + pages（1-based，面板上那一页）；「当前全部」→ currentView（含跨页，不等于整个任务）；「整个任务」→ all；「xx 分组」→ scope=group + groupId；给了年份、OA、关键词、筛读状态等条件 → scope=filters 并填对应字段。你看不到右侧栏界面，「当前页 / 第 N 页 / 当前筛选全部」由宿主用面板上报的视图快照 + 服务端筛选精确计算，不要自己猜页码或编造 paperId；面板每页恒为 20 条，与任务条件的「每源条数」不是一回事。范围不确定时先调 literature_scope 预演，再同步。' +
        '同步按已保存的检查点复用可核验的 Zotero 条目，目录只读时只存条目；查询结果或只补传附件用 literature_transfer。本工具只下发指令、不等同步完成，也不要重复调用同一条指令或臆测同步结果；范围为空会返回原因而不下发。需要检索后再同步时，先按检索工具的轮次约束完成检索，再由用户明确提出同步。',
      parameters: ZOTERO_PARAMETERS,
      output: TEXT_OUTPUT,
      async execute(args, exec): Promise<{ text: string }> {
        return { text: await runZotero(service, readZoteroArgs(args), exec.agent?.id) }
      },
    },
    {
      name: 'literature_rank',
      description:
        '按研究目标对当前查询结果做语义重排序（B01）、生成推荐理由与引文核对（B02）、管理推荐批次与反馈（B04）。' +
        '用户说「帮我把当前查询按目标重排一下 / 按 xx 目标重排这些文献 / 评估前 N 篇 / 为什么推荐 / 生成推荐清单 / 记录反馈」时调用；start 绝不自动触发，不要因为检索结束就自行评估。' +
        '【start 一键重排】直接调 action=start 即可自己执行完：默认等待评估完成（最多 90 秒）并返回按分数降序的前 limit 篇（分数 + 理由 + paperId），完成后自动把右侧栏切到该排序快照。' +
        'question 可省略：用户给了研究目标就按用户原话填；用户没给时优先从当前对话研究上下文归纳成一句具体目标填入；归纳不出再省略，Host 会自动用任务研究方案目标或任务标题兜底。' +
        'scope 可省略：默认 view（面板当前筛选范围，无筛选时即当前轮全部；无视图快照时回落整个任务）；也可选 task（整个任务）、currentPage（面板当前页 20 篇）、filter（配 filter 字段）、selected（配 paperIds）。count 默认 100、上限 200。' +
        '若超时仍在后台评估，右侧栏会在跑完后自动应用排序；不要频繁空转轮询 status，可先告知用户正在后台评估，稍后用户询问或调一次 action=status 读取最新完成快照的排名结果。' +
        'action=status 查看进度，若已有完成的评估或传了 rankingId 会一并返回按分数排序的前 limit 篇；cancel 取消运行中的评估（不产生快照）；' +
        'explain 读取或生成单篇理由卡并回显引文核对结果（需要 rankingId + paperId，force 可强制重新生成）；recommend 用快照生成前 topN 篇推荐批次（需要 rankingId）；' +
        'feedback 只写推荐反馈（需要 batchId + paperId + verdict=aligned|offTopic|clear，不改变正式筛读）；list 列出排序快照与推荐批次。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'status', 'cancel', 'explain', 'recommend', 'feedback', 'list'] },
          taskId: { type: 'string', description: '任务 id；省略时使用当前任务。' },
          question: {
            type: 'string',
            description:
              'start 时的研究目标（不超过 300 字）。用户明说就照填；用户没明说时可从对话上下文归纳后填入；省略时自动使用任务方案目标（无则任务标题）。',
          },
          scope: {
            type: 'string',
            enum: ['view', 'currentPage', 'task', 'filter', 'selected'],
            description:
              'start 的评估范围：view（默认，面板当前筛选全部，无筛选则当前任务全部）、currentPage（面板当前页）、task（整个任务）、filter（用 filter 字段）、selected（用 paperIds）。',
          },
          filter: {
            type: 'object',
            description: 'scope=filter 时的界面筛选投影（键名同 ResultsQuery：q / source / yearFrom / yearTo / screening / groupId 等）；省略 scope 但传了 filter 时自动按 filter 处理。',
          },
          paperIds: { type: 'array', maxItems: 1500, items: { type: 'string' }, description: 'scope=selected 时的 paperId 列表。' },
          count: { type: 'integer', minimum: 1, maximum: 200, description: '本次最多评估篇数，默认 100、上限 200。' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'start 完成或 status 查看快照时返回的排名前 N 篇条数，默认 20、上限 100。' },
          wait: { type: 'boolean', description: 'start 时是否等待评估完成并返回排序结果，默认 true（最多等 90 秒，超时后后台继续跑并自动同步右侧栏）。' },
          applyToPanel: { type: 'boolean', description: 'start 评估完成后是否自动把右侧栏切到本次排序快照，默认 true。' },
          rankingId: { type: 'string', description: 'status 查看指定快照详情、或 explain / recommend 使用的排序快照 id。' },
          batchId: { type: 'string', description: 'feedback 使用的推荐批次 id。' },
          paperId: { type: 'string', description: 'explain / feedback 的单篇 paperId。' },
          force: { type: 'boolean', description: 'explain 时强制重新生成理由。' },
          topN: { type: 'integer', minimum: 1, maximum: 1000, description: 'recommend 的推荐前 N 篇。' },
          verdict: { type: 'string', enum: ['aligned', 'offTopic', 'clear'], description: 'feedback 反馈：aligned=符合方向，offTopic=偏题，clear=清除。' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: TEXT_OUTPUT,
      async execute(args, exec): Promise<{ text: string }> {
        return { text: await runRank(service, asRecord(args), exec.agent?.id, exec.signal) }
      },
    },
    ...modelOperations(service, deps).map(({ run, ...operation }): ToolDefinition => ({
      ...operation,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        return { text: await run(asRecord(args), exec.agent?.id, exec.signal) }
      },
    })),
  ]
}

/** 把模型给的参数收窄成建任务输入；非法输入抛错给模型看。 */
function readSearchArgs(args: unknown): SearchArgs {
  const record = asRecord(args)

  const queryRaw = record['query']
  if (queryRaw !== undefined && typeof queryRaw !== 'string') {
    throw new Error('query 必须是字符串')
  }
  const query = typeof queryRaw === 'string' ? queryRaw.trim() : ''
  const queries = readQueries(record['queries'])
  if (query === '' && queries === undefined) {
    throw new Error('query 与 queries 至少提供一项')
  }

  const input: SearchArgs = { query, ...readResearchOptions(record) }
  if (queries !== undefined) input.queries = queries

  const title = readText(record['title'], 'title')
  if (title !== undefined) input.title = title.slice(0, 120)
  const taskId = readText(record['taskId'], 'taskId')
  if (taskId !== undefined) input.taskId = taskId
  if (record['newTask'] !== undefined) {
    if (typeof record['newTask'] !== 'boolean') throw new Error('newTask 必须是布尔值')
    input.newTask = record['newTask']
  }
  if (input.newTask === true && input.taskId !== undefined) {
    throw new Error('taskId 与 newTask 不能同时使用；要复用请只给 taskId，要新建请只给 newTask')
  }

  const types = readTypes(record['types'])
  if (types !== undefined) input.types = types

  const sourcesRaw = record['sources']
  if (sourcesRaw !== undefined) {
    if (!Array.isArray(sourcesRaw) || !sourcesRaw.every((item) => typeof item === 'string')) {
      throw new Error('sources 必须是字符串数组')
    }
    const invalid = sourcesRaw.filter((item) => !(SOURCE_IDS as readonly string[]).includes(item))
    if (invalid.length > 0) {
      throw new Error(`未知数据源：${invalid.join(', ')}；可选 ${SOURCE_IDS.join(', ')}`)
    }
    input.sources = sourcesRaw as SourceId[]
  }

  const limit = readInteger(record['limit'], 'limit', MAX_LIMIT)
  if (limit !== undefined) input.pageSize = limit
  const yearFrom = readInteger(record['yearFrom'], 'yearFrom')
  if (yearFrom !== undefined) input.yearFrom = yearFrom
  const yearTo = readInteger(record['yearTo'], 'yearTo')
  if (yearTo !== undefined) input.yearTo = yearTo
  if (record['openAccessOnly'] === true) input.openAccessOnly = true

  const language = record['language']
  if (language !== undefined) {
    if (typeof language !== 'string' || !(LANGUAGES as readonly string[]).includes(language)) {
      throw new Error(`language 只能是 ${LANGUAGES.join(' / ')}`)
    }
    input.language = language as TaskLanguage
  }
  const sort = record['sort']
  if (sort !== undefined) {
    if (typeof sort !== 'string' || !(SORT_MODES as readonly string[]).includes(sort)) {
      throw new Error(`sort 只能是 ${SORT_MODES.join(' / ')}`)
    }
    input.sort = sort as SortMode
  }

  return input
}

function readQueries(value: unknown): QueryInput[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('queries 必须是非空数组')
  }
  if (value.length > 20) throw new Error('queries 最多 20 条')
  return value.map((entry, index) => {
    const record = asRecord(entry)
    const text = record['text']
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error(`第 ${index + 1} 条检索式缺少 text`)
    }
    const input: QueryInput = { text: text.trim() }
    const name = record['name']
    if (typeof name === 'string' && name.trim() !== '') input.name = name.trim().slice(0, 80)
    if (record['enabled'] !== undefined) {
      if (typeof record['enabled'] !== 'boolean') throw new Error('enabled 必须是布尔值')
      input.enabled = record['enabled']
    }
    const perSource = record['perSource']
    if (perSource !== undefined && perSource !== null) {
      const overrides: Partial<Record<SourceId, string>> = {}
      for (const [key, raw] of Object.entries(asRecord(perSource))) {
        if (!(SOURCE_IDS as readonly string[]).includes(key)) {
          throw new Error(`未知数据源：${key}；可选 ${SOURCE_IDS.join(', ')}`)
        }
        if (typeof raw !== 'string') throw new Error(`perSource.${key} 必须是字符串`)
        overrides[key as SourceId] = raw
      }
      input.perSource = overrides
    }
    const blockSources = record['sources']
    if (Array.isArray(blockSources)) {
      const valid = SOURCE_IDS.filter((id) => blockSources.includes(id))
      if (valid.length > 0) input.sources = valid
    }
    return input
  })
}

function readTypes(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error('types 必须是字符串数组')
  }
  const types = value
    .map((item) => item.trim().slice(0, 40))
    .filter((item) => item !== '')
    .slice(0, 20)
  return types.length === 0 ? undefined : types
}

function readInteger(value: unknown, name: string, max?: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} 必须是正整数`)
  }
  if (max !== undefined && value > max) throw new Error(`${name} 不能超过 ${max}`)
  return value
}

/**
 * 等待一次已在跑的执行，最多 {@link MODEL_WAIT_MS}。
 *
 * `running` 由调用方启动（新建走 `service.run`，复用走 `service.rerun`）。
 * 超时不取消任务：模型先拿到当前结果，右侧栏继续跑完。调用方中止则取消任务。
 */
async function runWithin(
  service: TaskService,
  id: string,
  signal: AbortSignal | undefined,
  running: Promise<unknown>,
): Promise<'done' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), MODEL_WAIT_MS)
  })

  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal === undefined) return
    onAbort = (): void => {
      void service.cancel(id).catch(() => undefined)
      reject(new Error('检索调用被中断'))
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })

  try {
    return await Promise.race([running.then(() => 'done' as const), timeout, aborted])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

function readPlanArgs(args: unknown): {
  request: string
  title?: string
  taskId?: string
  newTask?: boolean
} {
  const record = asRecord(args)
  const request = record['request']
  if (typeof request !== 'string' || request.trim() === '') {
    throw new Error('request 必须是非空字符串')
  }
  const title = record['title']
  if (title !== undefined && typeof title !== 'string') throw new Error('title 必须是字符串')
  const taskId = record['taskId']
  if (taskId !== undefined && (typeof taskId !== 'string' || taskId.trim() === '')) {
    throw new Error('taskId 必须是非空字符串')
  }
  const newTask = record['newTask']
  if (newTask !== undefined && typeof newTask !== 'boolean') throw new Error('newTask 必须是布尔值')
  return {
    request: request.trim().slice(0, 2000),
    ...(typeof title === 'string' && title.trim() !== '' ? { title: title.trim().slice(0, 120) } : {}),
    ...(typeof taskId === 'string' && taskId.trim() !== '' ? { taskId: taskId.trim() } : {}),
    ...(typeof newTask === 'boolean' ? { newTask } : {}),
  }
}

function readTaskArgs(args: unknown): TaskArgs {
  const record = asRecord(args)
  const action = record['action']
  if (typeof action !== 'string' || !(TASK_ACTIONS as readonly string[]).includes(action)) {
    throw new Error(`action 只能是 ${TASK_ACTIONS.join(' / ')}`)
  }
  const input: TaskArgs = { action: action as TaskArgs['action'] }

  const id = readText(record['id'], 'id')
  if (id !== undefined) input.id = id
  if (input.action === 'activate' && input.id === undefined) {
    throw new Error(`action=${input.action} 需要 id`)
  }

  if (input.action === 'supplement') {
    const identifier = readText(record['identifier'], 'identifier')
    if (identifier === undefined || identifier.length > 512) throw new Error('supplement 需要有效的 identifier')
    input.identifier = identifier
    input.round = readInteger(record['round'], 'round')
  }

  const withTaskId = readText(record['withTaskId'], 'withTaskId')
  if (withTaskId !== undefined) input.withTaskId = withTaskId
  if (input.action === 'compare' && input.withTaskId === undefined) {
    throw new Error('compare 需要 withTaskId')
  }

  const limit = readInteger(record['limit'], 'limit', 200)
  if (limit !== undefined) input.limit = limit

  const offset = record['offset']
  if (offset !== undefined) {
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      throw new Error('offset 必须是非负整数')
    }
    input.offset = offset
  }

  const screening = record['screening']
  if (screening !== undefined) {
    if (typeof screening !== 'string' || !(SCREENINGS as readonly string[]).includes(screening)) {
      throw new Error(`screening 只能是 ${SCREENINGS.join(' / ')}`)
    }
    input.screening = screening as Screening
  }
  const groupId = readText(record['groupId'], 'groupId')
  if (groupId !== undefined) input.groupId = groupId
  const queryId = readText(record['queryId'], 'queryId')
  if (queryId !== undefined) input.queryId = queryId
  const q = readText(record['q'], 'q')
  if (q !== undefined) input.q = q

  // get 的筛选字段与下载工具同口径，复用同一个校验函数，避免两套白名单。
  const filter = readScopeFilter(record)
  if (filter.hasPdf === true) input.hasPdf = true
  if (filter.missingFullText === true) input.missingFullText = true
  if (filter.hasFullText === true) input.hasFullText = true
  if (filter.pdfStatus !== undefined) input.pdfStatus = filter.pdfStatus
  if (filter.yearFrom !== undefined) input.yearFrom = filter.yearFrom
  if (filter.yearTo !== undefined) input.yearTo = filter.yearTo
  if (filter.source !== undefined) input.source = filter.source as SourceId
  if (filter.type !== undefined) input.type = filter.type
  if (filter.language !== undefined) input.language = filter.language
  if (filter.venue !== undefined) input.venue = filter.venue
  if (filter.author !== undefined) input.author = filter.author
  if (filter.newOnly === true) input.newOnly = true
  if (filter.supplementedOnly === true) input.supplementedOnly = true

  const fields = record['fields']
  if (fields !== undefined) {
    if (fields !== 'full' && fields !== 'ids') throw new Error('fields 只能是 full / ids')
    input.fields = fields
  }

  const scope = record['scope']
  if (scope !== undefined) {
    if (scope !== 'task' && scope !== 'filtered') {
      throw new Error('scope 只能是 task / filtered')
    }
    input.scope = scope
  }

  if (record['patch'] !== undefined) input.patch = readPatchArgs(record['patch'])
  if (input.action === 'update' && input.patch === undefined) {
    throw new Error('update 需要 patch')
  }

  if (record['papers'] !== undefined) input.papers = readAnnotations(record['papers'])
  if (input.action === 'annotate' && (input.papers === undefined || input.papers.length === 0)) {
    throw new Error('annotate 需要 papers')
  }

  return input
}

function readPatchArgs(value: unknown): TaskPatch {
  const record = asRecord(value)
  const patch: TaskPatch = {}
  const title = readText(record['title'], 'patch.title')
  if (title !== undefined) patch.title = title
  const notes = readText(record['notes'], 'patch.notes', true)
  if (notes !== undefined) patch.notes = notes
  if (record['pinned'] !== undefined) {
    if (typeof record['pinned'] !== 'boolean') throw new Error('patch.pinned 必须是布尔值')
    patch.pinned = record['pinned']
  }
  if (record['groups'] !== undefined) patch.groups = readGroups(record['groups'])

  if (record['conditions'] !== undefined) {
    const conditions = asRecord(record['conditions'])
    const next: NonNullable<TaskPatch['conditions']> = { ...readResearchOptions(conditions) }
    const queries = readQueries(conditions['queries'])
    if (queries !== undefined) next.queries = queries
    if (conditions['sources'] !== undefined) {
      const sources = conditions['sources']
      if (!Array.isArray(sources) || !sources.every((item) => typeof item === 'string')) {
        throw new Error('conditions.sources 必须是字符串数组')
      }
      const invalid = sources.filter((item) => !(SOURCE_IDS as readonly string[]).includes(item))
      if (invalid.length > 0) {
        throw new Error(`未知数据源：${invalid.join(', ')}；可选 ${SOURCE_IDS.join(', ')}`)
      }
      next.sources = sources as SourceId[]
    }
    const pageSize = readInteger(conditions['pageSize'], 'conditions.pageSize', MAX_LIMIT)
    if (pageSize !== undefined) next.pageSize = pageSize
    const yearFrom = readInteger(conditions['yearFrom'], 'conditions.yearFrom')
    if (yearFrom !== undefined) next.yearFrom = yearFrom
    const yearTo = readInteger(conditions['yearTo'], 'conditions.yearTo')
    if (yearTo !== undefined) next.yearTo = yearTo
    if (conditions['openAccessOnly'] !== undefined) {
      if (typeof conditions['openAccessOnly'] !== 'boolean') {
        throw new Error('conditions.openAccessOnly 必须是布尔值')
      }
      next.openAccessOnly = conditions['openAccessOnly']
    }
    const language = conditions['language']
    if (language !== undefined) {
      if (typeof language !== 'string' || !(LANGUAGES as readonly string[]).includes(language)) {
        throw new Error(`conditions.language 只能是 ${LANGUAGES.join(' / ')}`)
      }
      next.language = language as TaskLanguage
    }
    const types = readTypes(conditions['types'])
    if (types !== undefined) next.types = types
    const sort = conditions['sort']
    if (sort !== undefined) {
      if (typeof sort !== 'string' || !(SORT_MODES as readonly string[]).includes(sort)) {
        throw new Error(`conditions.sort 只能是 ${SORT_MODES.join(' / ')}`)
      }
      next.sort = sort as SortMode
    }
    patch.conditions = next
  }
  return patch
}

function readGroups(value: unknown): TaskGroup[] {
  if (!Array.isArray(value)) throw new Error('patch.groups 必须是数组')
  if (value.length > 50) throw new Error('分组最多 50 个')
  return value.map((entry, index) => {
    const record = asRecord(entry)
    const id = readText(record['id'], `分组 ${index + 1} 的 id`)
    const name = readText(record['name'], `分组 ${index + 1} 的 name`)
    if (id === undefined || name === undefined) throw new Error('分组需要 id 与 name')
    const group: TaskGroup = { id, name, order: index }
    const description = readText(record['description'], `分组 ${index + 1} 的 description`)
    if (description !== undefined) group.description = description
    return group
  })
}

function readAnnotations(value: unknown): AnnotationInput[] {
  if (!Array.isArray(value)) throw new Error('papers 必须是数组')
  if (value.length > 50) throw new Error('papers 最多 50 条')
  return value.map((entry, index) => {
    const record = asRecord(entry)
    const paperId = readText(record['paperId'], `papers[${index}].paperId`)
    if (paperId === undefined) throw new Error(`papers[${index}] 缺少 paperId`)
    const input: AnnotationInput = { paperId }
    const screening = record['screening']
    if (screening !== undefined) {
      if (typeof screening !== 'string' || !(SCREENINGS as readonly string[]).includes(screening)) {
        throw new Error(`papers[${index}].screening 只能是 ${SCREENINGS.join(' / ')}`)
      }
      input.screening = screening as Screening
    }
    if (record['groupId'] !== undefined) {
      const groupId = record['groupId']
      if (groupId !== null && typeof groupId !== 'string') {
        throw new Error(`papers[${index}].groupId 必须是字符串或 null`)
      }
      input.groupId = groupId
    }
    return input
  })
}

function readExportArgs(args: unknown): ExportArgs {
  const record = asRecord(args)
  const taskId = readText(record['taskId'], 'taskId')
  if (taskId === undefined) throw new Error('缺少 taskId')
  const format = record['format']
  if (typeof format !== 'string' || !(EXPORT_FORMATS as readonly string[]).includes(format)) {
    throw new Error(`format 只能是 ${EXPORT_FORMATS.join(' / ')}`)
  }
  const input: ExportArgs = { taskId, format: format as ExportFormat }
  const batchId = readText(record['batchId'], 'batchId')
  if (batchId !== undefined) input.batchId = batchId
  if (record['paperIds'] !== undefined) {
    const papers = record['paperIds']
    if (!Array.isArray(papers) || !papers.every((item) => typeof item === 'string')) {
      throw new Error('paperIds 必须是字符串数组')
    }
    if (papers.length > 1500) throw new Error('paperIds 最多 1500 条')
    input.paperIds = papers as string[]
  }
  const screening = record['screening']
  if (screening !== undefined) {
    if (typeof screening !== 'string' || !(SCREENINGS as readonly string[]).includes(screening)) {
      throw new Error(`screening 只能是 ${SCREENINGS.join(' / ')}`)
    }
    input.screening = screening as Screening
  }
  const groupId = readText(record['groupId'], 'groupId')
  if (groupId !== undefined) input.groupId = groupId
  const queryId = readText(record['queryId'], 'queryId')
  if (queryId !== undefined) input.queryId = queryId
  return input
}

/**
 * 模型范围参数边界校验：枚举白名单、严格布尔、paperIds 去空去重且保序。
 * 下载 / Zotero 同步 / 范围预演共用；`reason` 只有真正下发指令时才必填。
 */
function readScopeArgs(args: unknown, requireReason = true): DownloadArgs {
  const record = asRecord(args)
  const scope = record['scope']
  if (typeof scope !== 'string' || !(DOWNLOAD_SCOPES as readonly string[]).includes(scope)) {
    throw new Error(`scope 只能是 ${DOWNLOAD_SCOPES.join(' / ')}`)
  }
  const reason = readText(record['reason'], 'reason')
  if (requireReason && reason === undefined) {
    throw new Error('缺少 reason：请用一句话复述用户要处理的范围')
  }
  const input: DownloadArgs = {
    scope: scope as DownloadScope,
    reason: (reason ?? '').slice(0, 200),
    filter: {},
  }
  const taskId = readText(record['taskId'], 'taskId')
  if (taskId !== undefined) input.taskId = taskId

  const dir = readText(record['dir'], 'dir')
  if (dir !== undefined) {
    if (resolveDownloadDir(dir) === null) {
      throw new Error('dir 必须是绝对路径，或用 ~/ 表示主目录；不确定时请省略，让用户在弹窗里选择')
    }
    input.dir = dir.slice(0, 4096)
  }
  const rankingId = readText(record['rankingId'], 'rankingId')
  if (rankingId !== undefined) input.rankingId = rankingId.slice(0, 120)
  const recommendationBatchId = readText(record['recommendationBatchId'], 'recommendationBatchId')
  if (recommendationBatchId !== undefined) input.recommendationBatchId = recommendationBatchId.slice(0, 120)

  if (record['paperIds'] !== undefined) {
    const papers = record['paperIds']
    if (!Array.isArray(papers) || !papers.every((item) => typeof item === 'string')) {
      throw new Error('paperIds 必须是字符串数组')
    }
    if (papers.length > 1500) throw new Error('paperIds 最多 1500 条')
    input.paperIds = [
      ...new Set((papers as string[]).map((id) => id.trim()).filter((id) => id !== '')),
    ]
  }
  if (input.scope === 'ids' && (input.paperIds ?? []).length === 0) {
    throw new Error('scope=ids 必须给出 paperIds，且只能使用工具结果里出现过的 paperId')
  }

  if (record['pages'] !== undefined) {
    const pages = record['pages']
    if (!Array.isArray(pages) || pages.length === 0) {
      throw new Error('pages 必须是非空的页码数组，例如 [2] 或 [4,5]')
    }
    if (pages.length > 20) throw new Error('pages 最多 20 个页码')
    const parsed: number[] = []
    for (const value of pages) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 500) {
        throw new Error('pages 里只能是 1–500 的整数页码')
      }
      parsed.push(value)
    }
    input.pages = [...new Set(parsed)].sort((a, b) => a - b)
  }
  if (input.scope === 'pages' && (input.pages ?? []).length === 0) {
    throw new Error('scope=pages 必须给出 pages（1-based 页码，如 [2] 或 [4,5]）')
  }
  if (input.scope !== 'pages' && input.pages !== undefined) {
    throw new Error('pages 只能与 scope=pages 一起使用；「当前页」请用 scope=currentPage')
  }

  const pageBase = record['pageBase']
  if (pageBase !== undefined) {
    if (typeof pageBase !== 'string' || !(PAGE_BASES as readonly string[]).includes(pageBase)) {
      throw new Error(`pageBase 只能是 ${PAGE_BASES.join(' / ')}`)
    }
    input.pageBase = pageBase as PageBase
  }

  const filter = readScopeFilter(record)
  if (input.scope === 'group' && filter.groupId === undefined) {
    throw new Error('scope=group 必须给出 groupId')
  }
  input.filter = filter
  return input
}

/**
 * 把 `ResultsQuery` / `PaperFilter` 同名键收窄成 `PaperFilter`。
 *
 * `literature_task get` 与下载工具共用这一份白名单：任何键只在这里识别一次，
 * 模型在「读」和「下」两侧看到的筛选口径就不会分叉。
 */
function readScopeFilter(record: Record<string, unknown>): PaperFilter {
  const filter: PaperFilter = {}
  const q = readText(record['q'], 'q')
  if (q !== undefined) filter.q = q.slice(0, 200)
  const groupId = readText(record['groupId'], 'groupId')
  if (groupId !== undefined) filter.groupId = groupId
  const queryId = readText(record['queryId'], 'queryId')
  if (queryId !== undefined) filter.queryId = queryId
  const type = readText(record['type'], 'type')
  if (type !== undefined) filter.type = type.slice(0, 100)
  const venue = readText(record['venue'], 'venue')
  if (venue !== undefined) filter.venue = venue.slice(0, 200)
  const author = readText(record['author'], 'author')
  if (author !== undefined) filter.author = author.slice(0, 200)

  const yearFrom = readInteger(record['yearFrom'], 'yearFrom', 3000)
  if (yearFrom !== undefined) filter.yearFrom = yearFrom
  const yearTo = readInteger(record['yearTo'], 'yearTo', 3000)
  if (yearTo !== undefined) filter.yearTo = yearTo
  if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
    throw new Error('yearFrom 不能大于 yearTo')
  }

  for (const key of ['openAccessOnly', 'hasPdf', 'missingFullText', 'hasFullText', 'newOnly', 'supplementedOnly'] as const) {
    const value = record[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') throw new Error(`${key} 必须是布尔值`)
    if (value) filter[key] = true
  }

  const source = record['source']
  if (source !== undefined) {
    const ids = typeof source === 'string'
      ? [...new Set(source.split(',').map((item) => item.trim()).filter((item) => item !== ''))]
      : []
    if (ids.length === 0 || ids.some((id) => !(SOURCE_IDS as readonly string[]).includes(id))) {
      throw new Error(`source 只能是 ${SOURCE_IDS.join(' / ')}`)
    }
    filter.source = ids.join(',')
  }
  const language = record['language']
  if (language !== undefined) {
    if (typeof language !== 'string' || !(LANGUAGES as readonly string[]).includes(language)) {
      throw new Error('language 不是支持的语言码')
    }
    filter.language = language as TaskLanguage
  }
  const screening = record['screening']
  if (screening !== undefined) {
    if (typeof screening !== 'string' || !(SCREENINGS as readonly string[]).includes(screening)) {
      throw new Error(`screening 只能是 ${SCREENINGS.join(' / ')}`)
    }
    filter.screening = screening as Screening
  }
  const pdfStatus = record['pdfStatus']
  if (pdfStatus !== undefined) {
    if (typeof pdfStatus !== 'string' || !(PDF_STATUSES as readonly string[]).includes(pdfStatus)) {
      throw new Error(`pdfStatus 只能是 ${PDF_STATUSES.join(' / ')}`)
    }
    filter.pdfStatus = pdfStatus as PdfStatus
  }
  return filter
}

/** Zotero 额外接受一个自由文本的目录名 / id；空串当作没指定。 */
function readZoteroArgs(args: unknown): ZoteroArgs {
  const base = readScopeArgs(args)
  const collection = readText(asRecord(args)['collection'], 'collection')
  if (collection === undefined) return base
  return { ...base, collection: collection.slice(0, 120) }
}

async function runTaskAction(
  service: TaskService,
  args: TaskArgs,
  signal: AbortSignal | undefined,
  sessionId: string | undefined,
): Promise<string> {
  if (args.id === undefined && args.action !== 'list' && args.action !== 'current') {
    args.id = (await modelTask(service, sessionId)).id
  }
  switch (args.action) {
    case 'current': {
      const task = await service.currentTask(sessionId)
      if (task === undefined) return formatCurrentTask(undefined)
      const snapshot = await service.getViewSnapshot(sessionId, task.id)
      return formatCurrentTask(
        task,
        describeView(snapshot, snapshot?.total ?? task.result.papers.length),
      )
    }
    case 'list': {
      const tasks = await service.list()
      return formatTaskList(tasks, args.limit ?? 30)
    }
    case 'activate': {
      const id = requireId(args)
      const task = await service.get(id)
      const previous = await service.currentTask(sessionId)
      // 与用户从任务列表点开完全同一条路径：切换当前任务 + 原位打开/聚焦 tab。
      await service.activate(id, await resolveSessionWorkspace(sessionId), sessionId)
      service.focusTask(task.id, task.title, sessionId, true)
      const summary = `「${task.title}」（id: ${id}，${task.rounds.length} 轮，已加载 ${task.result.papers.length} 篇）`
      if (previous?.id === id) return `当前任务已经是${summary}，已在右侧栏聚焦该任务 tab。`
      return `已切换到任务${summary}，右侧栏已打开该任务 tab。后续检索与未指定 taskId 的下载/同步默认落在这个任务。`
    }
    case 'get': {
      const id = requireId(args)
      const task = await service.get(id)
      const detail = await service.getDetail(id)
      const page = await service.results(id, {
        ...readFilterArgs(args),
        limit: args.fields === 'ids' ? Math.min(args.limit ?? IDS_LIMIT, IDS_LIMIT) : (args.limit ?? 30),
        offset: args.offset ?? 0,
      })
      const snapshot = await service.getViewSnapshot(sessionId, id)
      const view = describeView(snapshot, snapshot?.total ?? page.total)
      if (args.fields === 'ids') return formatPaperIds(task, page, view)
      return formatTaskDetail(detail, page, task.states, task.groups, undefined, view)
    }
    case 'update': {
      const task = await service.update(requireId(args), args.patch ?? {})
      return `已更新任务「${task.title}」（id: ${task.id}，rev=${task.rev}）。分组 ${
        task.groups.length
      } 个，任务笔记 ${task.notes === '' ? '为空' : `${task.notes.length} 字`}。`
    }
    case 'searchReport': {
      return service.searchReport(requireId(args))
    }
    case 'collect':
    case 'run': {
      const id = requireId(args)
      const task = await service.get(id)
      const workspace = await resolveSessionWorkspace(sessionId)
      // 用户明确要求推进这个任务：它成为当前任务，并让客户端打开/聚焦对应 tab。
      service.setCurrentTask(id, sessionId)
      service.focusTask(task.id, task.title, sessionId)
      const outcome = await runWithin(
        service,
        id,
        signal,
        service.run(id, args.action === 'collect' ? 'collect' : 'new', 'model', workspace),
      )
      const latest = await service.get(id)
      const detail = await service.getDetail(id)
      const page = await service.results(id, {
        ...readFilterArgs(args),
        limit: args.limit ?? TOOL_PAPER_LIMIT,
        offset: args.offset ?? 0,
      })
      // 这条旁路同样附上「不自动下一轮」约束，避免模型绕过 literature_search。
      return `${formatTaskDetail(detail, page, latest.states, latest.groups, outcome)}\n\n${NO_AUTO_NEXT_ROUND}`
    }
    case 'rounds': {
      const id = requireId(args)
      const task = await service.get(id)
      return formatRounds(task.title, id, await service.getRounds(id), args.limit ?? 30)
    }
    case 'supplement': {
      const task = await service.get(requireId(args))
      const active = activeRoundOf(task)
      if (args.round !== undefined && args.round !== active?.index) {
        throw new SearchError('conflict', '指定轮次不是当前轮，请先用 literature_round switch 切换')
      }
      const routeFeedback = (status: 'added' | 'existing' | 'failed', message: string): void => {
        if (sessionId === undefined) return
        service.focusTask(task.id, task.title, sessionId, true)
        service.requestPanel(sessionId, { action: 'supplement', taskId: task.id, roundId: active?.id, status, message })
      }
      try {
        const result = await service.supplement(task.id, args.identifier ?? '', active?.id ?? null)
        if (!('paper' in result)) {
          routeFeedback('failed', result.error)
          return `补录${result.status}：${result.error}`
        }
        const message = `${result.status === 'added' ? '补录成功' : '当前结果已有，无需补录'}「${result.paper.title}」`
        routeFeedback(result.status, message)
        return `${message}（任务「${task.title}」，${active === undefined ? '当前查询' : `第 ${active.index} 轮`}，paperId: ${result.paper.paperId}）。`
      } catch (error) {
        routeFeedback('failed', error instanceof Error ? error.message : String(error))
        throw error
      }
    }
    case 'annotate': {
      const result = await service.annotate(requireId(args), args.papers ?? [])
      return `已写入 ${result.updated} 篇的筛读/分组（任务 id: ${result.taskId}，rev=${result.rev}）。`
    }
    case 'compare': {
      const report = await service.compare(requireId(args), args.withTaskId ?? '')
      let panel = ''
      if (sessionId) {
        const task = await service.get(report.taskId)
        service.setCurrentTask(task.id, sessionId)
        service.focusTask(task.id, task.title, sessionId, true)
        const commandId = service.requestPanel(sessionId, { action: 'comparison', taskId: task.id, comparison: { mode: 'task', report } })
        panel = `\n已请求面板展示相同基准的任务对比。commandId=${commandId}；可用 literature_panel status 核对实际展示状态。`
      }
      return formatCompare(report) + panel
    }
    case 'stats': {
      const report = await service.stats(
        requireId(args),
        readFilterArgs(args),
        args.scope ?? 'task',
      )
      return formatStatsReport(report)
    }
    default:
      throw new Error(`未知 action：${String(args.action)}`)
  }
}

async function runExport(service: TaskService, args: ExportArgs): Promise<string> {
  const filter: PaperFilter = {}
  if (args.screening !== undefined) filter.screening = args.screening
  if (args.groupId !== undefined) filter.groupId = args.groupId
  if (args.queryId !== undefined) filter.queryId = args.queryId
  const outcome = await service.exportToDisk(args.taskId, args.format, filter, args.paperIds, args.batchId)
  const preview = truncate(outcome.file.content, 600)
  return [
    `已导出 ${outcome.count} 篇：${outcome.path}`,
    `文件名：${outcome.file.filename}（${outcome.file.mime}）`,
    '',
    '内容开头：',
    preview,
  ].join('\n')
}

/**
 * 下载与 Zotero 同步共用的「自然语言范围 → 已校验 paperId 清单」。
 *
 * 只做毫秒级的服务端计算：读视图快照、复用 `filterPapers` 与界面同一套
 * 筛选口径，再逐个与任务结果取交集，顺手生成弹窗要用的标题 / 来源 / 范围
 * 说明。两个工具共用这一段，杜绝「模型理解的筛选」和「界面筛选」分叉。
 */
type ModelScopeResolution =
  | {
      ok: true
      task: SearchTask
      resolved: DownloadScopeResult
      /** 命中筛选的篇数（用于预演时给出总页数）。 */
      matchedTotal: number
      snapshot?: ViewSnapshot
    }
  | { ok: false; text: string }

/** 按界面排序原地排好并返回同一数组，便于内联到 `filterPapers` 的结果上。 */
function sortPapersInPlace(papers: Paper[], sort: SortMode): Paper[] {
  sortPapers(papers, sort)
  return papers
}

async function resolveModelScope(
  service: TaskService,
  args: DownloadArgs,
  sessionId: string | undefined,
  verb: string,
): Promise<ModelScopeResolution> {
  const task =
    args.taskId !== undefined ? await service.get(args.taskId) : await service.currentTask(sessionId)
  if (task === undefined) {
    return {
      ok: false,
      text: `当前没有检索任务：请先检索文献，或让用户从右侧栏打开一个任务，再让我${verb}。`,
    }
  }
  const viewState = await service.resolveViewSnapshot(sessionId, task.id)
  const snapshot = viewState.snapshot
  const needsView =
    args.scope === 'currentPage' || args.scope === 'currentView' || args.scope === 'pages' || args.scope === 'selected'
  if (viewState.problem === 'stale') {
    return {
      ok: false,
      text: [
        '面板视图已过期，请刷新右侧栏后重试。',
        `任务「${task.title}」（id: ${task.id}）的排序 / 推荐批次视图与当前任务不一致，本次没有下发任何${verb}指令。`,
      ].join('\n'),
    }
  }
  if (needsView && snapshot === undefined) {
    return {
      ok: false,
      text: [
        `任务「${task.title}」（id: ${task.id}）暂时读不到右侧栏的当前视图，无法准确判断「当前页 / 第 N 页 / 当前全部 / 勾选的文献」。`,
        args.scope === 'pages'
          ? '页码是按面板的筛选、排序与每页 20 条切出来的，缺视图快照就无法换算成同一批文献。'
          : '',
        '请让用户先在右侧栏打开该任务的结果页、翻到要看的那一页，再重复这条指令；也可以改用 scope=all 处理整个任务、用 filters 给明确条件、用 ids 指定文献。',
        `本次没有下发任何${verb}指令。`,
      ]
        .filter((line) => line !== '')
        .join('\n'),
    }
  }
  // 工具显式指定的排序快照 / 推荐批次必须与视图一致；不一致按视图过期处理。
  if (snapshot !== undefined) {
    if (args.rankingId !== undefined && snapshot.rankingSnapshotId !== args.rankingId) {
      return {
        ok: false,
        text: ['面板视图已过期，请刷新右侧栏后重试。', `本次没有下发任何${verb}指令。`].join('\n'),
      }
    }
    if (args.recommendationBatchId !== undefined && snapshot.recommendationBatchId !== args.recommendationBatchId) {
      return {
        ok: false,
        text: ['面板视图已过期，请刷新右侧栏后重试。', `本次没有下发任何${verb}指令。`].join('\n'),
      }
    }
  }

  // 「当前页 / 第 N 页 / 当前全部 / 勾选的文献」以界面筛选打底；其余范围忽略界面筛选，避免
  // 用户说「把全部文献存进去」时却只处理了筛出来的那批。
  const viewFilter = needsView ? toPaperFilter(snapshot?.filters ?? {}) : {}
  const filter = await service.resolveDownloadFilter(
    task.id,
    mergeDownloadFilter(viewFilter, args.filter),
  )

  // 页码切片的基准必须与界面完全一致：先应用排序快照 / 推荐批次顺序（缺省回落任务排序），
  // 且由这一层先排好再交给纯函数切页 —— 下载解析层不引运行时依赖。
  const sort = snapshot?.sort ?? task.conditions.sort
  const hasRankOrder = snapshot?.rankingSnapshotId !== undefined || snapshot?.recommendationBatchId !== undefined
  const orderView = (papers: Paper[]): Paper[] => {
    const ordered = service.applyViewOrder(task, papers, snapshot)
    return hasRankOrder ? ordered : sortPapersInPlace(ordered, sort)
  }
  const viewMatched =
    args.scope === 'pages' && (args.pageBase ?? 'view') === 'view'
      ? orderView(filterPapers(task, await service.resolveDownloadFilter(task.id, viewFilter)))
      : undefined

  // 当前页优先用面板直接上报的顺序；缺 paperIds 时按视图筛选与排序 / 批次重算这一页。
  let pagePaperIds: readonly string[] | undefined
  if (args.scope === 'currentPage' && snapshot !== undefined) {
    if (snapshot.pagePaperIds.length > 0) {
      pagePaperIds = snapshot.pagePaperIds
    } else {
      const page = await service.results(task.id, {
        ...viewFilter,
        ...(snapshot.sort === undefined ? {} : { sort: snapshot.sort }),
        ...(snapshot.rankingSnapshotId === undefined ? {} : { rankingId: snapshot.rankingSnapshotId }),
        ...(snapshot.recommendationBatchId === undefined ? {} : { recommendationBatchId: snapshot.recommendationBatchId }),
        offset: snapshot.pageIndex * snapshot.pageSize,
        limit: snapshot.pageSize,
      })
      pagePaperIds = page.papers.map((paper) => paper.paperId)
    }
  }

  const groupName =
    args.scope === 'group' && args.filter.groupId !== undefined
      ? task.groups.find((group) => group.id === args.filter.groupId)?.name
      : undefined
  const matched = orderView(filterPapers(task, filter))
  const resolved = resolveDownloadScope(task, {
    scope: args.scope,
    filter,
    matched,
    ...(args.paperIds === undefined ? {} : { explicitIds: args.paperIds }),
    ...(args.pages === undefined ? {} : { pages: args.pages }),
    ...(args.pageBase === undefined ? {} : { pageBase: args.pageBase }),
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(snapshot === undefined ? {} : { pageSize: snapshot.pageSize }),
    ...(viewMatched === undefined ? {} : { viewMatched }),
    ...(pagePaperIds === undefined ? {} : { pagePaperIds }),
    ...(groupName === undefined ? {} : { groupName }),
  })

  if (resolved.outOfRange !== undefined && resolved.outOfRange.length > 0) {
    const size = snapshot?.pageSize ?? RESULT_PAGE_SIZE
    return {
      ok: false,
      text: [
        `第 ${describePages(resolved.outOfRange)} 页超出范围：该任务在当前筛选与排序下共 ${resolved.pageCount} 页（每页 ${size} 条）。`,
        '请让用户确认页码，或先用 literature_scope 预演一次看清单前几篇；不要自行改动页码后重复下发。',
        `本次没有下发任何${verb}指令。`,
      ].join('\n'),
    }
  }

  if (resolved.paperIds.length === 0) {
    return {
      ok: false,
      text: [
        `没有匹配到可${verb}的文献（${resolved.scopeLabel}）。`,
        `任务「${task.title}」共 ${task.result.papers.length} 篇；本次没有下发任何${verb}指令。`,
        '请放宽条件、确认页码/分组/年份是否正确，或改用 scope=all；不要重复下发同一条指令。',
      ].join('\n'),
    }
  }
  return {
    ok: true,
    task,
    resolved,
    matchedTotal: matched.length,
    ...(snapshot === undefined ? {} : { snapshot }),
  }
}

/** 面板筛选的键名 → 中文短标签；键名沿用 `ResultsQuery`。 */
const SNAPSHOT_FILTER_LABELS: Record<string, string> = {
  q: '关键词',
  source: '来源',
  queryId: '检索式',
  type: '类型',
  venue: '出处',
  author: '作者',
  openAccessOnly: '仅开放获取',
  hasPdf: '仅含 PDF',
  missingFullText: '缺全文',
  hasFullText: '有全文',
  newOnly: '仅新增',
  supplementedOnly: '只看手工补录',
  screening: '筛读',
  language: '语言',
  pdfStatus: '全文状态',
  groupId: '分组',
  sort: '排序',
}

function describeSnapshotFilters(filters: Record<string, string | number | boolean>): string {
  const parts: string[] = []
  if (filters['yearFrom'] !== undefined || filters['yearTo'] !== undefined) {
    parts.push(`${filters['yearFrom'] ?? '不限'}–${filters['yearTo'] ?? '不限'} 年`)
  }
  for (const [key, value] of Object.entries(filters)) {
    if (key === 'yearFrom' || key === 'yearTo') continue
    const label = SNAPSHOT_FILTER_LABELS[key]
    if (label === undefined) continue
    parts.push(`${label} ${String(value)}`)
  }
  return parts.join('、')
}

/**
 * 「你现在看到的是哪一页」——模型判断页码的唯一依据。
 *
 * 面板每页条数、排序、筛选都由视图快照决定；没有快照就不猜，直接不输出，
 * 让 `scope=pages` 走失败分支而不是悄悄按错误的基准切页。
 */
function describeView(snapshot: ViewSnapshot | undefined, total?: number): string[] {
  if (snapshot === undefined) return []
  const size = Math.max(1, snapshot.pageSize)
  const count = total ?? snapshot.total
  const pageCount = count === undefined ? undefined : Math.max(1, Math.ceil(count / size))
  const parts = [
    `第 ${snapshot.pageIndex + 1}${pageCount === undefined ? '' : `/${pageCount}`} 页`,
    `每页 ${size} 条`,
  ]
  if (count !== undefined) parts.push(`共 ${count} 篇`)
  const filters = describeSnapshotFilters(snapshot.filters)
  if (filters !== '') parts.push(`筛选：${filters}`)
  return [`面板视图：${parts.join('｜')}`]
}

/**
 * 只读预演：把范围算一遍给模型看，**不下发任何指令**。
 *
 * 存在的意义是替掉「模型自己翻页 / 自己搬 paperId」：页码换算、页内再筛、
 * 越界判断都在这里一次算清，模型只需要核对命中数与标题，再把同一套参数
 * 原样交给下载 / 同步工具。
 */
async function runScopePreview(
  service: TaskService,
  args: DownloadArgs,
  sessionId: string | undefined,
): Promise<string> {
  const scope = await resolveModelScope(service, args, sessionId, '处理')
  if (!scope.ok) return scope.text
  const { task, resolved, matchedTotal, snapshot } = scope

  const size = Math.max(1, snapshot?.pageSize ?? RESULT_PAGE_SIZE)
  const pageCount = resolved.pageCount ?? Math.max(1, Math.ceil(matchedTotal / size))
  const byId = new Map(task.result.papers.map((paper) => [paper.paperId, paper]))
  const preview = resolved.paperIds.slice(0, 10)
  // 页窗口按视图切页时，总篇数用面板上报的视图总数；否则用本次筛选命中的篇数。
  const pageMode = args.scope === 'pages'
  const totalHint = pageMode && (args.pageBase ?? 'view') === 'view' ? undefined : matchedTotal

  const lines = [
    '范围预演（只读，未下发任何指令）：',
    `任务：${task.title}（id: ${task.id}）`,
    `范围：${resolved.scopeLabel}`,
    ...(args.dir === undefined ? [] : [`保存目录：${args.dir}（执行时宿主会展开 ~）`]),
    ...describeView(snapshot, totalHint),
    pageMode
      ? `页窗口：第 ${describePages(args.pages ?? [])} 页（每页 ${size} 条，共 ${pageCount} 页）→ 与附加条件取交集后 ${resolved.paperIds.length} 篇；附加条件在全任务命中 ${matchedTotal} 篇。`
      : `命中：该条件下共 ${matchedTotal} 篇（每页 ${size} 条 ≈ ${pageCount} 页）→ 本次范围 ${resolved.paperIds.length} 篇。`,
    '',
    `清单前 ${preview.length} 篇：`,
  ]
  preview.forEach((paperId, index) => {
    const paper = byId.get(paperId)
    const pdf = paper !== undefined && (paper.pdfUrl !== '' || pdfStatusOf(task, paper) === 'downloaded')
    lines.push(
      `${index + 1}. ${paper?.title ?? paperId}｜paperId: ${paperId}｜${pdf ? '有 PDF' : '无 PDF 直链'}`,
    )
  })
  if (resolved.paperIds.length > preview.length) {
    lines.push(`… 还有 ${resolved.paperIds.length - preview.length} 篇，执行时会按同一范围一起处理。`)
  }
  lines.push(
    '',
    '确认无误后，把同一套参数（scope / pages / pageBase / 筛选字段）原样传给 literature_download 或 literature_zotero 即可；不要改用 ids 把 paperId 抄一遍，也不要自己按 offset 推算页码。',
  )
  return lines.join('\n')
}

/** 清单前几篇的预览，供模型核对范围有没有选错。 */
function previewItems(resolved: DownloadScopeResult): string {
  return resolved.items
    .slice(0, 5)
    .map((item, index) => `${index + 1}. ${item.title}（${item.source}）`)
    .join('\n')
}

/**
 * 「少掉的那些」怎么解释。
 *
 * `scope=pages` 的差额是页内不满足附加条件的文献（例如第 2 页 20 条里只有
 * 10 条有 PDF），属于预期行为，不能写成「id 被忽略」——否则模型会以为页码
 * 或 id 填错了。
 */
function ignoredNote(resolved: DownloadScopeResult, scope: DownloadScope): string {
  if (resolved.ignored <= 0) return ''
  return scope === 'pages'
    ? `，页内另有 ${resolved.ignored} 篇不满足附加条件已跳过`
    : `，另有 ${resolved.ignored} 个 id 被忽略（不属于该任务或不满足条件）`
}

/**
 * 把自然语言下载请求算成已校验清单并下发指令。
 *
 * 只等服务端把范围算完（毫秒级），不等右侧栏下载完成：下载由 Client 复用
 * 现有批量下载弹窗执行，模型拿到的只是「已受理」的说明。
 */
async function runDownload(
  service: TaskService,
  args: DownloadArgs,
  sessionId: string | undefined,
): Promise<string> {
  const scope = await resolveModelScope(service, args, sessionId, '下载')
  if (!scope.ok) return scope.text
  const { task, resolved } = scope

  const commandId = randomUUID()
  // 先请求打开任务 tab，再下发指令 / 启动批次；面板即使原本没挂载也能被拉起。
  service.focusTask(task.id, task.title, sessionId, true)

  // D03：模型点名保存目录时直接由 Host 创建批次执行，浏览器只订阅批次进度；
  // 未指定目录时仍下发指令让用户在弹窗里确认或改选目录（确认后同样走 Host 批次）。
  if (args.dir !== undefined) {
    let batchId = ''
    try {
      const batch = await service.downloadBatchStart(task.id, {
        paperIds: [...resolved.paperIds],
        dir: args.dir,
        origin: 'model',
        commandId,
        scopeLabel: resolved.scopeLabel,
        scope: 'ids',
      })
      batchId = batch.id
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return [
        `未能创建下载批次：${message}`,
        `任务「${task.title}」（id: ${task.id}）；范围：${args.reason}`,
        '本次没有启动任何下载。请根据上面的原因调整目录或等待现有批次结束后重试。',
      ].join('\n')
    }
    return [
      `已创建宿主下载批次（batchId=${batchId}，commandId=${commandId}）：${resolved.scopeLabel}。`,
      `任务「${task.title}」（id: ${task.id}）；范围：${args.reason}`,
      `清单已逐个校验：${resolved.paperIds.length} 篇属于该任务且满足条件${ignoredNote(resolved, args.scope)}。`,
      `保存目录：${args.dir}（宿主会展开 ~；可位于工作空间之外）——批次已在宿主后台执行，不依赖右侧栏保持打开。`,
      '',
      '清单前几篇：',
      previewItems(resolved),
      '',
      '批次进度与结果可用 literature_transfer status（传 batchId 或 commandId）核对，也可在右侧栏查看暂停 / 继续 / 只重试可恢复项。',
    ].join('\n')
  }

  const command: DownloadCommand = {
    commandId,
    taskId: task.id,
    ...(sessionId === undefined ? {} : { sessionId }),
    at: Date.now(),
    origin: 'model',
    reason: args.reason,
    scopeLabel: resolved.scopeLabel,
    paperIds: resolved.paperIds,
    items: resolved.items,
  }
  service.publishDownloadCommand(command, activeRoundOf(task)?.id ?? null)

  const dirLine =
    '保存目录：未指定——右侧栏会弹出下载框并默认当前目录，等用户确认或改选后再开始。'
  const lines = [
    `已向右侧栏下发批量下载指令（commandId=${command.commandId}）：${resolved.scopeLabel}。`,
    `任务「${task.title}」（id: ${task.id}）；范围：${args.reason}`,
    `清单已逐个校验：${resolved.paperIds.length} 篇属于该任务且满足条件${ignoredNote(resolved, args.scope)}。`,
    dirLine,
    '',
    '清单前几篇：',
    previewItems(resolved),
    '',
    '右侧栏会弹出下载框；用户确认目录后由宿主批次执行，可在弹窗或批次条暂停 / 继续 / 只重试可恢复项。当前仅已下发指令，可用 literature_transfer status 核对实际结果。',
  ]
  if (resolved.paperIds.length > 200) {
    lines.push(
      '',
      `注意：本次 ${resolved.paperIds.length} 篇数量较大，可能耗时较长并触发上游限流；已在目标目录中的会跳过，建议提示用户必要时收窄范围。`,
    )
  }
  return lines.join('\n')
}

/**
 * 与下载共用范围解析，改由右侧栏复用 Zotero 同步弹窗执行。
 *
 * 唯一多出来的一步是目录：点名了目录就先在本机 Zotero 目录列表里精确匹配，
 * 只有唯一命中才带上 `autoStart` 自动开跑；匹配失败 / 歧义 / Zotero 不可用
 * 一律不下发，避免往错误的分类里写入数据。
 */
async function runZotero(
  service: TaskService,
  args: ZoteroArgs,
  sessionId: string | undefined,
): Promise<string> {
  if (!getSettings().zoteroEnabled) {
    return [
      'Zotero 同步已在设置中关闭：请让用户先在插件设置里开启「Zotero 同步」再试。',
      '本次没有下发任何同步指令。',
    ].join('\n')
  }
  const scope = await resolveModelScope(service, args, sessionId, '同步')
  if (!scope.ok) return scope.text
  const { task, resolved } = scope

  const targetsResult = await service.zoteroTargets()
  if (!targetsResult.ok || targetsResult.targets.length === 0) {
    return [
      `读取本机 Zotero 目录失败：${targetsResult.error ?? 'Zotero 里没有可用目录'}`,
      '请让用户启动 Zotero 桌面端、确认允许其他应用与本机通信，并在 Zotero 里准备好可写入的分类后重试。',
      '本次没有下发任何同步指令（不会在未经确认的情况下写入「我的文库」）。',
    ].join('\n')
  }

  let target: ZoteroTarget | undefined
  if (args.collection !== undefined) {
    const match = matchZoteroTarget(targetsResult.targets, args.collection)
    if (match.kind !== 'matched') {
      const head =
        match.kind === 'ambiguous'
          ? `「${args.collection}」在 Zotero 里匹配到多个目录，无法确定目标：`
          : `在 Zotero 里没有找到目录「${args.collection}」。可用目录：`
      return [
        head,
        describeZoteroTargets(match.candidates),
        '',
        '请在对话里让用户确认要存到哪个目录，再重新调用本工具并填 collection；也可以不填 collection，让用户直接在右侧同步弹窗里选目录。',
        '本次没有下发任何同步指令。',
      ].join('\n')
    }
    target = match.target
  }

  const command: ZoteroCommand = {
    commandId: randomUUID(),
    taskId: task.id,
    ...(sessionId === undefined ? {} : { sessionId }),
    at: Date.now(),
    origin: 'model',
    reason: args.reason,
    scopeLabel: resolved.scopeLabel,
    paperIds: resolved.paperIds,
    items: resolved.items,
    ...(target === undefined ? {} : { target }),
    autoStart: target !== undefined,
  }
  service.focusTask(task.id, task.title, sessionId, true)
  service.publishZoteroCommand(command, activeRoundOf(task)?.id ?? null)

  const targetLine =
    target === undefined
      ? '未在指令里指定目录：右侧栏会弹出「存入 Zotero」框并加载好文献与目录，请用户自己选目录再点「同步」。'
      : `已按指令选中目录「${target.name}」（id: ${target.id}）${
          target.filesEditable === false ? '，该目录不可写附件，只会保存条目' : ''
        }：右侧栏会自动预选并立即开始同步。`
  const lines = [
    `已向右侧栏下发批量存入 Zotero 指令（commandId=${command.commandId}）：${resolved.scopeLabel}。`,
    `任务「${task.title}」（id: ${task.id}）；范围：${args.reason}`,
    `清单已逐个校验：${resolved.paperIds.length} 篇属于该任务且满足条件${ignoredNote(resolved, args.scope)}。`,
    '',
    '清单前几篇：',
    previewItems(resolved),
    '',
    targetLine,
    '用户能在弹窗查看逐篇状态。同步会从检查点继续。当前仅已下发指令，可用 literature_transfer status 核对实际结果。',
  ]
  if (resolved.paperIds.length > 200) {
    lines.push(
      '',
      `注意：本次 ${resolved.paperIds.length} 篇数量较大，可能耗时较长；建议提示用户必要时收窄范围。`,
    )
  }
  return lines.join('\n')
}

function readFilterArgs(args: TaskArgs): PaperFilter {
  const filter: PaperFilter = {}
  if (args.screening !== undefined) filter.screening = args.screening
  if (args.groupId !== undefined) filter.groupId = args.groupId
  if (args.queryId !== undefined) filter.queryId = args.queryId
  if (args.q !== undefined && args.q.trim() !== '') filter.q = args.q.trim()
  if (args.hasPdf === true) filter.hasPdf = true
  if (args.missingFullText === true) filter.missingFullText = true
  if (args.hasFullText === true) filter.hasFullText = true
  if (args.pdfStatus !== undefined) filter.pdfStatus = args.pdfStatus
  if (args.yearFrom !== undefined) filter.yearFrom = args.yearFrom
  if (args.yearTo !== undefined) filter.yearTo = args.yearTo
  if (args.source !== undefined) filter.source = args.source
  if (args.type !== undefined) filter.type = args.type
  if (args.language !== undefined) filter.language = args.language
  if (args.venue !== undefined) filter.venue = args.venue
  if (args.author !== undefined) filter.author = args.author
  if (args.newOnly === true) filter.newOnly = true
  if (args.supplementedOnly === true) filter.supplementedOnly = true
  return filter
}

function requireId(args: TaskArgs): string {
  if (args.id === undefined || args.id === '') throw new Error('缺少任务 id')
  return args.id
}

function readText(value: unknown, name: string, allowEmpty = false): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${name} 必须是字符串`)
  if (!allowEmpty && value.trim() === '') return undefined
  return allowEmpty ? value : value.trim()
}

/** 「当前任务」的轻量快照：模型在执行检索/任务操作前先确认这个对话正在用哪个任务。 */
function formatCurrentTask(task: SearchTask | undefined, view: readonly string[] = []): string {
  if (task === undefined) {
    return [
      '当前没有任务：这个对话还没有任何检索任务。',
      '若用户要求检索，请直接调用 literature_search（不要传 newTask）；若用户要继续某个已有任务，先用 literature_task list 查到 id，再调用 literature_task action=activate 切换过去（也可让用户从右侧栏任务列表打开）。',
    ].join('\n')
  }
  const conditions = task.conditions
  const queries = conditions.queries.map((query) => `${query.name}=「${query.text}」`).join('；')
  const currentRound = activeRoundOf(task)
  const screening = task.stats.screening
  const lines = [
    `当前任务：${task.title}（id: ${task.id}）`,
    `状态：${statusLabel(task.status)}${task.error === undefined ? '' : `（${task.error}）`}`,
    ...view,
    `检索轮次：共 ${task.rounds.length} 轮${
      currentRound === undefined
        ? ''
        : `｜当前第 ${currentRound.index} 轮 ${(currentRound.startedAt ?? currentRound.createdAt).slice(0, 19).replace('T', ' ')}（${
            currentRound.origin === 'model' ? '模型' : '面板'
          }）`
    }`,
    `检索式：${queries === '' ? '（无）' : queries}`,
    `条件：数据源 ${conditions.sources.join('/')}｜每源批量设置 ${conditions.pageSize} 条｜年份 ${
      conditions.yearFrom ?? '不限'
    }-${conditions.yearTo ?? '不限'}｜${conditions.openAccessOnly ? '仅开放获取' : '不限获取方式'}｜语言 ${
      conditions.language
    }｜排序 ${conditions.sort}`,
    ...completenessLines(summarizeSearch(activeRoundOf(task)?.evidence)),
    `漏斗：过滤后取回记录 ${task.stats.rawHits}｜去重 ${task.stats.deduped}｜已加载 ${task.result.papers.length}｜纳入 ${screening.included}、排除 ${screening.excluded}、待读 ${screening.unread}、已读 ${screening.read}`,
    '',
    '用法：同一主题继续检索时省略 taskId 即复用该任务；需要调整条件时直接在 literature_search 里提交【完整】的新条件；只有用户明确要求新建查询任务时才传 newTask=true。',
  ]
  return lines.join('\n')
}

function formatTaskList(tasks: readonly TaskSummary[], limit: number): string {  if (tasks.length === 0) return '还没有保存的检索任务。可先用 literature_search 检索。'
  const lines = [`共 ${tasks.length} 个任务${tasks.length > limit ? `，列出前 ${limit} 个` : ''}：`]
  for (const task of tasks.slice(0, limit)) {
    const screening = task.stats.screening
    lines.push(
      `- ${task.id}｜${task.title}｜${statusLabel(task.status)}｜${task.roundCount ?? 0} 轮｜${task.updatedAt.slice(0, 10)}｜已加载 ${
        task.stats.deduped
      } 篇｜纳入 ${screening.included}、排除 ${screening.excluded}、待读 ${screening.unread}`,
    )
  }
  return lines.join('\n')
}

function formatTaskDetail(
  detail: TaskDetail,
  page: ResultsPage,
  states: Record<string, PaperState>,
  groups: readonly TaskGroup[],
  outcome?: 'done' | 'timeout',
  view: readonly string[] = [],
): string {
  const lines = [...completenessLines(detail.completeness ?? summarizeSearch()), `任务：${detail.title}（id: ${detail.id}，rev=${detail.rev}）`]
  lines.push(
    outcome === 'timeout'
      ? '状态：仍在检索中，已先返回当前结果；任务会继续在右侧栏完成。'
      : `状态：${statusLabel(detail.status)}${detail.error === undefined ? '' : `（${detail.error}）`}`,
  )

  lines.push(`检索轮次：共 ${detail.roundCount ?? 0} 轮（用 rounds 查看每轮条件与命中）`)
  if (detail.plan !== undefined) {
    const metadata = detail.planMetadata
    lines.push(
      `检索方案：v${detail.plan.version}｜mode=${detail.plan.mode}｜${
        metadata?.stale === true ? '当前条件已手工修改（与方案映射不一致）' : '条件与方案映射一致'
      }｜原话：${truncate(detail.plan.request, 200)}`,
    )
    if (detail.plan.goal.value !== '') lines.push(`方案目标：${truncate(detail.plan.goal.value, 200)}`)
  }
  const conditions = detail.rounds.find((r) => r.id === detail.activeRoundId)?.conditions ?? detail.conditions
  const queries = conditions.queries.map((query) => `${query.name}=「${query.text}」`).join('；')
  lines.push(`检索式：${queries}`)
  lines.push(
    `条件：数据源 ${conditions.sources.join('/')}｜每源批量设置 ${conditions.pageSize} 条｜年份 ${
      conditions.yearFrom ?? '不限'
    }-${conditions.yearTo ?? '不限'}｜${conditions.openAccessOnly ? '仅开放获取' : '不限获取方式'}｜语言 ${
      conditions.language
    }｜排序 ${conditions.sort}`,
  )
  if (detail.fromTaskId !== undefined) {
    lines.push(`基准任务：${detail.fromTaskId}（筛读状态已继承，新增篇数见 stats）`)
  }

  const screening = detail.stats.screening
  lines.push(
    `漏斗：过滤后取回记录 ${detail.stats.rawHits}｜去重 ${detail.stats.deduped}｜已加载 ${detail.result.totalLoaded}｜纳入 ${screening.included}、排除 ${screening.excluded}、待读 ${screening.unread}、已读 ${screening.read}`,
  )
  if (view.length > 0) lines.push(...view)

  if (groups.length > 0) {
    const usage = new Map<string, number>()
    for (const state of Object.values(states)) {
      if (state.groupId !== undefined) usage.set(state.groupId, (usage.get(state.groupId) ?? 0) + 1)
    }
    lines.push(
      `分组：${groups
        .map(
          (group) =>
            `${group.name}(${group.id}) ${usage.get(group.id) ?? 0} 篇${
              group.description === undefined ? '' : `：${group.description}`
            }`,
        )
        .join('；')}`,
    )
  }
  if (detail.notes.trim() !== '') lines.push(`任务笔记：${truncate(detail.notes, 500)}`)

  const groupNames = new Map(groups.map((group) => [group.id, group.name]))
  lines.push('', `结果：筛选后 ${page.total} 篇，以下第 ${page.offset + 1}–${page.offset + page.papers.length} 篇：`)
  page.papers.forEach((paper, index) => {
    const state = states[paper.paperId]
    const marks = [
      state?.screening ?? 'unread',
      paper.supplement === undefined ? '' : '手工补录',
      state?.groupId === undefined ? '' : groupNames.get(state.groupId) ?? state.groupId,
    ].filter((part) => part !== '')
    const meta = [
      paper.authors.slice(0, 4).join(', '),
      paper.year === null ? '' : String(paper.year),
      paper.venue,
      paper.doi === '' ? '' : `DOI: ${paper.doi}`,
      paper.citedBy === null ? '' : `被引 ${paper.citedBy}`,
    ].filter((part) => part !== '')
    lines.push(`${page.offset + index + 1}. [${marks.join('|')}] ${paper.title}`)
    // 供 literature_download 的 scope=ids 引用；模型不得编造这个 id。
    lines.push(`   paperId: ${paper.paperId}`)
    if (meta.length > 0) lines.push(`   ${meta.join(' | ')}`)
    if (paper.abstract !== '') lines.push(`   摘要：${truncate(paper.abstract, 300)}`)
  })
  if (page.total > page.offset + page.papers.length) {
    lines.push('', `还有 ${page.total - page.offset - page.papers.length} 篇；可用 offset 继续读。`)
  }
  return lines.join('\n')
}

/**
 * `fields=ids`：一行一篇的紧凑清单。
 *
 * 只给「序号｜paperId｜标题｜有无 PDF」，方便模型核对范围或向用户复述篇数；
 * 需要摘要时用默认的 full 模式。一次最多 `IDS_LIMIT` 条，超出用 offset 续读。
 */
function formatPaperIds(
  task: SearchTask,
  page: ResultsPage,
  view: readonly string[],
): string {
  const lines = [
    `结果清单（ids 模式）：筛选后共 ${page.total} 篇，以下第 ${page.offset + 1}–${page.offset + page.papers.length} 篇`,
    ...view,
    '',
  ]
  page.papers.forEach((paper, index) => {
    const pdf = paper.pdfUrl !== '' || pdfStatusOf(task, paper) === 'downloaded'
    lines.push(
      `${page.offset + index + 1}. ${paper.paperId}｜${truncate(paper.title, 120)}｜${
        pdf ? '有PDF' : '无PDF'
      }`,
    )
  })
  if (page.total > page.offset + page.papers.length) {
    lines.push(
      '',
      `还有 ${page.total - page.offset - page.papers.length} 篇；用 offset 继续读，或直接用 scope=pages 让宿主按页取（不必搬 id）。`,
    )
  }
  return lines.join('\n')
}

function formatCompare(report: CompareResult): string {
  const { counts } = report
  const lines = [
    `与「${report.withTitle}」对比（当前任务 id: ${report.taskId}，基准 id: ${report.withTaskId}）：`,
    `当前 ${counts.total} 篇，基准 ${counts.baseTotal} 篇；新增 ${counts.added}、共有 ${counts.common}、缺失 ${counts.missing}。`,
  ]
  if (counts.added > 0) {
    lines.push('', '新增：')
    report.added.slice(0, 20).forEach((paper, index) => {
      lines.push(`${index + 1}. ${paper.title}${describePaper(paper)}`)
    })
    if (counts.added > 20) lines.push(`… 另有 ${counts.added - 20} 篇新增，可在右侧栏对比页查看。`)
  }
  if (counts.missing > 0) {
    lines.push('', '基准有、当前缺失：')
    report.missing.slice(0, 10).forEach((paper, index) => {
      lines.push(`${index + 1}. ${paper.title}${describePaper(paper)}`)
    })
    if (counts.missing > 10) lines.push(`… 另有 ${counts.missing - 10} 篇缺失。`)
  }
  return lines.join('\n')
}

function describePaper(paper: CompareResult['added'][number]): string {
  const meta = [
    paper.authors.slice(0, 3).join(', '),
    paper.year === null ? '' : String(paper.year),
    paper.venue,
    paper.doi === '' ? '' : `DOI: ${paper.doi}`,
  ].filter((part) => part !== '')
  return meta.length === 0 ? '' : `\n   ${meta.join(' | ')}`
}

function formatStatsReport(report: TaskStatsReport): string {
  const lines = [
    `统计口径：${report.scope === 'task' ? '全任务' : '当前筛选'}｜参与统计 ${report.loaded} 篇（任务共 ${report.totalHint} 篇）`,
    `漏斗：原始 ${report.funnel.rawHits}｜去重 ${report.funnel.deduped}｜筛选后 ${report.funnel.filtered}｜纳入 ${report.funnel.included}、排除 ${report.funnel.excluded}、待读 ${report.funnel.unread}、已读 ${report.funnel.read}`,
    `指标：开放获取率 ${percent(report.metrics.oaRate)}｜PDF 覆盖率 ${percent(
      report.metrics.pdfRate,
    )}｜被引中位数 ${report.metrics.medianCitations}${
      report.metrics.newVsBase === undefined ? '' : `｜相对基准新增 ${report.metrics.newVsBase} 篇`
    }`,
  ]
  lines.push('', '年份分布：', ...report.byYear.slice(-12).map((year) => `- ${year.year}: ${year.count} 篇（纳入 ${year.included}）`))
  lines.push('', '来源：', ...report.bySource.map((source) => `- ${source.id}: 命中 ${source.hits}｜独有 ${source.uniqueOnly}｜OA ${source.oa}｜PDF ${source.withPdf}`))
  if (report.byQuery.length > 1) {
    lines.push('', '检索式贡献：', ...report.byQuery.map((query) => `- ${query.name}: 命中 ${query.hits}｜独有 ${query.uniqueOnly}`))
  }
  if (report.byType.length > 0) {
    lines.push('', '类型：', ...report.byType.slice(0, 10).map((entry) => `- ${entry.key}: ${entry.count}`))
  }
  if (report.byLanguage.length > 0) {
    lines.push('', '语言：', ...report.byLanguage.slice(0, 10).map((entry) => `- ${entry.key}: ${entry.count}`))
  }
  if (report.topVenues.length > 0) {
    lines.push('', '期刊/出处：', ...report.topVenues.slice(0, 10).map((entry) => `- ${entry.key}: ${entry.count}`))
  }
  if (report.topAuthors.length > 0) {
    lines.push('', '作者：', ...report.topAuthors.slice(0, 10).map((entry) => `- ${entry.key}: ${entry.count}`))
  }
  return lines.join('\n')
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`
}

function formatSources(capability?: import('../search/coverage.js').CoverageCapabilitySummary): string {
  const lines = [
    '已接入的文献数据源（默认均为免费；Google Scholar 需在设置页配置 SerpAPI Key，未配置时不参与检索）：',
  ]
  for (const info of PROVIDER_INFOS) {
    const view = capability?.sources.find((source) => source.id === info.id)
    const caps = [
      info.capabilities.abstract ? '摘要' : '',
      info.capabilities.citationCount ? '被引' : '',
      info.capabilities.openAccess ? '开放获取' : '',
      info.capabilities.pdf ? 'PDF' : '',
    ].filter((cap) => cap !== '')
    lines.push(`- ${info.id}（${info.label}）：${caps.join('、') || '仅题录'}`)
    lines.push(`  学科覆盖：${SOURCE_COVERAGE[info.id]}`)
    lines.push(`  限流：${info.rateLimit}｜语法：${info.syntax}｜${info.optionalKey ? '可选 Key' : '无需 Key'}`)
    if (view !== undefined) {
      const state = view.available ? '可用' : `不可用（${view.availableNote ?? '配置缺失'}）`
      const limit =
        view.limitOrigin === null
          ? '无限制'
          : `限制来源=${view.limitOrigin}${view.limitNote === undefined ? '' : `（${view.limitNote}）`}`
      lines.push(
        `  覆盖能力：${state}｜声明分页 ${view.declaredPagination}｜实际可翻页 ${view.pageableNow ? '是' : '否'}｜凭证 ${view.credentials}${
          view.cooldownUntil === undefined ? '' : `｜冷却至 ${view.cooldownUntil}`
        }｜${limit}${view.warning === undefined ? '' : `｜告警：${view.warning}`}`,
      )
    }
    lines.push(`  首页：${info.homepage}`)
  }
  return lines.join('\n')
}

async function runRank(
  service: TaskService,
  record: Record<string, unknown>,
  sessionId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  const action = record['action']
  if (typeof action !== 'string' || !['start', 'status', 'cancel', 'explain', 'recommend', 'feedback', 'list'].includes(action)) {
    throw new Error('action 只能是 start / status / cancel / explain / recommend / feedback / list')
  }
  const taskId = readText(record['taskId'], 'taskId')
  const task = taskId !== undefined ? await service.get(taskId) : await service.currentTask(sessionId)
  if (task === undefined) {
    return '当前没有检索任务：请先检索文献，或让用户从右侧栏打开一个任务。'
  }
  const lines = [`任务：${task.title}（id: ${task.id}）`]
  if (action === 'start') {
    const explicitQuestion = readText(record['question'], 'question')
    if (explicitQuestion !== undefined && Array.from(normalizeQuestion(explicitQuestion)).length > RANK_MAX_QUESTION_CHARS) {
      throw new Error(`question 超过 ${RANK_MAX_QUESTION_CHARS} 字上限，请精简为一句研究目标后重试`)
    }
    let question = normalizeQuestion(explicitQuestion ?? '')
    let questionSource = '调用方指定目标'
    if (question === '') {
      const planGoal = normalizeQuestion(task.plan?.goal.value ?? '')
      question = planGoal !== '' ? planGoal : normalizeQuestion(task.title)
      questionSource = planGoal !== '' ? '任务研究方案目标（未指定 question，自动回退）' : '任务标题（未指定 question，自动回退）'
    }
    question = Array.from(question).slice(0, RANK_MAX_QUESTION_CHARS).join('')

    const scopeParam = record['scope']
    if (
      scopeParam !== undefined &&
      (typeof scopeParam !== 'string' || !['view', 'currentPage', 'task', 'filter', 'selected'].includes(scopeParam))
    ) {
      throw new Error('scope 只能是 view / currentPage / task / filter / selected')
    }
    const scopeKind =
      (scopeParam as string | undefined) ??
      (record['filter'] !== undefined ? 'filter' : record['paperIds'] !== undefined ? 'selected' : 'view')
    const needsView = scopeKind === 'view' || scopeKind === 'currentPage' || (scopeKind === 'filter' && record['filter'] === undefined)
    const viewSnapshot = needsView ? (await service.resolveViewSnapshot(sessionId, task.id)).snapshot : undefined

    let scope: RankScope
    let scopeLabel = ''
    if (scopeKind === 'task') {
      scope = { kind: 'task' }
      scopeLabel = '整个任务'
    } else if (scopeKind === 'view') {
      const viewFilter = viewSnapshot?.filters ?? {}
      if (Object.keys(viewFilter).length > 0) {
        scope = { kind: 'filter', filter: { ...viewFilter } }
        scopeLabel = `当前查询（面板当前筛选，共 ${Object.keys(viewFilter).length} 个筛选键）`
      } else {
        scope = { kind: 'task' }
        scopeLabel = viewSnapshot === undefined ? '当前任务全部（未读取到面板视图快照，回落整个任务）' : '当前查询（面板当前无筛选，即当前轮全部）'
      }
    } else if (scopeKind === 'currentPage') {
      if (viewSnapshot === undefined || viewSnapshot.pagePaperIds.length === 0) {
        throw new Error('currentPage 范围需要右侧面板当前页的视图快照；请让用户打开右侧栏结果页，或改用 scope=view / task / filter')
      }
      scope = { kind: 'selected', paperIds: [...viewSnapshot.pagePaperIds] }
      scopeLabel = `面板当前页（第 ${viewSnapshot.pageIndex + 1} 页，${viewSnapshot.pagePaperIds.length} 篇）`
    } else if (scopeKind === 'filter') {
      const filter =
        record['filter'] !== undefined
          ? readScopeFilter(asRecord(record['filter']))
          : readScopeFilter(asRecord(viewSnapshot?.filters ?? {}))
      const filterRecord = { ...filter } as Record<string, string | number | boolean>
      scope = { kind: 'filter', filter: filterRecord }
      scopeLabel = `指定筛选（${Object.keys(filterRecord).length} 个筛选键）`
    } else {
      const ids = record['paperIds']
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every((item) => typeof item === 'string')) {
        throw new Error('scope=selected 需要非空 paperIds 字符串数组')
      }
      scope = { kind: 'selected', paperIds: [...new Set(ids as string[])] }
      scopeLabel = `指定文献（${(scope.paperIds ?? []).length} 篇）`
    }

    const count = readInteger(record['count'], 'count', 200)
    const limit = readInteger(record['limit'], 'limit', 100) ?? 20
    const shouldWait = record['wait'] !== false
    const applyToPanel = record['applyToPanel'] !== false

    service.setCurrentTask(task.id, sessionId)
    service.focusTask(task.id, task.title, sessionId, true)
    const outcome = await service.startRanking(task.id, {
      question,
      scope,
      ...(count === undefined ? {} : { count }),
    })

    const completion = watchRankJob(service, task.id, outcome.jobId, signal)
    const panelSync = completion.then(async (job) => {
      if (!applyToPanel || job?.status !== 'done' || job.rankingId === undefined) return undefined
      try {
        const snapshot = await service.getRanking(task.id, job.rankingId)
        return await pushRankingToPanel(service, task.id, sessionId, snapshot, scope, viewSnapshot?.filters)
      } catch {
        return undefined
      }
    })

    lines.push(`已启动评估（jobId=${outcome.jobId}）：研究目标「${question}」（来源：${questionSource}），范围=${scopeLabel}${count === undefined ? '，默认最多 100 篇' : `，最多 ${count} 篇`}。`)

    if (!shouldWait) {
      lines.push('按 wait=false 立即返回，评估在后台继续按批（25 篇/批）进行。')
      if (applyToPanel) lines.push('完成后会自动把右侧栏切到本次排序快照；也可稍后调 action=status 读取排名结果。')
      else lines.push('完成后可用 action=status 读取排名结果。')
      return lines.join('\n')
    }

    const waited = await waitRankCompletion(completion, RANK_WAIT_MS)
    if (!waited.done || waited.value === undefined) {
      const latest = (await service.listRankings(task.id)).jobs[0]
      lines.push(`等待超时（90 秒）时仍在后台评估：批次 ${latest?.doneBatches ?? 0}/${latest?.totalBatches ?? '?'}，已处理 ${latest?.evaluated ?? 0} 篇。`)
      if (applyToPanel) lines.push('后台跑完后会自动把右侧栏切到本次排序快照。')
      lines.push('请先告诉用户评估正在后台进行（可在右侧栏看进度）；不要频繁轮询，等用户询问或稍后再调一次 action=status 即可拿到排名结果。')
      return lines.join('\n')
    }

    const job = waited.value
    if (job.status !== 'done' || job.rankingId === undefined) {
      lines.push(`评估未生成快照：状态=${job.status}${job.error === undefined ? '' : `，原因=${job.error}`}。可调整范围/篇数后用 action=start 重试，或检查宿主模型服务配置。`)
      return lines.join('\n')
    }

    const snapshot = await service.getRanking(task.id, job.rankingId)
    const syncNote = await panelSync
    lines.push(
      `评估完成：rankingId=${snapshot.id}｜已评估 ${snapshot.counts.evaluated} 篇（足够 ${snapshot.counts.sufficient} / 信息不足 ${snapshot.counts.insufficient} / 失败 ${snapshot.counts.failed}）｜未评估 ${snapshot.counts.unevaluated} 篇｜模型 ${snapshot.model.provider}/${snapshot.model.model}`,
    )
    if (syncNote !== undefined) lines.push(syncNote)
    lines.push(...formatRankedItems(task, snapshot, limit))
    lines.push(`提示：上方只列出前 ${Math.min(limit, snapshot.items.length)} 条；查看完整排名可调 action=status 传 rankingId=${snapshot.id} 和更大的 limit；对前 topN 篇生成推荐批次可调 action=recommend。`)
    return lines.join('\n')
  }
  if (action === 'cancel') {
    const outcome = await service.cancelRanking(task.id)
    lines.push(outcome.canceled ? '已取消运行中的评估，不生成排序快照。' : '当前没有运行中的评估。')
    return lines.join('\n')
  }
  if (action === 'list' || action === 'status') {
    const rankings = await service.listRankings(task.id)
    const job = rankings.jobs[0]
    if (job !== undefined) {
      lines.push(`评估任务：${job.jobId}｜${job.status}｜批次 ${job.doneBatches}/${job.totalBatches}｜已评估 ${job.evaluated}｜信息不足 ${job.insufficient}｜失败 ${job.failed}${job.rankingId === undefined ? '' : `｜rankingId=${job.rankingId}`}${job.batchId === undefined ? '' : `｜batchId=${job.batchId}`}${job.error === undefined ? '' : `｜错误：${job.error}`}`)
    } else {
      lines.push('当前没有评估任务进度。')
    }
    lines.push(`排序快照（${rankings.rankings.length} 份）：`)
    for (const meta of rankings.rankings) {
      lines.push(`- ${meta.id}｜${meta.createdAt}｜轮次 ${meta.roundId}｜已评估 ${meta.counts.evaluated}（足够 ${meta.counts.sufficient} / 信息不足 ${meta.counts.insufficient} / 失败 ${meta.counts.failed}）｜未评估 ${meta.counts.unevaluated}｜模型 ${meta.model.provider}/${meta.model.model}｜目标：${truncate(meta.question, 80)}`)
    }
    const explicitRankingId = readText(record['rankingId'], 'rankingId')
    if (action === 'list' || explicitRankingId !== undefined) {
      const batches = await service.listRecommendations(task.id)
      lines.push(`推荐批次（${batches.metas.length} 个）：`)
      for (const meta of batches.metas) {
        lines.push(`- ${meta.id}｜快照 ${meta.rankingSnapshotId}｜前 ${meta.topN} 篇｜共 ${meta.orderedCount} 篇｜反馈 ${meta.feedbackCount} 条｜${meta.createdAt}`)
      }
    }
    const detailRankingId =
      explicitRankingId ?? (action === 'status' && job?.status === 'done' ? job.rankingId : undefined)
    if (detailRankingId !== undefined) {
      const snapshot = await service.getRanking(task.id, detailRankingId)
      lines.push(...formatRankedItems(task, snapshot, readInteger(record['limit'], 'limit', 100) ?? 20))
    }
    return lines.join('\n')
  }
  if (action === 'explain') {
    const rankingId = readText(record['rankingId'], 'rankingId')
    const paperId = readText(record['paperId'], 'paperId')
    if (rankingId === undefined || paperId === undefined) throw new Error('explain 需要 rankingId 与 paperId')
    const card = await service.explainPaper(task.id, rankingId, paperId, {
      force: record['force'] === true,
      ...(signal === undefined ? {} : { signal }),
    })
    lines.push(`理由卡：rankingId=${rankingId}｜paperId=${paperId}｜依据 ${card.basis}｜${card.stale ? '已过期' : '有效'}｜模型 ${card.model.provider}/${card.model.model}`)
    if (card.basis !== 'fulltext') lines.push(`提示：依据${card.basis === 'abstract' ? '摘要' : '标题'}，摘要未报告的研究设计标为未知。`)
    for (const entry of card.entries) {
      const evidence = entry.evidence === undefined
        ? '无引文'
        : `[${entry.evidence.verified ? '已核对' : '未核对'}${entry.evidence.offset >= 0 ? ` @${entry.evidence.offset}` : ''}] ${entry.evidence.field}：「${truncate(entry.evidence.quote, 120)}」`
      lines.push(`- [${entry.group}] ${entry.claim}：${entry.explanation}｜${evidence}${entry.note === undefined ? '' : `｜备注：${entry.note}`}`)
    }
    return lines.join('\n')
  }
  if (action === 'recommend') {
    const rankingId = readText(record['rankingId'], 'rankingId')
    if (rankingId === undefined) throw new Error('recommend 需要 rankingId')
    const topN = readInteger(record['topN'], 'topN', 1000)
    const batch = await service.createBatch(task.id, {
      rankingId,
      ...(topN === undefined ? {} : { topN }),
    })
    const byId = new Map(task.result.papers.map((paper) => [paper.paperId, paper]))
    lines.push(`已生成推荐批次：batchId=${batch.id}｜rankingId=${batch.rankingSnapshotId}｜前 ${batch.topN} 篇｜共 ${batch.orderedPaperIds.length} 篇`)
    batch.orderedPaperIds.slice(0, Math.min(batch.topN, 10)).forEach((paperId, index) => {
      lines.push(`${index + 1}. ${paperId}｜${truncate(byId.get(paperId)?.title ?? paperId, 80)}`)
    })
    return lines.join('\n')
  }
  // feedback
  const batchId = readText(record['batchId'], 'batchId')
  const paperId = readText(record['paperId'], 'paperId')
  const verdictRaw = record['verdict']
  if (batchId === undefined || paperId === undefined) throw new Error('feedback 需要 batchId 与 paperId')
  if (verdictRaw !== 'aligned' && verdictRaw !== 'offTopic' && verdictRaw !== 'clear') {
    throw new Error('verdict 只能是 aligned / offTopic / clear')
  }
  const verdict = verdictRaw === 'clear' ? null : verdictRaw
  const outcome = await service.setFeedback(task.id, batchId, paperId, verdict)
  lines.push(`已记录反馈：batchId=${batchId}｜paperId=${paperId}｜verdict=${verdictRaw}｜rev=${outcome.rev}｜当前反馈 ${Object.keys(outcome.batch.feedback).length} 条。正式筛读状态未改变。`)
  return lines.join('\n')
}

const RANK_WAIT_MS = 90_000
const RANK_POLL_MS = 400
const RANK_PANEL_ACK_MS = 8_000

/** 跟踪一次排序评估直到离开 running（取消信号触发时同时取消后台评估）。 */
async function watchRankJob(
  service: TaskService,
  taskId: string,
  jobId: string,
  signal: AbortSignal | undefined,
): Promise<RankJob | undefined> {
  for (;;) {
    const listed = await service.listRankings(taskId)
    const job = listed.jobs.find((item) => item.jobId === jobId)
    if (job === undefined || job.status !== 'running') return job
    if (signal?.aborted === true) {
      await service.cancelRanking(taskId).catch(() => ({ canceled: false }))
      return (await service.listRankings(taskId)).jobs.find((item) => item.jobId === jobId)
    }
    await new Promise<void>((resolve) => {
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        cleanup()
        resolve()
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve()
      }, RANK_POLL_MS)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

async function waitRankCompletion(
  promise: Promise<RankJob | undefined>,
  timeoutMs: number,
): Promise<{ done: true; value: RankJob | undefined } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function formatRankedItems(task: SearchTask, snapshot: RankingSnapshot, limit: number): string[] {
  const byId = new Map(task.result.papers.map((paper) => [paper.paperId, paper]))
  const ordered = buildRankOrder(snapshot)
  const lines = [
    `快照 ${snapshot.id} 排名（共 ${ordered.length} 篇，按分数降序、信息不足/失败附后）：足够 ${snapshot.counts.sufficient} / 信息不足 ${snapshot.counts.insufficient} / 失败 ${snapshot.counts.failed} / 未评估 ${snapshot.counts.unevaluated}`,
  ]
  ordered.slice(0, limit).forEach((item, index) => {
    const paper = byId.get(item.paperId)
    const title = truncate(paper?.title ?? item.paperId, 100)
    const year = paper?.year === null || paper?.year === undefined ? '' : ` (${paper.year})`
    const label =
      item.state === 'evaluated' && item.score !== null
        ? `${item.score} 分`
        : item.state === 'insufficient'
          ? '信息不足'
          : '评估失败'
    lines.push(`${index + 1}. [${label}] ${title}${year}`)
    lines.push(`   paperId: ${item.paperId}${item.verdict === undefined ? '' : `｜理由：${item.verdict}`}`)
  })
  return lines
}

/** 评估完成后通过面板 view 指令让右侧栏切到该排序快照，并短暂等待面板确认。 */
async function pushRankingToPanel(
  service: TaskService,
  taskId: string,
  sessionId: string | undefined,
  snapshot: RankingSnapshot,
  scope: RankScope,
  viewFilters: Record<string, string | number | boolean> | undefined,
): Promise<string> {
  if (sessionId === undefined || sessionId === '') {
    return '未关联会话，未自动切换右侧栏；可在结果页排序下拉框手动选择「AI 重排」。'
  }
  try {
    const detail = await service.get(taskId)
    const roundId = activeRoundOf(detail)?.id ?? ''
    if (roundId === '' || roundId !== snapshot.roundId) {
      return '当前轮次已变化，未自动切换右侧面板；排序快照仍保存在该任务内。'
    }
    const baseFilters: Record<string, string | number | boolean> =
      viewFilters !== undefined
        ? { ...viewFilters }
        : scope.kind === 'filter' && scope.filter !== undefined
          ? { ...scope.filter }
          : {}
    delete baseFilters['rankingId']
    delete baseFilters['recommendationBatchId']
    delete baseFilters['sort']
    const filters: Record<string, string | number | boolean> = { ...baseFilters, rankingId: snapshot.id }
    const commandId = service.requestPanel(sessionId, {
      action: 'view',
      taskId,
      tab: 'results',
      page: 1,
      roundId,
      filters,
    })
    const deadline = Date.now() + RANK_PANEL_ACK_MS
    for (;;) {
      const result = service.panelResult(commandId, sessionId)
      if (result.status === 'done') {
        return '右侧栏已自动切换到本次排序结果（结果页第 1 页起）。'
      }
      if (result.status === 'failed' || result.status === 'canceled') {
        return `右侧栏未能同步切换（${result.text}）；排序快照已保存，可在右侧栏排序下拉框手动选择「AI 重排」。`
      }
      if (Date.now() >= deadline) {
        return '已下发右侧栏排序指令，面板稍后自动切换；也可在排序下拉框选择「AI 重排」。'
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  } catch (error) {
    return `右侧栏同步跳过（${error instanceof Error ? error.message : String(error)}）；排序快照已保存。`
  }
}

function formatTaskResult(
  detail: TaskDetail,
  page: ResultsPage,
  outcome: 'done' | 'timeout',
  reused: boolean,
): string {
  const lines = [
    ...completenessLines(detail.completeness ?? summarizeSearch()),
    `任务：${detail.title}（id: ${detail.id}）`,
    `轮次：第 ${detail.rounds.find((round) => round.id === detail.activeRoundId)?.index ?? detail.roundCount ?? 0} 轮｜${
      reused ? '复用已有任务，未新建任务、未新开 tab' : '新建任务'
    }｜右侧栏历史图标可查看各轮条件与结果概览`,
  ]
  if (detail.plan !== undefined) {
    lines.push(`检索方案：v${detail.plan.version}｜mode=${detail.plan.mode}`)
  }

  if (outcome === 'timeout') {
    const progress = detail.progress
    const position =
      progress === undefined ? '' : `（检索式 ${progress.queryIndex}/${progress.queryTotal}）`
    lines.push(`状态：仍在检索中${position}，已先返回当前结果；任务会继续在右侧栏完成。`)
  } else {
    lines.push(`状态：${statusLabel(detail.status)}`)
    if (detail.error !== undefined) lines.push(`失败原因：${detail.error}`)
  }

  const okSources = detail.result.sources
    .filter((source) => source.ok)
    .map((source) => `${source.id} ${source.count} 条`)
    .join('，')
  const failed = detail.result.sources.filter((source) => !source.ok)
  lines.push(
    `已取回（过滤后）：${detail.stats.rawHits} 条，去重后 ${detail.stats.deduped} 条，已加载 ${detail.result.totalLoaded} 篇${
      okSources === '' ? '' : `（${okSources}）`
    }`,
  )
  if (detail.conditions.queries.length > 1) {
    const contributions = detail.conditions.queries
      .map((query) => `${query.name} ${detail.stats.perQuery[query.id] ?? 0} 条`)
      .join('；')
    lines.push(`检索式已取回（过滤后）：${contributions}`)
  }
  if (failed.length > 0) {
    lines.push(
      `失败的数据源：${failed
        .map((source) => `${source.id}（${source.error ?? '未知错误'}）`)
        .join('；')}`,
    )
  }

  if (detail.result.totalLoaded === 0) {
    if (outcome === 'timeout') {
      lines.push('当前还没有拿到结果；可在右侧栏查看任务进度，或稍后重跑。')
    } else {
      lines.push('当前未保存匹配文献；如有失败、过滤或截断，不能据此断言来源零命中。可尝试更短的关键词、英文主题词，或放宽年份与开放获取限制。')
    }
    lines.push('', NO_AUTO_NEXT_ROUND)
    return lines.join('\n')
  }

  page.papers.forEach((paper, index) => {
    lines.push('')
    lines.push(`${index + 1}. ${paper.title}`)
    // 供 literature_download 的 scope=ids 引用；模型不得编造这个 id。
    lines.push(`   paperId: ${paper.paperId}`)
    const meta = [
      paper.authors.slice(0, 6).join(', '),
      paper.year === null ? '' : String(paper.year),
      paper.venue,
    ]
      .filter((part) => part !== '')
      .join(' | ')
    if (meta !== '') lines.push(`   ${meta}`)
    const facts = [
      paper.doi === '' ? '' : `DOI: ${paper.doi}`,
      paper.citedBy === null ? '' : `被引 ${paper.citedBy}`,
      paper.openAccess ? '开放获取' : '',
      `来源: ${paper.hitSources.map((hit) => hit.source).join('/')}`,
    ].filter((part) => part !== '')
    if (facts.length > 0) lines.push(`   ${facts.join(' | ')}`)
    if (paper.pdfUrl !== '') lines.push(`   PDF: ${paper.pdfUrl}`)
    else if (paper.url !== '') lines.push(`   链接: ${paper.url}`)
    if (paper.abstract !== '') lines.push(`   摘要: ${truncate(paper.abstract, 500)}`)
  })

  if (page.total > page.papers.length) {
    lines.push('', `仅列出前 ${page.papers.length} 篇；完整 ${page.total} 篇可在右侧栏任务里分页查看。`)
  }
  lines.push('', '提示：可用 DOI 或标题继续追问；需要全文时优先使用开放获取 PDF 链接。')
  lines.push('', NO_AUTO_NEXT_ROUND)
  return lines.join('\n')
}

/** 轮次历史：只给元数据，不回吐文献列表。 */
function formatRounds(
  title: string,
  id: string,
  rounds: readonly SearchRound[],
  limit: number,
): string {
  if (rounds.length === 0) {
    return `任务「${title}」（id: ${id}）还没有检索轮次。\n${NO_AUTO_NEXT_ROUND}`
  }
  const recent = rounds.slice(-Math.max(1, limit))
  const lines = [
    `任务「${title}」（id: ${id}）共 ${rounds.length} 个轮次${
      rounds.length > recent.length ? `，列出最近 ${recent.length} 轮` : ''
    }：`,
  ]
  for (const round of recent) {
    const queries = round.conditions.queries
      .map((query) => `「${query.text}」`)
      .join('、')
    const stats =
      round.status === 'draft'
        ? '等待执行'
        : round.stats === undefined
          ? '统计未回填'
          : `原始 ${round.stats.rawHits}｜去重 ${round.stats.deduped}｜已加载 ${round.stats.loaded} 篇`
    lines.push(
      `- 第 ${round.index} 轮｜${(round.startedAt ?? round.createdAt).slice(0, 19).replace('T', ' ')}｜${
        round.origin === 'model' ? '模型' : '面板'
      }｜${round.status === undefined ? '进行中' : statusLabel(round.status)}｜${stats}${round.hasResults ? '｜可切换' : ''}${
        round.error === undefined ? '' : `｜${round.error}`
      }`,
    )
    lines.push(`  条件：${truncate(queries, 300)}｜每源 ${round.conditions.pageSize} 条｜源 ${round.conditions.sources.join('/')}`)
  }
  lines.push('', '右侧栏轮次历史支持切换已保存的结果，也可以用该轮条件新建轮次草稿或任务草稿。')
  lines.push('', NO_AUTO_NEXT_ROUND)
  return lines.join('\n')
}

function statusLabel(status: TaskDetail['status']): string {
  switch (status) {
    case 'draft':
      return '草稿'
    case 'queued':
      return '排队中'
    case 'running':
      return '进行中'
    case 'done':
      return '完成'
    case 'partial':
      return '部分完成（有数据源失败）'
    case 'canceled':
      return '已取消'
    default:
      return '失败'
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`
}
