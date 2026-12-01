import type { ReactElement } from 'react'
import type { ResearchOptions } from '../search/research-options'
import type { ReproductionPlan, SourceId } from '../search/types'
import { inspectQuery } from '../search/query-adapter'
import type { QueryDraft } from './QueryEditor'
import type { Translate } from './locales'

const EMPTY: ReproductionPlan = { reference: '', databases: [], platform: '', searchDate: '', dateFrom: '', dateTo: '', language: '', types: '', query: '' }
const fieldStyle = { display: 'grid', gap: 4, minWidth: 0 } as const
export function ResearchFields({ value, onChange, t }: { value: ResearchOptions; onChange(patch: ResearchOptions): void; t: Translate }): ReactElement {
  const plan = value.reproduction
  const change = (patch: Partial<ReproductionPlan>) => onChange({ reproduction: { ...(plan || EMPTY), ...patch } })
  return <div style={{ display: 'grid', gap: 8, fontSize: 12 }}>
    <label style={fieldStyle}>{t('research.mode')}
      <select value={value.collectionMode ?? 'preview'} onChange={(e) => onChange({ collectionMode: e.target.value as 'preview' | 'continuous' })}>
        <option value="preview">{t('research.preview')}</option><option value="continuous">{t('research.continuous')}</option>
      </select>
    </label>
    <details open={value.collectionMode === 'continuous' ? true : undefined}>
      <summary>{t('research.budgets')}</summary>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
        <label style={fieldStyle}>{t('research.limit')}<input aria-label={t('research.limit')} type="number" min={1} max={50000} value={value.collectionLimit ?? ''} placeholder={t('research.defaultLimit')} onChange={(e) => onChange({ collectionLimit: e.target.value === '' ? undefined : Number(e.target.value) })} /></label>
        <label style={fieldStyle}>{t('research.pageBudget')}<input aria-label={t('research.pageBudget')} type="number" min={1} max={1000} value={value.pageBudget ?? 100} onChange={(e) => onChange({ pageBudget: Number(e.target.value) })} /></label>
      </div>
      <p>{t('research.budgetHelp')}</p>
    </details>
    <label><input type="checkbox" checked={!!plan} onChange={(e) => onChange({ reproduction: e.target.checked ? { ...EMPTY, databases: [] } : null })} /> {t('research.reproduce')}</label>
    {plan && <div style={{ display: 'grid', gap: 8, padding: 8, border: '1px solid var(--ls-line)', borderRadius: 6 }}>
      <p style={{ margin: 0 }}>{t('research.planHelp')}</p>
      {(['reference', 'platform', 'searchDate', 'dateFrom', 'dateTo', 'language', 'types'] as const).map((key) => <label key={key} style={fieldStyle}>{t('research.' + key)}<input type={['searchDate', 'dateFrom', 'dateTo'].includes(key) ? 'date' : 'text'} maxLength={1000} value={plan[key]} onChange={(e) => change({ [key]: e.target.value })} /></label>)}
      <label style={fieldStyle}>{t('research.databases')}<input value={plan.databases.join(', ')} onChange={(e) => change({ databases: e.target.value.split(/[,，;；]/u).map((x) => x.trim()) })} onBlur={() => change({ databases: plan.databases.filter(Boolean) })} /></label>
      <label style={fieldStyle}>{t('research.query')}<textarea rows={3} maxLength={10000} value={plan.query} onChange={(e) => change({ query: e.target.value })} /></label>
      <label style={fieldStyle}>{t('research.expectedDeduped')}<input type="number" min={0} value={plan.expectedDeduped ?? ''} onChange={(e) => change({ expectedDeduped: e.target.value === '' ? undefined : Number(e.target.value) })} /></label>
    </div>}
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
