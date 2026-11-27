import type { Paper, PdfStatus, RisImportBatchSummary, Screening, SourceStatus, TaskConditions, TaskStatus } from './types.js'
import type { SourceRun } from './evidence.js'

export const SUBMISSION_MATERIAL_ROLES = ['main', 'supplement', 'correction'] as const
export type SubmissionMaterialRole = typeof SUBMISSION_MATERIAL_ROLES[number]

export function confirmedStudyKey(notes?: ReportNotes): string | undefined {
  return notes?.studyBasis?.trim() ? notes.studyId?.trim().normalize('NFKC').toLowerCase() || undefined : undefined
}

export interface ReportMaterial {
  name: string
  role: SubmissionMaterialRole
  sha256: string
}

export interface ReportNotes {
  screeningReason?: string
  readVersion?: string
  studyId?: string
  studyBasis?: string
  versionOf?: string
  versionBasis?: string
}

export interface SubmissionRoundRef {
  taskId: string
  roundId: string
}

export interface SubmissionRound extends SubmissionRoundRef {
  taskTitle: string
  rev: number
  active: boolean
  index: number
  finishedAt?: string
  status?: TaskStatus
  conditions: TaskConditions
  sources: SourceStatus[]
  runs: {
    queryId: string
    source: SourceRun['source']
    adaptedQuery: string
    adaptation: SourceRun['adaptation']
    stopReason: SourceRun['progress']['stopReason']
    pages: { pageNo: number; returned: number | null; kept: number; requests: SourceRun['pages'][number]['attempts'][number]['requests'] }[]
  }[]
  risBatches: RisImportBatchSummary[]
}

export interface SubmissionPaper {
  paper: Pick<Paper, 'paperId' | 'ids' | 'doi' | 'title' | 'authors' | 'year' | 'venue' | 'source' | 'sourceId' | 'type' | 'url' | 'arxivVersionId' | 'hitSources' | 'matchedQueries' | 'supplement' | 'risBatchIds'>
  taskId: string
  roundId: string
  aliases: string[]
  positions: { source: SourceRun['source']; queryId: string; pageNo: number; position: number; recordId: string }[]
  screening?: Screening
  pdfStatus?: PdfStatus
  notes?: ReportNotes
  zotero: { target: string; library?: string; collectionKey?: string; itemKey?: string; attachmentKeys: string[] }[]
  materials: SubmissionMaterial[]
}

export interface SubmissionMaterial {
  key: string
  name: string
  role: SubmissionMaterialRole
  /** Preview token. Changes when the live file's signature changes. */
  token?: string
  /** Present in a saved submission. */
  sha256?: string
  path?: string
  missing?: boolean
}

export interface SubmissionPreview {
  rounds: SubmissionRound[]
  papers: SubmissionPaper[]
}

export interface SubmissionSummary {
  id: string
  projectId: string
  projectTitle: string
  name: string
  savedAt: string
  paperCount: number
  materialCount: number
}

export interface SubmissionSnapshot extends SubmissionPreview, SubmissionSummary {
  formatVersion: 1
}

export interface SaveSubmission {
  id: string
  projectId: string
  name: string
  rounds: (SubmissionRoundRef & { rev: number })[]
  materials: { key: string; token: string }[]
}

export interface SubmissionMatch {
  current: SubmissionPaper
  previous: SubmissionPaper
}

export interface SubmissionComparison {
  current: SubmissionRound[]
  previous: SubmissionRound[]
  added: SubmissionPaper[]
  common: SubmissionMatch[]
  missing: SubmissionPaper[]
  versions: (SubmissionMatch & { basis: string })[]
  pending: SubmissionMatch[]
  needsFullText: SubmissionPaper[]
}
