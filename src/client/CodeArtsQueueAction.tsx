/**
 * 用户消息操作行里的 CodeArts 排队标识（`conversation.chat.user-actions`）。
 *
 * 0.3.0 允许插件在「已开始的轮次」的用户消息操作行里追加条目。这里只在
 * 上游真的有排队时出现一枚小号按钮：「CodeArts 排队第 N 位」。点一下打开
 * 设置里的 CodeArts 页（各账号剩余积分明细就在那里），不改变会话内容。
 *
 * 没有排队时不渲染 —— 操作行保持宿主原样，不占宽。
 *
 * @module dsh-codearts/client/CodeArtsQueueAction
 */

import { useSyncExternalStore, type ReactElement } from 'react'
import { liveSnapshot, subscribeLive } from './live-store.ts'
import styles from './CodeArtsLive.module.css'

export interface CodeArtsQueueActionProps {
  /** locale 翻译函数（插件自己的 namespace）。 */
  t: (key: string, params?: Record<string, unknown>) => string
  /** 打开「设置 → CodeArts」；打不开时返回 false。 */
  onOpenSettings?: () => boolean
}

export function CodeArtsQueueAction({ t, onOpenSettings }: CodeArtsQueueActionProps): ReactElement | null {
  const snap = useSyncExternalStore(subscribeLive, liveSnapshot, liveSnapshot)
  if (snap.queue === null) return null
  return (
    <button
      type="button"
      className={styles.chip}
      title={t('userActionQueueTitle')}
      onClick={() => {
        onOpenSettings?.()
      }}
    >
      {t('userActionQueue', { position: snap.queue.position })}
    </button>
  )
}
