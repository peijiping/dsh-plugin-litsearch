/**
 * 结果筛选：`/results` 与 `/stats` 共用同一份口径。
 *
 * 任何新筛选条件都必须先加到这里，避免列表与统计出现两套过滤逻辑。
 */

import { deriveFullTextStatus, type FullTextCategory } from '../../search/fulltext.js'
import { paperRelevance } from '../../search/relevance.js'
import type {
  Paper,
  PdfStatus,
  Screening,
  SearchTask,
  SortMode,
  TaskLanguage,
} from '../../search/types.js'

export interface PaperFilter {
  /** 来源过滤：单个 SourceId 或逗号分隔的多个 SourceId（OR 关系）。 */
  source?: string
  yearFrom?: number
  yearTo?: number
  openAccessOnly?: boolean
  q?: string
  screening?: Screening
  /** 只保留命中该检索式的论文。 */
  queryId?: string
  /** 文献类型（精确匹配，不分大小写）。 */
  type?: string
  language?: TaskLanguage
  /** 只保留已有 PDF 直链或已下载的论文。 */
  hasPdf?: boolean
  /** 只保留尚无已核实全文的论文（D01 新口径 = !derived.confirmed）。 */
  missingFullText?: boolean
  /** 只保留非低相关论文（旧任务无相关性数据时不过滤）。 */
  onlyRelevant?: boolean
  /** 只保留已核实全文（文件已确认或已读网页）的论文，与 missingFullText 互补。 */
  hasFullText?: boolean
  /** D01：只保留派生展示状态恰为该类的论文。 */
  fullText?: FullTextCategory
  /** 只保留有效全文状态恰为该值的论文（与覆盖率的 pdfStatusOf 同一口径）。 */
  pdfStatus?: PdfStatus
  /** 只保留归入该分组的论文。 */
  groupId?: string
  /** 期刊/出处（精确匹配，不分大小写）。 */
  venue?: string
  /** 作者（仅匹配 authors 中的完整姓名，不分大小写）。 */
  author?: string
  /** 只保留相对 `fromTaskId` 新增的论文。 */
  newOnly?: boolean
  /** 只保留在任务中按标识新增的论文。 */
  supplementedOnly?: boolean
  /** 由服务层按基准任务解析出的新增集合；不参与指纹。 */
  newPaperIds?: ReadonlySet<string>
}

export function filterPapers(task: SearchTask, filter: PaperFilter = {}): Paper[] {
  const needle = filter.q?.trim().toLowerCase() ?? ''
  const type = filter.type?.trim().toLowerCase() ?? ''
  const venue = filter.venue?.trim().toLowerCase() ?? ''
  const author = filter.author?.trim().toLowerCase() ?? ''
  const sources = new Set(
    (filter.source ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== ''),
  )
  return task.result.papers.filter((paper) => {
    if (filter.supplementedOnly === true && paper.supplement === undefined) return false
    if (sources.size > 0 && !paper.hitSources.some((hit) => sources.has(hit.source))) {
      return false
    }
    if (filter.yearFrom !== undefined && (paper.year ?? 0) < filter.yearFrom) return false
    if (filter.yearTo !== undefined && (paper.year ?? Number.MAX_SAFE_INTEGER) > filter.yearTo) {
      return false
    }
    if (filter.openAccessOnly === true && !paper.openAccess) return false
    if (filter.queryId !== undefined && !paper.matchedQueries.includes(filter.queryId)) return false
    if (type !== '' && paper.type.toLowerCase() !== type) return false
    if (venue !== '' && paper.venue.trim().toLowerCase() !== venue) return false
    if (author !== '' && !paper.authors.some((name) => name.trim().toLowerCase() === author)) {
      return false
    }
    if (filter.language !== undefined && !matchesLanguage(paper, filter.language)) return false
    if (filter.hasPdf === true && pdfStatusOf(task, paper) !== 'downloaded' && paper.pdfUrl === '') {
      return false
    }
    if (filter.missingFullText === true || filter.hasFullText === true || filter.fullText !== undefined) {
      const derived = deriveFullTextStatus(paper, task.states[paper.paperId])
      if (filter.missingFullText === true && derived.confirmed) return false
      if (filter.hasFullText === true && !derived.confirmed) return false
      if (filter.fullText !== undefined && derived.category !== filter.fullText) return false
    }
    if (filter.pdfStatus !== undefined && pdfStatusOf(task, paper) !== filter.pdfStatus) {
      return false
    }
    if (filter.groupId !== undefined && task.states[paper.paperId]?.groupId !== filter.groupId) {
      return false
    }
    if (filter.newOnly === true) {
      const base = filter.newPaperIds
      if (base !== undefined && base.has(paper.paperId)) return false
    }
    if (filter.screening !== undefined && screeningOf(task, paper) !== filter.screening) return false
    if (filter.onlyRelevant === true) {
      const relevance = paperRelevance(task, paper)
      if (relevance !== undefined && relevance.level === 'low') return false
    }
    if (needle !== '') {
      const haystack = `${paper.title}\n${paper.abstract}`.toLowerCase()
      if (!haystack.includes(needle)) return false
    }
    return true
  })
}

export function screeningOf(task: SearchTask, paper: Paper): Screening {
  return task.states[paper.paperId]?.screening ?? 'unread'
}

/**
 * 结果排序：`/results`、`/stats` 与模型侧的按页取数共用这一份口径。
 *
 * `relevance` 保持上游合并后的原序（不做二次排序）；被引/年份缺失的排在最后，
 * 与面板看到的顺序一致。原地排序，调用方传入副本。
 */
export function sortPapers(papers: Paper[], sort: SortMode | undefined): void {
  if (sort === 'citations') {
    papers.sort((a, b) => (b.citedBy ?? -1) - (a.citedBy ?? -1))
  } else if (sort === 'year') {
    papers.sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
  }
}

/** 有效全文状态里，可获取全文的三个状态；其余状态都算作缺全文。 */
export function isFullTextReachable(status: PdfStatus): boolean {
  return status === 'available' || status === 'downloaded' || status === 'html-only'
}

/** 有效全文状态：没有人工/下载记录时，上游给的 PDF 直链视为可用。 */
export function pdfStatusOf(task: SearchTask, paper: Paper): PdfStatus {
  const recorded = task.states[paper.paperId]?.pdfStatus
  if (recorded !== undefined) return recorded
  return paper.pdfUrl === '' ? 'unknown' : 'available'
}

export function matchesLanguage(paper: { language?: string }, language: TaskLanguage): boolean {
  if (language === 'any') return true
  const raw = (paper.language ?? '').trim().toLowerCase()
  // 兼容 `en-US` / `zh-CN` 这类带地区的写法，只取主语言码。
  const code = LANGUAGE_ALIASES[raw] ?? LANGUAGE_ALIASES[raw.split(/[-_]/u)[0] ?? '']
  return code !== undefined && code === language
}

/**
 * 上游语言标记 → 统一的 PubMed 三字母码。
 *
 * PubMed / Europe PMC 给三字母码，OpenAlex 等给两字母码，这里都收敛到同一套，
 * 避免语言筛选把同一种语言判成两种。
 */
const LANGUAGE_ALIASES: Record<string, TaskLanguage> = {
  eng: 'eng',
  en: 'eng',
  english: 'eng',
  chi: 'chi',
  zho: 'chi',
  zh: 'chi',
  chinese: 'chi',
  jpn: 'jpn',
  ja: 'jpn',
  japanese: 'jpn',
  kor: 'kor',
  ko: 'kor',
  korean: 'kor',
  fre: 'fre',
  fra: 'fre',
  fr: 'fre',
  french: 'fre',
  ger: 'ger',
  deu: 'ger',
  de: 'ger',
  german: 'ger',
  spa: 'spa',
  es: 'spa',
  spanish: 'spa',
  rus: 'rus',
  ru: 'rus',
  russian: 'rus',
  ita: 'ita',
  it: 'ita',
  italian: 'ita',
  por: 'por',
  pt: 'por',
  portuguese: 'por',
}

/** 稳定的筛选指纹（统计缓存 key 的一部分）。 */
export function filterKey(filter: PaperFilter): string {
  return [
    filter.source ?? '',
    filter.yearFrom ?? '',
    filter.yearTo ?? '',
    filter.openAccessOnly === true ? '1' : '',
    filter.q ?? '',
    filter.screening ?? '',
    filter.queryId ?? '',
    filter.type ?? '',
    filter.language ?? '',
    filter.hasPdf === true ? '1' : '',
    filter.missingFullText === true ? '1' : '',
    filter.hasFullText === true ? '1' : '',
    filter.fullText ?? '',
    filter.pdfStatus ?? '',
    filter.groupId ?? '',
    filter.venue ?? '',
    filter.author ?? '',
    filter.newOnly === true ? '1' : '',
    filter.supplementedOnly === true ? '1' : '',
    filter.onlyRelevant === true ? '1' : '',
  ].join('|')
}
