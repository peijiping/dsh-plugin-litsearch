import test from 'node:test'
import assert from 'node:assert/strict'

import {
  adaptQuery,
  previewQuery,
  stripFieldTags,
  toArxivQuery,
  toPlainText,
} from '../src/search/query-adapter.ts'

test('perSource overrides apply only to their own source', () => {
  const block = {
    text: 'crispr [tiab]',
    perSource: { pubmed: 'CRISPR[Title] AND gene[tiab]' },
  }
  assert.equal(adaptQuery('pubmed', block), 'CRISPR[Title] AND gene[tiab]')
  assert.equal(adaptQuery('openalex', block), 'crispr')
})

test('blank overrides fall back to the main query', () => {
  const block = { text: 'graph learning', perSource: { arxiv: '   ' } }
  assert.equal(adaptQuery('arxiv', block), '(all:graph AND all:learning)')
})

test('field tags and wildcards are stripped for natural-language sources', () => {
  assert.equal(stripFieldTags('cancer* [tiab] AND "gene therapy"'), 'cancer AND "gene therapy"')
})

test('arxiv gets field prefixes while existing prefixes are preserved', () => {
  assert.equal(
    toArxivQuery('graph neural networks'),
    '(all:graph AND all:neural AND all:networks)',
  )
  assert.equal(toArxivQuery('graph AND network'), 'all:graph AND all:network')
  assert.equal(toArxivQuery('ti:attention'), 'ti:attention')
})

test('pubtator drops boolean operators', () => {
  assert.equal(toPlainText('crispr AND (gene OR editing) NOT cancer'), 'crispr (gene editing) cancer')
})

test('new sources rewrite boolean queries into short keyword queries', () => {
  const block = { text: 'diffusion model [tiab] AND "image synthesis"' }
  assert.equal(adaptQuery('doaj', block), 'diffusion model image synthesis')
  assert.equal(adaptQuery('openaire', block), 'diffusion model image synthesis')
  assert.equal(adaptQuery('crossref', block), 'diffusion model image synthesis')
  assert.equal(adaptQuery('openalex', block), 'diffusion model image synthesis')
  assert.equal(adaptQuery('openreview', block), 'diffusion model "image synthesis"')
})

test('complex OR/AND expressions are reduced to a few keywords without operators', () => {
  const block = {
    text: '("六代机" OR "第六代战斗机" OR "sixth-generation fighter") AND ("隐身涂层" OR "stealth coating") AND ("涂层成分" OR "coating composition")',
  }
  const crossref = adaptQuery('crossref', block)
  assert.doesNotMatch(crossref, /[()"]|\b(?:AND|OR|NOT)\b/u)
  assert.ok(crossref.includes('六代机') && crossref.includes('隐身涂层'))
  assert.ok(crossref.includes('sixth-generation fighter'))
})

test('openaire logical operators are capped below the upstream limit', () => {
  const block = {
    text: '("a" OR "b") AND ("c" OR "d") AND ("e" OR "f") AND ("g" OR "h") AND ("i" OR "j")',
  }
  const query = adaptQuery('openaire', block)
  const logical = query.match(/\b(?:AND|OR|NOT|ANDNOT)\b/gu) ?? []
  assert.ok(logical.length <= 4)
})

test('previewQuery 区分原样传递 / 明确改写 / 手工覆写与等价性', () => {
  const block = {
    text: 'llm[tiab] AND "clinical decision support"[tiab] NOT protocol[ti] OR test*',
    perSource: { pubmed: 'LLM[tiab]' },
  }
  const pubmed = previewQuery('pubmed', block)
  assert.equal(pubmed.mode, 'manual')
  assert.equal(pubmed.text, 'LLM[tiab]')
  assert.equal(pubmed.equivalent, false)
  assert.ok(pubmed.issues.includes('unverified'))

  const plain = { text: 'llm[tiab] AND "clinical decision support"[tiab] NOT test*' }
  const pubmedPlain = previewQuery('pubmed', plain)
  assert.equal(pubmedPlain.mode, 'passthrough')
  assert.equal(pubmedPlain.text, plain.text)
  assert.equal(pubmedPlain.equivalent, true)

  const epmc = previewQuery('europepmc', plain)
  assert.equal(epmc.mode, 'passthrough')
  assert.equal(epmc.equivalent, false)
  assert.ok(epmc.issues.includes('pubmedSyntax'))

  const openreview = previewQuery('openreview', plain)
  assert.equal(openreview.mode, 'rewrite')
  assert.equal(openreview.equivalent, false)
  assert.ok(openreview.issues.includes('fields'))
  assert.ok(openreview.issues.includes('wildcard'))
  assert.ok(openreview.issues.includes('boolean'))

  const openalex = previewQuery('openalex', plain)
  assert.equal(openalex.mode, 'rewrite')
  assert.equal(openalex.equivalent, false)
  assert.doesNotMatch(openalex.text, /\[tiab\]/)
  // 预览与实际适配使用同一份输出
  assert.equal(openalex.text, adaptQuery('openalex', plain))
  assert.equal(openreview.text, adaptQuery('openreview', plain))
})
