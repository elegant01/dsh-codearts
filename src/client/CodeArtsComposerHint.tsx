/**
 * 输入框空白时的行内提示（`conversation.input.placeholder` 链槽位）。
 *
 * 宿主只在编辑器为空、且没有可显示的草稿时画这行字。链槽位的选举由 `select`
 * 决定：没话说就返回 null，宿主回落到自己的默认提示；有话说才接管。
 *
 * 这里只说两种 codearts 特有的状态，避免抢宿主的默认文案：
 * - 未登录 / 登录过期：用户下一次发送必然失败，先在输入框里告诉他；
 * - 上游排队：请求已经发出、正在等开流，提示「排队第 N 位」比一直空转好。
 *
 * `select` 是普通函数（不是 hook），读共享 store 的快照；provider 切换与状态
 * 变化都会让宿主重新渲染输入框，届时重新选举。
 *
 * @module dsh-codearts/client/CodeArtsComposerHint
 */

import type { ReactElement } from 'react'
import { liveActiveProvider, liveSnapshot, type LiveSnapshot } from './live-store.ts'

const HINT_KEYS = {
  signedOut: 'placeholderSignedOut',
  expired: 'placeholderExpired',
  queued: 'placeholderQueued',
  rateLimited: 'placeholderCooling',
} as const

/**
 * 为当前会话选一条提示文案；没有可说的返回 null。
 * @param t - 插件 locale 的翻译函数。
 * @param snap - 实时状态快照；默认取共享 store（便于单测注入）。
 * @param active - 当前会话 provider 是否 codearts；默认取共享 store。
 */
export function pickComposerHint(
  t: (key: string, params?: Record<string, string | number>) => string,
  snap: LiveSnapshot = liveSnapshot(),
  active: boolean = liveActiveProvider(),
): string | null {
  if (!active) return null
  if (!snap.loaded) return null
  if (snap.status === 'signed-out') return t(HINT_KEYS.signedOut)
  if (snap.status === 'expired') return t(HINT_KEYS.expired)
  if (snap.queue !== null) return t(HINT_KEYS.queued, { position: snap.queue.position })
  if (snap.rateLimitWaitSeconds !== null) return t(HINT_KEYS.rateLimited, { seconds: snap.rateLimitWaitSeconds })
  return null
}

export interface CodeArtsComposerHintProps {
  /** 链槽位选举结果（`select` 的返回值）。 */
  matched: string
}

export function CodeArtsComposerHint({ matched }: CodeArtsComposerHintProps): ReactElement {
  return <span>{matched}</span>
}
