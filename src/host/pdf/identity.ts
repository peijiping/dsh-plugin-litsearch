/**
 * D05：本机 PDF 正文身份提取与匹配（零外部依赖，失败一律降级为 unknown）。
 *
 * 提取范围严格限定在「文档级元数据（Info / XMP）」与「首页题名区域文本」，
 * 不扫描参考文献区，避免把参考文献里出现的目标 DOI 误判为正文依据。
 * 只在本机执行，不发送 PDF 或提取文本到任何外部服务。
 */

import { createHash } from 'node:crypto'
import { inflateRawSync, inflateSync } from 'node:zlib'

import type { PdfIdentityEvidence, PdfIdentityState } from '../../search/types.js'

export interface PdfIdentityExtraction {
  metaDoi?: string
  metaTitle?: string
  metaAuthor?: string
  metaYear?: string
  page1Title?: string
  page1TextSample?: string
  parse: 'ok' | 'no-text-layer' | 'encrypted' | 'parse-error'
  parser: string
  bytes: number
  sha256: string
}

const PARSER = 'litsearch-lightweight-v1'
const MAX_SAMPLE = 2_000
const TITLE_REGION = 1_200
const DOI_PATTERN = /10\.\d{4,9}\/[^\s"'<>]+/u

export function extractPdfIdentity(buffer: Buffer): PdfIdentityExtraction {
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  const base = { parser: PARSER, bytes: buffer.length, sha256 }
  try {
    const raw = buffer.toString('latin1')
    if (/\/Encrypt\s+\d+\s+\d+\s+R\b/u.test(raw)) {
      return { ...base, parse: 'encrypted' }
    }
    const meta = extractMetadata(raw)
    const page1TextSample = extractFirstPageText(buffer)
    if (page1TextSample === '') {
      return { ...base, metaDoi: meta.doi, metaTitle: meta.title, metaAuthor: meta.author, metaYear: meta.year, parse: 'no-text-layer' }
    }
    const page1Title = titleFromSample(page1TextSample)
    return {
      ...base,
      ...(meta.doi === undefined ? {} : { metaDoi: meta.doi }),
      ...(meta.title === undefined ? {} : { metaTitle: meta.title }),
      ...(meta.author === undefined ? {} : { metaAuthor: meta.author }),
      ...(meta.year === undefined ? {} : { metaYear: meta.year }),
      ...(page1Title === undefined ? {} : { page1Title }),
      page1TextSample,
      parse: 'ok',
    }
  } catch {
    return { ...base, parse: 'parse-error' }
  }
}

/** 文档级元数据：Info 字典与 XMP 中的标题、作者、年份、DOI。 */
function extractMetadata(raw: string): {
  doi?: string
  title?: string
  author?: string
  year?: string
} {
  const result: { doi?: string; title?: string; author?: string; year?: string } = {}
  const xmpStart = raw.indexOf('<x:xmpmeta')
  const xmpEnd = raw.indexOf('</x:xmpmeta>')
  const xmp = xmpStart >= 0 && xmpEnd > xmpStart ? raw.slice(xmpStart, xmpEnd) : ''
  const infoSection = raw.slice(0, Math.min(raw.length, 65_536))

  const pickPdfString = (key: string): string | undefined => {
    const literal = new RegExp(`/${key}\\s*\\(((?:\\\\.|[^\\\\)])*)\\)`, 'u').exec(infoSection)
    if (literal?.[1] !== undefined) {
      const decoded = decodePdfLiteral(literal[1]).trim()
      if (decoded !== '') return decoded
    }
    const hex = new RegExp(`/${key}\\s*<([0-9A-Fa-f\\s]+)>`, 'u').exec(infoSection)
    if (hex?.[1] !== undefined) {
      const decoded = decodeHexString(hex[1]).trim()
      if (decoded !== '') return decoded
    }
    return undefined
  }

  const xmlValue = (tag: string): string | undefined => {
    if (xmp === '') return undefined
    const match = new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, 'iu').exec(xmp)
    const value = match?.[1]?.trim()
    return value === undefined || value === '' ? undefined : decodeXmlEntities(value)
  }

  result.title = pickPdfString('Title') ?? xmlValue('dc:title') ?? xmlValue('Title')
  result.author = pickPdfString('Author') ?? xmlValue('dc:creator') ?? xmlValue('Author')

  const doiCandidates: string[] = []
  const rawDoi = pickPdfString('doi') ?? pickPdfString('DOI') ?? pickPdfString('Subject')
  if (rawDoi !== undefined) doiCandidates.push(rawDoi)
  for (const tag of ['prism:doi', 'doi', 'dc:identifier']) {
    const value = xmlValue(tag)
    if (value !== undefined) doiCandidates.push(value)
  }
  if (xmp !== '') {
    const metaDoi = /<meta[^>]+name=["'](?:citation_doi|dc\.identifier|prism\.doi)["'][^>]+content=["']([^"']+)["']/iu.exec(xmp)
    if (metaDoi?.[1] !== undefined) doiCandidates.push(metaDoi[1])
  }
  for (const candidate of doiCandidates) {
    const match = DOI_PATTERN.exec(candidate)
    if (match !== null) {
      result.doi = trimDoi(match[0])
      break
    }
  }

  const rawDate =
    pickPdfString('CreationDate') ??
    pickPdfString('ModDate') ??
    xmlValue('xmp:CreateDate') ??
    xmlValue('prism:publicationDate')
  if (rawDate !== undefined) {
    const yearMatch = /(?:D:)?((?:19|20)\d{2})/u.exec(rawDate)
    if (yearMatch?.[1] !== undefined) result.year = yearMatch[1]
  }
  return result
}

/** 解码 PDF 内容流并提取文本，只保留前 2000 字符作为首页样本。 */
function extractFirstPageText(buffer: Buffer): string {
  const raw = buffer.toString('latin1')
  const pieces: string[] = []
  // 只扫描前 40 个流，避免超大 PDF 拖慢下载流程。
  const streamPattern = /stream\r?\n/g
  let match: RegExpExecArray | null
  let count = 0
  while ((match = streamPattern.exec(raw)) !== null && count < 40) {
    const start = match.index + match[0].length
    const end = raw.indexOf('endstream', start)
    if (end < 0) break
    count += 1
    const slice = raw.slice(start, end)
    const content = decodeStream(slice) ?? slice
    if (!/\bBT\b|\bTj\b|\bTJ\b/u.test(content)) continue
    const text = textFromContent(content)
    if (text !== '') pieces.push(text)
    if (pieces.join(' ').length >= MAX_SAMPLE) break
  }
  return pieces.join(' ').replace(/\s+/gu, ' ').trim().slice(0, MAX_SAMPLE)
}

function decodeStream(slice: string): string | null {
  try {
    // 流内容可能因 latin1 读取而偏移；用 Buffer 精确还原。
    const bytes = Buffer.from(slice, 'latin1')
    const inflated = inflateSync(bytes)
    return inflated.toString('latin1')
  } catch {
    try {
      const bytes = Buffer.from(slice, 'latin1')
      return inflateRawSync(bytes).toString('latin1')
    } catch {
      return null
    }
  }
}

function textFromContent(content: string): string {
  const out: string[] = []
  const token = /\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>/gu
  let match: RegExpExecArray | null
  while ((match = token.exec(content)) !== null) {
    if (match[1] !== undefined) {
      const value = decodePdfLiteral(match[1])
      if (value !== '') out.push(value)
    } else if (match[2] !== undefined) {
      const value = decodeHexString(match[2])
      if (value !== '') out.push(value)
    }
    if (out.join(' ').length >= MAX_SAMPLE) break
  }
  return out.join(' ').replace(/\s+/gu, ' ').trim()
}

function titleFromSample(sample: string): string | undefined {
  const region = sample.slice(0, TITLE_REGION)
  const stop = /\b(?:abstract|introduction|keywords|received|accepted|copyright|doi)\b/iu.exec(region)
  const head = (stop === null ? region : region.slice(0, stop.index)).trim()
  if (head === '') return undefined
  return head.slice(0, 300)
}

function decodePdfLiteral(value: string): string {
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char !== '\\') {
      out += char
      continue
    }
    const next = value[index + 1]
    if (next === undefined) break
    index += 1
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '(' || next === ')' || next === '\\') out += next
    else if (/[0-7]/u.test(next)) {
      let octal = next
      while (octal.length < 3 && index + 1 < value.length && /[0-7]/u.test(value[index + 1] ?? '')) {
        octal += value[index + 1]
        index += 1
      }
      out += String.fromCharCode(parseInt(octal, 8))
    } else if (next === '\r' || next === '\n') {
      if (next === '\r' && value[index + 1] === '\n') index += 1
    } else {
      out += next
    }
  }
  return out
}

function decodeHexString(hex: string): string {
  const clean = hex.replace(/\s+/gu, '')
  const bytes: number[] = []
  for (let index = 0; index + 1 < clean.length; index += 2) {
    bytes.push(parseInt(clean.slice(index, index + 2), 16))
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = ''
    for (let index = 2; index + 1 < bytes.length; index += 2) {
      out += String.fromCharCode((bytes[index] ?? 0) * 256 + (bytes[index + 1] ?? 0))
    }
    return out
  }
  return bytes.map((byte) => String.fromCharCode(byte)).join('')
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
}

function trimDoi(value: string): string {
  return value.replace(/[).,;>\]]+$/u, '')
}

export function normalizeDoi(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//u, '')
    .replace(/^doi:\s*/u, '')
}

export function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

export function normalizeTitle(value: string): string {
  return normalizeText(value)
    .replace(/^(?:preprint|accepted manuscript|author manuscript|supplementary|erratum|corrigendum)\s+/u, '')
    .trim()
}

function tokens(value: string): string[] {
  return normalizeTitle(value)
    .split(' ')
    .filter((token) => token.length > 1)
}

export function titleSimilarity(left: string, right: string): { kind: 'strong' | 'similar' | 'weak'; score: number } {
  const a = normalizeTitle(left)
  const b = normalizeTitle(right)
  if (a === '' || b === '') return { kind: 'weak', score: 0 }
  if (a === b) return { kind: 'strong', score: 1 }
  const setA = new Set(tokens(left))
  const setB = new Set(tokens(right))
  if (setA.size === 0 || setB.size === 0) return { kind: 'weak', score: 0 }
  let common = 0
  for (const token of setA) if (setB.has(token)) common += 1
  const score = common / (setA.size + setB.size - common)
  return {
    kind: score >= 0.85 ? 'strong' : score >= 0.6 ? 'similar' : 'weak',
    score: Math.round(score * 100) / 100,
  }
}

/**
 * 按正文 DOI → 标题 + 作者 / 年份 匹配；解析失败或无依据一律 unknown。
 */
export function matchPdfIdentity(
  extracted: PdfIdentityExtraction,
  paper: { title: string; doi: string; authors: string[]; year: number | null },
  now = new Date().toISOString(),
): PdfIdentityEvidence {
  const checks: PdfIdentityEvidence['checks'] = []
  const decided = (state: PdfIdentityState, note?: string): PdfIdentityEvidence => ({
    state,
    checks,
    decidedAt: now,
    decidedBy: 'auto',
    parser: extracted.parser,
    ...(note === undefined ? {} : { note }),
  })

  if (extracted.parse !== 'ok') {
    const detail =
      extracted.parse === 'encrypted'
        ? '文件已加密，无法提取正文信息，请人工核对'
        : extracted.parse === 'no-text-layer'
          ? '无法提取正文文本（可能是扫描件），请人工核对'
          : '解析失败，无法确认正文身份，请人工核对'
    return decided('unknown', detail)
  }

  const paperDoi = normalizeDoi(paper.doi)
  // 正文 DOI 只查文档级元数据与首页题名区域，不扫描参考文献区。
  const titleRegion = (extracted.page1TextSample ?? '').slice(0, TITLE_REGION)
  const pageDoiMatch = DOI_PATTERN.exec(titleRegion)
  const pageDoi = pageDoiMatch === null ? undefined : trimDoi(pageDoiMatch[0])
  const metaDoi = extracted.metaDoi === undefined ? undefined : trimDoi(extracted.metaDoi)

  const bodyDoi = metaDoi ?? pageDoi
  if (bodyDoi !== undefined) {
    const actual = normalizeDoi(bodyDoi)
    if (paperDoi !== '') {
      const matched = actual === paperDoi
      checks.push({
        field: metaDoi !== undefined ? 'metaDoi' : 'bodyDoi',
        expected: paper.doi,
        actual: bodyDoi,
        matched,
      })
      if (matched) return decided('matched', `正文 DOI 匹配（${bodyDoi}）`)
      checks.push({ field: 'bodyDoi', expected: paper.doi, actual: bodyDoi, matched: false })
      return decided('conflict', `正文 DOI（${bodyDoi}）与记录 DOI（${paper.doi}）不一致`)
    }
  }

  // 没有可用正文 DOI 或记录无 DOI：按标题 + 作者 / 年份佐证。
  const candidates: Array<{ field: 'bodyTitle' | 'page1Title'; title: string }> = []
  if (extracted.metaTitle !== undefined) candidates.push({ field: 'bodyTitle', title: extracted.metaTitle })
  if (extracted.page1Title !== undefined) candidates.push({ field: 'page1Title', title: extracted.page1Title })

  let best: { field: 'bodyTitle' | 'page1Title'; title: string; kind: 'strong' | 'similar' | 'weak'; score: number } | undefined
  for (const candidate of candidates) {
    const similarity = titleSimilarity(candidate.title, paper.title)
    checks.push({
      field: candidate.field,
      expected: paper.title,
      actual: candidate.title.slice(0, 200),
      matched: similarity.kind === 'strong',
    })
    if (best === undefined || similarity.score > best.score) {
      best = { field: candidate.field, title: candidate.title, ...similarity }
    }
  }

  if (best === undefined || best.kind === 'weak') {
    return decided('unknown', '正文中没有可核对的 DOI 或题名，请人工核对')
  }
  if (best.kind === 'similar') {
    return decided('unknown', `首页题名与记录近似（相似度 ${best.score}），无法自动确认，请人工核对`)
  }

  const surname = surnameOf(paper.authors[0] ?? '')
  const sample = normalizeText(`${extracted.metaAuthor ?? ''} ${extracted.page1TextSample ?? ''}`)
  const authorAvailable = surname !== ''
  const authorMatched = authorAvailable && sample.includes(normalizeText(surname))
  if (authorAvailable) {
    checks.push({ field: 'firstAuthor', expected: surname, actual: extracted.metaAuthor, matched: authorMatched })
  }
  const year = paper.year === null ? '' : String(paper.year)
  const yearAvailable = year !== ''
  const yearMatched =
    yearAvailable &&
    (extracted.metaYear === year || new RegExp(`\\b${year}\\b`, 'u').test(extracted.page1TextSample ?? ''))
  if (yearAvailable) {
    checks.push({ field: 'year', expected: year, actual: extracted.metaYear, matched: yearMatched })
  }
  if (!authorAvailable && !yearAvailable) {
    return decided('unverified', '题名一致，但缺少作者 / 年份可核对，请人工确认')
  }
  if (authorMatched || yearMatched) {
    return decided('matched', '首页题名 + 作者 / 年份匹配')
  }
  return decided('unverified', '题名一致，但作者与年份均未命中，请人工确认')
}

function surnameOf(author: string): string {
  const trimmed = author.trim()
  if (trimmed === '') return ''
  const parts = trimmed.split(/\s+/u)
  return parts.at(-1) ?? trimmed
}
