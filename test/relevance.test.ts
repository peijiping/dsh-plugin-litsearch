import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

import type { ConceptGroup, Paper } from '../src/search/types.ts'
import { computeRelevance, paperRelevance } from '../src/search/relevance.ts'

const sourceRoot = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { comparePapers } = await import('../src/search/identity.ts')
hook.deregister()

const concepts: ConceptGroup[] = [
  {
    id: 'c1',
    name: '六代机',
    role: 'core',
    terms: [
      { id: 't1', text: '六代机', lang: 'zh', kind: 'word', source: 'user', enabled: true },
      {
        id: 't2',
        text: 'sixth-generation fighter',
        lang: 'en',
        kind: 'fullName',
        source: 'ai',
        enabled: true,
      },
    ],
  },
  {
    id: 'c2',
    name: '隐身涂层',
    role: 'core',
    terms: [
      { id: 't3', text: '隐身涂层', lang: 'zh', kind: 'word', source: 'user', enabled: true },
      { id: 't4', text: 'stealth coating', lang: 'en', kind: 'word', source: 'ai', enabled: true },
    ],
  },
  {
    id: 'c3',
    name: '涂层成分',
    role: 'supplement',
    terms: [
      { id: 't5', text: '复合涂层', lang: 'zh', kind: 'word', source: 'ai', enabled: true },
      { id: 't6', text: 'coating composition', lang: 'en', kind: 'word', source: 'ai', enabled: true },
    ],
  },
]

function paper(title: string, abstract = ''): Paper {
  return {
    source: 'crossref',
    sourceId: title,
    ids: { doi: '', pmid: '', pmcid: '', arxivId: '' },
    title,
    authors: [],
    year: 2025,
    venue: '',
    doi: '',
    url: '',
    abstract,
    citedBy: null,
    openAccess: false,
    pdfUrl: '',
    type: 'journal-article',
    paperId: title,
    hitSources: [{ source: 'crossref', rank: 1 }],
    matchedQueries: ['b1'],
  }
}

test('命中两个核心概念组判为 high', () => {
  const result = computeRelevance(paper('Research on stealth coating of sixth-generation fighter'), concepts)
  assert.equal(result?.level, 'high')
  assert.ok(result?.matched.includes('六代机'))
  assert.ok(result?.matched.includes('隐身涂层'))
})

test('只命中一个核心概念组判为 medium', () => {
  const result = computeRelevance(paper('热防护层对颗粒复合红外隐身涂层发射率的影响分析'), concepts)
  assert.equal(result?.level, 'medium')
  assert.deepEqual(result?.matched, ['隐身涂层'])
})

test('只命中补充概念组判为 low', () => {
  const result = computeRelevance(paper('钛合金基材户外防腐复合涂层体系制备研究'), concepts)
  assert.equal(result?.level, 'low')
  assert.deepEqual(result?.matched, ['涂层成分'])
})

test('未命中任何概念组判为 low，空词表返回 undefined', () => {
  assert.equal(computeRelevance(paper('基层党组织战斗堡垒作用发挥机制研究'), concepts)?.level, 'low')
  assert.equal(computeRelevance(paper('任何标题'), []), undefined)
})

test('paperRelevance 优先使用已落盘结果，旧任务按方案词表现算', () => {
  const stored = paper('任意标题')
  stored.relevance = { level: 'high', score: 9, matched: ['x'] }
  assert.equal(paperRelevance({ plan: undefined }, stored)?.level, 'high')
  const old = paper('stealth coating')
  const computed = paperRelevance(
    {
      plan: {
        concepts,
      } as never,
    },
    old,
  )
  assert.equal(computed?.level, 'medium')
})

test('comparePapers 先按相关性分档，再比较 RRF', () => {
  const high = paper('high')
  high.relevance = { level: 'high', score: 6, matched: [] }
  high.hitSources = [{ source: 'crossref', rank: 30 }]
  const low = paper('low')
  low.relevance = { level: 'low', score: 0, matched: [] }
  low.hitSources = [{ source: 'crossref', rank: 1 }]
  assert.ok(comparePapers(high, low) < 0)
})
