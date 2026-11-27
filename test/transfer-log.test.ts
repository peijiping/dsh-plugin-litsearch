import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

import type { ZoteroCommand, ZoteroSyncResult } from '../src/search/types.ts'

const sourceRoot = new URL('../src/', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context)
    }
    return next(specifier, context)
  },
})
const { TransferLog } = await import('../src/host/transfer-log.ts')
hooks.deregister()

const COMMAND: ZoteroCommand = {
  commandId: 'cmd-1',
  taskId: 'task-1',
  sessionId: 'session-1',
  at: 0,
  origin: 'model',
  reason: '测试',
  scopeLabel: '1 篇',
  paperIds: ['p1'],
  items: [{ paperId: 'p1', title: 'Paper', source: 'Crossref' }],
  autoStart: false,
}

function success(): ZoteroSyncResult {
  return {
    ok: true, saved: 1, attached: 1, failed: 0, messages: [],
    items: [{ paperId: 'p1', ok: true, attached: true }],
  }
}

test('同一篇被重复发起：复用正在执行的请求，不并行写第二遍', async () => {
  const log = new TransferLog()
  log.add('zotero', COMMAND, null)
  let calls = 0
  const execute = async (): Promise<ZoteroSyncResult> => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 5))
    return success()
  }

  const [first, second] = await Promise.all([
    log.run(COMMAND.commandId, 'zotero', COMMAND.taskId, 'session-1', null, 'p1', execute),
    log.run(COMMAND.commandId, 'zotero', COMMAND.taskId, 'session-1', null, 'p1', execute),
  ])

  assert.equal(calls, 1)
  assert.deepEqual(first, second)
  assert.equal(first.ok, true)
  assert.equal(log.details(COMMAND.commandId, 'session-1', 0, 10).counts.done, 1)
})

test('取消后再点同步按重试处理，不再报「正在执行」', async () => {
  const log = new TransferLog()
  log.add('zotero', COMMAND, null)
  log.cancel(COMMAND.commandId, 'session-1')
  assert.equal(log.details(COMMAND.commandId, 'session-1', 0, 10).counts.canceled, 1)

  const result = await log.run(
    COMMAND.commandId, 'zotero', COMMAND.taskId, 'session-1', null, 'p1', async () => success(),
  )

  assert.equal(result.ok, true)
  assert.equal(log.details(COMMAND.commandId, 'session-1', 0, 10).counts.done, 1)
})
