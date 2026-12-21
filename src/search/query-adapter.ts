/**
 * 检索式按源适配。
 *
 * 面板/模型写的是「通用关键词」，但各源语法差异很大：PubMed/Europe PMC 支持
 * 字段标签与布尔语法；OpenAlex/Crossref/S2/DOAJ/OpenAIRE 只认自然语言或简短
 * 关键词（不支持括号/引号/AND/OR 嵌套，OpenAIRE 还限制逻辑运算符数量）；
 * arXiv 需要 `all:` 前缀且严格短语易 0 命中；PubTator 只吃纯文本。
 *
 * `queries[].perSource` 非空时优先使用覆写值；否则按来源能力改写为可执行式。
 */

import type { QueryBlock, SourceId } from './types.js'

const BOOLEAN_OPERATORS = new Set(['AND', 'OR', 'NOT', 'ANDNOT'])

/** 不支持布尔/字段标签的来源：必须改写成简短关键词。 */
const NON_BOOLEAN_SOURCES: readonly SourceId[] = [
  'openalex',
  'crossref',
  'semanticscholar',
  'doaj',
  'openaire',
  'pubtator',
  'openreview',
  'googlescholar',
]

/** 关键词式最多保留几个词（过多会稀释相关性）。 */
const KEYWORD_LIMIT: Partial<Record<SourceId, number>> = {
  openalex: 3,
  crossref: 4,
  semanticscholar: 3,
  doaj: 3,
  openaire: 4,
}

/** 英文文献为主的来源：优先挑选英文词。 */
const PREFER_ENGLISH: ReadonlySet<SourceId> = new Set(['openalex', 'semanticscholar', 'arxiv', 'doaj'])

export function adaptQuery(source: SourceId, block: Pick<QueryBlock, 'text' | 'perSource'>): string {
  const override = block.perSource?.[source]
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const text = block.text.trim()
  switch (source) {
    case 'pubmed':
    case 'europepmc':
      return text
    case 'openalex':
    case 'crossref':
    case 'semanticscholar':
    case 'doaj':
    case 'openaire':
      return toKeywordQuery(text, source)
    case 'arxiv':
      return toArxivQuery(text)
    case 'pubtator':
      // PubTator 只做纯文本匹配：去掉字段标签与布尔运算符。
      return toPlainText(text)
    case 'openreview':
      // Elasticsearch 全文匹配，布尔运算符会被当成普通词，去掉更稳。
      return toPlainText(text)
    case 'googlescholar':
      // 支持引号短语与 author:/source:，但不认 PubMed 字段标签与布尔式。
      return toPlainText(text)
  }
}

/** 去掉 `[tiab]` 一类字段标签与通配符，保留引号短语与布尔词。 */
export function stripFieldTags(text: string): string {
  return text
    .replace(/\[[^\]]*\]/gu, ' ')
    .replace(/\*/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

interface Token {
  kind: 'lparen' | 'rparen' | 'term' | 'op'
  value: string
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === undefined) break
    if (/\s/u.test(char)) {
      index += 1
      continue
    }
    if (char === '(') {
      tokens.push({ kind: 'lparen', value: '(' })
      index += 1
      continue
    }
    if (char === ')') {
      tokens.push({ kind: 'rparen', value: ')' })
      index += 1
      continue
    }
    if (char === '"') {
      let cursor = index + 1
      let value = ''
      while (cursor < text.length && text[cursor] !== '"') {
        value += text[cursor]
        cursor += 1
      }
      if (cursor < text.length) cursor += 1
      const term = value.trim()
      if (term !== '') tokens.push({ kind: 'term', value: term })
      index = cursor
      continue
    }
    let cursor = index
    while (cursor < text.length && !/[\s()"]/u.test(text[cursor] ?? '')) cursor += 1
    const word = text.slice(index, cursor)
    index = cursor
    if (word === '') continue
    if (BOOLEAN_OPERATORS.has(word.toUpperCase())) {
      tokens.push({ kind: 'op', value: word.toUpperCase() })
    } else {
      tokens.push({ kind: 'term', value: word })
    }
  }
  return tokens
}

/**
 * 把布尔式拆成「组间 AND、组内 OR」的词组列表。
 *
 * 例：`(a OR b) AND (c OR d) NOT e` → `[['a','b'], ['c','d']]`。
 * 无法解析的碎片退化为普通词，不抛错。
 */
export function parseBooleanGroups(text: string): string[][] {
  const tokens = tokenize(stripFieldTags(text))
  let position = 0

  function parseExpression(stopAtParen: boolean): string[][] {
    const groups: string[][] = []
    let current: string[] = []
    let negated = false
    let lastWasTerm = false

    const flush = (): void => {
      const terms = [...new Set(current.map((term) => term.trim()).filter((term) => term !== ''))]
      if (terms.length > 0 && !negated) groups.push(terms)
      current = []
      negated = false
      lastWasTerm = false
    }

    while (position < tokens.length) {
      const token = tokens[position]
      position += 1
      if (token === undefined) break
      if (token.kind === 'rparen') {
        lastWasTerm = false
        if (stopAtParen) break
        continue
      }
      if (token.kind === 'lparen') {
        lastWasTerm = false
        const inner = parseExpression(true)
        if (negated) {
          negated = false
          continue
        }
        if (inner.length === 1) {
          current.push(...(inner[0] ?? []))
        } else if (inner.length > 1) {
          flush()
          groups.push(...inner)
        }
        continue
      }
      if (token.kind === 'op') {
        lastWasTerm = false
        if (token.value === 'NOT' || token.value === 'ANDNOT') negated = true
        else if (token.value === 'AND') flush()
        continue
      }
      if (negated) {
        negated = false
        lastWasTerm = false
        continue
      }
      // 相邻普通词没有运算符时视为一个短语（如 `graph learning`）。
      if (lastWasTerm && current.length > 0) {
        current[current.length - 1] = `${current[current.length - 1]} ${token.value}`
      } else {
        current.push(token.value)
      }
      lastWasTerm = true
    }
    flush()
    return groups
  }

  return parseExpression(false)
}

function isEnglishTerm(term: string): boolean {
  return /[A-Za-z]/u.test(term)
}

function termTokens(term: string): Set<string> {
  return new Set(
    term
      .toLowerCase()
      .split(/[\s\-_/,.;:()[\]{}"]+/u)
      .filter((token) => token !== ''),
  )
}

/** 判断候选词是否与已选词重复或互为包含（如 `sixth-generation fighter` 与其扩展短语）。 */
function isRedundantTerm(term: string, picked: readonly string[]): boolean {
  const candidate = termTokens(term)
  if (candidate.size === 0) return true
  return picked.some((existing) => {
    const other = termTokens(existing)
    if (other.size === 0) return false
    const candidateInOther = [...candidate].every((token) => other.has(token))
    const otherInCandidate = [...other].every((token) => candidate.has(token))
    return candidateInOther || otherInCandidate
  })
}

/** 按来源偏好排列组内词：英文源优先英文；其余中英交替，避免只发中文或只发英文。 */
function orderGroup(group: readonly string[], preferEnglish: boolean): string[] {
  const unique = [...new Set(group)]
  const english = unique.filter(isEnglishTerm)
  const other = unique.filter((term) => !isEnglishTerm(term))
  if (preferEnglish) return [...english, ...other]
  const ordered: string[] = []
  const length = Math.max(english.length, other.length)
  for (let index = 0; index < length; index += 1) {
    const local = other[index]
    if (local !== undefined) ordered.push(local)
    const foreign = english[index]
    if (foreign !== undefined) ordered.push(foreign)
  }
  return ordered
}

function pickTerms(groups: readonly string[][], limit: number, preferEnglish: boolean): string[] {
  const prepared = groups.map((group) => orderGroup(group, preferEnglish))
  const picked: string[] = []
  let round = 0
  while (picked.length < limit) {
    let added = false
    for (const group of prepared) {
      const term = group[round]
      if (term === undefined) continue
      if (isRedundantTerm(term, picked)) continue
      picked.push(term)
      added = true
      if (picked.length >= limit) break
    }
    if (!added) break
    round += 1
  }
  return picked
}

/**
 * 面向自然语言/关键词源的改写：去掉布尔运算符、括号与引号，只保留少量关键词。
 *
 * 不保留 AND/OR：这些源的 `query/search` 不支持等价布尔语义，整串传入会被
 * 当成词袋甚至触发 400；改写后由本地相关性校验兜底。
 */
export function toKeywordQuery(text: string, source: SourceId = 'openalex'): string {
  const limit = KEYWORD_LIMIT[source] ?? 4
  const groups = parseBooleanGroups(text)
  const picked = pickTerms(groups, limit, PREFER_ENGLISH.has(source))
  if (picked.length > 0) return picked.join(' ')
  return toPlainText(text).split(/\s+/u).filter(Boolean).slice(0, limit).join(' ')
}

function arxivTermClause(term: string): string {
  const words = term
    .split(/[\s-]+/u)
    .map((word) => word.replace(/[^A-Za-z0-9]/gu, ''))
    .filter((word) => word !== '')
  if (words.length === 0) return `all:"${term.replace(/"/gu, '')}"`
  if (words.length === 1) return `all:${words[0]}`
  // arXiv 的严格短语（all:"a b"）经常 0 命中，拆成词级 AND 更稳。
  return `(${words.map((word) => `all:${word}`).join(' AND ')})`
}

/** arXiv 需要字段前缀；已带 `all:` / `ti:` 等前缀时原样保留。 */
export function toArxivQuery(text: string): string {
  const cleaned = stripFieldTags(text)
  if (/\b(?:all|ti|abs|au|cat|co|jr|rn):/iu.test(cleaned)) return cleaned

  const groups = parseBooleanGroups(cleaned)
  const clauses: string[] = []
  for (const group of groups) {
    const english = group.filter(isEnglishTerm)
    const ordered = english.length > 0 ? english : group
    const chosen: string[] = []
    for (const term of ordered) {
      if (isRedundantTerm(term, chosen)) continue
      chosen.push(term)
      if (chosen.length >= 2) break
    }
    const parts = chosen.map(arxivTermClause)
    if (parts.length === 0) continue
    clauses.push(parts.length === 1 ? (parts[0] as string) : `(${parts.join(' OR ')})`)
  }
  if (clauses.length === 0) {
    const tokens = cleaned.split(/\s+/u).filter((token) => token !== '')
    return tokens.map(arxivTermClause).join(' AND ')
  }
  return clauses.join(' AND ')
}

/** PubTator 只做纯文本匹配：去掉字段标签与布尔运算符。 */
export function toPlainText(text: string): string {
  return stripFieldTags(text)
    .replace(/\b(?:and|or|andnot|not)\b/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

export type QueryIssue = 'fields' | 'boolean' | 'wildcard' | 'pubmedSyntax' | 'unverified'

export interface QueryCheck {
  query: string
  issues: QueryIssue[]
}
/** 保守诊断：原样传递也不代表两家数据库语法等价。 */
export function inspectQuery(source: SourceId, block: Pick<QueryBlock, 'text' | 'perSource'>): QueryCheck {
  const query = adaptQuery(source, block)
  const override = !!block.perSource?.[source]?.trim()
  const original = block.text.trim()
  const inspected = override ? query : original
  const issues: QueryCheck['issues'] = []
  if (override) issues.push('unverified')
  if (!['pubmed', 'europepmc'].includes(source) && /\[[^\]]+\]/u.test(inspected)) issues.push('fields')
  if (source === 'europepmc' && /\[[^\]]+\]/u.test(inspected)) issues.push('pubmedSyntax')
  if (!override && query !== original) {
    if (/\[[^\]]+\]/u.test(original)) issues.push('fields')
    if (original.includes('*')) issues.push('wildcard')
  }
  if (
    NON_BOOLEAN_SOURCES.includes(source) &&
    /\b(?:AND|OR|NOT|ANDNOT)\b/iu.test(inspected)
  ) {
    issues.push('boolean')
  }
  return { query, issues: [...new Set(issues)] }
}

export type QueryPreviewMode = 'passthrough' | 'rewrite' | 'manual'

export interface QueryPreview {
  text: string
  mode: QueryPreviewMode
  issues: QueryIssue[]
  /** 语法等价性是否可确认；改写、手工覆写与未核实语法一律为 false。 */
  equivalent: boolean
}

/**
 * 逐库预览：与实际执行共用 adaptQuery / inspectQuery 分支，保证预览一致。
 *
 * - `passthrough`：原样传递（是否等价仍需看 issues，如 Europe PMC 的 PubMed 字段标签）；
 * - `rewrite`：明确经过改写（去字段、去布尔、arXiv `all:` 等），等价性未核实；
 * - `manual`：使用来源专用覆写，等价性需人工核对。
 */
export function previewQuery(source: SourceId, block: Pick<QueryBlock, 'text' | 'perSource'>): QueryPreview {
  const override = !!block.perSource?.[source]?.trim()
  const { query, issues } = inspectQuery(source, block)
  const text = block.text.trim()
  const mode: QueryPreviewMode = override ? 'manual' : query === text ? 'passthrough' : 'rewrite'
  const equivalent =
    mode === 'passthrough' &&
    !issues.includes('pubmedSyntax') &&
    !issues.includes('boolean') &&
    !issues.includes('unverified')
  return { text: query, mode, issues, equivalent }
}
