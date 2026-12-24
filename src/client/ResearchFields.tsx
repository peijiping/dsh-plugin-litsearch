import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ResearchOptions } from '../search/research-options'
import { DEFAULT_TASK_MAX_PAPERS } from '../search/config'
import type { SourceId } from '../search/types'
import { inspectQuery } from '../search/query-adapter'
import type { QueryDraft } from './QueryEditor'
import { tpl, type Translate } from './locales'

const DEFAULT_PAGE_BUDGET = 100
const LIMIT_MAX = 50_000
const PAGE_BUDGET_MAX = 1_000

const fieldStyle = { display: 'grid', gap: 4, minWidth: 0 } as const
const modeTitleStyle = { fontSize: 14, fontWeight: 600, color: 'var(--ls-ink-1)' } as const
const optionTitleStyle = { display: 'block', fontSize: 13.5, fontWeight: 600 } as const
const modeOptionStyle = (checked: boolean) => ({
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr)',
  gap: 8,
  alignItems: 'start',
  padding: '8px 10px',
  border: `1px solid ${checked ? 'var(--ls-accent-line)' : 'var(--ls-line)'}`,
  borderRadius: 8,
  background: checked ? 'var(--ls-accent-soft)' : 'var(--ls-surface)',
  cursor: 'pointer',
}) as const
const modeHintStyle = { display: 'block', color: 'var(--ls-ink-2)', lineHeight: 1.5, marginTop: 2 } as const

export function ResearchFields({ value, onChange, t, defaultLimit, budgetsOpen, focusLimit }: { value: ResearchOptions; onChange(patch: ResearchOptions): void; t: Translate; defaultLimit?: number; budgetsOpen?: boolean; focusLimit?: boolean }): ReactElement {
  const mode = value.collectionMode ?? 'preview'
  const effectiveLimit = value.collectionLimit ?? defaultLimit ?? DEFAULT_TASK_MAX_PAPERS
  const effectivePageBudget = value.pageBudget ?? DEFAULT_PAGE_BUDGET
  const [limitText, setLimitText] = useState(String(effectiveLimit))
  const [budgetText, setBudgetText] = useState(String(effectivePageBudget))
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const limitInputRef = useRef<HTMLInputElement>(null)
  useEffect(() => setLimitText(String(effectiveLimit)), [effectiveLimit])
  useEffect(() => setBudgetText(String(effectivePageBudget)), [effectivePageBudget])
  useEffect(() => {
    if (focusLimit !== true) return undefined
    if (detailsRef.current) detailsRef.current.open = true
    const timer = setTimeout(() => {
      const input = limitInputRef.current
      if (input === null) return
      input.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
      input.focus({ preventScroll: true })
      input.select()
    }, 60)
    return () => clearTimeout(timer)
  }, [focusLimit])
  const commitNumber = (text: string, max: number, apply: (n: number | undefined) => void): void => {
    if (text.trim() === '') return
    const parsed = Number(text)
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= max) apply(parsed)
  }
  const resetInvalid = (text: string, max: number, fallback: number, apply: (n: number | undefined) => void, setText: (text: string) => void): void => {
    if (text.trim() === '') {
      apply(undefined)
      setText(String(fallback))
      return
    }
    const parsed = Number(text)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) setText(String(fallback))
  }
  return <div style={{ display: 'grid', gap: 8, fontSize: 12 }}>
    <div style={{ display: 'grid', gap: 6 }}>
      <span style={modeTitleStyle}>{t('research.mode')}</span>
      <div className="ls-research-modes" role="radiogroup" aria-label={t('research.mode')}>
        <label style={modeOptionStyle(mode === 'preview')}>
          <input type="radio" name="dsh-litsearch-collection-mode" value="preview" checked={mode === 'preview'} onChange={() => onChange({ collectionMode: 'preview' })} />
          <span style={{ minWidth: 0 }}>
            <span style={optionTitleStyle}>{t('research.preview')}</span>
            <span style={modeHintStyle}>{t('research.previewHint')}</span>
          </span>
        </label>
        <label style={modeOptionStyle(mode === 'continuous')}>
          <input type="radio" name="dsh-litsearch-collection-mode" value="continuous" checked={mode === 'continuous'} onChange={() => onChange({ collectionMode: 'continuous' })} />
          <span style={{ minWidth: 0 }}>
            <span style={optionTitleStyle}>{t('research.continuous')}</span>
            <span style={modeHintStyle}>{t('research.continuousHint')}</span>
          </span>
        </label>
      </div>
    </div>
    <details
      ref={detailsRef}
      open={focusLimit === true || budgetsOpen === true || value.collectionMode === 'continuous' ? true : undefined}
      style={focusLimit === true ? { border: '2px solid var(--ls-accent)', borderRadius: 8, padding: '6px 10px 8px', background: 'var(--ls-accent-soft)' } : undefined}
    >
      <summary>{t('research.budgets')}</summary>
      {focusLimit === true && (
        <p role="status" style={{ margin: '6px 0 8px', fontWeight: 600, color: 'var(--ls-accent-ink)' }}>{t('research.adjustLimitHint')}</p>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
        <label style={fieldStyle}>{t('research.limit')}<input ref={limitInputRef} aria-label={t('research.limit')} type="number" min={1} max={LIMIT_MAX} value={limitText} onChange={(e) => { setLimitText(e.target.value); commitNumber(e.target.value, LIMIT_MAX, (collectionLimit) => onChange({ collectionLimit })) }} onBlur={() => resetInvalid(limitText, LIMIT_MAX, effectiveLimit, (collectionLimit) => onChange({ collectionLimit }), setLimitText)} /></label>
        <label style={fieldStyle}>{t('research.pageBudget')}<input aria-label={t('research.pageBudget')} type="number" min={1} max={PAGE_BUDGET_MAX} value={budgetText} onChange={(e) => { setBudgetText(e.target.value); commitNumber(e.target.value, PAGE_BUDGET_MAX, (pageBudget) => onChange({ pageBudget })) }} onBlur={() => resetInvalid(budgetText, PAGE_BUDGET_MAX, effectivePageBudget, (pageBudget) => onChange({ pageBudget }), setBudgetText)} /></label>
      </div>
      <p>{tpl(t('research.budgetHelp'), { limit: effectiveLimit })}</p>
    </details>

  </div>
}

export function QueryPreflight({ drafts, sources, t }: { drafts: readonly QueryDraft[]; sources: readonly SourceId[]; t: Translate }): ReactElement | null {
  const rows = drafts.filter((d) => d.enabled && d.text.trim()).flatMap((draft, index) => sources.map((source) => ({ source, name: draft.name || String(index + 1), ...inspectQuery(source, draft) })))
  if (!rows.length) return null
  return <details style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
    <summary>{t('research.preflight')}{rows.some((r) => r.issues.length) ? ' · ' + t('research.needsCheck') : ''}</summary>
    <p>{t('research.preflightHelp')}</p>
    {rows.map((r, index) => <div key={index} style={{ borderTop: '1px solid var(--ls-line)', padding: '6px 0' }}>
      <strong>{t('source.' + r.source)} · {r.name}</strong><div><code>{r.query}</code></div>
      {r.issues.map((issue) => <div key={issue} style={{ color: 'var(--ls-warn)' }}>{t('research.issue.' + issue)}</div>)}
    </div>)}
  </details>
}
