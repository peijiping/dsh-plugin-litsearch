/**
 * C01：把运行环境（Provider 实际能力、密钥配置、限流冷却、任务采集方式）
 * 注入共享纯函数 `buildCoverageCapability`，供详情、路由与模型工具共用。
 */

import { getSettings } from '../../search/config.js'
import { buildCoverageCapability, type CoverageCapabilitySummary, type CoverageTaskFact } from '../../search/coverage.js'
import { cooldownUntil } from '../../search/health.js'
import { SOURCE_IDS, type SearchTask } from '../../search/types.js'
import { providerPageable } from './page-evidence.js'

export function coverageCapabilityFor(task?: SearchTask, fact?: CoverageTaskFact): CoverageCapabilitySummary {
  const settings = getSettings()
  const keyConfigured: Partial<Record<(typeof SOURCE_IDS)[number], boolean>> = {
    googlescholar: settings.serpApiKey.trim() !== '',
    openalex: settings.openalexApiKey.trim() !== '',
    semanticscholar: settings.s2ApiKey.trim() !== '',
  }
  const cooldowns: Partial<Record<(typeof SOURCE_IDS)[number], number>> = {}
  for (const id of SOURCE_IDS) {
    const until = cooldownUntil(id)
    if (until > 0) cooldowns[id] = until
  }
  return buildCoverageCapability({
    providers: SOURCE_IDS.map((id) => ({ id, pageable: providerPageable(id) })),
    keyConfigured,
    cooldownUntil: cooldowns,
    now: Date.now(),
    ...(task === undefined
      ? fact === undefined
        ? {}
        : { task: fact }
      : {
          task: {
            ...(task.conditions.collectionMode === undefined ? {} : { collectionMode: task.conditions.collectionMode }),
            collectionLimit: task.conditions.collectionLimit ?? null,
            pageBudget: task.conditions.pageBudget ?? null,
            ...(fact ?? {}),
          },
        }),
  })
}
