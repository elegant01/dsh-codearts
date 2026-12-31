/**
 * 用量账本：把聊天流里的 usage 帧累计成「今天用了多少」。
 *
 * 为什么还要自己记：账号总额度有积分接口了（见 credits.ts，2026-10 从官方 Agent
 * 客户端挖出并实测通过），但**本机经插件发出的请求**仍需自己累计 —— 上游不按
 * 「这台机器」维度给统计。能拿到的真实数据有三样：
 *   1. 每个请求的 token `usage`（上游在流末尾回一帧 `{choices:[],usage:{...}}`）；
 *   2. 插件自己知道的账号会话槽位占用（见 account-pool：每账号 3 个并发会话）；
 *   3. 账号积分/额度（见 credits.ts）。
 *
 * 所以这里累计的是**本机经插件发出的请求**，与卡片上的积分区块互补 —— 一个是本机
 * 级、一个是账号级。官方额度明细在 `codearts.huaweicloud.com/portal/settings/personal-usage`。
 *
 * 落盘在 `$DSH_HOME/.codearts-usage.json`，按天存，保留最近 `RETENTION_DAYS` 天。
 *
 * @module dsh-codearts/usage
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from './auth.ts'

/** 用量账本路径：与账号文档同一层（`$DSH_HOME` 或 `~/.dsh`）。 */
export function codeartsUsagePath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.codearts-usage.json')
}

/** 累计计数。 */
export interface UsageTotals {
  requests: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /**
   * 命中上游 prompt 缓存的输入 token（OpenAI 兼容口径）。
   *
   * 上游若在 usage 帧里带 `prompt_tokens_details.cached_tokens`（也有平铺成
   * `cached_tokens` / `cache_tokens` / `prompt_cache_hit_tokens` 的），这里才可能
   * 是正数；不给就恒为 0。UI 据此决定显不显示「缓存」那一段 —— 不臆造。
   * 它是 `promptTokens` 的**子集**，不是额外的输入量。
   */
  cachedTokens: number
  /**
   * 其中属于「思考」的输出 token（OpenAI 兼容口径：`completion_tokens_details.reasoning_tokens`，
   * 平铺成顶层 `reasoning_tokens` 的也认）。
   *
   * 推理模型（deepseek-v4.1-flash 这类）会把它单列出来，通常照样计费；不单独记就
   * 只能看见一个偏大的「输出」。它是 `completionTokens` 的**子集**，不是额外的输出量。
   * 上游不给就恒为 0。
   */
  reasoningTokens: number
}

/** 一天之内按模型 / 按账号 / 按小时的累计。 */
export interface UsageDay {
  /** 模型 id -> 累计。 */
  models: Record<string, UsageTotals>
  /** 账号 id -> 累计。 */
  accounts: Record<string, UsageTotals>
  /**
   * 钟点（两位本地小时，`00`..`23`）-> 累计。
   *
   * 只用来画「今天按小时」的曲线，所以只保留最近 `HOUR_RETENTION_DAYS` 天
   * （见 {@link CodeArtsUsageTracker.prune}）—— 60 天 × 24 格会把账本撑大一个量级，
   * 而超过两天的逐小时数据没人看。老账本没有这个键，读的时候当空表。
   */
  hours?: Record<string, UsageTotals>
  /**
   * 失败次数，按错误类别（`kind`）累计。键与 shim 的失败出口一一对应。
   *
   * 单独记而不是塞进 {@link UsageTotals}.requests：那里是「真的跑出流」的请求数，
   * 失败率要拿两者相加当分母，混在一起就再也算不出来了。
   */
  failures?: Record<string, number>
  /** 失败次数，按账号累计（只记总数，类别明细在上面的 failures 里）。 */
  failuresByAccount?: Record<string, number>
  /**
   * 首字延迟直方图：`TTFT_BUCKETS_MS` 每档一个计数，多一个溢出档（>30s）。
   *
   * 存桶而不是存原始毫秒：账本要留 60 天，逐请求样本会让文件膨胀两个数量级，
   * 而界面上只显示 P50/P95，桶的精度足够了。
   */
  ttft?: number[]
}

/** 首字延迟分桶的上界（毫秒）；落进最后一档表示「超过 30 秒」。 */
export const TTFT_BUCKETS_MS = [200, 500, 1_000, 2_000, 3_000, 5_000, 8_000, 12_000, 20_000, 30_000] as const

/** 直方图桶数（含溢出档）。 */
export const TTFT_BUCKET_COUNT = TTFT_BUCKETS_MS.length + 1

interface UsageFile {
  version: 1
  days: Record<string, UsageDay>
}

/** 保留多少天（更早的丢掉，文件不会无限长）。 */
export const RETENTION_DAYS = 60

/** 「最近 N 天」热力图里的天数（含今天）。5 周 = 35 天，正好铺满一屏月历的 7 列格子。 */
export const TREND_DAYS = 35

/** 逐小时桶保留几天：今天 + 昨天，够画「今天按小时」和「跟昨天同一时刻比」。 */
export const HOUR_RETENTION_DAYS = 2

/** 上游 usage 帧里我们关心的字段。 */
export interface RawUsage {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  total_tokens?: unknown
  /** OpenAI 兼容的嵌套写法：`prompt_tokens_details: { cached_tokens }`。 */
  prompt_tokens_details?: unknown
  /** 平铺写法，几家兼容层各用各的名字，都认。 */
  cached_tokens?: unknown
  cache_tokens?: unknown
  prompt_cache_hit_tokens?: unknown
  /** 推理模型的嵌套写法：`completion_tokens_details: { reasoning_tokens }`。 */
  completion_tokens_details?: unknown
  /** 平铺的思考 token 别名。 */
  reasoning_tokens?: unknown
}

export interface UsageSnapshot {
  /** 今天的合计。 */
  today: UsageTotals
  /** 账本里所有保留天数的合计。 */
  allTime: UsageTotals
  /** 最近 30 天（含今天）的合计。 */
  last30: UsageTotals
  /** 今天按模型的合计，按 totalTokens 降序。 */
  byModelToday: { id: string; totals: UsageTotals }[]
  /** 今天按账号的合计。 */
  byAccountToday: Record<string, UsageTotals>
  /** 今天的失败次数：总数 + 按错误类别。 */
  failuresToday: { total: number; byKind: Record<string, number> }
  /** 今天按账号的失败次数。 */
  failuresByAccountToday: Record<string, number>
  /**
   * 今天的首字延迟分位（毫秒）。样本为 0 时 p50/p95 缺省。
   *
   * `overflow` 表示 P95 落进了「>30 秒」那一档，前端据此显示「30s+」。
   */
  latencyToday: { samples: number; p50?: number; p95?: number; overflow: boolean }
  /** 账本覆盖的天数（便于「数据从哪天开始」的说明）。 */
  days: number
  /**
   * 最近 {@link TREND_DAYS} 天（含今天，按日期升序）的每日合计；没账目的日子补 0。
   *
   * 补 0 而不是跳过：横轴要固定 7 格，否则「昨天没跑」和「昨天丢了」看不出区别。
   */
  recentDays: { date: string; totals: UsageTotals }[]
  /**
   * 今天 0 点到 23 点的逐小时合计（固定 24 项，还没到的钟点补 0）。
   *
   * 命中率曲线用它 —— 一次长会话把命中率拉低、隔一小时又回来，按天的粒度看不见。
   */
  todayByHour: { hour: number; totals: UsageTotals }[]
  /** 最近一次记账时间（epoch ms）。 */
  lastAt?: number
}

export function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
  }
}

function addTotals(into: UsageTotals, add: Partial<UsageTotals>): void {
  into.requests += add.requests ?? 0
  into.promptTokens += add.promptTokens ?? 0
  into.completionTokens += add.completionTokens ?? 0
  into.totalTokens += add.totalTokens ?? 0
  into.cachedTokens += add.cachedTokens ?? 0
  into.reasoningTokens += add.reasoningTokens ?? 0
}

function mergeTotals(into: UsageTotals, from: UsageTotals): void {
  addTotals(into, from)
}

/** 重复读同一份磁盘账本时保持幂等；内存较新时也不会被旧文件盖回去。 */
function maxTotals(into: UsageTotals, from: UsageTotals): void {
  into.requests = Math.max(into.requests, from.requests)
  into.promptTokens = Math.max(into.promptTokens, from.promptTokens)
  into.completionTokens = Math.max(into.completionTokens, from.completionTokens)
  into.totalTokens = Math.max(into.totalTokens, from.totalTokens)
  into.cachedTokens = Math.max(into.cachedTokens, from.cachedTokens)
  into.reasoningTokens = Math.max(into.reasoningTokens, from.reasoningTokens)
}

function maxStore(a: Record<string, UsageTotals>, b: Record<string, UsageTotals>): Record<string, UsageTotals> {
  const out: Record<string, UsageTotals> = {}
  for (const [key, totals] of Object.entries(a)) out[key] = { ...totals }
  for (const [key, totals] of Object.entries(b)) {
    const current = out[key]
    if (current === undefined) out[key] = { ...totals }
    else maxTotals(current, totals)
  }
  return out
}

function maxCounts(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = { ...a }
  for (const [key, count] of Object.entries(b)) out[key] = Math.max(out[key] ?? 0, count)
  return out
}

function mergeDayMax(a: UsageDay, b: UsageDay): UsageDay {
  const merged: UsageDay = { models: maxStore(a.models, b.models), accounts: maxStore(a.accounts, b.accounts) }
  if (a.hours !== undefined || b.hours !== undefined) merged.hours = maxStore(a.hours ?? {}, b.hours ?? {})
  if (a.failures !== undefined || b.failures !== undefined) merged.failures = maxCounts(a.failures ?? {}, b.failures ?? {})
  if (a.failuresByAccount !== undefined || b.failuresByAccount !== undefined) {
    merged.failuresByAccount = maxCounts(a.failuresByAccount ?? {}, b.failuresByAccount ?? {})
  }
  if (a.ttft !== undefined || b.ttft !== undefined) {
    const left = a.ttft ?? []
    const right = b.ttft ?? []
    merged.ttft = Array.from(
      { length: Math.max(left.length, right.length, TTFT_BUCKET_COUNT) },
      (_, index) => Math.max(left[index] ?? 0, right[index] ?? 0),
    )
  }
  return merged
}

function addStore(a: Record<string, UsageTotals>, b: Record<string, UsageTotals>): Record<string, UsageTotals> {
  const out: Record<string, UsageTotals> = {}
  for (const [key, totals] of Object.entries(a)) out[key] = { ...totals }
  for (const [key, totals] of Object.entries(b)) {
    const current = out[key] ?? emptyTotals()
    mergeTotals(current, totals)
    out[key] = current
  }
  return out
}

function addCounts(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = { ...a }
  for (const [key, count] of Object.entries(b)) out[key] = (out[key] ?? 0) + count
  return out
}

function mergeInitialDay(disk: UsageDay, local: UsageDay): UsageDay {
  const merged: UsageDay = { models: addStore(disk.models, local.models), accounts: addStore(disk.accounts, local.accounts) }
  if (disk.hours !== undefined || local.hours !== undefined) merged.hours = addStore(disk.hours ?? {}, local.hours ?? {})
  if (disk.failures !== undefined || local.failures !== undefined) merged.failures = addCounts(disk.failures ?? {}, local.failures ?? {})
  if (disk.failuresByAccount !== undefined || local.failuresByAccount !== undefined) {
    merged.failuresByAccount = addCounts(disk.failuresByAccount ?? {}, local.failuresByAccount ?? {})
  }
  if (disk.ttft !== undefined || local.ttft !== undefined) {
    const left = disk.ttft ?? []
    const right = local.ttft ?? []
    merged.ttft = Array.from(
      { length: Math.max(left.length, right.length, TTFT_BUCKET_COUNT) },
      (_, index) => (left[index] ?? 0) + (right[index] ?? 0),
    )
  }
  return merged
}

/** 本地日期键 YYYY-MM-DD（不用 toISOString：那是 UTC，会把跨零点的用量算到前一天）。 */
export function localDateKey(at: number = Date.now()): string {
  const d = new Date(at)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 本地小时键 `00`..`23`（同样按本地时间切，跨零点的那一小时不会错位）。 */
export function localHourKey(at: number = Date.now()): string {
  return localHourKeyOfHour(new Date(at).getHours())
}

/** 0..23 -> `00`..`23`（小时桶的键）。 */
function localHourKeyOfHour(hour: number): string {
  return String(hour).padStart(2, '0')
}

function positiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * 从上游 usage 帧里取缓存命中数。
 *
 * 位置见过两种：OpenAI 的 `prompt_tokens_details.cached_tokens`，以及兼容层直接
 * 平铺在顶层的几种别名。取第一个能读到的。缓存输入必然是输入的子集，所以比
 * `promptTokens` 还大的脏数据直接钳掉 —— 否则界面上会出现 >100% 的命中率。
 */
function cachedTokensOf(raw: RawUsage, promptTokens: number): number {
  if (promptTokens <= 0) return 0
  const nested = nestedField(raw.prompt_tokens_details, 'cached_tokens')
  const cached = positiveInt(nested ?? raw.cached_tokens ?? raw.cache_tokens ?? raw.prompt_cache_hit_tokens)
  return Math.min(cached, promptTokens)
}

/**
 * 从上游 usage 帧里取思考 token。
 *
 * 口径与 {@link cachedTokensOf} 对称：嵌套 `completion_tokens_details.reasoning_tokens`
 * 优先，顶层 `reasoning_tokens` 兜底，超过输出总量就钳掉（它含在输出里）。
 */
function reasoningTokensOf(raw: RawUsage, completionTokens: number): number {
  if (completionTokens <= 0) return 0
  const nested = nestedField(raw.completion_tokens_details, 'reasoning_tokens')
  const reasoning = positiveInt(nested ?? raw.reasoning_tokens)
  return Math.min(reasoning, completionTokens)
}

/** 读 `*_tokens_details` 这类嵌套对象里的一个字段；不是对象（或缺字段）给 undefined。 */
function nestedField(details: unknown, key: string): unknown {
  return typeof details === 'object' && details !== null
    ? (details as Record<string, unknown>)[key]
    : undefined
}

/** 从上游 usage 帧里取计数（缺哪个算 0，total 缺失时用 prompt+completion 兜底）。 */
export function normalizeUsage(raw: RawUsage | undefined): Omit<UsageTotals, 'requests'> {
  if (raw === undefined) {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
  }
  const promptTokens = positiveInt(raw.prompt_tokens)
  const completionTokens = positiveInt(raw.completion_tokens)
  const total = positiveInt(raw.total_tokens)
  return {
    promptTokens,
    completionTokens,
    totalTokens: total > 0 ? total : promptTokens + completionTokens,
    cachedTokens: cachedTokensOf(raw, promptTokens),
    reasoningTokens: reasoningTokensOf(raw, completionTokens),
  }
}

/** 读一项累计值，缺字段（旧账本没有 cachedTokens / reasoningTokens）就按 0 补齐。 */
function normalizeTotals(raw: Partial<UsageTotals> | undefined): UsageTotals {
  return {
    requests: positiveInt(raw?.requests),
    promptTokens: positiveInt(raw?.promptTokens),
    completionTokens: positiveInt(raw?.completionTokens),
    totalTokens: positiveInt(raw?.totalTokens),
    cachedTokens: positiveInt(raw?.cachedTokens),
    reasoningTokens: positiveInt(raw?.reasoningTokens),
  }
}

/** 整张「模型/账号 -> 累计」表补齐字段。 */
function normalizeStore(store: Record<string, Partial<UsageTotals>> | undefined): Record<string, UsageTotals> {
  const out: Record<string, UsageTotals> = {}
  for (const [key, totals] of Object.entries(store ?? {})) {
    if (typeof totals !== 'object' || totals === null) continue
    out[key] = normalizeTotals(totals)
  }
  return out
}

/** 计数表（失败类别 / 账号失败数）补齐：只留正数，空表给 undefined。 */
function normalizeCounts(raw: Record<string, unknown> | undefined): Record<string, number> | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw)) {
    const count = positiveInt(value)
    if (count > 0) out[key] = count
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** 首字延迟直方图补齐到固定桶数；旧账本/脏数组一律按空表。 */
function normalizeBuckets(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = Array.from({ length: TTFT_BUCKET_COUNT }, (_, index) => positiveInt(raw[index]))
  return out.some((count) => count > 0) ? out : undefined
}

/** 把文件 JSON 规范化成可合并的日账；坏文件返回 undefined，调用方保留内存。 */
function parseUsageDays(raw: string): Map<string, UsageDay> | undefined {
  let parsed: Partial<UsageFile>
  try {
    parsed = JSON.parse(raw) as Partial<UsageFile>
  } catch {
    return undefined
  }
  if (parsed.version !== 1 || typeof parsed.days !== 'object' || parsed.days === null) return undefined
  const days = new Map<string, UsageDay>()
  for (const [date, day] of Object.entries(parsed.days)) {
    if (typeof day !== 'object' || day === null) continue
    const stored = day as UsageDay
    const restored: UsageDay = {
      models: normalizeStore(stored.models),
      accounts: normalizeStore(stored.accounts),
    }
    if (stored.hours !== undefined) restored.hours = normalizeStore(stored.hours)
    const failures = normalizeCounts(stored.failures)
    if (failures !== undefined) restored.failures = failures
    const failuresByAccount = normalizeCounts(stored.failuresByAccount)
    if (failuresByAccount !== undefined) restored.failuresByAccount = failuresByAccount
    const ttft = normalizeBuckets(stored.ttft)
    if (ttft !== undefined) restored.ttft = ttft
    days.set(date, restored)
  }
  return days
}

export interface UsageTrackerOptions {
  /** 账本文件路径；省略则只记在内存里（测试用）。 */
  path?: string
  /** 可注入的时钟。 */
  now?: () => number
  /** 落盘防抖毫秒数（流式请求里每帧都写盘太浪费）。 */
  saveDebounceMs?: number
  /** 文件读写 seam，测试用 deferred 覆盖慢加载与停用竞态。 */
  readFile?: (path: string) => Promise<string>
  writeFile?: (path: string, value: unknown) => Promise<void>
}

/**
 * 用量账本。
 *
 * 记账分两步，因为一次请求可能只有其一：
 *  - `noteRequest()` 在请求发出时调用（拿不到 usage 的流也要计入请求数）；
 *  - `noteUsage()` 在收到 usage 帧时调用（补 token 数）。
 */
export class CodeArtsUsageTracker {
  private days = new Map<string, UsageDay>()
  private lastAt: number | undefined
  private loaded = false
  private loading: Promise<void> | undefined
  private reloading: Promise<void> | undefined
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private saving: Promise<void> = Promise.resolve()
  private disposed = false
  private disposing: Promise<void> | undefined

  private readonly path: string | undefined
  private readonly now: () => number
  private readonly saveDebounceMs: number
  private readonly read: (path: string) => Promise<string>
  private readonly write: (path: string, value: unknown) => Promise<void>

  constructor(options: UsageTrackerOptions = {}) {
    this.path = options.path
    this.now = options.now ?? (() => Date.now())
    this.saveDebounceMs = options.saveDebounceMs ?? 2_000
    this.read = options.readFile ?? (path => readFile(path, 'utf8'))
    this.write = options.writeFile ?? writeJsonAtomic
  }

  /** 读账本（懒加载，只读一次）。 */
  async load(): Promise<void> {
    if (this.disposed) return
    this.loading ??= this.loadFromDisk()
    return this.loading
  }

  private async loadFromDisk(): Promise<void> {
    if (!this.loaded && !this.disposed) {
      // 首次读已经在飞时，停用后的最后一次落账仍需接住它，否则空内存会覆盖旧账本。
      const disk = await this.readDiskDays(true)
      if (disk !== undefined) this.mergeInitialDays(disk)
    }
    this.loaded = true
  }

  private async readDiskDays(allowAfterDispose = false): Promise<Map<string, UsageDay> | undefined> {
    if (this.path === undefined || (this.disposed && !allowAfterDispose)) return undefined
    try {
      const raw = await this.read(this.path)
      if (this.disposed && !allowAfterDispose) return undefined
      return parseUsageDays(raw)
    } catch {
      // 账本不存在、暂时不可读或损坏都不影响插件运行，下一轮 reload 再试。
      return undefined
    }
  }

  private mergeInitialDays(disk: Map<string, UsageDay>): void {
    // 首次加载前的内存只会来自本进程新记账，必须与磁盘相加；后续 reload 才用 max 防重复。
    for (const [date, stored] of disk) {
      const memory = this.days.get(date)
      this.days.set(date, memory === undefined ? stored : mergeInitialDay(stored, memory))
    }
    this.prune(this.now())
  }

  private mergeDiskDays(disk: Map<string, UsageDay>): void {
    if (this.disposed) return
    for (const [date, stored] of disk) {
      const memory = this.days.get(date)
      this.days.set(date, memory === undefined ? stored : mergeDayMax(memory, stored))
    }
    this.prune(this.now())
  }

  /**
   * 定期把其他进程写入的账本并回内存，重复调用共享同一次读盘。
   *
   * 逐字段取 max 使读侧合并幂等，并避免旧的磁盘快照覆盖较新的内存值。它只处理
   * 读取与内存合并；多进程同时整文件写仍可能丢更新，max 并不解决写入竞争。
   */
  async reloadFromDiskMerging(): Promise<void> {
    if (this.path === undefined || this.disposed) return
    // 初始 load 未完成时不能另起一次读取，否则慢的旧 load 可能最后覆盖新账。
    await this.load()
    if (this.disposed) return
    this.reloading ??= this.readDiskDays()
      .then(disk => {
        if (disk !== undefined) this.mergeDiskDays(disk)
      })
      .finally(() => {
        this.reloading = undefined
      })
    return this.reloading
  }

  private day(dateKey: string): UsageDay {
    let day = this.days.get(dateKey)
    if (day === undefined) {
      day = { models: {}, accounts: {} }
      this.days.set(dateKey, day)
    }
    return day
  }

  private bucket(store: Record<string, UsageTotals>, key: string): UsageTotals {
    let totals = store[key]
    if (totals === undefined) {
      totals = emptyTotals()
      store[key] = totals
    }
    return totals
  }

  /** 记一次请求（不等到 usage 帧）。 */
  noteRequest(accountId: string, model: string, at: number = this.now()): void {
    if (this.disposed) return
    const day = this.day(localDateKey(at))
    addTotals(this.bucket(day.models, model), { requests: 1 })
    addTotals(this.bucket(day.accounts, accountId), { requests: 1 })
    addTotals(this.bucket(this.hoursOf(day), localHourKey(at)), { requests: 1 })
    this.lastAt = at
    this.prune(at) // 常驻进程也能自然淘汰旧数据，不必等下次重启
    this.scheduleSave()
  }

  /** 记一次 usage 帧。 */
  noteUsage(accountId: string, model: string, raw: RawUsage | undefined, at: number = this.now()): void {
    if (this.disposed) return
    const usage = normalizeUsage(raw)
    if (usage.totalTokens === 0 && usage.promptTokens === 0 && usage.completionTokens === 0) return
    const day = this.day(localDateKey(at))
    addTotals(this.bucket(day.models, model), usage)
    addTotals(this.bucket(day.accounts, accountId), usage)
    addTotals(this.bucket(this.hoursOf(day), localHourKey(at)), usage)
    this.lastAt = at
    this.prune(at)
    this.scheduleSave()
  }

  /** 一天里的逐小时桶，第一次写的时候才建（老账本没有这个键）。 */
  private hoursOf(day: UsageDay): Record<string, UsageTotals> {
    day.hours ??= {}
    return day.hours
  }

  /**
   * 记一次失败请求。
   *
   * 只在「这次请求最终回给用户一个错误」时调用一次 —— 插件内部换号重试不算失败，
   * 否则一个排队重试就能把失败率刷成好几倍。`kind` 用 shim 的失败出口标识。
   */
  noteFailure(kind: string, accountId?: string, at: number = this.now()): void {
    if (this.disposed || kind === '') return
    const day = this.day(localDateKey(at))
    day.failures ??= {}
    day.failures[kind] = (day.failures[kind] ?? 0) + 1
    if (accountId !== undefined && accountId !== '') {
      day.failuresByAccount ??= {}
      day.failuresByAccount[accountId] = (day.failuresByAccount[accountId] ?? 0) + 1
    }
    this.lastAt = at
    this.prune(at)
    this.scheduleSave()
  }

  /**
   * 记一次首字延迟（毫秒），落进直方图。
   *
   * 从请求进入 shim 算起，到上游第一帧真的写给 DSH 为止 —— 排队和换号的时间都算进去，
   * 因为那正是用户盯着转圈等掉的时长。
   */
  noteLatency(ms: number, at: number = this.now()): void {
    if (this.disposed || !Number.isFinite(ms) || ms < 0) return
    const day = this.day(localDateKey(at))
    day.ttft ??= new Array<number>(TTFT_BUCKET_COUNT).fill(0)
    let index = TTFT_BUCKETS_MS.findIndex((limit) => ms <= limit)
    if (index < 0) index = TTFT_BUCKET_COUNT - 1
    day.ttft[index] += 1
    this.lastAt = at
    this.prune(at)
    this.scheduleSave()
  }

  /**
   * 丢弃保留期之外的天（按日期键比较即可，YYYY-MM-DD 是字典序）。
   *
   * 顺带把两天之前的**小时桶**清掉：逐小时数据只有「今天按小时」在画，留着只是
   * 让 60 天的账本多出一个数量级的体积。
   */
  private prune(at: number): void {
    if (this.days.size === 0) return
    const cutoff = localDateKey(at - RETENTION_DAYS * 86_400_000)
    const hourCutoff = localDateKey(at - HOUR_RETENTION_DAYS * 86_400_000)
    for (const [date, day] of [...this.days.entries()]) {
      if (date < cutoff) {
        this.days.delete(date)
      } else if (date < hourCutoff && day.hours !== undefined) {
        delete day.hours
      }
    }
  }

  /** 当前快照（卡片与 CLI 都读它）。 */
  snapshot(at: number = this.now()): UsageSnapshot {
    const todayKey = localDateKey(at)
    const today = this.days.get(todayKey)
    const cutoff = localDateKey(at - 30 * 86_400_000)
    const allTime = emptyTotals()
    const last30 = emptyTotals()
    for (const [date, day] of this.days) {
      for (const totals of Object.values(day.models)) {
        mergeTotals(allTime, totals)
        if (date >= cutoff) mergeTotals(last30, totals)
      }
    }
    const models = today?.models ?? {}
    const failuresByKind = today?.failures ?? {}
    const ttft = today?.ttft ?? []
    const p50 = percentileOf(ttft, 0.5)
    const p95 = percentileOf(ttft, 0.95)
    return {
      today: { ...emptyTotals(), ...(today === undefined ? {} : sumOf(models)) },
      allTime,
      last30,
      failuresToday: {
        total: Object.values(failuresByKind).reduce((sum, count) => sum + count, 0),
        byKind: { ...failuresByKind },
      },
      failuresByAccountToday: { ...(today?.failuresByAccount ?? {}) },
      latencyToday: {
        samples: ttft.reduce((sum, count) => sum + count, 0),
        ...(p50.value === undefined ? {} : { p50: p50.value }),
        ...(p95.value === undefined ? {} : { p95: p95.value }),
        overflow: p95.overflow,
      },
      byModelToday: Object.entries(models)
        .map(([id, totals]) => ({ id, totals: { ...totals } }))
        .sort((a, b) => b.totals.totalTokens - a.totals.totalTokens || (a.id < b.id ? -1 : 1)),
      byAccountToday: Object.fromEntries(
        Object.entries(today?.accounts ?? {}).map(([id, totals]) => [id, { ...totals }]),
      ),
      days: this.days.size,
      recentDays: this.recentDaysOf(at),
      todayByHour: this.todayByHourOf(today, at),
      ...(this.lastAt === undefined ? {} : { lastAt: this.lastAt }),
    }
  }

  /** 最近 TREND_DAYS 天的每日合计（按日期升序，缺账目的日子补 0）。 */
  private recentDaysOf(at: number): UsageSnapshot['recentDays'] {
    const out: UsageSnapshot['recentDays'] = []
    for (let back = TREND_DAYS - 1; back >= 0; back -= 1) {
      const date = localDateKey(at - back * 86_400_000)
      const day = this.days.get(date)
      out.push({ date, totals: day === undefined ? emptyTotals() : sumOf(day.models) })
    }
    return out
  }

  /** 今天 0 点起的 24 个钟点（还没到的小时补 0，横轴才有固定的 24 格）。 */
  private todayByHourOf(today: UsageDay | undefined, at: number): UsageSnapshot['todayByHour'] {
    const hours = today?.hours ?? {}
    const currentHour = new Date(at).getHours()
    return Array.from({ length: 24 }, (_, hour) => {
      const totals = hours[localHourKeyOfHour(hour)]
      return {
        hour,
        // 未来的钟点连空桶都不给：那是「还没发生」，不是「发生了但为 0」。
        totals: hour > currentHour || totals === undefined ? emptyTotals() : { ...totals },
      }
    })
  }

  private scheduleSave(): void {
    if (this.path === undefined || this.disposed) return
    if (this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.save()
    }, this.saveDebounceMs)
    this.saveTimer.unref?.()
  }

  /** 立即落盘（常规关停前调用，别丢最后几秒的账）。 */
  async flush(): Promise<void> {
    if (this.disposed) {
      await this.disposing
      return
    }
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    await this.save()
  }

  /**
   * 停止读写并落最后一次账。已经在飞的读取会被等待，但其结果不再并入内存；
   * 返回的 promise resolve 后，不会再有本 tracker 发起的文件读写。
   */
  dispose(): Promise<void> {
    if (this.disposing !== undefined) return this.disposing
    this.disposed = true
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    const reads = [this.loading, this.reloading].filter((value): value is Promise<void> => value !== undefined)
    this.disposing = Promise.allSettled(reads).then(() => this.save(true))
    return this.disposing
  }

  private save(force = false): Promise<void> {
    if (this.path === undefined || (this.disposed && !force)) return Promise.resolve()
    const doc: UsageFile = { version: 1, days: Object.fromEntries(this.days) }
    this.saving = this.saving.then(
      () => this.write(this.path as string, doc),
      () => this.write(this.path as string, doc),
    )
    return this.saving
  }
}

/** 一批桶的合计。 */
function sumOf(store: Record<string, UsageTotals>): UsageTotals {
  const out = emptyTotals()
  for (const totals of Object.values(store)) mergeTotals(out, totals)
  return out
}

/**
 * 直方图分位。
 *
 * 返回的是「落进的那一档的上界」而不是精确毫秒 —— 界面上显示 `≤200ms` 这种口径，
 * 比伪造一个精确值诚实。落进溢出档时 `value` 缺省、`overflow` 为真。
 */
function percentileOf(buckets: number[], ratio: number): { value?: number; overflow: boolean } {
  const total = buckets.reduce((sum, count) => sum + count, 0)
  if (total === 0) return { overflow: false }
  const target = Math.ceil(total * ratio)
  let seen = 0
  for (let index = 0; index < buckets.length; index += 1) {
    seen += buckets[index] ?? 0
    if (seen < target) continue
    return index < TTFT_BUCKETS_MS.length
      ? { value: TTFT_BUCKETS_MS[index], overflow: false }
      : { overflow: true }
  }
  return { overflow: true }
}
