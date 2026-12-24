import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { SOURCE_IDS, type SearchPlan, type SearchStrategy, type SourceId, type TaskDetail } from '../search/types'
import { SOURCE_CAPABILITIES } from '../search/source-capabilities'
import { previewQuery } from '../search/query-adapter'
import {
  ackDisabledTerm,
  addManualBlock,
  addPlanItem,
  addTerm,
  answerQuestion,
  createManualPlan,
  defaultPlanSources,
  generateBlockText,
  manualBlockConflicts,
  overlappingBlockPairs,
  planToConditions,
  recommendedSources,
  removeBlock,
  removeDisabledTerm,
  removePlanItem,
  removeTerm,
  resolveBlockText,
  restorePlanItem,
  setBlockManual,
  setGoal,
  toggleTerm,
  updateBlock,
  type PlanItemList,
} from '../search/plan'
import { createTask, fetchCoverageCapabilities, generatePlan, savePlanDraft } from './api'
import type { CoverageCapabilitySummary } from '../search/coverage'
import { ResearchFields } from './ResearchFields'
import type { ResearchOptions } from '../search/research-options'
import { tpl, type Translate } from './locales'

export interface PlanTaskContext {
  id: string
  title: string
  rev: number
}

export interface NewTaskPlanPageProps {
  t: Translate
  defaultSources?: readonly SourceId[]
  /** 插件设置的本轮默认保存上限，仅用于占位提示。 */
  defaultLimit?: number
  initialPlan?: SearchPlan
  /** 初始步骤（1-4），未指定时编辑已有方案默认停在第 4 步。 */
  initialStep?: number
  /** 高亮并聚焦「本轮最多保存篇数」输入框，用于从「调整保存上限」入口进入。 */
  focusLimit?: boolean
  taskContext?: PlanTaskContext
  onOpenTask(id: string, title: string): void
  /** 入口页下方展示的内容（主页传入历史任务列表）。 */
  history?: ReactNode
  onCancel?(): void
  onSaved?(detail: TaskDetail): void
  headerExtra?: ReactNode
}

const STRATEGIES: readonly SearchStrategy[] = ['quick', 'review', 'exhaustive']

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function formatRange(conditions: { yearFrom?: number; yearTo?: number }): string {
  if (conditions.yearFrom !== undefined && conditions.yearTo !== undefined) {
    return `${conditions.yearFrom}–${conditions.yearTo}`
  }
  if (conditions.yearFrom !== undefined) return `${conditions.yearFrom}–`
  if (conditions.yearTo !== undefined) return `–${conditions.yearTo}`
  return ''
}

const LIST_META: Record<PlanItemList, { field: string; label: string; titleKey: string }> = {
  constraints: { field: 'other', label: '其他要求', titleKey: 'plan.constraints' },
  preferences: { field: 'preference', label: '偏好', titleKey: 'plan.preferences' },
  exclusions: { field: 'exclusion', label: '排除条件', titleKey: 'plan.exclusions' },
}

export function NewTaskPlanPage({
  t,
  defaultSources,
  defaultLimit,
  initialPlan,
  initialStep,
  focusLimit,
  taskContext,
  onOpenTask,
  history,
  onCancel,
  onSaved,
  headerExtra,
}: NewTaskPlanPageProps) {
  const [mode, setMode] = useState<'ai' | 'manual'>(initialPlan?.mode === 'manual' ? 'manual' : 'ai')
  const [plan, setPlan] = useState<SearchPlan | null>(initialPlan ?? null)
  const [step, setStep] = useState(initialStep ?? (initialPlan !== undefined ? 4 : 0))
  const [request, setRequest] = useState(initialPlan?.request ?? '')
  const [editingRequest, setEditingRequest] = useState(false)
  const [title, setTitle] = useState(taskContext?.title ?? '')
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ id: string; title: string; version: number; runNow: boolean } | null>(null)
  const [editingItem, setEditingItem] = useState<{ id: string; value: string } | null>(null)
  const [addingList, setAddingList] = useState<PlanItemList | null>(null)
  const [addValue, setAddValue] = useState('')
  const [addTermConcept, setAddTermConcept] = useState<string | null>(null)
  const [addTermValue, setAddTermValue] = useState('')
  const [overrideEdit, setOverrideEdit] = useState<{ blockId: string; source: SourceId; text: string } | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const now = useMemo(() => new Date(), [plan?.updatedAt])

  const conditions = useMemo(() => {
    if (plan === null) return null
    try {
      return planToConditions(plan, { now, base: { pageSize: 20, sort: 'relevance' } })
    } catch {
      return null
    }
  }, [plan, now])

  const enabledBlockCount = useMemo(
    () => (conditions?.queries ?? []).filter((query) => query.enabled && query.text.trim() !== '').length,
    [conditions],
  )

  const execution = useMemo<ResearchOptions>(
    () => ({
      ...(plan?.collectionMode === undefined ? {} : { collectionMode: plan.collectionMode }),
      ...(plan?.collectionLimit === undefined ? {} : { collectionLimit: plan.collectionLimit }),
      ...(plan?.pageBudget === undefined ? {} : { pageBudget: plan.pageBudget }),
    }),
    [plan],
  )
  const effectiveMode = conditions?.collectionMode ?? 'preview'
  const [capability, setCapability] = useState<CoverageCapabilitySummary | null>(null)
  useEffect(() => {
    if (step !== 3) return undefined
    const controller = new AbortController()
    void fetchCoverageCapabilities(undefined, controller.signal, {
      collectionMode: effectiveMode,
      collectionLimit: execution.collectionLimit ?? null,
      pageBudget: execution.pageBudget ?? null,
    })
      .then((summary) => { if (!controller.signal.aborted) setCapability(summary) })
      .catch(() => { if (!controller.signal.aborted) setCapability(null) })
    return () => controller.abort()
  }, [step, effectiveMode, execution.collectionLimit, execution.pageBudget])

  const resetToEntry = () => {
    abortRef.current?.abort()
    setPlan(null)
    setStep(0)
    setError(null)
    setSaved(null)
    setTitle(taskContext?.title ?? '')
    setMode('ai')
    setEditingRequest(false)
  }

  const startManual = () => {
    const baseSources = defaultSources !== undefined && defaultSources.length > 0 ? defaultSources : defaultPlanSources()
    setPlan(createManualPlan('', { sources: baseSources }))
    setMode('manual')
    setSaved(null)
    setError(null)
    setStep(1)
  }

  const runGenerate = async () => {
    const trimmed = request.trim()
    if (trimmed === '') {
      setError(t('plan.error.emptyRequest'))
      return
    }
    setGenerating(true)
    setError(null)
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const result = await generatePlan(trimmed, controller.signal)
      const next = result.plan
      next.request = trimmed
      next.version = 1
      setPlan(next)
      if (title.trim() === '' && next.title !== undefined && next.title !== '') setTitle(next.title)
      setMode('ai')
      setStep(1)
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(tpl(t('plan.error.generate'), { message: errorMessage(err) }))
      }
    } finally {
      setGenerating(false)
    }
  }

  const updatePlan = (next: SearchPlan) => {
    setPlan(next)
    setError(null)
  }

  const patchExecution = (patch: ResearchOptions) => {
    if (plan === null) return
    const next: SearchPlan = { ...plan, updatedAt: new Date().toISOString() }
    if ('collectionMode' in patch) {
      if (patch.collectionMode === undefined) delete next.collectionMode
      else next.collectionMode = patch.collectionMode
    }
    if ('collectionLimit' in patch) {
      if (patch.collectionLimit === undefined) delete next.collectionLimit
      else next.collectionLimit = patch.collectionLimit
    }
    if ('pageBudget' in patch) {
      if (patch.pageBudget === undefined) delete next.pageBudget
      else next.pageBudget = patch.pageBudget
    }
    updatePlan(next)
  }

  const validateForSave = (): boolean => {
    if (plan === null) return false
    const enabled = plan.blocks.filter((block) => block.enabled && resolveBlockText(plan, block).trim() !== '')
    if (enabled.length === 0) {
      setError(t('plan.error.emptyQuery'))
      return false
    }
    if (plan.sources.length === 0) {
      setError(t('plan.error.noSources'))
      return false
    }
    return true
  }

  const save = async (runNow: boolean) => {
    if (plan === null || saving) return
    if (!validateForSave()) return
    setSaving(true)
    setError(null)
    const version = taskContext !== undefined ? plan.version + 1 : plan.version
    const planToSave: SearchPlan = { ...plan, version }
    try {
      if (taskContext !== undefined) {
        const detail = await savePlanDraft(taskContext.id, {
          plan: planToSave,
          rev: taskContext.rev,
          ...(title.trim() === '' ? {} : { title: title.trim() }),
          runNow,
        })
        if (onSaved !== undefined) onSaved(detail)
        else onOpenTask(detail.id, detail.title)
      } else {
        const detail = await createTask({
          plan: planToSave,
          ...(title.trim() === '' ? {} : { title: title.trim() }),
          runNow,
        })
        // 开始检索时直接进入任务主界面，不展示中间的保存成功页；失败则停留在当前步骤并提示错误。
        if (runNow) onOpenTask(detail.id, detail.title)
        else setSaved({ id: detail.id, title: detail.title, version, runNow })
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  // ---- 保存成功后的确认态 ----------------------------------------------------
  if (saved !== null) {
    return (
      <div className="ls-plan-page">
        <div className="ls-plan-head">
          <div className="ls-plan-heading">
            <div className="ls-plan-title">{t('plan.title')}</div>
          </div>
          <div className="ls-plan-head-actions">{headerExtra}</div>
        </div>
        <div className="ls-plan-saved" role="status">
          <div className="ls-plan-saved-icon">✓</div>
          <div className="ls-plan-saved-title">
            {tpl(saved.runNow ? t('plan.savedRun') : t('plan.savedDraft'), { version: saved.version })}
          </div>
          <div className="ls-plan-saved-name">{saved.title}</div>
          <div className="ls-plan-row">
            <button
              type="button"
              className="ls-plan-btn ls-plan-btn--primary"
              onClick={() => onOpenTask(saved.id, saved.title)}
            >
              {t('taskList.open')}
            </button>
            <button type="button" className="ls-plan-btn" onClick={resetToEntry}>
              {t('plan.title')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  // ---- 步骤 0：入口 ----------------------------------------------------------
  if (plan === null) {
    return (
      <div className="ls-plan-page">
        <div className="ls-plan-head">
          <div className="ls-plan-heading">
            <div className="ls-plan-title">{t('plan.title')}</div>
          </div>
          <div className="ls-plan-head-actions">{headerExtra}</div>
        </div>
        <div className="ls-plan-entry">
          <div className="ls-plan-entry-title">{t('plan.entryTitle')}</div>
          <div className="ls-plan-hint">{t('plan.entryHint')}</div>
          <textarea
            className="ls-plan-textarea"
            rows={5}
            value={request}
            placeholder={t('plan.requestPlaceholder')}
            disabled={generating}
            onChange={(event) => setRequest(event.target.value)}
          />
          {error !== null && (
            <div className="ls-plan-error" role="alert">
              <span>{error}</span>
              <span className="ls-plan-hint">{t('plan.generateFailedManual')}</span>
            </div>
          )}
          <div className="ls-plan-entry-actions">
            <button
              type="button"
              className="ls-plan-btn ls-plan-btn--primary"
              disabled={generating || request.trim() === ''}
              onClick={() => void runGenerate()}
            >
              {generating ? t('plan.generating') : t('plan.generate')}
            </button>
            <button type="button" className="ls-plan-btn ls-plan-btn--outline" disabled={generating} onClick={startManual}>
              {t('plan.manual')}
            </button>
          </div>
          <div className="ls-plan-entry-note">
            <span className="ls-plan-dot" />
            <span>{t('plan.manualNote')}</span>
          </div>
        </div>
        {history !== undefined && <div className="ls-plan-history">{history}</div>}
      </div>
    )
  }

  // ---- 步骤条 ----------------------------------------------------------------
  const steps = [
    t('plan.step.breakdown'),
    t('plan.step.concepts'),
    t('plan.step.sources'),
    t('plan.step.confirm'),
  ]
  const manual = plan.mode === 'manual'
  const canNext = step !== 3 || (enabledBlockCount > 0 && plan.sources.length > 0)
  const overlapPairs = overlappingBlockPairs(plan)
  const blockNameOf = (id: string): string => plan.blocks.find((block) => block.id === id)?.name ?? id

  return (
    <div className="ls-plan-page">
      <div className="ls-plan-head">
        <div className="ls-plan-heading">
          <div className="ls-plan-title">
            {taskContext !== undefined ? t('plan.editingTitle') : t('plan.title')}
          </div>
        </div>
        <div className="ls-plan-head-actions">{headerExtra}</div>
      </div>

      {manual && taskContext === undefined && (
        <div className="ls-plan-modebar">
          <div className="ls-plan-modebar-info">
            <span className="ls-plan-dot" />
            <span className="ls-plan-modebar-label">{t('plan.manualNote')}</span>
          </div>
          <button
            type="button"
            className="ls-plan-btn ls-plan-btn--outline ls-plan-btn--sm"
            onClick={() => {
              setPlan(null)
              setStep(0)
              setMode('ai')
              setError(null)
            }}
          >
            {t('plan.switchAi')}
          </button>
        </div>
      )}

      <div className="ls-plan-stepper">
        {steps.map((label, index) => {
          const number = index + 1
          const active = step === number
          const done = step > number
          return (
            <button
              key={label}
              type="button"
              className="ls-plan-step"
              aria-current={active ? 'step' : undefined}
              data-done={done ? 'true' : undefined}
              onClick={() => setStep(number)}
            >
              <span className="ls-plan-step-no">{done ? '✓' : number}</span>
              <span>{label}</span>
            </button>
          )
        })}
      </div>

      {error !== null && (
        <div className="ls-plan-error" role="alert">
          {error}
        </div>
      )}

      {/* 步骤 1：需求拆解 */}
      {step === 1 && (
        <div className="ls-plan-card">
          <div className="ls-plan-section-title">{t('plan.requestLabel')}</div>
          {editingRequest ? (
            <div className="ls-plan-section">
              <textarea
                className="ls-plan-textarea ls-plan-textarea--sm"
                rows={3}
                value={request}
                onChange={(event) => setRequest(event.target.value)}
              />
              <div className="ls-plan-row-actions">
                <button
                  type="button"
                  className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
                  onClick={() => {
                    const nextRequest = request.trim()
                    updatePlan({ ...plan, request: nextRequest, updatedAt: new Date().toISOString() })
                    setEditingRequest(false)
                  }}
                >
                  {t('plan.requestSave')}
                </button>
                <button
                  type="button"
                  className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                  onClick={() => {
                    setRequest(plan.request)
                    setEditingRequest(false)
                  }}
                >
                  {t('plan.cancel')}
                </button>
              </div>
            </div>
          ) : (
            <div className="ls-plan-request">
              <div className="ls-plan-request-text">{plan.request || '—'}</div>
              <button
                type="button"
                className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                onClick={() => {
                  setRequest(plan.request)
                  setEditingRequest(true)
                }}
              >
                {t('plan.requestEdit')}
              </button>
            </div>
          )}

          <div className="ls-plan-section-title">{t('plan.goal')}</div>
          <input
            type="text"
            className="ls-plan-input"
            value={plan.goal.value}
            placeholder={t('plan.goal')}
            onChange={(event) => updatePlan(setGoal(plan, event.target.value))}
          />

          <div className="ls-plan-section-title">{t('plan.population')}</div>
          <input
            type="text"
            className="ls-plan-input"
            value={plan.population.value}
            placeholder={t('plan.population')}
            onChange={(event) =>
              updatePlan({ ...plan, population: { ...plan.population, value: event.target.value, editedByUser: true } })
            }
          />

          {(Object.keys(LIST_META) as PlanItemList[]).map((list) => (
            <div key={list} className="ls-plan-section">
              <div className="ls-plan-section-title">{t(LIST_META[list].titleKey)}</div>
              {list === 'preferences' && <div className="ls-plan-hint">{t('plan.preferencesHint')}</div>}
              {plan[list].length === 0 && addingList !== list && (
                <div className="ls-plan-faint">{t('plan.noItems')}</div>
              )}
              {plan[list].map((item) => (
                <div key={item.id} className="ls-plan-item">
                  {editingItem?.id === item.id ? (
                    <>
                      <div className="ls-plan-item-main">
                        <input
                          type="text"
                          className="ls-plan-input"
                          value={editingItem.value}
                          onChange={(event) => setEditingItem({ id: item.id, value: event.target.value })}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && editingItem.value.trim() !== '') {
                              updatePlan({
                                ...plan,
                                [list]: plan[list].map((entry) =>
                                  entry.id === item.id ? { ...entry, value: editingItem.value.trim(), editedByUser: true } : entry,
                                ),
                              })
                              setEditingItem(null)
                            }
                          }}
                        />
                      </div>
                      <div className="ls-plan-item-actions">
                        <button
                          type="button"
                          className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
                          onClick={() => {
                            if (editingItem.value.trim() === '') return
                            updatePlan({
                              ...plan,
                              [list]: plan[list].map((entry) =>
                                entry.id === item.id ? { ...entry, value: editingItem.value.trim(), editedByUser: true } : entry,
                              ),
                            })
                            setEditingItem(null)
                          }}
                        >
                          {t('plan.requestSave')}
                        </button>
                        <button
                          type="button"
                          className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                          onClick={() => setEditingItem(null)}
                        >
                          {t('plan.cancel')}
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="ls-plan-item-main">
                        <div className="ls-plan-item-value">{item.value}</div>
                        <div className="ls-plan-chips">
                          <span className="ls-plan-badge">{item.label}</span>
                          <span className="ls-plan-origin">
                            {item.editedByUser === true
                              ? t('plan.edited')
                              : item.origin === 'user'
                                ? t('plan.origin.user')
                                : t('plan.origin.ai')}
                          </span>
                        </div>
                      </div>
                      <div className="ls-plan-item-actions">
                        <button
                          type="button"
                          className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                          onClick={() => setEditingItem({ id: item.id, value: item.value })}
                        >
                          {t('plan.edit')}
                        </button>
                        <button
                          type="button"
                          className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                          onClick={() => updatePlan(removePlanItem(plan, list, item.id))}
                        >
                          {t('plan.remove')}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ))}
              {addingList === list ? (
                <div className="ls-plan-row">
                  <input
                    type="text"
                    className="ls-plan-input"
                    autoFocus
                    value={addValue}
                    placeholder={t('plan.addPlaceholder')}
                    onChange={(event) => setAddValue(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && addValue.trim() !== '') {
                        updatePlan(
                          addPlanItem(plan, list, {
                            field: LIST_META[list].field,
                            label: LIST_META[list].label,
                            value: addValue,
                          }),
                        )
                        setAddValue('')
                        setAddingList(null)
                      }
                      if (event.key === 'Escape') setAddingList(null)
                    }}
                  />
                  <button
                    type="button"
                    className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
                    onClick={() => {
                      if (addValue.trim() === '') return
                      updatePlan(
                        addPlanItem(plan, list, {
                          field: LIST_META[list].field,
                          label: LIST_META[list].label,
                          value: addValue,
                        }),
                      )
                      setAddValue('')
                      setAddingList(null)
                    }}
                  >
                    {t('plan.add')}
                  </button>
                  <button
                    type="button"
                    className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                    onClick={() => setAddingList(null)}
                  >
                    {t('plan.cancel')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="ls-plan-add"
                  onClick={() => {
                    setAddingList(list)
                    setAddValue('')
                  }}
                >
                  + {t('plan.add')}
                </button>
              )}
            </div>
          ))}

          {plan.removed.length > 0 && (
            <div className="ls-plan-section">
              <div className="ls-plan-section-title">{t('plan.removed')}</div>
              {plan.removed.map((item) => (
                <div key={item.id} className="ls-plan-removed">
                  <span className="ls-plan-removed-text">{item.value}</span>
                  <button
                    type="button"
                    className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                    onClick={() => updatePlan(restorePlanItem(plan, item.id))}
                  >
                    {t('plan.restore')}
                  </button>
                </div>
              ))}
            </div>
          )}

          {plan.openQuestions.length > 0 && (
            <div className="ls-plan-section">
              <div className="ls-plan-section-title">{t('plan.openQuestions')}</div>
              {plan.openQuestions.map((question) => (
                <div key={question.id} className="ls-plan-question">
                  <div className="ls-plan-item-value">{question.text}</div>
                  <div className="ls-plan-chips">
                    {question.options.map((option, index) => (
                      <button
                        key={option}
                        type="button"
                        className="ls-plan-chip"
                        aria-pressed={question.answer === index}
                        onClick={() => updatePlan(answerQuestion(plan, question.id, index))}
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 步骤 2：概念与词表 */}
      {step === 2 && (
        <div className="ls-plan-card">
          {plan.concepts.length === 0 ? (
            <div className="ls-plan-faint">{t('plan.noConcepts')}</div>
          ) : (
            plan.concepts.map((concept) => (
              <div key={concept.id} className="ls-plan-concept">
                <div className="ls-plan-concept-head">
                  <span className="ls-plan-concept-name">{concept.name}</span>
                  <span className="ls-plan-badge">{concept.role === 'core' ? 'core' : 'supplement'}</span>
                </div>
                <div className="ls-plan-concept-body">
                  <div className="ls-plan-chips">
                    {concept.terms.map((term) => (
                      <span key={term.id} className="ls-plan-term">
                        <button
                          type="button"
                          className="ls-plan-chip"
                          aria-pressed={term.enabled}
                          title={term.note ?? term.text}
                          onClick={() => updatePlan(toggleTerm(plan, term.id))}
                        >
                          {term.text}
                        </button>
                        <button
                          type="button"
                          className="ls-plan-x"
                          aria-label={t('plan.delete')}
                          onClick={() => updatePlan(removeTerm(plan, concept.id, term.id))}
                        >
                          ×
                        </button>
                        {term.ambiguous === true && (
                          <span className="ls-plan-badge ls-plan-badge--warn">{t('plan.term.ambiguous')}</span>
                        )}
                      </span>
                    ))}
                  </div>
                  {addTermConcept === concept.id ? (
                    <div className="ls-plan-row">
                      <input
                        type="text"
                        className="ls-plan-input"
                        autoFocus
                        value={addTermValue}
                        placeholder={t('plan.term.addPlaceholder')}
                        onChange={(event) => setAddTermValue(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && addTermValue.trim() !== '') {
                            updatePlan(addTerm(plan, concept.id, { text: addTermValue }))
                            setAddTermValue('')
                            setAddTermConcept(null)
                          }
                          if (event.key === 'Escape') setAddTermConcept(null)
                        }}
                      />
                      <button
                        type="button"
                        className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
                        onClick={() => {
                          if (addTermValue.trim() === '') return
                          updatePlan(addTerm(plan, concept.id, { text: addTermValue }))
                          setAddTermValue('')
                          setAddTermConcept(null)
                        }}
                      >
                        {t('plan.add')}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="ls-plan-add"
                      onClick={() => {
                        setAddTermConcept(concept.id)
                        setAddTermValue('')
                      }}
                    >
                      + {t('plan.add')}
                    </button>
                  )}
                </div>
              </div>
            ))
          )}

          <div className="ls-plan-section-title">{t('plan.expr')}</div>
          {plan.blocks.map((block) => {
            const text = resolveBlockText(plan, block)
            const conflicts = manualBlockConflicts(plan, block.id)
            return (
              <div key={block.id} className="ls-plan-expr">
                <div className="ls-plan-expr-head">
                  <span className="ls-plan-item-value">{block.name}</span>
                  <span className="ls-plan-badge">
                    {block.manualText !== null ? t('plan.exprManual') : t('plan.exprAuto')}
                  </span>
                </div>
                <code className="ls-plan-code">{text === '' ? '—' : text}</code>
                {conflicts.map((term) => (
                  <div key={term.id} className="ls-plan-conflict">
                    <div className="ls-plan-warn">{tpl(t('plan.manualConflict'), { term: term.text })}</div>
                    <div className="ls-plan-row">
                      <button
                        type="button"
                        className="ls-plan-btn ls-plan-btn--sm"
                        onClick={() => updatePlan(removeDisabledTerm(plan, block.id, term.id))}
                      >
                        {t('plan.removeFromManual')}
                      </button>
                      <button
                        type="button"
                        className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                        onClick={() => updatePlan(ackDisabledTerm(plan, block.id, term.id))}
                      >
                        {t('plan.keepManual')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )
          })}
          <div className="ls-plan-hint">
            {plan.blocks
              .map((block) => `${block.name}: ${generateBlockText(plan, block)}`)
              .filter((line) => line.endsWith(': ') === false)
              .length === 0
              ? t('plan.noConcepts')
              : t('plan.blocksHint')}
          </div>
        </div>
      )}

      {/* 步骤 3：数据源与检索式 */}
      {step === 3 && (
        <div className="ls-plan-card">
          <div className="ls-plan-section-title">{t('plan.strategy')}</div>
          <div className="ls-plan-strategy-grid">
            {STRATEGIES.map((strategy) => (
              <button
                key={strategy}
                type="button"
                className="ls-plan-strategy"
                aria-pressed={plan.strategy === strategy}
                onClick={() => {
                  if (strategy === plan.strategy) return
                  updatePlan({
                    ...plan,
                    strategy,
                    collectionMode: strategy === 'exhaustive' ? 'continuous' : 'preview',
                    sources: recommendedSources(strategy, plan.request),
                    updatedAt: new Date().toISOString(),
                  })
                }}
              >
                <span className="ls-plan-strategy-name">{t(`plan.strategy.${strategy}`)}</span>
                <span className="ls-plan-strategy-desc">{t(`plan.strategy.${strategy}Hint`)}</span>
              </button>
            ))}
          </div>

          <div className="ls-plan-section-title">{t('plan.execution')}</div>
          <div className="ls-plan-hint">{t('plan.executionHint')}</div>
          <ResearchFields
            t={t}
            value={execution}
            onChange={patchExecution}
            budgetsOpen
            {...(focusLimit === undefined ? {} : { focusLimit })}
            {...(defaultLimit === undefined ? {} : { defaultLimit })}
          />

          <div className="ls-plan-section-head">
            <div className="ls-plan-section-title">{t('plan.sources')}</div>
            <button
              type="button"
              className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
              onClick={() =>
                updatePlan({
                  ...plan,
                  sources: recommendedSources(plan.strategy, plan.request),
                  updatedAt: new Date().toISOString(),
                })
              }
            >
              {t('plan.resetSources')}
            </button>
          </div>
          <div className="ls-plan-hint">{t('plan.sourcesHint')}</div>
          {plan.sources.length === 0 && <div className="ls-plan-warn">{t('plan.noSources')}</div>}
          <div className="ls-plan-sources">
            {SOURCE_IDS.map((source) => {
              const selected = plan.sources.includes(source)
              const caps = SOURCE_CAPABILITIES[source]
              return (
                <button
                  key={source}
                  type="button"
                  className="ls-plan-source"
                  aria-pressed={selected}
                  onClick={() => {
                    const next = selected
                      ? plan.sources.filter((id) => id !== source)
                      : SOURCE_IDS.filter((id) => id === source || plan.sources.includes(id))
                    updatePlan({ ...plan, sources: next, updatedAt: new Date().toISOString() })
                  }}
                >
                  <span className="ls-plan-check">{selected ? '✓' : ''}</span>
                  <span className="ls-plan-source-body">
                    <span className="ls-plan-source-name">{source}</span>
                    <span className="ls-plan-caps">
                      <span className="ls-plan-cap">
                        {t('plan.caps.fields')}: {t(`plan.cap.${caps.fields}`)}
                      </span>
                      <span className="ls-plan-cap">
                        {t('plan.caps.boolean')}: {t(`plan.cap.${caps.boolean}`)}
                      </span>
                      <span className="ls-plan-cap">
                        {t('plan.caps.wildcard')}: {t(`plan.cap.${caps.wildcard}`)}
                      </span>
                      <span className="ls-plan-cap">
                        {t('plan.caps.pagination')}: {t(`plan.cap.${caps.pagination}`)}
                      </span>
                      <span className="ls-plan-cap">
                        {t('plan.caps.credentials')}: {t(`plan.cap.${caps.credentials}`)}
                      </span>
                      <span className="ls-plan-cap">
                        {t('plan.caps.date')}: {caps.date === 'none' ? t('plan.cap.no') : t('plan.cap.yearRange')}
                      </span>
                    </span>
                    <span className="ls-plan-hint">{t(`plan.source.limit.${source}`)}</span>
                  </span>
                </button>
              )
            })}
          </div>

          {capability !== null && (
            <div className="ls-plan-capability">
              <div className="ls-plan-capability-head">{t('plan.coverage.title')}</div>
              <div className="ls-plan-capability-list">
                {plan.sources.map((source) => {
                  const view = capability.sources.find((item) => item.id === source)
                  if (view === undefined) return null
                  const limit = view.limitOrigin === null
                    ? t('coverage.origin.none')
                    : view.limitOrigin === 'runtime' && view.limitNote !== undefined
                      ? view.limitNote
                      : view.limitOrigin === 'config' && view.limitNote !== undefined
                        ? `${t('coverage.origin.config')} · ${view.limitNote}`
                        : t(`coverage.origin.${view.limitOrigin}`)
                  return (
                    <span key={source} className={`ls-plan-capacity${view.limitOrigin === null ? '' : ' ls-plan-capacity--limited'}`}>
                      {t(`source.${source}`)} · {view.available ? t('plan.coverage.available') : t('plan.coverage.unavailable')} · {view.pageableNow ? t('plan.coverage.pageable') : t('plan.coverage.firstPageOnly')} · {limit}
                      {view.warning === undefined ? '' : ` · ⚠ ${view.warning}`}
                    </span>
                  )
                })}
              </div>
              <div className="ls-plan-hint">{t('plan.coverage.hint')}</div>
            </div>
          )}

          <div className="ls-plan-section-title">{t('plan.blocks')}</div>
          <div className="ls-plan-hint">{t('plan.blocksHint')}</div>
          {overlapPairs.length > 0 && (
            <div className="ls-plan-hint ls-plan-hint--warn">
              {tpl(t('plan.overlapWarning'), {
                blocks: overlapPairs.map(([a, b]) => `${blockNameOf(a)} / ${blockNameOf(b)}`).join('；'),
              })}
            </div>
          )}
          {plan.blocks.map((block) => {
            const blockText = resolveBlockText(plan, block)
            const blockSources =
              block.sources === null || block.sources.length === 0
                ? plan.sources
                : plan.sources.filter((id) => (block.sources ?? []).includes(id))
            const previews =
              block.enabled && blockSources.length > 0 && blockText.trim() !== ''
                ? blockSources.map((source) => ({
                    source,
                    preview: previewQuery(source, { text: blockText, perSource: block.perSource }),
                  }))
                : []
            const preflightIssues = previews.filter((item) => item.preview.issues.length > 0).length
            return (
              <div
                key={block.id}
                className="ls-plan-block"
                data-disabled={block.enabled ? undefined : 'true'}
              >
                <div className="ls-plan-block-head">
                  <button
                    type="button"
                    className="ls-plan-chip"
                    aria-pressed={block.enabled}
                    onClick={() => updatePlan(updateBlock(plan, block.id, { enabled: !block.enabled }))}
                  >
                    {block.enabled ? 'ON' : 'OFF'}
                  </button>
                  <span className="ls-plan-block-name">{block.name}</span>
                  <span className="ls-plan-badge">{block.role}</span>
                  <span className="ls-plan-badge">
                    {block.manualText !== null ? t('plan.exprManual') : t('plan.exprAuto')}
                  </span>
                  <span className="ls-plan-spacer" />
                  {block.manualText === null ? (
                    <button
                      type="button"
                      className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                      onClick={() => updatePlan(setBlockManual(plan, block.id, generateBlockText(plan, block)))}
                    >
                      {t('plan.makeManual')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                      onClick={() => updatePlan(setBlockManual(plan, block.id, null))}
                    >
                      {t('plan.resetManual')}
                    </button>
                  )}
                  {plan.blocks.length > 1 && (
                    <button
                      type="button"
                      className="ls-plan-btn ls-plan-btn--danger ls-plan-btn--sm"
                      onClick={() => updatePlan(removeBlock(plan, block.id))}
                    >
                      {t('plan.removeBlock')}
                    </button>
                  )}
                </div>

                {block.manualText !== null ? (
                  <textarea
                    className="ls-plan-textarea ls-plan-textarea--sm"
                    rows={3}
                    value={block.manualText}
                    onChange={(event) => updatePlan(updateBlock(plan, block.id, { manualText: event.target.value }))}
                  />
                ) : (
                  <code className="ls-plan-code">{blockText === '' ? '—' : blockText}</code>
                )}

                {plan.sources.length > 0 && (
                  <div className="ls-plan-chips">
                    <span className="ls-plan-hint">{t('plan.blockSources')}:</span>
                    {plan.sources.map((source) => {
                      const active = blockSources.includes(source)
                      return (
                        <button
                          key={source}
                          type="button"
                          className="ls-plan-chip"
                          aria-pressed={active}
                          onClick={() => {
                            const base =
                              block.sources === null || block.sources.length === 0
                                ? [...plan.sources]
                                : plan.sources.filter((id) => (block.sources ?? []).includes(id))
                            const next = active ? base.filter((id) => id !== source) : [...base, source]
                            if (next.length === 0) return
                            const all = plan.sources.length === next.length && plan.sources.every((id) => next.includes(id))
                            updatePlan(updateBlock(plan, block.id, { sources: all ? null : next }))
                          }}
                        >
                          {source}
                        </button>
                      )
                    })}
                  </div>
                )}

                <div className="ls-plan-section-title">{t('plan.preview')}</div>
                {!block.enabled ? (
                  <div className="ls-plan-faint">{t('plan.blockDisabled')}</div>
                ) : blockSources.length === 0 || blockText.trim() === '' ? (
                  <div className="ls-plan-faint">{t('plan.previewEmpty')}</div>
                ) : (
                  <>
                    {preflightIssues > 0 && (
                      <div className="ls-plan-hint ls-plan-hint--warn">
                        {tpl(t('plan.preflightSummary'), { n: preflightIssues })}
                      </div>
                    )}
                    {previews.map(({ source, preview }) => {
                    const overrideKey = overrideEdit?.blockId === block.id && overrideEdit.source === source
                    return (
                      <div key={source} className="ls-plan-preview">
                        <div className="ls-plan-preview-head">
                          <span className="ls-plan-preview-source">{source}</span>
                          <span className="ls-plan-badge ls-plan-badge--accent">{t(`plan.mode.${preview.mode}`)}</span>
                          <span
                            className={
                              preview.equivalent
                                ? 'ls-plan-badge ls-plan-badge--ok'
                                : 'ls-plan-badge ls-plan-badge--warn'
                            }
                          >
                            {preview.equivalent ? t('plan.equiv.ok') : t('plan.equiv.unverified')}
                          </span>
                          <span className="ls-plan-spacer" />
                          {preview.mode === 'rewrite' && preview.text !== '' && block.perSource[source] === undefined && (
                            <button
                              type="button"
                              className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                              title={t('plan.applyRewriteHint')}
                              onClick={() =>
                                updatePlan(
                                  updateBlock(plan, block.id, {
                                    perSource: { ...block.perSource, [source]: preview.text },
                                  }),
                                )
                              }
                            >
                              {t('plan.applyRewrite')}
                            </button>
                          )}
                          {block.perSource[source] !== undefined ? (
                            <button
                              type="button"
                              className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                              onClick={() => {
                                const next = { ...block.perSource }
                                delete next[source]
                                updatePlan(updateBlock(plan, block.id, { perSource: next }))
                                if (overrideKey) setOverrideEdit(null)
                              }}
                            >
                              {t('plan.overrideReset')}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
                            onClick={() => {
                              if (overrideKey) {
                                setOverrideEdit(null)
                              } else {
                                setOverrideEdit({ blockId: block.id, source, text: block.perSource[source] ?? '' })
                              }
                            }}
                          >
                            {t('plan.override')}
                          </button>
                        </div>
                        {overrideKey && overrideEdit !== null ? (
                          <div className="ls-plan-row">
                            <input
                              type="text"
                              className="ls-plan-input"
                              autoFocus
                              value={overrideEdit.text}
                              placeholder={t('plan.overridePlaceholder')}
                              onChange={(event) =>
                                setOverrideEdit({ blockId: block.id, source, text: event.target.value })
                              }
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                  const next = { ...block.perSource }
                                  const text = overrideEdit.text.trim()
                                  if (text === '') delete next[source]
                                  else next[source] = text
                                  updatePlan(updateBlock(plan, block.id, { perSource: next }))
                                  setOverrideEdit(null)
                                }
                                if (event.key === 'Escape') setOverrideEdit(null)
                              }}
                            />
                            <button
                              type="button"
                              className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
                              onClick={() => {
                                const next = { ...block.perSource }
                                const text = overrideEdit.text.trim()
                                if (text === '') delete next[source]
                                else next[source] = text
                                updatePlan(updateBlock(plan, block.id, { perSource: next }))
                                setOverrideEdit(null)
                              }}
                            >
                              {t('plan.requestSave')}
                            </button>
                          </div>
                        ) : (
                          <code className="ls-plan-code">{preview.text === '' ? '—' : preview.text}</code>
                        )}
                        {preview.issues.length > 0 && (
                          <ul className="ls-plan-issues">
                            {preview.issues.map((issue) => (
                              <li key={issue}>{t(`plan.issue.${issue}`)}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )
                  })}
                  </>
                )}
              </div>
            )
          })}
          <button type="button" className="ls-plan-add" onClick={() => updatePlan(addManualBlock(plan, {}))}>
            + {t('plan.addBlock')}
          </button>
        </div>
      )}

      {/* 步骤 4：确认 */}
      {step === 4 && (
        <div className="ls-plan-card">
          <div className="ls-plan-section-title">{t('plan.confirm.summary')}</div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.requestLabel')}</span>
            <span className="ls-plan-summary-value">{plan.request || '—'}</span>
          </div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.goal')}</span>
            <span className="ls-plan-summary-value">{plan.goal.value || '—'}</span>
          </div>

          <div className="ls-plan-section-title">{t('plan.confirm.taskTitle')}</div>
          <input
            type="text"
            className="ls-plan-input"
            value={title}
            placeholder={t('plan.confirm.taskTitlePlaceholder')}
            onChange={(event) => setTitle(event.target.value)}
          />

          <div className="ls-plan-section-title">{t('plan.confirm.mapping')}</div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.confirm.mappingBlocks')}</span>
            <span className="ls-plan-summary-value">
              {tpl(t('plan.confirm.mappingBlocksValue'), {
                enabled: enabledBlockCount,
                total: plan.blocks.length,
              })}
            </span>
          </div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.confirm.mappingTime')}</span>
            <span className="ls-plan-summary-value">
              {conditions !== null && conditions.yearFrom !== undefined && conditions.yearTo !== undefined
                ? tpl(t('plan.confirm.timeNatural'), { from: conditions.yearFrom, to: conditions.yearTo })
                : conditions !== null && conditions.yearFrom !== undefined
                  ? `${conditions.yearFrom}–`
                  : t('plan.confirm.timeAny')}
            </span>
          </div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.confirm.mappingLanguage')}</span>
            <span className="ls-plan-summary-value">
              {conditions?.language === 'chi'
                ? t('plan.confirm.langZh')
                : conditions?.language === 'eng'
                  ? t('plan.confirm.langEng')
                  : t('plan.confirm.langAny')}
            </span>
          </div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.confirm.mappingPrefs')}</span>
            <span className="ls-plan-summary-value">
              {tpl(t('plan.confirm.mappingPrefsValue'), { n: plan.preferences.length })}
            </span>
          </div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.confirm.mappingSources')}</span>
            <span className="ls-plan-summary-value">
              {tpl(t('plan.confirm.mappingSourcesValue'), { n: plan.sources.length })}
              {plan.sources.length > 0 ? ` · ${plan.sources.join(', ')}` : ''}
            </span>
          </div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.confirm.mappingMode')}</span>
            <span className="ls-plan-summary-value">
              {effectiveMode === 'continuous' ? t('plan.confirm.modeContinuous') : t('plan.confirm.modePreview')}
            </span>
          </div>
          <div className="ls-plan-summary-row">
            <span className="ls-plan-summary-label">{t('plan.confirm.mappingLimit')}</span>
            <span className="ls-plan-summary-value">
              {plan.collectionLimit !== undefined
                ? plan.collectionLimit
                : defaultLimit !== undefined
                  ? tpl(t('research.defaultLimitWith'), { n: defaultLimit })
                  : t('plan.confirm.followSetting')}
            </span>
          </div>
          {effectiveMode === 'continuous' && (
            <div className="ls-plan-summary-row">
              <span className="ls-plan-summary-label">{t('plan.confirm.mappingPageBudget')}</span>
              <span className="ls-plan-summary-value">
                {plan.pageBudget !== undefined ? plan.pageBudget : t('plan.confirm.budgetDefault')}
              </span>
            </div>
          )}
          {conditions !== null && conditions.queries.length > 0 && (
            <div className="ls-plan-summary-exprs">
              {conditions.queries
                .filter((query) => query.enabled)
                .map((query) => (
                  <div key={query.id} className="ls-plan-summary-block">
                    <div className="ls-plan-item-value">
                      {query.name}
                      {query.sources !== undefined ? ` · ${query.sources.join(', ')}` : ''}
                    </div>
                    <code className="ls-plan-code">{query.text}</code>
                  </div>
                ))}
            </div>
          )}
          {plan.openQuestions.some((question) => question.answer === undefined) && (
            <div className="ls-plan-warn">
              {t('plan.openQuestions')}：{plan.openQuestions.filter((question) => question.answer === undefined).length}
            </div>
          )}
          <div className="ls-plan-hint">{t('plan.confirm.limitNote')}</div>
          <div className="ls-plan-hint">
            {taskContext !== undefined ? t('plan.confirm.targetRound') : t('plan.confirm.targetNew')}
          </div>
          {taskContext === undefined && <div className="ls-plan-hint">{t('plan.saveDraftHint')}</div>}
          <div className="ls-plan-hint">{t('plan.saveAndRunHint')}</div>
        </div>
      )}

      <div className="ls-plan-footer">
        <div className="ls-plan-footer-group">
          {step > 1 ? (
            <button
              type="button"
              className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
              onClick={() => setStep(step - 1)}
            >
              ← {t('plan.back')}
            </button>
          ) : step === 1 && taskContext === undefined ? (
            <button
              type="button"
              className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
              onClick={resetToEntry}
            >
              ← {t('plan.back')}
            </button>
          ) : null}
          {taskContext !== undefined && onCancel !== undefined && (
            <button
              type="button"
              className="ls-plan-btn ls-plan-btn--ghost ls-plan-btn--sm"
              disabled={saving}
              onClick={onCancel}
            >
              {t('plan.cancel')}
            </button>
          )}
        </div>
        <div className="ls-plan-footer-group ls-plan-footer-group--end">
          {taskContext !== undefined ? (
            step < 4 ? (
              <>
                <button
                  type="button"
                  className="ls-plan-btn ls-plan-btn--outline ls-plan-btn--sm"
                  disabled={saving}
                  onClick={() => void save(true)}
                >
                  {saving ? t('plan.saving') : t('plan.saveAndRun')}
                </button>
                <button
                  type="button"
                  className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
                  disabled={!canNext}
                  onClick={() => setStep(step + 1)}
                >
                  {t('plan.next')} →
                </button>
              </>
            ) : (
              <button
                type="button"
                className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
                disabled={saving}
                onClick={() => void save(true)}
              >
                {saving ? t('plan.saving') : t('plan.saveAndRun')}
              </button>
            )
          ) : step < 4 ? (
            <button
              type="button"
              className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
              disabled={!canNext}
              onClick={() => setStep(step + 1)}
            >
              {t('plan.next')} →
            </button>
          ) : (
            <>
              <button
                type="button"
                className="ls-plan-btn ls-plan-btn--sm"
                disabled={saving}
                onClick={() => void save(false)}
              >
                {saving ? t('plan.saving') : t('plan.saveDraft')}
              </button>
              <button
                type="button"
                className="ls-plan-btn ls-plan-btn--primary ls-plan-btn--sm"
                disabled={saving}
                onClick={() => void save(true)}
              >
                {saving ? t('plan.saving') : t('plan.saveAndRun')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
