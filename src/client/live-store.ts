/**
 * 浏览器侧共享的 CodeArts 实时状态。
 *
 * 0.3.0 宿主把「会话状态面板」「输入框行内提示」「用户消息操作」都开放成了公共
 * 槽位，这几处要回答同一个问题：当前账号有没有登录、积分还剩多少、是不是在排队。
 * 数据源就是插件自己的两条本机路由（`/api/codearts/status` 与 `/api/codearts/queue`）：
 *
 * - `/status` 有服务端 TTL 缓存，60 秒轮询即可（与底部积分条同一节奏）；
 * - `/queue` 读的是 shim 里缓存的排队位置，不额外打上游，5 秒轮询。
 *
 * 多个槽位共用这一份轮询，避免每个组件各开一条定时器。轮询由客户端插件在 apply
 * 里启动、卸载时停掉；组件只订阅。
 *
 * `activeProvider` 记录当前会话选中的 provider 是不是 codearts：输入框提示和
 * 用户消息标识只在 codearts 下出现，别家 provider 下不能抢宿主的默认文案。
 * 这份判断来自底部积分条（它本来就在读 `modelSelection`），由它写进来。
 *
 * @module dsh-codearts/client/live-store
 */

import type { CodeArtsWebStatus } from '../web-status.ts'

const STATUS_PATH = '/api/codearts/status'
const QUEUE_PATH = '/api/codearts/queue'
/** 与底部积分条一致：状态接口有服务端缓存，轮询再快也只是命中缓存。 */
const STATUS_INTERVAL_MS = 60_000
/** 排队位置变得快，又只读本机缓存，5 秒一次足够。 */
const QUEUE_INTERVAL_MS = 5_000

/** 面板/提示用到的账号行。`remain` 为 null 表示这次没拿到积分。 */
export interface LiveAccountRow {
  id: string
  name: string
  remain: number | null
}

/** 排队快照（与 `/api/codearts/queue` 的单项对齐）。 */
export interface LiveQueue {
  model?: string
  position: number
  length: number
}

export interface LiveSnapshot {
  /** 至少成功读到过一次状态接口。 */
  loaded: boolean
  status: 'signed-in' | 'signed-out' | 'expired' | 'unknown'
  accounts: readonly LiveAccountRow[]
  /** 没有排队时为 null。 */
  queue: LiveQueue | null
  /** 所有可用账号都在冷却/封顶时，最近可恢复的剩余秒数；否则 null。 */
  rateLimitWaitSeconds: number | null
}

const EMPTY: LiveSnapshot = {
  loaded: false,
  status: 'unknown',
  accounts: [],
  queue: null,
  rateLimitWaitSeconds: null,
}

let snapshot: LiveSnapshot = EMPTY
const listeners = new Set<() => void>()
let activeProvider = false

export function liveSnapshot(): LiveSnapshot {
  return snapshot
}

export function subscribeLive(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 当前会话的 provider 是不是 codearts；由底部积分条在渲染时写入。 */
export function setLiveActiveProvider(active: boolean): void {
  activeProvider = active
}

export function liveActiveProvider(): boolean {
  return activeProvider
}

/**
 * 从 `/status` 的账号槽位算出「还要等多久才能发下一个请求」。
 *
 * 只要有任何一个可用账号是 `ok`，请求就能落到它上面，不必提示（返回 null）；
 * 全部可用账号都在 `cooling`（软限流冷却）或 `capped`（会话上限）时，取最近能
 * 恢复的那个号的剩余秒数；没有可用账号或没有在等待的号也返回 null。
 */
export function rateLimitSecondsOf(status: CodeArtsWebStatus): number | null {
  const slots = status.usage?.slots ?? []
  const usable = slots.filter(slot => slot.state !== 'disabled')
  if (usable.length === 0) return null
  if (usable.some(slot => slot.state === 'ok')) return null
  const waits = usable
    .map(slot => slot.remainingSeconds)
    .filter((value): value is number => typeof value === 'number' && value > 0)
  if (waits.length === 0) return null
  return Math.min(...waits)
}

function publish(patch: Partial<LiveSnapshot>): void {
  const next: LiveSnapshot = { ...snapshot, ...patch }
  if (
    next.loaded === snapshot.loaded
    && next.status === snapshot.status
    && next.queue === snapshot.queue
    && next.rateLimitWaitSeconds === snapshot.rateLimitWaitSeconds
    && sameAccounts(next.accounts, snapshot.accounts)
  ) return
  snapshot = next
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch (error: unknown) {
      console.error('[dsh-codearts] live-store listener failed:', error)
    }
  }
}

function sameAccounts(a: readonly LiveAccountRow[], b: readonly LiveAccountRow[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].name !== b[i].name || a[i].remain !== b[i].remain) return false
  }
  return true
}

/** 账号名与设置卡片同一套取法：备注 > 用户名 > id。 */
function nameOf(account: { id: string; label?: string; userName?: string }): string {
  return account.label?.trim() || account.userName?.trim() || account.id
}

/**
 * 把 `/status` 压成面板要的账号行。
 *
 * 老后端只有聚合的一份 `credits`，单账号时退回它 —— 与底部积分条的口径一致。
 */
function rowsOf(data: CodeArtsWebStatus): LiveAccountRow[] {
  const byId = new Map((data.creditsByAccount ?? []).map(entry => [entry.id, entry]))
  return (data.accounts ?? []).map(account => {
    const entry = byId.get(account.id)
      ?? (byId.size === 0 && (data.accounts?.length ?? 0) === 1
        ? { id: account.id, credits: data.credits }
        : undefined)
    const remain = entry?.credits?.credits.total.remain
    return {
      id: account.id,
      name: nameOf(account),
      remain: typeof remain === 'number' && Number.isFinite(remain) ? remain : null,
    }
  })
}

async function loadStatus(): Promise<void> {
  try {
    const res = await fetch(STATUS_PATH)
    if (!res.ok) return
    const data = await res.json() as CodeArtsWebStatus
    publish({
      loaded: true,
      status: data.status,
      accounts: rowsOf(data),
      rateLimitWaitSeconds: rateLimitSecondsOf(data),
    })
  } catch {
    // 本机路由暂时打不通（宿主重启中）：保留上一份快照，不清空界面。
  }
}

async function loadQueue(): Promise<void> {
  try {
    const res = await fetch(QUEUE_PATH)
    if (!res.ok) {
      publish({ queue: null })
      return
    }
    const data = await res.json() as { queue?: readonly LiveQueue[] }
    publish({ queue: data.queue?.[0] ?? null })
  } catch {
    // 同上：一次失败不清队列，等下一次轮询。
  }
}

/**
 * 启动共享轮询。返回停止函数，由客户端插件放进 `ctx.effect`。
 */
export function startLive(): () => void {
  let stopped = false
  const tickStatus = (): void => {
    if (stopped) return
    void loadStatus()
  }
  const tickQueue = (): void => {
    if (stopped) return
    void loadQueue()
  }
  tickStatus()
  tickQueue()
  const statusTimer = window.setInterval(tickStatus, STATUS_INTERVAL_MS)
  const queueTimer = window.setInterval(tickQueue, QUEUE_INTERVAL_MS)
  return () => {
    stopped = true
    window.clearInterval(statusTimer)
    window.clearInterval(queueTimer)
  }
}
