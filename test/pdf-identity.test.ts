import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Paper, SearchTask } from '../src/search/types.ts'

const sourceRoot = new URL('../src/', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { extractPdfIdentity, matchPdfIdentity, normalizeDoi } = await import('../src/host/pdf/identity.ts')
const { TaskService } = await import('../src/host/tasks/service.ts')
const { TaskStore } = await import('../src/host/tasks/store.ts')
hooks.deregister()

function fakePdf(options: {
  title?: string
  author?: string
  doi?: string
  date?: string
  text?: string
  encrypted?: boolean
}): Buffer {
  const info = [
    options.title === undefined ? '' : `/Title (${options.title})`,
    options.author === undefined ? '' : `/Author (${options.author})`,
    options.doi === undefined ? '' : `/doi (${options.doi})`,
    options.date === undefined ? '' : `/CreationDate (${options.date})`,
  ]
    .filter((part) => part !== '')
    .join(' ')
  const stream =
    options.text === undefined
      ? ''
      : `2 0 obj << /Length 100 >>\nstream\nBT (${options.text}) Tj ET\nendstream\nendobj\n`
  const encrypt = options.encrypted === true ? '4 0 obj << /Filter /Standard >> endobj\n/Encrypt 4 0 R\n' : ''
  return Buffer.from(`%PDF-1.4\n1 0 obj << ${info} >> endobj\n${stream}${encrypt}%%EOF\n`, 'latin1')
}

const record = {
  title: 'Attention Is All You Need',
  doi: '10.5555/transformer',
  authors: ['Ashish Vaswani'],
  year: 2017,
}

test('D05 提取：Info 元数据 + 首页文本，DOI 规范化', () => {
  const extracted = extractPdfIdentity(
    fakePdf({
      title: 'Attention Is All You Need',
      author: 'Ashish Vaswani',
      doi: '10.5555/TRANSFORMER',
      date: 'D:20170612000000Z',
      text: 'Attention Is All You Need',
    }),
  )
  assert.equal(extracted.parse, 'ok')
  assert.equal(extracted.metaDoi, '10.5555/TRANSFORMER')
  assert.equal(extracted.metaTitle, 'Attention Is All You Need')
  assert.equal(extracted.metaYear, '2017')
  assert.match(extracted.page1TextSample ?? '', /Attention Is All You Need/u)
  assert.equal(normalizeDoi('https://doi.org/10.5555/Transformer'), '10.5555/transformer')
})

test('D05 匹配：正文 DOI 一致 → matched；不同 → conflict', () => {
  const same = matchPdfIdentity(
    extractPdfIdentity(fakePdf({ doi: '10.5555/transformer', text: 'Attention Is All You Need' })),
    record,
    '2026-01-01T00:00:00.000Z',
  )
  assert.equal(same.state, 'matched')
  assert.equal(same.decidedBy, 'auto')
  assert.ok(same.checks.some((check) => check.field === 'metaDoi' && check.matched))

  const other = matchPdfIdentity(
    extractPdfIdentity(fakePdf({ doi: '10.9999/other-paper', text: 'Something Else Entirely' })),
    record,
    '2026-01-01T00:00:00.000Z',
  )
  assert.equal(other.state, 'conflict')
  assert.ok(other.checks.some((check) => check.field === 'metaDoi' && !check.matched))
})

test('D05 匹配：无 DOI 时标题 + 作者/年份 → matched；缺佐证 → unverified；解析失败 → unknown', () => {
  const byTitle = matchPdfIdentity(
    extractPdfIdentity(
      fakePdf({
        title: 'Attention Is All You Need',
        author: 'Ashish Vaswani',
        date: 'D:20170612',
        text: 'Attention Is All You Need',
      }),
    ),
    record,
  )
  assert.equal(byTitle.state, 'matched')

  const noSupport = matchPdfIdentity(
    extractPdfIdentity(fakePdf({ title: 'Attention Is All You Need', text: 'Attention Is All You Need' })),
    { ...record, authors: [], year: null },
  )
  assert.equal(noSupport.state, 'unverified')

  const noText = matchPdfIdentity(extractPdfIdentity(fakePdf({ title: 'Attention Is All You Need' })), record)
  assert.equal(noText.state, 'unknown')

  const encrypted = matchPdfIdentity(
    extractPdfIdentity(fakePdf({ encrypted: true, text: 'Attention Is All You Need' })),
    record,
  )
  assert.equal(encrypted.state, 'unknown')
  assert.match(encrypted.note ?? '', /加密/u)
})

test('D05 旧任务兼容：仅有 pdfFile 时可按需提取证据并支持 稍后处理 / 确认 / 拒绝', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'litsearch-legacy-identity-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  let service: InstanceType<typeof TaskService> | undefined
  t.after(async () => {
    service?.dispose()
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(root, { recursive: true, force: true })
  })

  const pdfPath = join(root, 'transformer.pdf')
  await writeFile(
    pdfPath,
    fakePdf({
      title: record.title,
      author: record.authors[0],
      doi: record.doi,
      date: 'D:20170612',
      text: record.title,
    }),
  )
  const paper: Paper = {
    paperId: 'p1',
    title: record.title,
    authors: record.authors,
    year: record.year,
    venue: 'NeurIPS',
    doi: record.doi,
    url: '',
    pdfUrl: '',
    abstract: '',
    citationCount: null,
    openAccess: true,
    source: 'arxiv',
    sources: ['arxiv'],
    ids: { doi: record.doi, pmid: '', pmcid: '', arxivId: '' },
  }
  const now = new Date().toISOString()
  const task: SearchTask = {
    version: 3,
    id: 't-legacy-id',
    title: 'legacy',
    status: 'done',
    rev: 1,
    createdAt: now,
    updatedAt: now,
    request: { query: 'transformer', sources: ['arxiv'], limit: 10 },
    result: {
      query: 'transformer',
      total: 1,
      papers: [paper],
      sources: [],
    },
    stats: { perQuery: [], perSource: [], totalRaw: 1, totalDeduped: 1, deduplicated: 0 },
    groups: [],
    states: {
      p1: {
        paperId: 'p1',
        screening: 'unread',
        note: '',
        pdfStatus: 'downloaded',
        pdfFile: pdfPath,
        updatedAt: now,
      },
    },
  }
  const store = new TaskStore()
  await store.load({ retentionDays: 90, retentionCount: 120 })
  store.put(task)
  await store.save(task)
  service = new TaskService()

  // 1) 打开核对弹窗调用 paperDetail：按需提取本机证据供人工对照，但不自动确认。
  const detail = await service.paperDetail('t-legacy-id', 'p1')
  assert.equal(detail.state?.pdfEvidence?.file?.path, pdfPath)
  assert.equal(detail.state?.pdfEvidence?.identity?.state, 'unverified')
  assert.ok(detail.state?.pdfEvidence?.identity?.checks.some((c) => c.field === 'metaDoi' && c.matched))

  // 2) 稍后处理：不再报 400「没有已保存的 PDF 文件」，保持 saved-unverified。
  const later = await service.reviewPdfIdentity('t-legacy-id', 'p1', 'later')
  assert.equal(later.status.category, 'saved-unverified')
  assert.equal(later.state.pdfEvidence?.file?.path, pdfPath)

  // 3) 确认是这篇：升级为 verified-file。
  const confirmed = await service.reviewPdfIdentity('t-legacy-id', 'p1', 'confirm')
  assert.equal(confirmed.status.category, 'verified-file')
  assert.equal(confirmed.status.confirmed, true)

  // 4) 不是这篇：清理 pdfFile 并记为 identity-conflict。
  const rejected = await service.reviewPdfIdentity('t-legacy-id', 'p1', 'reject')
  assert.equal(rejected.state.pdfFile, undefined)
  assert.equal(rejected.state.pdfEvidence?.failure?.reason, 'identity-conflict')
})
