import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { SOURCE_CAPABILITIES } from '../search/source-capabilities'
import type { TaskDetail } from '../search/types'
import { collectTask, cancelTask, fetchSearchReport } from './api'
import { SpinnerIcon } from './icons'
import { tpl, type Translate } from './locales'

interface Props {
  detail: TaskDetail
  active: boolean
  t: Translate
  open: boolean
  onOpenChange(open: boolean): void
  onEditConditions(): void
  onChange(): void
  statusLine?: string
  children?: ReactNode
}

/** 主界面提供执行操作；居中弹窗只展示统计、溯源和日志。 */
export function SearchCoverage({ detail, active, t, open, onOpenChange, onEditConditions, onChange, statusLine, children }: Props): ReactElement {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [, bumpTick] = useState(0)
  const [report, setReport] = useState<string | null>(null)
  const requestVersion = useRef(0)
  const reportVersion = useRef(0)
  const [reportBusy, setReportBusy] = useState(false)
  const [reportError, setReportError] = useState('')
  const round = detail.rounds.find((r) => r.id === detail.activeRoundId)
  const conditions = round?.conditions ?? detail.conditions
  const c = detail.completeness
  useEffect(() => {
    setReport(null); setReportError(''); setReportBusy(false); setError(''); setBusy(false)
    return () => { requestVersion.current += 1; reportVersion.current += 1 }
  }, [detail.id, detail.activeRoundId])
  async function act(action: 'collect' | 'cancel') {
    const version = ++requestVersion.current
    setBusy(true); setError('')
    try {
      await (action === 'collect' ? collectTask(detail.id) : cancelTask(detail.id))
      onChange()
    } catch (e) { if (version === requestVersion.current) setError(e instanceof Error ? e.message : String(e)) }
    finally { if (version === requestVersion.current) setBusy(false) }
  }
  async function loadReport() {
    const version = ++reportVersion.current
    setReport(null); setReportError(''); setReportBusy(true)
    try {
      const text = await fetchSearchReport(detail.id, detail.activeRoundId)
      if (version === reportVersion.current) setReport(text)
    } catch (e) {
      if (version === reportVersion.current) setReportError(e instanceof Error ? e.message : String(e))
    } finally {
      if (version === reportVersion.current) setReportBusy(false)
    }
  }
  const now = Date.now()
  const runs = c?.runs ?? []
  const coolingRuns = runs.filter((r) => r.stopReason === 'rateLimited' && r.retryAfter !== undefined && Date.parse(r.retryAfter) > now)
  const nextExpiry = coolingRuns.length ? Math.min(...coolingRuns.map((r) => Date.parse(r.retryAfter!))) : 0
  useEffect(() => {
    const delay = nextExpiry - Date.now()
    if (delay <= 0) return
    const timer = setTimeout(() => bumpTick((n) => n + 1), Math.min(delay + 500, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [nextExpiry])
  const legacyUpgradeable = (run: (typeof runs)[number]): boolean =>
    run.capability === 'firstPageOnly' && SOURCE_CAPABILITIES[run.source as keyof typeof SOURCE_CAPABILITIES]?.pagination === 'continuous'
  const retryable = (run: (typeof runs)[number]): boolean => {
    if (run.retryAfter !== undefined && Date.parse(run.retryAfter) > now) return false
    if (run.stopReason === 'firstPageOnly') return legacyUpgradeable(run)
    return ['ready', 'pageBudget', 'taskLimit', 'error', 'timeout', 'canceled', 'rateLimited'].includes(run.stopReason)
  }
  const resumable = !!c && (c.saved < c.afterMergeFilter || runs.some(retryable))
  const effectiveLimit = detail.conditions.collectionLimit ?? c?.limit
  const limitReached = !!c && c.saved >= (effectiveLimit ?? Infinity)
  const stateLabel = active ? statusLine ?? t('task.running') : t('coverage.' + (c?.state ?? 'unknown'))
  const blockedParts = [
    coolingRuns.length > 0
      ? tpl(t('coverage.cooling'), {
          sources: [...new Set(coolingRuns.map((r) => t('source.' + r.source)))].join(t('task.sourceListSeparator')),
          time: new Date(nextExpiry).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
        })
      : '',
    runs.some((r) => r.stopReason === 'firstPageOnly' && !legacyUpgradeable(r)) ? t('coverage.firstPageOnly') : '',
  ].filter((part) => part !== '')
  const blockedNote = blockedParts.join('；')
  const showBlocked = !active && !limitReached && c !== undefined && c.state !== 'complete' && !resumable
  const close = () => {
    // 丢弃关闭后的日志响应；收集/暂停请求仍保持忙碌，避免重复提交。
    reportVersion.current += 1
    setReportBusy(false); setReportError('')
    onOpenChange(false); setReport(null)
  }
  const stateColor = active ? 'var(--ls-accent-ink)' : c?.state === 'complete' ? 'var(--ls-success)' : 'var(--ls-warn)'
  return <>
    <section className="ls-search-status" aria-label={t('coverage.title')}>
      <div className="ls-search-status-copy" role="status" aria-live="polite">
        <strong style={{ color: stateColor }}>{active && <SpinnerIcon />}{stateLabel}</strong>
        {c && <span>{tpl(t(effectiveLimit != null ? 'coverage.savedWithLimit' : 'coverage.savedSummary'), { n: c.saved, limit: effectiveLimit ?? '' })}{limitReached && ' · ' + t('coverage.limitReached')}</span>}
        {showBlocked && <span className="ls-search-status-note">{blockedNote || t('coverage.continueDisabledHint')}</span>}
      </div>
      <div className="ls-search-detail-actions">
        {active ? <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline"
          disabled={busy} onClick={() => void act('cancel')}>{t('coverage.pause')}</Button> : limitReached ?
          <Button className="ls-btn ls-btn-primary ls-btn-compact" type="button" size="sm" variant="primary" disabled={busy} onClick={onEditConditions}>{t('coverage.adjustLimit')}</Button> :
          (resumable || showBlocked) && <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" title={resumable ? t('coverage.continueHint') : blockedNote || t('coverage.continueDisabledHint')} disabled={busy || !resumable} onClick={() => void act('collect')}>{t('coverage.continue')}</Button>}
        <Button className="ls-btn ls-btn-text" type="button" size="sm" variant="outline"
          aria-haspopup="dialog" onClick={() => onOpenChange(true)}>{t('coverage.details')}</Button>
      </div>
    </section>
    {error && <p role="alert" className="ls-task-error">{error}</p>}
    {open && <Modal open className="ls-root ls-search-details-modal ls-modal" title={t('coverage.dialogTitle')}
      closeLabel={t('rounds.close')} onClose={close}
      footer={<div className="ls-search-modal-footer">
        <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" onClick={close}>{t('coverage.backToResults')}</Button>
      </div>}>
      <div className="ls-search-details-body">
        <div className="ls-search-detail-flow">
          <strong className="ls-coverage-state" style={{ color: stateColor }}>{stateLabel}</strong>
          {c && <div className="ls-search-counts">
            <div><span>{t('coverage.observed')}</span><strong>{c.observed}</strong></div>
            <div><span>{t('coverage.merged')}</span><strong>{c.merged}</strong></div>
            <div><span>{t('coverage.saved')}</span><strong>{c.saved}</strong></div>
          </div>}
          {!!c?.runs.length && <details>
            <summary>{t('coverage.sources')}</summary>
            {c.runs.map((r) => <div className="ls-search-source" key={r.source + r.queryId}>
              <strong>{t('source.' + r.source)} · {conditions.queries.find((q) => q.id === r.queryId)?.name || r.queryId}</strong>
              <span>{tpl(t('coverage.sourceCounts'), { total: r.reportedTotal ?? t('coverage.unknownNumber'), observed: r.observed, kept: r.kept })}</span>
              <span style={{ color: r.stopReason === 'exhausted' ? 'var(--ls-success)' : 'var(--ls-warn)' }}>{t('evidence.stop.' + r.stopReason)}</span>
              {r.warnings.length > 0 && <span style={{ color: 'var(--ls-warn)' }}>{r.warnings.map((w) => w === 'reportedTotalChanged' ? t('coverage.totalChanged') : w).join(' · ')}</span>}
            </div>)}
          </details>}
          {!!c?.advice?.length && <details open>
            <summary>{t('coverage.advice')}</summary>
            {c.advice.map((advice, index) => (
              <div className="ls-coverage-advice" key={`${advice.action}:${index}`}>
                <span className="ls-rank-badge">{t(`coverage.action.${advice.action}`)}</span>
                <strong>{advice.label}</strong>
                <span>{advice.detail}</span>
              </div>
            ))}
          </details>}
          {c?.capability !== undefined && <details>
            <summary>{t('coverage.capability')}</summary>
            {c.capability.sources.map((source) => (
              <div className="ls-search-source" key={source.id}>
                <strong>{t(`source.${source.id}`)}</strong>
                <span>
                  {source.available ? t('plan.coverage.available') : `${t('plan.coverage.unavailable')}${source.availableNote ? `（${source.availableNote}）` : ''}`}
                  {' · '}{source.pageableNow ? t('plan.coverage.pageable') : t('plan.coverage.firstPageOnly')}
                  {' · '}{source.limitOrigin === null
                    ? t('coverage.origin.none')
                    : source.limitOrigin === 'runtime' && source.limitNote !== undefined
                      ? source.limitNote
                      : source.limitOrigin === 'config' && source.limitNote !== undefined
                        ? `${t('coverage.origin.config')} · ${source.limitNote}`
                        : t(`coverage.origin.${source.limitOrigin}`)}
                </span>
                {source.cooldownUntil !== undefined && <span style={{ color: 'var(--ls-warn)' }}>{tpl(t('coverage.cooldownUntil'), { time: new Date(source.cooldownUntil).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) })}</span>}
                {source.warning !== undefined && <span style={{ color: 'var(--ls-warn)' }}>{source.warning}</span>}
              </div>
            ))}
          </details>}
          {effectiveLimit != null && <p>{tpl(t('coverage.limit'), { n: effectiveLimit })}</p>}
          <details><summary>{t('coverage.statistics')}</summary>
            <p>{tpl(t('coverage.counts'), { observed: c?.observed ?? 0, filtered: c?.filtered ?? 0, invalid: c?.invalid ?? 0, kept: c?.kept ?? 0, merged: c?.merged ?? 0, after: c?.afterMergeFilter ?? 0, saved: c?.saved ?? 0 })}</p>
            <p>{t('coverage.scope')}</p>
          </details>
          {children}
          <details onToggle={(event) => { if (event.currentTarget.open) void loadReport() }}>
            <summary>{t('coverage.report')}</summary>
            {reportBusy && <p role="status"><SpinnerIcon /> {t('coverage.reportLoading')}</p>}
            {reportError && <p role="alert" style={{ color: 'var(--ls-error)' }}>{reportError}</p>}
            {report !== null && <pre className="ls-search-report">{report}</pre>}
          </details>
        </div>
      </div>
    </Modal>}
  </>
}
