import { readResearchOptions } from '../search/research-options.js'
/**
 * Host HTTP 路由：`/dsh-litsearch/api/*`。
 *
 * 面板与设置页都从这里取数；统一信封 `{ok:true,data}` / `{ok:false,error}`。
 * 信任栅栏：Host 头必须是回环地址（防 DNS rebinding），并拒绝
 * `sec-fetch-site: cross-site`。写端点额外要求自定义头 + JSON content-type，
 * 两者一起让浏览器必须预检，堵掉跨站表单与简单请求。
 */

import { spawn } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, extname, isAbsolute, resolve } from 'node:path'

import {
  getSettings,
  MAX_LIMIT,
  ROUTE_PREFIX,
  SESSION_HEADER,
  WRITE_HEADER,
} from '../search/config.js'
import { SearchError } from '../search/errors.js'
import { FULL_TEXT_CATEGORIES } from '../search/fulltext.js'
import type { ReportNotes, SaveSubmission, SubmissionRoundRef } from '../search/submission.js'
import { asRecord } from '../search/normalize.js'
import { isSourceId } from '../search/providers/index.js'
import { TASK_LANGUAGES, TRANSLATE_ENGINES, TRANSLATE_TARGETS } from '../search/types.js'
import type {
  AnnotationInput,
  ApiEnvelope,
  ApiError,
  ApiErrorCode,
  CleanupScope,
  ExportFile,
  ExportFormat,
  PdfStatus,
  Screening,
  SortMode,
  SourceId,
  SearchPlan,
  TaskGroup,
  TaskLanguage,
  TaskOrigin,
  TranslateInput,
  ViewSnapshot,
  ComparisonContext,
} from '../search/types.js'
import type {
  CreateTaskInput,
  QueryInput,
  ResultsFilter,
  TaskListFilter,
  TaskPatch,
  TaskService,
} from './tasks/service.js'
import { resolvePdfRoot } from './pdf/store.js'
import { pickDirectory } from './picker.js'
import type { TranslateFn } from './translate.js'
import { activeRoundOf } from './tasks/rounds.js'
import { MAX_RIS_BYTES } from './tasks/ris-parser.js'
import { resolveSessionWorkspace } from './workspace.js'

/** 方案生成函数：只生成方案，不写任务、不调用任何数据源。 */
export type GeneratePlanFn = (
  request: string,
  opts?: { taskId?: string; signal?: AbortSignal },
) => Promise<{ plan: SearchPlan; model: { provider: string; model: string } }>

/** dsh `webServer` 的最小结构接口（类型不在已安装的 dsh 包里）。 */
export interface WebServerLike {
  register(options: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

const MAX_BODY_BYTES = 1_000_000

const SORT_MODES: readonly SortMode[] = ['relevance', 'citations', 'year']
const LANGUAGES = TASK_LANGUAGES
const ORIGINS: readonly TaskOrigin[] = ['model', 'panel', 'history', 'api']
const SCREENINGS: readonly Screening[] = ['unread', 'read', 'included', 'excluded']
const PDF_STATUSES: readonly PdfStatus[] = [
  'unknown',
  'available',
  'downloaded',
  'missing',
  'html-only',
  'paywalled',
  'blocked',
  'failed',
]
const EXPORT_FORMATS: readonly ExportFormat[] = ['csv', 'ris', 'bibtex', 'md', 'missing-csv', 'missing-md']
const CLEANUP_SCOPES: readonly CleanupScope[] = ['tasks', 'pdf', 'all']
const MAX_ANNOTATIONS = 50

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  const host = hostHeader.replace(/:\d+$/u, '').toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

function isTrusted(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') return false
  return isLoopbackHost(req.headers.host)
}

/** 面板把当前会话 id 放在请求头里；iframe 预览等无法带头部的 GET 用查询参数。 */
function readSessionId(req: IncomingMessage, params: URLSearchParams): string | undefined {
  const header = req.headers[SESSION_HEADER]
  const raw =
    typeof header === 'string' && header.trim() !== '' ? header : params.get('session') ?? ''
  const id = raw.trim()
  return id === '' ? undefined : id
}

/** 写端点要求自定义头 + JSON：跨站请求无法在不触发预检的情况下伪造。 */
function hasWriteIntent(req: IncomingMessage, uploadType?: string): boolean {
  if (req.headers[WRITE_HEADER] !== '1') return false
  const type = req.headers['content-type']
  return typeof type === 'string' &&
    (uploadType ? type === uploadType : type.toLowerCase().includes('application/json'))
}

function sendJson(res: ServerResponse, status: number, payload: ApiEnvelope<unknown>): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function fail(res: ServerResponse, status: number, code: ApiErrorCode, message: string): void {
  const error: ApiError = { code, message }
  sendJson(res, status, { ok: false, error })
}

function ok<T>(res: ServerResponse, data: T, status = 200): void {
  sendJson(res, status, { ok: true, data })
}

function sendFile(res: ServerResponse, file: ExportFile): void {
  const body = Buffer.from(file.content, 'utf8')
  res.writeHead(200, {
    'content-type': file.mime,
    'content-length': body.length,
    'content-disposition': `attachment; filename="${file.filename}"`,
    'cache-control': 'no-store',
  })
  res.end(body)
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(html)
}

/**
 * 在系统文件管理器中定位文件：macOS Finder、Windows 资源管理器、Linux 桌面。
 * 只接受已存在的 PDF 文件或目录（批量下载的「打开下载目录」用后者），
 * 避免这个端点被当成任意路径探测。
 */
async function revealInFileManager(
  rawPath: string,
  downloadRoot?: string,
): Promise<{ path: string }> {
  const target = resolve(rawPath)
  let info = await stat(target).catch(() => null)
  // 下载目录可能一篇都还没下过：打开前补建，避免点「打开下载目录」毫无反应。
  if (info === null && downloadRoot !== undefined && resolve(downloadRoot) === target) {
    await mkdir(target, { recursive: true })
    info = await stat(target).catch(() => null)
  }
  if (info === null) throw new SearchError('not_found', '文件不存在或已被移动')
  if (info.isDirectory()) {
    const [command, args] =
      process.platform === 'darwin'
        ? ['open', [target]]
        : process.platform === 'win32'
          ? ['explorer.exe', [target]]
          : ['xdg-open', [target]]
    await spawnDetached(command, args)
    return { path: target }
  }
  if (!info.isFile() || extname(target).toLowerCase() !== '.pdf') {
    throw new SearchError('bad_request', '只能定位 PDF 文件或下载目录')
  }
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', ['-R', target]]
      : process.platform === 'win32'
        ? ['explorer.exe', [`/select,${target}`]]
        : ['xdg-open', [dirname(target)]]
  await spawnDetached(command, args)
  return { path: target }
}

/** 启动系统命令后立即脱离，不等待它的生命周期。 */
async function spawnDetached(command: string, args: string[]): Promise<void> {
  await new Promise<void>((settle, rejectSpawn) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('error', rejectSpawn)
    child.once('spawn', () => {
      child.unref()
      settle()
    })
  })
}

function sendHtmlError(res: ServerResponse, error: unknown): void {
  const { status, error: apiError } = toApiError(error)
  sendHtml(
    res,
    status === 500 ? 502 : status,
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>全文不可用</title></head><body style="font:14px/1.7 -apple-system,'PingFang SC',sans-serif;padding:16px"><p>全文不可用：${escapeHtml(apiError.message)}</p></body></html>`,
  )
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
}

function statusFor(code: ApiErrorCode): number {
  switch (code) {
    case 'bad_request':
      return 400
    case 'not_found':
      return 404
    case 'conflict':
      return 409
    case 'timeout':
      return 504
    case 'network_error':
    case 'upstream_error':
      return 502
    default:
      return 500
  }
}

function toApiError(error: unknown): { status: number; error: ApiError } {
  if (error instanceof SearchError) {
    return { status: statusFor(error.code), error: { code: error.code, message: error.message } }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { status: 500, error: { code: 'internal_error', message } }
}

function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > max) {
        reject(new SearchError('bad_request', '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJsonBody(req: IncomingMessage, max?: number): Promise<Record<string, unknown>> {
  const raw = (await readBody(req, max)).toString('utf8')
  if (raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new SearchError('bad_request', '请求体不是合法 JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SearchError('bad_request', '请求体必须是 JSON 对象')
  }
  return asRecord(parsed)
}

function readString(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new SearchError('bad_request', `${name} 必须是字符串`)
  return value.trim().slice(0, max)
}

function readSubmissionRounds(value: unknown): (SubmissionRoundRef & { rev?: number })[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw new SearchError('bad_request', '请选择 1 到 50 个检索轮次')
  }
  const seen = new Set<string>()
  return value.map((entry: unknown) => {
    const row = asRecord(entry)
    const taskId = readString(row['taskId'], 'taskId', 80) ?? ''
    const roundId = readString(row['roundId'], 'roundId', 30) ?? ''
    const key = JSON.stringify([taskId, roundId])
    if (!taskId || !roundId || seen.has(key)) throw new SearchError('bad_request', '检索轮次无效或重复')
    seen.add(key)
    return { taskId, roundId, rev: readInt(row['rev'], 'rev', 1, Number.MAX_SAFE_INTEGER) }
  })
}

async function handleSubmissions(service: TaskService, req: IncomingMessage, res: ServerResponse, seg: string[]): Promise<void> {
  await service.ready
  const [, projectId, id, action, hash] = seg
  const submissions = service.submissions
  if (req.method === 'GET') {
    if (seg.length === 1) return ok(res, await submissions.store.list())
    if (seg.length === 3) return ok(res, await submissions.read(projectId, id))
    if (seg.length === 5 && action === 'materials') {
      const { name, bytes } = await submissions.material(projectId, id, hash)
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': bytes.length,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name.replace(/[\uD800-\uDFFF]/gu, '�')).replace(/['()*]/gu, (c) => '%' + c.charCodeAt(0).toString(16))}`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      })
      res.end(bytes)
      return
    }
  } else if (req.method === 'POST') {
    if (seg.length === 2 && projectId === 'preview') {
      return ok(res, await submissions.preview(readSubmissionRounds((await readJsonBody(req))['rounds'])))
    }
    if (seg.length === 4 && action === 'compare') {
      return ok(res, await submissions.compare(projectId, id, readSubmissionRounds((await readJsonBody(req))['rounds'])))
    }
    if (seg.length === 1) {
      const body = await readJsonBody(req)
      const name = readString(body['name'], 'name', 120)
      if (!name) throw new SearchError('bad_request', '请填写投稿清单名称')
      const rounds = readSubmissionRounds(body['rounds']).map((round) => {
        if (round.rev === undefined) throw new SearchError('bad_request', '请先预览投稿清单')
        return { ...round, rev: round.rev }
      })
      const rows = body['materials']
      if (!Array.isArray(rows)) throw new SearchError('bad_request', '附件选择无效')
      const seen = new Set<string>()
      const materials: SaveSubmission['materials'] = rows.map((row: unknown) => {
        const entry = asRecord(row)
        const key = typeof entry['key'] === 'string' ? entry['key'] : ''
        const token = typeof entry['token'] === 'string' ? entry['token'] : ''
        if (!key || !token || seen.has(key)) throw new SearchError('bad_request', '附件选择无效或重复')
        seen.add(key)
        return { key, token }
      })
      return ok(res, await submissions.save({
        id: readString(body['id'], 'id', 80) ?? '',
        projectId: readString(body['projectId'], 'projectId', 80) ?? '',
        name, rounds, materials,
      }), 201)
    }
  }
  fail(res, 404, 'not_found', '投稿清单端点不存在')
}

function readInt(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new SearchError('bad_request', `${name} 必须是 ${min}..${max} 的整数`)
  }
  return value
}

function readSourcesValue(value: unknown): SourceId[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new SearchError('bad_request', 'sources 必须是字符串数组')
  }
  const invalid = value.filter((item) => !isSourceId(item))
  if (invalid.length > 0) {
    throw new SearchError('bad_request', `未知数据源：${invalid.join(', ')}`)
  }
  return value as SourceId[]
}

function readStringArray(
  value: unknown,
  name: string,
  maxItems: number,
  maxLength: number,
): string[] | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new SearchError('bad_request', `${name} 必须是字符串数组`)
  }
  if (value.length > maxItems) {
    throw new SearchError('bad_request', `${name} 最多 ${maxItems} 项`)
  }
  return value.map((item) => item.trim().slice(0, maxLength)).filter((item) => item !== '')
}

/** 翻译入参：1~2 条非空文本；超长由翻译器统一报错，不在这里静默截断。 */
function readTranslateTexts(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new SearchError('bad_request', 'texts 必须是字符串数组')
  }
  if (value.length === 0 || value.length > 2) {
    throw new SearchError('bad_request', 'texts 需要 1~2 条')
  }
  return value.map((item) => item.trim()).filter((item) => item !== '')
}

/**
 * 解析客户端上报的当前视图快照。
 *
 * 只按白名单取值，未知字段 / 非基本类型一律丢弃；会话 id 由请求头决定，
 * 时间由 Host 重置，避免客户端伪造别的会话或让快照永不过期。
 */
function readComparisonContext(value: unknown): ComparisonContext | undefined {
  if (value === undefined) return undefined
  const row = asRecord(value)
  if (row['mode'] === 'task') {
    const withTaskId = readString(row['withTaskId'], 'withTaskId', 200)
    if (withTaskId) return { mode: 'task', withTaskId }
  } else if (row['mode'] === 'submission') {
    const projectId = readString(row['projectId'], 'projectId', 80)
    const id = readString(row['id'], 'id', 80)
    const category = readEnum(row['category'], 'category', ['added', 'common', 'missing', 'versions', 'pending', 'needsFullText'] as const)
    if (projectId && id && category) return { mode: 'submission', projectId, id, category, rounds: readSubmissionRounds(row['rounds']).map(({ taskId, roundId }) => ({ taskId, roundId })) }
  }
  throw new SearchError('bad_request', '对比视图无效')
}

function readViewSnapshot(body: Record<string, unknown>, sessionId: string): ViewSnapshot {
  const taskId = readString(body['taskId'], 'taskId', 200) ?? ''
  if (taskId === '') throw new SearchError('bad_request', '缺少 taskId')
  const filters: Record<string, string | number | boolean> = {}
  const rawFilters = body['filters']
  if (rawFilters !== null && typeof rawFilters === 'object' && !Array.isArray(rawFilters)) {
    for (const [key, value] of Object.entries(asRecord(rawFilters))) {
      const name = key.slice(0, 60)
      if (typeof value === 'string' && value.length <= 200) filters[name] = value
      else if (typeof value === 'number' && Number.isFinite(value)) filters[name] = value
      else if (typeof value === 'boolean') filters[name] = value
    }
  }
  const sort = readEnum(body['sort'], 'sort', SORT_MODES)
  const total = readInt(body['total'], 'total', 0, 1_000_000)
  return {
    sessionId,
    taskId,
    comparison: readComparisonContext(body['comparison']),
    at: Date.now(),
    pageIndex: readInt(body['pageIndex'], 'pageIndex', 0, 1_000_000) ?? 0,
    pageSize: readInt(body['pageSize'], 'pageSize', 1, 200) ?? 20,
    ...(total === undefined ? {} : { total }),
    ...(sort === undefined ? {} : { sort }),
    filters,
    pagePaperIds: readStringArray(body['pagePaperIds'], 'pagePaperIds', 200, 200) ?? [],
    selectedIds: readStringArray(body['selectedIds'], 'selectedIds', 1500, 200) ?? [],
    roundId: readString(body['roundId'], 'roundId', 80),
    rankingSnapshotId: readString(body['rankingSnapshotId'], 'rankingSnapshotId', 120),
    recommendationBatchId: readString(body['recommendationBatchId'], 'recommendationBatchId', 120),
    orderHash: readString(body['orderHash'], 'orderHash', 128),
    rev: readInt(body['rev'], 'rev', 0, 1_000_000_000) ?? 0,
  }
}

function readQueriesValue(value: unknown): QueryInput[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new SearchError('bad_request', 'queries 必须是数组')
  return value.map((entry, index) => {
    const record = asRecord(entry)
    const text = record['text']
    if (typeof text !== 'string' || text.trim() === '') {
      throw new SearchError('bad_request', `第 ${index + 1} 条检索式为空`)
    }
    const input: QueryInput = { text }
    const name = readString(record['name'], 'name', 80)
    if (name !== undefined) input.name = name
    if (record['enabled'] !== undefined) {
      if (typeof record['enabled'] !== 'boolean') {
        throw new SearchError('bad_request', 'enabled 必须是布尔值')
      }
      input.enabled = record['enabled']
    }
    const perSource = record['perSource']
    if (perSource !== undefined && perSource !== null) {
      const overrides: Partial<Record<SourceId, string>> = {}
      for (const [key, raw] of Object.entries(asRecord(perSource))) {
        if (!isSourceId(key)) throw new SearchError('bad_request', `未知数据源：${key}`)
        if (typeof raw !== 'string') {
          throw new SearchError('bad_request', `perSource.${key} 必须是字符串`)
        }
        overrides[key] = raw
      }
      input.perSource = overrides
    }
    const sources = readSourcesValue(record['sources'])
    if (sources !== undefined && sources.length > 0) input.sources = sources
    return input
  })
}

function readAnnotations(value: unknown): AnnotationInput[] {
  if (!Array.isArray(value)) throw new SearchError('bad_request', 'papers 必须是数组')
  if (value.length === 0) throw new SearchError('bad_request', 'papers 不能为空')
  if (value.length > MAX_ANNOTATIONS) {
    throw new SearchError('bad_request', `一次最多注解 ${MAX_ANNOTATIONS} 篇`)
  }
  return value.map((entry, index) => {
    const record = asRecord(entry)
    const paperId = readString(record['paperId'], 'paperId', 80)
    if (paperId === undefined || paperId === '') {
      throw new SearchError('bad_request', `第 ${index + 1} 条缺少 paperId`)
    }
    const input: AnnotationInput = { paperId }

    const screening = readEnum(record['screening'], 'screening', SCREENINGS)
    if (screening !== undefined) input.screening = screening

    if (record['groupId'] === null) input.groupId = null
    else {
      const groupId = readString(record['groupId'], 'groupId', 40)
      if (groupId !== undefined) input.groupId = groupId
    }

    return input
  })
}

function readGroups(value: unknown): TaskGroup[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new SearchError('bad_request', 'groups 必须是数组')
  return value.map((entry, index) => {
    const record = asRecord(entry)
    const id = readString(record['id'], 'id', 40)
    const name = readString(record['name'], 'name', 60)
    if (id === undefined || id === '') {
      throw new SearchError('bad_request', `第 ${index + 1} 个分组缺少 id`)
    }
    if (name === undefined || name === '') {
      throw new SearchError('bad_request', `第 ${index + 1} 个分组缺少名称`)
    }
    const group: TaskGroup = { id, name, order: index }
    const description = readString(record['description'], 'description', 500)
    if (description !== undefined && description !== '') group.description = description
    return group
  })
}

function readEnum<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
): T | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new SearchError('bad_request', `${name} 只能是 ${allowed.join(' / ')}`)
  }
  return value as T
}

function readCreateInput(body: Record<string, unknown>): Omit<CreateTaskInput, 'origin'> {
  const rawPlan = body['plan']
  const query = readString(body['query'], 'query', 500)
  const queries = readQueriesValue(body['queries'])
  if (rawPlan === undefined && (query === undefined || query === '') && queries === undefined) {
    throw new SearchError('bad_request', '缺少必填参数 query、queries 或 plan')
  }
  const input: Omit<CreateTaskInput, 'origin'> = { ...readResearchOptions(body) }
  if (query !== undefined && query !== '') input.query = query
  if (queries !== undefined) input.queries = queries
  if (rawPlan !== undefined) input.plan = rawPlan

  const title = readString(body['title'], 'title', 120)
  if (title !== undefined && title !== '') input.title = title
  const sources = readSourcesValue(body['sources'])
  if (sources !== undefined) input.sources = sources
  const pageSize = readInt(body['pageSize'], 'pageSize', 1, MAX_LIMIT)
  if (pageSize !== undefined) input.pageSize = pageSize
  const yearFrom = readInt(body['yearFrom'], 'yearFrom', 1, 9999)
  if (yearFrom !== undefined) input.yearFrom = yearFrom
  const yearTo = readInt(body['yearTo'], 'yearTo', 1, 9999)
  if (yearTo !== undefined) input.yearTo = yearTo
  if (body['openAccessOnly'] !== undefined) {
    if (typeof body['openAccessOnly'] !== 'boolean') {
      throw new SearchError('bad_request', 'openAccessOnly 必须是布尔值')
    }
    input.openAccessOnly = body['openAccessOnly']
  }
  const language = readEnum(body['language'], 'language', LANGUAGES)
  if (language !== undefined) input.language = language
  const types = readStringArray(body['types'], 'types', 20, 40)
  if (types !== undefined && types !== null) input.types = types
  const sort = readEnum(body['sort'], 'sort', SORT_MODES)
  if (sort !== undefined) input.sort = sort
  if (body['runNow'] !== undefined) {
    if (typeof body['runNow'] !== 'boolean') {
      throw new SearchError('bad_request', 'runNow 必须是布尔值')
    }
    input.runNow = body['runNow']
  }
  return input
}

function readPatch(body: Record<string, unknown>): TaskPatch {
  const patch: TaskPatch = {}
  const title = readString(body['title'], 'title', 120)
  if (title !== undefined) patch.title = title
  if (body['notes'] !== undefined) {
    if (typeof body['notes'] !== 'string') {
      throw new SearchError('bad_request', 'notes 必须是字符串')
    }
    patch.notes = body['notes']
  }
  if (body['pinned'] !== undefined) {
    if (typeof body['pinned'] !== 'boolean') {
      throw new SearchError('bad_request', 'pinned 必须是布尔值')
    }
    patch.pinned = body['pinned']
  }
  const groups = readGroups(body['groups'])
  if (groups !== undefined) patch.groups = groups

  const rawConditions = body['conditions']
  if (rawConditions !== undefined) {
    const record = asRecord(rawConditions)
    const conditions: NonNullable<TaskPatch['conditions']> = { ...readResearchOptions(record) }
    const queries = readQueriesValue(record['queries'])
    if (queries !== undefined) conditions.queries = queries
    const sources = readSourcesValue(record['sources'])
    if (sources !== undefined) conditions.sources = sources
    const pageSize = readInt(record['pageSize'], 'pageSize', 1, MAX_LIMIT)
    if (pageSize !== undefined) conditions.pageSize = pageSize
    if (record['yearFrom'] === null) conditions.yearFrom = null
    else {
      const yearFrom = readInt(record['yearFrom'], 'yearFrom', 1, 9999)
      if (yearFrom !== undefined) conditions.yearFrom = yearFrom
    }
    if (record['yearTo'] === null) conditions.yearTo = null
    else {
      const yearTo = readInt(record['yearTo'], 'yearTo', 1, 9999)
      if (yearTo !== undefined) conditions.yearTo = yearTo
    }
    if (record['openAccessOnly'] !== undefined) {
      if (typeof record['openAccessOnly'] !== 'boolean') {
        throw new SearchError('bad_request', 'openAccessOnly 必须是布尔值')
      }
      conditions.openAccessOnly = record['openAccessOnly']
    }
    const language = readEnum(record['language'], 'language', LANGUAGES)
    if (language !== undefined) conditions.language = language
    const types = readStringArray(record['types'], 'types', 20, 40)
    if (types !== undefined) conditions.types = types
    const sort = readEnum(record['sort'], 'sort', SORT_MODES)
    if (sort !== undefined) conditions.sort = sort
    patch.conditions = conditions
  }
  return patch
}

function readListFilter(params: URLSearchParams): TaskListFilter {
  const filter: TaskListFilter = {}
  const q = params.get('q')?.trim() ?? ''
  if (q !== '') filter.q = q
  const origin = readEnum(params.get('origin') ?? undefined, 'origin', ORIGINS)
  if (origin !== undefined) filter.origin = origin
  const pinned = params.get('pinned')
  if (pinned === '1' || pinned === 'true') filter.pinned = true
  else if (pinned === '0' || pinned === 'false') filter.pinned = false
  return filter
}

function readQueryInt(
  params: URLSearchParams,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = params.get(name)
  if (raw === null || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new SearchError('bad_request', `${name} 必须是整数`)
  return readInt(value, name, min, max)
}

function readResultsFilter(params: URLSearchParams): ResultsFilter {
  const filter: ResultsFilter = {}
  const offset = readQueryInt(params, 'offset', 0, Number.MAX_SAFE_INTEGER)
  if (offset !== undefined) filter.offset = offset
  const limit = readQueryInt(params, 'limit', 1, 200)
  if (limit !== undefined) filter.limit = limit
  const sort = readEnum(params.get('sort') ?? undefined, 'sort', SORT_MODES)
  if (sort !== undefined) filter.sort = sort
  const source = params.get('source') ?? ''
  if (source.trim() !== '') {
    const ids = [...new Set(source.split(',').map((item) => item.trim()).filter((item) => item !== ''))]
    for (const id of ids) {
      if (!isSourceId(id)) throw new SearchError('bad_request', `未知数据源：${id}`)
    }
    if (ids.length > 0) filter.source = ids.join(',')
  }
  const yearFrom = readQueryInt(params, 'yearFrom', 1, 9999)
  if (yearFrom !== undefined) filter.yearFrom = yearFrom
  const yearTo = readQueryInt(params, 'yearTo', 1, 9999)
  if (yearTo !== undefined) filter.yearTo = yearTo
  if (params.get('openAccessOnly') === '1' || params.get('openAccessOnly') === 'true') {
    filter.openAccessOnly = true
  }
  const q = params.get('q')?.trim() ?? ''
  if (q !== '') filter.q = q
  const screening = readEnum(params.get('screening') ?? undefined, 'screening', SCREENINGS)
  if (screening !== undefined) filter.screening = screening
  const queryId = params.get('queryId')?.trim() ?? ''
  if (queryId !== '') filter.queryId = queryId
  const type = params.get('type')?.trim() ?? ''
  if (type !== '') filter.type = type
  const language = readEnum(params.get('language') ?? undefined, 'language', LANGUAGES)
  if (language !== undefined) filter.language = language
  const hasPdf = params.get('hasPdf')
  if (hasPdf === '1' || hasPdf === 'true') filter.hasPdf = true
  const missingFullText = params.get('missingFullText')
  if (missingFullText === '1' || missingFullText === 'true') filter.missingFullText = true
  const hasFullText = params.get('hasFullText')
  if (hasFullText === '1' || hasFullText === 'true') filter.hasFullText = true
  const fullText = readEnum(params.get('fullText') ?? undefined, 'fullText', FULL_TEXT_CATEGORIES)
  if (fullText !== undefined) filter.fullText = fullText
  const pdfStatus = readEnum(params.get('pdfStatus') ?? undefined, 'pdfStatus', PDF_STATUSES)
  if (pdfStatus !== undefined) filter.pdfStatus = pdfStatus
  const groupId = params.get('groupId')?.trim() ?? ''
  if (groupId !== '') filter.groupId = groupId
  const venue = params.get('venue')?.trim() ?? ''
  if (venue !== '') filter.venue = venue
  const author = params.get('author')?.trim() ?? ''
  if (author !== '') filter.author = author
  const newOnly = params.get('new')
  if (newOnly === '1' || newOnly === 'true') filter.newOnly = true
  const supplementedOnly = params.get('supplementedOnly')
  if (supplementedOnly === '1' || supplementedOnly === 'true') filter.supplementedOnly = true
  const onlyRelevant = params.get('onlyRelevant')
  if (onlyRelevant === '1' || onlyRelevant === 'true') filter.onlyRelevant = true
  const rankingId = params.get('rankingId')?.trim() ?? ''
  if (rankingId !== '') filter.rankingId = rankingId
  const recommendationBatchId = params.get('recommendationBatchId')?.trim() ?? ''
  if (recommendationBatchId !== '') filter.recommendationBatchId = recommendationBatchId
  return filter
}

function readRankScope(value: unknown): import('../search/ranking.js').RankScope {
  const record = asRecord(value)
  const kind = readEnum(record['kind'], 'scope.kind', ['task', 'filter', 'selected'] as const)
  if (kind === undefined) throw new SearchError('bad_request', '缺少排序范围')
  if (kind === 'filter') {
    const filter: Record<string, string | number | boolean> = {}
    const raw = record['filter']
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, item] of Object.entries(asRecord(raw))) {
        const name = key.slice(0, 60)
        if (typeof item === 'string' && item.length <= 200) filter[name] = item
        else if (typeof item === 'number' && Number.isFinite(item)) filter[name] = item
        else if (typeof item === 'boolean') filter[name] = item
      }
    }
    return { kind, filter }
  }
  if (kind === 'selected') {
    const paperIds = readStringArray(record['paperIds'], 'scope.paperIds', 1500, 200)
    if (paperIds === null || paperIds === undefined || paperIds.length === 0) {
      throw new SearchError('bad_request', '请选择要评估的论文')
    }
    return { kind, paperIds }
  }
  return { kind }
}

function parseSegments(pathname: string): string[] {
  return pathname
    .slice(ROUTE_PREFIX.length)
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        throw new SearchError('bad_request', `路径段编码非法：${segment}`)
      }
    })
}

async function handleTasks(
  service: TaskService,
  req: IncomingMessage,
  res: ServerResponse,
  seg: string[],
  params: URLSearchParams,
  sessionId: string | undefined,
): Promise<void> {
  const id = seg[1]
  if (id === undefined) {
    if (req.method === 'GET') {
      ok(res, await service.list(readListFilter(params)))
      return
    }
    if (req.method === 'POST') {
      const input = readCreateInput(await readJsonBody(req))
      const workspace = await resolveSessionWorkspace(sessionId)
      const task = await service.create({ ...input, origin: 'panel', workspace })
      service.setCurrentTask(task.id, sessionId)
      ok(res, await service.getDetail(task.id), 201)
      return
    }
    fail(res, 405, 'bad_request', `任务集合不支持 ${req.method ?? '未知'} 方法`)
    return
  }

  const action = seg[2]
  if (action === undefined) {
    if (req.method === 'GET') {
      ok(res, await service.getDetail(id, await resolveSessionWorkspace(sessionId)))
      return
    }
    if (req.method === 'PATCH') {
      const body = await readJsonBody(req)
      const expectedRev = readInt(body['rev'], 'rev', 1, Number.MAX_SAFE_INTEGER)
      const task = await service.update(id, readPatch(body), expectedRev)
      ok(res, await service.getDetail(task.id))
      return
    }
    if (req.method === 'DELETE') {
      await service.remove(id)
      ok(res, { id })
      return
    }
    fail(res, 405, 'bad_request', `任务不支持 ${req.method ?? '未知'} 方法`)
    return
  }

  if (action === 'results') {
    if (req.method !== 'GET') {
      fail(res, 405, 'bad_request', 'results 仅支持 GET')
      return
    }
    ok(res, await service.results(id, readResultsFilter(params)))
    return
  }

  if (action === 'search-report' && req.method === 'GET') {
    ok(res, await service.searchReport(id, params.get('roundId') ?? undefined))
    return
  }

  if (action === 'fulltext-summary' && req.method === 'GET' && seg.length === 3) {
    ok(res, await service.fullTextSummary(id))
    return
  }

  if (action === 'download-batches') {
    if (seg.length === 3) {
      if (req.method === 'GET') {
        const status = readEnum(params.get('status') ?? 'all', 'status', ['active', 'all'] as const) ?? 'all'
        ok(res, await service.downloadBatchList(id, status))
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        const paperIds = readStringArray(body['paperIds'], 'paperIds', 500, 200)
        const snapshotRaw = body['snapshot']
        let snapshot:
          | {
              selectedIds?: string[]
              roundId?: string
              orderHash?: string
              recommendationBatchId?: string
              rankingSnapshotId?: string
            }
          | undefined
        if (
          snapshotRaw !== undefined &&
          snapshotRaw !== null &&
          typeof snapshotRaw === 'object' &&
          !Array.isArray(snapshotRaw)
        ) {
          const record = snapshotRaw as Record<string, unknown>
          const selected = readStringArray(record['selectedIds'], 'selectedIds', 1000, 200)
          const roundId = readString(record['roundId'], 'roundId', 80)
          const orderHash = readString(record['orderHash'], 'orderHash', 160)
          const recommendationBatchId = readString(record['recommendationBatchId'], 'recommendationBatchId', 80)
          const rankingSnapshotId = readString(record['rankingSnapshotId'], 'rankingSnapshotId', 80)
          snapshot = {
            ...(selected === null || selected === undefined ? {} : { selectedIds: selected }),
            ...(roundId === undefined || roundId === '' ? {} : { roundId }),
            ...(orderHash === undefined || orderHash === '' ? {} : { orderHash }),
            ...(recommendationBatchId === undefined || recommendationBatchId === '' ? {} : { recommendationBatchId }),
            ...(rankingSnapshotId === undefined || rankingSnapshotId === '' ? {} : { rankingSnapshotId }),
          }
        }
        const dir = readString(body['dir'], 'dir', 4096)
        const scope = readEnum(body['scope'], 'scope', [
          'ids',
          'selected',
          'currentPage',
          'currentView',
          'pages',
          'all',
          'group',
          'filters',
        ] as const)
        const origin = readEnum(body['origin'], 'origin', ['panel', 'model'] as const)
        const commandId = readString(body['commandId'], 'commandId', 80)
        const scopeLabel = readString(body['scopeLabel'], 'scopeLabel', 200)
        ok(
          res,
          await service.downloadBatchStart(id, {
            ...(paperIds === null || paperIds === undefined ? {} : { paperIds }),
            ...(snapshot === undefined ? {} : { snapshot }),
            ...(dir === undefined || dir === '' ? {} : { dir }),
            ...(scope === undefined ? {} : { scope }),
            ...(origin === undefined ? {} : { origin }),
            ...(commandId === undefined || commandId === '' ? {} : { commandId }),
            ...(scopeLabel === undefined || scopeLabel === '' ? {} : { scopeLabel }),
          }),
          201,
        )
        return
      }
      fail(res, 405, 'bad_request', 'download-batches 仅支持 GET / POST')
      return
    }
    const batchId = seg[3]
    if (batchId === undefined) {
      fail(res, 404, 'not_found', '缺少下载批次 id')
      return
    }
    const op = seg[4]
    if (op === undefined) {
      if (req.method !== 'GET') {
        fail(res, 405, 'bad_request', '下载批次详情仅支持 GET')
        return
      }
      ok(res, await service.downloadBatchGet(id, batchId))
      return
    }
    if (req.method !== 'POST') {
      fail(res, 405, 'bad_request', `下载批次操作 ${op} 仅支持 POST`)
      return
    }
    if (op === 'pause') {
      ok(res, await service.downloadBatchPause(id, batchId))
      return
    }
    if (op === 'resume') {
      ok(res, await service.downloadBatchResume(id, batchId))
      return
    }
    if (op === 'cancel') {
      ok(res, await service.downloadBatchCancel(id, batchId))
      return
    }
    if (op === 'retry') {
      const body = await readJsonBody(req)
      const onlyRecoverable = body['onlyRecoverable']
      if (onlyRecoverable !== undefined && typeof onlyRecoverable !== 'boolean') {
        throw new SearchError('bad_request', 'onlyRecoverable 必须是布尔值')
      }
      ok(res, await service.downloadBatchRetry(id, batchId))
      return
    }
    if (op === 'items' && seg[5] !== undefined && seg[6] === 'retry') {
      const paperId = decodeURIComponent(seg[5])
      ok(res, await service.downloadBatchRetryItem(id, batchId, paperId))
      return
    }
    if (op === 'retry-item') {
      const body = await readJsonBody(req)
      const paperId = readString(body['paperId'], 'paperId', 200)
      if (paperId === undefined || paperId === '') throw new SearchError('bad_request', '缺少 paperId')
      ok(res, await service.downloadBatchRetryItem(id, batchId, paperId))
      return
    }
    fail(res, 404, 'not_found', `未知下载批次操作 ${op}`)
    return
  }

  if (action === 'missing-reports' && req.method === 'GET' && seg.length === 3) {
    ok(res, await service.listMissingReports(id))
    return
  }

  if (action === 'missing-report') {
    const parseReportOptions = (source: Record<string, unknown>): {
      batchId?: string
      scope?: 'batch' | 'selection' | 'task'
      paperIds?: string[]
    } => {
      const batchId = readString(source['batchId'], 'batchId', 80)
      const scope = readEnum(source['scope'], 'scope', ['batch', 'selection', 'task'] as const)
      const paperIds = readStringArray(source['paperIds'], 'paperIds', 5000, 200)
      return {
        ...(batchId === undefined || batchId === '' ? {} : { batchId }),
        ...(scope === undefined ? {} : { scope }),
        ...(paperIds === null || paperIds === undefined ? {} : { paperIds }),
      }
    }
    if (seg.length === 3) {
      if (req.method === 'GET') {
        const opts: { batchId?: string; scope?: 'batch' | 'selection' | 'task'; paperIds?: string[]; reportId?: string } = {}
        const batchId = params.get('batchId')?.trim() ?? ''
        if (batchId !== '') opts.batchId = batchId
        const reportIdParam = params.get('reportId')?.trim() ?? ''
        if (reportIdParam !== '') opts.reportId = reportIdParam
        const scopeRaw = params.get('scope')
        if (scopeRaw !== null) {
          const scope = readEnum(scopeRaw, 'scope', ['batch', 'selection', 'task'] as const)
          if (scope !== undefined) opts.scope = scope
        }
        const paperIdsRaw = params.get('paperIds')?.trim() ?? ''
        if (paperIdsRaw !== '') {
          opts.paperIds = paperIdsRaw
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry !== '')
        }
        ok(res, await service.missingReport(id, opts))
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        const opts = parseReportOptions(body)
        ok(res, await service.missingReport(id, { ...opts, scope: opts.scope ?? 'task' }), 201)
        return
      }
      fail(res, 405, 'bad_request', 'missing-report 仅支持 GET / POST')
      return
    }
    const reportId = seg[3]
    const op = seg[4]
    if (reportId === undefined) {
      fail(res, 404, 'not_found', '缺少缺失报告 id')
      return
    }
    if (op === 'export') {
      if (req.method !== 'GET') {
        fail(res, 405, 'bad_request', '缺失报告导出仅支持 GET')
        return
      }
      const rawFormat = readEnum(params.get('format') ?? 'csv', 'format', ['csv', 'md'] as const) ?? 'csv'
      const format = rawFormat === 'csv' ? 'missing-csv' : 'missing-md'
      sendFile(res, await service.exportMissingReport(id, reportId, format))
      return
    }
    if (op === 'resolve') {
      if (req.method !== 'POST') {
        fail(res, 405, 'bad_request', '补齐动作仅支持 POST')
        return
      }
      const body = await readJsonBody(req)
      const paperId = readString(body['paperId'], 'paperId', 200)
      if (paperId === undefined || paperId === '') throw new SearchError('bad_request', '缺少 paperId')
      const action = readEnum(body['action'], 'action', ['retry', 'open', 'associate'] as const)
      if (action === undefined) throw new SearchError('bad_request', '缺少 action')
      ok(res, await service.resolveMissingReport(id, reportId, { paperId, action }))
      return
    }
    fail(res, 404, 'not_found', `未知缺失报告操作 ${op ?? ''}`)
    return
  }

  if (action === 'rankings') {
    if (seg.length === 3) {
      if (req.method === 'GET') {
        ok(res, await service.listRankings(id))
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        const question = readString(body['question'], 'question', 400) ?? ''
        const scope = readRankScope(body['scope'])
        const count = readInt(body['count'], 'count', 1, 200)
        ok(res, await service.startRanking(id, {
          question,
          scope,
          ...(count === undefined ? {} : { count }),
        }), 202)
        return
      }
      fail(res, 405, 'bad_request', 'rankings 仅支持 GET / POST')
      return
    }
    if (seg.length === 4 && seg[3] === 'cancel') {
      if (req.method !== 'POST') {
        fail(res, 405, 'bad_request', '取消评估仅支持 POST')
        return
      }
      await readJsonBody(req)
      ok(res, await service.cancelRanking(id))
      return
    }
    const rankId = seg[3]
    if (rankId === undefined) {
      fail(res, 404, 'not_found', '缺少排序快照 id')
      return
    }
    if (seg.length === 4) {
      if (req.method !== 'GET') {
        fail(res, 405, 'bad_request', '排序快照仅支持 GET')
        return
      }
      ok(res, await service.getRanking(id, rankId))
      return
    }
    if (seg.length === 5 && seg[4] === 'reasons') {
      if (req.method !== 'POST') {
        fail(res, 405, 'bad_request', '理由卡仅支持 POST')
        return
      }
      const body = await readJsonBody(req)
      const paperId = readString(body['paperId'], 'paperId', 200)
      if (paperId === undefined || paperId === '') throw new SearchError('bad_request', '缺少 paperId')
      ok(res, await service.explainPaper(id, rankId, paperId, { force: body['force'] === true }))
      return
    }
    if (seg.length === 5 && seg[4] === 'recommendations') {
      if (req.method !== 'POST') {
        fail(res, 405, 'bad_request', '生成推荐批次仅支持 POST')
        return
      }
      const body = await readJsonBody(req)
      const topN = readInt(body['topN'], 'topN', 1, 1_000)
      ok(res, await service.createBatch(id, {
        rankingId: rankId,
        ...(topN === undefined ? {} : { topN }),
      }), 201)
      return
    }
    fail(res, 404, 'not_found', '未知排序操作')
    return
  }

  if (action === 'recommendations') {
    if (seg.length === 3) {
      if (req.method !== 'GET') {
        fail(res, 405, 'bad_request', '推荐批次列表仅支持 GET')
        return
      }
      ok(res, await service.listRecommendations(id))
      return
    }
    const batchId = seg[3]
    if (batchId === undefined) {
      fail(res, 404, 'not_found', '缺少推荐批次 id')
      return
    }
    if (seg.length === 4) {
      if (req.method !== 'GET') {
        fail(res, 405, 'bad_request', '推荐批次仅支持 GET')
        return
      }
      ok(res, await service.getBatch(id, batchId))
      return
    }
    if (seg.length === 5 && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (seg[4] === 'feedback') {
        const paperId = readString(body['paperId'], 'paperId', 200)
        if (paperId === undefined || paperId === '') throw new SearchError('bad_request', '缺少 paperId')
        const raw = body['verdict']
        if (raw !== null && raw !== undefined && raw !== 'aligned' && raw !== 'offTopic') {
          throw new SearchError('bad_request', 'verdict 只能是 aligned / offTopic / null')
        }
        const verdict = raw === 'aligned' || raw === 'offTopic' ? raw : null
        ok(res, await service.setFeedback(id, batchId, paperId, verdict))
        return
      }
      if (seg[4] === 'regenerate') {
        const count = readInt(body['count'], 'count', 1, 200)
        const topN = readInt(body['topN'], 'topN', 1, 1_000)
        ok(res, await service.regenerateBatch(id, batchId, {
          ...(count === undefined ? {} : { count }),
          ...(topN === undefined ? {} : { topN }),
        }), 202)
        return
      }
      if (seg[4] === 'group') {
        const scope = readEnum(body['scope'], 'scope', ['topN', 'page', 'selected'] as const)
        if (scope === undefined) throw new SearchError('bad_request', '缺少分组范围')
        const groupName = readString(body['groupName'], 'groupName', 60) ?? ''
        const pageIndex = readInt(body['pageIndex'], 'pageIndex', 0, 1_000_000)
        const pageSize = readInt(body['pageSize'], 'pageSize', 1, 200)
        const paperIds = readStringArray(body['paperIds'], 'paperIds', 1_500, 200)
        ok(res, await service.groupFromBatch(id, batchId, {
          scope,
          groupName,
          ...(pageIndex === undefined ? {} : { pageIndex }),
          ...(pageSize === undefined ? {} : { pageSize }),
          ...(paperIds === undefined || paperIds === null ? {} : { paperIds }),
        }))
        return
      }
    }
    fail(res, 404, 'not_found', '未知推荐批次操作')
    return
  }

  if (action === 'plan-draft') {
    if (req.method !== 'POST') {
      fail(res, 405, 'bad_request', 'plan-draft 仅支持 POST')
      return
    }
    const body = await readJsonBody(req)
    const rev = readInt(body['rev'], 'rev', 1, Number.MAX_SAFE_INTEGER)
    if (rev === undefined) throw new SearchError('bad_request', '缺少 rev')
    const plan = body['plan']
    if (plan === undefined) throw new SearchError('bad_request', '缺少 plan')
    const title = readString(body['title'], 'title', 120)
    let runNow = false
    if (body['runNow'] !== undefined) {
      if (typeof body['runNow'] !== 'boolean') {
        throw new SearchError('bad_request', 'runNow 必须是布尔值')
      }
      runNow = body['runNow']
    }
    const workspace = await resolveSessionWorkspace(sessionId)
    const task = await service.savePlanDraft(id, plan, {
      rev,
      ...(title === undefined || title === '' ? {} : { title }),
      runNow,
      origin: 'panel',
      workspace,
    })
    service.setCurrentTask(task.id, sessionId)
    ok(res, await service.getDetail(task.id, workspace))
    return
  }

  if (action === 'stats') {
    if (req.method !== 'GET') {
      fail(res, 405, 'bad_request', 'stats 仅支持 GET')
      return
    }
    const scope = params.get('scope') === 'filtered' ? 'filtered' : 'task'
    ok(res, await service.stats(id, readResultsFilter(params), scope))
    return
  }

  if (action === 'rounds' && seg[3]) {
    const roundId = seg[3]
    if (req.method === 'GET' && seg.length === 4) {
      ok(res,await service.roundReport(id,roundId))
      return
    }
    if (req.method === 'POST' && seg.length === 5 && (seg[4] === 'switch' || seg[4] === 'draft')) {
      await service.selectRound(id, roundId, seg[4])
      ok(res, await service.getDetail(id, await resolveSessionWorkspace(sessionId)), seg[4] === 'draft' ? 201 : 200)
      return
    }
    if (req.method === 'POST' && seg[4] === 'next') {
      const body = await readJsonBody(req)
      const pageNo = readInt(body['pageNo'],'pageNo',1,Number.MAX_SAFE_INTEGER)
      if (!pageNo) throw new SearchError('bad_request','缺少页次')
      await service.continuePage(id,{ roundId,pageNo,queryId:readString(body['queryId'],'queryId',200) ?? '',
        source:readString(body['source'],'source',80) ?? '' })
      ok(res,await service.roundReport(id,roundId))
      return
    }
    if (req.method === 'POST' && seg[4] === 'review') {
      const body = await readJsonBody(req)
      const action = readEnum(body['action'],'action',['split','keepSeparate','linkVersions','resolveScreening'] as const)
      const rev = readInt(body['rev'],'rev',1,Number.MAX_SAFE_INTEGER)
      if (!action || !rev) throw new SearchError('bad_request','缺少复核操作或版本')
      await service.reviewIdentity(id,roundId,readString(body['subject'],'subject',200) ?? '',action,rev,
        readString(body['choice'],'choice',200))
      ok(res,await service.roundReport(id,roundId))
      return
    }
    fail(res,405,'bad_request','不支持的轮次操作')
    return
  }
  if (action === 'submission-rounds' && req.method === 'GET' && seg.length === 3) {
    ok(res, await service.submissionRounds(id))
    return
  }

  if (action === 'rounds') {
    if (req.method !== 'GET') {
      fail(res, 405, 'bad_request', 'rounds 仅支持 GET')
      return
    }
    ok(res, await service.getRounds(id))
    return
  }

  if (action === 'activate') {
    // 用户从任务列表点开某任务 = 进入该任务，之后的模型检索默认落在这里。
    if (req.method !== 'POST') {
      fail(res, 405, 'bad_request', 'activate 仅支持 POST')
      return
    }
    const task = await service.activate(id, await resolveSessionWorkspace(sessionId), sessionId)
    ok(res, await service.getDetail(task.id))
    return
  }

  if (action === 'annotate') {
    if (req.method !== 'POST') {
      fail(res, 405, 'bad_request', 'annotate 仅支持 POST')
      return
    }
    const body = await readJsonBody(req)
    const papers = readAnnotations(body['papers'])
    const expectedRev = readInt(body['rev'], 'rev', 1, Number.MAX_SAFE_INTEGER)
    ok(res, await service.annotate(id, papers, expectedRev))
    return
  }

  if (action === 'ris') {
    if (req.method === 'GET' && seg.length === 3) {
      ok(res, await service.risBatches(id))
      return
    }
    const operation = seg[3]
    if (req.method !== 'POST' || seg.length !== 4 || (operation !== 'preview' && operation !== 'commit')) {
      fail(res, 405, 'bad_request', 'RIS 批次支持 GET，预览和确认仅支持 POST')
      return
    }
    const maxBase64 = Math.ceil(MAX_RIS_BYTES / 3) * 4
    const maxRequest = maxBase64 + 32_768
    if (Number(req.headers['content-length']) > maxRequest) throw new SearchError('bad_request', 'RIS 文件超过 5 MiB')
    const body = await readJsonBody(req, maxRequest)
    const encoded = body['content']
    if (typeof encoded !== 'string' || encoded.length > maxBase64 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded) || encoded.length % 4 !== 0) {
      throw new SearchError('bad_request', 'RIS 文件内容无效或过大')
    }
    const database = readString(body['database'], 'database', 200) ?? ''
    const fileName = readString(body['fileName'], 'fileName', 250) ?? ''
    const searchedAt = readString(body['searchedAt'], 'searchedAt', 10) ?? ''
    if (!database || !fileName) throw new SearchError('bad_request', '请填写来源数据库并选择 RIS 文件')
    if (searchedAt && (!/^\d{4}-\d{2}-\d{2}$/u.test(searchedAt) || !Number.isFinite(Date.parse(searchedAt)) ||
        new Date(searchedAt).toISOString().slice(0, 10) !== searchedAt)) {
      throw new SearchError('bad_request', '请输入有效的检索日期')
    }
    const fingerprint = operation === 'commit' ? readString(body['fingerprint'], 'fingerprint', 64) : undefined
    if (operation === 'commit' && !/^[\da-f]{64}$/u.test(fingerprint ?? '')) {
      throw new SearchError('bad_request', '请先预览 RIS 文件')
    }
    ok(res, await service.importRis(id, Buffer.from(encoded, 'base64'), {
      fileName, database, searchedAt, query: readString(body['query'], 'query', 5000) ?? '',
      platform: readString(body['platform'], 'platform', 200),
      filters: readString(body['filters'], 'filters', 2000),
      reportedTotal: readInt(body['reportedTotal'], 'reportedTotal', 0, Number.MAX_SAFE_INTEGER),
      exportedCount: readInt(body['exportedCount'], 'exportedCount', 0, Number.MAX_SAFE_INTEGER),
    }, fingerprint))
    return
  }

  if (action === 'supplement' && seg.length === 3 && req.method === 'POST') {
    const body = await readJsonBody(req)
    const identifier = readString(body['identifier'], 'identifier', 512) ?? ''
    ok(res, await service.supplement(id, identifier))
    return
  }

  if (action === 'papers') {
    const paperId = seg[3] ?? ''
    const op = seg[4] ?? ''
    if (paperId === '') throw new SearchError('bad_request', '缺少 paperId')
    if (op === 'identity-review' && seg.length === 5) {
      if (req.method !== 'POST') {
        fail(res, 405, 'bad_request', 'identity 复核仅支持 POST')
        return
      }
      const body = await readJsonBody(req)
      const decision = readEnum(body['decision'], 'decision', ['confirm', 'reject', 'later'] as const)
      if (decision === undefined) throw new SearchError('bad_request', '缺少 decision')
      ok(
        res,
        await service.reviewPdfIdentity(id, paperId, decision, readString(body['note'], 'note', 300)),
      )
      return
    }
    if (op === 'translation' && seg.length === 5) {
      if (req.method !== 'POST') {
        fail(res, 405, 'bad_request', 'translation 仅支持 POST')
        return
      }
      const body = await readJsonBody(req)
      for (const key of ['title', 'abstract', 'translatedTitle', 'translatedAbstract']) {
        if (typeof body[key] !== 'string') throw new SearchError('bad_request', `${key} 必须是字符串`)
      }
      if (typeof body['showTranslation'] !== 'boolean') {
        throw new SearchError('bad_request', 'showTranslation 必须是布尔值')
      }
      ok(res, await service.savePaperTranslation(id, paperId, {
        roundId: readString(body['roundId'], 'roundId', 80),
        title: body['title'] as string,
        abstract: body['abstract'] as string,
        translatedTitle: body['translatedTitle'] as string,
        translatedAbstract: body['translatedAbstract'] as string,
        showTranslation: body['showTranslation'],
      }))
      return
    }
    if (op === '') {
      if (req.method !== 'GET') {
        fail(res, 405, 'bad_request', '论文详情仅支持 GET')
        return
      }
      ok(res, await service.paperDetail(id, paperId, await resolveSessionWorkspace(sessionId)))
      return
    }
    if (op === 'entities') {
      if (req.method !== 'GET') {
        fail(res, 405, 'bad_request', 'entities 仅支持 GET')
        return
      }
      ok(res, await service.entities(id, paperId))
      return
    }
    if (op === 'recheck') {
      if (req.method !== 'POST') {
        fail(res, 405, 'bad_request', 'recheck 仅支持 POST')
        return
      }
      ok(res, await service.recheckPdf(id, paperId))
      return
    }
    if (op === 'report-notes' && req.method === 'POST' && seg.length === 5) {
      const body = await readJsonBody(req)
      const notes: ReportNotes = {}
      for (const key of ['screeningReason', 'readVersion', 'studyId', 'studyBasis', 'versionOf', 'versionBasis'] as const) {
        const value = readString(body[key], key, key === 'studyId' ? 120 : 1000)
        if (value) notes[key] = value
      }
      const rev = await service.updateReportNotes(id, paperId, notes, readInt(body['rev'], 'rev', 1, Number.MAX_SAFE_INTEGER))
      ok(res, { saved: true, rev })
      return
    }
    if (op === 'report-file' && seg.length === 5) {
      const role = readEnum(params.get('role') ?? undefined, 'role', ['supplement', 'correction'] as const)
      if (!role) throw new SearchError('bad_request', '附件角色无效')
      if (req.method === 'POST') {
        const name = readString(params.get('name'), 'name', 200)
        if (!name) throw new SearchError('bad_request', '缺少附件名称')
        const max = getSettings().pdfMaxMb * 1024 * 1024
        if (Number(req.headers['content-length']) > max) throw new SearchError('bad_request', '附件超过设置中的文件大小上限')
        await service.attachReportFile(id, paperId, role, name, await readBody(req, max))
      } else if (req.method === 'DELETE') {
        const sha256 = params.get('sha256') ?? ''
        if (!/^[a-f0-9]{64}$/u.test(sha256)) throw new SearchError('bad_request', '附件指纹无效')
        await service.detachReportFile(id, paperId, role, sha256)
      } else {
        fail(res, 405, 'bad_request', '附件支持 POST 和 DELETE')
        return
      }
      ok(res, { saved: true })
      return
    }
    if (op === 'material' && seg.length === 5) {
      const workspace = await resolveSessionWorkspace(sessionId)
      if (req.method === 'POST') {
        const max = getSettings().pdfMaxMb * 1024 * 1024
        if (Number(req.headers['content-length']) > max) {
          throw new SearchError('bad_request', 'PDF 超过设置中的大小上限')
        }
        ok(res, await service.associatePdf(id, paperId, await readBody(req, max), workspace))
      } else if (req.method === 'DELETE') {
        ok(res, await service.detachPdf(id, paperId, workspace))
      } else {
        fail(res, 405, 'bad_request', 'material 仅支持 POST 和 DELETE')
      }
      return
    }
    if (op === 'download') {
      if (req.method !== 'POST') {
        fail(res, 405, 'bad_request', 'download 仅支持 POST')
        return
      }
      const body = await readJsonBody(req)
      const dir = readString(body['dir'], 'dir', 4096)
      const commandId = readString(body['commandId'], 'commandId', 80)
      const roundId = commandId === undefined ? null : activeRoundOf(await service.get(id))?.id ?? null
      const workspace = await resolveSessionWorkspace(sessionId)
      ok(res, await service.transfers.run(commandId, 'download', id, sessionId, roundId, paperId,
        () => service.downloadPdf(id, paperId, workspace, dir)))

      return
    }
    if (op === 'fulltext') {
      if (req.method !== 'GET') {
        fail(res, 405, 'bad_request', 'fulltext 仅支持 GET')
        return
      }
      try {
        sendHtml(res, 200, await service.fullText(id, paperId))
      } catch (error) {
        sendHtmlError(res, error)
      }
      return
    }
    fail(res, 404, 'not_found', `未知全文操作 ${op}`)
    return
  }

  if (action === 'zotero') {
    if (req.method !== 'POST') {
      fail(res, 405, 'bad_request', 'zotero 仅支持 POST')
      return
    }
    const body = await readJsonBody(req)
    const ids = readStringArray(body['paperIds'], 'paperIds', 50, 80)
    const targetId = readString(body['target'], 'target', 40)
    const targetName = readString(body['targetName'], 'targetName', 200)
    const target =
      targetId === undefined || targetId === ''
        ? undefined
        : {
            id: targetId,
            ...(targetName === undefined || targetName === '' ? {} : { name: targetName }),
          }
    if (seg[3] === 'check') {
      ok(
        res,
        await service.zoteroDuplicates(
          id,
          ids === undefined || ids === null ? undefined : ids,
          target,
        ),
      )
      return
    }
    if (seg[3] !== undefined) {
      fail(res, 404, 'not_found', `未知 Zotero 操作 ${seg[3]}`)
      return
    }
    const targetFilesEditable = body['targetFilesEditable']
    const commandId = readString(body['commandId'], 'commandId', 80)
    const roundId = commandId === undefined ? null : activeRoundOf(await service.get(id))?.id ?? null
    const workspace = await resolveSessionWorkspace(sessionId)
    ok(res, await service.transfers.run(commandId, 'zotero', id, sessionId, roundId, ids?.length === 1 ? ids[0] : undefined,
      () => service.zoteroSync(id, ids ?? undefined, workspace,
        target === undefined ? undefined : {
          ...target,
          ...(typeof targetFilesEditable === 'boolean' ? { filesEditable: targetFilesEditable } : {}),
        },
      )))
    return
  }

  if (action === 'compare') {
    if (req.method !== 'GET') {
      fail(res, 405, 'bad_request', 'compare 仅支持 GET')
      return
    }
    const withTaskId = params.get('with')?.trim() ?? ''
    if (withTaskId === '') throw new SearchError('bad_request', '缺少 with 参数')
    ok(res, await service.compare(id, withTaskId))
    return
  }

  if (action === 'run') {
    if (req.method !== 'POST') {
      fail(res, 405, 'bad_request', 'run 仅支持 POST')
      return
    }
    const body = await readJsonBody(req)
    const mode = readEnum(body['mode'], 'mode', ['new', 'more', 'current', 'collect'] as const) ?? 'new'
    await service.validateRun(id, mode)
    await service.get(id)
    if (service.isRunning(id)) throw new SearchError('conflict', '任务正在运行')
    // 面板里主动重跑 = 用户正在这个任务里工作，把它设为「当前任务」。
    service.setCurrentTask(id, sessionId)
    const workspace = await resolveSessionWorkspace(sessionId)
    if (mode === 'more') {
      await service.run(id,mode,'panel',workspace)
      ok(res,await service.getDetail(id))
      return
    }
    void service.run(id, mode, 'panel', workspace).catch((error: unknown) => {
      console.warn('[dsh-plugin-litsearch] 任务执行失败：', error)
    })
    ok(res, await service.getDetail(id), 202)
    return
  }

  if (action === 'cancel') {
    if (req.method !== 'POST') {
      fail(res, 405, 'bad_request', 'cancel 仅支持 POST')
      return
    }
    await service.cancel(id)
    ok(res, await service.getDetail(id), 202)
    return
  }

  fail(res, 404, 'not_found', `未知 action ${action}`)
}

export interface HandlerDeps {
  /** 翻译器；未注入时 `/translate` 直接报不可用（不影响其它端点）。 */
  translate?: TranslateFn
  /** 方案生成；未注入时 `/plan/generate` 报不可用（不影响手工模式）。 */
  generatePlan?: GeneratePlanFn
}

/** 构造挂在 `webServer` 上的前缀路由处理器。 */
export function createHandler(
  service: TaskService,
  deps: HandlerDeps = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      if (!isTrusted(req)) {
        fail(res, 403, 'bad_request', '拒绝非回环来源的请求')
        return
      }

      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      if (!url.pathname.startsWith(ROUTE_PREFIX)) {
        fail(res, 404, 'not_found', `未知路由 ${url.pathname}`)
        return
      }

      const seg = parseSegments(url.pathname)
      const paperUpload = req.method === 'POST' && seg.length === 5 && seg[0] === 'tasks' && seg[2] === 'papers'
      const uploadType = paperUpload
        ? { material: 'application/pdf', 'report-file': 'application/octet-stream' }[seg[4]]
        : undefined
      if (req.method !== 'GET' && !hasWriteIntent(req, uploadType)) {
        fail(res, 403, 'bad_request', '写请求缺少自定义标识头')
        return
      }

      const head = seg[0]

      if (head === 'coverage') {
        if (seg[1] !== 'capabilities' || seg.length !== 2) {
          fail(res, 404, 'not_found', `未知覆盖能力端点 ${seg[1] ?? ''}`)
          return
        }
        if (req.method !== 'GET') {
          fail(res, 405, 'bad_request', 'coverage/capabilities 仅支持 GET')
          return
        }
        const taskId = url.searchParams.get('taskId')?.trim() ?? ''
        const task = taskId === '' ? undefined : await service.get(taskId)
        const modeParam = url.searchParams.get('collectionMode')
        const limitParam = url.searchParams.get('collectionLimit')
        const budgetParam = url.searchParams.get('pageBudget')
        const fact: { collectionMode?: 'preview' | 'continuous'; collectionLimit?: number | null; pageBudget?: number | null } = {}
        if (modeParam === 'preview' || modeParam === 'continuous') fact.collectionMode = modeParam
        const limit = limitParam === null ? Number.NaN : Number(limitParam)
        if (Number.isFinite(limit) && limit >= 0) fact.collectionLimit = limit
        const budget = budgetParam === null ? Number.NaN : Number(budgetParam)
        if (Number.isFinite(budget) && budget >= 0) fact.pageBudget = budget
        ok(res, service.coverageCapability(task, Object.keys(fact).length === 0 ? undefined : fact))
        return
      }

      if (head === 'health') {
        if (req.method !== 'GET') {
          fail(res, 405, 'bad_request', 'health 仅支持 GET')
          return
        }
        ok(res, service.health())
        return
      }

      if (head === 'events') {
        if (req.method !== 'GET') {
          fail(res, 405, 'bad_request', 'events 仅支持 GET')
          return
        }
        const raw = url.searchParams.get('sinceRev') ?? '0'
        const sinceRev = Number(raw)
        ok(res, await service.eventsSince(Number.isFinite(sinceRev) ? sinceRev : 0, readSessionId(req, url.searchParams)))
        return
      }

      if (head === 'panel' && req.method === 'POST' && seg.length === 2 && seg[1]) {
        const sessionId = readSessionId(req, url.searchParams)
        if (sessionId === undefined) throw new SearchError('bad_request', '缺少会话 id')
        const body = await readJsonBody(req)
        if (typeof body['accepted'] !== 'boolean') throw new SearchError('bad_request', '缺少面板确认结果')
        ok(res, await service.finishPanel(seg[1], sessionId, body['accepted'], readString(body['error'], 'error', 4000)))
        return
      }

      if (head === 'transfer' && req.method === 'POST' && seg.length === 2 && seg[1]) {
        await readJsonBody(req)
        service.transfers.cancel(seg[1], readSessionId(req, url.searchParams))
        ok(res, { canceled: true })
        return
      }

      if (head === 'plan') {
        if (seg[1] !== 'generate' || seg.length !== 2) {
          fail(res, 404, 'not_found', `未知方案端点 ${seg[1] ?? ''}`)
          return
        }
        if (req.method !== 'POST') {
          fail(res, 405, 'bad_request', 'plan/generate 仅支持 POST')
          return
        }
        if (deps.generatePlan === undefined) {
          throw new SearchError('upstream_error', '模型服务不可用，请改用手工创建')
        }
        const body = await readJsonBody(req)
        const request = readString(body['request'], 'request', 4000)
        if (request === undefined || request.trim() === '') {
          throw new SearchError('bad_request', '请先描述你的检索需求')
        }
        const taskId = readString(body['taskId'], 'taskId', 120)
        ok(res, await deps.generatePlan(request, taskId === undefined ? undefined : { taskId }))
        return
      }

      if (head === 'translate') {
        if (req.method !== 'POST') {
          fail(res, 405, 'bad_request', 'translate 仅支持 POST')
          return
        }
        if (deps.translate === undefined) {
          throw new SearchError('upstream_error', '翻译服务不可用')
        }
        const body = await readJsonBody(req)
        // 只接收标题 + 摘要两条；空串会被过滤，位置由 Host 侧按索引还原。
        const texts = readTranslateTexts(body['texts'])
        if (texts.length === 0) {
          throw new SearchError('bad_request', '缺少 texts 参数')
        }
        const provider = readEnum(body['provider'], 'provider', TRANSLATE_ENGINES)
        const target = readEnum(body['target'], 'target', TRANSLATE_TARGETS)
        const input: TranslateInput = { texts, provider, target }
        ok(res, await deps.translate(input))
        return
      }

      if (head === 'view') {
        if (req.method !== 'POST') {
          fail(res, 405, 'bad_request', 'view 仅支持 POST')
          return
        }
        const sessionId = readSessionId(req, url.searchParams)
        if (sessionId === undefined) throw new SearchError('bad_request', '缺少会话 id')
        const saved = await service.saveViewSnapshot(sessionId, readViewSnapshot(await readJsonBody(req), sessionId))
        ok(res, { saved })
        return
      }

      if (head === 'files') {
        if (seg[1] === 'choose-directory') {
          if (req.method !== 'POST') {
            fail(res, 405, 'bad_request', 'choose-directory 仅支持 POST')
            return
          }
          const body = await readJsonBody(req)
          const defaultPath = readString(body['defaultPath'], 'defaultPath', 4096)
          ok(res, await pickDirectory(defaultPath))
          return
        }
        if (seg[1] !== 'reveal') {
          fail(res, 404, 'not_found', `未知文件操作 ${seg[1] ?? ''}`)
          return
        }
        if (req.method !== 'POST') {
          fail(res, 405, 'bad_request', 'reveal 仅支持 POST')
          return
        }
        const body = await readJsonBody(req)
        const path = readString(body['path'], 'path', 4096)
        if (path === undefined || path === '') {
          throw new SearchError('bad_request', '缺少 path 参数')
        }
        if (!isAbsolute(path)) throw new SearchError('bad_request', 'path 必须是绝对路径')
        const workspace = await resolveSessionWorkspace(readSessionId(req, url.searchParams))
        ok(res, await revealInFileManager(path, resolvePdfRoot(workspace)))
        return
      }

      if (head === 'settings') {
        if (seg[1] === 'probe' && req.method === 'POST') {
          const source = readString((await readJsonBody(req))['source'], 'source', 40)
          if (source === undefined || !isSourceId(source)) {
            throw new SearchError('bad_request', `未知数据源：${source ?? ''}`)
          }
          ok(res, await service.probe(source))
          return
        }
        if (seg[1] === 'cleanup' && req.method === 'POST') {
          const scope =
            readEnum((await readJsonBody(req))['scope'], 'scope', CLEANUP_SCOPES) ?? 'tasks'
          ok(res, await service.cleanup(scope))
          return
        }
        if (seg[1] === 'zotero' && seg[2] === 'write' && seg.length === 3) {
          if (req.method === 'GET') {
            ok(res, await service.zoteroAuthorization())
          } else if (req.method === 'POST') {
            await readJsonBody(req)
            ok(res, await service.zoteroAuthorization(true))
          } else {
            fail(res, 405, 'bad_request', 'Zotero 写权限仅支持 GET 和 POST')
          }
          return
        }
        if (seg[1] === 'zotero' && seg[2] === 'targets' && req.method === 'POST') {
          ok(res, await service.zoteroTargets())
          return
        }
        if (seg[1] === 'zotero' && req.method === 'POST') {
          ok(res, await service.zoteroProbe())
          return
        }
        if (seg[1] === 'storage' && req.method === 'POST') {
          const workspace = await resolveSessionWorkspace(
            readSessionId(req, url.searchParams),
          )
          ok(res, await service.storageProbe(workspace))
          return
        }
        fail(res, 404, 'not_found', `未知设置端点 ${seg[1] ?? ''}`)
        return
      }

      if (head === 'submissions') {
        await handleSubmissions(service, req, res, seg)
        return
      }

      if (head === 'tasks') {
        await handleTasks(
          service,
          req,
          res,
          seg,
          url.searchParams,
          readSessionId(req, url.searchParams),
        )
        return
      }

      if (head === 'export') {
        if (req.method !== 'GET') {
          fail(res, 405, 'bad_request', 'export 仅支持 GET')
          return
        }
        const format = readEnum(url.searchParams.get('format') ?? undefined, 'format', EXPORT_FORMATS)
        if (format === undefined) {
          throw new SearchError('bad_request', `format 只能是 ${EXPORT_FORMATS.join(' / ')}`)
        }
        const taskId = url.searchParams.get('taskId')?.trim() ?? ''
        if (taskId === '') throw new SearchError('bad_request', '缺少 taskId 参数')
        if (format === 'missing-csv' || format === 'missing-md') {
          const reportId = url.searchParams.get('reportId')?.trim() ?? ''
          const batchId = url.searchParams.get('batchId')?.trim() ?? ''
          if (reportId !== '') {
            sendFile(res, await service.exportMissingReport(taskId, reportId, format))
            return
          }
          if (batchId !== '') {
            const report = await service.missingReport(taskId, { batchId })
            sendFile(res, await service.exportMissingReport(taskId, report.id, format))
            return
          }
          sendFile(res, await service.export(taskId, format))
          return
        }
        const idsRaw = url.searchParams.get('ids') ?? ''
        const ids =
          idsRaw.trim() === ''
            ? undefined
            : idsRaw
                .split(',')
                .map((id) => id.trim())
                .filter((id) => id !== '')
        sendFile(
          res,
          await service.export(taskId, format, readResultsFilter(url.searchParams), ids),
        )
        return
      }

      fail(res, 404, 'not_found', `未知 action ${head ?? ''}`)
    } catch (error) {
      const { status, error: apiError } = toApiError(error)
      fail(res, status, apiError.code, apiError.message)
    }
  }
}
