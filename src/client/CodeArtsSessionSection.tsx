/**
 * 会话状态面板里的 CodeArts 分节。
 *
 * 0.3.0 新增的会话状态面板把「环境、子智能体、后台任务」等领域信息聚在一起；
 * 插件的账号池/积分/排队本来就只在设置卡片里，会话中完全看不到。这一节把
 * `/api/codearts/status` 与 `/api/codearts/queue` 的结果摊成几行：
 *
 * - 排队中：一行「排队中 · 第 N 位（共 L）」；
 * - 每个账号一行：状态点 + 名称 + 剩余积分；
 * - 没有任何可展示内容时渲染 null —— 面板会连标题一起收掉。
 *
 * 数据来自共享的 live-store，不在这里自己轮询。
 *
 * @module dsh-codearts/client/CodeArtsSessionSection
 */

import { useSyncExternalStore, type ReactElement } from 'react'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { liveSnapshot, subscribeLive } from './live-store.ts'
import styles from './CodeArtsLive.module.css'

export interface CodeArtsSessionSectionProps {
  /** locale 翻译函数（插件自己的 namespace）。 */
  t: (key: string, params?: Record<string, unknown>) => string
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(Math.round(value))
}

export function CodeArtsSessionSection({ t }: CodeArtsSessionSectionProps): ReactElement | null {
  const snap = useSyncExternalStore(subscribeLive, liveSnapshot, liveSnapshot)
  if (!snap.loaded) return null

  const rows: ReactElement[] = []
  if (snap.queue !== null) {
    rows.push(
      <div className={styles.row} key="queue">
        <StateDot state="ongoing" />
        <span className={styles.name}>
          {t('panelQueue', { position: snap.queue.position, length: snap.queue.length })}
        </span>
      </div>,
    )
  }

  if (snap.accounts.length === 0) {
    if (snap.status === 'signed-out' || snap.status === 'expired') {
      rows.push(
        <div className={styles.row} key="signed-out">
          <StateDot state="warning" />
          <span className={styles.name}>
            {snap.status === 'expired' ? t('panelExpired') : t('panelSignedOut')}
          </span>
        </div>,
      )
    }
  } else {
    for (const account of snap.accounts) {
      rows.push(
        <div className={styles.row} key={account.id}>
          <StateDot state={account.remain === null || account.remain < 1 ? 'warning' : 'done'} />
          <span className={styles.name}>{account.name}</span>
          <span className={styles.meta}>
            {account.remain === null ? t('panelCreditsUnknown') : t('panelCredits', { n: formatNumber(account.remain) })}
          </span>
        </div>,
      )
    }
  }

  if (rows.length === 0) return null
  return <div className={styles.rows}>{rows}</div>
}
