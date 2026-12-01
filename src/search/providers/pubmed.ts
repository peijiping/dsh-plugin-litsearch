/**
 * PubMed / NCBI E-utilities provider。
 *
 * 两次请求：ESearch 拿 PMID 列表 → EFetch 取 XML 详情。ESearch/EFetch 各自
 * 走 PubMed 限流队列（默认 350ms，带 key 可在设置里调低）。
 *
 * 文档：docs/eutilities（使用规范、ESearch、EFetch）
 */

import {
  NCBI_EUTILS,
  eutilsParams,
  parseJsonObject,
  throwIfUpstreamError,
} from '../eutils.js'
import { asArray, asNumber, asRecord, asString, normalizeDoi } from '../normalize.js'
import type { ProviderPage, ResumePosition } from '../evidence.js'
import { SearchError } from '../errors.js'
import { limitedJson, limitedText } from '../rate-limit.js'
import type { PaperRecord, Provider, ProviderSearchOptions } from '../types.js'
import {
  stripXmlTags,
  xmlAttr,
  xmlBlocks,
  xmlText,
  xmlTexts,
} from '../xml.js'

const ESEARCH = `${NCBI_EUTILS}/esearch.fcgi`
const EFETCH = `${NCBI_EUTILS}/efetch.fcgi`

/** ESearch 最多一次取多少 PMID（远小于上限，避免 EFetch 响应过大）。 */
const MAX_PMIDS = 100

export const pubmed: Provider = {
  info: {
    id: 'pubmed',
    label: 'PubMed',
    homepage: 'https://pubmed.ncbi.nlm.nih.gov',
    capabilities: { abstract: true, citationCount: false, openAccess: true, pdf: false },
    rateLimit: '无 key 3 req/s，有 key 10 req/s',
    syntax: '支持 [tiab]/[MeSH]/[dp]/[pt] 等 PubMed 字段标签与布尔语法',
    optionalKey: true,
  },

  async lookup(id, options) {
    return articles(await fetchArticles([id], options))
  },

  async search(query, options): Promise<PaperRecord[]> {
    const page = await searchPage(query, options, null)
    return page.entries.flatMap((entry) => 'record' in entry ? [entry.record] : [])
  },
  searchPage,
}

interface DateRange { from: string; to: string; offset: number }
interface PartitionCursor { version: 1; total: number; ranges: DateRange[] }
const DAY = 86_400_000
function isoDay(time: number): string { return new Date(time).toISOString().slice(0, 10) }
function readCursor(position: ResumePosition): PartitionCursor {
  try {
    if (position.kind !== 'cursor') throw new Error()
    const c = JSON.parse(position.value) as PartitionCursor
    if (c.version !== 1 || !Number.isSafeInteger(c.total) || c.total < 0 || !Array.isArray(c.ranges) || !c.ranges.length || c.ranges.length > 64 ||
      c.ranges.some((r) => !/^\d{4}-\d{2}-\d{2}$/u.test(r.from) || !/^\d{4}-\d{2}-\d{2}$/u.test(r.to) || !Number.isFinite(Date.parse(r.from)) || !Number.isFinite(Date.parse(r.to)) || r.from > r.to || !Number.isInteger(r.offset) || r.offset < 0 || r.offset >= 10_000)) throw new Error()
    return c
  } catch { throw new SearchError('bad_request', 'PubMed 日期分段进度无效，请重新检索') }
}

async function searchPage(query: string, options: ProviderSearchOptions, position: ResumePosition | null): Promise<ProviderPage> {
  const offset = position?.kind === 'offset' ? position.value : 0
  if (!Number.isInteger(offset) || offset < 0 || offset >= 10_000) throw new SearchError('bad_request', 'PubMed 页位置超出接口访问范围')
  const term = buildTerm(query, options)
  let partition = position?.kind === 'cursor' ? readCursor(position) : undefined
  let search: Awaited<ReturnType<typeof searchIds>> | undefined
  if (!partition) {
    search = await searchIds(term, options, offset)
    if (search.total > 10_000) partition = {
      version: 1, total: search.total,
      ranges: [{ from: `${String(options.yearFrom ?? 1800).padStart(4, '0')}-01-01`, to: `${String(options.yearTo ?? 3000).padStart(4, '0')}-12-31`, offset: 0 }],
    }
  }
  let next: ResumePosition | null = null
  let apiLimit = false
  if (partition) {
    // ESearch 只允许访问前 10,000 个 ID；以不相交的发表日期区间二分，逐页保存剩余区间。
    // 单日仍超过上限时明确报告接口限制，不伪称取尽。
    let requests = 0
    while (partition.ranges.length) {
      if (++requests > 64) throw new SearchError('upstream_error', 'PubMed 本页日期分段次数过多，请缩小日期范围后重试')
      const range = partition.ranges[0]
      search = await searchIds(term, options, range.offset, range)
      const from = Date.parse(range.from), to = Date.parse(range.to)
      if (search.total > 10_000 && from < to) {
        const mid = from + Math.floor((to - from) / DAY / 2) * DAY
        partition.ranges.splice(0, 1, { from: range.from, to: isoDay(mid), offset: 0 }, { from: isoDay(mid + DAY), to: range.to, offset: 0 })
        continue
      }
      const end = range.offset + search.ids.length
      apiLimit = end >= 10_000 && search.total > end
      if (end < search.total && search.ids.length && !apiLimit) range.offset = end
      else partition.ranges.shift()
      if (search.ids.length || !partition.ranges.length) break
    }
    next = !apiLimit && partition.ranges.length ? { kind: 'cursor', value: JSON.stringify(partition) } : null
  } else {
    const end = offset + search!.ids.length
    next = search!.ids.length && end < search!.total ? { kind: 'offset', value: end } : null
  }
  const { ids, total, translation, warnings } = search!
  const xml = ids.length ? await fetchArticles(ids, options) : ''
  const byId = new Map(articles(xml).map((record) => [record.sourceId, record]))
  return {
    entries: ids.map((id) => {
      const record = byId.get(id)
      return record ? { record } : { sourceId: id, reason: 'missingDetails' }
    }),
    returned: ids.length, normalized: byId.size, reportedTotal: partition?.total ?? total, next,
    ...(apiLimit ? { stopReason: 'apiLimit' as const } : {}),
    ...(translation ? { queryTranslation: translation } : {}),
    ...(warnings.length ? { warnings } : {}),
  }
}

function buildTerm(query: string, options: ProviderSearchOptions): string {
  if (!options.openAccessOnly) return query
  return `(${query}) AND "free full text"[sb]`
}

function baseParams(options: ProviderSearchOptions): URLSearchParams {
  const params = eutilsParams(options)
  params.set('db', 'pubmed')
  return params
}

async function searchIds(term: string, options: ProviderSearchOptions, offset: number, range?: DateRange) {
  const params = baseParams(options)
  params.set('term', term)
  params.set('retmax', String(Math.min(options.limit, MAX_PMIDS, 10_000 - offset)))
  params.set('retstart', String(offset))
  params.set('retmode', 'json')
  params.set('sort', 'relevance')
  params.set('datetype', 'pdat')
  params.set('mindate', range?.from ?? String(options.yearFrom ?? 1800))
  params.set('maxdate', range?.to ?? String(options.yearTo ?? 3000))

  const payload = await limitedJson('pubmed', `${ESEARCH}?${params.toString()}`, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    bypassCooldown: options.bypassCooldown === true,
  })
  throwIfUpstreamError(payload)
  const result = asRecord(asRecord(payload)['esearchresult'])
  if (!Array.isArray(result.idlist) || !/^\d+$/u.test(String(result.count ?? ''))) {
    throw new SearchError('upstream_error', 'PubMed 返回了无法识别的检索结果')
  }
  if (Number(result.count) > offset && result.idlist.length === 0) throw new SearchError('upstream_error', 'PubMed 报告仍有命中却未返回 ID，未确认取全，请重试')
  const warnings = Object.values(asRecord(result.warninglist)).flatMap((value) =>
    (Array.isArray(value) ? value : [value]).map(asString).filter(Boolean),
  )
  const errors = Object.values(asRecord(result.errorlist)).flatMap((value) =>
    (Array.isArray(value) ? value : [value]).map(asString).filter(Boolean),
  )
  return {
    ids: asArray(result.idlist).map(asString).filter(Boolean),
    total: Number(result.count),
    translation: asString(result.querytranslation),
    warnings: [...warnings, ...errors],
  }
}

async function fetchArticles(ids: string[], options: ProviderSearchOptions): Promise<string> {
  const params = baseParams(options)
  params.set('id', ids.join(','))
  params.set('retmode', 'xml')
  const text = await limitedText('pubmed', `${EFETCH}?${params.toString()}`, {
    timeoutMs: Math.max(options.timeoutMs, 30_000),
    signal: options.signal,
    bypassCooldown: options.bypassCooldown === true,
  })
  throwIfUpstreamError(parseJsonObject(text))
  return text
}

function articles(xml: string): PaperRecord[] {
  return xmlBlocks(xml, 'PubmedArticle').map(mapArticle).filter((paper) => paper.title !== '')
}

function mapArticle(block: string): PaperRecord {
  const pmid = xmlText(block, 'PMID')
  const doi = findDoi(block)
  const pmcid = normalizePmcid(findArticleId(block, 'pmc'))
  const year = readYear(xmlText(block, 'PubDate'))
  const language = xmlText(block, 'Language')
  const authors = xmlBlocks(block, 'Author')
    .map(authorName)
    .filter((name) => name !== '')

  return {
    source: 'pubmed',
    sourceId: pmid,
    ids: { doi, pmid, pmcid, arxivId: '' },
    title: xmlText(block, 'ArticleTitle'),
    authors,
    year,
    venue: xmlText(block, 'Title'),
    doi,
    url: pmid === '' ? '' : `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
    abstract: xmlTexts(block, 'AbstractText').join(' '),
    ...(language === '' ? {} : { language }),
    citedBy: null,
    openAccess: pmcid !== '' || /free full text/iu.test(block),
    pdfUrl: '',
    type: xmlText(block, 'PublicationType'),
  }
}

function authorName(block: string): string {
  const collective = xmlText(block, 'CollectiveName')
  if (collective !== '') return collective
  const last = xmlText(block, 'LastName')
  const fore = xmlText(block, 'ForeName') || xmlText(block, 'Initials')
  return [fore, last].filter((part) => part !== '').join(' ')
}

function findArticleId(block: string, type: string): string {
  for (const match of block.matchAll(/<ArticleId\b[^>]*>[^<]*<\/ArticleId>/gu)) {
    const tag = match[0]
    if (xmlAttr(tag, 'IdType').toLowerCase() === type) return stripXmlTags(tag)
  }
  return ''
}

function findDoi(block: string): string {
  const fromList = findArticleId(block, 'doi')
  if (fromList !== '') return normalizeDoi(fromList)
  for (const match of block.matchAll(/<ELocationID\b[^>]*>[^<]*<\/ELocationID>/gu)) {
    const tag = match[0]
    if (xmlAttr(tag, 'EIdType').toLowerCase() === 'doi') return normalizeDoi(stripXmlTags(tag))
  }
  return ''
}

function normalizePmcid(value: string): string {
  const trimmed = value.trim().toUpperCase()
  if (trimmed === '') return ''
  return trimmed.startsWith('PMC') ? trimmed : `PMC${trimmed}`
}

function readYear(value: string): number | null {
  const match = /(\d{4})/u.exec(value)
  return match === null ? null : asNumber(Number(match[1]))
}
