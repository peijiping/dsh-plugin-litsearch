import type { ReactElement } from 'react'
import type { ResearchOptions } from '../search/research-options'
import type { SourceId } from '../search/types'
import { inspectQuery } from '../search/query-adapter'
import type { QueryDraft } from './QueryEditor'
import type { Translate } from './locales'

const fieldStyle = { display: 'grid', gap: 4, minWidth: 0 } as const
const modeTitleStyle = { fontSize: 14, fontWeight: 700, color: 'var(--ls-ink-1)' } as const
const optionTitleStyle = { display: 'block', fontSize: 13.5, fontWeight: 700 } as const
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

export function ResearchFields({ value, onChange, t }: { value: ResearchOptions; onChange(patch: ResearchOptions): void; t: Translate }): ReactElement {
  const mode = value.collectionMode ?? 'preview'
  return <div style={{ display: 'grid', gap: 8, fontSize: 12 }}>
    <div style={{ display: 'grid', gap: 6 }}>
      <span style={modeTitleStyle}>{t('research.mode')}</span>
      <div style={{ display: 'grid', gap: 6 }} role="radiogroup" aria-label={t('research.mode')}>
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
    <details open={value.collectionMode === 'continuous' ? true : undefined}>
      <summary>{t('research.budgets')}</summary>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
        <label style={fieldStyle}>{t('research.limit')}<input aria-label={t('research.limit')} type="number" min={1} max={50000} value={value.collectionLimit ?? ''} placeholder={t('research.defaultLimit')} onChange={(e) => onChange({ collectionLimit: e.target.value === '' ? undefined : Number(e.target.value) })} /></label>
        <label style={fieldStyle}>{t('research.pageBudget')}<input aria-label={t('research.pageBudget')} type="number" min={1} max={1000} value={value.pageBudget ?? 100} onChange={(e) => onChange({ pageBudget: Number(e.target.value) })} /></label>
      </div>
      <p>{t('research.budgetHelp')}</p>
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
