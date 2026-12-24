import { useEffect, useState, type ReactElement } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { RANK_MAX_QUESTION_CHARS, type RankJob, type RankScope, type RankingMeta } from '../search/ranking'
import { cancelRanking, startRanking } from './api'
import { SpinnerIcon } from './icons'
import { tpl, type Translate } from './locales'

interface Props {
  t: Translate
  taskId: string
  defaultQuestion?: string
  open: boolean
  onClose(): void
  rankings: readonly RankingMeta[]
  job?: RankJob
  filterProjection: Record<string, string | number | boolean>
  selectedIds: readonly string[]
  onStarted(): void
  onPickRanking(id: string): void
}

/** 重排目标上限 300 字，低于方案目标上限（500 字），预填前需按码点截断。 */
function clipQuestion(value: string | undefined): string {
  return Array.from((value ?? '').trim()).slice(0, RANK_MAX_QUESTION_CHARS).join('')
}

/** 「按目标重排」弹窗：填写研究目标、选择范围与篇数，并展示进度与历史快照。 */
export function RankDialog({
  t,
  taskId,
  defaultQuestion,
  open,
  onClose,
  rankings,
  job,
  filterProjection,
  selectedIds,
  onStarted,
  onPickRanking,
}: Props): ReactElement | null {
  const [question, setQuestion] = useState(() => clipQuestion(defaultQuestion))
  const [scope, setScope] = useState<RankScope['kind']>('task')
  const [count, setCount] = useState('100')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const running = job?.status === 'running'
  const prefilled = (defaultQuestion ?? '').trim() !== ''

  useEffect(() => {
    if (open) {
      setError('')
      setBusy(false)
      setQuestion(clipQuestion(defaultQuestion))
    }
    // 仅在打开或切换任务时重置默认目标，避免编辑中被父组件刷新覆盖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, taskId])

  if (!open) return null

  const submit = async (): Promise<void> => {
    const parsed = Number(count)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      setError(t('rank.error.count'))
      return
    }
    if (question.trim() === '') {
      setError(t('rank.error.question'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const rankScope: RankScope =
        scope === 'filter'
          ? { kind: 'filter', filter: filterProjection }
          : scope === 'selected'
            ? { kind: 'selected', paperIds: [...selectedIds] }
            : { kind: 'task' }
      await startRanking(taskId, { question: question.trim(), scope: rankScope, count: parsed })
      onStarted()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const cancel = async (): Promise<void> => {
    try {
      await cancelRanking(taskId)
      onStarted()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <Modal
      open
      className="ls-root ls-modal ls-rank-modal"
      title={t('rank.dialogTitle')}
      closeLabel={t('rounds.close')}
      onClose={onClose}
      footer={<div className="ls-search-modal-footer">
        <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" onClick={onClose}>
          {t('rank.close')}
        </Button>
        <Button
          className="ls-btn ls-btn-primary ls-btn-compact"
          type="button"
          size="sm"
          variant="primary"
          disabled={busy || running}
          onClick={() => void submit()}
        >
          {t('rank.start')}
        </Button>
      </div>}
    >
      <div className="ls-rank-dialog-body">
        <p className="ls-plan-hint">{t('rank.dialogHint')}</p>
        <label className="ls-rank-field">
          <span className="ls-rank-label">
            <span>{t('rank.question')}</span>
            {prefilled && <em>{t('rank.questionPrefilled')}</em>}
          </span>
          <textarea
            className="ls-input ls-rank-question"
            data-modal-autofocus
            maxLength={RANK_MAX_QUESTION_CHARS}
            rows={3}
            value={question}
            placeholder={t('rank.questionPlaceholder')}
            disabled={busy || running}
            onChange={(event) => setQuestion(event.target.value)}
          />
        </label>
        <div className="ls-rank-row">
          <label className="ls-rank-field">
            <span>{t('rank.scope')}</span>
            <select
              className="ls-input"
              value={scope}
              disabled={busy || running}
              onChange={(event) => setScope(event.target.value as RankScope['kind'])}
            >
              <option value="task">{t('rank.scope.task')}</option>
              <option value="filter" disabled={Object.keys(filterProjection).length === 0}>{tpl(t('rank.scope.filter'), { n: Object.keys(filterProjection).length })}</option>
              <option value="selected" disabled={selectedIds.length === 0}>{tpl(t('rank.scope.selected'), { n: selectedIds.length })}</option>
            </select>
          </label>
          <label className="ls-rank-field ls-rank-count">
            <span>{t('rank.count')}</span>
            <input
              className="ls-input"
              type="number"
              min={1}
              max={200}
              value={count}
              disabled={busy || running}
              onChange={(event) => setCount(event.target.value)}
            />
          </label>
        </div>
        {error !== '' && <p role="alert" className="ls-task-error">{error}</p>}
        {job !== undefined && (
          <div className="ls-rank-progress" role="status" aria-live="polite">
            <div>
              {running && <SpinnerIcon />}
              <strong>{t(`rank.job.${job.status}`)}</strong>
              <span>{tpl(t('rank.progress'), { done: job.doneBatches, total: job.totalBatches, evaluated: job.evaluated, insufficient: job.insufficient, failed: job.failed })}</span>
            </div>
            {running && (
              <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" onClick={() => void cancel()}>
                {t('rank.cancel')}
              </Button>
            )}
            {job.error !== undefined && <p className="ls-plan-hint ls-plan-hint--warn">{job.error}</p>}
          </div>
        )}
        {rankings.length > 0 && (
          <div className="ls-rank-history">
            <div className="ls-plan-section-title">{t('rank.history')}</div>
            <div className="ls-rank-history-list">
              {rankings.slice().reverse().map((meta) => (
                <div className="ls-rank-history-row" key={meta.id}>
                  <div className="ls-rank-history-info">
                    <p className="ls-rank-history-goal" title={meta.question}>{meta.question}</p>
                    <span className="ls-rank-history-meta">{new Date(meta.createdAt).toLocaleString()} · {tpl(t('rank.historyCounts'), {
                      evaluated: meta.counts.evaluated,
                      insufficient: meta.counts.insufficient,
                      unevaluated: meta.counts.unevaluated,
                    })}</span>
                  </div>
                  <Button
                    className="ls-btn ls-btn-ghost ls-btn-compact"
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => { onPickRanking(meta.id); onClose() }}
                  >
                    {t('rank.viewSnapshot')}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}
