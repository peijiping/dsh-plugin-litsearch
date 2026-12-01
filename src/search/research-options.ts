import { SearchError } from './errors.js'
import type { TaskConditions } from './types.js'

export type ResearchOptions = Pick<TaskConditions, 'collectionMode' | 'collectionLimit' | 'pageBudget'>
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
  return result
}
