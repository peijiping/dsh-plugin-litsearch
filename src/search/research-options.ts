import { SearchError } from './errors.js'
import type { ReproductionPlan, TaskConditions } from './types.js'

export type ResearchOptions = Pick<TaskConditions, 'collectionMode' | 'collectionLimit' | 'pageBudget' | 'reproduction'>
export function readResearchOptions(record: Record<string, unknown>): ResearchOptions {
  const result: ResearchOptions = {}
  if (record.collectionMode !== undefined) {
    if (!['preview', 'continuous'].includes(String(record.collectionMode))) throw new SearchError('bad_request', 'collectionMode 必须为 preview 或 continuous')
    result.collectionMode = record.collectionMode as 'preview' | 'continuous'
  }
  for (const [key, max] of [['collectionLimit', 50_000], ['pageBudget', 1000]] as const) {
    const value = record[key]
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) throw new SearchError('bad_request', `${key} 必须为 1–${max} 的整数`)
      result[key] = value
    }
  }
  if (record.reproduction === null) result.reproduction = null
  else if (record.reproduction !== undefined) {
    const raw = record.reproduction
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SearchError('bad_request', 'reproduction 必须为对象')
    const p = raw as Record<string, unknown>
    const plan: ReproductionPlan = { reference: '', databases: [], platform: '', searchDate: '', dateFrom: '', dateTo: '', language: '', types: '', query: '' }
    for (const key of ['reference', 'platform', 'searchDate', 'dateFrom', 'dateTo', 'language', 'types', 'query'] as const) {
      if (p[key] !== undefined && (typeof p[key] !== 'string' || (p[key] as string).length > (key === 'query' ? 10_000 : 1000))) throw new SearchError('bad_request', `reproduction.${key} 无效或过长`)
      plan[key] = typeof p[key] === 'string' ? p[key].trim() : ''
    }
    if (p.databases !== undefined) {
      if (!Array.isArray(p.databases) || p.databases.length > 30 || !p.databases.every((x) => typeof x === 'string' && x.trim() && x.length <= 200)) throw new SearchError('bad_request', '原研究数据库必须是最多 30 项的名称数组')
      plan.databases = [...new Set(p.databases.map((x: string) => x.trim()))]
    }
    if (p.expectedDeduped !== undefined) {
      if (typeof p.expectedDeduped !== 'number' || !Number.isSafeInteger(p.expectedDeduped) || p.expectedDeduped < 0) throw new SearchError('bad_request', '原文去重后数量必须为非负整数')
      plan.expectedDeduped = p.expectedDeduped
    }
    for (const key of ['searchDate', 'dateFrom', 'dateTo'] as const) {
      const date = plan[key]
      if (date && (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) throw new SearchError('bad_request', `reproduction.${key} 日期无效`)
    }
    if (plan.dateFrom && plan.dateTo && plan.dateFrom > plan.dateTo) throw new SearchError('bad_request', '原研究起始日期不能晚于结束日期')
    result.reproduction = plan
  }
  return result
}
