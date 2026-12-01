import { useEffect, useState, type ReactElement } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TaskDetail, RisImportBatchSummary } from '../search/types'
import { reproductionChecks } from '../search/completeness'
import { collectTask, cancelTask, fetchSearchReport, listRisBatches } from './api'
import { tpl, type Translate } from './locales'

export function SearchCoverage({ detail, active, t, onChange }: { detail: TaskDetail; active: boolean; t: Translate; onChange(): void }): ReactElement {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [report, setReport] = useState<string | null>(null)
  const [batches, setBatches] = useState<RisImportBatchSummary[]>([])
  const round = detail.rounds.find((r) => r.id === detail.activeRoundId)
  const c = detail.completeness
  useEffect(() => {
    if (!detail.conditions.reproduction) return
    const controller = new AbortController()
    void listRisBatches(detail.id, controller.signal).then(setBatches).catch((e: unknown) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    })
    return () => controller.abort()
  }, [detail.id, detail.rev, !!detail.conditions.reproduction])
  async function act(action: 'collect' | 'cancel' | 'report') {
    setBusy(true); setError('')
    try {
      if (action === 'report') setReport(await fetchSearchReport(detail.id, detail.activeRoundId))
      else {
        await (action === 'collect' ? collectTask(detail.id) : cancelTask(detail.id))
        onChange()
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  const resumable = !!c && (c.saved < c.afterMergeFilter || c.runs.some((r) => ['ready', 'pageBudget', 'taskLimit', 'error', 'timeout', 'canceled', 'rateLimited'].includes(r.stopReason)))
  const limitReached = !!c && c.saved >= (detail.conditions.collectionLimit ?? c.limit ?? Infinity)
  const saveReport = () => {
    if (report === null) return
    const url = URL.createObjectURL(new Blob([report], { type: 'text/markdown;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = detail.id + '-' + (detail.activeRoundId ?? 'draft') + '-search.md'; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return <section style={{ border: '1px solid var(--ls-line)', borderRadius: 8, padding: 10, margin: '8px 0', fontSize: 12, minWidth: 0, flexShrink: 0, maxHeight: '40vh', overflowY: 'auto' }}>
    <strong>{t('coverage.title')} · {t('coverage.' + (c?.state ?? 'unknown'))}</strong>
    <p>{tpl(t('coverage.counts'), { observed: c?.observed ?? 0, filtered: c?.filtered ?? 0, invalid: c?.invalid ?? 0, kept: c?.kept ?? 0, merged: c?.merged ?? 0, after: c?.afterMergeFilter ?? 0, saved: c?.saved ?? 0 })}</p>
    <p>{t('coverage.scope')}</p>
    {!!c?.runs.length && <details><summary>{t('coverage.sources')}</summary><div style={{ overflowX: 'auto' }}><table style={{ width: '100%', fontSize: 11, textAlign: 'left', borderCollapse: 'collapse' }}>
      <thead><tr>{['source', 'total', 'observed', 'kept', 'state'].map((key) => <th key={key} style={{ padding: 4 }}>{t('coverage.' + key)}</th>)}</tr></thead>
      <tbody>{c.runs.map((r) => <tr key={r.source + r.queryId}>
        <td style={{ padding: 4 }}>{t('source.' + r.source)} · {detail.rounds.find((x) => x.id === detail.activeRoundId)?.conditions.queries.find((q) => q.id === r.queryId)?.name || r.queryId}</td>
        <td>{r.reportedTotal ?? t('coverage.unknownNumber')}</td><td>{r.observed}</td><td>{r.kept}</td>
        <td>{t('evidence.stop.' + r.stopReason)}{r.warnings.length > 0 && <div style={{ color: 'var(--ls-warn)' }}>{r.warnings.map((w) => w === 'reportedTotalChanged' ? t('coverage.totalChanged') : w).join(' · ')}</div>}</td>
      </tr>)}</tbody>
    </table></div></details>}
    {c?.limit != null && <p>{tpl(t('coverage.limit'), { n: c.limit })}</p>}
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      {active ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void act('cancel')}>{t('coverage.pause')}</Button> : resumable && <Button type="button" size="sm" variant="outline" disabled={busy || limitReached} title={limitReached ? t('coverage.raiseLimit') : undefined} onClick={() => void act('collect')}>{t(limitReached ? 'coverage.raiseLimit' : 'coverage.continue')}</Button>}
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void act('report')}>{t('coverage.report')}</Button>
    </div>
    {(round?.conditions ?? detail.conditions).reproduction && <details style={{ marginTop: 8 }}>
      <summary>{t('research.comparison')}</summary>
      <p>{t('research.compareHelp')}</p>
      {reproductionChecks(round?.conditions ?? detail.conditions, batches, round?.startedAt ?? round?.createdAt).map((row, i) => <div key={i} style={{ padding: '4px 0', overflowWrap: 'anywhere' }}>
        <strong>{t('research.' + row.key)}</strong> · {row.expected || t('coverage.unknownNumber')} → {['online', 'imported', 'missing'].includes(row.actual) ? t('research.' + row.actual) : row.actual || t('research.needsCheck')} · {t('research.check.' + row.status)}
      </div>)}
    </details>}
    {error && <p role="alert" style={{ color: 'var(--ls-error)' }}>{error}</p>}
    {report !== null && <Modal open title={t('coverage.report')} onClose={() => setReport(null)}>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '60vh', overflow: 'auto', fontSize: 12 }}>{report}</pre>
      <Button type="button" variant="primary" onClick={saveReport}>{t('coverage.download')}</Button>
    </Modal>}
  </section>
}
