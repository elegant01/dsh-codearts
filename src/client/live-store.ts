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
/** 限流倒计时只改浏览器里的派生秒数，不额外请求状态接口。 */
const RATE_LIMIT_TICK_MS = 1_000
const MAX_POLL_INTERVAL_MS = 5 * 60_000

type PollResult = 'ok' | 'backoff'

/** 仅对可信门 403 退避；普通失败仍按原周期重试。 */
export function startPolling(task: () => Promise<PollResult>, intervalMs: number): () => void {
  let stopped = false
  let failures = 0
  let timer: number | undefined
  const run = async (): Promise<void> => {
    if (stopped) return
    const result = await task()
    if (stopped) return
    failures = result === 'backoff' ? failures + 1 : 0
    const delay = failures === 0 ? intervalMs : Math.min(intervalMs * 2 ** failures, MAX_POLL_INTERVAL_MS)
    timer = window.setTimeout(() => void run(), delay)
  }
  void run()
  return () => {
    stopped = true
    if (timer !== undefined) window.clearTimeout(timer)
  }
}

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
  /** 全账号上游冷却的最近绝对恢复时刻（epoch ms）；没有限流提示时为 null。 */
  rateLimitRetryAt: number | null
  /** 由绝对恢复时刻和当前时间现算的剩余秒数；到期或不可提示时为 null。 */
  rateLimitWaitSeconds: number | null
}

const EMPTY: LiveSnapshot = {
  loaded: false,
  status: 'unknown',
  accounts: [],
  queue: null,
  rateLimitRetryAt: null,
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
  if (activeProvider === active) return
  activeProvider = active
  notify()
}

export function liveActiveProvider(): boolean {
  return activeProvider
}

function publish(patch: Partial<LiveSnapshot>): void {
  const next: LiveSnapshot = { ...snapshot, ...patch }
  if (
    next.loaded === snapshot.loaded
    && next.status === snapshot.status
    && next.queue === snapshot.queue
    && next.rateLimitRetryAt === snapshot.rateLimitRetryAt
    && next.rateLimitWaitSeconds === snapshot.rateLimitWaitSeconds
    && sameAccounts(next.accounts, snapshot.accounts)
  ) return
  snapshot = next
  notify()
}

function notify(): void {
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

/** 每次都从绝对截止时刻重算，不用上一秒的显示值递减，避免定时器漂移累积。 */
export function rateLimitSecondsAt(retryAt: number | null, now = Date.now()): number | null {
  if (retryAt === null || !Number.isFinite(retryAt)) return null
  const seconds = Math.ceil((retryAt - now) / 1000)
  return seconds > 0 ? seconds : null
}

function clearRateLimit(): void {
  publish({ rateLimitRetryAt: null, rateLimitWaitSeconds: null })
}

async function loadStatus(): Promise<PollResult> {
  try {
    const res = await fetch(STATUS_PATH)
    if (res.status === 403) {
      clearRateLimit()
      return 'backoff'
    }
    if (!res.ok) {
      clearRateLimit()
      return 'ok'
    }
    const data = await res.json() as CodeArtsWebStatus
    const retryAt = typeof data.rateLimitRetryAt === 'number' && Number.isFinite(data.rateLimitRetryAt)
      ? data.rateLimitRetryAt
      : null
    publish({
      loaded: true,
      status: data.status,
      accounts: rowsOf(data),
      rateLimitRetryAt: retryAt,
      rateLimitWaitSeconds: rateLimitSecondsAt(retryAt),
    })
  } catch {
    // 登录/积分等旧快照仍可保留；有时效的限流提示不能在一次失败后永久挂着。
    clearRateLimit()
  }
  return 'ok'
}

async function loadQueue(): Promise<PollResult> {
  try {
    const res = await fetch(QUEUE_PATH)
    if (res.status === 403) {
      publish({ queue: null })
      return 'backoff'
    }
    if (!res.ok) {
      publish({ queue: null })
      return 'ok'
    }
    const data = await res.json() as { queue?: readonly LiveQueue[] }
    publish({ queue: data.queue?.[0] ?? null })
  } catch {
    // 同上：一次失败不清队列，等下一次轮询。
  }
  return 'ok'
}

/**
 * 启动共享轮询。返回停止函数，由客户端插件放进 `ctx.effect`。
 */
export function startLive(): () => void {
  const stopStatus = startPolling(loadStatus, STATUS_INTERVAL_MS)
  const stopQueue = startPolling(loadQueue, QUEUE_INTERVAL_MS)
  const rateLimitTimer = window.setInterval(() => {
    const retryAt = snapshot.rateLimitRetryAt
    const seconds = rateLimitSecondsAt(retryAt)
    publish({
      rateLimitRetryAt: seconds === null ? null : retryAt,
      rateLimitWaitSeconds: seconds,
    })
  }, RATE_LIMIT_TICK_MS)
  return () => {
    stopStatus()
    stopQueue()
    window.clearInterval(rateLimitTimer)
  }
}
