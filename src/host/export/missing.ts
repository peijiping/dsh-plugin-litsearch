/**
 * D09：缺失全文清单与补齐报告导出（CSV / Markdown）。
 *
 * 不写本地绝对路径、签名链接、API Key 或凭证；落地页已在生成报告时过滤。
 */

import type { MissingFullTextReport, MissingGroup, MissingFullTextItem } from '../../search/fulltext.js'
import { MISSING_GROUPS } from '../../search/fulltext.js'
import type { SearchTask } from '../../search/types.js'

export const MISSING_GROUP_LABELS: Record<MissingGroup, string> = {
  notAttempted: '未尝试',
  temporaryFailure: '暂时失败',
  webOnly: '仅网页',
  needsPermission: '需授权',
  notFound: '未找到',
  identityReview: '身份待核对',
}

const ACTION_LABELS: Record<MissingFullTextItem['suggestedAction'], string> = {
  retry: '重试',
  openOriginal: '打开原文',
  findOaVersion: '再找 PDF',
  associateLocal: '关联本地文件',
  reviewIdentity: '核对文件',
  none: '无',
}

function reportCounts(report: MissingFullTextReport): {
  pending: number
  confirmed: number
  percent: string
  groups: Record<MissingGroup, number>
} {
  const groups = {
    notAttempted: 0,
    temporaryFailure: 0,
    webOnly: 0,
    needsPermission: 0,
    notFound: 0,
    identityReview: 0,
  }
  for (const group of MISSING_GROUPS) groups[group] = report.groups[group].length
  const pending = MISSING_GROUPS.reduce((sum, group) => sum + groups[group], 0)
  const confirmed = Math.max(0, report.denominator - pending)
  const percent =
    report.denominator === 0 ? '—' : `${Math.round((confirmed / report.denominator) * 100)}%`
  return { pending, confirmed, percent, groups }
}

export function renderMissingCsv(report: MissingFullTextReport): string {
  const columns = [
    'reportId',
    '序号',
    'paperId',
    '标题',
    'DOI',
    'PMID',
    'PMCID',
    'arXivId',
    '落地页',
    '分组',
    '原因',
    '最后尝试时间',
    '建议动作',
    '补齐状态',
  ]
  const lines = [columns.join(',')]
  let index = 0
  for (const group of MISSING_GROUPS) {
    for (const item of report.groups[group]) {
      index += 1
      lines.push(
        [
          report.id,
          String(index),
          item.paperId,
          item.title,
          item.ids.doi ?? '',
          item.ids.pmid ?? '',
          item.ids.pmcid ?? '',
          item.ids.arxivId ?? '',
          item.landingUrl ?? '',
          MISSING_GROUP_LABELS[group],
          item.reason,
          item.lastAttemptAt ?? '',
          ACTION_LABELS[item.suggestedAction],
          '待补齐',
        ]
          .map(csvCell)
          .join(','),
      )
    }
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

export function renderMissingMarkdown(report: MissingFullTextReport, task: Pick<SearchTask, 'title' | 'id'>): string {
  const counts = reportCounts(report)
  const lines: string[] = []
  lines.push(`# 缺失全文补齐报告`, '')
  lines.push(`- 任务：${task.title}（${task.id}）`)
  lines.push(`- 报告 id：${report.id}`)
  lines.push(`- 生成时间：${report.createdAt}`)
  lines.push(`- 范围：${report.scope}${report.batchId === undefined ? '' : ` · 批次 ${report.batchId}`}`)
  lines.push(
    `- 选定 ${report.denominator} 篇 · 已确认全文 ${counts.confirmed}（${counts.percent}）· 待补齐 ${counts.pending}`,
  )
  lines.push(
    `- 分组小计：${MISSING_GROUPS.map((group) => `${MISSING_GROUP_LABELS[group]} ${counts.groups[group]}`).join(' · ')}`,
    '',
  )
  for (const group of MISSING_GROUPS) {
    const items = report.groups[group]
    lines.push(`## ${MISSING_GROUP_LABELS[group]}（${items.length}）`, '')
    if (items.length === 0) {
      lines.push('_（无）_', '')
      continue
    }
    lines.push('| # | 文献 | DOI | 原因 | 最后尝试 | 建议动作 |')
    lines.push('|---:|---|---|---|---|---|')
    items.forEach((item, index) => {
      lines.push(
        `| ${index + 1} | ${cell(item.title)} | ${cell(item.ids.doi ?? '')} | ${cell(item.reason)} | ${
          item.lastAttemptAt === undefined ? '' : cell(item.lastAttemptAt)
        } | ${ACTION_LABELS[item.suggestedAction]} |`,
      )
    })
    lines.push('')
  }
  return lines.join('\n')
}

function csvCell(value: string): string {
  if (!/[",\r\n]/u.test(value)) return value
  return `"${value.replace(/"/gu, '""')}"`
}

function cell(value: string): string {
  return value.trim().replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')
}
