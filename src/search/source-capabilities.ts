/**
 * 数据源检索能力注册表（A04）。
 *
 * 如实描述各来源当前支持的语法与限制；`Record<SourceId, ...>` 保证新增来源时
 * 编译期就会提醒补齐。展示文案在 locales.ts，不写死在这里。
 */

import type { SourceId } from './types.js'

export type FieldCapability = 'native' | 'rewritten' | 'removed'

export type BooleanCapability = 'native' | 'unverified' | 'stripped'

export type WildcardCapability = 'native' | 'removed'

export type PaginationCapability = 'continuous' | 'firstPageOnly'

export type CredentialCapability = 'none' | 'optionalKey' | 'requiredKey'

export type DateCapability = 'yearRange' | 'none'

export interface SourceQueryCapability {
  fields: FieldCapability
  boolean: BooleanCapability
  wildcard: WildcardCapability
  pagination: PaginationCapability
  credentials: CredentialCapability
  date: DateCapability
}

/** 各来源的学科覆盖范围，供模型选源与工具输出使用。 */
export const SOURCE_COVERAGE: Record<SourceId, string> = {
  pubmed: '生物医学与临床主库；临床以外学科覆盖有限',
  europepmc: '生物医学与生命科学，含预印本；临床以外学科覆盖有限',
  openalex: '多学科；覆盖广，含开放获取与引用数据',
  crossref: '多学科 DOI 与期刊题录；适合补全',
  semanticscholar: '多学科语义检索；适合发现相近研究',
  arxiv: '物理、数学、计算机、工程等预印本',
  pubtator: '仅生物医学实体与关系标注',
  doaj: '仅开放获取期刊（多学科）',
  openreview: 'AI/ML 会议投稿与评审',
  openaire: '多学科机构仓储与开放获取成果',
  googlescholar: '全学科覆盖最广；需自备 SerpAPI Key',
}

export const SOURCE_CAPABILITIES: Record<SourceId, SourceQueryCapability> = {
  pubmed: {
    fields: 'native',
    boolean: 'native',
    wildcard: 'native',
    pagination: 'continuous',
    credentials: 'none',
    date: 'yearRange',
  },
  europepmc: {
    fields: 'native',
    boolean: 'native',
    wildcard: 'native',
    pagination: 'continuous',
    credentials: 'none',
    date: 'yearRange',
  },
  openalex: {
    fields: 'removed',
    boolean: 'unverified',
    wildcard: 'removed',
    pagination: 'continuous',
    credentials: 'optionalKey',
    date: 'yearRange',
  },
  crossref: {
    fields: 'removed',
    boolean: 'unverified',
    wildcard: 'removed',
    pagination: 'continuous',
    credentials: 'none',
    date: 'yearRange',
  },
  semanticscholar: {
    fields: 'removed',
    boolean: 'unverified',
    wildcard: 'removed',
    pagination: 'firstPageOnly',
    credentials: 'optionalKey',
    date: 'yearRange',
  },
  arxiv: {
    fields: 'rewritten',
    boolean: 'native',
    wildcard: 'removed',
    pagination: 'firstPageOnly',
    credentials: 'none',
    date: 'yearRange',
  },
  pubtator: {
    fields: 'removed',
    boolean: 'stripped',
    wildcard: 'removed',
    pagination: 'firstPageOnly',
    credentials: 'none',
    date: 'none',
  },
  doaj: {
    fields: 'removed',
    boolean: 'unverified',
    wildcard: 'removed',
    pagination: 'firstPageOnly',
    credentials: 'none',
    date: 'yearRange',
  },
  openreview: {
    fields: 'removed',
    boolean: 'stripped',
    wildcard: 'removed',
    pagination: 'firstPageOnly',
    credentials: 'none',
    date: 'none',
  },
  openaire: {
    fields: 'removed',
    boolean: 'unverified',
    wildcard: 'removed',
    pagination: 'firstPageOnly',
    credentials: 'none',
    date: 'yearRange',
  },
  googlescholar: {
    fields: 'removed',
    boolean: 'stripped',
    wildcard: 'removed',
    pagination: 'firstPageOnly',
    credentials: 'requiredKey',
    date: 'none',
  },
}
