/**
 * 输入框空白时的行内提示（`conversation.input.placeholder` 链槽位）。
 *
 * 宿主只在编辑器为空、且没有可显示的草稿时画这行字。链槽位的选举由 `select`
 * 决定：没话说就返回 null，宿主回落到自己的默认提示；有话说才接管。
 *
 * 这里只说 codearts 特有的状态，避免抢宿主的默认文案：未登录 / 登录过期、
 * 上游排队，以及所有可轮转账号都在上游冷却时的重试倒计时。优先级也按此排列。
 *
 * 链槽的 select 没有订阅入口，而且 decline 时组件不会挂载。因此 live-store 变化时
 * 通过宿主注册表注销/重注册来触发 outlet 重选；每次注册的 select 只返回闭包里的
 * 不可变选举结果，不在 select 内读取外部可变状态。
 *
 * @module dsh-codearts/client/CodeArtsComposerHint
 */

import { useSyncExternalStore, type ReactElement } from 'react'
import { liveActiveProvider, liveSnapshot, subscribeLive, type LiveSnapshot } from './live-store.ts'

const HINT_KEYS = {
  signedOut: 'placeholderSignedOut',
  expired: 'placeholderExpired',
  queued: 'placeholderQueued',
  rateLimited: 'placeholderCooling',
} as const

export type ComposerHintTranslator = (key: string, params?: Record<string, string | number>) => string

interface ComposerHintMatch {
  key: string
  params?: Record<string, string | number>
}

function composerHintMatch(
  snap: LiveSnapshot,
  active: boolean,
): ComposerHintMatch | null {
  if (!active || !snap.loaded) return null
  if (snap.status === 'signed-out') return { key: HINT_KEYS.signedOut }
  if (snap.status === 'expired') return { key: HINT_KEYS.expired }
  if (snap.queue !== null) return { key: HINT_KEYS.queued, params: { position: snap.queue.position } }
  if (snap.rateLimitWaitSeconds !== null && snap.rateLimitWaitSeconds > 0) {
    return { key: HINT_KEYS.rateLimited, params: { seconds: snap.rateLimitWaitSeconds } }
  }
  return null
}

/**
 * 为当前会话选一条提示文案；没有可说的返回 null。
 * @param t - 插件 locale 的翻译函数。
 */
export function pickComposerHint(
  t: ComposerHintTranslator,
  snap: LiveSnapshot = liveSnapshot(),
  active: boolean = liveActiveProvider(),
): string | null {
  const matched = composerHintMatch(snap, active)
  return matched === null ? null : t(matched.key, matched.params)
}

function sameMatch(a: ComposerHintMatch | null, b: ComposerHintMatch | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return a.key === b.key
}

/**
 * 把实时提示接到宿主链槽的注册生命周期上。
 *
 * SlotCore.register/dispose 会递增槽位版本并通知 SlotOutlet；即使当前 select
 * decline、组件尚未挂载，下一次提示出现也能触发重选。先注册新条目再拆旧条目，
 * 注册失败时保留上一份可用状态，宿主通知会在同一微任务里合并。
 */
export function registerLiveComposerHint(
  register: (select: () => ComposerHintMatch | null) => () => void,
): () => void {
  let matched: ComposerHintMatch | null | undefined
  let disposeEntry: (() => void) | undefined
  const sync = (): void => {
    const next = composerHintMatch(liveSnapshot(), liveActiveProvider())
    if (matched !== undefined && sameMatch(matched, next)) return
    const nextDispose = register(() => next)
    const previousDispose = disposeEntry
    disposeEntry = nextDispose
    matched = next
    previousDispose?.()
  }
  sync()
  const unsubscribe = subscribeLive(sync)
  return () => {
    unsubscribe()
    disposeEntry?.()
    disposeEntry = undefined
  }
}

export interface CodeArtsComposerHintProps {
  /** 链槽位选举结果；由组件用当前 locale 翻译，切换语言不会留下旧文案。 */
  matched: ComposerHintMatch
  t: ComposerHintTranslator
}

export function CodeArtsComposerHint({ matched, t }: CodeArtsComposerHintProps): ReactElement {
  const snapshot = useSyncExternalStore(subscribeLive, liveSnapshot)
  const latest = composerHintMatch(snapshot, liveActiveProvider())
  const current = latest?.key === matched.key ? latest : matched
  return <span>{t(current.key, current.params)}</span>
}
