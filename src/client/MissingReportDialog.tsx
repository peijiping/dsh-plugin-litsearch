/**
 * D09：缺失全文补齐报告弹窗（宽版居中）。
 *
 * 顶部固定分母摘要，六组卡片与逐项动作；导出沿用现有文件下载；旧报告留档不改写，
 * 当前待办随状态即时更新。
 */

import { useEffect, useRef, useState, type CSSProperties, type ChangeEvent, type ReactElement } from 'react'

import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'

import { MISSING_GROUPS, type MissingFullTextItem, type MissingFullTextReport, type MissingGroup } from '../search/fulltext'
import {
  associatePaperPdf,
  fetchMissingReport,
  listMissingReports,
  missingReportExportUrl,
  resolveMissingReportAction,
} from './api'
import { tpl, type Translate } from './locales'

interface Props {
  t: Translate
  taskId: string
  open: boolean
  batchId?: string
  reportId?: string
  onClose(): void
  onReviewIdentity?(paperId: string): void
}

interface HistoryEntry {
  id: string
  batchId?: string
  scope: string
  createdAt: string
  denominator: number
  confirmedAtCreation: number
}

export function MissingReportDialog({
  t,
  taskId,
  open,
  batchId,
  reportId,
  onClose,
  onReviewIdentity,
}: Props): ReactElement | null {
  const [report, setReport] = useState<MissingFullTextReport | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [retryingGroup, setRetryingGroup] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pendingAssociate = useRef<string | null>(null)
  const fileInput = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    const opts =
      reportId !== undefined
        ? { reportId }
        : batchId !== undefined
          ? { batchId }
          : { scope: 'task' as const }
    void fetchMissingReport(taskId, opts)
      .then((result) => {
        if (!cancelled) setReport(result)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    void listMissingReports(taskId)
      .then((entries) => {
        if (!cancelled) setHistory(entries)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [open, taskId, batchId, reportId])

  if (!open) return null

  const groups = report?.groups
  const pending = MISSING_GROUPS.reduce((sum, group) => sum + (groups?.[group]?.length ?? 0), 0)
  const denominator = report?.denominator ?? 0
  const confirmed = Math.max(0, denominator - pending)
  const percent = denominator === 0 ? '—' : String(Math.round((confirmed / denominator) * 100))

  const reloadReport = async (id: string): Promise<void> => {
    const fresh = await fetchMissingReport(taskId, { reportId: id })
    setReport(fresh)
  }

  const act = async (item: MissingFullTextItem, action: 'retry' | 'open' | 'associate'): Promise<void> => {
    if (report === null) return
    if (action === 'associate') {
      pendingAssociate.current = item.paperId
      fileInput.current?.click()
      return
    }
    setBusyId(item.paperId)
    setError(null)
    try {
      const result = await resolveMissingReportAction(taskId, report.id, item.paperId, action)
      setReport(result.report)
      if (action === 'open' && result.openUrl !== undefined && result.openUrl !== '') {
        window.open(result.openUrl, '_blank', 'noopener,noreferrer')
      }
      if (action === 'retry' && result.result?.error !== undefined) {
        setError(result.result.error)
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const onFileChosen = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    const paperId = pendingAssociate.current
    pendingAssociate.current = null
    if (file === undefined || paperId === null || report === null) return
    setBusyId(paperId)
    setError(null)
    try {
      await associatePaperPdf(taskId, paperId, file)
      await reloadReport(report.id)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const retryAllTemporary = async (): Promise<void> => {
    if (report === null || retryingGroup) return
    const list = report.groups.temporaryFailure
    if (list.length === 0) return
    setRetryingGroup(true)
    setError(null)
    try {
      let current = report
      for (const item of list) {
        setBusyId(item.paperId)
        const result = await resolveMissingReportAction(taskId, current.id, item.paperId, 'retry')
        current = result.report
        setReport(current)
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
      setRetryingGroup(false)
    }
  }

  const chooseHistory = async (id: string): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      await reloadReport(id)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('report.title')}
      description={tpl(t('report.summary'), {
        total: denominator,
        confirmed,
        pct: percent,
        pending,
      })}
      className="ls-root ls-modal litsearch-report-modal"
      footer={
        <div style={FOOTER_STYLE}>
          <div style={FOOTER_LEFT_STYLE}>
            {report !== null && (
              <>
                <a style={LINK_STYLE} href={missingReportExportUrl(taskId, report.id, 'csv')} download>
                  {t('report.exportCsv')}
                </a>
                <a style={LINK_STYLE} href={missingReportExportUrl(taskId, report.id, 'md')} download>
                  {t('report.exportMd')}
                </a>
              </>
            )}
            {history.length > 1 && report !== null && (
              <select
                style={SELECT_STYLE}
                aria-label={t('report.history')}
                value={report.id}
                onChange={(event) => void chooseHistory(event.target.value)}
              >
                {history.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.createdAt.slice(0, 19).replace('T', ' ')} · {entry.denominator} 篇
                  </option>
                ))}
              </select>
            )}
          </div>
          <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onClose}>
            {t('report.close')}
          </Button>
        </div>
      }
    >
      <style>{REPORT_MODAL_CSS}</style>
      <input
        ref={fileInput}
        type="file"
        accept="application/pdf,.pdf"
        style={{ display: 'none' }}
        onChange={(event) => void onFileChosen(event)}
      />
      {loading && <div style={HINT_STYLE}>{t('report.loading')}</div>}
      {error !== null && <div style={ERROR_STYLE}>{error}</div>}
      {!loading && report !== null && pending === 0 && (
        <div style={HINT_STYLE}>{t('report.empty')}</div>
      )}
      {report !== null &&
        REPORT_GROUP_ORDER.map((group) => (
          <GroupCard
            key={group}
            t={t}
            group={group}
            items={report.groups[group]}
            busyId={busyId}
            retryingGroup={retryingGroup}
            onAct={(item, action) => void act(item, action)}
            onReview={(paperId) => onReviewIdentity?.(paperId)}
            {...(group === 'temporaryFailure' ? { onRetryAll: () => void retryAllTemporary() } : {})}
          />
        ))}
      <div style={NOTE_STYLE}>{t('report.resolvedNote')}</div>
    </Modal>
  )
}

function GroupCard({
  t,
  group,
  items,
  busyId,
  retryingGroup,
  onAct,
  onReview,
  onRetryAll,
}: {
  t: Translate
  group: MissingGroup
  items: readonly MissingFullTextItem[]
  busyId: string | null
  retryingGroup: boolean
  onAct(item: MissingFullTextItem, action: 'retry' | 'open' | 'associate'): void
  onReview(paperId: string): void
  onRetryAll?(): void
}): ReactElement | null {
  const [collapsed, setCollapsed] = useState(group === 'notAttempted' && items.length > 20)
  if (items.length === 0) return null
  return (
    <section style={GROUP_STYLE}>
      <div style={{ ...GROUP_HEAD_STYLE, marginBottom: collapsed ? 0 : 6 }}>
        <button
          type="button"
          style={GROUP_TOGGLE_STYLE}
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((prev) => !prev)}
        >
          <span aria-hidden>{collapsed ? '▸' : '▾'}</span>
          <strong>{t(`report.group.${group}`)}</strong>
          <span style={COUNT_STYLE}>{items.length}</span>
        </button>
        {onRetryAll !== undefined && items.length > 0 && (
          <button
            type="button"
            style={{ ...ACTION_STYLE, marginLeft: 'auto', fontWeight: 600 }}
            disabled={retryingGroup || busyId !== null}
            onClick={onRetryAll}
          >
            {retryingGroup ? t('report.retryingAll') : tpl(t('report.retryAll'), { n: items.length })}
          </button>
        )}
      </div>
      {!collapsed && (
      <ul style={LIST_STYLE}>
        {items.map((item) => (
          <li key={item.paperId} style={ROW_STYLE}>
            <div style={ROW_MAIN_STYLE}>
              <span style={ROW_TITLE_STYLE} title={item.title}>
                {item.title}
              </span>
              <span style={ROW_META_STYLE}>
                {[item.ids.doi ?? item.ids.pmid ?? item.ids.pmcid ?? item.ids.arxivId ?? '', item.reason]
                  .filter((part) => part !== '')
                  .join(' · ')}
              </span>
            </div>
            <div style={ROW_ACTIONS_STYLE}>
              {item.suggestedAction === 'retry' && (
                <button
                  type="button"
                  style={ACTION_STYLE}
                  disabled={busyId === item.paperId}
                  onClick={() => onAct(item, 'retry')}
                >
                  {t('report.action.retry')}
                </button>
              )}
              {item.suggestedAction === 'reviewIdentity' ? (
                <button
                  type="button"
                  style={ACTION_STYLE}
                  disabled={busyId === item.paperId}
                  onClick={() => onReview(item.paperId)}
                >
                  {t('report.action.reviewIdentity')}
                </button>
              ) : null}
              {(item.suggestedAction === 'associateLocal' || item.suggestedAction === 'openOriginal' ||
                item.suggestedAction === 'findOaVersion') && (
                <button
                  type="button"
                  style={ACTION_STYLE}
                  disabled={busyId === item.paperId}
                  onClick={() => onAct(item, 'associate')}
                >
                  {t('report.action.associateLocal')}
                </button>
              )}
              {item.landingUrl !== undefined && (
                <button
                  type="button"
                  style={ACTION_STYLE}
                  disabled={busyId === item.paperId}
                  onClick={() => onAct(item, 'open')}
                >
                  {t('report.action.openOriginal')}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      )}
    </section>
  )
}

const REPORT_GROUP_ORDER: readonly MissingGroup[] = [
  'identityReview',
  'temporaryFailure',
  'needsPermission',
  'webOnly',
  'notFound',
  'notAttempted',
]

const REPORT_MODAL_CSS = `
.litsearch-report-modal{width:min(700px,calc(100vw - 48px))}
`

const GROUP_TOGGLE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
}

const FOOTER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  flexWrap: 'wrap',
}

const FOOTER_LEFT_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  flexWrap: 'wrap',
}

const LINK_STYLE: CSSProperties = {
  color: 'var(--ls-accent-ink)',
  fontSize: 12,
  textDecoration: 'none',
  whiteSpace: 'nowrap',
}

const SELECT_STYLE: CSSProperties = {
  fontSize: 12,
  padding: '2px 6px',
  borderRadius: 6,
  border: '1px solid var(--ls-line)',
  background: 'var(--ls-surface)',
  color: 'var(--ls-ink-1)',
  maxWidth: 240,
}

const HINT_STYLE: CSSProperties = { fontSize: 12.5, color: 'var(--ls-ink-3)', padding: '6px 0' }

const ERROR_STYLE: CSSProperties = { fontSize: 12.5, color: 'var(--ls-error)', padding: '4px 0' }

const NOTE_STYLE: CSSProperties = {
  marginTop: 10,
  fontSize: 12,
  color: 'var(--ls-ink-3)',
}

const GROUP_STYLE: CSSProperties = {
  border: '1px solid var(--ls-line)',
  borderRadius: 8,
  padding: '8px 10px',
  marginBottom: 8,
  background: 'var(--ls-surface-2)',
}

const GROUP_HEAD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  fontSize: 13,
  marginBottom: 6,
}

const COUNT_STYLE: CSSProperties = {
  padding: '0 6px',
  borderRadius: 999,
  background: 'var(--ls-accent-soft)',
  color: 'var(--ls-accent-ink)',
  fontSize: 12,
}

const LIST_STYLE: CSSProperties = {
  listStyle: 'none',
  margin: 0,
  padding: 0,
  maxHeight: '32vh',
  overflowY: 'auto',
}

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 8,
  padding: '6px 0',
  borderTop: '1px solid var(--ls-line)',
}

const ROW_MAIN_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  flex: 1,
  minWidth: 0,
}

const ROW_TITLE_STYLE: CSSProperties = {
  fontSize: 12.5,
  fontWeight: 500,
  lineHeight: 1.4,
  overflow: 'hidden',
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  wordBreak: 'break-word',
}

const ROW_META_STYLE: CSSProperties = {
  fontSize: 12,
  color: 'var(--ls-ink-3)',
  lineHeight: 1.4,
}

const ROW_ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  gap: 8,
  flexWrap: 'wrap',
  flexShrink: 0,
  maxWidth: '45%',
  justifyContent: 'flex-end',
}

const ACTION_STYLE: CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'var(--ls-accent-ink)',
  fontSize: 12,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}
