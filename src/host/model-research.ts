import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { getSettings } from '../search/config.js'
import { SearchError } from '../search/errors.js'
import { asRecord } from '../search/normalize.js'
import type { ReportNotes, SaveSubmission, SubmissionRoundRef } from '../search/submission.js'
import { readAttachmentFile, readLocalFile, sessionAttachments } from './model-attachments.js'
import type { ModelOperationDeps } from './model-operations.js'
import { submissionSummary } from './tasks/submission-store.js'
import { activeRoundOf } from './tasks/rounds.js'
import { MAX_RIS_BYTES } from './tasks/ris-parser.js'
import type { TaskService } from './tasks/service.js'
import { resolveSessionWorkspace } from './workspace.js'

type Args = Record<string, unknown>
const str = (description: string) => ({ type: 'string', description })
const taskId = str('任务 ID；省略时使用本会话当前任务。')
const fileFields = { path: str('用户提供的本地文件路径。'), attachment: str('本会话附件的完整文件名或 attachmentId；与 path 二选一。') }
const categories = ['added', 'common', 'missing', 'versions', 'pending', 'needsFullText'] as const
const noteKeys = ['screeningReason', 'readVersion', 'studyId', 'studyBasis', 'versionOf', 'versionBasis'] as const

function text(args: Args, key: string, required = false, max = 4096): string | undefined {
  const value = args[key]
  if (value === undefined && !required) return undefined
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new SearchError('bad_request', `${key} 需要 1 到 ${max} 字符的文本`)
  return value.trim()
}

function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new SearchError('bad_request', '请传入刚读取的 rev')
  return value
}

function rounds(value: unknown, requireRev = false): (SubmissionRoundRef & { rev: number })[] {
  if (!Array.isArray(value) || !value.length || value.length > 50) throw new SearchError('bad_request', '请选择 1 到 50 个轮次')
  const seen = new Set<string>()
  return value.map((raw) => {
    const entry = asRecord(raw)
    const ref = { taskId: text(entry, 'taskId', true, 80)!, roundId: text(entry, 'roundId', true, 30)! }
    const key = JSON.stringify(ref)
    if (seen.has(key)) throw new SearchError('bad_request', '轮次重复')
    seen.add(key)
    return { ...ref, rev: requireRev ? revision(entry['rev']) : 0 }
  })
}

function page<T>(items: T[], args: Args) {
  const offset = args['offset'] ?? 0
  const limit = args['limit'] ?? 20
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new SearchError('bad_request', 'offset 需非负整数，limit 需为 1 到 100')
  }
  return { total: items.length, offset, items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null }
}

export function researchOperations(service: TaskService, deps: ModelOperationDeps) {
  const operation = (name: string, description: string, actions: string[], properties: Args, run: (args: Args, sessionId?: string, signal?: AbortSignal) => Promise<unknown>) => ({
    name, description,
    parameters: { type: 'object', properties: { action: { type: 'string', enum: actions }, ...properties }, required: ['action'], additionalProperties: false },
    async run(args: Args, sessionId?: string, signal?: AbortSignal) {
      if (!actions.includes(text(args, 'action', true)!)) throw new SearchError('bad_request', '不支持的 action')
      await service.ready
      return JSON.stringify(await run(args, sessionId, signal), null, 2)
    },
  })
  const current = async (args: Args, sessionId?: string) => {
    const id = text(args, 'taskId')
    const task = id ? await service.get(id) : await service.currentTask(sessionId)
    if (!task) throw new SearchError('not_found', '请先打开检索任务')
    return task
  }
  const file = async (args: Args, sessionId: string | undefined, max: number, signal?: AbortSignal, extension?: RegExp) => {
    const path = text(args, 'path')
    const selector = text(args, 'attachment')
    if (path && selector) throw new SearchError('bad_request', 'path 和 attachment 二选一')
    if (path) return { name: basename(path), bytes: await readLocalFile(path, await resolveSessionWorkspace(sessionId), max) }
    const sessions = deps.sessionFiles?.()
    const attachments = deps.attachments?.()
    if (!sessionId || !sessions || !attachments) throw new SearchError('bad_request', '请提供本地文件路径，或在支持附件的会话上传文件')
    const refs = await sessionAttachments(sessions, sessionId, signal, selector === undefined, extension)
    const candidates = selector ? refs.filter((ref) => ref.name === selector || ref.attachmentId === selector) : refs
    if (candidates.length !== 1) throw new SearchError('bad_request', `请唯一指定附件：${refs.map((ref) => ref.name + ' (' + ref.attachmentId + ')').join('、')}`)
    return { name: candidates[0].name, bytes: await readAttachmentFile(attachments, candidates[0], max, signal) }
  }
  const feedback = (id: string, title: string, message: string, sessionId?: string, submissionSaved = false) => {
    service.focusTask(id, title, sessionId, true)
    if (sessionId) service.requestPanel(sessionId, { action: 'research', taskId: id, message, submissionSaved })
  }
  const paging = { offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }
  const roundFields = { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', properties: { taskId, roundId: str('从 rounds 或 preview 获取的轮次 ID。'), rev: { type: 'integer', minimum: 1 } }, required: ['taskId', 'roundId'], additionalProperties: false } }
  return [
    operation('literature_import', '与界面共用 RIS 导入。attachments 列出聊天 RIS 附件；preview 解析并返回文件指纹、匹配数与坏记录位置，不写入；commit 必须携带 preview 的 fingerprint 和同一文件及来源信息；batches 查看已导入来源。重复导入不重复建篇。',
      ['attachments', 'preview', 'commit', 'batches'], { taskId, ...fileFields, database: str('来源数据库名称，独立于在线检索源；导入必填。'), searchedAt: str('实际检索日期 YYYY-MM-DD，可省略。'), query: str('原始检索策略，最多 5000 字符。'), fingerprint: str('preview 返回的文件指纹，commit 必填。') },
      async (args, sessionId, signal) => {
        if (args['action'] === 'attachments') {
          const sessions = deps.sessionFiles?.()
          if (!sessions || !sessionId) throw new SearchError('bad_request', '当前宿主未提供聊天附件读取')
          return sessionAttachments(sessions, sessionId, signal, false, /\.ris$/i)
        }
        const task = await current(args, sessionId)
        if (args['action'] === 'batches') return service.risBatches(task.id)
        const database = text(args, 'database', true, 200)!
        const searchedAt = text(args, 'searchedAt', false, 10) ?? ''
        if (searchedAt && (!/^\d{4}-\d{2}-\d{2}$/.test(searchedAt) || !Number.isFinite(Date.parse(searchedAt)) || new Date(searchedAt).toISOString().slice(0, 10) !== searchedAt)) throw new SearchError('bad_request', '请输入有效的检索日期')
        const fingerprint = args['action'] === 'commit' ? text(args, 'fingerprint', true, 64)! : undefined
        if (fingerprint && !/^[a-f0-9]{64}$/.test(fingerprint)) throw new SearchError('bad_request', '请先 preview 获取有效指纹')
        const input = await file(args, sessionId, MAX_RIS_BYTES, signal, /\.ris$/i)
        const result = await service.importRis(task.id, input.bytes, { fileName: input.name, database, searchedAt, query: text(args, 'query', false, 5000) ?? '' }, fingerprint)
        if (fingerprint) feedback(task.id, task.title, `RIS 导入完成：新增 ${result.added}，匹配 ${result.matched}，问题记录 ${result.issues.length}。${result.alreadyImported ? '文件已导入，无需重复导入。' : ''}`, sessionId)
        return { taskId: task.id, ...result }
      }),
    operation('literature_report', '读取与维护论文的投稿材料和研究关系。get 返回题录、筛读、原因、所读版本及附件；notes 按 rev 更新提交的字段并保留其他字段，空字符串清除字段；attachFile/removeFile 管理附录或勘误，正文用 literature_paper attachPdf。筛读状态仍用 literature_task annotate。研究或版本关系仅在有依据时填写；这不是分阶段筛读历史。',
      ['get', 'notes', 'attachFile', 'removeFile'], { taskId, paperId: str('从插件结果获取的 paperId，必填。'), rev: { type: 'integer', minimum: 1 }, notes: { type: 'object', properties: Object.fromEntries(noteKeys.map((key) => [key, str(key)])), additionalProperties: false }, ...fileFields, role: { type: 'string', enum: ['supplement', 'correction'] }, sha256: str('get 返回的附件指纹。') },
      async (args, sessionId, signal) => {
        const task = await current(args, sessionId)
        const id = text(args, 'paperId', true)!
        const detail = await service.paperDetail(task.id, id, await resolveSessionWorkspace(sessionId))
        if (args['action'] === 'get') return detail
        if (args['action'] === 'notes') {
          if (!args['notes'] || typeof args['notes'] !== 'object' || Array.isArray(args['notes'])) throw new SearchError('bad_request', 'notes 需要对象')
          const notes: ReportNotes = { ...detail.state?.submissionNotes }
          for (const [key, value] of Object.entries(args['notes'])) {
            if (!noteKeys.includes(key as typeof noteKeys[number]) || typeof value !== 'string' || value.trim().length > (key === 'studyId' ? 120 : 1000)) throw new SearchError('bad_request', '无效的记录字段或长度')
            const field = key as keyof ReportNotes
            if (value.trim()) notes[field] = value.trim()
            else delete notes[field]
          }
          await service.updateReportNotes(task.id, id, notes, revision(args['rev']))
        } else {
          const role = text(args, 'role', true)
          if (role !== 'supplement' && role !== 'correction') throw new SearchError('bad_request', 'role 需为 supplement 或 correction')
          if (args['action'] === 'attachFile') {
            const input = await file(args, sessionId, getSettings().pdfMaxMb * 1024 * 1024, signal)
            if (input.name.length > 200) throw new SearchError('bad_request', '附件名称超过 200 字符')
            await service.attachReportFile(task.id, id, role, input.name, input.bytes)
          } else {
            const hash = text(args, 'sha256', true)!
            if (!/^[a-f0-9]{64}$/.test(hash)) throw new SearchError('bad_request', '附件指纹无效')
            await service.detachReportFile(task.id, id, role, hash)
          }
        }
        return service.paperDetail(task.id, id, await resolveSessionWorkspace(sessionId))
      }),
    operation('literature_submission', '与界面共用不可变投稿清单。rounds 列出任务可冻结的轮次；list 查课题清单；preview 分页预览跨任务轮次及附件 token/rev，返回 requestId；按 nextOffset 读取后续论文材料；save 必须原样传 preview 的 requestId、rounds 的 rev 与明确选用的 materials（无附件传 []），冻结后不可覆盖；get 分页读取已保存记录；compare 以清单为基准列新增/共有/本轮未见/新版本/待核对/待全文与策略、来源变化；compare 首次读取会在本会话面板展示相同基准、轮次和类别，commandId 用 literature_panel status 查询；后续分页不重复切页面；material 将档案附件导出到插件目录。不得自行猜测材料或关系依据。',
      ['rounds', 'list', 'preview', 'save', 'get', 'compare', 'material'], { taskId, projectId: str('课题 ID；新课题使用纳入清单的任务 ID。'), id: str('已保存清单 ID；save 使用 preview 返回的 requestId。'), name: str('清单名称，最多 120 字符。'), rounds: roundFields, materials: { type: 'array', items: { type: 'object', properties: { key: str('preview 中材料 key'), token: str('preview 中材料 token') }, required: ['key', 'token'], additionalProperties: false } }, category: { type: 'string', enum: ['added', 'common', 'missing', 'versions', 'pending', 'needsFullText'] }, sha256: str('档案附件指纹。'), ...paging },
      async (args, sessionId) => {
        const action = args['action']
        if (action === 'list') return page(await service.submissions.store.list(), args)
        if (action === 'rounds') {
          const task = await current(args, sessionId)
          return { taskId: task.id, rounds: await service.submissionRounds(task.id) }
        }
        if (action === 'preview') {
          const refs = args['rounds'] === undefined ? await current(args, sessionId).then((task) => {
            const round = activeRoundOf(task)
            if (!round) throw new SearchError('not_found', '任务没有轮次')
            return [{ taskId: task.id, roundId: round.id }]
          }) : rounds(args['rounds'])
          const preview = await service.submissions.preview(refs)
          const { items: papers, ...pagination } = page(preview.papers, args)
          return { requestId: randomUUID(), rounds: preview.rounds, papers, ...pagination }
        }
        const projectId = text(args, 'projectId', true, 80)!
        const id = text(args, 'id', true, 80)!
        if (action === 'save') {
          if (!Array.isArray(args['materials'])) throw new SearchError('bad_request', '请明确选择 materials；不选附件传 []')
          const seen = new Set<string>()
          const materials: SaveSubmission['materials'] = args['materials'].map((raw) => {
            const row = asRecord(raw)
            const key = text(row, 'key', true)!, token = text(row, 'token', true)!
            if (seen.has(key)) throw new SearchError('bad_request', '附件选择重复')
            seen.add(key)
            return { key, token }
          })
          const refs = rounds(args['rounds'], true)
          const result = await service.submissions.save({ id, projectId, name: text(args, 'name', true, 120)!, rounds: refs, materials })
          const task = await service.get(refs[0].taskId)
          feedback(task.id, task.title, `投稿清单「${result.name}」已保存：${result.paperCount} 篇，${result.materialCount} 份材料。可在投稿清单中查看。`, sessionId, true)
          return result
        }
        if (action === 'material') {
          const hash = text(args, 'sha256', true)!
          const material = await service.submissions.material(projectId, id, hash)
          const dir = join(service.root, 'out', 'submissions', projectId, id)
          await mkdir(dir, { recursive: true })
          const path = join(dir, hash + '-' + basename(material.name).replace(/[\\\x00-\x1f]/gu, '_'))
          await writeFile(path, material.bytes)
          return { path, name: material.name, bytes: material.bytes.length }
        }
        if (action === 'compare') {
          const comparison = await service.submissions.compare(projectId, id, rounds(args['rounds']))
          const category = text(args, 'category') ?? 'added'
          if (!['added', 'common', 'missing', 'versions', 'pending', 'needsFullText'].includes(category)) throw new SearchError('bad_request', '对比类别无效')
          const key = category as 'added' | 'common' | 'missing' | 'versions' | 'pending' | 'needsFullText'
          const selected = page(comparison[key] as unknown[], args)
          let commandId: string | undefined
          if (sessionId && selected.offset === 0) {
            const task = args['taskId'] === undefined
              ? await service.get(comparison.current[0].taskId) : await current(args, sessionId)
            if (!comparison.current.some((round) => round.taskId === task.id)) throw new SearchError('bad_request', '展示任务必须属于本次对比的轮次')
            const baseline = submissionSummary(await service.submissions.read(projectId, id))
            service.setCurrentTask(task.id, sessionId)
            service.focusTask(task.id, task.title, sessionId, true)
            commandId = service.requestPanel(sessionId, {
              action: 'comparison', taskId: task.id, comparison: { mode: 'submission', baseline, report: comparison, category: key },
            })
          }
          return { projectId, id, category, counts: Object.fromEntries(categories.map((key) => [key, comparison[key].length])), current: comparison.current, previous: comparison.previous, ...selected,
            commandId, panelStatus: commandId ? 'pending' : undefined,
            panelHint: commandId ? '已请求面板展示相同清单、轮次与类别；用 literature_panel status 核对实际展示状态。' : undefined }

        }
        const snapshot = await service.submissions.read(projectId, id)
        const { papers, ...meta } = snapshot
        return { ...meta, ...page(papers, args) }
      }),
  ]
}
