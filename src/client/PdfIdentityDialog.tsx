/**
 * D05：PDF 正文身份复核弹窗（居中 `ls-modal`）。
 *
 * 左侧当前文献，右侧本机提取证据与逐项 ✓ / ✗；底部确认 / 不是这篇 / 稍后处理。
 * 复核结果写回 Host，仅影响本地文件状态，不上传 PDF 或提取文本。
 */

import { useEffect, useState, type CSSProperties, type ReactElement } from 'react'

import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'

import type { Paper, PaperState, PdfIdentityEvidence } from '../search/types'
import { fetchPaper, reviewPaperIdentity } from './api'
import type { FullTextDerived } from '../search/fulltext'
import type { Translate } from './locales'

interface Props {
  t: Translate
  taskId: string
  paperId: string | null
  open: boolean
  paper?: Pick<Paper, 'paperId' | 'title' | 'doi' | 'authors' | 'year'>
  state?: PaperState
  onOpenLocal?(paperId: string, path: string): void
  onClose(): void
  onDone?(paperId: string, status?: FullTextDerived): void
}

export function PdfIdentityDialog({
  t,
  taskId,
  paperId,
  open,
  paper,
  state,
  onOpenLocal,
  onClose,
  onDone,
}: Props): ReactElement | null {
  const [loadedPaper, setLoadedPaper] = useState<Pick<Paper, 'title' | 'doi' | 'authors' | 'year'> | null>(null)
  const [loadedState, setLoadedState] = useState<PaperState | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || paperId === null) return
    let cancelled = false
    setError(null)
    if (paper !== undefined) {
      setLoadedPaper({ title: paper.title, doi: paper.doi, authors: paper.authors, year: paper.year })
      setLoadedState(state)
      return
    }
    void fetchPaper(taskId, paperId)
      .then((detail) => {
        if (cancelled) return
        setLoadedPaper({
          title: detail.paper.title,
          doi: detail.paper.doi,
          authors: detail.paper.authors,
          year: detail.paper.year,
        })
        setLoadedState(detail.state)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [open, paperId, taskId, paper, state])

  if (!open || paperId === null) return null

  const effectiveState = state ?? loadedState
  const evidence = effectiveState?.pdfEvidence
  const identity = evidence?.identity
  const checks = identity?.checks ?? []
  const filePath = evidence?.file?.path ?? effectiveState?.pdfFile ?? effectiveState?.pdfMaterial?.path
  const title = paper?.title ?? loadedPaper?.title ?? ''
  const doi = paper?.doi ?? loadedPaper?.doi ?? ''

  const decide = async (decision: 'confirm' | 'reject' | 'later'): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const result = await reviewPaperIdentity(taskId, paperId, decision)
      onDone?.(paperId, result.status)
      onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('identity.title')}
      className="ls-root ls-modal litsearch-identity-modal"
      footer={
        <div style={FOOTER_STYLE}>
          <Button
            className="ls-btn ls-btn-ghost ls-btn-compact"
            variant="outline"
            size="sm"
            type="button"
            disabled={busy}
            onClick={() => void decide('reject')}
          >
            {t('identity.reject')}
          </Button>
          <div style={{ display: 'flex', gap: 6 }}>
            <Button
              className="ls-btn ls-btn-ghost ls-btn-compact"
              variant="outline"
              size="sm"
              type="button"
              disabled={busy}
              onClick={() => void decide('later')}
            >
              {t('identity.later')}
            </Button>
            <Button
              className="ls-btn ls-btn-primary ls-btn-compact"
              variant="primary"
              size="sm"
              type="button"
              disabled={busy}
              onClick={() => void decide('confirm')}
            >
              {t('identity.confirm')}
            </Button>
          </div>
        </div>
      }
    >
      {error !== null && <div style={ERROR_STYLE}>{error}</div>}
      <style>{IDENTITY_MODAL_CSS}</style>
      <div style={BODY_STYLE}>
        <section style={COLUMN_STYLE}>
          <div style={LABEL_STYLE}>{t('identity.paper')}</div>
          <div style={TITLE_STYLE}>{title}</div>
          {doi !== '' && <div style={META_STYLE}>DOI: {doi}</div>}
          <div style={NOTE_STYLE}>{identityNote(t, identity)}</div>
          {filePath !== undefined && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={META_STYLE} title={filePath}>
                {filePath.split(/[\\/]/u).pop()}
              </span>
              {onOpenLocal !== undefined && (
                <button
                  type="button"
                  style={OPEN_PDF_STYLE}
                  onClick={() => onOpenLocal(paperId, filePath)}
                >
                  {t('identity.openPdf')}
                </button>
              )}
            </div>
          )}
        </section>
        <section style={{ ...COLUMN_STYLE, flex: 1.2 }}>
          <div style={LABEL_STYLE}>{t('identity.evidence')}</div>
          {checks.length === 0 ? (
            <div style={META_STYLE}>{identityNote(t, identity)}</div>
          ) : (
            <ul style={CHECK_LIST_STYLE}>
              {checks.map((check, index) => (
                <li key={`${check.field}-${index}`} style={CHECK_ROW_STYLE}>
                  <span style={{ color: check.matched ? 'var(--ls-success)' : 'var(--ls-error)' }}>
                    {check.matched ? '✓' : '✗'}
                  </span>
                  <span style={CHECK_FIELD_STYLE}>{check.field}</span>
                  <span style={CHECK_VALUE_STYLE} title={`${check.actual ?? ''}`}>
                    {check.expected !== undefined && check.actual !== undefined && check.expected !== check.actual
                      ? `${check.expected} ≠ ${check.actual}`
                      : check.actual ?? check.expected ?? '—'}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {identity?.note !== undefined && <div style={NOTE_STYLE}>{identity.note}</div>}
        </section>
      </div>
    </Modal>
  )
}

function identityNote(t: Translate, identity: PdfIdentityEvidence | undefined): string {
  if (identity === undefined) return t('identity.unverified')
  if (identity.state === 'conflict') return t('identity.conflict')
  if (identity.state === 'unknown') return t('identity.unknown')
  if (identity.state === 'unverified') return t('identity.unverified')
  return identity.note ?? t('identity.unverified')
}

const IDENTITY_MODAL_CSS = `
.litsearch-identity-modal{width:min(640px,calc(100vw - 48px))}
`

const BODY_STYLE: CSSProperties = {
  display: 'flex',
  gap: 14,
  flexWrap: 'wrap',
}

const COLUMN_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  flex: 1,
  minWidth: 200,
  overflowWrap: 'anywhere',
}

const LABEL_STYLE: CSSProperties = { fontSize: 12, color: 'var(--ls-ink-3)', fontWeight: 600 }

const TITLE_STYLE: CSSProperties = { fontSize: 14, fontWeight: 600, lineHeight: 1.45 }

const META_STYLE: CSSProperties = { fontSize: 12, color: 'var(--ls-ink-3)', lineHeight: 1.5 }

const NOTE_STYLE: CSSProperties = {
  fontSize: 12.5,
  color: 'var(--ls-ink-2)',
  lineHeight: 1.5,
  padding: '4px 8px',
  borderRadius: 6,
  background: 'var(--ls-surface-2)',
}

const CHECK_LIST_STYLE: CSSProperties = {
  listStyle: 'none',
  margin: 0,
  padding: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
}

const CHECK_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 6,
  fontSize: 12,
  lineHeight: 1.4,
}

const CHECK_FIELD_STYLE: CSSProperties = { minWidth: 78, color: 'var(--ls-ink-3)' }

const CHECK_VALUE_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflowWrap: 'anywhere',
}

const FOOTER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
}

const ERROR_STYLE: CSSProperties = { fontSize: 12.5, color: 'var(--ls-error)', marginBottom: 6 }

const OPEN_PDF_STYLE: CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'var(--ls-accent-ink)',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}
