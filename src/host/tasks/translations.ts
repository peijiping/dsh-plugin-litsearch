import type { PaperMetadata, SavePaperTranslation, SearchTask } from '../../search/types.js'
import { SearchError } from '../../search/errors.js'

/** 只有原文一致时才能沿用译文，防止来源补全摘要后显示旧译文。 */
export function inheritTranslation(paper: PaperMetadata, previous: PaperMetadata | undefined): void {
  if (!previous || previous.title !== paper.title || previous.abstract !== paper.abstract) return
  if (previous.translatedTitle === undefined) return
  paper.translatedTitle = previous.translatedTitle
  paper.translatedAbstract = previous.translatedAbstract ?? ''
  paper.showTranslation = previous.showTranslation ?? false
}

export function saveTranslation(task: SearchTask, paperId: string, input: SavePaperTranslation): void {
  const paper = task.result.papers.find((entry) => entry.paperId === paperId)
  if (!paper) throw new SearchError('not_found', '当前结果中没有这篇论文')
  if (paper.title !== input.title || paper.abstract !== input.abstract) {
    throw new SearchError('conflict', '论文原文已更新，请刷新后重新翻译')
  }
  if (!input.translatedTitle.trim()) throw new SearchError('bad_request', '翻译标题不能为空')
  Object.assign(paper, {
    translatedTitle: input.translatedTitle,
    translatedAbstract: input.translatedAbstract,
    showTranslation: input.showTranslation,
  })
  for (const entry of [...(task.result.roundPapers ?? []), ...(task.supplements ?? [])]) {
    if (entry.paperId === paperId) inheritTranslation(entry, paper)
  }
  for (const batch of task.risImports ?? []) {
    for (const row of batch.rows) {
      if (row.paperId === paperId) inheritTranslation(row.metadata, paper)
    }
  }
}
