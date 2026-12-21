/**
 * OpenAlex provider —— 覆盖面最广的免费开放学术图谱。
 *
 * 文档：https://docs.openalex.org
 * 无需密钥；带 `mailto` 进入 polite pool，可获得更稳定的限流额度。
 */

import type { ProviderPage, ResumePosition } from '../evidence.js'
import { SearchError } from '../errors.js'
import { limitedJson } from '../rate-limit.js'
import { asArray, asNumber, asRecord, asString, doiUrl, normalizeDoi } from '../normalize.js'
import { mergeOaLocations } from '../oa.js'
import type { OaLocation, PaperRecord, Provider, ProviderSearchOptions } from '../types.js'

const ENDPOINT = 'https://api.openalex.org/works'

function userAgent(contactEmail: string): string {
  return contactEmail === ''
    ? 'dsh-plugin-litsearch/0.1.0'
    : `dsh-plugin-litsearch/0.1.0 (mailto:${contactEmail})`
}

export const openalex: Provider = {
  info: {
    id: 'openalex',
    label: 'OpenAlex',
    homepage: 'https://openalex.org',
    capabilities: { abstract: true, citationCount: true, openAccess: true, pdf: true },
    rateLimit: '有免费 API Key 更稳定；无 Key 时匿名 search 在集群高负载时会被临时限流',
    syntax: '自然语言；支持按年份与 OA 下推，不支持字段标签',
    optionalKey: true,
  },

  async search(query, options): Promise<PaperRecord[]> {
    const page = await searchPage(query, options, null)
    return page.entries.flatMap((entry) => ('record' in entry ? [entry.record] : []))
  },
  searchPage,
}

async function searchPage(
  query: string,
  options: ProviderSearchOptions,
  position: ResumePosition | null,
): Promise<ProviderPage> {
  if (position !== null && position.kind !== 'cursor')
    throw new SearchError('bad_request', 'OpenAlex 页位置无效')
  const cursor = position?.kind === 'cursor' ? position.value : '*'
  const params = new URLSearchParams({
    search: query,
    'per-page': String(options.limit),
    sort: 'relevance_score:desc',
    cursor,
  })

  const apiKey = options.openalexApiKey ?? ''
  if (apiKey !== '') params.set('api_key', apiKey)

  const filters: string[] = []
  if (options.yearFrom !== undefined) filters.push(`from_publication_date:${options.yearFrom}-01-01`)
  if (options.yearTo !== undefined) filters.push(`to_publication_date:${options.yearTo}-12-31`)
  if (options.openAccessOnly) filters.push('is_oa:true')
  if (filters.length > 0) params.set('filter', filters.join(','))
  if (options.contactEmail !== '') params.set('mailto', options.contactEmail)

  const payload = await limitedJson('openalex', `${ENDPOINT}?${params.toString()}`, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    bypassCooldown: options.bypassCooldown === true,
    ...(apiKey === ''
      ? { skipHint: '匿名检索在集群高负载时会被临时限流，可免费申请 OpenAlex API Key' }
      : {}),
    headers: {
      accept: 'application/json',
      'user-agent': userAgent(options.contactEmail),
    },
  })

  const response = asRecord(payload)
  const results = asArray(response['results'])
  const entries = results.map((raw) => {
    const record = mapWork(raw)
    return record.title !== '' ? { record } : { sourceId: record.sourceId, reason: 'missingTitle' }
  })
  const meta = asRecord(response['meta'])
  const nextCursor = asString(meta['next_cursor'])
  const hasMore = results.length >= options.limit && nextCursor !== '' && nextCursor !== cursor
  return {
    entries,
    reportedTotal: asNumber(meta['count']),
    returned: results.length,
    normalized: entries.filter((entry) => 'record' in entry).length,
    next: hasMore ? { kind: 'cursor', value: nextCursor } : null,
  }
}

function mapWork(raw: unknown): PaperRecord {
  const work = asRecord(raw)
  const primary = asRecord(work['primary_location'])
  const host = asRecord(primary['source'])
  const bestOa = asRecord(work['best_oa_location'])
  const ids = asRecord(work['ids'])
  const doi = normalizeDoi(work['doi'])
  const openAlexId = asString(work['id'])
  const landing = asString(primary['landing_page_url'])
  const language = asString(work['language'])
  const oaLocations = readOaLocations(work)
  const pdfUrl = oaLocations.find((location) => location.kind === 'pdf')?.url ?? asString(bestOa['pdf_url'])

  return {
    source: 'openalex',
    sourceId: openAlexId,
    ids: {
      doi,
      pmid: normalizeId(ids['pmid']),
      pmcid: normalizeId(ids['pmcid']),
      arxivId: '',
    },
    title: asString(work['title']) || asString(work['display_name']),
    authors: asArray(work['authorships'])
      .map((entry) => asString(asRecord(asRecord(entry)['author'])['display_name']))
      .filter((name) => name !== ''),
    year: asNumber(work['publication_year']),
    venue: asString(host['display_name']),
    doi,
    url: landing || doiUrl(doi) || openAlexId,
    abstract: abstractFromInverted(work['abstract_inverted_index']),
    ...(language === '' ? {} : { language }),
    citedBy: asNumber(work['cited_by_count']),
    openAccess: asRecord(work['open_access'])['is_oa'] === true,
    pdfUrl,
    ...(oaLocations.length === 0 ? {} : { oaLocations }),
    type: asString(work['type']),
  }
}

/** `best_oa_location` + `locations[]`：PDF 直链与落地页分开标记。 */
function readOaLocations(work: Record<string, unknown>): OaLocation[] {
  const best = asRecord(work['best_oa_location'])
  const entries = [best, ...asArray(work['locations']).map(asRecord)]
  const locations: OaLocation[] = []
  for (const location of entries) {
    if (Object.keys(location).length === 0) continue
    const isOa = location['is_oa'] === true
    const license = asString(location['license'])
    const shared = {
      source: 'openalex' as const,
      oa: isOa,
      ...(license === '' ? {} : { license }),
      ...(location === best ? { best: true } : {}),
    }
    const pdf = asString(location['pdf_url'])
    if (pdf !== '') {
      locations.push({ url: pdf, kind: 'pdf', ...shared })
      continue
    }
    const landing = asString(location['landing_page_url'])
    if (landing !== '') locations.push({ url: landing, kind: 'landing', ...shared, oa: false })
  }
  return mergeOaLocations([locations])
}

/** OpenAlex 的 ids 是完整 URL，取末段作为裸 id。 */
function normalizeId(value: unknown): string {
  return asString(value).replace(/\/+$/u, '').split('/').pop() ?? ''
}

/** OpenAlex 的摘要是「词 → 位置数组」，按位置还原成原文。 */
function abstractFromInverted(value: unknown): string {
  const index = asRecord(value)
  const entries: Array<[number, string]> = []
  for (const [word, positions] of Object.entries(index)) {
    for (const position of asArray(positions)) {
      if (typeof position === 'number') entries.push([position, word])
    }
  }
  return entries
    .sort((a, b) => a[0] - b[0])
    .map(([, word]) => word)
    .join(' ')
}
