/**
 * D03：结果页 / 台账顶部细条，展示进行中、已暂停或中断的 Host 下载批次。
 * 仅在存在活动或可恢复批次时出现。
 */

import type { CSSProperties, ReactElement } from 'react'

import { tpl, type Translate } from './locales'
import {
  cancelBatchDownload,
  openBatchDownload,
  pauseBatchDownload,
  resumeBatchDownload,
  retryRecoverableBatch,
  useBatchDownload,
  type RunHooks,
} from './batchDownloadStore'

interface Props {
  t: Translate
  taskId: string | null
  hooks?: RunHooks
  onOpenReport?(reportId: string): void
}

export function DownloadBatchBar({ t, taskId, hooks, onOpenReport }: Props): ReactElement | null {
  const batch = useBatchDownload(taskId)
  if (taskId === null || batch.batchId === undefined) return null
  const status = batch.batchStatus
  if (status === 'completed' || status === 'canceled' || status === 'failed') return null
  const items = batch.hostItems ?? []
  const total = items.length
  const done = items.filter((item) =>
    ['saved', 'saved-unverified', 'review', 'web-only', 'needs-permission', 'not-found'].includes(item.status),
  ).length
  const retryable = items.filter((item) => item.status === 'retryable' && item.retryable === true).length
  const running = status === 'running' || status === 'queued'
  const paused = status === 'paused' || status === 'interrupted'
  const label = running
    ? tpl(t('batchBar.running'), { done, total })
    : batch.pauseReason === 'host-shutdown' || status === 'interrupted'
      ? t('batchBar.interrupted')
      : t('batchBar.paused')
  return (
    <div className="ls-batch-bar" style={BAR_STYLE} role="status" aria-live="polite">
      <span style={TEXT_STYLE}>{label}</span>
      {batch.pauseReason !== undefined && (
        <span style={REASON_STYLE}>{t(`batch.pauseReason.${batch.pauseReason}`)}</span>
      )}
      <span style={ACTIONS_STYLE}>
        {running && (
          <button type="button" style={LINK_STYLE} onClick={() => pauseBatchDownload(taskId)}>
            {t('batch.pause')}
          </button>
        )}
        {paused && (
          <button type="button" style={LINK_STYLE} onClick={() => resumeBatchDownload(taskId, hooks)}>
            {t('batchBar.resume')}
          </button>
        )}
        {(running || paused) && (
          <button type="button" style={LINK_STYLE} onClick={() => cancelBatchDownload(taskId, hooks)}>
            {t('batchBar.cancel')}
          </button>
        )}
        {!running && retryable > 0 && (
          <button type="button" style={LINK_STYLE} onClick={() => retryRecoverableBatch(taskId, hooks)}>
            {tpl(t('batch.retryRecoverable'), { n: retryable })}
          </button>
        )}
        <button type="button" style={LINK_STYLE} onClick={() => openBatchDownload(taskId)}>
          {t('batchBar.view')}
        </button>
        {batch.reportId !== undefined && onOpenReport !== undefined && (
          <button type="button" style={LINK_STYLE} onClick={() => onOpenReport(batch.reportId as string)}>
            {t('batch.viewReport')}
          </button>
        )}
      </span>
    </div>
  )
}

const BAR_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  padding: '5px 10px',
  marginBottom: 6,
  borderRadius: 8,
  border: '1px solid var(--ls-accent-line)',
  background: 'var(--ls-accent-soft)',
  color: 'var(--ls-accent-ink)',
  fontSize: 12,
}

const TEXT_STYLE: CSSProperties = { fontWeight: 600 }

const REASON_STYLE: CSSProperties = { color: 'var(--ls-ink-2)' }

const ACTIONS_STYLE: CSSProperties = { display: 'flex', gap: 10, marginLeft: 'auto', flexWrap: 'wrap' }

const LINK_STYLE: CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'var(--ls-accent-ink)',
  fontSize: 12,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}
