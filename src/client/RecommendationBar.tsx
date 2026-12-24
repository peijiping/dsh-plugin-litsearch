import { useState, type ReactElement } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { RankingMeta, RecommendationBatch, RecommendationMeta } from '../search/ranking'
import { tpl, type Translate } from './locales'

interface Props {
  t: Translate
  rankings: readonly RankingMeta[]
  ranking?: RankingMeta
  batch?: RecommendationBatch | null
  batches?: readonly RecommendationMeta[]
  pagePaperIds: readonly string[]
  readonly?: boolean
  busy?: boolean
  onPickRanking(id: string): void
  onPickBatch?(id: string): void
  onGenerateBatch(topN: number): Promise<void>
  onRegenerate(): Promise<void>
  onGroup(groupName: string): Promise<void>
  onDownload(paperIds: readonly string[], label: string): void
}

/** B01/B04 结果页横幅：显示目标、计数，并提供生成推荐清单、反馈重排、下载预演与建组。 */
export function RecommendationBar({
  t,
  rankings,
  ranking,
  batch,
  batches = [],
  pagePaperIds,
  readonly = false,
  busy = false,
  onPickRanking,
  onPickBatch,
  onGenerateBatch,
  onRegenerate,
  onGroup,
  onDownload,
}: Props): ReactElement | null {
  const [topN, setTopN] = useState('20')
  const [localBusy, setLocalBusy] = useState(false)
  const [error, setError] = useState('')
  const [groupOpen, setGroupOpen] = useState(false)
  const [groupName, setGroupName] = useState('')
  const [preflightOpen, setPreflightOpen] = useState(false)

  if (ranking === undefined) return null
  const b = batch ?? null
  const aligned = b === null ? [] : Object.values(b.feedback).filter((item) => item.verdict === 'aligned')
  const offTopic = b === null ? [] : Object.values(b.feedback).filter((item) => item.verdict === 'offTopic')
  const preflightIds = pagePaperIds.length > 0
    ? pagePaperIds
    : (b?.orderedPaperIds ?? []).slice(0, Math.min(b?.topN ?? 20, 20))

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setLocalBusy(true)
    setError('')
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLocalBusy(false)
    }
  }

  return (
    <div className="ls-rank-banner" role="region" aria-label={t('rank.bannerLabel')}>
      <div className="ls-rank-banner-main">
        <span className="ls-rank-badge">{b === null ? t('rank.mode.ranking') : t('rank.mode.batch')}</span>
        <strong title={ranking.question}>{tpl(t('rank.bannerQuestion'), { question: ranking.question })}</strong>
        {rankings.length > 1 && (
          <select
            className="ls-input ls-rank-picker"
            aria-label={t('rank.history')}
            value={ranking.id}
            onChange={(event) => onPickRanking(event.target.value)}
          >
            {rankings.slice().reverse().map((meta) => (
              <option key={meta.id} value={meta.id}>
                {new Date(meta.createdAt).toLocaleString()} · {meta.question.slice(0, 24)}
              </option>
            ))}
          </select>
        )}
        {batches.length > 0 && onPickBatch !== undefined && (
          <select
            className="ls-input ls-rank-picker"
            aria-label={t('rank.batchHistory')}
            value={b?.id ?? ''}
            onChange={(event) => onPickBatch(event.target.value)}
          >
            {b === null && <option value="">{t('rank.batchNone')}</option>}
            {batches.slice().reverse().map((meta) => (
              <option key={meta.id} value={meta.id}>
                {new Date(meta.createdAt).toLocaleString()} · {tpl(t('rank.batchOption'), { n: meta.topN, feedback: meta.feedbackCount })}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="ls-rank-banner-counts">
        {b === null
          ? <span>{tpl(t('rank.countsLine'), {
              evaluated: ranking.counts.evaluated,
              insufficient: ranking.counts.insufficient,
              unevaluated: ranking.counts.unevaluated,
            })}</span>
          : <span>{tpl(t('rank.bannerCounts'), {
              evaluated: ranking.counts.evaluated,
              topN: b.topN,
              insufficient: ranking.counts.insufficient,
              unevaluated: ranking.counts.unevaluated,
            })}</span>}
        {b !== null && (
          <span>{tpl(t('rank.feedbackCounts'), { aligned: aligned.length, offTopic: offTopic.length })}</span>
        )}
        {readonly && <span className="ls-rank-badge ls-rank-badge--warn">{t('rank.readonly')}</span>}
      </div>
      <div className="ls-rank-banner-actions">
        {b === null ? (
          <>
            <label className="ls-rank-topn">
              <span>{t('rank.topN')}</span>
              <input
                className="ls-input"
                type="number"
                min={1}
                max={Math.max(1, ranking.counts.evaluated)}
                value={topN}
                disabled={busy || localBusy}
                onChange={(event) => setTopN(event.target.value)}
              />
            </label>
            <Button
              className="ls-btn ls-btn-primary ls-btn-compact"
              type="button"
              size="sm"
              variant="primary"
              disabled={busy || localBusy}
              onClick={() => void run(() => onGenerateBatch(Math.max(1, Math.floor(Number(topN) || 20))))}
            >
              {t('rank.createBatch')}
            </Button>
          </>
        ) : (
          <>
            <Button
              className="ls-btn ls-btn-primary ls-btn-compact"
              type="button"
              size="sm"
              variant="primary"
              disabled={busy || localBusy}
              onClick={() => setPreflightOpen(true)}
            >
              {t('rank.preflight')}
            </Button>
            <Button
              className="ls-btn ls-btn-ghost ls-btn-compact"
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || localBusy || readonly}
              onClick={() => void run(onRegenerate)}
            >
              {t('rank.regenerate')}
            </Button>
            <Button
              className="ls-btn ls-btn-ghost ls-btn-compact"
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || localBusy || readonly}
              onClick={() => { setGroupName(''); setGroupOpen(true) }}
            >
              {t('rank.group.action')}
            </Button>
          </>
        )}
      </div>
      {error !== '' && <p role="alert" className="ls-task-error">{error}</p>}

      {groupOpen && b !== null && (
        <Modal
          open
          className="ls-root ls-modal"
          title={t('rank.group.title')}
          closeLabel={t('rounds.close')}
          onClose={() => setGroupOpen(false)}
          footer={<div className="ls-search-modal-footer">
            <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" onClick={() => setGroupOpen(false)}>
              {t('rank.close')}
            </Button>
            <Button
              className="ls-btn ls-btn-primary ls-btn-compact"
              type="button"
              size="sm"
              variant="primary"
              disabled={localBusy || groupName.trim() === ''}
              onClick={() => void run(async () => { await onGroup(groupName.trim()); setGroupOpen(false) })}
            >
              {t('rank.group.confirm')}
            </Button>
          </div>}
        >
          <div className="ls-rank-dialog-body">
            <p className="ls-plan-hint">{tpl(t('rank.group.hint'), { n: Math.min(b.topN, b.orderedPaperIds.length) })}</p>
            <label className="ls-rank-field">
              <span>{t('rank.group.name')}</span>
              <input
                className="ls-input"
                maxLength={60}
                value={groupName}
                placeholder={t('rank.group.namePlaceholder')}
                onChange={(event) => setGroupName(event.target.value)}
              />
            </label>
          </div>
        </Modal>
      )}

      {preflightOpen && (
        <Modal
          open
          className="ls-root ls-modal"
          title={t('rank.preflightTitle')}
          closeLabel={t('rounds.close')}
          onClose={() => setPreflightOpen(false)}
          footer={<div className="ls-search-modal-footer">
            <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" onClick={() => setPreflightOpen(false)}>
              {t('rank.preflightCancel')}
            </Button>
            <Button
              className="ls-btn ls-btn-primary ls-btn-compact"
              type="button"
              size="sm"
              variant="primary"
              disabled={preflightIds.length === 0 || busy}
              onClick={() => {
                setPreflightOpen(false)
                onDownload(preflightIds, tpl(t('rank.preflightLabel'), { n: preflightIds.length }))
              }}
            >
              {t('rank.preflightConfirm')}
            </Button>
          </div>}
        >
          <div className="ls-rank-dialog-body">
            <p className="ls-plan-hint">{tpl(t('rank.preflightHint'), { n: preflightIds.length })}</p>
            <ol className="ls-rank-preflight-list">
              {preflightIds.map((paperId) => <li key={paperId}>{paperId}</li>)}
            </ol>
          </div>
        </Modal>
      )}
    </div>
  )
}
