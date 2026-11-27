import { normalizeTitle, PAPER_ID_FIELDS } from '../../search/identity.js'
import { matchesIdentifier, parseIdentifier } from '../../search/lookup.js'
import type { SubmissionComparison, SubmissionPaper, SubmissionPreview } from '../../search/submission.js'

type Paper = SubmissionPaper['paper']

const preprint = (paper: Paper) => paper.source === 'arxiv' || /preprint|posted-content/iu.test(paper.type)
const published = (paper: Paper) => /journal.article|proceedings.article/iu.test(paper.type)
const identifier = (paper: Paper, field: keyof Paper['ids']) =>
  (paper.ids[field] || (field === 'doi' ? paper.doi : '')).toLowerCase()

function compatible(left: Paper, right: Paper): boolean {
  if (left.arxivVersionId && right.arxivVersionId && left.arxivVersionId !== right.arxivVersionId) return false
  if ((preprint(left) && published(right)) || (preprint(right) && published(left))) return false
  return PAPER_ID_FIELDS.every((field) => {
    const a = identifier(left, field)
    const b = identifier(right, field)
    return !a || !b || a === b
  })
}

function identityKeys(entry: SubmissionPaper, strong: boolean): string[] {
  const { paper } = entry
  const keys = [paper.paperId, ...entry.aliases].map((id) => 'id:' + id)
  if (!strong) return keys
  for (const field of PAPER_ID_FIELDS) {
    const value = identifier(paper, field)
    if (value) keys.push(field + ':' + value)
  }
  return keys
}

function indexEntries(entries: SubmissionPaper[], keys: (entry: SubmissionPaper) => string[]): Map<string, SubmissionPaper[]> {
  const index = new Map<string, SubmissionPaper[]>()
  for (const entry of entries) {
    for (const key of new Set(keys(entry))) {
      const matches = index.get(key)
      if (matches) matches.push(entry)
      else index.set(key, [entry])
    }
  }
  return index
}

function candidates(index: Map<string, SubmissionPaper[]>, keys: string[]): SubmissionPaper[] {
  return [...new Set(keys.flatMap((key) => index.get(key) ?? []))]
}

/** Keep every occurrence in the frozen record; count compatible report identities once. */
export function distinctSubmissionPapers(papers: SubmissionPaper[]): SubmissionPaper[] {
  const groups: { members: SubmissionPaper[]; representative: SubmissionPaper }[] = []
  const index = new Map<string, Set<number>>()
  for (const entry of papers) {
    const keys = identityKeys(entry, true)
    const choices = new Set(keys.flatMap((key) => [...(index.get(key) ?? [])]))
    const matches = [...choices].filter((index) =>
      groups[index].members.every((old) => compatible(old.paper, entry.paper)))
    const target = matches.length === 1 ? matches[0] : groups.length
    if (target === groups.length) groups.push({ members: [entry], representative: entry })
    else {
      const group = groups[target]
      group.members.push(entry)
      const old = group.representative
      const preferred = old.screening === 'included' ? old : entry
      const combinedIds = { ...preferred.paper.ids }
      for (const field of PAPER_ID_FIELDS) combinedIds[field] ||= identifier(old.paper, field) || identifier(entry.paper, field)
      group.representative = {
        ...preferred,
        paper: { ...preferred.paper, ids: combinedIds, arxivVersionId: old.paper.arxivVersionId ?? entry.paper.arxivVersionId },
        notes: preferred.notes ?? old.notes ?? entry.notes,
        aliases: [...new Set([...old.aliases, ...entry.aliases, old.paper.paperId, entry.paper.paperId])],
        materials: [...old.materials, ...entry.materials],
        pdfStatus: [old.pdfStatus, entry.pdfStatus].includes('html-only') ? 'html-only' : preferred.pdfStatus,
      }
    }
    for (const key of keys) {
      const locations = index.get(key) ?? new Set<number>()
      locations.add(target)
      index.set(key, locations)
    }
  }
  return groups.map(({ representative }) => representative)
}

export function compareSubmission(previous: SubmissionPreview, current: SubmissionPreview): SubmissionComparison {
  const before = distinctSubmissionPapers(previous.papers)
  const after = distinctSubmissionPapers(current.papers)
  const matched = new Map<SubmissionPaper, SubmissionPaper>()
  const used = new Set<SubmissionPaper>()
  const pending: SubmissionComparison['pending'] = []

  for (const strong of [false, true]) {
    const index = indexEntries(before.filter((entry) => !used.has(entry)), (entry) => identityKeys(entry, strong))
    const proposed = new Map<SubmissionPaper, SubmissionPaper>()
    const incoming = new Map<SubmissionPaper, number>()
    for (const entry of after) {
      if (matched.has(entry)) continue
      const matches = candidates(index, identityKeys(entry, strong)).filter((old) => compatible(old.paper, entry.paper))
      if (matches.length !== 1) {
        if (strong) for (const old of matches) pending.push({ current: entry, previous: old })
        continue
      }
      proposed.set(entry, matches[0])
      incoming.set(matches[0], (incoming.get(matches[0]) ?? 0) + 1)
    }
    for (const [entry, old] of proposed) {
      if (incoming.get(old) === 1) {
        matched.set(entry, old)
        used.add(old)
      } else if (strong) {
        pending.push({ current: entry, previous: old })
      }
    }
  }

  const versionIndex = indexEntries(before, (entry) => {
    const paper = entry.paper
    const keys = identityKeys(entry, true)
    if (paper.arxivVersionId) keys.push('arxiv:' + paper.arxivVersionId)
    const title = normalizeTitle(paper.title)
    if (title) keys.push('title:' + title)
    return keys
  })
  const versions: SubmissionComparison['versions'] = []
  for (const entry of after) {
    const paper = entry.paper
    const notes = entry.notes
    if (notes?.versionOf) {
      const oldId = parseIdentifier(notes.versionOf)
      const key = oldId.kind !== 'arxiv' ? oldId.kind + ':' + oldId.id
        : (/v[1-9]\d*$/u.test(oldId.id) ? 'arxiv:' : 'arxivId:') + oldId.id
      const explicit = candidates(versionIndex, [key]).filter((old) => matchesIdentifier(old.paper, oldId))
      const targets = explicit.filter((old) => old !== matched.get(entry))
      if (targets.length === 1 && notes.versionBasis) {
        versions.push({ current: entry, previous: targets[0], basis: notes.versionBasis })
        continue
      }
      for (const old of targets) pending.push({ current: entry, previous: old })
    }
    const sameReport = matched.get(entry)
    if (sameReport && notes?.versionBasis && hasNewCorrection(sameReport, entry)) {
      versions.push({ current: entry, previous: sameReport, basis: notes.versionBasis })
      continue
    }
    const title = normalizeTitle(paper.title)
    const near = candidates(versionIndex, [
      ...(paper.ids.arxivId ? ['arxivId:' + paper.ids.arxivId.toLowerCase()] : []),
      ...(title ? ['title:' + title] : []),
    ]).filter((old) => !compatible(old.paper, paper))
    const priorArxiv = near.filter((old) => newerArxiv(old.paper, paper))
    if (priorArxiv.length === 1) {
      const old = priorArxiv[0]
      versions.push({ current: entry, previous: old, basis: old.paper.arxivVersionId + ' → ' + paper.arxivVersionId })
      continue
    }
    for (const old of near) {
      if (!pending.some((pair) => pair.current === entry && pair.previous === old)) pending.push({ current: entry, previous: old })
    }
  }
  const versionEntries = new Set(versions.map((version) => version.current))
  return {
    current: current.rounds,
    previous: previous.rounds,
    added: after.filter((entry) => !matched.has(entry) && !versionEntries.has(entry)),
    common: [...matched].map(([entry, old]) => ({ current: entry, previous: old })),
    missing: before.filter((entry) => !used.has(entry)),
    versions,
    pending,
    needsFullText: after.filter((entry) => entry.screening !== 'excluded' && entry.pdfStatus !== 'html-only' &&
      !entry.materials.some((material) => material.role === 'main' && material.token !== undefined && !material.missing)),
  }
}

function hasNewCorrection(old: SubmissionPaper, current: SubmissionPaper): boolean {
  const archived = new Set(old.materials.filter((file) => file.role === 'correction').map((file) => file.sha256))
  return current.materials.some((file) => file.role === 'correction' && file.token && !archived.has(file.token))
}

function newerArxiv(old: Paper, current: Paper): boolean {
  if (!current.ids.arxivId || current.ids.arxivId !== old.ids.arxivId) return false
  const prior = /v([1-9]\d*)$/u.exec(old.arxivVersionId ?? '')?.[1]
  const later = /v([1-9]\d*)$/u.exec(current.arxivVersionId ?? '')?.[1]
  return prior !== undefined && later !== undefined && Number(later) > Number(prior)
}
