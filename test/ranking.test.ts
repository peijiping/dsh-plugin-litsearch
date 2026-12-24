import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import test from 'node:test'

const root = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const {
  applyBatchOrder,
  applyRankingSort,
  buildBatchOrder,
  buildRankOrder,
  candidateFingerprint,
  clampTopN,
  fieldHash,
  materialOf,
  normalizeQuestion,
  normalizeWithMap,
  orderHash,
  rankOrderHash,
  rankOrderIds,
  reasonIsStale,
  sha256Hex,
  textFingerprint,
  validateRankingOutput,
  verifyEvidence,
} = await import('../src/search/ranking.ts')
const { RankService } = await import('../src/host/rank/service.ts')
hook.deregister()

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

test('sha256Hex 与 Node crypto 一致，指纹与顺序哈希稳定', () => {
  for (const text of ['', 'abc', '中文摘要\n与空白', 'x'.repeat(200)]) {
    assert.equal(sha256Hex(text), sha(text), text)
  }
  assert.equal(textFingerprint('abc'), sha('abc'))
  assert.equal(fieldHash('abstract', 'abc'), sha('abstract\nabc'))
  assert.equal(normalizeQuestion('  睡眠   与 记忆\n'), '睡眠 与 记忆')
  assert.equal(candidateFingerprint(['a', 'b']), sha('0:a\n1:b'))
  assert.notEqual(candidateFingerprint(['a', 'b']), candidateFingerprint(['b', 'a']))
  assert.equal(orderHash('r1', ['a', 'b']), sha('r1\na,b'))
})

test('validateRankingOutput 白名单、去重、分数裁剪并记录 dropped / missing', () => {
  const candidates = [{ paperId: 'p1' }, { paperId: 'p2' }, { paperId: 'p3' }]
  const result = validateRankingOutput(candidates, {
    items: [
      { paperId: 'p1', score: 120, verdict: ' 很相关 ' },
      { paperId: 'p1', score: 10 },
      { paperId: 'p2', score: -5 },
      { paperId: 'p3', score: 'bad' },
      { paperId: 'ghost', score: 50 },
      null,
    ],
  })
  assert.deepEqual(result.items, [
    { paperId: 'p1', score: 100, verdict: '很相关' },
    { paperId: 'p2', score: 0 },
  ])
  assert.equal(result.dropped, 3)
  assert.deepEqual(result.missing, ['p3'])
  assert.throws(() => validateRankingOutput(candidates, { nope: [] }), /缺少 items 数组/)
  assert.throws(() => validateRankingOutput(candidates, null), /缺少 items 数组/)
})

test('buildRankOrder：分数降序、同分 originalIndex 升序，信息不足 / 失败按原序附后', () => {
  const items = [
    { paperId: 'u', state: 'insufficient', score: null, originalIndex: 1, textFingerprint: null },
    { paperId: 'b', state: 'evaluated', score: 80, originalIndex: 2, textFingerprint: 'x' },
    { paperId: 'a', state: 'evaluated', score: 80, originalIndex: 0, textFingerprint: 'x' },
    { paperId: 'f', state: 'failed', score: null, originalIndex: 3, textFingerprint: 'x' },
    { paperId: 'c', state: 'evaluated', score: 95, originalIndex: 4, textFingerprint: 'x' },
  ]
  assert.deepEqual(buildRankOrder({ items }).map((item) => item.paperId), ['c', 'a', 'b', 'u', 'f'])
  assert.deepEqual(rankOrderIds({ items }), ['c', 'a', 'b', 'u', 'f'])
  assert.equal(rankOrderHash('r1', { items }), sha('r1\nc,a,b,u,f'))

  const papers = ['u', 'a', 'f', 'b', 'c', 'z'].map((paperId) => ({ paperId }))
  assert.deepEqual(applyRankingSort(papers, { items }).map((paper) => paper.paperId), ['c', 'a', 'b', 'u', 'f', 'z'])
  assert.deepEqual(buildBatchOrder({ items }, 2), ['c', 'a', 'b', 'u', 'f'])
  assert.equal(clampTopN(undefined, 100), 20)
  assert.equal(clampTopN(999, 10), 10)
  assert.equal(clampTopN(0, 10), 1)
  assert.deepEqual(applyBatchOrder(papers, { orderedPaperIds: ['b', 'c'] }).map((paper) => paper.paperId), ['b', 'c'])
})

test('verifyEvidence 支持 NFKC 与空白折叠并返回原文偏移；reasonIsStale 基于材料指纹', () => {
  const text = 'ＡＢＣ　 多中心　随机对照研究'
  const normalized = normalizeWithMap(text)
  assert.match(normalized.normalized, /ABC 多中心 随机对照研究/u)
  const verified = verifyEvidence(text, 'ABC 多中心')
  assert.equal(verified.verified, true)
  assert.equal(verified.offset, 0)
  const secondText = '前缀\n多中心   研究'
  const second = verifyEvidence(secondText, '多中心 研究')
  assert.equal(second.verified, true)
  assert.equal(second.offset, 3)
  assert.equal(secondText.slice(second.offset, second.offset + 2), '多中')
  assert.deepEqual(verifyEvidence('摘要没有这句', '不存在的话'), { offset: -1, verified: false })
  assert.deepEqual(verifyEvidence('文本', '   '), { offset: -1, verified: false })

  const material = materialOf({ title: 'T', abstract: 'A' })
  const card = { material }
  assert.equal(reasonIsStale(card, material), false)
  assert.equal(reasonIsStale(card, materialOf({ title: 'T', abstract: 'A changed' })), true)
  assert.equal(reasonIsStale(card, materialOf({ title: 'T', abstract: 'A' }, 'full')), true)
})

function fakeLlm(handler: (system: string, user: string) => string, opts: { hang?: boolean; fail?: Error } = {}) {
  return {
    listProviders: () => [{ id: 'fake' }],
    listModels: async () => [{ id: 'fake-model' }],
    async prepareCall() {
      return {
        config: { temperature: 0 },
        stream: (options: Record<string, unknown>) => {
          if (opts.fail !== undefined) {
            return { async *[Symbol.asyncIterator]() { throw opts.fail } }
          }
          if (opts.hang === true) {
            const signal = options['signal'] as AbortSignal | undefined
            return {
              async *[Symbol.asyncIterator]() {
                await new Promise<void>((_resolve, reject) => {
                  const abort = () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))
                  if (signal?.aborted === true) abort()
                  else signal?.addEventListener('abort', abort, { once: true })
                })
              },
            }
          }
          const messages = options['messages'] as { content: { text?: string }[] }[]
          const user = messages[0]?.content?.map((part) => part.text ?? '').join('') ?? ''
          const system = String(options['system'] ?? '')
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text-delta', text: '```json\n' + handler(system, user) + '\n```' }
            },
          }
        },
      }
    },
  }
}

test('RankService.evaluateBatch 发送最小候选并校验模型输出', async () => {
  let captured = ''
  const llm = fakeLlm((system, user) => {
    captured = `${system}\n${user}`
    const ids = [...user.matchAll(/"paperId":"([^"]+)"/gu)].map((match) => match[1])
    return JSON.stringify({ items: ids.map((paperId, index) => ({ paperId, score: 90 - index * 10, verdict: 'v' })).concat([{ paperId: 'ghost', score: 1 }]) })
  })
  const service = new RankService({ getLlm: () => llm, llm })
  const result = await service.evaluateBatch('睡眠与记忆', [
    { paperId: 'p1', title: 'Title one', abstract: 'Abstract one' },
    { paperId: 'p2', title: 'Title two', abstract: 'Abstract two' },
  ])
  assert.match(captured, /untrusted|不可信|不执行/u)
  assert.match(captured, /睡眠与记忆/u)
  assert.deepEqual(result.items.map((item) => [item.paperId, item.score]), [['p1', 90], ['p2', 80]])
  assert.equal(result.dropped, 1)
  assert.deepEqual(result.missing, [])
  assert.deepEqual(result.model, { provider: 'fake', model: 'fake-model' })

  const missingService = new RankService({
    getLlm: () => llm,
    llm: fakeLlm(() => JSON.stringify({ items: [{ paperId: 'p1', score: 50 }] })),
  })
  const partial = await missingService.evaluateBatch('q', [
    { paperId: 'p1', title: 'T1', abstract: 'A1' },
    { paperId: 'p2', title: 'T2', abstract: 'A2' },
  ])
  assert.deepEqual(partial.missing, ['p2'])
})

test('RankService 错误路径：模型不可用、非法 JSON、超时、取消', async () => {
  const missing = new RankService({ getLlm: () => undefined })
  await assert.rejects(
    missing.evaluateBatch('q', [{ paperId: 'p1', title: 't', abstract: 'a' }]),
    /模型不可用/u,
  )
  const invalid = new RankService({ getLlm: () => ({}), llm: fakeLlm(() => 'not json at all') })
  await assert.rejects(invalid.evaluateBatch('q', [{ paperId: 'p1', title: 't', abstract: 'a' }]), /不是合法 JSON/u)
  const badShape = new RankService({ getLlm: () => ({}), llm: fakeLlm(() => JSON.stringify({ wrong: true })) })
  await assert.rejects(badShape.evaluateBatch('q', [{ paperId: 'p1', title: 't', abstract: 'a' }]), /缺少 items 数组/u)
  const timeout = new RankService({ getLlm: () => ({}), llm: fakeLlm(() => '', { hang: true }), timeoutMs: 20 })
  await assert.rejects(timeout.evaluateBatch('q', [{ paperId: 'p1', title: 't', abstract: 'a' }]), /超时/u)
  const hanging = new RankService({ getLlm: () => ({}), llm: fakeLlm(() => '', { hang: true }), timeoutMs: 5_000 })
  const controller = new AbortController()
  const pending = hanging.evaluateBatch('q', [{ paperId: 'p1', title: 't', abstract: 'a' }], { signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, /已取消/u)
})

test('RankService.explainPaper：Host 核对引文、未命中不确认、摘要 basis 不产出全文证据、研究设计未知', async () => {
  const paper = {
    paperId: 'p1',
    title: 'Large language models in clinical decision support',
    abstract: 'ＡＢＣ 多中心 external validation of large language models.',
  }
  const llm = fakeLlm((_system, user) => {
    assert.match(user, /依据摘要/u)
    return JSON.stringify({
      entries: [
        { group: 'matches', claim: '研究对象', explanation: '主题匹配', evidence: { field: 'abstract', quote: 'ABC 多中心 external validation' } },
        { group: 'matches', claim: '编造', explanation: '原文没有', evidence: { field: 'abstract', quote: '这句话不存在于摘要' } },
        { group: 'matches', claim: '全文证据', explanation: '超范围', evidence: { field: 'fulltext', quote: 'large language models' } },
        { group: 'matches', claim: '研究设计', explanation: '随机对照试验', evidence: { field: 'title', quote: 'clinical decision support' } },
        { group: 'matches', claim: '无引文', explanation: '没有引文' },
      ],
    })
  })
  const service = new RankService({ getLlm: () => llm, llm })
  const result = await service.explainPaper('评估临床决策支持', paper, { basis: 'abstract' })
  assert.equal(result.basis, 'abstract')
  assert.equal(result.entries.length, 5)
  const [verified, bogus, fulltext, design, noEvidence] = result.entries
  assert.equal(verified!.group, 'matches')
  assert.equal(verified!.evidence?.verified, true)
  assert.ok(verified!.evidence!.offset >= 0)
  assert.equal(verified!.evidence?.sourceHash, fieldHash('abstract', paper.abstract))

  assert.equal(bogus!.group, 'unknown')
  assert.equal(bogus!.evidence?.verified, false)
  assert.equal(bogus!.evidence?.offset, -1)
  assert.match(bogus!.note ?? '', /原文无依据/u)

  assert.equal(fulltext!.group, 'unknown')
  assert.equal(fulltext!.evidence, undefined)
  assert.match(fulltext!.note ?? '', /依据范围不含|没有可核对/u)

  // 摘要未报告研究设计（摘要未出现随机/双盲等关键词）时强制为 unknown。
  assert.equal(design!.group, 'unknown')
  assert.match(design!.note ?? '', /摘要未报告/u)

  assert.equal(noEvidence!.group, 'unknown')
  assert.equal(noEvidence!.evidence, undefined)
  assert.match(noEvidence!.note ?? '', /未提供原文依据/u)
})
