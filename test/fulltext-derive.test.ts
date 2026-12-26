import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildMissingReport,
  deriveFullTextStatus,
  missingGroupOf,
  refreshMissingReport,
  stableLandingUrl,
  summarizeFullText,
} from '../src/search/fulltext.ts'
import type { Paper, PaperState } from '../src/search/types.ts'

function paper(id: string, overrides: Partial<Paper> = {}): Paper {
  return {
    source: 'openalex',
    sourceId: id,
    ids: { doi: '', pmid: '', pmcid: '', arxivId: '' },
    title: `Paper ${id}`,
    authors: ['Ada Lovelace'],
    year: 2024,
    venue: 'Journal',
    doi: '',
    url: '',
    abstract: '',
    citedBy: null,
    openAccess: true,
    pdfUrl: '',
    type: 'journal-article',
    paperId: id,
    hitSources: [{ source: 'openalex', rank: 1 }],
    matchedQueries: ['q1'],
    ...overrides,
  }
}

function state(overrides: Partial<PaperState>): PaperState {
  return {
    paperId: 'x',
    rev: 0,
    screening: 'unread',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

const matchedState = (id: string): PaperState =>
  state({
    paperId: id,
    pdfStatus: 'downloaded',
    pdfFile: `/tmp/${id}.pdf`,
    pdfEvidence: {
      file: {
        path: `/tmp/${id}.pdf`,
        savedAt: '2026-01-01T00:00:00.000Z',
        exists: true,
        checkedAt: '2026-01-02T00:00:00.000Z',
        format: 'pdf',
      },
      identity: {
        state: 'matched',
        checks: [],
        decidedAt: '2026-01-02T00:00:00.000Z',
        decidedBy: 'auto',
      },
    },
  })

test('D01 优先级：核实文件 / 已读网页 / 未核实 / 权限 / 失败 / 候选 / 无', () => {
  const p = paper('p1', { doi: '10.1/x', pdfUrl: 'https://example.org/p.pdf' })

  const verified = deriveFullTextStatus(p, matchedState('p1'))
  assert.equal(verified.category, 'verified-file')
  assert.equal(verified.confirmed, true)
  assert.equal(verified.missing, false)
  assert.equal(verified.missingGroup, null)

  const web = deriveFullTextStatus(p, state({
    paperId: 'p1',
    pdfEvidence: { web: { provider: 'pmc', readAt: '2026-01-03T00:00:00.000Z', verified: true } },
  }))
  assert.equal(web.category, 'web-verified')
  assert.equal(web.confirmed, true)

  const legacyDownloaded = deriveFullTextStatus(p, state({ paperId: 'p1', pdfStatus: 'downloaded', pdfFile: '/x.pdf' }))
  assert.equal(legacyDownloaded.category, 'saved-unverified')
  assert.equal(legacyDownloaded.confirmed, false)
  assert.equal(legacyDownloaded.missingGroup, 'identityReview')
  assert.equal(missingGroupOf(legacyDownloaded), 'identityReview')

  const unknown = deriveFullTextStatus(p, state({
    paperId: 'p1',
    pdfStatus: 'downloaded',
    pdfFile: '/x.pdf',
    pdfEvidence: {
      file: { path: '/x.pdf', savedAt: 'now', exists: true, format: 'pdf' },
      identity: { state: 'unknown', checks: [], decidedAt: 'now', decidedBy: 'auto' },
    },
  }))
  assert.equal(unknown.category, 'saved-unverified')

  const paywalled = deriveFullTextStatus(paper('p2'), state({
    paperId: 'p2',
    pdfEvidence: {
      failure: { reason: 'paywalled', detail: '需订阅', at: 'now', attempts: [], channels: [] },
    },
  }))
  assert.equal(paywalled.category, 'needs-permission')
  assert.equal(paywalled.retryable, false)
  assert.equal(paywalled.missingGroup, 'needsPermission')

  const failed = deriveFullTextStatus(paper('p3'), state({
    paperId: 'p3',
    pdfEvidence: {
      failure: { reason: 'failed', detail: '超时', at: 'now', attempts: [], channels: [] },
    },
  }))
  assert.equal(failed.category, 'failed')
  assert.equal(failed.retryable, true)
  assert.equal(failed.missingGroup, 'temporaryFailure')

  const notPdf = deriveFullTextStatus(paper('p4'), state({
    paperId: 'p4',
    pdfEvidence: {
      failure: { reason: 'not-pdf', detail: 'HTML', at: 'now', attempts: [], channels: [] },
    },
  }))
  assert.equal(notPdf.category, 'none')
  assert.equal(notPdf.retryable, false)
  assert.equal(notPdf.missingGroup, 'notFound')

  const noCandidate = deriveFullTextStatus(paper('p4b', { doi: '10.1/no-oa' }), state({
    paperId: 'p4b',
    pdfEvidence: {
      failure: { reason: 'no-candidate', detail: '无开放获取', at: 'now', attempts: [], channels: [] },
    },
  }))
  assert.equal(noCandidate.category, 'none')
  assert.equal(noCandidate.retryable, false)
  assert.equal(noCandidate.missingGroup, 'notFound')

  const untouched = deriveFullTextStatus(paper('p5', { ids: { doi: '', pmid: '', pmcid: '123', arxivId: '' } }))
  assert.equal(untouched.category, 'candidate')
  assert.equal(untouched.missingGroup, 'notAttempted')

  const legacyHtml = deriveFullTextStatus(paper('p6'), state({ paperId: 'p6', pdfStatus: 'html-only' }))
  assert.equal(legacyHtml.category, 'candidate')
  assert.equal(legacyHtml.missingGroup, 'webOnly')

  const none = deriveFullTextStatus(paper('p7'))
  assert.equal(none.category, 'none')
  assert.equal(none.missingGroup, 'notFound')
})

test('D01 覆盖率：七类互斥、合计等于 total，只有已核实进入分子', () => {
  const papers = [
    paper('a', { doi: '10.1/a' }),
    paper('b', { doi: '10.1/b' }),
    paper('c', { doi: '10.1/c' }),
    paper('d', { doi: '10.1/d' }),
  ]
  const states = {
    a: matchedState('a'),
    b: state({
      paperId: 'b',
      pdfEvidence: { web: { provider: 'europepmc', readAt: '2026-01-04T00:00:00.000Z', verified: true } },
    }),
    c: state({ paperId: 'c', pdfStatus: 'paywalled' }),
  }
  const summary = summarizeFullText(papers, states)
  assert.equal(summary.total, 4)
  assert.equal(Object.values(summary.categories).reduce((a, b) => a + b, 0), 4)
  assert.equal(summary.confirmed.file, 1)
  assert.equal(summary.confirmed.web, 1)
  assert.equal(summary.confirmed.union, 2)
  assert.equal(summary.confirmed.rate, 0.5)
  assert.equal(summary.missing, 2)
  assert.equal(summary.categories.candidate, 1)
  assert.equal(summary.categories['needs-permission'], 1)
  assert.equal(summary.lastCheckedAt, '2026-01-04T00:00:00.000Z')
  const empty = summarizeFullText([], {})
  assert.equal(empty.confirmed.rate, null)
})

test('D01 稳定落地页过滤签名参数并回退 DOI / PMC / arXiv', () => {
  assert.equal(
    stableLandingUrl(paper('p', { doi: '10.1/x', url: 'https://example.org/a?token=secret' })),
    'https://doi.org/10.1/x',
  )
  assert.equal(
    stableLandingUrl(paper('p', { url: 'https://example.org/a?token=secret', ids: { doi: '', pmid: '', pmcid: '123', arxivId: '' } })),
    'https://pmc.ncbi.nlm.nih.gov/articles/PMC123/',
  )
  assert.equal(
    stableLandingUrl(paper('p', { url: 'https://example.org/a?token=secret', ids: { doi: '', pmid: '', pmcid: '', arxivId: '2401.1' } })),
    'https://arxiv.org/abs/2401.1',
  )
  assert.equal(stableLandingUrl(paper('p', { url: 'https://example.org/article' })), 'https://example.org/article')
  assert.equal(stableLandingUrl(paper('p', { url: 'https://example.org/a?key=abc' })), undefined)
})

test('D09 报告：分母冻结，已补齐项移出待办并记录 resolutions，丢失后回到待办', () => {
  const papers = [paper('a', { doi: '10.1/a' }), paper('b', { doi: '10.1/b' }), paper('c')]
  const states = {
    a: matchedState('a'),
    b: state({ paperId: 'b', pdfStatus: 'failed' }),
  }
  const report = buildMissingReport({
    id: 'mr1',
    taskId: 't1',
    roundId: 'r1',
    scope: 'batch',
    batchId: 'db1',
    createdAt: '2026-01-01T00:00:00.000Z',
    paperIds: ['a', 'b', 'c'],
    papers,
    states,
  })
  assert.equal(report.denominator, 3)
  assert.equal(report.confirmedAtCreation, 1)
  assert.equal(report.groups.temporaryFailure.length, 1)
  assert.equal(report.groups.notFound.length, 1)

  // 补齐 b：待办减少、记录补齐时间
  const fixedStates = {
    ...states,
    b: state({ paperId: 'b', pdfEvidence: { web: { provider: 'pmc', readAt: '2026-01-05T00:00:00.000Z', verified: true } } }),
  }
  const refreshed = refreshMissingReport(report, papers, fixedStates)
  const pending = Object.values(refreshed.groups).reduce((sum, items) => sum + items.length, 0)
  assert.equal(pending, 1)
  assert.ok(refreshed.resolutions.b !== undefined)
  // 原快照不改写
  assert.equal(report.groups.temporaryFailure.length, 1)

  // 补齐后又丢失：回到待办
  const lost = refreshMissingReport(report, papers, { ...states, b: state({ paperId: 'b', pdfStatus: 'missing' }) })
  const back = Object.values(lost.groups).reduce((sum, items) => sum + items.length, 0)
  assert.equal(back, 2)
  assert.equal(lost.resolutions.b, undefined)
})
