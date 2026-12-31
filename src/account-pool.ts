/**
 * 账号池：把多个 CodeArts 账号编成一个可轮转的池。
 *
 * 为什么要多账号：上游对**每个账号**只允许 3 个并发会话，每个会话占满约 52 秒
 * 才释放，而且**中途打断并不减免**这个占用（实测：只跑 98ms 就中止的请求同样
 * 占满一个名额 52 秒）。单账号下「打断 → 立刻重问」必然要等；多一个账号就多
 * 一份配额，请求可以直接换号，不用等。
 *
 * 结构参照 codearts2api（Go）的 `internal/pool`，但只取本项目用得到的那部分：
 * 每账号的槽位计数、健康/冷却状态、以及选号。保活心跳、签到、积分一律不搬。
 *
 * @module dsh-codearts/account-pool
 */

/** 单账号默认并发上限。上游给 3 个会话，留 1 个给 CodeArts 网页端。 */
export const DEFAULT_MAX_CONCURRENT = 2

/**
 * 撞到上游并发上限后，多久内优先不选这个账号。
 *
 * 这不是冷却：账号本身没坏，只是它的会话槽位暂时满了（约 52 秒才释放）。
 * 所以只是一个「倾向」——池里还有别的账号就先换一个；全都这样时照样会选它，
 * 因为排队等它总比直接失败强。
 *
 * 这里只是**默认值**：每个号的真实释放时长不一样（52 秒是实测均值，不是常数），
 * 一旦量到过就不再用它 —— 见 `noteCapRelease` 与 `capHintFor`。以前固定 30 秒比
 * 实测短 20 多秒，窗口一过这个号又变成优先候选，于是白打一次上游、再记一次 cap，
 * 而每次 cap 又把窗口重置成同样的 30 秒，永远学不到真实时长。
 */
export const CAPPED_HINT_MS = 30_000
/** 实测样本的下界：比这还短说明量的不是槽位释放（比如立刻就成功了）。 */
const CAP_SAMPLE_MIN_MS = 5_000
/**
 * 实测样本的上界：比这还长说明样本不来自「同一请求内排队等槽位」。
 * 脏样本（用户隔几分钟才再问一次）会把避让窗口拉到几分钟，卡片会长时间显示「避让中」，
 * 比固定 30 秒更糟 —— 所以宁可丢掉。
 */
const CAP_SAMPLE_MAX_MS = 120_000
/** 参与中位数的最近样本数。 */
const CAP_SAMPLE_KEEP = 5

/** 连续出错多少次后短时冷却。 */
export const ERROR_THRESHOLD = 3

/** 睡到解冻时刻后再多醒一点，防止定时器抖动导致醒来时 `coolUntil` 还差几毫秒。 */
const COOLDOWN_WAKE_EPSILON_MS = 250

export interface AccountRuntime {
  id: string
  /** 我们这边正在飞的请求数。 */
  activeConcurrent: number
  maxConcurrent: number
  /** 冷却截止时间（epoch ms）；0 表示没在冷却。 */
  coolUntil: number
  /** 与 coolUntil 相同且仅来自网关/软限流时存在；其他冷却不显示限流提示。 */
  rateLimitUntil?: number
  /** 撞上游并发上限后的「优先避开」截止时间。 */
  cappedUntil: number
  /** 最近一次撞上限的时刻（0 = 没有待量的样本），用来在排队成功后量出释放时长。 */
  lastCapAt: number
  /** 实测到的槽位释放时长样本（毫秒，最近 `CAP_SAMPLE_KEEP` 个）。 */
  capSamples: number[]
  disabled: boolean
  lastError?: string
  /** 上次被选中的时间，用于「最久未用优先」。 */
  lastUsed: number
  errorCount: number
}

export interface PoolOptions {
  maxConcurrent?: number
  /** 可注入的时钟，便于测试。 */
  now?: () => number
}

/**
 * 这个号的「优先避开」窗口：量到过就用实测中位数，没量过用默认提示。
 *
 * 取中位数而不是均值：一次被打断的请求可能让某个样本偏长，中位数不会被单点带跑。
 */
function capHintFor(account: AccountRuntime): number {
  const samples = account.capSamples
  if (samples.length === 0) return CAPPED_HINT_MS
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? CAPPED_HINT_MS)
    : Math.round(((sorted[mid - 1] ?? CAPPED_HINT_MS) + (sorted[mid] ?? CAPPED_HINT_MS)) / 2)
}

export class CodeArtsAccountPool {
  private readonly accounts = new Map<string, AccountRuntime>()
  /** 用户手动暂停的账号：运行时状态留着（卡片还看得见槽位），但不参与轮转。 */
  private readonly paused = new Set<string>()
  /** 用户置顶的账号：选号时排在最前面，不再按「最久未用」轮它。 */
  private readonly preferred = new Set<string>()
  private maxConcurrent: number
  /**
   * 按账号的上限覆盖（账号 id → 并发数，issue #16 后续）。
   *
   * 上游配额按账号算：一个号可能个人档（3 个会话）、另一个企业档（5 个）。
   * 没有覆盖的号用 `maxConcurrent` 这个默认值。
   */
  private accountCaps = new Map<string, number>()
  private readonly now: () => number
  /** 等槽位的唤醒器：槽位释放 / 池里新增账号 / 账号复活时逐个唤醒。 */
  private readonly waiters = new Set<() => void>()

  constructor(ids: readonly string[], options: PoolOptions = {}) {
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT
    this.now = options.now ?? (() => Date.now())
    this.sync(ids)
  }

  /** 让池与账号文档对齐：新增的进来，删掉的出去。已有账号的运行时状态保留。 */
  sync(ids: readonly string[]): void {
    const wanted = new Set(ids)
    const before = this.accounts.size
    for (const id of [...this.accounts.keys()]) {
      if (!wanted.has(id)) {
        this.accounts.delete(id)
        this.accountCaps.delete(id)
      }
    }
    for (const id of ids) {
      if (this.accounts.has(id)) continue
      this.accounts.set(id, {
        id,
        activeConcurrent: 0,
        maxConcurrent: this.accountCaps.get(id) ?? this.maxConcurrent,
        coolUntil: 0,
        cappedUntil: 0,
        lastCapAt: 0,
        capSamples: [],
        disabled: false,
        lastUsed: 0,
        errorCount: 0,
      })
    }
    // 新增的号自带空槽位：正在等槽位的请求应该立刻醒过来。
    if (this.accounts.size !== before) this.notifyWaiters()
  }

  /**
   * 调整「没有单独设置」的号的默认上限（issue #16）。
   *
   * 直接改运行时对象而不重建池：冷却、避让窗口、槽位计数都是本进程里学出来的，
   * 重建会把它们全丢掉。调大时要唤醒等槽位的请求，否则它们会睡到下一次释放。
   * 单独设过上限的号不动。
   */
  setMaxConcurrent(value: number): void {
    if (!Number.isFinite(value)) return
    const next = Math.max(1, Math.floor(value))
    if (next === this.maxConcurrent) return
    this.maxConcurrent = next
    this.applyCaps()
    this.notifyWaiters()
  }

  /**
   * 一次性替换「按账号覆盖」表（设置变更时从配置整表灌进来）。
   *
   * 表里没有的号退回默认上限；和 `setMaxConcurrent` 一样保持运行时状态不动。
   */
  setAccountCaps(caps: Readonly<Record<string, number>>): void {
    const next = new Map<string, number>()
    for (const [id, value] of Object.entries(caps)) {
      const key = id.trim()
      if (key === '' || !Number.isFinite(value)) continue
      next.set(key, Math.max(1, Math.floor(value)))
    }
    this.accountCaps = next
    this.applyCaps()
    this.notifyWaiters()
  }

  /** 单个账号设/清上限（`null` = 回到默认）。卡片上每张账号卡各有一枚加减器。 */
  setAccountCap(id: string, value: number | null): void {
    const key = id.trim()
    if (key === '') return
    if (value === null) this.accountCaps.delete(key)
    else if (Number.isFinite(value)) this.accountCaps.set(key, Math.max(1, Math.floor(value)))
    else return
    this.applyCaps()
    this.notifyWaiters()
  }

  /** 当前按账号覆盖表的副本（状态接口给卡片按号显示）。 */
  accountCapOverrides(): Record<string, number> {
    return Object.fromEntries(this.accountCaps)
  }

  private applyCaps(): void {
    for (const account of this.accounts.values()) {
      account.maxConcurrent = this.accountCaps.get(account.id) ?? this.maxConcurrent
    }
  }

  list(): AccountRuntime[] {
    return [...this.accounts.values()]
  }

  get(id: string): AccountRuntime | undefined {
    return this.accounts.get(id)
  }

  /** 账号本身可用（没被禁用、不在冷却中）。 */
  healthy(id: string): boolean {
    const account = this.accounts.get(id)
    if (account === undefined) return false
    return !account.disabled && this.now() >= account.coolUntil
  }

  /** 现在就能接活的账号（健康 + 未暂停 + 本地还有空槽位），置顶的优先，其余按「最久未用」。 */
  private available(exclude: ReadonlySet<string>): AccountRuntime[] {
    const now = this.now()
    return this.list()
      .filter(a => !a.disabled && !this.paused.has(a.id) && now >= a.coolUntil && !exclude.has(a.id) && a.activeConcurrent < a.maxConcurrent)
      .sort((a, b) => {
        const pinned = Number(this.preferred.has(b.id)) - Number(this.preferred.has(a.id))
        return pinned !== 0 ? pinned : a.lastUsed - b.lastUsed
      })
  }

  /** 设置暂停集合（账号 id）。与账号文档同步时调用。 */
  setPaused(ids: readonly string[]): void {
    this.paused.clear()
    for (const id of ids) this.paused.add(id)
    // 取消暂停可能正好给了等槽位的请求一个可用账号。
    this.notifyWaiters()
  }

  /** 当前被用户暂停的账号 id（报错文案要把「暂停」与「槽位满」分开说）。 */
  pausedIds(): string[] {
    return [...this.paused]
  }

  /** 设置置顶集合（账号 id）。置顶只在「同时可用」时改变先后，不会绕过冷却/上限。 */
  setPreferred(ids: readonly string[]): void {
    this.preferred.clear()
    for (const id of ids) this.preferred.add(id)
  }

  /**
   * 选一个账号。
   *
   * 优先挑没人撞上限的（`cappedUntil` 已过的）；如果全都撞了，就退回其中任意
   * 一个 —— 排它的队总比直接失败强。都没得选（全禁用/全在冷却）时返回 undefined。
   */
  pick(exclude: ReadonlySet<string> = new Set()): string | undefined {
    const candidates = this.available(exclude)
    if (candidates.length === 0) return undefined
    const now = this.now()
    const notCapped = candidates.filter(a => now >= a.cappedUntil)
    return (notCapped.length > 0 ? notCapped[0] : candidates[0]).id
  }

  /** 占一个本地槽位。占用失败（已满/不存在）返回 false。 */
  acquire(id: string): boolean {
    const account = this.accounts.get(id)
    if (account === undefined) return false
    if (account.activeConcurrent >= account.maxConcurrent) return false
    account.activeConcurrent += 1
    account.lastUsed = this.now()
    return true
  }

  /** 释放槽位；重复释放不会把计数压到负数。 */
  release(id: string): void {
    const account = this.accounts.get(id)
    if (account === undefined) return
    if (account.activeConcurrent > 0) account.activeConcurrent -= 1
    this.notifyWaiters()
  }

  private notifyWaiters(): void {
    // 逐个 try：一个唤醒器抛错不该让别的等待者错过这次释放。
    for (const waiter of [...this.waiters]) {
      try {
        waiter()
      } catch {
        // 等待器自己负责兜底；这里只保证通知链不断。
      }
    }
  }

  /** 现在是否有一个真正能接活的空槽位（禁用/暂停/冷却中的号不算）。 */
  hasFreeSlot(): boolean {
    const now = this.now()
    return this.list().some(a => !a.disabled && !this.paused.has(a.id) && now >= a.coolUntil && a.activeConcurrent < a.maxConcurrent)
  }

  /**
   * 有没有「健康、但本地槽位被占满」的号。
   *
   * 只有这一种情况值得等一会儿：禁用要重新登录、暂停是用户自己停的、冷却有明确
   * 截止时间 —— 等它们都不会在预算内自己好。
   */
  hasBusyWaitable(): boolean {
    const now = this.now()
    return this.list().some(a => !a.disabled && !this.paused.has(a.id) && now >= a.coolUntil && a.activeConcurrent >= a.maxConcurrent)
  }

  /**
   * 等一个本地槽位空出来，最多 `maxWaitMs`。
   *
   * 返回 true = 等到了；false = 超时、被中止，或者池里根本没有「等一会儿就会空」的号。
   * issue #8：本地槽位满以前是立刻回 429「没有可用账号」，并发场景下（一次派 5 个
   * subagent）必然误伤；现在与上游排队对齐 —— 先短时等待，等不到再报错。
   */
  waitForFreeSlot(maxWaitMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.hasFreeSlot()) return Promise.resolve(true)
    if (!this.hasBusyWaitable() || maxWaitMs <= 0) return Promise.resolve(false)
    if (signal?.aborted === true) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        this.waiters.delete(check)
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const check = (): void => {
        if (this.hasFreeSlot()) finish(true)
      }
      const onAbort = (): void => finish(false)
      const timer = setTimeout(() => finish(false), maxWaitMs)
      timer.unref?.()
      this.waiters.add(check)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * 最近一个冷却账号的解冻时刻（epoch ms）；没有冷却中的号返回 undefined。
   *
   * 与「槽位满」不同：解冻时刻是池子自己记的倒计时，精确已知 —— 值得内联等到
   * 那一刻再发，而不是立刻回 429 让宿主在冷却窗里盲退避（issue #22）。禁用/暂停
   * 的号不会自己恢复，不参与。
   */
  earliestCooldownEnd(): number | undefined {
    const now = this.now()
    let soonest: number | undefined
    for (const account of this.accounts.values()) {
      if (account.disabled || this.paused.has(account.id) || account.coolUntil <= now) continue
      if (soonest === undefined || account.coolUntil < soonest) soonest = account.coolUntil
    }
    return soonest
  }

  /**
   * 所有可参与轮转的账号都在冷却时，返回最近一个账号的绝对解冻时刻。
   *
   * capped 只是选号偏好，`pick()` 在没有更优候选时仍会选中它；健康但本地槽位
   * 占满的账号也不是上游冷却。这两种情况都不能冒充「全账号限流」。禁用和暂停
   * 的账号不会自行恢复，直接排除；排除后没有候选时同样返回 undefined。
   */
  upstreamRateLimitRetryAt(): number | undefined {
    const now = this.now()
    let soonest: number | undefined
    for (const account of this.accounts.values()) {
      if (account.disabled || this.paused.has(account.id)) continue
      if (account.coolUntil <= now || account.rateLimitUntil !== account.coolUntil) return undefined
      if (soonest === undefined || account.coolUntil < soonest) soonest = account.coolUntil
    }
    return soonest
  }

  /**
   * 睡到最近一个冷却账号解冻，最多 `maxWaitMs`。
   *
   * 返回 true = 已经醒了（可能刚好到解冻时刻）；false = 没有冷却中的号、预算不够
   * 或等待被中止。调用方醒后要重新走一遍选号：解冻的号可能又发了新请求。
   */
  waitForCooldownEnd(maxWaitMs: number, signal?: AbortSignal): Promise<boolean> {
    const thawAt = this.earliestCooldownEnd()
    if (thawAt === undefined || maxWaitMs <= 0) return Promise.resolve(false)
    if (signal?.aborted === true) return Promise.resolve(false)
    const waitMs = Math.min(maxWaitMs, Math.max(0, thawAt - this.now()))
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = (): void => finish(false)
      const timer = setTimeout(() => finish(true), waitMs + COOLDOWN_WAKE_EPSILON_MS)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * 撞到上游并发上限。
   *
   * **不冷却账号** —— 账号没坏，只是会话槽位暂时满了（约 52 秒释放）。冷却会
   * 让它在一分钟内彻底不可用，反而把后续请求也一起误伤（Go 参考里也是这么
   * 处理的）。这里只记一个「优先避开」的提示，好让并发的请求先去用别的账号。
   */
  noteConcurrencyCap(id: string): void {
    const account = this.accounts.get(id)
    if (account === undefined) return
    account.lastCapAt = this.now()
    account.cappedUntil = this.now() + capHintFor(account)
  }

  /**
   * 撞过上限、又在**同一个请求里**排队等到成功 —— 这就是这个号槽位释放的实测时长。
   *
   * 只在兜底排队那条路上调用：主循环里普通成功不能当样本，那样量到的是「用户下一次
   * 提问隔了多久」（常常是几分钟），窗口会被拉到几分钟，比固定 30 秒更糟。
   */
  noteCapRelease(id: string): void {
    const account = this.accounts.get(id)
    if (account === undefined) return
    const cappedAt = account.lastCapAt
    account.lastCapAt = 0
    if (cappedAt === 0) return
    const sample = this.now() - cappedAt
    if (sample < CAP_SAMPLE_MIN_MS || sample > CAP_SAMPLE_MAX_MS) return
    account.capSamples.push(sample)
    if (account.capSamples.length > CAP_SAMPLE_KEEP) account.capSamples.shift()
  }

  /** 凭据失效等硬错误：直接停用，等用户重新登录。 */
  disable(id: string, reason: string): void {
    const account = this.accounts.get(id)
    if (account === undefined) return
    account.disabled = true
    account.lastError = reason
  }

  /**
   * 用户重新登录（凭据已换新）后调用：把账号从禁用/冷却里捞出来。
   *
   * `sync()` 只对齐成员、特意保留运行时状态（account-pool 不读凭据文档），所以
   * 「同一账号重新登录」不会自动清掉 disabled —— 以前只能靠重启（见 issue #1）。
   * 登录成功的语义就是「这个号现在该能用了」，由登录路径显式调这里复位。
   */
  revive(id: string): void {
    const account = this.accounts.get(id)
    if (account === undefined) return
    account.disabled = false
    account.coolUntil = 0
    delete account.rateLimitUntil
    account.cappedUntil = 0
    account.lastCapAt = 0
    account.errorCount = 0
    account.lastError = undefined
    this.notifyWaiters()
  }

  /** 上游错误冷却；只有明确的网关/软限流才给输入框显示限流倒计时。 */
  cooldown(id: string, ms: number, reason: string, kind: 'rate' | 'other' = 'other'): void {
    const account = this.accounts.get(id)
    if (account === undefined) return
    account.coolUntil = this.now() + ms
    if (kind === 'rate') account.rateLimitUntil = account.coolUntil
    else delete account.rateLimitUntil
    account.lastError = reason
  }

  /** 累计错误；达到阈值就冷却。 */
  noteError(id: string, threshold: number, cooldownMs: number, reason: string): void {
    const account = this.accounts.get(id)
    if (account === undefined) return
    account.errorCount += 1
    account.lastError = reason
    if (threshold > 0 && account.errorCount >= threshold) {
      account.coolUntil = this.now() + cooldownMs
      delete account.rateLimitUntil
    }
  }

  /** 一次成功：清掉错误计数与冷却。 */
  noteSuccess(id: string): void {
    const account = this.accounts.get(id)
    if (account === undefined) return
    account.errorCount = 0
    account.coolUntil = 0
    delete account.rateLimitUntil
    account.lastError = undefined
    // 成功本身就是「这个号的槽位空了」的铁证：避让提示继续留着，卡片会把这个刚跑通的号
    // 显示成「避让中」（web-status 那句 avoiding it for ~Ns），纯属假状态。
    account.cappedUntil = 0
    account.lastCapAt = 0
  }

  /** 有没有任何账号可用（含被撞上限提示的）。 */
  hasUsable(): boolean {
    const now = this.now()
    return this.list().some(a => !a.disabled && now >= a.coolUntil)
  }
}
