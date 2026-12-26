import { renderSearchReport } from '../../search/completeness.js'
import { activeRoundOf } from '../tasks/rounds.js'
/**
 * Markdown 检索报告：检索式组（可复现）、规模漏斗、分组阅读清单、
 * 对比差异与研究笔记。结构对齐两份真实产出。
 */

import type { Paper } from '../../search/types.js'
import { summarizeFullText } from '../../search/fulltext.js'
import { compareTasks } from '../tasks/compare.js'
import { stateOf } from '../tasks/states.js'
import type { ExportContext } from './common.js'
import { isoDate } from './common.js'

const TOP_COMPARE = 30

export function renderMarkdown(context: ExportContext): string {
  const { task, papers, base, generatedAt } = context
  const conditions = activeRoundOf(task)?.conditions ?? task.conditions
  const lines: string[] = []

  lines.push(`# ${task.title}`, '')
  lines.push(`- 任务 id：${task.id}`)
  lines.push(`- 检索日期：${isoDate(new Date(task.result.fetchedAt ?? task.createdAt))}`)
  lines.push(`- 报告生成：${isoDate(generatedAt)}`)
  lines.push(`- 数据源：${conditions.sources.join('、')}`)
  lines.push(
    `- 规模：过滤后取回记录 ${task.stats.rawHits} 条，去重 ${task.stats.deduped} 篇，已加载 ${
      task.result.papers.length
    } 篇`,
  )
  const counts = countStates(context)
  lines.push(
    `- 筛读：纳入 ${counts.included} 篇，排除 ${counts.excluded} 篇，已读 ${counts.read} 篇，未读 ${counts.unread} 篇`,
  )
  if (base !== undefined) {
    const diff = compareTasks(task, base)
    lines.push(
      `- 对比「${base.title}」：新增 ${diff.counts.added} 篇，共有 ${diff.counts.common} 篇，缺失 ${diff.counts.missing} 篇`,
    )
  }
  lines.push('')
  if (JSON.stringify(conditions) !== JSON.stringify(task.conditions)) lines.push('注意：任务编辑条件与已执行轮次不同；本报告按当前结果所属轮次记录检索条件。', '')

  lines.push(renderSearchReport(task, activeRoundOf(task)), '')
  lines.push('## 检索式组', '')
  conditions.queries.forEach((query, index) => {
    lines.push(`${index + 1}. **${query.name}**：\`${query.text}\` — 过滤后取回记录 ${task.stats.perQuery[query.id] ?? 0} 条`)
    const overrides = Object.entries(query.perSource ?? {})
    if (overrides.length > 0) {
      lines.push(`   - 单源覆写：${overrides.map(([source, text]) => `${source}=\`${text}\``).join('；')}`)
    }
  })
  lines.push('')

  lines.push('## 分组阅读清单', '')
  for (const group of task.groups) {
    const items = papers.filter((paper) => stateOf(task, paper.paperId).groupId === group.id)
    lines.push(`### ${group.name}（${items.length} 篇）`, '')
    if (group.description !== undefined && group.description !== '') {
      lines.push(group.description, '')
    }
    if (items.length === 0) {
      lines.push('_（暂无文献）_', '')
    } else {
      lines.push('| # | 文献 | 年份 / 出处 | 状态 |')
      lines.push('|---:|---|---|---|')
      items.forEach((paper, index) => {
        lines.push(
          `| ${index + 1} | ${paperLabel(paper)} | ${metaLabel(paper)} | ${
            stateOf(task, paper.paperId).screening
          } |`,
        )
      })
      lines.push('')
    }
  }

  const ungrouped = papers.filter((paper) => stateOf(task, paper.paperId).groupId === undefined)
  if (ungrouped.length > 0) {
    lines.push(`### 未分组（${ungrouped.length} 篇）`, '')
    lines.push('| # | 文献 | 年份 / 出处 | 状态 |')
    lines.push('|---:|---|---|---|')
    ungrouped.slice(0, 120).forEach((paper, index) => {
      lines.push(
        `| ${index + 1} | ${paperLabel(paper)} | ${metaLabel(paper)} | ${
          stateOf(task, paper.paperId).screening
        } |`,
      )
    })
    if (ungrouped.length > 120) lines.push('', `_（仅列出前 120 篇，完整清单见 CSV）_`)
    lines.push('')
  }

  lines.push('## 全文获取情况', '')
  const oa = papers.filter((paper) => paper.openAccess).length
  const pdf = papers.filter((paper) => paper.pdfUrl !== '').length
  lines.push(`- 开放获取 ${oa} 篇，PDF 直链 ${pdf} 篇，其余 ${papers.length - oa} 篇需自行获取。`)
  const summary = summarizeFullText(papers, task.states)
  lines.push(
    `- 已核实全文 ${summary.confirmed.union} / ${summary.total}（${
      summary.confirmed.rate === null ? '—' : `${Math.round(summary.confirmed.rate * 100)}%`
    }）：已核实文件 ${summary.confirmed.file}，仅已读网页 ${summary.confirmed.web}。`,
  )
  lines.push(
    `- 未核实 ${summary.missing} 篇：文件已保存·身份未核实 ${summary.categories['saved-unverified']}，仅有链接 ${summary.categories.candidate}，需权限 ${summary.categories['needs-permission']}，暂时失败 ${summary.categories.failed}，未找到 ${summary.categories.none}。`,
  )
  if (summary.lastCheckedAt !== null) lines.push(`- 最近核实时间：${summary.lastCheckedAt}`)
  lines.push('')

  if (base !== undefined) {
    const diff = compareTasks(task, base)
    lines.push(`## 与对比任务差异`, '')
    lines.push(
      `基准任务：${base.title}（${diff.counts.baseTotal} 篇）。新增 ${diff.counts.added} 篇，共有 ${diff.counts.common} 篇，缺失 ${diff.counts.missing} 篇。`,
      '',
    )
    diff.added.slice(0, TOP_COMPARE).forEach((paper, index) => {
      lines.push(`${index + 1}. ${paper.title}${paper.year === null ? '' : `（${paper.year}）`}`)
    })
    if (diff.added.length > TOP_COMPARE) {
      lines.push('', `_（仅列出前 ${TOP_COMPARE} 篇新增）_`)
    }
    lines.push('')
  }

  lines.push('## 研究笔记', '')
  lines.push(task.notes.trim() === '' ? '_（暂无）_' : task.notes.trim(), '')

  return lines.join('\n')
}

function countStates(context: ExportContext): {
  unread: number
  read: number
  included: number
  excluded: number
} {
  const counts = { unread: 0, read: 0, included: 0, excluded: 0 }
  for (const paper of context.papers) {
    counts[stateOf(context.task, paper.paperId).screening] += 1
  }
  return counts
}

function paperLabel(paper: Paper): string {
  const text = cell(paper.title)
  return paper.doi === '' ? text : `[${text}](https://doi.org/${paper.doi})`
}

function metaLabel(paper: Paper): string {
  const year = paper.year === null ? '' : String(paper.year)
  return cell([year, paper.venue].filter((part) => part !== '').join(' / '))
}

function cell(value: string): string {
  return value.trim().replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')
}
