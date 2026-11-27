import { SearchError } from '../../search/errors.js'
import type { SaveSubmission, SubmissionPreview, SubmissionRoundRef, SubmissionSnapshot } from '../../search/submission.js'
import type { SearchTask } from '../../search/types.js'
import { captureSubmissionRound, inspectMainFile, readMainFile } from './submission-capture.js'
import { compareSubmission, distinctSubmissionPapers } from './submission-compare.js'
import { archiveId, materialHash, SubmissionStore, submissionSummary } from './submission-store.js'

export class Submissions {
  readonly store: SubmissionStore
  private readonly getTask: (id: string) => Promise<SearchTask>
  private readonly fileLimit: () => number

  constructor(store: SubmissionStore, getTask: (id: string) => Promise<SearchTask>, fileLimit: () => number) {
    this.store = store
    this.getTask = getTask
    this.fileLimit = fileLimit
  }

  private async capture(refs: SubmissionRoundRef[]) {
    const ids = [...new Set(refs.map((ref) => ref.taskId))]
    const tasks = new Map(await Promise.all(ids.map(async (id) => [id, await this.getTask(id)] as const)))
    const captures = refs.map(({ taskId, roundId }) => captureSubmissionRound(tasks.get(taskId)!, roundId))
    const files = new Map(captures.flatMap((capture) => [...capture.mainFiles]))
    const limit = this.fileLimit()
    const tokens = new Map<string, string | undefined>()
    // Limit concurrent stat calls for large batches.
    const entries = [...files]
    for (let offset = 0; offset < entries.length; offset += 32) {
      await Promise.all(entries.slice(offset, offset + 32).map(async ([key, file]) => {
        tokens.set(key, await inspectMainFile(file, limit))
      }))
    }
    const preview: SubmissionPreview = {
      rounds: captures.map((capture) => capture.round),
      papers: captures.flatMap((capture) => capture.papers),
    }
    for (const entry of preview.papers) {
      for (const material of entry.materials) {
        if (!files.has(material.key)) continue
        const token = tokens.get(material.key)
        if (token === undefined) material.missing = true
        else material.token = token
      }
    }
    return { preview, files, limit }
  }

  async preview(refs: SubmissionRoundRef[]): Promise<SubmissionPreview> {
    return (await this.capture(refs)).preview
  }

  async save(input: SaveSubmission) {
    archiveId(input.id)
    archiveId(input.projectId)
    const fingerprint = materialHash(Buffer.from(JSON.stringify(input)))
    const existing = await this.store.read(input.projectId, input.id)
    if (existing) {
      if (existing.requestHash === fingerprint) return submissionSummary(existing)
      throw new SearchError('conflict', '此保存操作已用于另一份清单，请重新预览')
    }
    const { preview, files, limit } = await this.capture(input.rounds)
    function checkRevisions(rounds: SubmissionPreview['rounds']): void {
      if (rounds.some((round, index) => round.rev !== input.rounds[index].rev)) {
        throw new SearchError('conflict', '任务在预览后已变化，请重新预览投稿清单')
      }
    }
    checkRevisions(preview.rounds)
    const projectTitle = await this.store.projectTitle(input.projectId)
    const anchor = preview.rounds.find((round) => round.taskId === input.projectId)
    if (projectTitle === undefined && !anchor) throw new SearchError('bad_request', '新课题需要包含当前任务的一轮检索')
    const requested = new Map(input.materials.map((material) => [material.key, material.token]))
    const available = new Map(preview.papers.flatMap((entry) => entry.materials.map((material) => [material.key, material] as const)))
    for (const [key, token] of requested) {
      const material = available.get(key)
      if (!material || material.missing || material.token !== token) {
        throw new SearchError('conflict', `选用附件${material ? '「' + material.name + '」' : ''}已变化，请重新预览`)
      }
    }
    const hashes = new Map<string, string>()
    for (const [key, token] of requested) {
      const main = files.get(key)
      const bytes = main ? await readMainFile(main, token, limit) : await this.store.readMaterial(token)
      hashes.set(key, await this.store.putMaterial(bytes, input.projectId))
    }
    const live = await Promise.all(preview.rounds.map((round) => this.getTask(round.taskId)))
    if (live.some((task, index) => task.rev !== input.rounds[index].rev)) {
      throw new SearchError('conflict', '归档期间任务已变化，请重新预览')
    }
    const snapshot: SubmissionSnapshot = {
      ...preview,
      id: input.id,
      projectId: input.projectId,
      projectTitle: projectTitle ?? anchor!.taskTitle,
      name: input.name,
      formatVersion: 1,
      savedAt: new Date().toISOString(),
      paperCount: distinctSubmissionPapers(preview.papers).length,
      materialCount: requested.size,
    }
    for (const entry of snapshot.papers) {
      entry.materials = entry.materials.flatMap(({ token: _token, ...material }) => {
        const sha256 = hashes.get(material.key)
        if (sha256) return [{ ...material, sha256, path: 'materials/' + sha256 }]
        return material.missing ? [material] : []
      })
    }
    return submissionSummary(await this.store.save(snapshot, fingerprint))
  }

  async read(projectId: string, id: string): Promise<SubmissionSnapshot> {
    const stored = await this.store.read(projectId, id)
    if (!stored) throw new SearchError('not_found', '投稿清单不存在')
    const { requestHash: _requestHash, ...snapshot } = stored
    return snapshot
  }

  async compare(projectId: string, id: string, rounds: SubmissionRoundRef[]) {
    const previous = await this.read(projectId, id)
    const current = await this.preview(rounds)
    return compareSubmission(previous, current)
  }

  async material(projectId: string, id: string, sha256: string) {
    const snapshot = await this.read(projectId, id)
    const material = snapshot.papers.flatMap((paper) => paper.materials).find((entry) => entry.sha256 === sha256)
    if (!material) throw new SearchError('not_found', '这份投稿清单没有该附件')
    return { name: material.name, bytes: await this.store.readMaterial(sha256, projectId) }
  }
}
