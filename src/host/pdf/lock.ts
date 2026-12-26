/**
 * 进程内 PDF 写入路径锁：单篇按钮、批量批次与自动下载共用同一把锁。
 *
 * 按 key 串行排队；多个 key 按字典序依次获取，避免交叉等待死锁。
 */

const chains = new Map<string, Promise<void>>()

export async function withPdfLock<T>(keys: readonly string[], run: () => Promise<T>): Promise<T> {
  const ordered = [...new Set(keys)].sort()
  const releases: Array<() => void> = []
  for (const key of ordered) {
    const previous = chains.get(key) ?? Promise.resolve()
    let release: () => void = () => undefined
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    chains.set(key, previous.then(() => next))
    await previous
    releases.push(() => {
      release()
      if (chains.get(key) === next) chains.delete(key)
    })
  }
  try {
    return await run()
  } finally {
    for (const release of releases.reverse()) release()
  }
}
