import { open, stat } from 'node:fs/promises'
import { basename } from 'node:path'

import { SearchError } from '../../search/errors.js'
import type { SubmissionMaterial, SubmissionPaper, SubmissionRound } from '../../search/submission.js'
import type { Paper, PaperState, SearchRound, SearchTask } from '../../search/types.js'
import { hasPdfTrailer, looksLikePdf } from '../pdf/guard.js'
import { readRoundSearchResults, resolvePaperId } from './paper-groups.js'
import { applyRisImports, risBatchSummary } from './ris-imports.js'
import { savedRoundPapers } from './round-results.js'
import { activeRoundOf, cloneRound, hasRoundResults } from './rounds.js'
import { applySupplements } from './supplements.js'
import { materialHash } from './submission-store.js'

type MainFile = { path: string; sha256?: string }
export interface Capture {
  round: SubmissionRound
  papers: SubmissionPaper[]
  mainFiles: Map<string, MainFile>
}

/** Older task files can have a saved result without a round timeline. */
function legacyResult(task: SearchTask): SearchRound | undefined {
  if (task.rounds.length || !['done', 'partial', 'error', 'canceled'].includes(task.status) ||
      (!task.result.fetchedAt && task.result.papers.length === 0)) return undefined
  return {
    id: 'legacy',
    index: 0,
    origin: task.origin,
    createdAt: task.createdAt,
    finishedAt: task.result.fetchedAt ?? task.updatedAt,
    status: task.status,
    conditions: task.conditions,
    hasResults: true,
  }
}

export function listSubmissionRounds(task: SearchTask): SearchRound[] {
  const legacy = legacyResult(task)
  if (legacy) return [structuredClone(legacy)]
  const activeId = activeRoundOf(task)?.id
  return task.rounds.map((round) => {
    const summary = cloneRound(round)
    if (round.id === activeId && round.finishedAt) summary.hasResults = true
    return summary
  })
}

export function captureSubmissionRound(task: SearchTask, roundId: string): Capture {
  const round = task.rounds.find((entry) => entry.id === roundId) ?? (roundId === 'legacy' ? legacyResult(task) : undefined)
  if (!round) throw new SearchError('not_found', '检索轮次已不存在')
  const active = round.id === 'legacy' || activeRoundOf(task)?.id === round.id
  if (!round.finishedAt || (!active && !hasRoundResults(round))) {
    throw new SearchError('conflict', '请选择已结束且保留结果的检索轮次')
  }
  const members = round.id === 'legacy' ? task.result.papers : savedRoundPapers(task, round)
  const expected = round.resultSnapshot?.paperIds ?? round.evidence?.savedPaperIds ?? []
  const ids = new Set(members.map((paper) => paper.paperId))
  if (!active && expected.some((id) => !ids.has(id))) {
    throw new SearchError('conflict', '该轮次保留的题录不完整')
  }
  const nextRound = task.rounds.find((entry) => entry.index > round.index)
  const cutoff = nextRound?.createdAt ?? round.finishedAt
  const batches = (task.risImports ?? []).filter((batch) => !nextRound || batch.importedAt <= cutoff)
  let projection = task.result
  if (!active || nextRound) {
    const detached: SearchTask = {
      ...task,
      result: { papers: members, sources: [] },
      states: { ...task.states },
      stats: { ...task.stats },
      risImports: batches,
    }
    if (!active && !round.resultSnapshot) {
      applySupplements(detached, members, (task.supplements ?? []).filter((item) => item.supplement && item.supplement.addedAt <= cutoff))
    } else {
      applyRisImports(detached)
    }
    projection = detached.result
  }
  const mainFiles = new Map<string, MainFile>()
  const locations = roundPositions(round)

  return {
    round: summarizeRound(task, round, active, batches.map(risBatchSummary)),
    papers: projection.papers.map((paper) => {
      const currentId = resolvePaperId(task, paper.paperId)
      const state = task.states[paper.paperId] ?? task.states[currentId]
      const key = JSON.stringify([task.id, paper.paperId])
      const materials: SubmissionMaterial[] = (state?.reportMaterials ?? []).map((material) => ({
        key: key + ':' + material.role + ':' + material.sha256,
        name: material.name,
        role: material.role,
        token: material.sha256,
      }))
      const pdfFile = state?.pdfFile
      if (pdfFile && (state.pdfStatus === 'downloaded' || state.pdfStatus === 'missing')) {
        const mainKey = key + ':main'
        mainFiles.set(mainKey, { path: pdfFile, sha256: state.pdfMaterial?.path === pdfFile ? state.pdfMaterial.sha256 : undefined })
        materials.unshift({ key: mainKey, name: basename(pdfFile), role: 'main' })
      }
      const aliases = task.paperAliases?.filter((alias) => alias.to === paper.paperId && Number(alias.sinceRound.slice(1)) <= round.index)
        .map((alias) => alias.from) ?? []
      for (const [from, to] of Object.entries(projection.risAliases ?? {})) {
        if (to === paper.paperId) aliases.push(from)
      }
      const positions = locations.get(paper.paperId) ?? aliases.flatMap((alias) => locations.get(alias) ?? [])
      return capturePaper(paper, task.id, round.id, state, aliases, materials, positions)
    }),
    mainFiles,
  }
}

function summarizeRound(task: SearchTask, round: SearchRound, active: boolean, risBatches: SubmissionRound['risBatches']): SubmissionRound {
  const sources = active ? task.result.sources : round.resultSnapshot?.sources ?? readRoundSearchResults(task, round).sources
  return structuredClone({
    taskId: task.id,
    taskTitle: task.title,
    rev: task.rev,
    active,
    index: round.index,
    roundId: round.id,
    finishedAt: round.finishedAt,
    status: round.status,
    conditions: round.conditions,
    sources,
    risBatches,
    runs: (round.evidence?.runs ?? []).map((run) => ({
      queryId: run.queryId,
      source: run.source,
      adaptedQuery: run.adaptedQuery,
      adaptation: run.adaptation,
      stopReason: run.progress.stopReason,
      pages: run.pages.map((page) => ({
        pageNo: page.pageNo,
        returned: page.committed?.returned ?? null,
        kept: page.committed?.kept ?? 0,
        requests: page.attempts.flatMap((attempt) => attempt.requests),
      })),
    })),
  })
}

function roundPositions(round: SearchRound): Map<string, SubmissionPaper['positions']> {
  const byRecord = new Map<string, SubmissionPaper['positions']>()
  for (const run of round.evidence?.runs ?? []) {
    for (const page of run.pages) {
      for (const hit of page.committed?.hits ?? []) {
        if (hit.status !== 'kept') continue
        const positions = byRecord.get(hit.recordId) ?? []
        positions.push({ source: run.source, queryId: run.queryId, pageNo: page.pageNo, position: hit.position, recordId: hit.recordId })
        byRecord.set(hit.recordId, positions)
      }
    }
  }
  return new Map(round.evidence?.groups.map((group) => [group.paperId, group.members.flatMap((member) => byRecord.get(member) ?? [])]))
}

function capturePaper(paper: Paper, taskId: string, roundId: string, state: PaperState | undefined, aliases: string[], materials: SubmissionMaterial[], positions: SubmissionPaper['positions']): SubmissionPaper {
  const { paperId, ids, doi, title, authors, year, venue, source, sourceId, type, url, arxivVersionId, hitSources, matchedQueries, supplement, risBatchIds } = paper
  const zotero = (state?.zoteroTransfers ?? []).filter((entry) => entry.parent.status === 'done').map((entry) => ({
    target: entry.targetName,
    library: entry.library,
    collectionKey: entry.collection === 'done' ? entry.collectionKey : undefined,
    itemKey: entry.parent.key,
    attachmentKeys: [...new Set([...Object.values(entry.attachments ?? {}), entry.attachment]
      .flatMap((attachment) => attachment.status === 'done' && attachment.key ? [attachment.key] : []))],
  }))
  if (zotero.length === 0 && state?.zoteroCollection && (state.zoteroStatus === 'synced' || state.zoteroStatus === 'partial')) {
    zotero.push({ target: state.zoteroCollection, library: undefined, collectionKey: undefined, itemKey: undefined, attachmentKeys: [] })
  }
  return structuredClone({
    paper: { paperId, ids, doi, title, authors, year, venue, source, sourceId, type, url, arxivVersionId, hitSources, matchedQueries, supplement, risBatchIds },
    taskId, roundId, aliases, screening: state?.screening, pdfStatus: state?.pdfStatus, notes: state?.submissionNotes,
    materials, zotero, positions,
  })
}

function fileToken(info: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')
}

export async function inspectMainFile(file: MainFile, limit: number): Promise<string | undefined> {
  const info = await stat(file.path).catch(() => undefined)
  return info?.isFile() && info.size > 0 && info.size <= limit ? fileToken(info) : undefined
}

export async function readMainFile(file: MainFile, token: string, limit: number): Promise<Buffer> {
  const changed = () => new SearchError('conflict', `附件「${basename(file.path)}」已被移动、替换或不再是有效 PDF，请重新预览`)
  const handle = await open(file.path, 'r').catch(() => { throw changed() })
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit || info.size <= 0 || fileToken(info) !== token) throw changed()
    const bytes = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== info.size || fileToken(await handle.stat()) !== token ||
        !looksLikePdf(bytes.subarray(0, 1024)) || !hasPdfTrailer(bytes.subarray(-2048)) ||
        (file.sha256 !== undefined && materialHash(bytes) !== file.sha256)) throw changed()
    return bytes
  } finally {
    await handle.close()
  }
}
