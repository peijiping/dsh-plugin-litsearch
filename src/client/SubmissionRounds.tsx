import { useEffect, useState, type ReactElement } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'

import type { SubmissionRoundRef } from '../search/submission'
import type { SearchRound, TaskSummary } from '../search/types'
import { fetchSubmissionRounds, listTasks } from './api'
import { tpl, type Translate } from './locales'
import { ERROR, statusStyle } from './styles'

export interface RoundSelection extends SubmissionRoundRef {
  taskTitle: string
  index: number
}

export function roundLabel(t: Translate, round: { taskTitle: string; index: number }): string {
  return round.index === 0 ? round.taskTitle + ' · ' + t('submission.legacyRound') :
    tpl(t('submission.roundLabel'), { task: round.taskTitle, round: round.index })
}

export function SubmissionRounds({
  t, initialTaskId, initialRoundId, selected, onChange, locked,
}: {
  t: Translate
  initialTaskId: string
  initialRoundId?: string
  selected: RoundSelection[]
  onChange: (rounds: RoundSelection[]) => void
  locked?: boolean
}): ReactElement {
  const [tasks, setTasks] = useState<TaskSummary[]>([])
  const [taskId, setTaskId] = useState(initialTaskId)
  const [rounds, setRounds] = useState<SearchRound[]>([])
  const [roundId, setRoundId] = useState('')
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [roundError, setRoundError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void listTasks(controller.signal).then(setTasks).catch((error: unknown) => {
      if (!controller.signal.aborted) setListError(String(error instanceof Error ? error.message : error))
    })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!taskId) return
    const controller = new AbortController()
    setLoading(true)
    setRounds([])
    setRoundId('')
    setRoundError('')
    void fetchSubmissionRounds(taskId, controller.signal).then((entries) => {
      if (controller.signal.aborted) return
      const usable = entries.filter((round) => round.finishedAt && round.hasResults).reverse()
      setRounds(usable)
      setRoundId((taskId === initialTaskId && usable.find((round) => round.id === initialRoundId) ||
        usable[0])?.id ?? '')
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setRoundError(String(error instanceof Error ? error.message : error))
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [taskId, initialTaskId, initialRoundId])

  const round = rounds.find((entry) => entry.id === roundId)
  const task = tasks.find((entry) => entry.id === taskId)
  const already = selected.some((ref) => ref.taskId === taskId && ref.roundId === roundId)
  return (
    <div className="ls-submission-rounds" style={{ display: 'grid', gap: 12, padding: 12, borderRadius: 10, background: 'var(--ls-surface-2)', border: '1px solid var(--ls-line)' }}>
      {selected.length > 0 && (
        <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 }}>
          {selected.map((ref) => (
            <li key={ref.taskId + ':' + ref.roundId} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 10px', background: 'var(--ls-surface)', border: '1px solid var(--ls-line)', borderRadius: 8, fontSize: 12.5 }}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              {roundLabel(t, ref)}</span>
              <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" style={{ flexShrink: 0 }} type="button" disabled={locked} onClick={() => onChange(selected.filter((other) => other !== ref))}>
                {t('submission.remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: 8 }}>
        <label style={{ ...fieldStyle, flex: '1 1 220px' }}>
          {t('submission.task')}
          <select className="ls-input" value={taskId} disabled={locked} onChange={(event) => { setRoundId(''); setTaskId(event.target.value) }}>
            {!task && <option value={taskId}>{t('submission.currentTask')}</option>}
            {tasks.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
          </select>
        </label>
        <label style={{ ...fieldStyle, flex: '1 1 160px' }}>
          {t('submission.round')}
          <select className="ls-input" value={roundId} disabled={locked || loading || rounds.length === 0} onChange={(event) => setRoundId(event.target.value)}>
            {rounds.length === 0 && <option value="">{t(loading ? 'submission.loading' : 'submission.noRounds')}</option>}
            {rounds.map((entry) => <option key={entry.id} value={entry.id}>{entry.index === 0 ? t('submission.legacyRound') : tpl(t('submission.roundNumber'), { round: entry.index })} · {t('task.status.' + entry.status)}</option>)}
          </select>
        </label>
        <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" disabled={locked || !round || already || selected.length >= 50}
          onClick={() => {
            if (round) onChange([...selected, { taskId, roundId, index: round.index, taskTitle: task?.title ?? t('submission.currentTask') }])
          }}
        >{t(already ? 'submission.addedRound' : 'submission.addRound')}</Button>
      </div>
      {(listError || roundError) && <div role="alert" style={{ color: ERROR }}>{roundError || listError}</div>}
      {selected.length === 0 && <div style={statusStyle}>{t('submission.chooseRounds')}</div>}
    </div>
  )
}

export const fieldStyle = { display: 'grid', gap: 4, minWidth: 0 } as const
