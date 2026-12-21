/**
 * 结果相关性校验（纯函数，Host 与 Client 共用）。
 *
 * 上游（尤其是 Crossref / DOAJ）的检索往往是词袋式匹配，容易返回只沾了一个
 * 泛词的噪声。这里按方案概念组对标题/摘要做本地命中判断，给出 high / medium /
 * low 三档，供排序与「只看相关」过滤使用；不删除任何结果。
 */

import type { ConceptGroup, Paper, PaperRelevance, SearchPlan, SearchTask } from './types.js'

const TITLE_WEIGHT = 3
const ABSTRACT_WEIGHT = 1

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function termMatches(text: string, term: string): boolean {
  const trimmed = term.trim()
  if (trimmed === '' || text === '') return false
  const words = trimmed
    .split(/[\s-]+/u)
    .filter((word) => word !== '')
    .map(escapeRegExp)
  if (words.length === 0) return false
  const body = words.join('[\\s-]+')
  if (/^[A-Za-z0-9-]+$/u.test(trimmed)) {
    return new RegExp(`(^|[^A-Za-z0-9])${body}([^A-Za-z0-9]|$)`, 'iu').test(text)
  }
  return new RegExp(body, 'iu').test(text)
}

function conceptMatches(text: string, concept: ConceptGroup): boolean {
  return concept.terms.some((term) => term.enabled && termMatches(text, term.text))
}

/**
 * 计算单篇论文与方案词表的相关性。
 *
 * 规则：
 * - 每个概念组命中标题记 3 分、只命中摘要记 1 分；
 * - 核心概念组命中 ≥2 组 → high；命中 1 组 → medium；0 组 → low；
 * - 只有 1 个核心概念组时，命中标题 → high，仅摘要 → medium；
 * - 词表为空（手工/旧任务）时返回 undefined，不做判断。
 */
export function computeRelevance(
  paper: Pick<Paper, 'title' | 'abstract'>,
  concepts: readonly ConceptGroup[],
): PaperRelevance | undefined {
  const usable = concepts
    .map((concept) => ({
      ...concept,
      terms: concept.terms.filter((term) => term.enabled && term.text.trim() !== ''),
    }))
    .filter((concept) => concept.terms.length > 0)
  if (usable.length === 0) return undefined

  const title = paper.title ?? ''
  const abstract = paper.abstract ?? ''
  let score = 0
  const matched: string[] = []
  const matchedIds = new Set<string>()
  const titleMatchedIds = new Set<string>()

  for (const concept of usable) {
    const inTitle = conceptMatches(title, concept)
    if (inTitle) {
      score += TITLE_WEIGHT
      matched.push(concept.name)
      matchedIds.add(concept.id)
      titleMatchedIds.add(concept.id)
      continue
    }
    if (conceptMatches(abstract, concept)) {
      score += ABSTRACT_WEIGHT
      matched.push(concept.name)
      matchedIds.add(concept.id)
    }
  }

  const core = usable.filter((concept) => concept.role === 'core')
  let level: PaperRelevance['level']
  if (core.length === 0) {
    level = matchedIds.size >= 2 ? 'medium' : 'low'
  } else if (core.length === 1) {
    const only = core[0] as ConceptGroup
    level = matchedIds.has(only.id)
      ? titleMatchedIds.has(only.id)
        ? 'high'
        : 'medium'
      : 'low'
  } else {
    const coreHits = core.filter((concept) => matchedIds.has(concept.id)).length
    level = coreHits >= 2 ? 'high' : coreHits === 1 ? 'medium' : 'low'
  }

  return { level, score, matched }
}

/** 读取论文相关性：优先用落盘结果；旧任务缺省时按当前方案词表现算。 */
export function paperRelevance(
  task: Pick<SearchTask, 'plan'>,
  paper: Paper,
): PaperRelevance | undefined {
  if (paper.relevance !== undefined) return paper.relevance
  const concepts = task.plan?.concepts
  if (concepts === undefined || concepts.length === 0) return undefined
  return computeRelevance(paper, concepts)
}

/** 现算相关性（供结果端点给旧任务补字段）。 */
export function relevanceFromPlan(
  paper: Paper,
  plan: SearchPlan | undefined,
): PaperRelevance | undefined {
  if (paper.relevance !== undefined) return paper.relevance
  const concepts = plan?.concepts
  if (concepts === undefined || concepts.length === 0) return undefined
  return computeRelevance(paper, concepts)
}
