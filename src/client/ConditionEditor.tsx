import { ResearchFields, QueryPreflight } from './ResearchFields'
import type { ResearchOptions } from '../search/research-options'
/**
 * 任务条件编辑器：在任务 tab 内改检索式、数据源、条数、年份与排序。
 *
 * 保存走 PATCH /tasks/:id，带 rev 做乐观并发；运行中的任务由 TaskPane
 * 隐藏入口，避免 Host 侧冲突错误。
 */

import { useState, type CSSProperties, type ReactElement } from 'react'

import { Button, Input, Modal, Pill } from '@deepseek-ai/dsh-client-ui-primitives'

import { MAX_LIMIT } from '../search/config'
import type { SortMode, SourceId, TaskDetail, TaskLanguage } from '../search/types'
import { SOURCE_IDS, TASK_LANGUAGES } from '../search/types'
import { updateTask, type TaskConditionsPatch } from './api'
import { useHealth } from './health'
import { tpl, type Translate } from './locales'
import { sourceSyntaxTitle, SyntaxHint } from './SyntaxHint'
import {
  draftsFromQueries,
  newQuery,
  QueryEditor,
  toQueryBodies,
  type QueryDraft,
} from './QueryEditor'
import { ERROR, linkButtonStyle, sourceRowStyle } from './styles'

const LANGUAGES = TASK_LANGUAGES
const SORTS: readonly SortMode[] = ['relevance', 'citations', 'year']

interface Props {
  t: Translate
  detail: TaskDetail
  focusLimit?: boolean
  onSaved(): void
  onCancel(): void
}

function parseYear(value: string): number | null | undefined {
  const text = value.trim()
  if (text === '') return null
  const year = Number.parseInt(text, 10)
  return Number.isInteger(year) && year >= 1 && year <= 9999 ? year : undefined
}

function splitTypes(value: string): string[] {
  const seen = new Set<string>()
  for (const raw of value.split(',')) {
    const type = raw.trim().slice(0, 40)
    if (type !== '') seen.add(type)
    if (seen.size >= 20) break
  }
  return [...seen]
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ConditionEditor({ t, detail, focusLimit, onSaved, onCancel }: Props): ReactElement {
  const health = useHealth()
  const [research, setResearch] = useState<ResearchOptions>(() => ({ collectionMode: detail.conditions.collectionMode, collectionLimit: detail.conditions.collectionLimit, pageBudget: detail.conditions.pageBudget }))
  const [drafts, setDrafts] = useState<QueryDraft[]>(() =>
    draftsFromQueries(detail.conditions.queries),
  )
  const [sources, setSources] = useState<SourceId[]>([...detail.conditions.sources])
  const [pageSize, setPageSize] = useState(String(detail.conditions.pageSize))
  const [yearFrom, setYearFrom] = useState(
    detail.conditions.yearFrom === undefined ? '' : String(detail.conditions.yearFrom),
  )
  const [yearTo, setYearTo] = useState(
    detail.conditions.yearTo === undefined ? '' : String(detail.conditions.yearTo),
  )
  const [openAccessOnly, setOpenAccessOnly] = useState(detail.conditions.openAccessOnly)
  const [language, setLanguage] = useState<TaskLanguage>(detail.conditions.language)
  const [sort, setSort] = useState<SortMode>(detail.conditions.sort)
  const [types, setTypes] = useState((detail.conditions.types ?? []).join(', '))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const patchQuery = (index: number, patch: Partial<QueryDraft>): void => {
    setDrafts((previous) =>
      previous.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)),
    )
  }

  const toggleSource = (id: SourceId): void => {
    setSources((previous) => {
      if (previous.includes(id)) {
        return previous.length === 1 ? previous : previous.filter((source) => source !== id)
      }
      return SOURCE_IDS.filter((source) => source === id || previous.includes(source))
    })
  }

  const save = (): void => {
    if (saving) return
    const bodies = toQueryBodies(drafts)
    if (!bodies.some((body) => body.enabled !== false)) {
      setError(t('condition.needQuery'))
      return
    }
    const size = Number.parseInt(pageSize, 10)
    if (!Number.isInteger(size) || size < 1 || size > MAX_LIMIT) {
      setError(tpl(t('condition.invalidPageSize'), { max: MAX_LIMIT }))
      return
    }
    const from = parseYear(yearFrom)
    const to = parseYear(yearTo)
    if (from === undefined || to === undefined) {
      setError(t('condition.invalidYear'))
      return
    }
    if (from !== null && to !== null && from > to) {
      setError(t('condition.invalidYear'))
      return
    }

    const conditions: TaskConditionsPatch = {
      ...research,
      queries: bodies,
      sources,
      pageSize: size,
      yearFrom: from,
      yearTo: to,
      openAccessOnly,
      language,
      sort,
      types: splitTypes(types),
    }
    setSaving(true)
    setError(null)
    void updateTask(detail.id, { conditions, rev: detail.rev })
      .then(() => onSaved())
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setSaving(false))
  }

  return (
    <Modal
      open
      onClose={onCancel}
      title={t('condition.title')}
      className={`${WIDE_MODAL_CLASS} ls-modal`}
      footer={
        <div className="ls-dialog-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onCancel}>
            {t('condition.cancel')}
          </Button>
          <Button className="ls-btn ls-btn-primary ls-btn-compact" variant="primary" size="sm" type="button" disabled={saving} onClick={save}>
            {saving ? t('condition.saving') : t('condition.save')}
          </Button>
        </div>
      }
    >
      <style>{WIDE_MODAL_CSS}</style>
      <div className="ls-condition-body" style={BODY_STYLE}>
        <div className="ls-condition-queries" style={QUERY_LIST_STYLE}>
          {drafts.map((draft, index) => (
            <QueryEditor
              key={index}
              t={t}
              index={index}
              draft={draft}
              canRemove={drafts.length > 1}
              onChange={(patch) => patchQuery(index, patch)}
              onRemove={() => setDrafts((previous) => previous.filter((_, i) => i !== index))}
            />
          ))}
          <button
            type="button"
            className="ls-query-add ls-dialog-action"
            style={linkButtonStyle}
            onClick={() => setDrafts((previous) => [...previous, newQuery()])}
          >
            {t('search.addQuery')}
          </button>
        </div>

        <div className="ls-condition-sources" style={sourceRowStyle}>
          <span style={FIELD_LABEL_STYLE}>{t('search.sources')}</span>
          {SOURCE_IDS.map((id) => (
            <span key={id} title={sourceSyntaxTitle(health?.sources, id)}>
              <Pill className="ls-pill-source"
                type="button"
                active={sources.includes(id)}
                aria-pressed={sources.includes(id)}
                onClick={() => toggleSource(id)}
              >
                {t(`source.${id}`)}
              </Pill>
            </span>
          ))}
        </div>

        <ResearchFields t={t} value={research} onChange={(patch) => setResearch((old) => ({ ...old, ...patch }))} budgetsOpen={focusLimit === true} {...(focusLimit === undefined ? {} : { focusLimit })} {...(health === null ? {} : { defaultLimit: health.settings.taskMaxPapers })} />
        <QueryPreflight t={t} drafts={drafts} sources={sources} />
        <SyntaxHint
          t={t}
          sources={sources}
          texts={drafts.filter((draft) => draft.enabled).map((draft) => draft.text)}
          infos={health?.sources}
        />

        <div className="ls-condition-fields" style={ROW_STYLE}>
          <label style={FIELD_STYLE}>
            <span style={FIELD_LABEL_STYLE}>{t('condition.pageSize')}</span>
            <Input
              type="number"
              min={1}
              max={MAX_LIMIT}
              value={pageSize}
              style={NUMBER_INPUT_STYLE}
              onChange={(event) => setPageSize(event.target.value)}
            />
          </label>
          <label style={FIELD_STYLE}>
            <span style={FIELD_LABEL_STYLE}>{t('condition.yearFrom')}</span>
            <Input
              inputMode="numeric"
              placeholder="2000"
              value={yearFrom}
              style={NUMBER_INPUT_STYLE}
              onChange={(event) => setYearFrom(event.target.value)}
            />
          </label>
          <label style={FIELD_STYLE}>
            <span style={FIELD_LABEL_STYLE}>{t('condition.yearTo')}</span>
            <Input
              inputMode="numeric"
              placeholder="2026"
              value={yearTo}
              style={NUMBER_INPUT_STYLE}
              onChange={(event) => setYearTo(event.target.value)}
            />
          </label>
        </div>

        <div className="ls-condition-fields" style={ROW_STYLE}>
          <label style={CHECK_STYLE}>
            <input
              type="checkbox"
              checked={openAccessOnly}
              onChange={(event) => setOpenAccessOnly(event.target.checked)}
            />
            {t('condition.openAccess')}
          </label>
          <label style={FIELD_STYLE}>
            <span style={FIELD_LABEL_STYLE}>{t('filter.language')}</span>
            <select
              style={SELECT_STYLE}
              value={language}
              onChange={(event) => setLanguage(event.target.value as TaskLanguage)}
            >
              {LANGUAGES.map((value) => (
                <option key={value} value={value}>
                  {t(`lang.${value}`)}
                </option>
              ))}
            </select>
          </label>
          <label style={FIELD_STYLE}>
            <span style={FIELD_LABEL_STYLE}>{t('filter.sort')}</span>
            <select
              style={SELECT_STYLE}
              value={sort}
              onChange={(event) => setSort(event.target.value as SortMode)}
            >
              {SORTS.map((value) => (
                <option key={value} value={value}>
                  {t(`sort.${value}`)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label style={{ ...FIELD_STYLE, flexDirection: 'column', alignItems: 'stretch' }}>
          <span style={FIELD_LABEL_STYLE}>{t('condition.types')}</span>
          <Input
            value={types}
            placeholder={t('condition.typesPlaceholder')}
            onChange={(event) => setTypes(event.target.value)}
          />
        </label>

        {error !== null && <div style={{ fontSize: 12, color: ERROR }}>{error}</div>}
      </div>
    </Modal>
  )
}

const BODY_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  maxHeight: '60vh',
  overflowY: 'auto',
}

/** 宿主 Modal 默认宽度 min(380px,100%)，条件编辑器字段较多，单独放宽。 */
const WIDE_MODAL_CLASS = 'ls-root litsearch-condition-modal'
const WIDE_MODAL_CSS = `
.litsearch-condition-modal{width:min(680px,calc(100vw - 48px))}
`

const QUERY_LIST_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
}

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
}

const FIELD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
}

const FIELD_LABEL_STYLE: CSSProperties = {
  fontSize: 14,
  fontWeight: 600,
  color: 'var(--ls-ink-1)',
  whiteSpace: 'nowrap',
}

const NUMBER_INPUT_STYLE: CSSProperties = {
  width: 64,
  fontSize: 12,
}

const SELECT_STYLE: CSSProperties = {
  fontSize: 12,
  padding: '2px 4px',
  borderRadius: 4,
  border: '1px solid var(--ls-line-strong)',
  background: 'transparent',
  color: 'inherit',
}

const CHECK_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  fontSize: 12,
}
