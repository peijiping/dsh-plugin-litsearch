import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

const root = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { adviseRuns, adviceLines, buildCoverageCapability } = await import('../src/search/coverage.ts')
const { completenessLines, summarizeSearch } = await import('../src/search/completeness.ts')
const { SOURCE_IDS } = await import('../src/search/types.ts')
hook.deregister()

const NOW = Date.parse('2026-06-01T00:00:00.000Z')

function capability(overrides: { preview?: boolean; keyConfigured?: boolean; cooldown?: Record<string, string | number> } = {}) {
  return buildCoverageCapability({
    providers: SOURCE_IDS.map((id) => ({
      id,
      pageable: ['pubmed', 'europepmc', 'openalex', 'crossref'].includes(id),
    })),
    keyConfigured: { googlescholar: overrides.keyConfigured ?? false },
    cooldownUntil: overrides.cooldown ?? {},
    now: NOW,
    task: overrides.preview === true ? { collectionMode: 'preview', collectionLimit: 100, pageBudget: 20 } : { collectionMode: 'continuous', collectionLimit: 500, pageBudget: 100 },
  })
}

test('buildCoverageCapability marks actual pagination, key missing, preview selection and cooldown', () => {
  const summary = capability({
    preview: true,
    cooldown: { openalex: new Date(NOW + 60_000).toISOString() },
  })
  const byId = new Map(summary.sources.map((source) => [source.id, source]))
  assert.equal(summary.task.collectionMode, 'preview')
  assert.equal(summary.task.pageBudget, 20)

  assert.equal(byId.get('pubmed')!.pageableNow, true)
  assert.equal(byId.get('pubmed')!.limitOrigin, 'selection')
  assert.match(byId.get('pubmed')!.limitNote!, /首页试搜/)

  // 声明仅首页 / 未实现 searchPage 的来源，首要限制来自 provider，不归咎于用户选择。
  assert.equal(byId.get('arxiv')!.pageableNow, false)
  assert.equal(byId.get('arxiv')!.limitOrigin, 'provider')
  assert.match(byId.get('arxiv')!.limitNote!, /未接入续页/)

  // 缺必需 Key 为 config 限制（优先级最高）。
  assert.equal(byId.get('googlescholar')!.available, false)
  assert.equal(byId.get('googlescholar')!.limitOrigin, 'config')
  assert.match(byId.get('googlescholar')!.limitNote!, /SerpAPI Key/)

  // 冷却时间在连续收集模式下体现为 runtime；预览时 selection 优先但补充冷却说明。
  const continuous = capability({ cooldown: { openalex: new Date(NOW + 60_000).toISOString() } })
  const openalex = continuous.sources.find((source) => source.id === 'openalex')!
  assert.equal(openalex.limitOrigin, 'runtime')
  assert.ok(openalex.cooldownUntil !== undefined)
  assert.match(openalex.limitNote!, /冷却|限流/)
  const previewOpenalex = byId.get('openalex')!
  assert.equal(previewOpenalex.limitOrigin, 'selection')
  assert.match(previewOpenalex.limitNote!, /限流冷却/)
})

test('adviseRuns: exhausted -> externalLookup without continue; firstPageOnly -> plugin limit; rateLimited cooldown', () => {
  const base = {
    observed: 10, returned: 10, kept: 10, invalid: 0, filtered: 0, pages: 2, capability: 'pageable' as const, warnings: [], complete: true,
  }
  const summary = {
    runs: [
      { ...base, queryId: 'q1', source: 'pubmed', reportedTotal: null, stopReason: 'exhausted' as const, complete: true },
      { ...base, queryId: 'q1', source: 'crossref', reportedTotal: 500, stopReason: 'firstPageOnly' as const, capability: 'firstPageOnly' as const, complete: false },
      {
        ...base, queryId: 'q1', source: 'openalex', reportedTotal: 500, pages: 1,
        stopReason: 'rateLimited' as const, retryAfter: new Date(NOW + 120_000).toISOString(), complete: false,
      },
    ],
  }
  const advices = adviseRuns(summary, NOW)
  const bySource = new Map(advices.map((advice) => [advice.detail.split('（')[0], advice]))

  const pubmed = bySource.get('PubMed')!
  assert.equal(pubmed.action, 'externalLookup')
  assert.notEqual(pubmed.action, 'continue')
  assert.match(pubmed.detail, /来源未报告总命中/)

  const crossref = bySource.get('Crossref')!
  assert.equal(crossref.action, 'externalLookup')
  assert.match(crossref.detail, /限制来自插件/)
  assert.match(crossref.label, /补查/)

  const openalex = bySource.get('OpenAlex')!
  assert.equal(openalex.action, 'retryAfter')
  assert.ok(openalex.retryAfter !== undefined)
  assert.match(openalex.label, /冷却后重试/)

  // 冷却时间过后变为继续。
  const later = adviseRuns(summary, NOW + 180_000).find((advice) => advice.detail.includes('OpenAlex'))!
  assert.equal(later.action, 'continue')

  const lines = adviceLines(advices)
  assert.ok(lines.some((line) => line.includes('externalLookup')))
  assert.ok(lines.some((line) => line.includes('retryAfter')))
})

test('adviseRuns covers pageBudget, taskLimit, ready, timeout, cursorExpired, duplicatePage, canceled', () => {
  const base = {
    observed: 5, returned: 5, kept: 5, invalid: 0, filtered: 0, pages: 1,
    capability: 'pageable' as const, warnings: [], complete: false, queryId: 'q', source: 'pubmed', reportedTotal: 50,
  }
  const stop = (stopReason: string) => adviseRuns({ runs: [{ ...base, stopReason: stopReason as never }] }, NOW)[0]!
  assert.equal(stop('pageBudget').action, 'adjustLimit')
  assert.equal(stop('taskLimit').action, 'adjustLimit')
  assert.equal(stop('ready').action, 'continue')
  assert.equal(stop('ready').targetPageNo, 2)
  assert.equal(stop('timeout').action, 'continue')
  const firstPageFail = adviseRuns({ runs: [{ ...base, pages: 0, stopReason: 'error' as never }] }, NOW)[0]!
  assert.equal(firstPageFail.action, 'changeQuery')
  assert.equal(stop('cursorExpired').action, 'changeQuery')
  assert.equal(stop('duplicatePage').action, 'changeQuery')
  assert.equal(stop('apiLimit').action, 'changeQuery')
  assert.equal(stop('canceled').action, 'continue')
})

test('reportedTotal null stays unknown and state stays incomplete', () => {
  const evidence = {
    taskMaxPapers: 100,
    mergePolicyVersion: 1,
    runs: [
      {
        queryId: 'q1', source: 'pubmed', conditionFingerprint: 'x', pageSize: 10, rankBasis: 'upstream',
        capability: 'pageable', adaptedQuery: 'q', adaptation: [],
        progress: { lastCommittedPage: 1, next: null, stopReason: 'exhausted' },
        pages: [{
          pageNo: 1, input: null,
          attempts: [{ startedAt: 't', requests: [], outcome: 'committed' }],
          committed: {
            at: 't', reportedTotal: null, returned: 10, normalized: 10, kept: 10, observedEntries: 10,
            contentFingerprint: 'fp', next: null,
            hits: Array.from({ length: 10 }, (_, i) => ({ position: i + 1, sourceRank: i + 1, status: 'kept', recordId: `r${i}`, rank: i + 1 })),
          },
        }],
      },
      {
        queryId: 'q1', source: 'openalex', conditionFingerprint: 'y', pageSize: 10, rankBasis: 'upstream',
        capability: 'firstPageOnly', adaptedQuery: 'q', adaptation: [],
        progress: { lastCommittedPage: 1, next: null, stopReason: 'firstPageOnly' },
        pages: [{
          pageNo: 1, input: null,
          attempts: [{ startedAt: 't', requests: [], outcome: 'committed' }],
          committed: {
            at: 't', reportedTotal: 42, returned: 10, normalized: 10, kept: 10, observedEntries: 10,
            contentFingerprint: 'fp2', next: null,
            hits: Array.from({ length: 10 }, (_, i) => ({ position: i + 1, sourceRank: i + 1, status: 'kept', recordId: `s${i}`, rank: i + 1 })),
          },
        }],
      },
    ],
    groups: [], reviews: [], savedPaperIds: [],
    counts: { merged: 20, afterMergeFilter: 20, savedFromSearch: 20 },
  }
  const summary = summarizeSearch(evidence as never, capability())
  assert.equal(summary.state, 'incomplete')
  assert.equal(summary.runs[0]!.reportedTotal, null)
  assert.equal(summary.runs[0]!.advice?.action, 'externalLookup')
  assert.equal(summary.runs[1]!.advice?.action, 'externalLookup')
  const text = completenessLines(summary).join('\n')
  assert.match(text, /来源报告总命中 未知/)
  assert.doesNotMatch(text, /来源报告总命中 0/)
  assert.match(text, /尚未确认取全/)
  assert.equal(summary.capability?.task.collectionMode, 'continuous')
})
