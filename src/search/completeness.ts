import { adviceLines, adviseRun, adviseRuns, type CoverageCapabilitySummary, type RunAdvice } from './coverage.js'
import type { Evidence, SourceRun } from './evidence.js'
import type { SearchRound, SearchTask } from './types.js'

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
  capability: SourceRun['capability']
  retryAfter?: string
  complete: boolean
  warnings: string[]
  /** C01：该来源的下一步建议（按 stopReason / 能力规则生成）。 */
  advice?: RunAdvice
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
  /** C01：按来源 / 检索块去重汇总的建议；面板、报告与模型工具共用。 */
  advice: RunAdvice[]
  /** C01：能力摘要快照（随详情返回，旧调用方可缺省）。 */
  capability?: CoverageCapabilitySummary
}

/** 不对多个来源或检索块的总命中求和；未知不推断为零。 */
export function summarizeSearch(evidence?: Evidence, capability?: CoverageCapabilitySummary): SearchCompleteness {
  const now = Date.now()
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
    const result: RunCompleteness = {
      queryId: run.queryId, source: run.source,
      reportedTotal: total, observed, returned,
      kept: hits.filter((h) => h.status === 'kept').length,
      invalid: hits.filter((h) => h.status === 'invalid').length,
      filtered: hits.filter((h) => h.status === 'filtered').length,
      pages: pages.length, stopReason: run.progress.stopReason, capability: run.capability,
      ...(run.progress.retryAfter === undefined ? {} : { retryAfter: run.progress.retryAfter }),
      complete: run.progress.stopReason === 'exhausted' && pages.length > 0 && warnings.length === 0 && hits.every((h) => h.status !== 'invalid') &&
        (total === null || accounted >= total),
      warnings,
    }
    const advice = adviseRun(result, now)
    if (advice.action !== 'none') result.advice = advice
    return result
  })
  const sum = (key: 'observed' | 'kept' | 'invalid' | 'filtered') => runs.reduce((n, r) => n + r[key], 0)
  const summary: SearchCompleteness = {
    state: !runs.length ? 'unknown' : runs.every((r) => r.complete) && (evidence?.counts.savedFromSearch ?? 0) >= (evidence?.counts.afterMergeFilter ?? 0) ? 'complete' : 'incomplete',
    observed: sum('observed'), kept: sum('kept'), filtered: sum('filtered'), invalid: sum('invalid'),
    merged: evidence?.counts.merged ?? 0,
    afterMergeFilter: evidence?.counts.afterMergeFilter ?? 0,
    saved: evidence?.counts.savedFromSearch ?? 0,
    limit: evidence?.taskMaxPapers ?? null, runs,
    advice: adviseRuns({ runs }, now),
    ...(capability === undefined ? {} : { capability }),
  }
  return summary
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
    ...(summary.advice.length > 0 ? ['下一步建议：', ...adviceLines(summary.advice)] : []),
  ]
}

/** 轮次证据为主；外部导入按任务批次另列，不把后来导入的批次冒充历史轮次结果。 */
export function renderSearchReport(task: SearchTask, round: SearchRound | undefined, capability?: CoverageCapabilitySummary): string {
  const c = round?.conditions ?? task.conditions
  const summary = summarizeSearch(round?.evidence, capability)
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
  lines.push('', '### 外部数据库导入（任务级批次，另计）')
  for (const b of task.risImports ?? []) lines.push(`- ${b.database} / ${b.platform || '平台未记录'}；检索 ${b.searchedAt || '日期未知'}；导入 ${b.importedAt}；来源总命中 ${b.reportedTotal ?? '未知'}；声明导出 ${b.exportedCount ?? '未知'}；文件题录 ${b.total}；新增 ${b.added}；匹配 ${b.matched}；失败 ${b.failed}\n  检索式：${b.query || '未记录'}\n  限制条件：${b.filters || '未记录'}${b.exportedCount !== undefined && b.exportedCount !== b.total ? '\n  提醒：声明导出数量与文件题录数量不一致' : ''}`)
  if (!task.risImports?.length) lines.push('无导入记录。')
  if (capability !== undefined) {
    lines.push('', '### 来源覆盖能力')
    for (const source of capability.sources) {
      const limit = source.limitOrigin === null ? '无限制' : `限制来源=${source.limitOrigin}${source.limitNote ? `（${source.limitNote}）` : ''}`
      lines.push(`- ${source.id}：${source.available ? '可用' : '不可用'}；实际可翻页=${source.pageableNow ? '是' : '否'}；凭证=${source.credentials}${source.cooldownUntil ? `；冷却至 ${source.cooldownUntil}` : ''}；${limit}`)
    }
  }
  return lines.join('\n')
}
