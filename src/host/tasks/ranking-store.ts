/**
 * B01 / B04 持久化辅助：轮次被裁剪时同步清理绑定已不存在轮次的排序快照与推荐批次。
 *
 * 旧任务缺少 rankings / recommendations 时按空数组兼容，不提升任务文件版本。
 */

import type { RankingSnapshot, RecommendationBatch } from '../../search/ranking.js'

export interface RoundBinding {
  rounds?: readonly { id: string }[]
  rankings?: RankingSnapshot[]
  recommendations?: RecommendationBatch[]
}

export function pruneRoundBindings(task: RoundBinding): void {
  const valid = new Set((task.rounds ?? []).map((round) => round.id))
  if (task.rankings !== undefined) {
    task.rankings = task.rankings.filter((snapshot) => valid.has(snapshot.roundId))
  }
  if (task.recommendations !== undefined) {
    const rankingIds = new Set((task.rankings ?? []).map((snapshot) => snapshot.id))
    task.recommendations = task.recommendations.filter(
      (batch) => valid.has(batch.roundId) && rankingIds.has(batch.rankingSnapshotId),
    )
  }
}
