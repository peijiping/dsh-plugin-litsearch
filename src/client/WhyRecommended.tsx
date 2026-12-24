import { useEffect, useState, type ReactElement } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ReasonCardResult, ReasonEntry, ReasonEvidence, ReasonGroup } from '../search/ranking'
import { explainPaperReason } from './api'
import { SpinnerIcon } from './icons'
import { tpl, type Translate } from './locales'

interface Props {
  t: Translate
  taskId: string
  rankingId: string
  paperId: string
  paperTitle: string
  paperAbstract: string
  onClose(): void
}

const GROUP_ORDER: readonly ReasonGroup[] = ['matches', 'mismatches', 'unknown']

function evidenceSnippet(t: Translate, text: string, evidence: ReasonEvidence): ReactElement {
  if (!evidence.verified || evidence.offset < 0 || text === '') {
    return <span className="ls-reason-quote">{tpl(t('rank.reason.unverifiedQuote'), { quote: evidence.quote })}</span>
  }
  const start = Math.max(0, evidence.offset - 60)
  const end = Math.min(text.length, evidence.offset + evidence.quote.length + 60)
  const before = text.slice(start, evidence.offset)
  const matched = text.slice(evidence.offset, evidence.offset + evidence.quote.length)
  const after = text.slice(evidence.offset + evidence.quote.length, end)
  return (
    <span className="ls-reason-quote">
      {start > 0 ? '…' : ''}{before}<mark>{matched}</mark>{after}{end < text.length ? '…' : ''}
    </span>
  )
}

function EntryRow({ t, entry, paperTitle, paperAbstract }: { t: Translate; entry: ReasonEntry; paperTitle: string; paperAbstract: string }): ReactElement {
  const evidence = entry.evidence
  const sourceText = evidence?.field === 'title' ? paperTitle : evidence?.field === 'abstract' ? paperAbstract : ''
  return (
    <div className="ls-reason-entry">
      <div className="ls-reason-entry-head">
        <strong>{entry.claim || t(`rank.group.${entry.group}`)}</strong>
        {evidence !== undefined && (
          <span className={`ls-rank-badge ${evidence.verified ? 'ls-rank-badge--ok' : 'ls-rank-badge--warn'}`}>
            {evidence.verified ? tpl(t('rank.reason.verified'), { field: evidence.field, offset: evidence.offset }) : t('rank.reason.unverified')}
          </span>
        )}
      </div>
      <div className="ls-reason-explanation">{entry.explanation}</div>
      {evidence !== undefined && (
        <div className="ls-reason-evidence">
          {sourceText !== '' ? evidenceSnippet(t, sourceText, evidence) : <span className="ls-reason-quote">{evidence.quote}</span>}
        </div>
      )}
      {entry.note !== undefined && <div className="ls-plan-hint ls-plan-hint--warn">{entry.note}</div>}
    </div>
  )
}

/** B02 推荐理由弹窗：左列已证实 / 右列疑点与未知，引文由 Host 核对并高亮。 */
export function WhyRecommended({ t, taskId, rankingId, paperId, paperTitle, paperAbstract, onClose }: Props): ReactElement {
  const [card, setCard] = useState<ReasonCardResult | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')

  const load = async (force: boolean): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const result = await explainPaperReason(taskId, rankingId, paperId, force)
      setCard(result)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, rankingId, paperId])

  const grouped = (group: ReasonGroup): ReasonEntry[] => (card?.entries ?? []).filter((entry) => entry.group === group)

  return (
    <Modal
      open
      className="ls-root ls-modal ls-reason-modal"
      title={tpl(t('rank.reason.title'), { title: paperTitle.slice(0, 60) })}
      closeLabel={t('rounds.close')}
      onClose={onClose}
      footer={<div className="ls-search-modal-footer">
        <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" onClick={onClose}>
          {t('rank.close')}
        </Button>
        <Button
          className="ls-btn ls-btn-ghost ls-btn-compact"
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void load(true)}
        >
          {t('rank.reason.regenerate')}
        </Button>
      </div>}
    >
      <div className="ls-reason-body">
        {busy && <p role="status"><SpinnerIcon /> {t('rank.reason.loading')}</p>}
        {error !== '' && <p role="alert" className="ls-task-error">{error}</p>}
        {card !== null && !busy && (
          <>
            <div className="ls-reason-meta">
              <span className="ls-rank-badge">{tpl(t('rank.reason.basis'), { basis: card.basis === 'abstract' ? t('rank.reason.basisAbstract') : card.basis === 'title' ? t('rank.reason.basisTitle') : t('rank.reason.basisFulltext') })}</span>
              {card.basis !== 'fulltext' && <span className="ls-plan-hint">{t('rank.reason.basisNote')}</span>}
              {card.stale && <span className="ls-rank-badge ls-rank-badge--warn">{t('rank.reason.stale')}</span>}
            </div>
            {card.entries.length === 0 && <p className="ls-plan-hint">{t('rank.reason.empty')}</p>}
            <div className="ls-reason-columns">
              <section>
                <h4>{t('rank.group.matches')}</h4>
                {grouped('matches').length === 0 && <p className="ls-plan-hint">{t('rank.reason.none')}</p>}
                {grouped('matches').map((entry) => (
                  <EntryRow key={entry.id} t={t} entry={entry} paperTitle={paperTitle} paperAbstract={paperAbstract} />
                ))}
              </section>
              <section>
                <h4>{t('rank.group.mismatches')} / {t('rank.group.unknown')}</h4>
                {grouped('mismatches').map((entry) => (
                  <EntryRow key={entry.id} t={t} entry={entry} paperTitle={paperTitle} paperAbstract={paperAbstract} />
                ))}
                {grouped('unknown').map((entry) => (
                  <EntryRow key={entry.id} t={t} entry={entry} paperTitle={paperTitle} paperAbstract={paperAbstract} />
                ))}
                {grouped('mismatches').length === 0 && grouped('unknown').length === 0 && <p className="ls-plan-hint">{t('rank.reason.none')}</p>}
              </section>
            </div>
            <p className="ls-plan-hint">{t('rank.reason.verifyHint')}</p>
          </>
        )}
      </div>
    </Modal>
  )
}
