import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const sourceRoot = new URL('../src/', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.')) {
      if (specifier.endsWith('.js')) return next(specifier.slice(0, -3) + '.ts', context)
      if (!/\.[a-z]+$/iu.test(specifier)) return next(specifier + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { getSettings, setSettingsReader } = await import('../src/search/config.ts')
const { resetOaLookupCache } = await import('../src/search/oa-lookup.ts')
const { resolvePdf } = await import('../src/host/pdf/store.ts')
hooks.deregister()
import type { Paper } from '../src/search/types.ts'

function paper(): Paper {
  return {
    source: 'openalex',
    sourceId: 'w1',
    ids: { doi: '', pmid: '', pmcid: '', arxivId: '' },
    title: 'Fallback test',
    authors: ['Ada Lovelace'],
    year: 2024,
    venue: 'Journal',
    doi: '10.5555/fallback',
    url: 'https://doi.org/10.5555/fallback',
    abstract: '',
    citedBy: null,
    openAccess: true,
    pdfUrl: 'https://example.com/paper.pdf',
    type: 'journal-article',
    paperId: 'p1',
    hitSources: [{ source: 'openalex', rank: 1 }],
    matchedQueries: ['q1'],
  }
}

const PDF_BYTES = '%PDF-1.4\n1 0 obj << /Title (Fallback test) >> endobj\nstartxref\n0\n%%EOF\n'

function pdfResponse(): Response {
  return new Response(PDF_BYTES, {
    status: 200,
    headers: { 'content-type': 'application/pdf', 'content-length': String(PDF_BYTES.length) },
  })
}

test('D02 候选耗尽后补查一次：新增候选、URL 去重、渠道记录，不再首轮直接跳过', async (t) => {
  const oldSettings = getSettings()
  const oldFetch = globalThis.fetch
  resetOaLookupCache()
  setSettingsReader(() => ({
    ...oldSettings,
    enableOaLookup: true,
    contactEmail: 'tester@example.com',
    pdfRetryCount: 0,
    pdfTimeoutMs: 2000,
    requestTimeoutMs: 2000,
  }))
  const hits: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    hits.push(url)
    if (url === 'https://example.com/paper.pdf') return new Response('error', { status: 500 })
    if (url.startsWith('https://api.openalex.org/')) {
      return Response.json({
        best_oa_location: { is_oa: true, pdf_url: 'https://example.com/paper.pdf' },
        locations: [
          { is_oa: true, pdf_url: 'https://example.com/paper.pdf' },
          { is_oa: true, pdf_url: 'https://example.org/new.pdf' },
        ],
      })
    }
    if (url.includes('europepmc')) return Response.json({ resultList: { result: [] } })
    if (url.includes('openaire')) return Response.json({ results: [] })
    if (url.includes('unpaywall')) return Response.json({ oa_locations: [] })
    if (url === 'https://example.org/new.pdf') return pdfResponse()
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = oldFetch
    setSettingsReader(() => oldSettings)
    resetOaLookupCache()
  })

  const resolution = await resolvePdf(paper())
  assert.equal(resolution.ok, true, resolution.ok === false ? resolution.error : '')
  assert.equal(resolution.url, 'https://example.org/new.pdf')
  assert.ok(resolution.buffer !== undefined)
  assert.ok(resolution.lookup !== undefined)
  assert.equal(resolution.lookup.performed, true)
  assert.equal(resolution.lookup.skippedInitially, true)
  assert.equal(resolution.lookup.trigger, 'fallback-after-exhausted')
  assert.equal(resolution.lookup.addedCandidates, 1)
  assert.equal(resolution.lookup.dedupedUrls, 1)
  const lookupChannels = resolution.lookup.channels.map((channel) => channel.channel)
  assert.ok(lookupChannels.includes('openalex'))
  assert.ok(lookupChannels.includes('europepmc'))
  assert.ok(resolution.channels?.some((channel) => channel.channel === 'openalex' && channel.status === 'ok'))
  assert.ok(resolution.channels?.some((channel) => channel.channel === 'direct' && channel.status === 'error'))
  // 首轮直链 + 补查的新候选；相同 URL 不重复请求。
  assert.equal(hits.filter((url) => url === 'https://example.com/paper.pdf').length, 1)
  assert.equal(hits.filter((url) => url === 'https://example.org/new.pdf').length, 1)
})

test('D02 关闭 enableOaLookup：不请求任何反查端点，channels 仅含首轮', async (t) => {
  const oldSettings = getSettings()
  const oldFetch = globalThis.fetch
  resetOaLookupCache()
  setSettingsReader(() => ({
    ...oldSettings,
    enableOaLookup: false,
    pdfRetryCount: 0,
    pdfTimeoutMs: 2000,
    requestTimeoutMs: 2000,
  }))
  const hosts: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    hosts.push(new URL(url).hostname)
    return new Response('error', { status: 500 })
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = oldFetch
    setSettingsReader(() => oldSettings)
  })

  const resolution = await resolvePdf(paper())
  assert.equal(resolution.ok, false)
  assert.equal(resolution.lookup?.performed, false)
  assert.equal(resolution.lookup?.skippedInitially, false)
  assert.ok(resolution.channels !== undefined && resolution.channels.every((channel) => channel.channel === 'direct'))
  assert.equal(hosts.includes('api.openalex.org'), false)
  assert.equal(hosts.includes('api.unpaywall.org'), false)
})
