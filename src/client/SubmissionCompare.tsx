import { useEffect, useState, type ReactElement } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'

import { confirmedStudyKey } from '../search/submission'
import type { SubmissionComparison, SubmissionPaper, SubmissionRound, SubmissionSummary } from '../search/submission'
import type { SearchRound, ComparisonContext } from '../search/types'
import { compareSubmission, listSubmissions } from './api'
import { defaultSubmissionRounds, message, stack, submissionLabel } from './SubmissionDialog'
import { fieldStyle, roundLabel, SubmissionRounds, type RoundSelection } from './SubmissionRounds'
import { tpl, type Translate } from './locales'
import { useTaskListVersion } from './taskListStore'
import { ERROR, linkButtonStyle, statusStyle } from './styles'

type Category = 'added' | 'common' | 'missing' | 'versions' | 'needsFullText' | 'pending'
const categories: Category[] = ['added', 'common', 'missing', 'versions', 'needsFullText', 'pending']

export function SubmissionCompare({
  t, taskId, title, activeRound, initial, initialReport, initialCategory, onContext, onOpenPaper,
}: {
  t: Translate
  taskId: string
  title: string
  activeRound?: SearchRound
  initial?: SubmissionSummary
  initialReport?: SubmissionComparison
  onContext?(context: ComparisonContext | undefined): void
  initialCategory?: Category
  onOpenPaper?: (taskId: string, paperId: string, title: string) => void
}): ReactElement {
  const listVersion = useTaskListVersion()
  const [list, setList] = useState<SubmissionSummary[]>([])
  const [baseline, setBaseline] = useState(initial ? baselineKey(initial) : '')
  const [rounds, setRounds] = useState<RoundSelection[]>(() => initialReport ? initialReport.current.map(({ taskId, roundId, taskTitle, index }) => ({ taskId, roundId, taskTitle, index })) : defaultSubmissionRounds({ id: taskId, title, round: activeRound }))
  const [report, setReport] = useState<SubmissionComparison | null>(initialReport ?? null)
  const [category, setCategory] = useState<Category>(initialCategory ?? 'added')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const controller = new AbortController()
    void listSubmissions(controller.signal).then((entries) => {
      if (!controller.signal.aborted) setList(entries)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(message(failure))
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [listVersion])

  useEffect(() => {
    const entry = list.find((item) => baselineKey(item) === baseline) ??
      (initial && baselineKey(initial) === baseline ? initial : undefined)
    onContext?.(entry && rounds.length ? { mode: 'submission', projectId: entry.projectId, id: entry.id,
      rounds: rounds.map(({ taskId, roundId }) => ({ taskId, roundId })), category } : undefined)
  }, [baseline, rounds, category, list, initial, onContext])

  async function run(): Promise<void> {
    const entry = list.find((item) => baselineKey(item) === baseline)
    if (!entry) return
    setBusy(true)
    setError('')
    setReport(null)
    try {
      const next = await compareSubmission(entry.projectId, entry.id, rounds.map(({ taskId, roundId }) => ({ taskId, roundId })))
      setReport(next)
      setCategory(categories.find((key) => next[key].length > 0) ?? 'added')
    } catch (failure) {
      setError(message(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ls-work-tab ls-submission-compare" style={stack}>
      {loading && <div role="status">{t('submission.loading')}</div>}
      {!loading && list.length === 0 && !error && <div style={statusStyle}>{t('submission.empty')}</div>}
      {list.length > 0 && (
        <>
          <label className="ls-work-toolbar ls-submission-baseline" style={fieldStyle}>
            {t('submission.baseline')}
            <select value={baseline} disabled={busy} onChange={(event) => { setBaseline(event.target.value); setReport(null) }}>
              <option value="">{t('submission.pickBaseline')}</option>
              {list.map((entry) => <option key={baselineKey(entry)} value={baselineKey(entry)}>{submissionLabel(entry)}</option>)}
            </select>
          </label>
          <SubmissionRounds t={t} initialTaskId={taskId} initialRoundId={activeRound?.id} selected={rounds} locked={busy}
            onChange={(selection) => { setRounds(selection); setReport(null) }} />
          <Button className="ls-btn ls-btn-primary ls-submission-run" type="button" size="sm" disabled={busy || baseline === '' || rounds.length === 0} onClick={() => void run()}>{t('submission.runCompare')}</Button>
        </>
      )}
      {busy && <div role="status">{t('submission.loading')}</div>}
      {error && <div role="alert" style={{ color: ERROR }}>{error}</div>}
      {report && (
        <>
          <Strategy t={t} report={report} />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }} aria-label={t('submission.compare')}>
            {categories.map((key) => (
              <Button className={`ls-btn ls-btn-compact ${(category === key ? 'primary' : 'outline') === 'primary' ? 'ls-btn-primary' : 'ls-btn-ghost'}`} type="button" key={key} size="sm" aria-pressed={category === key}
                variant={category === key ? 'primary' : 'outline'} onClick={() => setCategory(key)}>
                {t('submission.diff.' + key)} · {report[key].length}
              </Button>
            ))}
          </div>
          <ResultRows t={t} report={report} category={category} onOpenPaper={onOpenPaper} />
        </>
      )}
    </section>
  )
}

function Strategy({ t, report }: { t: Translate; report: SubmissionComparison }): ReactElement {
  function strategy(round: SubmissionRound): string {
    const { queries, ...conditions } = round.conditions
    return JSON.stringify({ ...conditions, queries: queries.map(({ id: _id, ...query }) => query) })
  }
  const previous = report.previous.map(strategy).sort()
  const current = report.current.map(strategy).sort()
  const changed = previous.length !== current.length || previous.some((value, index) => value !== current[index])
  const runWarnings = new Set(['taskLimit', 'firstPageOnly', 'timeout', 'rateLimited', 'canceled', 'cursorExpired', 'duplicatePage', 'error', 'ready'])
  const coverage = report.current.flatMap((round) => {
    const bySource = round.sources.filter((source) => !source.ok || source.skipped).map((source) => ({
      source: source.id,
      detail: source.error || source.note || t('submission.incomplete'),
    }))
    const paging = round.runs.filter((run) => runWarnings.has(run.stopReason)).map((run) => ({
      source: run.source,
      detail: t('evidence.stop.' + run.stopReason),
    }))
    const entries = [...bySource, ...paging].map(({ source, detail }) => roundLabel(t, round) + ' · ' + t('source.' + source) + ' · ' + detail)
    if (round.status && round.status !== 'done' && entries.length === 0) entries.push(roundLabel(t, round) + ' · ' + t('task.status.' + round.status))
    return [...new Set(entries)]
  })
  return (
    <div className="ls-work-toolbar ls-submission-strategy" style={stack}>
      {coverage.length > 0 && (
        <div>
          <strong>{t('submission.coverage')}</strong>
          <ul style={{ marginBlock: 4, paddingInlineStart: 20 }}>
            {coverage.map((line, index) => <li key={index}>{line}</li>)}
          </ul>
        </div>
      )}
      <details open={changed}>
        <summary>{t(changed ? 'submission.strategyChanged' : 'submission.strategySame')}</summary>
        {([
          ['submission.baseline', report.previous],
          ['submission.current', report.current],
        ] as const).map(([label, rounds]) => (
          <div key={label} style={{ ...stack, gap: 4 }}>
            <strong>{t(label)}</strong>
            {rounds.map((round) => (
              <div key={round.taskId + ':' + round.roundId}>
                <div>{roundLabel(t, round)} · {round.conditions.yearFrom ?? '—'}–{round.conditions.yearTo ?? '—'} · {round.conditions.sources.map((source) => t('source.' + source)).join(', ')}</div>
                {round.conditions.queries.filter((query) => query.enabled).map((query) => <div key={query.id} style={statusStyle}>{query.text}</div>)}
                <details>
                  <summary>{t('submission.conditions')}</summary>
                  <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(round.conditions, null, 2)}</pre>
                </details>
              </div>
            ))}
          </div>
        ))}
      </details>
    </div>
  )
}

function ResultRows({ t, report, category, onOpenPaper }: {
  t: Translate
  report: SubmissionComparison
  category: Category
  onOpenPaper?: (taskId: string, paperId: string, title: string) => void
}): ReactElement {
  const entries = report[category]
  const priorStudies = new Map<string, SubmissionPaper[]>()
  for (const entry of [...report.common.map((pair) => pair.previous), ...report.missing]) {
    const key = confirmedStudyKey(entry.notes)
    if (!key) continue
    const known = priorStudies.get(key) ?? []
    known.push(entry)
    priorStudies.set(key, known)
  }
  if (entries.length === 0) return <div role="status">{t('submission.noDiff')}</div>
  return (
    <div aria-live="polite" style={stack}>
      {category === 'missing' && <div style={statusStyle}>{t('submission.keepMissing')}</div>}
      {category === 'pending' && <div style={statusStyle}>{t('submission.pendingHint')}</div>}
      {entries.map((value, index) => {
        const pairing = 'current' in value ? value : undefined
        const item = pairing?.current ?? value as SubmissionPaper
        const old = pairing?.previous
        const source = category === 'missing' ? report.previous : report.current
        const round = source.find((entry) => entry.taskId === item.taskId && entry.roundId === item.roundId)
        const study = confirmedStudyKey(item.notes)
        const related = category !== 'missing' && study ? (priorStudies.get(study) ?? [])
          .filter((entry) => entry !== old && entry.paper.paperId !== item.paper.paperId) : []
        return (
          <div className="ls-work-card ls-submission-diff" key={item.taskId + ':' + item.paper.paperId + ':' + index} style={{ display: 'grid', gap: 3 }}>
            {category !== 'missing' && round?.active && onOpenPaper ? (
              <button type="button" style={{ ...linkButtonStyle, justifySelf: 'start', textAlign: 'start' }}
                onClick={() => onOpenPaper(item.taskId, item.paper.paperId, item.paper.title)}>{item.paper.title}</button>
            ) : <strong>{item.paper.title}</strong>}
            <div style={statusStyle}>
              {round && roundLabel(t, round)} · {item.paper.hitSources.map((hit) => t('source.' + hit.source)).join(', ') || item.paper.doi || t('submission.unrecorded')}
            </div>
            {(old?.screening || (category === 'missing' && item.screening)) && (
              <div>{tpl(t('submission.priorDecision'), { state: t('screening.' + (old?.screening ?? item.screening)) })}</div>
            )}
            {old && category !== 'common' && <div>{t('submission.baseline')} · {old.paper.title} · {old.paper.arxivVersionId || old.paper.doi}</div>}
            {'basis' in value && <div>{t('submission.versionBasis')} · {String(value.basis)}</div>}
            {item.notes?.studyId && <div>{t('submission.studyId')} · {item.notes.studyId} · {item.notes.studyBasis || t('submission.pending')}</div>}
            {related.length > 0 && <div>{t('submission.priorStudy')} · {related.map((entry) => entry.paper.title).join(' · ')}</div>}
          </div>
        )
      })}
    </div>
  )
}

function baselineKey(entry: SubmissionSummary): string {
  return entry.projectId + '/' + entry.id
}
