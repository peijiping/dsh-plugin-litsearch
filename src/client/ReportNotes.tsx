import { useEffect, useState, type ReactElement } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'

import type { ReportNotes as NoteValues, SubmissionMaterialRole } from '../search/submission'
import type { PaperDetail } from '../search/types'
import { removeReportFile, saveReportNotes, uploadReportFile } from './api'
import type { Translate } from './locales'
import { fieldStyle } from './SubmissionRounds'
import { ERROR, statusStyle } from './styles'

const noteFields: (keyof NoteValues)[] = ['screeningReason', 'readVersion', 'studyId', 'studyBasis', 'versionOf', 'versionBasis']

export function ReportNotes({ t, detail, onChanged }: {
  t: Translate
  detail: PaperDetail
  onChanged(): void
}): ReactElement {
  const [notes, setNotes] = useState<NoteValues>(() => detail.state?.submissionNotes ?? {})
  const [rev, setRev] = useState(detail.rev)
  const [dirty, setDirty] = useState(false)
  const [role, setRole] = useState<Exclude<SubmissionMaterialRole, 'main'>>('supplement')
  const [file, setFile] = useState<File | null>(null)
  const [inputKey, setInputKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const { taskId, paper: { paperId } } = detail

  // 同步模型写入；保留用户未保存的输入及原 rev，保存时由 Host 检查冲突。
  useEffect(() => {
    if (dirty || detail.rev < rev) return
    setNotes(detail.state?.submissionNotes ?? {})
    setRev(detail.rev)
  }, [detail.rev, detail.state?.submissionNotes, dirty, rev])

  async function update(action: () => Promise<unknown>): Promise<void> {
    setBusy(true)
    setDone(false)
    setError('')
    try {
      await action()
      setDone(true)
      onChanged()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <details>
      <summary>{t('submission.report')}</summary>
      <section style={{ display: 'grid', gap: 8, paddingBlock: 8 }}>
        <p style={statusStyle}>{t('submission.studyHint')}</p>
        {noteFields.map((key) => (
          <label key={key} style={fieldStyle}>
            {t('submission.' + key)}
            <input value={notes[key] ?? ''} maxLength={key === 'studyId' ? 120 : 1000} disabled={busy} onChange={(event) => {
              setNotes({ ...notes, [key]: event.target.value })
              setDirty(true)
              setDone(false)
            }} />
          </label>
        ))}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" disabled={busy} onClick={() => void update(async () => {
            const result = await saveReportNotes(taskId, paperId, notes, rev)
            setRev(result.rev)
            setDirty(false)
          })}>{t('submission.saveNotes')}</Button>
          {detail.rev > rev && <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" disabled={busy} onClick={() => {
            setNotes(detail.state?.submissionNotes ?? {})
            setRev(detail.rev)
            setDirty(false)
            setError('')
          }}>{t('submission.reloadNotes')}</Button>}
        </div>
        <div style={{ display: 'grid', gap: 6 }}>
          <label style={fieldStyle}>
            {t('submission.attachmentRole')}
            <select value={role} disabled={busy} onChange={(event) => setRole(event.target.value === 'correction' ? 'correction' : 'supplement')}>
              <option value="supplement">{t('submission.role.supplement')}</option>
              <option value="correction">{t('submission.role.correction')}</option>
            </select>
          </label>
          <label style={fieldStyle}>
            {t('submission.attachmentFile')}
            <input key={inputKey} type="file" disabled={busy} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
          </label>
          <Button className="ls-btn ls-btn-ghost ls-btn-compact" type="button" size="sm" variant="outline" disabled={busy || file === null}
            onClick={() => {
              if (!file) return
              void update(async () => {
                await uploadReportFile(taskId, paperId, role, file)
                setFile(null)
                setInputKey((value) => value + 1)
              })
            }}>{t('submission.attach')}</Button>
        </div>
        {(detail.state?.reportMaterials ?? []).map((material) => (
          <div key={material.role + ':' + material.sha256}>
            {t('submission.role.' + material.role)} · {material.name}{' '}
            <button type="button" disabled={busy} onClick={() => void update(() => removeReportFile(taskId, paperId, material.role, material.sha256))}>
              {t('submission.remove')}
            </button>
          </div>
        ))}
        {done && <div role="status">{t('submission.notesSaved')}</div>}
        {error && <div role="alert" style={{ color: ERROR }}>{error}</div>}
      </section>
    </details>
  )
}
