import type { Evidence, SourceRun } from './evidence.js'
import type { TaskConditions, SearchRound, SearchTask, RisImportBatchSummary } from './types.js'

export interface RunCompleteness {
  queryId: string
  source: string
  reportedTotal: number | null
  observed: number
  returned: number | null
  kept: number
  invalid: number
  filtered: number
  pages: number
  stopReason: SourceRun['progress']['stopReason']
  complete: boolean
  warnings: string[]
}
export interface SearchCompleteness {
  state: 'unknown' | 'incomplete' | 'complete'
  observed: number
  kept: number
  filtered: number
  invalid: number
  merged: number
  afterMergeFilter: number
  saved: number
  limit: number | null
  runs: RunCompleteness[]
}

/** 不对多个来源或检索块的总命中求和；未知不推断为零。 */
export function summarizeSearch(evidence?: Evidence): SearchCompleteness {
  const runs = (evidence?.runs ?? []).map((run): RunCompleteness => {
    const pages = run.pages.flatMap((p) => p.committed ? [p.committed] : [])
    const hits = pages.flatMap((p) => p.hits)
    const totals = pages.map((p) => p.reportedTotal).filter((n): n is number => n !== null)
    const warnings = [...new Set(pages.flatMap((p) => p.warnings ?? []))]
    if (new Set(totals).size > 1) warnings.push('reportedTotalChanged')
    const returned = pages.every((p) => p.returned !== null) && pages.length
      ? pages.reduce((n, p) => n + p.returned!, 0) : null
    const total = totals.at(-1) ?? null
    const observed = pages.reduce((n, p) => n + p.observedEntries, 0)
    const accounted = returned ?? observed
    return {
      queryId: run.queryId, source: run.source,
      reportedTotal: total, observed, returned,
      kept: hits.filter((h) => h.status === 'kept').length,
      invalid: hits.filter((h) => h.status === 'invalid').length,
      filtered: hits.filter((h) => h.status === 'filtered').length,
      pages: pages.length, stopReason: run.progress.stopReason,
      complete: run.progress.stopReason === 'exhausted' && pages.length > 0 && warnings.length === 0 && hits.every((h) => h.status !== 'invalid') &&
        (total === null || accounted >= total),
      warnings,
    }
  })
  const sum = (key: 'observed' | 'kept' | 'invalid' | 'filtered') => runs.reduce((n, r) => n + r[key], 0)
  return {
    state: !runs.length ? 'unknown' : runs.every((r) => r.complete) && (evidence?.counts.savedFromSearch ?? 0) >= (evidence?.counts.afterMergeFilter ?? 0) ? 'complete' : 'incomplete',
    observed: sum('observed'), kept: sum('kept'), filtered: sum('filtered'), invalid: sum('invalid'),
    merged: evidence?.counts.merged ?? 0,
    afterMergeFilter: evidence?.counts.afterMergeFilter ?? 0,
    saved: evidence?.counts.savedFromSearch ?? 0,
    limit: evidence?.taskMaxPapers ?? null, runs,
  }
}

export const STOP_LABELS: Record<SourceRun['progress']['stopReason'], string> = {
  ready: '尚有结果可取', exhausted: '来源分页结束', taskLimit: '达到保存篇数上限',
  pageBudget: '达到本次页数预算，可继续', apiLimit: '达到接口访问上限，需缩小日期范围后分段检索',
  firstPageOnly: '仅支持首页，完整性未知', timeout: '请求超时，可重试',
  rateLimited: '来源限流，冷却后重试', canceled: '已暂停，可继续', cursorExpired: '游标失效，需重新检索',
  duplicatePage: '返回重复页，已停止', error: '请求失败，可重试',
}

export function completenessLines(summary: SearchCompleteness): string[] {
  return [
    `检索完整性：${summary.state === 'unknown' ? '未知（没有可核对的执行证据）' : summary.state === 'complete' ? '所选来源当前查询的分页已取完' : '尚未确认取全'}。执行结束不等于全部取完。`,
    `数量口径（本轮在线检索）：已观测 ${summary.observed} 条；过滤 ${summary.filtered} 条；详情缺失/无效 ${summary.invalid} 条；过滤后 ${summary.kept} 条；合并去重 ${summary.merged} 篇；合并后过滤通过 ${summary.afterMergeFilter} 篇；保存 ${summary.saved} 篇。`,
    ...summary.runs.map((r) => `- ${r.source} / ${r.queryId}：来源报告总命中 ${r.reportedTotal ?? '未知'}；接口返回 ${r.returned ?? '未知'}；已观测 ${r.observed}；过滤后 ${r.kept}；${STOP_LABELS[r.stopReason]}${r.warnings.length ? `；警告：${r.warnings.join('；')}` : ''}。`),
    '不同来源/检索块的总命中不可相加作为去重总量；结果比较仅覆盖已收集记录，不能据此断言原研究数量错误。',
  ]
}

export interface ReproductionCheck { key: string; expected: string; actual: string; status: 'different' | 'unknown' | 'recorded' }
export function reproductionChecks(conditions: TaskConditions, batches: readonly RisImportBatchSummary[], executedAt?: string): ReproductionCheck[] {
  const p = conditions.reproduction
  if (!p) return []
  const online = conditions.sources.map((s) => s.toLowerCase().replace(/[^a-z0-9]/gu, ''))
  const imported = batches.map((b) => b.database.toLowerCase().replace(/[^a-z0-9]/gu, ''))
  const checks: ReproductionCheck[] = p.databases.map((db) => {
    const key = db.toLowerCase().replace(/[^a-z0-9]/gu, '')
    const isOnline = online.includes(key)
    const isImported = imported.includes(key)
    return { key: 'database', expected: db, actual: isOnline ? 'online' : isImported ? 'imported' : 'missing', status: isOnline || isImported ? 'recorded' : 'different' }
  })
  if (!p.databases.length) checks.push({ key: 'database', expected: '', actual: '', status: 'unknown' })
  const dateFrom = conditions.yearFrom ? `${String(conditions.yearFrom).padStart(4, '0')}-01-01` : ''
  const dateTo = conditions.yearTo ? `${String(conditions.yearTo).padStart(4, '0')}-12-31` : ''
  const rangeDiffers = (p.dateFrom && p.dateFrom !== dateFrom) || (p.dateTo && p.dateTo !== dateTo)
  const language = new Map([['english', 'eng'], ['英文', 'eng'], ['eng', 'eng'], ['chinese', 'chi'], ['中文', 'chi'], ['chi', 'chi'], ['any', 'any'], ['不限', 'any']]).get(p.language.toLowerCase())
  const query = conditions.queries.filter((q) => q.enabled).map((q) => q.text).join('\n')
  const types = conditions.types?.join(', ') ?? ''
  checks.push(
    { key: 'searchDate', expected: p.searchDate, actual: executedAt ?? '', status: p.searchDate && executedAt && p.searchDate.slice(0, 4) !== executedAt.slice(0, 4) ? 'different' : 'unknown' },
    { key: 'platform', expected: p.platform, actual: conditions.sources.join(', '), status: 'unknown' },
    { key: 'dateRange', expected: p.dateFrom || p.dateTo ? `${p.dateFrom || '?'} / ${p.dateTo || '?'}` : '', actual: `${dateFrom || '?'} / ${dateTo || '?'}`, status: rangeDiffers ? 'different' : p.dateFrom && p.dateTo ? 'recorded' : 'unknown' },
    { key: 'language', expected: p.language, actual: conditions.language, status: language ? language === conditions.language ? 'recorded' : 'different' : 'unknown' },
    { key: 'types', expected: p.types, actual: types, status: !p.types ? 'unknown' : p.types === types ? 'recorded' : 'different' },
    { key: 'query', expected: p.query, actual: query, status: !p.query ? 'unknown' : p.query === query ? 'recorded' : 'different' },
  )
  return checks
}

/** 轮次证据为主；外部导入按任务批次另列，不把后来导入的批次冒充历史轮次结果。 */
export function renderSearchReport(task: SearchTask, round: SearchRound | undefined): string {
  const c = round?.conditions ?? task.conditions
  const summary = summarizeSearch(round?.evidence)
  const lines = [`## 检索执行记录`, '', `任务：${task.title} / ${task.id}；轮次：${round?.id ?? '无'}`, `开始：${round?.startedAt ?? round?.createdAt ?? '未记录'}；结束：${round?.finishedAt ?? '尚未结束/未记录'}`, ...completenessLines(summary), '', `年份：${c.yearFrom ?? '不限'}–${c.yearTo ?? '不限'}；语言：${c.language}；文献类型：${c.types?.join(', ') || '不限'}；仅开放获取：${c.openAccessOnly ? '是' : '否'}`, '']
  for (const run of round?.evidence?.runs ?? []) {
    lines.push(`### ${run.source} / ${run.queryId}`, `原始式：${c.queries.find((q) => q.id === run.queryId)?.text ?? ''}`, `来源表达式：${run.adaptedQuery}`, `每页请求条数：${run.pageSize}`)
    for (const a of run.adaptation) lines.push(`适配提醒：${a.detail}`)
    for (const page of run.pages) {
      lines.push(`第 ${page.pageNo} 页：${page.committed ? '已保存' : '未保存'}`)
      if (page.committed?.queryTranslation) lines.push(`上游解析式：${page.committed.queryTranslation}`)
      for (const a of page.attempts) {
        lines.push(`尝试：${a.startedAt} / ${a.outcome}${a.detail ? ' / ' + a.detail : ''}`)
        for (const req of a.requests) lines.push(`请求：${req.endpoint} ${JSON.stringify(req.params)}`)
      }
    }
  }
  if (c.reproduction) {
    lines.push('', '### 原研究条件对照', `参考文献：${c.reproduction.reference || '未记录'}`, `原文去重后数量：${c.reproduction.expectedDeduped ?? '未记录'}`)
    for (const row of reproductionChecks(c, task.risImports ?? [], round?.startedAt ?? round?.createdAt)) lines.push(`${row.key}：原文 ${row.expected || '未知'}；本次 ${row.actual || '待核对'}；${row.status === 'different' ? row.key === 'database' ? '覆盖存在差异' : '条件存在差异，需核对'  : row.status === 'recorded' ? '已记录，等价性仍需核对' : '信息不足/需人工核对'}`)
    lines.push('数据库随时间更新；本报告不宣称复现成功或否定原文数量。')
  }
  lines.push('', '### 外部数据库导入（任务级批次，另计）')
  for (const b of task.risImports ?? []) lines.push(`- ${b.database} / ${b.platform || '平台未记录'}；检索 ${b.searchedAt || '日期未知'}；导入 ${b.importedAt}；来源总命中 ${b.reportedTotal ?? '未知'}；声明导出 ${b.exportedCount ?? '未知'}；文件题录 ${b.total}；新增 ${b.added}；匹配 ${b.matched}；失败 ${b.failed}\n  检索式：${b.query || '未记录'}\n  限制条件：${b.filters || '未记录'}${b.exportedCount !== undefined && b.exportedCount !== b.total ? '\n  提醒：声明导出数量与文件题录数量不一致' : ''}`)
  if (!task.risImports?.length) lines.push('无导入记录。')
  return lines.join('\n')
}
