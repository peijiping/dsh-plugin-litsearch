/**
 * B01 / B02 / B04 共享纯逻辑与类型（Client / Host 共用，不引入 Node 模块）。
 *
 * 语义排序、理由引文核对、推荐批次与顺序哈希都集中在这里，保证面板、
 * Host 服务与模型工具使用同一套规则。
 */

import type { Paper } from './types.js'

export const RANK_PROMPT_VERSION = 2
export const RANK_DEFAULT_COUNT = 100
export const RANK_MAX_COUNT = 200
export const RANK_BATCH_SIZE = 25
export const RANK_MAX_SNAPSHOTS = 10
export const RANK_MAX_BATCHES = 20
export const RANK_MAX_QUESTION_CHARS = 300

export type RankScopeKind = 'task' | 'filter' | 'selected'

export interface RankScope {
  kind: RankScopeKind
  /** kind='filter' 时的界面筛选投影（键名同 ViewSnapshot.filters）。 */
  filter?: Record<string, string | number | boolean>
  /** kind='selected' 时的已选 paperId。 */
  paperIds?: string[]
}

export type RankItemState = 'evaluated' | 'insufficient' | 'failed'

export interface RankItem {
  paperId: string
  state: RankItemState
  score: number | null
  verdict?: string
  originalIndex: number
  textFingerprint: string | null
}

export interface RankingCounts {
  /** 分析范围总篇数。 */
  scope: number
  /** 已提交并处理完毕的篇数（含信息不足 / 失败）。 */
  evaluated: number
  sufficient: number
  insufficient: number
  failed: number
  /** 任务中未纳入本次范围的篇数。 */
  unevaluated: number
}

export interface RankingMeta {
  id: string
  taskId: string
  roundId: string
  createdAt: string
  question: string
  scope: RankScope
  requestedCount: number
  counts: RankingCounts
  model: { provider: string; model: string }
}

export interface RankingSnapshot extends RankingMeta {
  candidatesHash: string
  promptVersion: number
  items: RankItem[]
  /** B02 按需生成的推荐理由卡，key = paperId。 */
  reasonCards?: Record<string, ReasonCard>
}

export type ReasonField = 'title' | 'abstract' | 'fulltext'
export type ReasonGroup = 'matches' | 'mismatches' | 'unknown'
export type ReasonBasis = 'title' | 'abstract' | 'fulltext'

export interface ReasonEvidence {
  field: ReasonField
  /** 生成时的材料指纹：sha256(field + '\n' + text)。 */
  sourceHash: string
  /** 在原文中的字符偏移。 */
  offset: number
  quote: string
  /** Host 核对结果：quote 确实存在于该字段文本。 */
  verified: boolean
}

export interface ReasonEntry {
  id: string
  group: ReasonGroup
  explanation: string
  claim: string
  evidence?: ReasonEvidence
  note?: string
}

export interface ReasonCard {
  rankingId: string
  paperId: string
  createdAt: string
  model: { provider: string; model: string }
  material: { titleHash: string; abstractHash: string; fulltextHash?: string }
  basis: ReasonBasis
  entries: ReasonEntry[]
  /** 读取时由 Host 比较当前材料后标注；不落盘为 true。 */
  stale?: boolean
}

export interface ReasonCardResult extends ReasonCard {
  stale: boolean
}

export type FeedbackVerdict = 'aligned' | 'offTopic'

export interface RecommendationFeedback {
  paperId: string
  verdict: FeedbackVerdict
  at: string
}

export interface RecommendationBatch {
  id: string
  taskId: string
  roundId: string
  rankingSnapshotId: string
  createdAt: string
  topN: number
  orderedPaperIds: string[]
  feedback: Record<string, RecommendationFeedback>
  basis?: { fromBatchId: string; aligned: string[]; offTopic: string[] }
  model?: { provider: string; model: string }
}

export interface RecommendationMeta {
  id: string
  taskId: string
  roundId: string
  rankingSnapshotId: string
  createdAt: string
  topN: number
  orderedCount: number
  feedbackCount: number
  basis?: { fromBatchId: string; aligned: string[]; offTopic: string[] }
}

export interface RankJob {
  jobId: string
  rankingId?: string
  batchId?: string
  status: 'running' | 'done' | 'canceled' | 'failed'
  totalBatches: number
  doneBatches: number
  evaluated: number
  insufficient: number
  failed: number
  startedAt: string
  error?: string
}

export interface RankingListResult {
  jobs: RankJob[]
  rankings: RankingMeta[]
}

// ---- 纯哈希：SHA-256（避免依赖 node:crypto，Client 也可使用） -----------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

export function sha256Hex(input: string): string {
  const data = new TextEncoder().encode(input)
  const bitLen = data.length * 8
  const paddedLen = (((data.length + 9 + 63) >> 6) << 6)
  const buffer = new Uint8Array(paddedLen)
  buffer.set(data)
  buffer[data.length] = 0x80
  const view = new DataView(buffer.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000))
  view.setUint32(paddedLen - 4, bitLen >>> 0)

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ])
  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = hash
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25)
      const ch = (e! & f!) ^ (~e! & g!)
      const temp1 = (h! + S1 + ch + K[i]! + w[i]!) >>> 0
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22)
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!)
      const temp2 = (S0 + maj) >>> 0
      h = g; g = f; f = e
      e = (d! + temp1) >>> 0
      d = c; c = b; b = a
      a = (temp1 + temp2) >>> 0
    }
    hash[0] = (hash[0]! + a!) >>> 0
    hash[1] = (hash[1]! + b!) >>> 0
    hash[2] = (hash[2]! + c!) >>> 0
    hash[3] = (hash[3]! + d!) >>> 0
    hash[4] = (hash[4]! + e!) >>> 0
    hash[5] = (hash[5]! + f!) >>> 0
    hash[6] = (hash[6]! + g!) >>> 0
    hash[7] = (hash[7]! + h!) >>> 0
  }
  return [...hash].map((value) => value.toString(16).padStart(8, '0')).join('')
}

// ---- 文本与指纹 -------------------------------------------------------------

export function normalizeQuestion(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

/** 候选集有序 paperId 集合的 sha256（含 originalIndex，顺序敏感）。 */
export function candidateFingerprint(paperIds: readonly string[]): string {
  return sha256Hex(paperIds.map((id, index) => `${index}:${id}`).join('\n'))
}

export function textFingerprint(text: string): string {
  return sha256Hex(text ?? '')
}

export function fieldHash(field: string, text: string): string {
  return sha256Hex(`${field}\n${text ?? ''}`)
}

export function materialOf(
  paper: { title: string; abstract: string },
  fulltext?: string,
): { titleHash: string; abstractHash: string; fulltextHash?: string } {
  return {
    titleHash: fieldHash('title', paper.title),
    abstractHash: fieldHash('abstract', paper.abstract),
    ...(fulltext === undefined ? {} : { fulltextHash: fieldHash('fulltext', fulltext) }),
  }
}

export function reasonIsStale(
  card: Pick<ReasonCard, 'material'>,
  material: { titleHash: string; abstractHash: string; fulltextHash?: string },
): boolean {
  if (card.material.titleHash !== material.titleHash) return true
  if (card.material.abstractHash !== material.abstractHash) return true
  return card.material.fulltextHash !== material.fulltextHash
}

// ---- B01 输出校验与排序 ------------------------------------------------------

export interface RankingCandidate {
  paperId: string
}

export interface RankingOutputItem {
  paperId: string
  score: number
  verdict?: string
}

export interface RankingValidationResult {
  items: RankingOutputItem[]
  dropped: number
  missing: string[]
}

/** 校验模型输出：白名单 ID、去重保留首次、分数裁剪到 [0,100]、非法条目计入 dropped。 */
export function validateRankingOutput(
  candidates: readonly RankingCandidate[],
  raw: unknown,
): RankingValidationResult {
  if (raw === null || typeof raw !== 'object' || !Array.isArray((raw as { items?: unknown }).items)) {
    throw new Error('模型返回的排序结果格式无效：缺少 items 数组')
  }
  const allowed = new Set(candidates.map((candidate) => candidate.paperId))
  const seen = new Set<string>()
  const items: RankingOutputItem[] = []
  let dropped = 0
  for (const entry of (raw as { items: unknown[] }).items) {
    if (entry === null || typeof entry !== 'object') {
      dropped += 1
      continue
    }
    const row = entry as { paperId?: unknown; score?: unknown; verdict?: unknown }
    const paperId = typeof row.paperId === 'string' ? row.paperId : ''
    if (!allowed.has(paperId)) {
      dropped += 1
      continue
    }
    if (seen.has(paperId)) continue
    const score = typeof row.score === 'number' ? row.score : Number.NaN
    if (!Number.isFinite(score)) {
      dropped += 1
      continue
    }
    seen.add(paperId)
    const verdict = typeof row.verdict === 'string' && row.verdict.trim() !== ''
      ? row.verdict.trim().slice(0, 200)
      : undefined
    items.push({
      paperId,
      score: Math.min(100, Math.max(0, score)),
      ...(verdict === undefined ? {} : { verdict }),
    })
  }
  return {
    items,
    dropped,
    missing: candidates.map((candidate) => candidate.paperId).filter((id) => !seen.has(id)),
  }
}

/** 已评估按 score 降序、同分按 originalIndex 升序；信息不足 / 失败按 originalIndex 升序附后。 */
export function buildRankOrder(snapshot: Pick<RankingSnapshot, 'items'>): RankItem[] {
  const evaluated = snapshot.items
    .filter((item) => item.state === 'evaluated' && item.score !== null && Number.isFinite(item.score))
    .sort((a, b) => (b.score! - a.score!) || (a.originalIndex - b.originalIndex))
  const rest = snapshot.items
    .filter((item) => !(item.state === 'evaluated' && item.score !== null && Number.isFinite(item.score)))
    .sort((a, b) => a.originalIndex - b.originalIndex)
  return [...evaluated, ...rest]
}

/** 按排序快照重排当前筛选后的论文；快照外的论文保持原相对顺序末尾。 */
export function applyRankingSort(papers: readonly Paper[], snapshot: Pick<RankingSnapshot, 'items'>): Paper[] {
  const byId = new Map(papers.map((paper) => [paper.paperId, paper]))
  const used = new Set<string>()
  const out: Paper[] = []
  for (const item of buildRankOrder(snapshot)) {
    const paper = byId.get(item.paperId)
    if (paper === undefined || used.has(item.paperId)) continue
    used.add(item.paperId)
    out.push(paper)
  }
  for (const paper of papers) {
    if (used.has(paper.paperId)) continue
    used.add(paper.paperId)
    out.push(paper)
  }
  return out
}

// ---- B02 引文核对 -----------------------------------------------------------

/** NFKC + 连续空白折叠，同时保留规范化字符到原文下标的映射。 */
export function normalizeWithMap(text: string): { normalized: string; map: number[] } {
  let normalized = ''
  const map: number[] = []
  let inSpace = false
  for (let i = 0; i < text.length;) {
    const codePoint = text.codePointAt(i)!
    const char = String.fromCodePoint(codePoint)
    const width = char.length
    const normalizedChar = char.normalize('NFKC')
    if (/\s/u.test(normalizedChar)) {
      if (!inSpace) {
        normalized += ' '
        map.push(i)
        inSpace = true
      }
    } else {
      for (const unit of normalizedChar) {
        normalized += unit
        map.push(i)
      }
      inSpace = false
    }
    i += width
  }
  return { normalized, map }
}

export function verifyEvidence(text: string, quote: string): { offset: number; verified: boolean } {
  const trimmed = quote.trim()
  if (trimmed === '') return { offset: -1, verified: false }
  const target = normalizeWithMap(text)
  const needle = normalizeWithMap(trimmed).normalized.trim()
  if (needle === '') return { offset: -1, verified: false }
  const position = target.normalized.indexOf(needle)
  if (position < 0) return { offset: -1, verified: false }
  return { offset: target.map[position] ?? 0, verified: true }
}

// ---- B04 批次与顺序哈希 ------------------------------------------------------

export function buildBatchOrder(snapshot: Pick<RankingSnapshot, 'items'>, topN: number): string[] {
  const ids = buildRankOrder(snapshot).map((item) => item.paperId)
  const limited = Math.min(Math.max(1, Math.floor(topN)), Math.max(1, ids.length))
  // topN 仅用于标记前 N 篇为推荐，不截断已评估列表。
  void limited
  return ids
}

export function clampTopN(topN: number | undefined, count: number): number {
  const fallback = Math.min(20, Math.max(1, count))
  if (topN === undefined || !Number.isFinite(topN)) return Math.max(1, fallback)
  return Math.min(Math.max(1, Math.floor(topN)), Math.max(1, count))
}

export function orderHash(roundId: string, orderedPaperIds: readonly string[]): string {
  return sha256Hex(`${roundId}\n${orderedPaperIds.join(',')}`)
}

export function rankOrderIds(snapshot: Pick<RankingSnapshot, 'items'>): string[] {
  return buildRankOrder(snapshot).map((item) => item.paperId)
}

export function rankOrderHash(roundId: string, snapshot: Pick<RankingSnapshot, 'items'>): string {
  return orderHash(roundId, rankOrderIds(snapshot))
}

export function applyBatchOrder(papers: readonly Paper[], batch: Pick<RecommendationBatch, 'orderedPaperIds'>): Paper[] {
  const byId = new Map(papers.map((paper) => [paper.paperId, paper]))
  const out: Paper[] = []
  for (const id of batch.orderedPaperIds) {
    const paper = byId.get(id)
    if (paper !== undefined) out.push(paper)
  }
  return out
}

export function toRankingMeta(snapshot: RankingSnapshot): RankingMeta {
  return {
    id: snapshot.id,
    taskId: snapshot.taskId,
    roundId: snapshot.roundId,
    createdAt: snapshot.createdAt,
    question: snapshot.question,
    scope: snapshot.scope,
    requestedCount: snapshot.requestedCount,
    counts: snapshot.counts,
    model: snapshot.model,
  }
}

export function toRecommendationMeta(batch: RecommendationBatch): RecommendationMeta {
  return {
    id: batch.id,
    taskId: batch.taskId,
    roundId: batch.roundId,
    rankingSnapshotId: batch.rankingSnapshotId,
    createdAt: batch.createdAt,
    topN: batch.topN,
    orderedCount: batch.orderedPaperIds.length,
    feedbackCount: Object.keys(batch.feedback).length,
    ...(batch.basis === undefined ? {} : { basis: batch.basis }),
  }
}
