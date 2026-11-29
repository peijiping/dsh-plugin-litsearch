/**
 * 标题 / 摘要的「原 ↔ 译」切换。
 *
 * 只在用户点按钮时才翻译：首次点击命中缓存就秒切，未命中才请求 Host；
 * 之后切换只保存显示状态，不再请求引擎；刷新后从任务题录恢复译文。
 *
 * 并发闸门与在途去重仍然保留：用户可能连着点很多张卡，同一篇也可能同时出现在
 * 结果卡片与单篇页两个 tab 里。
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

import type { Paper } from '../search/types'
import { savePaperTranslation, translateTexts } from './api'
import type { Translate } from './locales'
import { showNotice } from './noticeStore'
import { plainText } from './text'
import { readEntry, subscribeTranslations, writeEntry, type TranslationEntry } from './translateStore'

/** 同时在途的翻译请求上限：连点很多张卡时排队，别一次打满上游。 */
const MAX_CONCURRENT = 3

let active = 0
const waiters: Array<() => void> = []

async function withSlot<T>(task: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiters.push(resolve))
  }
  active += 1
  try {
    return await task()
  } finally {
    active -= 1
    waiters.shift()?.()
  }
}

/**
 * 同一篇可能同时出现在结果卡片和单篇页（两个 tab 都挂着），
 * 共用一个在途请求，避免同一篇翻两遍、花两份额度。
 */
const inflight = new Map<string, Promise<TranslationEntry | undefined>>()

function startOnce(key: string, task: () => Promise<TranslationEntry | undefined>): Promise<TranslationEntry | undefined> {
  const existing = inflight.get(key)
  if (existing !== undefined) return existing
  const pending = withSlot(task)
  inflight.set(key, pending)
  void pending.finally(() => inflight.delete(key)).catch(() => {})
  return pending
}

/** 只依赖标题与摘要，单篇页在详情加载完成前也能无条件调用这个 hook。 */
export interface TranslationSource {
  paperId: string
  title: string
  abstract: string
  abstractCompleteness?: Paper['abstractCompleteness']
  translatedTitle?: string
  translatedAbstract?: string
  showTranslation?: boolean
}

export interface TranslationState {
  /** 当前是否显示译文。 */
  on: boolean
  /** 正在请求翻译（含排队）。 */
  busy: boolean
  /** 按当前状态应展示的标题。 */
  title: string
  /** 按当前状态应展示的摘要（纯文本，截断交给调用方）。 */
  abstract: string
  /** 原文摘要的纯文本，供调用方按原文长度决定是否可折叠（跨语言稳定）。 */
  sourceAbstract: string
  /** 当前译文的引擎；未翻译时为空。 */
  provider?: TranslationEntry['provider']
  toggle(): void
}

export function useTranslation(paper: TranslationSource, t: Translate, taskId: string, roundId?: string): TranslationState {
  const srcTitle = paper.title
  const srcAbstract = plainText(paper.abstract)
  // 旧任务疑似截断时，显示原来保存的省略号，翻译则沿用去掉截断标记的文本。
  const translateAbstract =
    paper.abstractCompleteness === 'unknown' ? srcAbstract.replace(/\s*…$/u, '') : srcAbstract
  const paperId = paper.paperId

  const cacheKey = `${taskId}\u0000${roundId ?? ''}\u0000${paperId}`
  const entry = useSyncExternalStore(subscribeTranslations,
    () => readEntry(cacheKey, srcTitle, translateAbstract))
  const saved: TranslationEntry | undefined = paper.translatedTitle ? {
    srcTitle, srcAbstract: translateAbstract,
    title: paper.translatedTitle,
    abstract: paper.translatedAbstract ?? '',
    on: paper.showTranslation ?? false,
  } : undefined
  const current = entry ?? saved
  const [busy, setBusy] = useState(false)

  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 列表刷新可能把同一个组件实例换给另一篇：回包时按 id 判断还能不能落到状态上。
  const currentId = useRef(cacheKey)
  currentId.current = cacheKey
  useEffect(() => setBusy(false), [cacheKey])

  /** 真正的请求：只在用户点按钮、且缓存未命中时调用。 */
  const load = useCallback(async (): Promise<void> => {
    setBusy(true)
    const body =
      translateAbstract === '' ? { texts: [srcTitle] } : { texts: [srcTitle, translateAbstract] }
    try {
      const next = await startOnce(`${cacheKey}\u0000${srcTitle}\u0000${translateAbstract}`, async () => {
        const result = await translateTexts(body)
        if (result.sameLanguage) return undefined
        const translated: TranslationEntry = {
          srcTitle,
          srcAbstract: translateAbstract,
          title: result.texts[0] ?? srcTitle,
          abstract: result.texts[1] ?? '',
          provider: result.provider,
          target: result.target,
          on: true,
        }
        await savePaperTranslation(taskId, paperId, {
          roundId,
          title: srcTitle, abstract: paper.abstract,
          translatedTitle: translated.title,
          translatedAbstract: translated.abstract,
          showTranslation: true,
        })
        writeEntry(cacheKey, translated)
        return translated
      })
      if (next === undefined && alive.current && currentId.current === cacheKey) {
        showNotice(t('result.translateSameLanguage'), 'info')
      }
    } catch (error) {
      if (!alive.current || currentId.current !== cacheKey) return
      const detail = error instanceof Error ? error.message : String(error)
      showNotice(`${t('result.translateFailed')}：${detail}`, 'error')
    } finally {
      if (alive.current && currentId.current === cacheKey) setBusy(false)
    }
  }, [cacheKey, taskId, paperId, roundId, srcTitle, paper.abstract, translateAbstract, t])

  const toggle = useCallback(() => {
    if (busy || !taskId || !paperId) return
    if (!current) { void load(); return }
    const next = { ...current, on: !current.on }
    setBusy(true)
    void savePaperTranslation(taskId, paperId, {
      roundId,
      title: srcTitle, abstract: paper.abstract,
      translatedTitle: next.title, translatedAbstract: next.abstract, showTranslation: next.on,
    }).then(() => writeEntry(cacheKey, next)).catch((error: unknown) => {
      if (alive.current && currentId.current === cacheKey) {
        showNotice(`${t('result.translateSaveFailed')}：${error instanceof Error ? error.message : String(error)}`, 'error')
      }
    }).finally(() => { if (alive.current && currentId.current === cacheKey) setBusy(false) })
  }, [busy, current, load, taskId, paperId, roundId, srcTitle, paper.abstract, cacheKey, t])

  if (current !== undefined && current.on) {
    return {
      on: true,
      busy,
      title: current.title,
      abstract: current.abstract === '' ? srcAbstract : current.abstract,
      sourceAbstract: srcAbstract,
      provider: current.provider,
      toggle,
    }
  }
  return { on: false, busy, title: srcTitle, abstract: srcAbstract, sourceAbstract: srcAbstract, toggle }
}
