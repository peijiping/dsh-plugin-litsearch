/**
 * 批量下载进度弹窗：集中展示待下载文献的实时下载状态。
 *
 * 不维护独立状态机：每篇的状态直接取任务面板的即时下载记录（`downloads`）
 * 与 Host 记录的文献状态（`states`），弹窗只做汇总展示，因此关闭再打开、
 * 刷新任务后都与列表里看到的一致。
 */

import type { CSSProperties, ReactElement } from 'react'

import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'

import {
  isManualPdfFailure,
  type DownloadBatch,
  type DownloadBatchItem,
  type DownloadBatchStatus,
  type PaperState,
} from '../search/types'
import { SpinnerIcon } from './icons'
import { tpl, type Translate } from './locales'
import type { PdfDownloadUi } from './pdfActions'
import { ACCENT, ERROR, statusStyle } from './styles'

/** 弹窗里的一条待下载文献。标题可能暂缺（跨页选中的文献靠详情接口补齐）。 */
export interface BatchDownloadItem {
  paperId: string
  title: string
  /** 命中数据源；模型发起时由 Host 直接带上，便于用户核对在下哪几篇。 */
  source?: string
  /** `期刊 · 年份` 之类的副行。 */
  meta?: string
}

type BatchPhase = 'pending' | 'downloading' | 'downloaded' | 'manual' | 'failed'

const PHASE_COLOR: Record<BatchPhase, string> = {
  pending: 'var(--ls-ink-2)',
  downloading: ACCENT,
  downloaded: 'var(--ls-success)',
  manual: 'var(--ls-warn)',
  failed: ERROR,
}

interface Props {
  t: Translate
  open: boolean
  items: readonly BatchDownloadItem[]
  /** 任务详情里的文献状态（真实下载结果落在这里）。 */
  states: Record<string, PaperState>
  /** 任务面板维护的即时下载状态（下载中 / 刚完成 / 刚失败）。 */
  downloads: Readonly<Record<string, PdfDownloadUi>>
  /** 发起方；模型发起时额外展示范围说明、来源，并提供独立取消按钮。 */
  origin?: 'panel' | 'model'
  /** Host 生成的中文范围说明（含篇数），这里只展示。 */
  scopeLabel?: string
  /** 模型复述的用户下载意图。 */
  reason?: string
  cancelled?: boolean
  /** false = 还在选目录，点「开始下载」后才进入下载；true = 已开始（含已完成）。 */
  started: boolean
  /** 当前选择的保存目录；可编辑，空串表示交给 Host 用默认目录。 */
  dir: string
  /** 默认目录（任务的当前下载目录），仅用于提示与占位。 */
  defaultDir: string
  /** 正在等系统目录选择框。 */
  picking?: boolean
  onDirChange(dir: string): void
  onPickDir(): void
  onConfirm(): void
  onCancel?(): void
  onClose(): void
  /** D03：Host 批次逐项状态；给出后按 Host 状态展示与操作。 */
  hostItems?: readonly DownloadBatchItem[]
  batchStatus?: DownloadBatchStatus
  pauseReason?: DownloadBatch['pauseReason']
  reportId?: string
  errorMessage?: string
  onPause?(): void
  onResume?(): void
  onRetryRecoverable?(): void
  onRetryItem?(paperId: string): void
  onReviewIdentity?(paperId: string): void
  onOpenReport?(): void
}

/** 单篇的展示状态：即时状态优先，其次回落到 Host 记录的文献状态。 */
function phaseOf(
  paperId: string,
  states: Record<string, PaperState>,
  downloads: Readonly<Record<string, PdfDownloadUi>>,
): BatchPhase {
  const runtime = downloads[paperId]
  if (runtime?.state === 'failed' && isManualPdfFailure(runtime.reason)) return 'manual'
  if (runtime?.state !== undefined) return runtime.state
  const status = states[paperId]?.pdfStatus ?? 'unknown'
  if (status === 'downloaded') return 'downloaded'
  // 刷新后运行时状态丢失，按 Host 记录的状态归类：订阅/反爬受限不是程序故障，
  // 也不能留在 pending（否则弹窗永远不会显示「完成」）。
  if (status === 'blocked' || status === 'paywalled' || status === 'html-only') return 'manual'
  if (status === 'failed' || status === 'missing') return 'failed'
  return 'pending'
}

function errorOf(
  paperId: string,
  states: Record<string, PaperState>,
  downloads: Readonly<Record<string, PdfDownloadUi>>,
): string | undefined {
  return downloads[paperId]?.error ?? states[paperId]?.pdfError
}

export function DownloadDialog({
  t,
  open,
  items,
  states,
  downloads,
  origin = 'panel',
  scopeLabel,
  reason,
  cancelled = false,
  started,
  dir,
  defaultDir,
  picking = false,
  onDirChange,
  onPickDir,
  onConfirm,
  onCancel,
  onClose,
  hostItems,
  batchStatus,
  pauseReason,
  reportId,
  errorMessage,
  onPause,
  onResume,
  onRetryRecoverable,
  onRetryItem,
  onReviewIdentity,
  onOpenReport,
}: Props): ReactElement | null {
  if (!open) return null
  const hostById = new Map((hostItems ?? []).map((item) => [item.paperId, item]))
  const phases = items.map((item) => {
    const host = hostById.get(item.paperId)
    if (host !== undefined) return hostPhase(host.status)
    return phaseOf(item.paperId, states, downloads)
  })
  const hostCounts =
    hostItems === undefined
      ? undefined
      : {
          downloaded: hostItems.filter((item) =>
            ['saved', 'saved-unverified', 'review'].includes(item.status),
          ).length,
          downloading: hostItems.filter((item) => item.status === 'downloading').length,
          manual: hostItems.filter((item) =>
            ['needs-permission', 'web-only'].includes(item.status),
          ).length,
          failed: hostItems.filter((item) => ['retryable', 'not-found'].includes(item.status)).length,
          pending: hostItems.filter((item) => item.status === 'pending').length,
        }
  const downloaded = hostCounts?.downloaded ?? phases.filter((phase) => phase === 'downloaded').length
  const downloading = hostCounts?.downloading ?? phases.filter((phase) => phase === 'downloading').length
  const manual = hostCounts?.manual ?? phases.filter((phase) => phase === 'manual').length
  const failed = hostCounts?.failed ?? phases.filter((phase) => phase === 'failed').length
  const pending = hostCounts?.pending ?? phases.filter((phase) => phase === 'pending').length
  const total = items.length
  const done = total - pending - downloading
  const rate = total === 0 ? 0 : Math.round((done / total) * 100)
  // 没有待下载、也没有在下载的条目时即为完成（全都已下载时立刻完成）。
  const complete =
    hostItems === undefined
      ? total > 0 && pending === 0 && downloading === 0
      : batchStatus === 'completed' || batchStatus === 'canceled' || batchStatus === 'failed'
  const retryableCount =
    hostItems?.filter((item) => item.status === 'retryable' && item.retryable === true).length ?? 0
  const paused = batchStatus === 'paused' || batchStatus === 'interrupted'
  const active = batchStatus === 'running' || batchStatus === 'queued'
  const skipped = items.filter((item) => downloads[item.paperId]?.skipped === true).length
  const allSkipped = complete && total > 0 && skipped === total && hostItems === undefined
  const description = tpl(
    origin === 'model'
      ? started
        ? t('batch.modelDesc')
        : t('batch.modelSetupDesc')
      : started
        ? t('batch.desc')
        : t('batch.setupDesc'),
    { n: total },
  )
  const dirPlaceholder =
    defaultDir === ''
      ? t('batch.dirPlaceholder')
      : tpl(t('batch.dirPlaceholderDefault'), { path: defaultDir })

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={origin === 'model' ? t('batch.modelTitle') : t('batch.title')}
      description={description}
      className={`${WIDE_MODAL_CLASS} ls-modal`}
      footer={
        started ? (
          <div className="ls-dialog-footer" style={FOOTER_STYLE}>
            <span style={statusStyle}>{tpl(t('batch.progress'), { done, total })}</span>
            <div style={FOOTER_ACTIONS_STYLE}>
              {active && onPause !== undefined && (
                <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onPause}>
                  {t('batch.pause')}
                </Button>
              )}
              {paused && onResume !== undefined && (
                <Button className="ls-btn ls-btn-primary ls-btn-compact" variant="primary" size="sm" type="button" onClick={onResume}>
                  {t('batch.resume')}
                </Button>
              )}
              {!active && retryableCount > 0 && onRetryRecoverable !== undefined && (
                <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onRetryRecoverable}>
                  {tpl(t('batch.retryRecoverable'), { n: retryableCount })}
                </Button>
              )}
              {reportId !== undefined && onOpenReport !== undefined && (
                <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onOpenReport}>
                  {t('batch.viewReport')}
                </Button>
              )}
              {onCancel !== undefined && !cancelled && !complete && (
                <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onCancel}>
                  {t('batch.cancel')}
                </Button>
              )}
              <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onClose}>
                {t('batch.close')}
              </Button>
            </div>
          </div>
        ) : (
          <div style={FOOTER_STYLE}>
            <span style={statusStyle}>{tpl(t('batch.total'), { n: total })}</span>
            <div style={FOOTER_ACTIONS_STYLE}>
              <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onClose}>
                {t('batch.close')}
              </Button>
              <Button className="ls-btn ls-btn-primary ls-btn-compact" variant="primary" size="sm" type="button" onClick={onConfirm}>
                {tpl(t('batch.start'), { n: total })}
              </Button>
            </div>
          </div>
        )
      }
    >
      <style>{WIDE_MODAL_CSS}</style>
      <div style={DIR_ROW_STYLE}>
        <span style={DIR_LABEL_STYLE}>{t('batch.dir')}</span>
        <input
          type="text"
          value={dir}
          placeholder={dirPlaceholder}
          onChange={(event) => onDirChange(event.target.value)}
          disabled={started}
          spellCheck={false}
          aria-label={t('batch.dir')}
          style={{
            ...DIR_INPUT_STYLE,
            ...(started ? DIR_INPUT_DISABLED_STYLE : null),
          }}
        />
        {!started && (
          <Button className="ls-btn ls-btn-ghost ls-btn-compact"
            variant="outline"
            size="sm"
            type="button"
            onClick={onPickDir}
            disabled={picking}
          >
            {picking ? t('batch.picking') : t('batch.pickDir')}
          </Button>
        )}
      </div>
      {!started && defaultDir !== '' && (
        <div style={DIR_HINT_STYLE}>{tpl(t('batch.dirHint'), { path: defaultDir })}</div>
      )}
      {hostItems !== undefined && (
        <div style={DIR_HINT_STYLE} title={t('batch.hostHint')}>
          {pauseReason === undefined ? t('batch.hostHint') : t(`batch.pauseReason.${pauseReason}`)}
        </div>
      )}
      {errorMessage !== undefined && errorMessage !== '' && (
        <div style={{ ...ROW_ERROR_STYLE, marginBottom: 8 }}>
          {tpl(t('batch.startError'), { message: errorMessage })}
        </div>
      )}
      {(started || origin === 'model') && (
        <div style={OVERVIEW_STYLE} role="status" aria-live="polite">
          {origin === 'model' && (
            <div style={MODEL_BADGE_STYLE}>
              <span style={MODEL_TAG_STYLE}>{t('batch.originModel')}</span>
              {scopeLabel !== undefined && scopeLabel !== '' && <span>{scopeLabel}</span>}
              {reason !== undefined && reason !== '' && (
                <span style={REASON_STYLE} title={reason}>
                  {reason}
                </span>
              )}
            </div>
          )}
          {started && (
            <>
              <div style={COUNTS_STYLE}>
                <span>{tpl(t('batch.total'), { n: total })}</span>
                <span style={{ color: PHASE_COLOR.downloaded }}>
                  {tpl(t('batch.downloaded'), { n: downloaded })}
                </span>
                <span style={{ color: PHASE_COLOR.downloading }}>
                  {tpl(t('batch.downloading'), { n: downloading })}
                </span>
                <span>{tpl(t('batch.pending'), { n: pending })}</span>
                <span style={{ color: PHASE_COLOR.manual }}>
                  {tpl(t('batch.manual'), { n: manual })}
                </span>
                <span style={{ color: PHASE_COLOR.failed }}>
                  {tpl(t('batch.failed'), { n: failed })}
                </span>
              </div>
              <div style={BAR_TRACK_STYLE}>
                <div style={{ ...BAR_FILL_STYLE, width: `${rate}%` }} />
              </div>
              {complete && (
                <div style={COMPLETE_STYLE}>
                  {allSkipped ? t('batch.allSkipped') : t('batch.complete')}
                </div>
              )}
              {cancelled && <div style={CANCELLED_STYLE}>{t('batch.cancelled')}</div>}
            </>
          )}
        </div>
      )}

      <ul style={LIST_STYLE}>
        {items.map((item, index) => {
          const host = hostById.get(item.paperId)
          const phase = phases[index] ?? 'pending'
          const error = host !== undefined
            ? host.error
            : phase === 'failed' || phase === 'manual'
              ? errorOf(item.paperId, states, downloads)
              : undefined
          const chipLabel = host !== undefined ? t(`batch.hostStatus.${host.status}`) : t(`batch.status.${phase}`)
          return (
            <li key={item.paperId} style={ROW_STYLE}>
              <span style={INDEX_STYLE}>{index + 1}</span>
              <div style={ROW_MAIN_STYLE}>
                <span style={ROW_TITLE_STYLE} title={item.title}>
                  {item.title === '' ? t('batch.untitled') : item.title}
                </span>
                {(item.source !== undefined && item.source !== '') ||
                (item.meta !== undefined && item.meta !== '') ? (
                  <span style={ROW_META_STYLE}>
                    {[
                      item.source === undefined || item.source === ''
                        ? ''
                        : tpl(t('batch.source'), { source: item.source }),
                      item.meta ?? '',
                    ]
                      .filter((part) => part !== '')
                      .join(' · ')}
                  </span>
                ) : null}
                {error !== undefined && error !== '' && (
                  <span style={ROW_ERROR_STYLE} title={error}>
                    {error}
                  </span>
                )}
                {host !== undefined && host.attempts > 0 && (
                  <span style={ROW_META_STYLE}>
                    {`${host.attempts} 次尝试${host.recovered === true ? ' · 恢复复核' : ''}`}
                  </span>
                )}
                {host !== undefined && (host.retryable === true || host.status === 'review' || host.status === 'saved-unverified') && (
                  <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {host.retryable === true && host.status === 'retryable' && onRetryItem !== undefined && (
                      <button type="button" style={ROW_LINK_STYLE} onClick={() => onRetryItem(item.paperId)}>
                        {t('batch.itemRetry')}
                      </button>
                    )}
                    {(host.status === 'review' || host.status === 'saved-unverified') && onReviewIdentity !== undefined && (
                      <button type="button" style={ROW_LINK_STYLE} onClick={() => onReviewIdentity(item.paperId)}>
                        {t('batch.review')}
                      </button>
                    )}
                  </span>
                )}
              </div>
              <span style={{ ...STATUS_CHIP_STYLE, color: hostColor(host?.status) ?? PHASE_COLOR[phase] }}>
                {(phase === 'downloading' || host?.status === 'downloading') && <SpinnerIcon />}
                {chipLabel}
              </span>
            </li>
          )
        })}
      </ul>
    </Modal>
  )
}

/** 批量下载弹窗的宽度约为默认弹窗的两倍（默认约 540px）。 */
const WIDE_MODAL_CLASS = 'ls-root litsearch-download-modal'
const WIDE_MODAL_CSS = `
.litsearch-download-modal{width:min(1080px,calc(100vw - 48px))}
`

const FOOTER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
}

const DIR_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  marginBottom: 4,
}

const DIR_LABEL_STYLE: CSSProperties = {
  flexShrink: 0,
  fontSize: 13.5,
  fontWeight: 600,
  color: 'var(--ls-ink-1)',
}

const DIR_INPUT_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: '4px 7px',
  borderRadius: 6,
  border: '1px solid var(--ls-line)',
  background: 'var(--ls-surface)',
  color: 'var(--ls-ink-1)',
  fontSize: 12,
  fontFamily: 'inherit',
  lineHeight: 1.5,
}

const DIR_INPUT_DISABLED_STYLE: CSSProperties = {
  opacity: 0.75,
  cursor: 'default',
}

const DIR_HINT_STYLE: CSSProperties = {
  margin: '0 0 8px',
  fontSize: 12,
  lineHeight: 1.4,
  color: 'var(--ls-ink-3)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const OVERVIEW_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  marginBottom: 8,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid var(--ls-accent-line)',
  background: 'var(--ls-accent-soft)',
}

const COUNTS_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 10,
  fontSize: 12,
  lineHeight: 1.5,
}

const BAR_TRACK_STYLE: CSSProperties = {
  height: 4,
  borderRadius: 2,
  background: 'var(--ls-line)',
  overflow: 'hidden',
}

const BAR_FILL_STYLE: CSSProperties = {
  height: '100%',
  borderRadius: 2,
  background: ACCENT,
  transition: 'width 0.25s ease',
}

const COMPLETE_STYLE: CSSProperties = {
  fontSize: 12,
  fontWeight: 500,
  color: 'var(--ls-success)',
}

const LIST_STYLE: CSSProperties = {
  listStyle: 'none',
  margin: 0,
  padding: 0,
  maxHeight: '50vh',
  overflowY: 'auto',
}

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 8,
  padding: '12px',
  marginBottom: 8,
  border: '1px solid var(--ls-line)',
  borderRadius: 8,
  background: 'var(--ls-surface-2)',
}

const INDEX_STYLE: CSSProperties = {
  flexShrink: 0,
  minWidth: 18,
  fontSize: 12,
  lineHeight: '18px',
  opacity: 0.5,
  textAlign: 'right',
}

const ROW_MAIN_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  flex: 1,
  minWidth: 0,
}

const ROW_TITLE_STYLE: CSSProperties = {
  fontSize: 14,
  lineHeight: 1.45,
  fontWeight: 600,
  overflow: 'hidden',
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  wordBreak: 'break-word',
}

const ROW_ERROR_STYLE: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.4,
  color: ERROR,
  overflow: 'hidden',
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  wordBreak: 'break-word',
}

const STATUS_CHIP_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
  flexShrink: 0,
  padding: '1px 6px',
  borderRadius: 4,
  border: '1px solid currentColor',
  fontSize: 12,
  lineHeight: 1.5,
  whiteSpace: 'nowrap',
}

const FOOTER_ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
}

const MODEL_BADGE_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
  fontSize: 12,
  lineHeight: 1.5,
  paddingBottom: 4,
  borderBottom: '1px solid var(--ls-line)',
}

const MODEL_TAG_STYLE: CSSProperties = {
  flexShrink: 0,
  padding: '1px 6px',
  borderRadius: 4,
  border: `1px solid ${ACCENT}`,
  color: 'var(--ls-accent-ink)',
  fontWeight: 500,
  fontSize: 12,
}

const REASON_STYLE: CSSProperties = {
  color: 'var(--ls-ink-2)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  maxWidth: '100%',
}

const ROW_META_STYLE: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.4,
  color: 'var(--ls-ink-3)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const CANCELLED_STYLE: CSSProperties = {
  fontSize: 12,
  fontWeight: 500,
  color: ERROR,
}

const ROW_LINK_STYLE: CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'none',
  color: ACCENT,
  fontSize: 12,
  cursor: 'pointer',
  fontFamily: 'inherit',
}

function hostPhase(status: DownloadBatchItem['status']): BatchPhase {
  if (status === 'downloading') return 'downloading'
  if (status === 'saved' || status === 'saved-unverified' || status === 'review' || status === 'web-only') {
    return 'downloaded'
  }
  if (status === 'needs-permission') return 'manual'
  if (status === 'retryable' || status === 'not-found') return 'failed'
  return 'pending'
}

function hostColor(status: DownloadBatchItem['status'] | undefined): string | undefined {
  if (status === undefined) return undefined
  if (status === 'saved') return 'var(--ls-success)'
  if (status === 'saved-unverified' || status === 'review' || status === 'web-only') return 'var(--ls-warn)'
  if (status === 'needs-permission') return 'var(--ls-warn)'
  if (status === 'retryable' || status === 'not-found') return ERROR
  if (status === 'downloading') return ACCENT
  return 'var(--ls-ink-2)'
}
