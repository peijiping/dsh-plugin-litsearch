/**
 * 宿主 `llm` 服务的最小适配（翻译与方案生成共用）。
 *
 * 完整类型在 `@deepseek-ai/dsh-llm` 里，但本插件不依赖该包，只声明用到的成员。
 */

export interface LlmChunk {
  type: string
  text?: string
}

export interface LlmSession {
  provider: string
  model: string
  config: Record<string, unknown>
  stream(options: Record<string, unknown>): AsyncIterable<LlmChunk>
}

export interface LlmLike {
  listProviders(): readonly { id: string }[]
  listModels(provider: string): Promise<readonly { id: string }[]>
  prepareCall(
    config: { provider: string; model: string; reasoningEffort?: unknown; maxTokens?: number },
    signal?: AbortSignal,
  ): Promise<{
    config: Record<string, unknown>
    stream(options: Record<string, unknown>): AsyncIterable<LlmChunk>
  }>
}

/** 挑一个能用的 provider：优先账号通道，其次官方 key 通道，最后任意一个。 */
export function pickProvider(llm: LlmLike): string | undefined {
  const ids = llm.listProviders().map((row) => row.id)
  for (const preferred of ['deepseek-account', 'deepseek-official']) {
    if (ids.includes(preferred)) return preferred
  }
  return ids[0]
}

export function asLlm(value: unknown): LlmLike | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<LlmLike>
  if (typeof candidate.listProviders !== 'function') return undefined
  if (typeof candidate.listModels !== 'function') return undefined
  if (typeof candidate.prepareCall !== 'function') return undefined
  return candidate as LlmLike
}

/** 连接宿主模型；模型缺失时返回 undefined，由调用方给出用户可读错误。 */
export async function openLlmSession(
  llm: LlmLike,
  opts: { model?: string; maxTokens?: number; signal?: AbortSignal } = {},
): Promise<LlmSession | undefined> {
  const provider = pickProvider(llm)
  if (provider === undefined) return undefined
  const models = await llm.listModels(provider).catch(() => [])
  const model =
    opts.model !== undefined && models.some((row) => row.id === opts.model)
      ? opts.model
      : models[0]?.id
  if (model === undefined) return undefined
  const session = await llm.prepareCall(
    { provider, model, reasoningEffort: 'off', maxTokens: opts.maxTokens ?? 4_096 },
    opts.signal,
  )
  return { provider, model, config: session.config, stream: (options) => session.stream(options) }
}
