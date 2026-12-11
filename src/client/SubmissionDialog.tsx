import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'

import { confirmedStudyKey } from '../search/submission'
import type { SubmissionPaper, SubmissionMaterial, SubmissionPreview, SubmissionSnapshot, SubmissionSummary } from '../search/submission'
import type { SearchRound } from '../search/types'
import { fetchSubmission, listSubmissions, previewSubmission, saveSubmission, submissionMaterialUrl } from './api'
import { tpl, type Translate } from './locales'
import { fieldStyle, roundLabel, SubmissionRounds, type RoundSelection } from './SubmissionRounds'
import { notifyTaskListChanged, useTaskListVersion } from './taskListStore'
import { ERROR, linkStyle, statusStyle } from './styles'

interface Origin {
  id: string
  title: string
  round?: SearchRound
}

export function defaultSubmissionRounds(origin: Origin): RoundSelection[] {
  const round = origin.round
  return round?.finishedAt && round.hasResults
    ? [{ taskId: origin.id, taskTitle: origin.title, roundId: round.id, index: round.index }]
    : []
}

export function SubmissionDialog({
  t, origin, onClose, onCompare,
}: {
  t: Translate
  origin?: Origin
  onClose(): void
  onCompare?: (saved: SubmissionSummary) => void
}): ReactElement {
  const bodyRef = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useState<'create' | 'library'>(origin ? 'create' : 'library')
  const listVersion = useTaskListVersion()
  const [list, setList] = useState<SubmissionSummary[]>([])
  const [libraryLoading, setLibraryLoading] = useState(true)
  const [libraryError, setLibraryError] = useState('')
  const [detail, setDetail] = useState<SubmissionSnapshot | null>(null)
  const [reading, setReading] = useState(false)
  const [saved, setSaved] = useState<SubmissionSummary | null>(null)
  const [name, setName] = useState('')
  const [projectId, setProjectId] = useState(origin?.id ?? '')
  const [rounds, setRounds] = useState<RoundSelection[]>(origin ? defaultSubmissionRounds(origin) : [])
  const [preview, setPreview] = useState<SubmissionPreview | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [requestId, setRequestId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const projects = [...new Map(list.map((entry) => [entry.projectId, entry.projectTitle]))]
  const attachments = preview ? materialOptions(preview) : []
  const missing = attachments.filter(({ material }) => material.missing).length

  useEffect(() => {
    const controller = new AbortController()
    void listSubmissions(controller.signal).then((entries) => {
      if (!controller.signal.aborted) setList(entries)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setLibraryError(message(failure))
    }).finally(() => {
      if (!controller.signal.aborted) setLibraryLoading(false)
    })
    return () => controller.abort()
  }, [listVersion])

  // Modal 通过 portal 渲染；仅绑定本弹窗的标题区，保留宿主的焦点和关闭行为。
  useEffect(() => {
    const modal = bodyRef.current?.closest<HTMLElement>('.ls-submission-modal')
    if (!modal) return
    const heading = modal.querySelector<HTMLElement>('h1, h2, h3, [role="heading"]')
    const handle = heading?.parentElement ?? (modal.firstElementChild as HTMLElement | null)
    if (!handle || handle.contains(bodyRef.current)) return
    handle.classList.add('ls-submission-drag')
    const closeButton = handle.querySelector('button')
    closeButton?.classList.add('ls-submission-close')
    let offset = { x: 0, y: 0 }
    let drag: { id: number; x: number; y: number; left: number; top: number; width: number; height: number; baseX: number; baseY: number } | null = null
    const down = (event: PointerEvent): void => {
      if (event.button !== 0 || (event.target as Element).closest('button, a, input, select, textarea')) return
      const rect = modal.getBoundingClientRect()
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top,
        width: rect.width, height: rect.height, baseX: offset.x, baseY: offset.y }
      handle.setPointerCapture(event.pointerId)
      event.preventDefault()
    }
    const move = (event: PointerEvent): void => {
      if (!drag || event.pointerId !== drag.id) return
      const left = Math.max(12, Math.min(window.innerWidth - drag.width - 12, drag.left + event.clientX - drag.x))
      const top = Math.max(12, Math.min(window.innerHeight - drag.height - 12, drag.top + event.clientY - drag.y))
      offset = { x: drag.baseX + left - drag.left, y: drag.baseY + top - drag.top }
      modal.style.translate = `${offset.x}px ${offset.y}px`
    }
    const up = (): void => { drag = null }
    const reset = (): void => { up(); offset = { x: 0, y: 0 }; modal.style.translate = '' }
    handle.addEventListener('pointerdown', down)
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
    handle.addEventListener('lostpointercapture', up)
    window.addEventListener('resize', reset)
    // 切换内容后高度可能改变，重新居中以保证全部操作仍在屏幕内。
    const observer = new ResizeObserver(reset)
    observer.observe(modal)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', reset)
      handle.classList.remove('ls-submission-drag')
      closeButton?.classList.remove('ls-submission-close')
      handle.removeEventListener('pointerdown', down)
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      handle.removeEventListener('lostpointercapture', up)
    }
  }, [])

  const read = async (entry: SubmissionSummary): Promise<void> => {
    setReading(true)
    setDetail(null)
    setError('')
    try {
      setDetail(await fetchSubmission(entry.projectId, entry.id))
    } catch (failure) {
      setError(message(failure))
    } finally {
      setReading(false)
    }
  }

  const inspect = async (): Promise<void> => {
    setBusy(true)
    setPreview(null)
    setError('')
    try {
      const result = await previewSubmission(rounds.map(({ taskId, roundId }) => ({ taskId, roundId })))
      setPreview(result)
      setRequestId(crypto.randomUUID())
      setSelected(new Set(materialOptions(result).filter(({ material }) => !material.missing && material.token).map(({ material }) => material.key)))
    } catch (failure) {
      setError(message(failure))
    } finally {
      setBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!preview) return
    setBusy(true)
    setError('')
    try {
      const entry = await saveSubmission({
        id: requestId, projectId, name: name.trim(),
        rounds: preview.rounds.map(({ taskId, roundId, rev }) => ({ taskId, roundId, rev })),
        materials: attachments.flatMap(({ material }) =>
          selected.has(material.key) && material.token ? [{ key: material.key, token: material.token }] : []),
      })
      setList((previous) => [entry, ...previous.filter((row) => row.id !== entry.id || row.projectId !== entry.projectId)])
      setSaved(entry)
      notifyTaskListChanged()
    } catch (failure) {
      setError(message(failure))
    } finally {
      setBusy(false)
    }
  }

  const showLibrary = (): void => {
    setError('')
    setSaved(null)
    setMode('library')
  }

  return (
    <Modal className="ls-root ls-submission-modal ls-modal" open onClose={busy ? () => {} : onClose} closeLabel={t('rounds.close')} title={t(saved ? 'submission.saved' : 'submission.title')}
      footer={
        <div className="ls-dialog-footer" style={actionStyle}>
          {saved ? (
            <>
              <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" variant="outline" size="sm" onClick={() => { showLibrary(); void read(saved) }}>{t('submission.view')}</Button>
              <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" onClick={onClose}>{t('submission.ok')}</Button>
            </>
          ) : (
            <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>{t('rounds.close')}</Button>
          )}
        </div>
      }
    >
      <style>{SUBMISSION_CSS}</style>
      <div ref={bodyRef} className="ls-submission-body" style={stack}>
        {saved ? (
          <div role="status">{saved.name} · {tpl(t('submission.savedCounts'), { papers: saved.paperCount, files: saved.materialCount })}</div>
        ) : (
          <>
            {origin && (
              <div className="ls-seg ls-submission-tabs">
                <Button type="button" size="sm" variant="outline" className="ls-seg-item" aria-current={mode === 'create' ? 'page' : undefined} disabled={busy} onClick={() => { setError(''); setMode('create') }}>{t('submission.create')}</Button>
                <Button type="button" size="sm" variant="outline" className="ls-seg-item" aria-current={mode === 'library' ? 'page' : undefined} disabled={busy} onClick={showLibrary}>{t('submission.library')}</Button>
              </div>
            )}
            {mode === 'create' && origin && (
              <div className="ls-card ls-submission-form">
                <div className="ls-submission-fields">
                  <label style={fieldStyle}>
                    {t('submission.name')}
                    <input className="ls-input" maxLength={120} value={name} disabled={busy} onChange={(event) => { setName(event.target.value); setRequestId(crypto.randomUUID()) }} />
                  </label>
                  <label style={fieldStyle}>
                    {t('submission.project')}
                    <select className="ls-input" value={projectId} disabled={busy} onChange={(event) => { setProjectId(event.target.value); setPreview(null) }}>
                      {!projects.some(([id]) => id === origin.id) && <option value={origin.id}>{origin.title}</option>}
                      {projects.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
                    </select>
                  </label>
                </div>
                <SubmissionRounds t={t} initialTaskId={origin.id} initialRoundId={origin.round?.id} selected={rounds} locked={busy}
                  onChange={(selection) => { setRounds(selection); setPreview(null); setError('') }} />
                <div style={actionStyle}>
                  <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" disabled={busy || rounds.length === 0} onClick={() => void inspect()}>
                    {t(preview ? 'submission.refreshPreview' : 'submission.preview')}
                  </Button>
                </div>
                {preview && (
                  <>
                    <div role="status" style={statusStyle}>
                      {tpl(t('submission.previewCounts'), { papers: preview.papers.length, files: selected.size, missing })}
                    </div>
                    <div style={statusStyle}>{t('submission.captureTime')}</div>
                    <div style={statusStyle}>
                      {(['included', 'excluded', 'read', 'unread'] as const).map((state) =>
                        t('screening.' + state) + ' ' + preview.papers.filter((entry) => entry.screening === state).length,
                      ).concat(t('submission.unrecorded') + ' ' + preview.papers.filter((entry) => !entry.screening).length).join(' · ')}
                    </div>
                    {attachments.length > 0 && (
                      <details open>
                        <summary>{t('submission.selectFiles')}</summary>
                        <div style={{ ...stack, gap: 4, maxHeight: '24vh', overflowY: 'auto' }}>
                          {attachments.map(({ material, title }) => (
                            <label key={material.key}>
                              <input type="checkbox" checked={selected.has(material.key)} disabled={busy || material.missing || !material.token}
                                onChange={(event) => {
                                  const next = new Set(selected)
                                  if (event.target.checked) next.add(material.key)
                                  else next.delete(material.key)
                                  setSelected(next)
                                  setRequestId(crypto.randomUUID())
                                }} />{' '}
                              {title} · {t('submission.role.' + material.role)} · {material.name}{material.missing ? ' · ' + t('submission.missingFile') : ''}
                            </label>
                          ))}
                        </div>
                      </details>
                    )}
                    <Button className="ls-btn ls-btn-primary ls-btn-compact" type="button" size="sm" disabled={busy || !name.trim()} onClick={() => void save()}>{t('submission.save')}</Button>
                  </>
                )}
              </div>
            )}
            {mode === 'library' && (
              <>
                {libraryLoading && <div role="status">{t('submission.loading')}</div>}
                {libraryError && <div role="alert" style={{ color: ERROR }}>{libraryError}</div>}
                {!libraryLoading && !libraryError && list.length === 0 && <div style={statusStyle}>{t('submission.empty')}</div>}
                {list.length > 0 && (
                  <label style={fieldStyle}>
                    {t('submission.library')}
                    <select className="ls-input" value={detail ? detail.projectId + '/' + detail.id : ''} disabled={reading} onChange={(event) => {
                      const entry = list.find((item) => item.projectId + '/' + item.id === event.target.value)
                      if (entry) void read(entry)
                      else setDetail(null)
                    }}>
                      <option value="">{t('submission.pickBaseline')}</option>
                      {list.map((entry) => <option key={entry.projectId + '/' + entry.id} value={entry.projectId + '/' + entry.id}>{submissionLabel(entry)}</option>)}
                    </select>
                  </label>
                )}
                {reading && <div role="status">{t('submission.loading')}</div>}
                {detail && <SnapshotView t={t} snapshot={detail} onCompare={onCompare} />}
              </>
            )}
            {busy && <div role="status">{t('submission.loading')}</div>}
            {error && <div role="alert" style={{ color: ERROR }}>{error}</div>}
          </>
        )}
      </div>
    </Modal>
  )
}

function SnapshotView({ t, snapshot, onCompare }: {
  t: Translate
  snapshot: SubmissionSnapshot
  onCompare?: (saved: SubmissionSummary) => void
}): ReactElement {
  const studies = new Map<string, Map<string, SubmissionPaper>>()
  for (const entry of snapshot.papers) {
    const key = confirmedStudyKey(entry.notes)
    if (!key) continue
    const reports = studies.get(key) ?? new Map()
    reports.set(entry.paper.paperId, entry)
    studies.set(key, reports)
  }
  const linkedStudies = [...studies.values()].filter((reports) => reports.size > 1)
  return (
    <div style={stack}>
      <strong>{submissionLabel(snapshot)}</strong>
      <div>{tpl(t('submission.savedCounts'), { papers: snapshot.paperCount, files: snapshot.materialCount })}</div>
      {onCompare && <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" type="button" size="sm" onClick={() => onCompare(snapshot)}>{t('submission.compare')}</Button>}
      {snapshot.rounds.map((round) => (
        <details key={round.taskId + ':' + round.roundId}>
          <summary>{roundLabel(t, round)} · {t('submission.frozenRecords')}</summary>
          <ul style={{ marginBlock: 6, paddingInlineStart: 20 }}>
            {round.sources.map((source) => <li key={source.id}>{t('source.' + source.id)} · {source.error || source.note || source.count}</li>)}
            {round.risBatches.map((batch) => <li key={batch.id}>{batch.database} · {batch.fileName}</li>)}
          </ul>
          {round.conditions.queries.filter((query) => query.enabled).map((query) => <div key={query.id}>{query.name} · {query.text}</div>)}
          {round.runs.map((run) => (
            <details key={run.queryId + ':' + run.source}>
              <summary>{t('source.' + run.source)} · {run.adaptedQuery}</summary>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify({ stopReason: run.stopReason, pages: run.pages }, null, 2)}</pre>
            </details>
          ))}
        </details>
      ))}
      {linkedStudies.length > 0 && (
        <details>
          <summary>{t('submission.linkedStudies')} · {linkedStudies.length}</summary>
          {[...linkedStudies].map((reports) => {
            const entries = [...reports.values()]
            return (
              <div key={confirmedStudyKey(entries[0].notes)}>
                <strong>{entries[0].notes?.studyId}</strong>
                <ul style={{ paddingInlineStart: 20 }}>
                  {entries.map((entry) => <li key={entry.paper.paperId}>{entry.paper.title} · {entry.notes?.studyBasis}</li>)}
                </ul>
              </div>
            )
          })}
        </details>
      )}
      {snapshot.papers.map((entry) => (
        <details key={entry.taskId + ':' + entry.roundId + ':' + entry.paper.paperId}>
          <summary>{entry.paper.title} · {entry.screening ? t('screening.' + entry.screening) : t('submission.unrecorded')}</summary>
          <div style={stack}>
            <div style={statusStyle}>{entry.paper.authors.join(', ')} · {entry.paper.year ?? '—'} · {entry.paper.venue}</div>
            <div>{[entry.paper.doi, entry.paper.ids.pmid && 'PMID ' + entry.paper.ids.pmid, entry.paper.arxivVersionId || entry.paper.ids.arxivId].filter(Boolean).join(' · ')}</div>
            <div>{t('submission.round')} · {snapshot.rounds.filter((round) => round.taskId === entry.taskId && round.roundId === entry.roundId).map((round) => roundLabel(t, round)).join('')}</div>
            <div>{t('submission.origins')} · {[...entry.paper.hitSources.map((hit) => t('source.' + hit.source)),
              ...(entry.paper.risBatchIds ?? []).flatMap((id) => snapshot.rounds.flatMap((round) => round.risBatches.filter((batch) => batch.id === id).map((batch) => batch.database))),
              ...(entry.paper.supplement ? [entry.paper.supplement.kind + ' ' + entry.paper.supplement.id] : [])].join(' · ') || t('submission.unrecorded')}</div>
            <div>{t('submission.screeningReason')} · {entry.notes?.screeningReason || t('submission.unrecorded')}</div>
            <div>{t('submission.readVersion')} · {entry.notes?.readVersion || t('submission.unrecorded')}</div>
            {entry.notes?.studyId && <div>{t('submission.studyId')} · {entry.notes.studyId} · {entry.notes.studyBasis || t('submission.pending')}</div>}
            {entry.notes?.versionOf && <div>{t('submission.versionOf')} · {entry.notes.versionOf} · {entry.notes.versionBasis || t('submission.pending')}</div>}
            {entry.zotero.length === 0 && <div>Zotero · {t('submission.unrecorded')}</div>}
            {entry.positions.length > 0 && (
              <details>
                <summary>{t('submission.positions')}</summary>
                {entry.positions.map((hit, index) => (
                  <div key={index}>{t('source.' + hit.source)} · {hit.queryId} · {tpl(t('submission.position'), { page: hit.pageNo, position: hit.position })}</div>
                ))}
              </details>
            )}
            {entry.zotero.map((target, index) => (
              <div key={index}>Zotero · {[target.target, target.library, target.collectionKey, target.itemKey, ...target.attachmentKeys].filter(Boolean).join(' / ')}</div>
            ))}
            {entry.materials.map((file) => (
              <div key={file.key}>
                {t('submission.role.' + file.role)} · {file.sha256 ? (
                  <>
                    <a href={submissionMaterialUrl(snapshot.projectId, snapshot.id, file.sha256)} style={linkStyle}>{file.name}</a>
                    <div style={{ ...statusStyle, overflowWrap: 'anywhere' }}>{file.sha256}</div>
                  </>
                ) : file.name + ' · ' + t('submission.missingFile')}
              </div>
            ))}
          </div>
        </details>
      ))}
    </div>
  )
}

function materialOptions(preview: SubmissionPreview): { title: string; material: SubmissionMaterial }[] {
  const entries = preview.papers.flatMap((entry) => entry.materials.map((material) => ({ title: entry.paper.title, material })))
  return [...new Map(entries.map((entry) => [entry.material.key, entry])).values()]
}

export function submissionLabel(entry: SubmissionSummary): string {
  return entry.projectTitle + ' / ' + entry.name + ' · ' + new Date(entry.savedAt).toLocaleString()
}

export const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
export const stack = { display: 'grid', gap: 10, minWidth: 0, overflowWrap: 'anywhere' } as const
const actionStyle = { display: 'flex', flexWrap: 'wrap', gap: 8 } as const

const SUBMISSION_CSS = `
.ls-submission-modal{width:min(960px,calc(100vw - 32px));max-width:calc(100vw - 32px);max-height:calc(100dvh - 32px);box-sizing:border-box;background:var(--ls-surface);color:var(--ls-ink-1);border:1px solid var(--ls-line);border-radius:var(--ls-r-16);font-family:var(--ls-font)}
.ls-submission-drag{cursor:move;touch-action:none;user-select:none}
.ls-submission-modal .ls-submission-body{max-height:calc(100dvh - 230px);overflow-y:auto;padding:2px 4px 4px 0;font-size:13px;line-height:1.6;gap:16px}
.ls-submission-tabs{width:fit-content;max-width:100%;flex-wrap:wrap}
.ls-submission-form{display:grid;gap:18px;padding:18px;background:var(--ls-surface)}
.ls-submission-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.ls-submission-modal label{font-size:12px;color:var(--ls-ink-2)}
.ls-submission-modal .ls-input{min-width:0;min-height:36px;border-color:var(--ls-line);font-size:13px}
.ls-submission-modal button:not(.ls-seg-item):not(.ls-btn-primary){border:1px solid var(--ls-line);border-radius:8px;background:var(--ls-surface);color:var(--ls-ink-2);font-size:12px;line-height:1.5;padding:6px 12px;cursor:pointer}
.ls-submission-modal button:hover:not(:disabled):not(.ls-btn-primary):not(.ls-seg-item){background:var(--ls-surface-2);border-color:var(--ls-accent-line);color:var(--ls-accent-ink)}
.ls-submission-modal button:disabled{opacity:.5;cursor:default}
.ls-submission-modal button:focus-visible{outline:2px solid var(--ls-accent);outline-offset:2px}
.ls-submission-modal button.ls-submission-close{position:relative;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;flex-shrink:0;font-size:0;color:var(--ls-ink-2)}
.ls-submission-close>*{display:none}
.ls-submission-close::before,.ls-submission-close::after{content:'';position:absolute;width:16px;height:2px;border-radius:1px;background:currentColor;transform:rotate(45deg)}
.ls-submission-close::after{transform:rotate(-45deg)}
.ls-submission-modal details{padding:10px 12px;border:1px solid var(--ls-line);border-radius:8px;background:var(--ls-surface-2);min-width:0}
.ls-submission-modal summary{cursor:pointer;font-size:12.5px;font-weight:500;color:var(--ls-ink-1);overflow-wrap:anywhere}
.ls-submission-modal details[open]>summary{margin-bottom:10px}
.ls-submission-modal label:has(input[type=checkbox]){display:flex;align-items:flex-start;gap:8px;padding:8px;border-radius:6px;background:var(--ls-surface)}
.ls-submission-modal input[type=checkbox]{margin-top:3px}
@media(max-width:640px){.ls-submission-fields{grid-template-columns:1fr}.ls-submission-form{padding:12px}.ls-submission-modal .ls-submission-body{max-height:calc(100dvh - 200px)}}
`
