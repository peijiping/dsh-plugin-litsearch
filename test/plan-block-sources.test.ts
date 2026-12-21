import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const sourceRoot = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { blockSources, newEvidence } = await import('../src/host/tasks/page-evidence.ts')
hook.deregister()

const baseConditions = {
  queries: [
    { id: 'q1', name: '主式', text: 'sleep', enabled: true },
    { id: 'q2', name: '补式', text: 'memory', enabled: true, sources: ['pubmed'] as const },
    { id: 'q3', name: '停用', text: 'disabled', enabled: false },
  ],
  sources: ['pubmed' as const, 'openalex' as const],
  openAccessOnly: false,
  language: 'any' as const,
  sort: 'relevance' as const,
  pageSize: 20,
}

test('块级来源只对其生效块生成 run，未选来源零请求', () => {
  assert.deepEqual(blockSources(baseConditions.queries[0], baseConditions as never), ['pubmed', 'openalex'])
  assert.deepEqual(blockSources(baseConditions.queries[1], baseConditions as never), ['pubmed'])

  const evidence = newEvidence(baseConditions as never)
  assert.deepEqual(
    evidence.runs.map((run) => `${run.queryId}:${run.source}`),
    ['q1:pubmed', 'q1:openalex', 'q2:pubmed'],
  )
  // 块级来源限定为未选来源时取交集为空 → 不产生任何 run
  const none = newEvidence({
    ...baseConditions,
    queries: [{ id: 'q1', name: 'x', text: 'x', enabled: true, sources: ['openreview'] }],
  } as never)
  assert.equal(none.runs.length, 0)
})
