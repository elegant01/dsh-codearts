/**
 * Loopback OpenAI-compatible endpoint for CodeArts.
 *
 * DSH's pi-ai provider points here. The shim validates the loopback + shared
 * secret, resolves the pasted `cloud_dragon_token`, and forwards the request
 * to CodeArts' `/api/v2/chat/completions` — whose SSE chunk shape is already
 * OpenAI-compatible, so we pipe the upstream stream straight through.
 *
 * Inbound hardening (copied from dsh-codebuddy-cli): bind 127.0.0.1 only,
 * require a loopback Host header, a loopback Origin, and the per-process
 * shared secret as `Authorization: Bearer`. Any local attacker hitting the
 * port still cannot forge the secret.
 *
 * @module dsh-codearts/shim
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { CodeArtsAccountStore } from './auth.ts'
import { CodeArtsAccountPool, ERROR_THRESHOLD, type AccountRuntime } from './account-pool.ts'
import type { CodeArtsCatalog } from './catalog.ts'
import { markModelUnavailable } from './catalog.ts'
import {
  canonicalModel,
  chatStream,
  contextWindowOverrideFor,
  degradeTokenCeiling,
  firstFrameError,
  isConcurrencyCap,
  isContextOverflowText,
  isCreditExhausted,
  isIamTokenError,
  isModelNotAccessible,
  isNotMultimodal,
  isParamInvalidFrame,
  isQueueableRate,
  isQueueReject,
  isQueueRejectText,
  isTpmLimit,
  learnContextWindow,
  learnedContextWindowFor,
  MAX_TOKENS_FLOOR,
  maxTokensCeilingFor,
  modelUnavailableReasonText,
  prepareChatBody,
  queueFrame,
  rateLimitFrame,
  upstreamErrorMessage,
  type ChatResult,
  type CodeArtsResolved,
  type PreparedChatBody,
  type UpstreamErrorKind,
} from './upstream.ts'
import { hostIsLoopback, originIsLoopback } from './loopback.ts'
import type { CodeArtsQueueGate } from './queue.ts'
import type { CodeArtsUsageTracker } from './usage.ts'
import {
  AnthropicStreamEncoder,
  anthropicToOpenaiChat,
  appendToolFragment,
  formatSse,
  resolveToolArgumentFragments,
  openaiChatToAnthropic,
  type AnthropicRequest,
  type OpenAIChatResponse,
  type OpenAIChatResponseContentBlock,
  type OpenAIChatStreamChunk,
  type OpenAIChatUsage,
} from './anthropic-transform.ts'
import { normalizeOpenAIChatBody } from './normalize.ts'
import { applyVisionRouting, DEFAULT_VISION_MODEL } from './vision-routing.ts'
import { describeNetworkError } from './network-error.ts'

export interface ShimLogger {
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface CodeArtsShim {
  ready: Promise<void>
  baseUrl(): string
  token(): string
  close(): Promise<void>
}

export interface CodeArtsShimOptions {
  store: CodeArtsAccountStore
  catalog: CodeArtsCatalog
  /** 账号池。不传则内部自建一个，并在每次请求前与账号文档对齐。 */
  pool?: CodeArtsAccountPool
  /** 用量账本。给了就在转发流的同时把 usage 帧记下来（卡片上的「今日用量」）。 */
  usage?: CodeArtsUsageTracker
  /**
   * 上游排队闸门。给了就在发请求前短探一次排队位置（底部展示「排队第 N 位」），
   * **没轮到也照发** —— 实测 chat 请求不校验这张票（issue #10）。
   */
  queue?: CodeArtsQueueGate
  logger?: ShimLogger
  /**
   * 调试日志（默认关闭）。
   *
   * 宿主对插件的 info/debug 没有出口，acquire/release 这类取证信息只能让宿主
   * 注入一个落盘函数（见 index.ts 的 DSH_CODEARTS_DEBUG）。issue #8 的「槽位
   * 疑似泄漏」没有这些日志就无法证实或排除。
   */
  debug?: (message: string) => void
  /** 本地槽位满时最多等多久（缺省 30 秒）。测试用它把等待压到毫秒级。 */
  localSlotWaitMs?: number
  /** 上游回排队拒绝后的首次退避（缺省 5 秒，之后翻倍）。测试用它把等待压到毫秒级。 */
  queueRetryGapMs?: number
  /** 单轮冷却等待上限（缺省 70 秒）。测试用它把等待压到毫秒级。 */
  cooldownWaitStepMs?: number
  /** 一条请求累计冷却等待预算（缺省 200 秒）。测试用它把等待压到毫秒级。 */
  cooldownWaitBudgetMs?: number
  /** 网关限流冷却时长（缺省 65 秒）。测试用它把冷却压到毫秒级。 */
  gatewayCooldownMs?: number
  /**
   * 「排队时一直等到轮到」（每次请求实时读，缺省关）。
   *
   * 打开后，上游明确回排队拒绝时不再换号/短退避，而是提前开流 + 每 20 秒一个空帧
   * 保住宿主连接，轮询这张票直到 working（最长 15 分钟），再用同一个号发请求。
   */
  waitInQueue?: () => boolean
  /**
   * 按模型 id 覆盖 contextWindow（用户配置，每次请求实时读取）。
   *
   * 目录值来自上游标称，免费档真实窗口可能小得多（issue #9）。回调而不是快照：
   * 用户在设置里改完，下一句话就该用新值，不必等下一轮模型发现。
   */
  contextWindowOverrides?: () => Readonly<Record<string, number>> | undefined
  /** Anthropic 协议下未知模型名映射到的默认模型（缺省 glm-5.3-flash）。 */
  anthropicModel?: () => string | undefined
  /** 文本模型带新图片时回落的视觉模型（缺省 glm-5.3-flash）。 */
  visionModel?: () => string | undefined
  /** SM4-GCM 传输加密开关，缺省关闭；所有入站协议共用同一上游出口。 */
  transportEncrypt?: () => boolean
}

export const DEFAULT_ANTHROPIC_MODEL = 'glm-5.3-flash'

type ProtocolKind = 'openai' | 'anthropic'

interface ChatProtocolOptions {
  kind: ProtocolKind
  /** Anthropic 请求的原始模型名，作为 message_start.model 回显。 */
  requestedModel?: string
  /** Anthropic 客户端的 stream 标志；false 时聚合成单个 JSON 响应。 */
  stream: boolean
  /** 请求开始时间（TTFT 起点），缺省用 handleChat 进入时刻。 */
  requestStartedAt?: number
  /** Unsigned headers forwarded from the inbound request (e.g. anthropic-version). */
  upstreamHeaders?: Readonly<Record<string, string>>
}

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024

const KIND_STATUS: Readonly<Record<UpstreamErrorKind, number>> = {
  hard_credit: 402,
  soft_rate: 429,
  gate_rate: 429,
  session_dead: 401,
  iam_stale: 401,
  not_found: 502,
  server: 502,
  client: 400,
}

function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

function writeOpenAIError(res: ServerResponse, status: number, kind: string, message: string): void {
  writeJson(res, status, { error: { message, type: kind, code: kind } })
}

/** Anthropic error type for an HTTP status / internal kind. */
function anthropicErrorType(status: number, kind: string): string {
  if (kind === 'unauthorized' || kind === 'session_dead' || kind === 'iam_stale' || kind === 'not_signed_in') {
    return 'authentication_error'
  }
  if (status === 401 || status === 403) return 'authentication_error'
  if (status === 429 || kind === 'soft_rate' || kind === 'gate_rate' || kind === 'queued') {
    return 'rate_limit_error'
  }
  if (status === 400 || status === 402 || status === 404 || status === 415 || kind === 'client' || kind === 'context_overflow') {
    return 'invalid_request_error'
  }
  if (status === 502 || status === 503 || status >= 500) return 'api_error'
  return 'api_error'
}

/** Anthropic 形态的 JSON 错误：`{type:"error", error:{type, message}}`。 */
function writeAnthropicError(res: ServerResponse, status: number, kind: string, message: string): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end()
    return
  }
  const payload = JSON.stringify({
    type: 'error',
    error: { type: anthropicErrorType(status, kind), message },
  })
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    ...(status === 429 ? { 'Retry-After': '1' } : {}),
  })
  res.end(payload)
}

function writeProtocolError(kind: ProtocolKind, res: ServerResponse, status: number, errorKind: string, message: string): void {
  if (kind === 'anthropic') writeAnthropicError(res, status, errorKind, message)
  else writeOpenAIError(res, status, errorKind, message)
}

function sseHeaders(): Record<string, string> {
  return {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  }
}

/**
 * 「一个账号都选不出来」时的报错：把真实原因说清 —— 是禁用（附最后错误）、冷却
 * （附剩余秒数），还是本地槽位全满。以前三种都回同一句「没有可用账号」，禁用那
 * 种还把真因（比如 billion-context 本地拒签的 403）整个吞掉（issue #1）。
 *
 * 全部被禁用时回 401（宿主只自动重试 429，401 一次就把「去重新登录」说清）；
 * 只要还有会自己恢复的（冷却/槽位满）就回 429，让宿主重试接住。默认重试预算
 * 已对齐 30s 冷却窗（8 次指数退避 ≈45.5s，见 `adapter.ts`），冷却前段也跨得过。
 */
function noAccountError(
  accounts: readonly AccountRuntime[],
  pausedIds: readonly string[] = [],
): { status: number; kind: string; message: string } {
  const now = Date.now()
  const paused = new Set(pausedIds)
  const disabled = accounts.filter(a => a.disabled)
  const cooling = accounts.filter(a => !a.disabled && now < a.coolUntil)
  const idleButPaused = accounts.filter(a => !a.disabled && now >= a.coolUntil && paused.has(a.id))
  // 健康、没暂停却没被选中：唯一剩下的原因就是本地槽位满了（pick/acquire 只拦这个）。
  const busy = accounts.filter(a => !a.disabled && now >= a.coolUntil && !paused.has(a.id))
  const parts: string[] = []
  if (disabled.length > 0) {
    const reasons = disabled
      .map(a => (a.lastError === undefined ? a.id : `${a.id}（${a.lastError.slice(0, 120)}）`))
      .join('、')
    parts.push(`${disabled.length} 个被禁用：${reasons}——请到设置卡片重新登录（若在用 billion-context，先检查它的 resign 配置）`)
  }
  if (cooling.length > 0) {
    const secs = Math.max(1, Math.ceil((Math.min(...cooling.map(a => a.coolUntil)) - now) / 1000))
    parts.push(`${cooling.length} 个在短时冷却中（约 ${secs} 秒后恢复）`)
  }
  if (idleButPaused.length > 0) {
    parts.push(`${idleButPaused.length} 个已被暂停（在卡片上取消暂停即可恢复）`)
  }
  if (busy.length > 0) {
    parts.push(`${busy.length} 个的本地并发槽位已满（每账号最多 ${busy[0]?.maxConcurrent ?? 2} 个在飞请求）`)
  }
  // 只是「都在忙」时别说成「没有账号」：账号是好的，只是被长响应占着。这句话
  // 会被用户和 DSH 都当成故障信号（issue #8）。
  const onlyBusy = disabled.length === 0 && cooling.length === 0 && idleButPaused.length === 0 && busy.length > 0
  const message = onlyBusy
    ? `codearts 账号忙：${parts.join('；')}，已等待仍没有空位，请稍后重试`
    : `codearts 当前没有可用账号：${parts.join('；')}`
  return disabled.length === accounts.length
    ? { status: 401, kind: 'session_dead', message }
    : { status: 429, kind: 'soft_rate', message }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * 一次请求最多把 max_tokens 降几档（65536 → 32768 → 16384 → 8192）。
 *
 * 到地板后还会再进循环一次 —— 那一次不再重发，而是把「其实是上下文装不下」
 * 报出来并学习窗口上界（见 `openWithCeilingHeal`）。
 */
const MAX_CEILING_HEALS = 3
/**
 * 一次请求最多试几个账号：clamp(可用账号数, ROTATE_MIN_ATTEMPTS, ROTATE_MAX_ATTEMPTS)。
 *
 * 原来固定试 3 个（与 Go 参考的 MaxRotate 一致）。多号才是这个插件的核心场景：
 * 5 个号时前 3 个在这一轮里都新报了并发上限，第 4 个明明空着也轮不到，只能落到
 * 下面那根「原地排队等 52 秒」的稻草上 —— 那 52 秒本来是可以绕开的。
 *
 * 上界 6 只是次数天花板，真正的刹车是 CAP_WAIT_LIMIT 那个共用截止点：每次尝试都要
 * 挂号 + 开一次流，号再多也不能无限试下去。
 */
const ROTATE_MIN_ATTEMPTS = 3
const ROTATE_MAX_ATTEMPTS = 6
/**
 * 轮换最多跑几轮：每轮重新按账号试一遍。轮间要么等本地槽位释放（槽满），
 * 要么等冷却到点解冻（全在冷却）—— 两种都会让时间往前走，所以是有限的。
 * 基础需要 4 轮（3 次冷却等待 + 最后那次重发）；多号错峰解冻再留一轮余量。
 */
const ROTATE_MAX_ROUNDS = 5
/** 开始下一次尝试前必须留下的预算：一次挂号短探（默认 5 秒）再加一次开流。 */
const ATTEMPT_RESERVE_MS = 20_000
/**
 * 一次请求在「换号轮换 + 回落到同一账号原地重发」上总共能花的墙上时间，从进入
 * 轮换起算，两段共用一个截止点。
 *
 * 2026-09-30 实测：一个上游会话要 ~52s 才被释放，而且**中途打断并不减免** ——
 * 只跑了 98ms 就中止的请求，同样占满一个名额 52s。所以用户「打断 → 马上重问」
 * 时等的就是这个 52s。池里有别的账号时下面会直接换号（不用等）；这条是最后一根
 * 稻草，必须盖过 52s，否则用户看到的不是「稍等一下」而是直接失败。
 *
 * 上限受 pi-ai 的 90s idle 超时约束：等待期间我们发不出任何内容，超过 90s 用户
 * 看到的就是超时。75s 给 52s 留了余量，也还在 90s 之内。以前这个预算只归兜底那一段
 * 自己，轮换花掉的时间是额外加的，多号最坏能顶穿 90s —— 所以现在是共用截止点。
 */
const CAP_WAIT_LIMIT = 75_000
const CAP_RETRY_GAP = 3_000
/**
 * 冷却是「等一会儿」的错误，单轮最多等这么长：盖过网关 1 分钟窗口（65 秒 + 抖动）。
 *
 * 1.4.17 起冷却等待用空帧心跳保住宿主连接，等待时长与 90 秒空闲死线解耦 —— 这个
 * 上限只用来挡住「根本等不完」的冷却（如积分耗尽的 30 分钟），不再是首 token 预算。
 */
const COOLDOWN_WAIT_STEP_MS = 70_000
/**
 * 一条请求累计能等多久冷却：持续限流时可以扛约 3 轮「等待 → 解冻重发 → 再撞」。
 *
 * 1.4.17 的第一版只等一轮（共用 75 秒轮换截止点），再撞时只能把已经发出去的 200
 * 响应写成流内错误 —— 宿主把它当成功，不会重试，运行直接终止（issue #24 后续）。
 * 现在预算够等多轮，插件自己把限流时段吸收成长等待；超过预算才交付错误。
 */
const COOLDOWN_WAIT_BUDGET_MS = 200_000
/** 上游回「排队」拒绝后的首次退避，之后翻倍（5s → 10s → 20s → 30s）。 */
const QUEUE_RETRY_GAP = 5_000
/**
 * 「排队时一直等到轮到」开关打开后替用户挂多久。
 *
 * 默认关（卡片「显示」页）：这一段会提前打开 SSE 并每 20 秒发一个空帧保活，
 * 等待期间界面上已经开始「回复」了 —— 属于用户应当主动选择的行为。
 */
const QUEUE_WAIT_LIMIT_MS = 15 * 60_000
/** 空帧间隔：宿主按「可解析的流事件」算 90 秒空闲，20 秒留足余量。 */
const QUEUE_HEARTBEAT_MS = 20_000
/**
 * 软限流的冷却：上游实测真的会拒约 30 秒、且无 Retry-After 头（issue #22）。
 * 这是上游的罚站时长，不动。
 */
const SERVER_COOLDOWN_MS = 30_000
/**
 * 上游 5xx 的首次冷却：5xx 多为瞬时抖动，几秒即恢复。借用软限流的 30 秒属于
 * 保守误伤 —— 内联等待落地后，冷却时长就是用户实打实的等待（issue #22）。
 * 连续 5xx 按倍数递增、封顶到 SERVER_COOLDOWN_MS，避免持续故障被短冷却连打。
 */
const SERVER_5XX_COOLDOWN_MS = 4_000
/**
 * API 网关限流（APIG.0308）的冷却：官方窗口是 1 分钟，必须长于它才能让下次请求
 * 落在窗口外。65 秒留出边界抖动余量（issue #22 后续，纯本地退避）。
 */
const GATEWAY_COOLDOWN_MS = 65_000
/** 零散错误累计到阈值后冷却该账号。 */
const ERROR_COOLDOWN_MS = 60_000
/**
 * 积分耗尽后的冷却。积分是账号级的，不会在几十秒内回来（要等套餐周期刷新或
 * 领取活动积分），30 秒的短冷却只会让它被反复选中、反复失败一遍。30 分钟是
 * 「不反复白撞」与「用户中途领到积分后还能恢复」之间的折中；用户也可以在
 * 卡片上暂停这个号。
 */
const CREDIT_COOLDOWN_MS = 30 * 60_000

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))


/**
 * 最近几次出站请求的**形状**摘要：只有消息条数、role 名、工具数量，绝不记内容。
 *
 * 存在的理由只有一个：上游对参数问题只会回一句黑话（实测「Message role cannot
 * empty」这类），不看请求形状就分不清是宿主发了空 role 还是我们拼坏了。
 * 走 `/api/codearts/debug` 读，重启即清。
 */
export interface RequestShapeSummary {
  at: number
  model: string
  messages: number
  roles: string[]
  /** role 为空（或缺失/非字符串）的消息下标。 */
  emptyRoleAt: number[]
  tools: number
}

const recentShapes: RequestShapeSummary[] = []

/** 最近的请求形状，最新在前。 */
export function recentRequestShapes(): readonly RequestShapeSummary[] {
  return [...recentShapes].reverse()
}

/**
 * 最近几帧 usage 的**原始内容**，最新在前。
 *
 * 存这个不是为了统计，而是为了回答一个只能靠证据回答的问题：上游到底给没给缓存
 * 字段、叫什么名字。账本里的 `cachedTokens` 恒为 0 有两种可能 —— 没命中，或者上游
 * 压根没这个字段 —— 界面分不出来，只有把原帧摊开看才知道。走 `/api/codearts/debug`
 * 读，重启即清；只保留最近几帧，不落盘。
 */
export interface UsageShapeSummary {
  at: number
  accountId: string
  model: string
  usage: Record<string, unknown>
}

const recentUsages: UsageShapeSummary[] = []
/** 探针只留最近 5 帧：够看形状，又不至于把内存堆成日志。 */
const USAGE_PROBE_LIMIT = 5

/** 最近的 usage 原帧，最新在前。 */
export function recentUsageShapes(): readonly UsageShapeSummary[] {
  return [...recentUsages].reverse()
}

function noteRequestShape(raw: string, model: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (parsed === null || typeof parsed !== 'object') return
  const list = Array.isArray((parsed as { messages?: unknown }).messages)
    ? (parsed as { messages: unknown[] }).messages
    : []
  const roles = list.map(message => {
    if (message === null || typeof message !== 'object') return ''
    const role = (message as { role?: unknown }).role
    return typeof role === 'string' ? role : ''
  })
  recentShapes.push({
    at: Date.now(),
    model,
    messages: list.length,
    roles,
    emptyRoleAt: roles.map((role, index) => (role === '' ? index : -1)).filter(index => index >= 0),
    tools: Array.isArray((parsed as { tools?: unknown }).tools) ? (parsed as { tools: unknown[] }).tools.length : 0,
  })
  if (recentShapes.length > 8) recentShapes.shift()
}

export function createCodeArtsShim(options: CodeArtsShimOptions): CodeArtsShim {
  const { store, catalog } = options
  const logger = options.logger
  const usage = options.usage
  const queue = options.queue
  const debug = options.debug
  /**
   * 本地槽位满时的等待预算。
   *
   * 以前「本地 2 个槽位都占着」立刻回 429「没有可用账号」，而 DSH 的 llm-retry
   * 预算有限、熬不过一段并发流式响应 ⇒ 并发派发（一次 5 个 subagent）必然有请求
   * 整轮失败（issue #8）。改成先等槽位释放，等不到再报错。
   * 30 秒上限：pi-ai 的 90 秒 idle 超时还没有开始计时（我们连响应头都没发）。
   */
  const LOCAL_SLOT_WAIT_MS = 30_000
  const localSlotWaitBudgetMs = options.localSlotWaitMs ?? LOCAL_SLOT_WAIT_MS
  const queueRetryGapMs = options.queueRetryGapMs ?? QUEUE_RETRY_GAP
  const cooldownWaitStepMs = options.cooldownWaitStepMs ?? COOLDOWN_WAIT_STEP_MS
  const cooldownWaitBudgetMs = options.cooldownWaitBudgetMs ?? COOLDOWN_WAIT_BUDGET_MS
  const gatewayCooldownMs = options.gatewayCooldownMs ?? GATEWAY_COOLDOWN_MS
  // 账号池。空池起步，每次请求前用 store.ids() 对齐（新增/删除账号自动跟上）。
  const pool = options.pool ?? new CodeArtsAccountPool([])
  /**
   * 连续 5xx 次数（按账号）：5xx 冷却按 4s 起翻倍递增、封顶 30s（issue #22 辅建议）。
   * 跨请求保留，任何非 5xx 结果（成功、软限流、客户端错误）清零。
   */
  const serverStreaks = new Map<string, number>()

  const SHARED_SECRET = randomBytes(32).toString('base64url')

  function matchesSecret(presented: string): boolean {
    const a = Buffer.from(presented)
    const b = Buffer.from(SHARED_SECRET)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  function credentialOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(header.trim())
      if (match !== null && matchesSecret(match[1] as string)) return true
    }
    const apiKey = req.headers['x-api-key']
    if (typeof apiKey === 'string' && apiKey.trim() !== '' && matchesSecret(apiKey.trim())) return true
    return false
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })
  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })
  server.listen(0, '127.0.0.1')

  const baseUrl = (): string => {
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('codearts shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/'
    const pathname = url.split('?')[0] ?? '/'
    const isAnthropicPath =
      pathname === '/anthropic/v1/messages' ||
      pathname === '/anthropic/v1/messages/' ||
      pathname === '/v1/messages' ||
      pathname === '/v1/messages/'
    const protocolKind: ProtocolKind = isAnthropicPath ? 'anthropic' : 'openai'
    try {
      if (!hostIsLoopback(req.headers.host)) {
        writeProtocolError(protocolKind, res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeProtocolError(protocolKind, res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!credentialOk(req)) {
        writeProtocolError(protocolKind, res, 401, 'unauthorized', 'missing or invalid API key / Authorization bearer')
        return
      }
      if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/healthz/')) {
        writeJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/v1/models/')) {
        writeJson(res, 200, {
          object: 'list',
          data: catalog.current().map(model => ({
            id: model.id,
            object: 'model',
            created: 0,
            owned_by: 'codearts',
          })),
        })
        return
      }
      if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/v1/chat/completions/')) {
        await chatCompletions(req, res)
        return
      }
      if (req.method === 'POST' && isAnthropicPath) {
        await anthropicMessages(req, res)
        return
      }
      writeProtocolError(protocolKind, res, 404, 'not_found', `no such route: ${req.method} ${url}`)
    } catch (error: unknown) {
      if (!res.headersSent) {
        writeProtocolError(protocolKind, res, 500, 'internal', String(error))
      } else {
        res.end()
      }
    }
  }

  /**
   * 该模型当前应使用的上下文窗口：用户覆盖优先于目录值，再被进程内学到的上界往下钳。
   *
   * 学到的上界来自「max_tokens 已到地板仍被判参数非法」的实测（issue #9）。必须在这里
   * 生效 —— 只改目录不够，目录要等下一轮发现，而用户下一句话马上就来。
   * 返回 0 表示查不到该模型，不做超长预判。
   */
  function contextWindowFor(id: string): number {
    const lower = id.trim().toLowerCase()
    let discovered = 0
    for (const model of catalog.current()) {
      if (model.id.toLowerCase() === lower) {
        discovered = model.contextWindow
        break
      }
    }
    const override = contextWindowOverrideFor(options.contextWindowOverrides?.(), lower)
    const base = override ?? discovered
    const learned = learnedContextWindowFor(lower)
    const window = learned === undefined ? base : Math.min(base, learned)
    return window > 0 ? window : 0
  }

  /**
   * 打开上游流；撞到「参数非法」就把该模型的 max_tokens 上限折半降一档再开一次。
   *
   * 上游的 max_tokens 上限由服务端控制、会漂（GLM-5.2 标称 131072，2026-10-10 起
   * 直接被拒），手工实测表必然滞后。而这类错误是**流内**帧（HTTP 仍 200），只能在
   * 第一帧判 —— 此时还没有任何内容产出，重发是安全的。降档结果记在 upstream 的
   * 进程内表里，该模型后续请求直接从新上限起步，不必每轮再白撞一次。
   */
  async function openWithCeilingHeal(
    credential: CodeArtsResolved,
    raw: string,
    contextWindow: number,
    signal: AbortSignal,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<{ prepared: PreparedChatBody; result: ChatResult; head?: Uint8Array }> {
    for (let heal = 0; ; heal += 1) {
      const prepared = prepareChatBody(raw, contextWindow, extraHeaders)
      if (options.transportEncrypt?.() === true) prepared.transportEncrypt = true
      if (prepared.error !== undefined) {
        return { prepared, result: { ok: false, kind: 'client', status: 400, message: prepared.error } }
      }
      const result = await chatStream(credential, prepared, signal)
      if (!result.ok) return { prepared, result }
      const reader = result.stream.getReader()
      const first = await reader.read()
      const head = first.done ? undefined : first.value
      const headText = head === undefined ? undefined : new TextDecoder().decode(head)
      // 首帧就是限流错误（TPM 实测是 HTTP 200 + 流内 error_code）：此时一个字都没
      // 吐出来，重发是安全的。必须在这里降级成真正的请求失败，交给下面的排队逻辑；
      // 否则错误会被当成正常流转发，DSH 侧只看到一句英文 PI_AI_ERROR。
      const rate = headText === undefined ? undefined : rateLimitFrame(headText)
      if (rate !== undefined) {
        reader.releaseLock()
        await result.stream.cancel().catch(() => {})
        logger?.warn(`dsh-codearts: ${prepared.model} 首帧被判限流（${rate.code}），进入本地排队`)
        return { prepared, result: { ok: false, kind: 'soft_rate', status: 429, message: `${rate.code}: ${rate.message}` } }
      }
      // 排队拒绝同样要赶在转发之前认出来：一个字都没吐出去，退避重发是安全的。
      // 归 'client' 而不是 'soft_rate' —— 账号本身完全健康，别让它被冷却（issue #10）。
      const queued = headText === undefined ? undefined : queueFrame(headText)
      if (queued !== undefined) {
        reader.releaseLock()
        await result.stream.cancel().catch(() => {})
        logger?.warn(`dsh-codearts: ${prepared.model} 首帧被判排队，本地退避重发`)
        return { prepared, result: { ok: false, kind: 'client', status: 400, message: `queued: ${queued.message}` } }
      }
      // 凭据失效 / 模型无权限 / 不吃图 / 积分耗尽也都是流内首帧，与限流同样绕过了
      // classify()。必须在转发之前认出来：凭据失效要能强制续期后重发，积分耗尽要
      // 换号（issue #20），另外两种要翻成人话。
      const upstreamError = headText === undefined ? undefined : firstFrameError(headText)
      if (upstreamError !== undefined) {
        const detail = `${upstreamError.code}: ${upstreamError.message}`.replace(/^: /, '')
        if (
          isIamTokenError(detail)
          || isModelNotAccessible(detail)
          || isNotMultimodal(detail)
          || isCreditExhausted(detail)
        ) {
          reader.releaseLock()
          await result.stream.cancel().catch(() => {})
          logger?.warn(`dsh-codearts: ${prepared.model} 首帧报上游错误（${detail.slice(0, 160)}）`)
          if (isModelNotAccessible(detail)) {
            markModelUnavailable(prepared.model, modelUnavailableReasonText(detail))
          }
          const kind: UpstreamErrorKind = isIamTokenError(detail)
            ? 'iam_stale'
            : isModelNotAccessible(detail)
              ? 'not_found'
              : isCreditExhausted(detail)
                ? 'hard_credit'
                : 'client'
          return { prepared, result: { ok: false, kind, status: KIND_STATUS[kind], message: detail } }
        }
      }
      // 真超窗（新旧文案都认，issue #27）：首帧就点名 prompt 超过了最大输入。
      // 降 max_tokens 救不了输入超长，再重发只会把整段大 prompt 白撞三遍；直接按
      // 本次 prompt 估算学习窗口上界并把原因说清楚。学习值仍取 prompt 估算而不是
      // 文案里的标称上限 —— 标称值可能高于免费档实际可用窗口（issue #9），按实测
      // 估算才拦得住下一次。
      if (headText !== undefined && prepared.promptTokens > 0 && isContextOverflowText(headText)) {
        reader.releaseLock()
        await result.stream.cancel().catch(() => {})
        const learned = learnContextWindow(prepared.model, prepared.promptTokens)
        logger?.warn(
          `dsh-codearts: ${prepared.model} 上游明确报超窗，按本次 prompt 估算 ${prepared.promptTokens} tokens 学习窗口上界 ${learned}`,
        )
        return {
          prepared,
          result: {
            ok: false,
            kind: 'client',
            status: 400,
            message: `${prepared.model}: 上下文放不下 —— 本次 prompt 估算约 ${prepared.promptTokens} tokens，已按此降低该模型的本地窗口上界。请压缩上下文（/compact）或新建会话；如果目录里的窗口值不准，可在设置里覆盖该模型的 contextWindow。`,
          },
        }
      }
      // 只有「带 max_tokens、还有降档空间」的请求才值得重发：没有 max_tokens（或连
      // prompt 都估不出来）的请求，降 max_tokens 解决不了任何问题，只会白撞上游。
      // 已经在地板时多放一次机会进来 —— 那一次不是重发，而是把「其实装不下」说出来。
      const atFloor = maxTokensCeilingFor(prepared.model) <= MAX_TOKENS_FLOOR
      const shouldHeal = prepared.promptTokens > 0
        && headText !== undefined
        && isParamInvalidFrame(headText)
        && (heal < MAX_CEILING_HEALS || atFloor)
      reader.releaseLock()
      if (!shouldHeal) return { prepared, result, head }
      await result.stream.cancel().catch(() => {})
      if (degradeTokenCeiling(prepared.model) === 0) {
        // max_tokens 已经到地板还被判参数非法，且文案没有点名超窗（超窗在上面
        // 已经先拦截并学习过）。图片/附件把请求体撑到约 10 MB 也回同一个通用码
        // （issue #18）—— 不能把字节问题记成 token 上界，否则会话会被永久拦住。
        logger?.warn(
          `dsh-codearts: ${prepared.model} 在 max_tokens 地板仍被判参数非法，但文案不是超窗 —— 按请求体过大处理，不学习窗口上界`,
        )
        return {
          prepared,
          result: {
            ok: false,
            kind: 'client',
            status: 400,
            message: `${prepared.model}: 上游判定参数非法，但 max_tokens 已降到 ${MAX_TOKENS_FLOOR}，报错里也没有超窗口文案 —— 多半是请求体过大（内联图片/附件过多，上游约 10 MB 就拒）。请减少图片或附件后重试；这不是上下文窗口问题，本次没有记录窗口上界。`,
          },
        }
      }
      logger?.warn(`dsh-codearts: ${prepared.model} 被判参数非法，max_tokens 降档到 ${maxTokensCeilingFor(prepared.model)} 后重发`)
    }
  }

  /**
   * 在**同一个账号**上重发，直到不再被限流或预算耗尽。
   *
   * `untilAt` 由调用方给：它和前面的换号轮换是同一个截止点，不是这段自己重新起算，
   * 否则两段各自 75s 会顶穿宿主的 90s 流空闲超时。
   *
   * 并发槽位是账号级的：有别的号就该换号，等 52s 是最后手段。
   * TPM 是模型级配额：换号只是换个账号撞同一堵墙，只能原地等窗口滑过去 ——
   * 间隔逐次翻倍（3s → 6s → 12s → 24s，封顶 30s），避免在配额已经满的时候
   * 把重试本身也打成一波流量。
   *
   * 「排队」拒绝（issue #10）同理：上游让等一会儿再来，从 5 秒起翻倍重发；
   * 这段等待发生在 POST 被拒之后 —— 还没写给宿主任何字节，重发安全。
   *
   * 命中限流不甩给 pi-ai：429 会被重试 5 次，每次再撞一次限流，越试越满。
   */
  async function openStream(
    credential: CodeArtsResolved,
    raw: string,
    contextWindow: number,
    signal: AbortSignal,
    untilAt: number,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<{ prepared: PreparedChatBody; result: ChatResult; head?: Uint8Array; waitedMs: number }> {
    const started = Date.now()
    let gap = CAP_RETRY_GAP
    let queueGap = queueRetryGapMs
    for (;;) {
      const opened = await openWithCeilingHeal(credential, raw, contextWindow, signal, extraHeaders)
      const waitedMs = Date.now() - started
      if (opened.result.ok || signal.aborted) return { ...opened, waitedMs }
      if (!isQueueableRate(opened.result)) return { ...opened, waitedMs }
      if (isTpmLimit(opened.result)) gap = Math.min(gap * 2, 30_000)
      if (isQueueReject(opened.result)) {
        gap = queueGap
        queueGap = Math.min(queueGap * 2, 30_000)
      }
      if (Date.now() + gap > untilAt) return { ...opened, waitedMs }
      await sleep(gap)
    }
  }

  /** 先交回降档判定读过的那一帧（它是流的开头，丢了就少一段），再接着读剩下的。 */
  async function* drainFrames(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    head?: Uint8Array,
  ): AsyncGenerator<Uint8Array> {
    if (head !== undefined) yield head
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      if (value !== undefined) yield value
    }
  }

  async function chatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestStartedAt = Date.now()
    if (!isJsonContentType(req)) {
      usage?.noteFailure('media_type')
      writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json')
      return
    }
    const raw = (await readBody(req)).toString('utf8')
    await handleChat(raw, res, { kind: 'openai', stream: true, requestStartedAt })
  }

  /** 入站 Anthropic Messages 请求：先转成 OpenAI 请求，再走同一条转发管线。 */
  async function anthropicMessages(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestStartedAt = Date.now()
    if (!isJsonContentType(req)) {
      usage?.noteFailure('media_type')
      writeAnthropicError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json')
      return
    }
    const rawBody = (await readBody(req)).toString('utf8')
    let parsed: AnthropicRequest
    try {
      const candidate: unknown = JSON.parse(rawBody)
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new Error('body must be a JSON object')
      }
      parsed = candidate as AnthropicRequest
    } catch {
      usage?.noteFailure('invalid_json')
      writeAnthropicError(res, 400, 'invalid_request_error', 'Invalid JSON in request body')
      return
    }
    if (!Array.isArray(parsed.messages)) {
      usage?.noteFailure('invalid_request')
      writeAnthropicError(res, 400, 'invalid_request_error', 'messages must be an array')
      return
    }
    const requestedModel = typeof parsed.model === 'string' ? parsed.model : ''
    const upstreamModel = anthropicModelFor(requestedModel)
    const converted = anthropicToOpenaiChat({ ...parsed, model: upstreamModel })
    const anthropicVersion = req.headers['anthropic-version']
    const upstreamHeaders = typeof anthropicVersion === 'string' && anthropicVersion.trim() !== ''
      ? { 'anthropic-version': anthropicVersion.trim() }
      : undefined
    await handleChat(JSON.stringify(converted), res, {
      kind: 'anthropic',
      stream: parsed.stream === true,
      requestedModel: requestedModel || upstreamModel,
      requestStartedAt,
      ...(upstreamHeaders === undefined ? {} : { upstreamHeaders }),
    })
  }

  function anthropicModelFor(requested: string): string {
    const clean = requested.trim().replace(/^codearts\//, '')
    if (clean !== '' && catalog.current().some(model => model.id === clean)) return clean
    const configured = (options.anthropicModel?.() ?? '').trim().replace(/^codearts\//, '')
    return configured || DEFAULT_ANTHROPIC_MODEL
  }

  function visionModelFor(): string {
    const configured = (options.visionModel?.() ?? '').trim()
    return configured || DEFAULT_VISION_MODEL
  }

  /**
   * 归一化 + 视觉回落。
   * 只在内容真的变化时重新序列化，原样请求保持逐字节不变。
   */
  function preprocessChatBody(input: string): string {
    let parsed: Record<string, unknown>
    try {
      const value: unknown = JSON.parse(input)
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return input
      parsed = value as Record<string, unknown>
    } catch {
      return input
    }
    let changed = false
    let current = parsed
    const normalized = normalizeOpenAIChatBody(current)
    if (normalized.changed) {
      current = normalized.body
      changed = true
    }
    const routing = applyVisionRouting(current, {
      models: catalog.current().map(model => ({ id: model.id, supportsImages: model.supportsImages })),
      visionModel: visionModelFor(),
      warn: message => logger?.warn(`dsh-codearts: ${message}`),
    })
    if (routing !== null) {
      current = routing.body
      changed = true
    }
    return changed ? JSON.stringify(current) : input
  }

  async function handleChat(rawInput: string, res: ServerResponse, protocol: ChatProtocolOptions): Promise<void> {
    const requestStartedAt = protocol.requestStartedAt ?? Date.now()
    const raw = preprocessChatBody(rawInput)
    // 上游对「max_tokens 太大」和「prompt 装不下」只会回同一句 "The request param is
    // invalid"。所以出口处先按该模型的 contextWindow 自己判：能压小 max_tokens 就压小，
    // 压不动了就把带数字的具体错误直接回给 DSH，别让一轮请求去换一句黑话。
    let contextWindow = 0
    try {
      const inbound = JSON.parse(raw) as { model?: unknown }
      if (typeof inbound.model === 'string') contextWindow = contextWindowFor(canonicalModel(inbound.model))
    } catch {
      // 解析不了就交给 prepareChatBody 自己的兜底路径
    }
    const checked = prepareChatBody(raw, contextWindow, protocol.upstreamHeaders)
    noteRequestShape(raw, checked.model)
    if (checked.error !== undefined) {
      usage?.noteFailure('context_overflow')
      writeProtocolError(protocol.kind, res, 400, 'context_overflow', checked.error)
      return
    }
    const jsonMode = protocol.kind === 'anthropic' && protocol.stream === false
    const encoder = protocol.kind === 'anthropic'
      ? new AnthropicStreamEncoder(protocol.requestedModel ?? checked.model)
      : undefined
    const controller = new AbortController()
    // ⚠ 必须挂 res，不能挂 req：请求体读完的那一刻 req 就已经 close 过了（实测），
    // 在它之后才挂的 handler 永远不触发 —— 所以「停止生成」以前从来没中止过上游，
    // 华为那边还在继续生成，下一次请求就被压在后面转圈。
    // 客户端提前断开时 res.writableEnded 还是 false，正常收尾才是 true。
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    let ids: string[]
    try {
      const all = await store.ids()
      const paused = new Set(await store.pausedIds())
      pool.sync(all)
      pool.setPaused([...paused])
      pool.setPreferred(await store.pinnedIds())
      ids = all.filter(id => !paused.has(id))
    } catch (error: unknown) {
      usage?.noteFailure('not_signed_in')
      writeProtocolError(protocol.kind, res, 401, 'not_signed_in', String(error))
      return
    }
    if (ids.length === 0) {
      usage?.noteFailure('not_signed_in')
      writeProtocolError(protocol.kind, res, 401, 'not_signed_in', 'no CodeArts account stored; sign in from the CodeArts settings card')
      return
    }
    pool.sync(ids)

    // 先按账号轮换：某个账号的会话槽位被占（要 ~52s 才释放）就换下一个用，
    // 而不是让用户干等 —— 这正是「打断后重新提问」卡住的根因。
    const tried = new Set<string>()
    /** 已经为它强制续期过一次的账号：同一个号只重试一次，避免把 refresh_token 连烧。 */
    const refreshed = new Set<string>()
    let cappedAccount: string | undefined
    let tpmAccount: string | undefined
    let queuedAccount: string | undefined
    let queueWaitedMs = 0
    let localSlotWaitedMs = 0
    let cooldownWaitedMs = 0
    /** 冷却等待时已经先开了 SSE（空帧保活）：之后的失败只能走流内错误帧。 */
    let streamStarted = false
    let lastKind: UpstreamErrorKind | undefined
    let lastAccountId: string | undefined
    let lastStatus = 0
    let lastMessage = ''

    // 轮换与下面的兜底排队共用这一个截止点。冷却等待结束后会重置它（等待已经把
    // 原来的窗口用完，重发需要一份新的尝试预算）。
    let rotateDeadline = Date.now() + CAP_WAIT_LIMIT
    const attempts = Math.min(Math.max(ids.length, ROTATE_MIN_ATTEMPTS), ROTATE_MAX_ATTEMPTS)
    /** 日志里区分并发请求；没开调试时不生成。 */
    const requestTag = debug === undefined ? '' : randomBytes(3).toString('hex')

    /**
     * 多轮：每轮按账号轮换；全被「本地槽位满」挡住就等一个槽位空出来，全在冷却
     * 就等最近一个解冻（issue #8、#22）。以前这里直接落到「没有可用账号」的 429，
     * 并发派发（一次 5 个 subagent）必然误伤。
     */
    for (let round = 0; round < ROTATE_MAX_ROUNDS; round += 1) {
      tried.clear()
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        // 剩下的预算还得够过一次挂号短探（queue.ts 的 maxWaitMs 默认 5 秒）和一次开流，
        // 否则这一试自己就会把截止点拖过去，比直接报错更糟。
        if (Date.now() + ATTEMPT_RESERVE_MS > rotateDeadline) break
        const id = pool.pick(tried)
        if (id === undefined) break
        tried.add(id)
        if (!pool.acquire(id)) {
          debug?.(`acquire miss req=${requestTag} ${id} active=${pool.get(id)?.activeConcurrent ?? '?'}/${pool.get(id)?.maxConcurrent ?? '?'}`)
          continue
        }
        debug?.(`acquire ok req=${requestTag} ${id} active=${pool.get(id)?.activeConcurrent ?? '?'}/${pool.get(id)?.maxConcurrent ?? '?'}`)
        try {
          const credential = await store.resolve(id)
          if (credential === undefined) {
            pool.disable(id, 'no credential')
            continue
          }
          // 挂号只用来提示（底部积分条显示「排队第 N 位」）：实测 chat 请求并不校验
          // 这张票 —— 拿第 535 位的票去 POST，942ms 就开流了。没轮到也照发；
          // 以前在这里白等 20 秒再回 400，就是 issue #10 里那个失败。
          if (queue !== undefined) {
            const gate = await queue.wait(credential, checked.chatId, checked.model, controller.signal)
            if (controller.signal.aborted) return
            if (gate.kind !== 'working') debug?.(`queue ${gate.kind} req=${requestTag} ${id}`)
          }
          const opened = await openWithCeilingHeal(credential, raw, contextWindow, controller.signal, protocol.upstreamHeaders)
          const { prepared, result } = opened
          // 用户点「停止生成」时这次上游调用会以 AbortError 失败。那**不是账号故障**，
          // 必须在这里就返回：放它落到下面的分类里，每打断一次就会把这个账号冷却 30 秒，
          // 几次之后 pick() 选不出账号，表现就是「打断之后再也问不动了」。
          if (controller.signal.aborted) {
            if (result.ok) await result.stream.cancel().catch(() => {})
            return
          }
          if (result.ok) {
            pool.noteSuccess(id)
            serverStreaks.delete(id)
            await pipeToResponse(res, result.stream, controller.signal, { accountId: id, model: prepared.model, startedAt: requestStartedAt }, opened.head, protocol)
            return
          }
          lastKind = result.kind
          lastAccountId = id
          lastStatus = result.status
          lastMessage = result.message
          if (result.kind !== 'server') serverStreaks.delete(id)

          if (isConcurrencyCap(result)) {
            // 账号没坏，只是槽位暂时满了：记一个「优先避开」的提示，换下一个号。
            // 明确**不**冷却 —— 冷却会让它在接下来一分钟彻底不可用，误伤后续请求。
            pool.noteConcurrencyCap(id)
            cappedAccount = id
            continue
          }
          if (isTpmLimit(result)) {
            // TPM 是模型级配额，换号也只是换个账号去撞同一堵墙；原地排队等窗口。
            // 账号本身完全健康，不要标记 capped/冷却。
            tpmAccount = id
            break
          }
          if (isQueueReject(result)) {
            // 上游让「等一会儿再来」：账号和模型都没坏，交给下面的兜底原地退避重发。
            queuedAccount = id
            break
          }
          if (result.kind === 'iam_stale') {
            // token 可能被提前作废，而 expiration 还写着几小时后：强制续期一次，
            // 然后让同一个号再试一次。续期失败时 `forceRefresh` 返回 undefined，
            // 不会像 1.3.0 那样拿同一份死 token 再白打一次上游（issue #8）。
            if (!refreshed.has(id)) {
              refreshed.add(id)
              logger?.warn(`dsh-codearts: ${id} 的 IAM token 被判失效，强制续期后重试`)
              const next = await store.forceRefresh(id, credential.token)
              if (next !== undefined) {
                tried.delete(id)
                continue
              }
            }
            pool.cooldown(id, SERVER_COOLDOWN_MS, result.message)
            continue
          }
          if (result.kind === 'session_dead') {
            // 凭据失效，这个号得重新登录了，换下一个。
            pool.disable(id, result.message)
            continue
          }
          if (result.kind === 'hard_credit') {
            // 积分耗尽是单号属性、不可跨号挪用（issue #20）：换号继续，而不是把
            // 用户的可恢复请求判死。冷却要长 —— 积分不会在一条请求的预算内回来。
            pool.cooldown(id, CREDIT_COOLDOWN_MS, '该账号积分已耗尽（TM.00001050），额度刷新或领取积分后恢复')
            continue
          }
          if (result.kind === 'server') {
            // 5xx 多为瞬时抖动（issue #22 辅建议）：首次只冷却 4s，连续 5xx 翻倍，
            // 封顶到软限流的 30s。内联等待落地后，冷却时长就是用户实打实的等待。
            const streak = (serverStreaks.get(id) ?? 0) + 1
            serverStreaks.set(id, streak)
            const cooldownMs = Math.min(SERVER_COOLDOWN_MS, SERVER_5XX_COOLDOWN_MS * 2 ** Math.min(streak - 1, 10))
            pool.cooldown(id, cooldownMs, result.message)
            debug?.(`server 5xx cooldown account=${id} streak=${streak} ms=${cooldownMs}`)
            break
          }
          if (result.kind === 'gate_rate') {
            // 网关 1 分钟窗口：冷却必须盖过窗口，否则解冻即再撞（issue #22 后续）。
            pool.cooldown(id, gatewayCooldownMs, result.message, 'rate')
            break
          }
          if (result.kind === 'soft_rate') {
            pool.cooldown(id, SERVER_COOLDOWN_MS, result.message, 'rate')
            break
          }
          // 其余（400/404 等）：换号只会拿到同样的错，直接报。
          pool.noteError(id, ERROR_THRESHOLD, ERROR_COOLDOWN_MS, result.message)
          break
        } finally {
          pool.release(id)
          debug?.(`release req=${requestTag} ${id} active=${pool.get(id)?.activeConcurrent ?? '?'}/${pool.get(id)?.maxConcurrent ?? '?'}`)
        }
      }

      if (controller.signal.aborted) break
      if (lastKind !== undefined) {
        // 网关/软限流是「过一会儿再来」的错误。如果这条请求已经等过冷却，说明是
        // 「解冻重发又被撞」—— 继续等下一轮，而不是把已经发出去的 200 响应写成
        // 流内错误：宿主会把它当成功、不再重试，运行直接终止（issue #24 后续）。
        // 首击（还没等过）仍立刻报错交给宿主重试，重试进入后就会内联等待。
        const absorbable = (lastKind === 'gate_rate' || lastKind === 'soft_rate')
          && cooldownWaitedMs > 0
          && cooldownWaitedMs < cooldownWaitBudgetMs
        if (!absorbable) break
        // 还有健康空闲号：换号重发比等冷却快。
        if (pool.hasFreeSlot()) continue
      }
      // 一个号都没选出来：先分辨是「全在冷却」还是「全都只是本地槽位满」。
      // 冷却的解冻时刻精确已知，内联等到那一刻再跑一轮 —— 立刻回 429 只会让宿主
      // 在冷却窗里按固定退避盲试，窗内每一次重试都注定失败（issue #22）。
      // 积分冷却 30 分钟这类等不完的会落到下面的 break，照旧报剩余秒数。
      if (!pool.hasBusyWaitable()) {
        const thawAt = pool.earliestCooldownEnd()
        const waitLeft = cooldownWaitBudgetMs - cooldownWaitedMs
        const thawIn = thawAt === undefined ? 0 : thawAt - Date.now()
        if (thawAt === undefined || waitLeft <= 0) break
        if (thawIn > cooldownWaitStepMs || thawIn > waitLeft) break
        // 等待会吃掉宿主 90 秒空闲死线的预算：等 50 秒后，大上下文请求的首 token
        // 只剩约 40 秒，整单死于 idle timeout（issue #24）。先开流、每 20 秒发一个
        // 空 delta —— 宿主只认可解析的流事件，空帧把死线续上，首 token 拿回完整预算。
        const heartbeat = startHeartbeat(protocol.kind, checked.model, !jsonMode)
        if (!jsonMode) streamStarted = true
        const coolingSince = Date.now()
        debug?.(`cooldown wait start req=${requestTag} thawIn=${thawIn}ms waited=${cooldownWaitedMs}ms`)
        const thawed = await pool.waitForCooldownEnd(thawIn, controller.signal)
        cooldownWaitedMs += Date.now() - coolingSince
        heartbeat.stop()
        debug?.(`cooldown wait ${thawed ? 'done' : 'timeout'} req=${requestTag} waited=${Date.now() - coolingSince}ms`)
        if (!thawed) break
        // 等待把原来的轮换截止点用完了；给等待后的重发一份完整的尝试预算。
        rotateDeadline = Date.now() + CAP_WAIT_LIMIT
        continue
      }
      // 全都只是本地槽位满：等一个槽位空出来再跑一轮；预算从共用截止点里扣，
      // 等待期间不占任何槽位。
      const waitBudget = Math.min(localSlotWaitBudgetMs, rotateDeadline - ATTEMPT_RESERVE_MS - Date.now())
      if (waitBudget <= 0) break
      const waitingSince = Date.now()
      debug?.(`slot wait start req=${requestTag} budget=${waitBudget}ms pool=${pool.list().map(a => `${a.id}:${a.activeConcurrent}/${a.maxConcurrent}`).join(',')}`)
      const got = await pool.waitForFreeSlot(waitBudget, controller.signal)
      localSlotWaitedMs += Date.now() - waitingSince
      debug?.(`slot wait ${got ? 'done' : 'timeout'} req=${requestTag} waited=${Date.now() - waitingSince}ms`)
      if (!got) break
    }

    if (controller.signal.aborted) return

    // 「排队时一直等到轮到」（卡片开关，默认关）：上游明确回排队拒绝时，短退避
    // 换个号也救不了，唯一能做的就是等这张票。见 waitForQueueTurn。
    if (queuedAccount !== undefined && options.waitInQueue?.() === true) {
      await waitForQueueTurn(queuedAccount)
      return
    }

    // 所有账号都撞在上限上：挑一个号原地排队等限流解除。单号时这是唯一的兜底；
    // 号超过尝试次数（>6）时剩下的号这一轮没被碰过，也是走这里排队 —— 那部分靠
    // LRU 在请求之间轮转覆盖（acquire 会推 lastUsed）。
    // 截止点跟轮换共用，所以前面耗掉的时间会从这里的等待里扣掉。
    const queueAccount = cappedAccount ?? tpmAccount ?? queuedAccount
    if (queueAccount !== undefined) {
      if (pool.acquire(queueAccount)) {
        // 上限降档在主循环里已经跑过（learned 表是进程内共享的），这里不再重跑，
        // 只沿用排队等槽位的兜底。
        try {
          const credential = await store.resolve(queueAccount)
          if (credential !== undefined) {
            const opened = await openStream(credential, raw, contextWindow, controller.signal, rotateDeadline, protocol.upstreamHeaders)
            const { result } = opened
            queueWaitedMs = opened.waitedMs
            // 同上：客户端主动中止不算账号故障，不要拿它去回写池状态。
            if (controller.signal.aborted) {
              if (result.ok) await result.stream.cancel().catch(() => {})
              return
            }
            if (result.ok) {
              // 先量样本再复位：noteSuccess 会把 lastCapAt 清零。
              // 这一条是「撞上限后在同一请求里排队等到槽位」，正好是这个号释放槽位的
              // 实测时长；主循环里的普通成功不能当这个样本（见 pool.noteCapRelease）。
              pool.noteCapRelease(queueAccount)
              pool.noteSuccess(queueAccount)
              serverStreaks.delete(queueAccount)
              await pipeToResponse(res, result.stream, controller.signal, { accountId: queueAccount, model: opened.prepared.model, startedAt: requestStartedAt }, opened.head, protocol)
              return
            }
            lastKind = result.kind
            lastAccountId = queueAccount
            lastStatus = result.status
            lastMessage = result.message
          }
        } finally {
          pool.release(queueAccount)
        }
      }
    }

    if (lastKind === undefined) {
      const none = noAccountError(pool.list(), pool.pausedIds())
      usage?.noteFailure(none.kind)
      if (streamStarted) failStream(res, none.message, none.kind)
      else writeProtocolError(protocol.kind, res, none.status, none.kind, none.message)
      return
    }
    // 排队等过就明说等过多久：否则用户不知道插件已经努力过，只会觉得「又失败了」。
    const explanation = protocol.kind === 'anthropic'
      ? (describeNetworkError({ message: lastMessage }) ?? upstreamErrorMessage(lastMessage, lastStatus))
      : upstreamErrorMessage(lastMessage, lastStatus)
    const waits: string[] = []
    if (queueWaitedMs >= 1_000) waits.push(`排队重试 ${Math.round(queueWaitedMs / 1000)} 秒`)
    if (localSlotWaitedMs >= 1_000) waits.push(`等本地槽位 ${Math.round(localSlotWaitedMs / 1000)} 秒`)
    if (cooldownWaitedMs >= 1_000) waits.push(`等冷却解冻 ${Math.round(cooldownWaitedMs / 1000)} 秒`)
    const waited = waits.length > 0 ? `（本地已${waits.join('、')}）` : ''
    const failedKind = isQueueRejectText(lastMessage) ? 'queued' : lastKind
    usage?.noteFailure(failedKind, lastAccountId)
    if (streamStarted) failStream(res, `${explanation}${waited}`, failedKind)
    else writeProtocolError(protocol.kind, res, KIND_STATUS[lastKind], failedKind, `${explanation}${waited}`)

    /**
     * 「一直等到轮到」：提前开流保住宿主连接，轮询这张票直到 working，再发请求。
     *
     * 和上面的兜底通道有一个本质区别：响应头已经发出去了，后面任何失败都**不能再
     * 换号、也不能回 HTTP 状态码**，只能以流内错误帧交代。所以只有上游明确回排队
     * 拒绝时才会走到这里 —— 那时换别的号去撞同一张票也没有意义。
     */
    async function waitForQueueTurn(id: string): Promise<void> {
      const gate = queue
      if (gate === undefined) return
      const credential = await store.resolve(id)
      if (credential === undefined) return
      const waitStartedAt = Date.now()
      const heartbeat = startHeartbeat(protocol.kind, checked.model, !jsonMode)
      if (!jsonMode) streamStarted = true
      try {
        const verdict = await gate.wait(credential, checked.chatId, checked.model, controller.signal, QUEUE_WAIT_LIMIT_MS)
        if (controller.signal.aborted || verdict.kind === 'aborted') return
        if (verdict.kind !== 'working') {
          usage?.noteFailure(verdict.kind === 'error' ? 'queued' : verdict.kind, id)
          failStream(
            res,
            verdict.kind === 'queued'
              ? `等了 ${Math.round(QUEUE_WAIT_LIMIT_MS / 60_000)} 分钟仍未轮到（第 ${verdict.position} 位，共 ${verdict.length} 条）。请稍后重试，或临时切换模型。`
              : verdict.message,
          )
          return
        }
        let acquired = pool.acquire(id)
        if (!acquired) {
          const freed = await pool.waitForFreeSlot(10_000, controller.signal)
          acquired = freed && pool.acquire(id)
        }
        if (!acquired) {
          failStream(res, '轮到排队后本地账号槽位仍被占用，请稍后重试。')
          return
        }
        try {
          const opened = await openStream(credential, raw, contextWindow, controller.signal, Date.now() + 60_000, protocol.upstreamHeaders)
          queueWaitedMs = opened.waitedMs
          if (controller.signal.aborted) {
            if (opened.result.ok) await opened.result.stream.cancel().catch(() => {})
            return
          }
          if (opened.result.ok) {
            pool.noteSuccess(id)
            serverStreaks.delete(id)
            await pipeToResponse(res, opened.result.stream, controller.signal, { accountId: id, model: opened.prepared.model, startedAt: requestStartedAt }, opened.head, protocol)
            return
          }
          usage?.noteFailure(isQueueReject(opened.result) ? 'queued' : opened.result.kind, id)
          const waitedSec = Math.round((Date.now() - waitStartedAt) / 1000)
          const suffix = waitedSec >= 1 ? `（本地已排队 ${waitedSec} 秒）` : ''
          failStream(res, `${upstreamErrorMessage(opened.result.message, opened.result.status)}${suffix}`, opened.result.kind)
        } finally {
          pool.release(id)
        }
      } finally {
        heartbeat.stop()
      }
    }

    /**
     * 等待期间的空帧：宿主只看「可解析的流事件」续空闲计时（SSE 注释不算），
     * 空 delta 不产生任何可见文字，但足以让连接活着。
     */
    function startHeartbeat(kind: ProtocolKind, model: string, allowStream: boolean): { stop: () => void } {
      if (!allowStream) return { stop: () => {} }
      if (!res.headersSent) {
        res.writeHead(200, sseHeaders())
      }
      const beat = (): void => {
        if (!res.writable || res.writableEnded) return
        if (kind === 'anthropic') {
          // pi-ai 忽略 ping 事件（不在它的消息事件集合内），标准 Anthropic SDK 也认识；
          // 用 ping 代替 OpenAI 的空 delta 保住宿主连接。
          res.write(formatSse('ping', { type: 'ping' }))
          return
        }
        res.write(`data: ${JSON.stringify({
          id: 'codearts-queue',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: null }],
        })}\n\n`)
      }
      beat()
      const timer = setInterval(beat, QUEUE_HEARTBEAT_MS)
      timer.unref?.()
      return { stop: () => clearInterval(timer) }
    }

    /** 响应头已经发出之后的失败：只能作为流内错误帧交代，不能再改状态码。 */
    function failStream(response: ServerResponse, message: string, code = 'queued'): void {
      if (!response.writable || response.writableEnded) return
      if (protocol.kind === 'anthropic') {
        if (jsonMode) {
          writeAnthropicError(response, 502, 'api_error', message)
          return
        }
        if (encoder !== undefined) {
          const type = code === 'soft_rate' || code === 'gate_rate' || code === 'queued'
            ? 'rate_limit_error'
            : code === 'session_dead' || code === 'iam_stale'
              ? 'authentication_error'
              : 'api_error'
          const text = encoder.emitError(message, type)
          if (text !== '') response.write(text)
        }
        response.end()
        return
      }
      response.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }],
        error: { code, message },
      })}\n\n`)
      response.end('data: [DONE]\n\n')
    }
  }

  /**
   * 记下一帧里的上游流内错误。判据宽松（帧文本含 "error" 才解析），解析不出来就忽略 ——
   * 诊断不能影响转发。
   */
  function logInStreamError(frame: string, model: string): void {
    try {
      const payload = frame.startsWith('data:') ? frame.slice(5).trim() : frame
      const ev = JSON.parse(payload) as { error?: { code?: unknown; message?: unknown } }
      if (ev.error === undefined) return
      const code = String(ev.error.code ?? '')
      const message = String(ev.error.message ?? '').slice(0, 200)
      // `code=` 这种 key=value 会被宿主的日志脱敏器整段打成 `****`，而上游错误码
      // 不是密钥、正是排查最需要的那一项。换个写法避开它（issue #20）。
      logger?.error(`dsh-codearts: 上游流内报错 model=${model} 错误码 ${code} msg=${message}`)
    } catch {
      // 帧被切断或不是 JSON：忽略
    }
  }

  /** 把 OpenAI SSE 聚合为一个完整响应（Anthropic 非流式路径使用）。 */
  function aggregateOpenAIStream(chunks: readonly OpenAIChatStreamChunk[]): OpenAIChatResponse {
    let id: string | undefined
    let model: string | undefined
    let content = ''
    let reasoning = ''
    let finishReason: string | null = null
    let usage: OpenAIChatUsage | undefined
    const contentBlocks: OpenAIChatResponseContentBlock[] = []
    type ToolBlock = Extract<OpenAIChatResponseContentBlock, { type: 'tool_use' }>
    const toolCalls = new Map<number, ToolBlock>()
    const toolArgumentFragments = new Map<number, string[]>()
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') continue
      if (typeof chunk.id === 'string' && chunk.id !== '') id = chunk.id
      if (typeof chunk.model === 'string' && chunk.model !== '') model = chunk.model
      if (chunk.usage) usage = chunk.usage
      const choice = chunk.choices?.[0]
      if (!choice) continue
      const delta = (choice.delta ?? {}) as Record<string, unknown>
      const reasoningDelta = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : ''
      if (reasoningDelta !== '') {
        reasoning += reasoningDelta
        const last = contentBlocks[contentBlocks.length - 1]
        if (last?.type === 'thinking') last.thinking += reasoningDelta
        else contentBlocks.push({ type: 'thinking', thinking: reasoningDelta })
      }
      if (typeof delta.content === 'string') {
        content += delta.content
        if (delta.content !== '') {
          const last = contentBlocks[contentBlocks.length - 1]
          if (last?.type === 'text') last.text += delta.content
          else contentBlocks.push({ type: 'text', text: delta.content })
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const raw of delta.tool_calls as readonly unknown[]) {
          if (!raw || typeof raw !== 'object') continue
          const tc = raw as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }
          const index = typeof tc.index === 'number' ? tc.index : 0
          let entry = toolCalls.get(index)
          if (entry === undefined) {
            entry = { type: 'tool_use', id: '', name: '', arguments: '' }
            toolCalls.set(index, entry)
            contentBlocks.push(entry)
          }
          if (typeof tc.id === 'string' && tc.id !== '') entry.id = appendToolFragment(entry.id, tc.id)
          if (typeof tc.function?.name === 'string') entry.name = appendToolFragment(entry.name, tc.function.name)
          if (typeof tc.function?.arguments === 'string') {
            const fragments = toolArgumentFragments.get(index) ?? []
            fragments.push(tc.function.arguments)
            toolArgumentFragments.set(index, fragments)
            entry.arguments = resolveToolArgumentFragments(fragments).args
          }
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason
    }
    const message: {
      role: string
      content: string | null
      reasoning_content?: string
      content_blocks?: OpenAIChatResponseContentBlock[]
      tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
    } = {
      role: 'assistant',
      content: content || null,
      ...(reasoning !== '' ? { reasoning_content: reasoning } : {}),
      ...(contentBlocks.length > 0 ? { content_blocks: contentBlocks } : {}),
    }
    if (toolCalls.size > 0) {
      message.tool_calls = [...toolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, value]) => ({
          id: value.id,
          type: 'function',
          function: { name: value.name, arguments: value.arguments },
        }))
    }
    return {
      ...(id === undefined ? {} : { id }),
      ...(model === undefined ? {} : { model }),
      choices: [{ message, finish_reason: finishReason }],
      ...(usage === undefined ? {} : { usage }),
    }
  }

  /** 把上游 SSE 按事件边界转发给 DSH，直到流结束或被中止。 */
  async function pipeToResponse(
    res: ServerResponse,
    stream: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    attribution?: { accountId: string; model: string; startedAt?: number },
    head?: Uint8Array,
    protocol?: ChatProtocolOptions,
  ): Promise<void> {
    const isAnthropic = protocol?.kind === 'anthropic'
    const jsonMode = isAnthropic && protocol?.stream === false
    const encoder = isAnthropic
      ? new AnthropicStreamEncoder(protocol?.requestedModel ?? attribution?.model ?? '')
      : undefined
    const fallbackModel = protocol?.requestedModel ?? attribution?.model ?? ''
    const jsonChunks: OpenAIChatStreamChunk[] = []
    let jsonError: string | undefined
    // 「一直等到轮到」会在等票期间先发头 + 空帧保活；那时这里不能再写一次头。
    if (!jsonMode && !res.headersSent) {
      res.writeHead(200, sseHeaders())
    }
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    // 这次请求记一次账：拿不到 usage 帧（被中止、上游没回）时，请求数也要算上。
    if (usage !== undefined && attribution !== undefined) {
      usage.noteRequest(attribution.accountId, attribution.model)
    }
    // 上游流里可能已经带了终止帧（openAIDone）。收尾时只在没写过的情况下补，
    // 否则下游会连续收到两个 data: [DONE]。
    let sawDone = false
    /** 首个真正写出的帧记一次 TTFT；之后不再记。 */
    let firstFrame = true
    let ended = false
    const markFirstFrame = (): void => {
      if (!firstFrame) return
      firstFrame = false
      if (usage !== undefined && attribution?.startedAt !== undefined) {
        usage.noteLatency(Date.now() - attribution.startedAt)
      }
    }
    const finish = (): void => {
      if (ended || !res.writable || res.writableEnded) return
      ended = true
      if (jsonMode) {
        if (jsonError !== undefined) {
          writeAnthropicError(res, 502, 'api_error', jsonError)
          return
        }
        let message: ReturnType<typeof openaiChatToAnthropic>
        try {
          message = openaiChatToAnthropic(aggregateOpenAIStream(jsonChunks), fallbackModel)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          writeAnthropicError(res, 502, 'api_error', detail)
          return
        }
        markFirstFrame()
        writeJson(res, 200, message)
        return
      }
      if (encoder !== undefined) {
        const tail = encoder.finalize()
        if (tail !== '') {
          markFirstFrame()
          if (res.writable) res.write(tail)
        }
        res.end()
        return
      }
      res.end(sawDone ? undefined : 'data: [DONE]\n\n')
    }
    try {
      for await (const value of drainFrames(reader, head)) {
        buf += decoder.decode(value, { stream: true })
        // 按 SSE 事件边界（空行）切分
        let idx: number
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          if (!frame) continue
          if (frame.trim() === 'data: [DONE]') sawDone = true
          // 参数类错误上游是放在**流内** error_code 帧里回的（HTTP 仍 200），它绕过了
          // chatStream 的错误分类，在插件侧本来完全不可见 —— 用户只看到 PI_AI_ERROR。
          if (frame.includes('"error"')) logInStreamError(frame, attribution?.model ?? '')
          // usage 帧形如 {"choices":[],"usage":{...}}，只在记账时解析，别影响转发。
          if (usage !== undefined && attribution !== undefined && frame.includes('"usage"')) {
            recordFrameUsage(frame, attribution)
          }
          if (jsonMode) {
            const trimmed = frame.trim()
            const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
            if (payload === '' || payload === '[DONE]') continue
            try {
              const parsed = JSON.parse(payload) as OpenAIChatStreamChunk & { error?: { message?: unknown; code?: unknown } }
              if (parsed !== null && typeof parsed === 'object') {
                if (parsed.error !== undefined && parsed.error !== null) {
                  jsonError = typeof parsed.error.message === 'string' && parsed.error.message !== ''
                    ? parsed.error.message
                    : JSON.stringify(parsed.error)
                }
                jsonChunks.push(parsed)
              }
            } catch {
              // 半帧/非 JSON：忽略
            }
            continue
          }
          if (encoder !== undefined) {
            const text = encoder.pushSseFrame(frame)
            if (text !== '') {
              markFirstFrame()
              if (res.writable) res.write(text)
            }
            continue
          }
          if (res.writable) {
            markFirstFrame()
            res.write(frame + '\n\n')
          }
        }
      }
      finish()
    } catch (error: unknown) {
      // 用户点「停止生成」也会走到这里，那不是故障，别刷日志。
      if (!signal.aborted) {
        logger?.warn('dsh-codearts: upstream stream failed mid-flight', error)
      }
      if (jsonMode) {
        if (!res.headersSent && !signal.aborted) {
          const detail = error instanceof Error ? error.message : String(error)
          writeAnthropicError(res, 502, 'api_error', describeNetworkError(error) ?? `Upstream stream ended early: ${detail}`)
        }
        return
      }
      if (encoder !== undefined && !signal.aborted) {
        const text = encoder.handleStreamError(error)
        if (text !== '' && res.writable) {
          markFirstFrame()
          res.write(text)
        }
      }
      finish()
    }
  }

  /** 从一帧 SSE 文本里取 usage 计入账本（解析失败就算了，不能影响转发）。 */
  function recordFrameUsage(frame: string, attribution: { accountId: string; model: string }): void {
    if (usage === undefined) return
    for (const line of frame.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (payload === '' || payload === '[DONE]') continue
      try {
        const parsed = JSON.parse(payload) as { usage?: Record<string, unknown> }
        if (parsed.usage !== undefined && parsed.usage !== null) {
          usage.noteUsage(attribution.accountId, attribution.model, parsed.usage)
          // 留一份原样副本给 /debug：字段名就是答案，只留最近几帧。
          recentUsages.push({
            at: Date.now(),
            accountId: attribution.accountId,
            model: attribution.model,
            usage: parsed.usage,
          })
          while (recentUsages.length > USAGE_PROBE_LIMIT) recentUsages.shift()
        }
      } catch {
        // 半帧/非 JSON：忽略
      }
    }
  }

  return {
    ready,
    baseUrl,
    token: () => SHARED_SECRET,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(() => resolve())
      server.closeAllConnections()
      server.once('error', reject)
    }),
  }
}
