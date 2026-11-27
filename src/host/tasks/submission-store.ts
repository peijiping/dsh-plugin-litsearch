import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { SearchError } from '../../search/errors.js'
import type { SubmissionSnapshot, SubmissionSummary } from '../../search/submission.js'

const ID = /^[a-z0-9][a-z0-9_-]{0,79}$/u
const SHA256 = /^[a-f0-9]{64}$/u

export function archiveId(id: string): string {
  if (!ID.test(id)) throw new SearchError('bad_request', '投稿档案标识无效')
  return id
}

export function materialHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function submissionSummary({ id, name, projectId, projectTitle, savedAt, paperCount, materialCount }: SubmissionSnapshot): SubmissionSummary {
  return { id, name, projectId, projectTitle, savedAt, paperCount, materialCount }
}

type SavedSubmission = SubmissionSnapshot & { requestHash: string }

export class SubmissionStore {
  private readonly root: () => string

  constructor(root: () => string) {
    this.root = root
  }

  private project(projectId: string): string {
    return join(this.root(), 'submissions', archiveId(projectId))
  }

  private baseline(projectId: string, id: string): string {
    return join(this.project(projectId), 'baselines', archiveId(id) + '.json')
  }

  async projectTitle(projectId: string): Promise<string | undefined> {
    const bytes = await readOptional(join(this.project(projectId), 'manifest.json'))
    if (!bytes) return undefined
    try {
      const manifest = JSON.parse(bytes.toString('utf8')) as { formatVersion: number; projectId: string; projectTitle: string }
      if (manifest.formatVersion !== 1 || manifest.projectId !== projectId || typeof manifest.projectTitle !== 'string') throw new Error('invalid project')
      return manifest.projectTitle
    } catch {
      throw new SearchError('upstream_error', '无法读取课题档案，原文件已保留')
    }
  }

  async list(): Promise<SubmissionSummary[]> {
    const root = join(this.root(), 'submissions')
    const summaries: SubmissionSummary[] = []
    for (const projectId of await readDirectory(root)) {
      if (!ID.test(projectId)) continue
      const index = join(root, projectId, 'baselines')
      for (const file of await readDirectory(index)) {
        if (!file.endsWith('.json') || !ID.test(file.slice(0, -5))) continue
        const saved = await this.read(projectId, file.slice(0, -5))
        if (saved) summaries.push(submissionSummary(saved))
      }
    }
    return summaries.sort((a, b) => b.savedAt.localeCompare(a.savedAt))
  }

  async read(projectId: string, id: string): Promise<SavedSubmission | undefined> {
    const bytes = await readOptional(this.baseline(projectId, id))
    if (bytes === undefined) return undefined
    try {
      const data = JSON.parse(bytes.toString('utf8')) as SavedSubmission
      if (data.formatVersion !== 1 || data.id !== id || data.projectId !== projectId ||
          !Array.isArray(data.papers) || !Array.isArray(data.rounds)) throw new Error('invalid submission')
      return data
    } catch {
      throw new SearchError('upstream_error', '无法读取投稿清单，原文件已保留')
    }
  }

  async save(snapshot: SubmissionSnapshot, requestHash: string): Promise<SavedSubmission> {
    const stored = { ...snapshot, requestHash }
    await publish(join(this.project(snapshot.projectId), 'manifest.json'), Buffer.from(JSON.stringify({
      formatVersion: 1,
      projectId: snapshot.projectId,
      projectTitle: snapshot.projectTitle,
    })))
    if (await publish(this.baseline(snapshot.projectId, snapshot.id), Buffer.from(JSON.stringify(stored)))) return stored
    const existing = await this.read(snapshot.projectId, snapshot.id)
    if (existing?.requestHash === requestHash) return existing
    throw new SearchError('conflict', '此保存操作已用于另一份清单，请重新预览')
  }

  async putMaterial(bytes: Buffer, projectId?: string): Promise<string> {
    const sha256 = materialHash(bytes)
    const path = this.materialPath(sha256, projectId)
    if (!(await publish(path, bytes))) {
      const existing = await readFile(path)
      if (materialHash(existing) !== sha256) throw new SearchError('conflict', '档案中同指纹的附件损坏，请检查存储')
    }
    return sha256
  }

  async readMaterial(sha256: string, projectId?: string): Promise<Buffer> {
    const bytes = await readOptional(this.materialPath(sha256, projectId))
    if (!bytes || materialHash(bytes) !== sha256) throw new SearchError('conflict', '附件已移走或校验失败')
    return bytes
  }

  private materialPath(sha256: string, projectId?: string): string {
    if (!SHA256.test(sha256)) throw new SearchError('bad_request', '附件指纹无效')
    return join(projectId === undefined ? join(this.root(), 'report-materials') : join(this.project(projectId), 'materials'), sha256)
  }
}

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

async function readOptional(file: string): Promise<Buffer | undefined> {
  return readFile(file).catch((error: unknown) => {
    if (absent(error)) return undefined
    throw error
  })
}

async function readDirectory(dir: string): Promise<string[]> {
  return readdir(dir).catch((error: unknown) => {
    if (absent(error)) return []
    throw error
  })
}

/** Atomically publish a complete file with create-only semantics. */
async function publish(file: string, bytes: Buffer): Promise<boolean> {
  await mkdir(dirname(file), { recursive: true })
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    await link(temporary, file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') return false
    throw error
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}
