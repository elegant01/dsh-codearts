/**
 * CodeArts models for DeepSeek Harness. The plugin registers a `codearts`
 * provider that forwards requests to CodeArts' OpenAI-compatible chat endpoint
 * through a local loopback shim.
 *
 * Sign-in is a full Huawei Cloud OAuth2 flow (PKCE + DPoP + local callback)
 * that exchanges the authorization code for an STS credential — a
 * `security_token` plus temporary AK/SK, which the chat request signs with
 * SDK-HMAC-SHA256. Pasting a bare `security_token` in the settings card remains
 * as a degraded path: without AK/SK the signature cannot be produced, so the
 * gateway rejects the chat.
 *
 * The model catalog is seeded statically and refreshed by dynamic discovery
 * (`src/discovery.ts`): the plugin asks CodeArts for the account's real model
 * list on startup and hourly, and falls back to the seed when that fails.
 *
 * Reasoning levels come from upstream's `thinking-variants` catalog (only the
 * models it names, e.g. GLM-5.2 → high/max). While a request waits for its
 * stream, the shim also polls the upstream queue position for the dock.
 *
 * @module dsh-codearts
 */

import type { Context } from '@deepseek-ai/cordis'
import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-authorization'
import type {} from '@deepseek-ai/dsh-credentials'
import type { CredentialKey } from '@deepseek-ai/dsh-credentials/types'
import { AKSK_ACCOUNT_ID, CodeArtsAccountStore, codeartsAccountsPath, codeartsDebugLogPath, codeartsRefreshLogPath } from './auth.ts'
import { CodeArtsAccountPool, DEFAULT_MAX_CONCURRENT } from './account-pool.ts'
import {
  catalogSignature,
  CodeArtsCatalog,
  filterEnabledModels,
  isBenefitModel,
  setDiscoveredBenefitModels,
  withContextWindowOverride,
  withMaxTokensOverride,
  type CodeArtsModelInfo,
} from './catalog.ts'
import { refreshCatalog } from './discovery.ts'
import { installDirectNetworkPolicy } from './http.ts'
import { loadModelsSnapshot, persistModelsSnapshot } from './model-snapshot.ts'
import { CodeArtsUsageTracker, codeartsUsagePath } from './usage.ts'
import {
  codeartsAutoClaimPath,
  localDayKey,
  readAutoClaimLedger,
  recordAutoClaim,
  writeAutoClaimLedger,
  type CodeArtsAutoClaimLedger,
  type CodeArtsAutoClaimRecord,
} from './autoclaim.ts'
import { CodeArtsQueueGate } from './queue.ts'
import { CodeArtsCreditCache } from './credits.ts'
import { createCodeArtsAdapter, CODEARTS_PROVIDER, type CodeArtsApiProtocol } from './adapter.ts'
import { probePiAiCompat } from './pi-ai-compat.ts'
import { createCodeArtsShim, DEFAULT_ANTHROPIC_MODEL, recentRequestShapes, recentUsageShapes } from './shim.ts'
import { DEFAULT_VISION_MODEL } from './vision-routing.ts'
import { registerCodeArtsStatusRoute, runInteractiveLogin, summarizeClaims } from './web-status.ts'
import type {
  CodeArtsAccountCredits,
  CodeArtsClaimAccountResult,
  CodeArtsClaimResult,
  CodeArtsDockFlags,
  CodeArtsKeeperView,
} from './web-status.ts'
import { installSettingsSectionCompat, resolveSettingsNamespaceCompat, writeSettingsDictKey } from './settings-compat.ts'
import {
  KEEPER_STALE_MS,
  clearKeeperHandoff,
  keeperHandoffRecent,
  keeperLogPath,
  keeperNextPassAt,
  keeperScriptPath,
  keeperStats,
  spawnKeeper,
  stopKeeper as stopKeeperProcess,
} from './keeper.ts'
import { CODEARTS_VERSION } from './version.ts'

export { CODEARTS_PROVIDER, createCodeArtsAdapter, type CodeArtsAdapter } from './adapter.ts'
export { createCodeArtsShim, type CodeArtsShim } from './shim.ts'
export {
  FALLBACK_CODEARTS_MODELS,
  CodeArtsCatalog,
  filterEnabledModels,
  type CodeArtsModelInfo,
} from './catalog.ts'
export {
  codeartsAuthPath,
  codeartsAccountsPath,
  CodeArtsAccountStore,
  CodeArtsCredentialStore,
  type CodeArtsAccountSummary,
  type CodeArtsCredential,
} from './auth.ts'
export { CodeArtsAccountPool, type AccountRuntime } from './account-pool.ts'
export {
  BENEFIT_GATEWAY_HOST,
  CodeArtsCreditCache,
  fetchCredits,
  parseCreditStatistics,
  parseTokenBalance,
  type CodeArtsCreditCategory,
  type CodeArtsCredits,
  type CodeArtsCreditSnapshot,
  type CodeArtsCreditState,
  type CodeArtsTokenQuota,
} from './credits.ts'
export {
  CodeArtsUsageTracker,
  codeartsUsagePath,
  type UsageSnapshot,
  type UsageTotals,
} from './usage.ts'
import { claimDailyWelfare, setMaxTokenOverride, setMaxTokenOverrides } from './upstream.ts'
export { discoverModels, refreshCatalog, type DiscoveryOutcome } from './discovery.ts'
export {
  SNAP_HOST,
  chatStream,
  prepareChatBody,
  canonicalModel,
  fetchModels,
  maxTokensCeilingFor,
  type ModelDiscoveryResult,
  type UpstreamErrorKind,
} from './upstream.ts'

/** Stable Cordis plugin name. */
export const name = 'llm-codearts'

/** The llm service is required before the provider can register. */
export const inject = ['llm']

/** Settings namespace owning the configuration card. */
export const CODEARTS_SETTINGS_NS = 'codearts' as SettingsNamespace

/** Plugin configuration. */
export interface Config {
  /** Allowlist of CodeArts model ids offered in the model pickers. */
  enabledModels?: string[]
  /**
   * 按模型 id 强制覆盖 `contextWindow`（id 大小写不敏感，值 = tokens）。
   *
   * 动态发现给的是上游/网关的标称值，免费档的真实窗口可能远小于它、还会漂
   * （issue #9：deepseek-v4.1-flash-1017 标称 1M、实测 ≈49 万）。覆盖值压过发现值；
   * 进程内按实测学到的上界仍会在此基础上继续往下钳。
   */
  contextWindowOverrides?: Record<string, number>
  /**
   * 按模型 id 强制覆盖 `maxTokens`（单次输出上限，id 大小写不敏感，issue #15）。
   *
   * 企业自定义模型实测能到 128K，而插件全局天花板是 65536（2026-09-30 对福利模型
   * 实测的值）。覆盖值直接作为该模型的天花板、可越过那道墙；设过头的值仍由
   * 「400 → 折半重发」的降档机制自愈。
   */
  maxTokensOverrides?: Record<string, number>
  /**
   * 每个账号的本地并发上限（issue #16），缺省 2。
   *
   * 上游会话槽位随套餐不同：个人免费档实测 3、企业版实测 5（上游报错原话
   * 「并发会话数已达上限(5个)」）。默认留 1 个给 CodeArts 网页端，所以是 3−1；
   * 企业档用户调大才能用上闲置的并行槽位。改完立即生效，无需重启。
   */
  maxConcurrentPerAccount?: number
  /**
   * 按**账号**覆盖并发上限（账号 id → 并发数，issue #16 后续）。
   *
   * 上游配额按账号算：一个号可能个人档（3 个会话）、另一个企业档（5 个）。
   * 没写在这里的号用 `maxConcurrentPerAccount`（默认 2）。卡片上每张账号卡各有一个
   * −/＋，改的就是这张表；也可以直接写配置。
   */
  maxConcurrentOverrides?: Record<string, number>
  /**
   * 宿主的请求重试预算（issue #14）。
   *
   * 账号撞上软限流/5xx 会被冷却 30s，期间所有请求回 429 交给宿主重试。宿主的
   * 默认预算（5 次指数退避 ≈15.5s）跨不过前段 30s 窗口，会变成可见的轮次失败；
   * 插件默认已对齐到 8 次（≈45.5s），这里允许按需调整。值在注册 provider 时被
   * 宿主快照，改了要重载插件才生效。
   */
  retryPolicy?: { maxRetries?: number; initialDelayMs?: number; maxDelayMs?: number }
  /**
   * Wire protocol between DSH's pi-ai adapter and the internal loopback shim.
   * Defaults to `anthropic-messages` (DSH's preferred protocol); set to
   * `openai-completions` to fall back. Snapshot at provider registration, so a
   * change requires reloading the plugin.
   */
  apiProtocol?: CodeArtsApiProtocol
  /** Fallback CodeArts model for Anthropic requests whose model name is unknown (default glm-5.3-flash). */
  anthropicModel?: string
  /** Vision model used when a text-only model receives a new image (default glm-5.3-flash). */
  visionModel?: string
  /** 对话输入框下方那行「积分 N」是否显示。缺省 = 显示（老配置不改行为）。 */
  showCreditDock?: boolean
  /** 等上游开流时那行「排队第 N 位」是否显示。缺省 = 显示。 */
  showQueueDock?: boolean
  /**
   * 是否在 DSH 侧边栏的图标列里加一个 CodeArts 图标（点开在中间列显示整页版卡片）。
   *
   * 缺省 = **不显示**：图标列是全宿主共用的资源，每个插件都默认占一格很快就会挤满，
   * 而「设置 → 插件」里本来就能看到同一张卡片，所以这一格交给用户自己决定要不要。
   */
  showSidebarPanel?: boolean
  /**
   * 是否在 DSH 设置左侧导航里加一个 CodeArts 入口（点开是整页版卡片）。
   *
   * 缺省 = **显示**。插件自带的配置页挂在「内置插件 → bundle 详情页」里，这条路径
   * 对第一次用的人基本等于找不到（issue #7）。设置导航本来就是按插件分组的，
   * 多一项不会挤占主界面，所以缺省开；不想要的人可以在卡片的「显示」页关掉。
   */
  showSettingsEntry?: boolean
  /**
   * 对话底部的「Model 模型 · x 倍率 · 排队」这几段是否显示。缺省 = 显示。
   *
   * 只管 **Model 及其右侧**：`Provider CodeArts` 是插件的身份标识，永远显示，
   * 不受这个开关控制。关掉之后那一行是 `积分 24,091 · Provider CodeArts`。
   */
  showModelDetailDock?: boolean
  /**
   * 后台自动领取每日签到积分（多账号逐个领）。缺省 = **关**。
   *
   * 缺省关的理由不是"收益小"，而是：这个开关会在用户看不见的时候动他的账号余额，
   * 默认替他打开不合适。打开后每次启动 30 秒试一轮，领不到再退避重试（最多 3 次），
   * 结果会留在卡片上给用户看。
   */
  autoClaim?: boolean
  /**
   * 常驻凭证守护进程：让 refresh_token 在 **DSH 关掉之后**也继续被续期。
   *
   * 缺省 = **关**。理由：它会在 DSH 之外留一个后台进程（用宿主 exe 以 node 形态跑，
   * 不额外依赖 node 安装），属于用户应当知情并主动选择的东西，不能默认替他开。
   * 打开后卡片上会显示它的 pid，并给一个「结束」按钮。
   */
  keepAliveDaemon?: boolean
  /**
   * 「排队时一直等到轮到」（issue #10）。缺省 = **关**。
   *
   * 打开后，上游明确回排队拒绝时插件不再直接报错，而是提前打开 SSE、每 20 秒发
   * 一个空帧保住连接（宿主的 90 秒空闲超时只认可解析事件），轮询排队位置直到
   * 轮到，最长等 15 分钟。代价：等待期间界面上已经开始「回复」，属于用户知情后
   * 主动选择的行为，所以不默认开。
   */
  queueWaitUntilReady?: boolean
  /**
   * SM4-GCM 传输加密（参考 CodeArts CLI 26.12.8.5）。缺省 = **关**。
   *
   * 打开后 OpenAI 与 Anthropic 两条入站协议发出的上游聊天请求都会先协商
   * P-256 会话密钥并加密请求体、解密响应；协商/加密失败自动回退明文。
   */
  transportEncrypt?: boolean
}

interface VolatileValue<T> {
  get: () => T
}

function unwrapVolatileValue<T>(value: unknown): T {
  if (typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function') {
    return (value as VolatileValue<T>).get()
  }
  return value as T
}

function unwrapConfig(value: unknown): Config {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value)) out[key] = unwrapVolatileValue(field)
  return out as Config
}

export const Config: z<Config> = z.object({
  enabledModels: z.array(z.string()).description('Model ids offered in the model pickers (empty means every model)').volatile(),
  contextWindowOverrides: z.dict(z.natural()).description('Per-model contextWindow overrides (model id → tokens). Discovery reports the nominal server window, which the free tier may not actually serve (issue #9); an override wins over it, and the in-process learned upper bound still clamps it.').volatile(),
  maxTokensOverrides: z.dict(z.natural()).description('Per-model max output tokens (model id → tokens, issue #15). The override becomes that model\'s ceiling and may exceed the 65536 global cap; rejected values still self-heal by halving the ceiling.').volatile(),
  maxConcurrentPerAccount: z.natural().default(DEFAULT_MAX_CONCURRENT).description('Default per-account in-flight request cap (default 2). Upstream session slots depend on the plan: measured 3 on the free tier and 5 on enterprise (issue #16); leave one spare for the CodeArts web console. Applies immediately.').volatile(),
  maxConcurrentOverrides: z.dict(z.natural()).description('Per-account overrides of the concurrency cap (account id → slots, issue #16). Accounts listed here ignore maxConcurrentPerAccount; the card stepper on each account writes this map.').volatile(),
  retryPolicy: z.object({
    maxRetries: z.natural(),
    initialDelayMs: z.natural(),
    maxDelayMs: z.natural(),
  }).description('Host retry budget for this provider (issue #14). Defaults to 8 retries (≈45.5s of backoff) so it outlasts the 30s account cooldown; changes apply after the plugin reloads.').volatile(),
  apiProtocol: z.union(['openai-completions', 'anthropic-messages']).default('anthropic-messages').description('Wire protocol between the DSH pi-ai adapter and the internal loopback shim. Defaults to anthropic-messages; changes apply after the plugin reloads.').volatile(),
  anthropicModel: z.string().default(DEFAULT_ANTHROPIC_MODEL).description('Fallback CodeArts model for Anthropic requests whose model name is not in the catalog (default glm-5.3-flash). Applies immediately.').volatile(),
  visionModel: z.string().default(DEFAULT_VISION_MODEL).description('Vision model used when a text-only CodeArts model receives a new image (default glm-5.3-flash). Applies immediately.').volatile(),
  showCreditDock: z.boolean().default(true).description('Show the remaining-credits line under the chat input box').volatile(),
  showQueueDock: z.boolean().default(true).description('Show the upstream queue position under the chat input box').volatile(),
  showSidebarPanel: z.boolean().default(false).description('Show a CodeArts icon in the DSH sidebar icon column, opening this page in the middle column').volatile(),
  showSettingsEntry: z.boolean().default(true).description('Show a CodeArts entry in the left navigation of DSH Settings (default: shown)').volatile(),
  showModelDetailDock: z.boolean().default(true).description('Show "Model … · x ratio" on the line under the chat input box (Provider CodeArts always shows)').volatile(),
  autoClaim: z.boolean().default(false).description('Automatically claim the daily sign-in credits for every signed-in account').volatile(),
  keepAliveDaemon: z.boolean().default(false).description('Keep a detached background process that refreshes the OAuth credential while DSH is closed').volatile(),
  queueWaitUntilReady: z.boolean().default(false).description('When upstream rejects with "queued", keep the stream alive and wait up to 15 minutes for a turn instead of failing (issue #10)').volatile(),
  transportEncrypt: z.boolean().default(false).description('Encrypt CodeArts chat requests with SM4-GCM (P-256 key exchange, both protocols). Off by default; negotiation/encryption failures fall back to signed plaintext.').volatile(),
}) as unknown as z<Config>

function settingsCompatNamespace(ctx: Context): SettingsNamespace {
  return resolveSettingsNamespaceCompat(ctx, ctx.get('settings'), CODEARTS_SETTINGS_NS)
}

/**
 * 每账号并发上限的兜底解析：坏值（0 / 负数 / NaN）回默认，别把池子锁成 0 槽。
 * 上限 16 是拍得住的宽松值 —— 真实套餐最多也就个位数，再大只说明用户乱填。
 */
function concurrencyCap(value: number | undefined): number {
  const n = value === undefined ? DEFAULT_MAX_CONCURRENT : Math.floor(value)
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 16) : DEFAULT_MAX_CONCURRENT
}

/** 按账号覆盖表：坏值丢掉、逐项钳制（值来自用户写的配置）。 */
function concurrencyCaps(value: Readonly<Record<string, number>> | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, cap] of Object.entries(value ?? {})) {
    const id = key.trim()
    if (id === '') continue
    if (typeof cap !== 'number' || !Number.isFinite(cap)) continue
    out[id] = Math.min(Math.max(1, Math.floor(cap)), 16)
  }
  return out
}

export async function apply(ctx: Context, rawConfig: Config): Promise<void> {
  const config = unwrapConfig(rawConfig)
  // CodeArts 必须直连：代理环境变量会让 TLS 握手被本地代理重置。
  installDirectNetworkPolicy()
  // 输出上限覆盖是模块级状态（`upstream.maxTokensCeilingFor` 在 shim 的两道钳制里查它），
  // 首轮发现与本进程的第一条请求就要用上，所以先灌进去（issue #15）。
  setMaxTokenOverrides(config.maxTokensOverrides)
  const accountsPath = codeartsAccountsPath()
  /**
   * 续期失败日志。
   *
   * 宿主对插件的 `info`/`debug` 没有任何出口，`warn` 会变成系统通知 —— 一次网络抖动
   * 就弹一次窗口显然不行。所以失败原因写插件自己的文件（issue #8 里 03:22 那次续期
   * 失败就是因为零日志而永远无法取证）。1MB 截断重来，避免长期运行无限增长。
   */
  const appendRefreshLog = (message: string): void => {
    try {
      const path = codeartsRefreshLogPath()
      try {
        if (statSync(path).size > 1_000_000) writeFileSync(path, '')
      } catch {
        // 文件还不存在：append 会创建它。
      }
      appendFileSync(path, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 })
    } catch {
      // 日志写不进去不能影响续期本身。
    }
  }
  // 多账号：池与账号文档分离——文档管凭证，池管「谁现在能接活」。
  const store = new CodeArtsAccountStore(accountsPath, undefined, { log: appendRefreshLog })
  const pool = new CodeArtsAccountPool([], { maxConcurrent: concurrencyCap(config.maxConcurrentPerAccount) })
  /** 卡片按号显示的「默认并发 + 按账号覆盖」（配置可能因旧宿主不刷新，所以单独记一份）。 */
  let concurrencyNow = concurrencyCap(config.maxConcurrentPerAccount)
  let concurrencyCapsNow = concurrencyCaps(config.maxConcurrentOverrides)
  pool.setAccountCaps(concurrencyCapsNow)
  const catalog = new CodeArtsCatalog()
  /**
   * 上一次广播给宿主的前端目录签名（issue #28）。
   *
   * 浏览器的模型目录是进程内缓存，只有 `llm/models-updated` / `settings/document-updated`
   * 等少数事件会让它重算；启动时浏览器抢在首轮发现之前拉目录，拿到的空目录会被缓存
   * 到下一次设置写入。发现完成后必须主动广播，否则「`doctor` 一切正常、模型选择器里
   * 却没有 CodeArts」会一直挂到用户去设置里保存一次。
   *
   * 签名从空串起步：重启后首轮发现只要拿到非空目录就一定会广播一次，与目录是否
   * 和上个进程相同无关。老宿主没有这个事件（cordis 按名字派发），emit 无害。
   */
  let announcedCatalog = ''
  // 上一次成功发现的快照：只在有已存账号时加载（登出后不拿旧名单冒充可用模型），
  // 首轮发现成功就会覆盖它。
  try {
    if ((await store.list()).length > 0) {
      const snapshot = loadModelsSnapshot()
      if (snapshot !== null) {
        catalog.set(snapshot.models)
        setDiscoveredBenefitModels(snapshot.models.filter(model => model.benefit === true).map(model => model.id))
        ctx.logger.debug(`dsh-codearts: loaded ${snapshot.models.length} models from the last snapshot`)
      }
    }
  } catch {
    // 快照损坏或读盘失败都不能阻断插件启动。
  }
  const announceCatalog = (): void => {
    const signature = catalogSignature(catalog.current())
    if (signature === announcedCatalog) return
    announcedCatalog = signature
    ctx.emit('llm/models-updated', CODEARTS_PROVIDER)
  }
  // 用量账本：记本机经插件发出的请求（账号总额度见 credits.ts，这里只记本机）。
  const usage = new CodeArtsUsageTracker({ path: codeartsUsagePath() })
  // 上游排队位置：shim 在等开流时 start/stop，底部积分条轮询 /queue 读快照。
  const queue = new CodeArtsQueueGate()
  // 积分：CodeArts **有**积分接口（2026-10 从官方 Agent 客户端挖出，见 credits.ts）。
  const credits = new CodeArtsCreditCache()

  /** /status 是卡片与对话底部都会轮询的接口，积分慢请求不能把它拖成转圈。 */
  const CREDIT_TIMEOUT_MS = 8_000

  /** 最近一次 loadCredits 见到的「当前账号」（order 第一个）；还没拉过积分时 undefined。 */
  let currentCreditAccountId: string | undefined

  /**
   * 领取签到积分的单号预算。福利中心偶尔很慢（要拉活动列表再认领），给足 20 秒，
   * 但必须有个上限：自动领取是在后台跑的，卡死的请求会把这个号的后续重试全堵住。
   */
  const CLAIM_TIMEOUT_MS = 20_000

  /**
   * 拉一次积分（每个账号各自一份）。
   *
   * 积分是**账号级**属性：多账号下每个号的余额、到期、签到状态都不同，所以逐号
   * 并发拉、逐号缓存（缓存键就是账号 id）。一个号失败只影响它自己那一份。
   */
  const loadCredits = async (signal?: AbortSignal): Promise<CodeArtsAccountCredits[]> => {
    const ids = await store.ids()
    // 记下「当前账号」（order 第一个）——modelMetrics 同步供给要靠它 peek 缓存。
    currentCreditAccountId = ids[0]
    if (ids.length === 0) return []
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CREDIT_TIMEOUT_MS)
    timer.unref?.()
    signal?.addEventListener('abort', () => controller.abort(), { once: true })
    try {
      return await Promise.all(ids.map(async (id): Promise<CodeArtsAccountCredits> => {
        const stored = await store.credential(id)
        if (stored === undefined) return { id, creditsError: 'account no longer stored' }
        if (stored.stale === true) return { id, creditsError: 'account needs sign-in' }
        try {
          const resolved = await store.resolve(id)
          if (resolved === undefined) return { id, creditsError: 'no usable credential' }
          const state = await credits.get(id, resolved, controller.signal)
          return state.phase === 'ok'
            ? { id, credits: state.value }
            : { id, creditsError: state.message }
        } catch (error: unknown) {
          return { id, creditsError: error instanceof Error ? error.message : String(error) }
        }
      }))
    } finally {
      clearTimeout(timer)
    }
  }

  let current = (): Config => config
  const enabledModels = (): readonly string[] | undefined => current().enabledModels

  /**
   * 把「改了立即生效」的配置推给运行时（issue #15 #16）。
   *
   * 走设置变更而不是重建组件：并发上限在池里逐账号生效，重建会把冷却/避让/槽位
   * 计数这些本进程学出来的状态全丢掉。
   */
  const applyLiveConfig = (): void => {
    setMaxTokenOverrides(current().maxTokensOverrides)
    concurrencyNow = concurrencyCap(current().maxConcurrentPerAccount)
    concurrencyCapsNow = concurrencyCaps(current().maxConcurrentOverrides)
    pool.setMaxConcurrent(concurrencyNow)
    pool.setAccountCaps(concurrencyCapsNow)
  }

  /**
   * 卡片上某个账号的并发加减器（issue #16）。写配置 + 立刻改组运行中的池。
   *
   * `value: null` = 删掉这个号的覆盖、回到默认值。不需要重启也不用等设置事件：
   * 用户点一下就要看到槽位变化。
   */
  const setAccountConcurrency = async (accountId: string, value: number | null): Promise<boolean> => {
    const settings = ctx.get('settings')
    if (settings === undefined) return false
    const id = accountId.trim()
    if (id === '') return false
    const lower = id.toLowerCase()
    // 账号 id 是稳定键，但配置是手写的：同名的旧拼写顺手删掉。
    const stored = Object.keys(current().maxConcurrentOverrides ?? {})
      .filter(key => key.trim().toLowerCase() === lower)
    const cap = value === null ? null : concurrencyCap(value)
    await writeDictKey(
      settings,
      'maxConcurrentOverrides',
      value === null ? stored : stored.filter(key => key !== id),
      cap === null ? undefined : { key: id, value: cap },
    )
    const next = { ...concurrencyCapsNow }
    for (const key of stored) delete next[key]
    if (cap === null) delete next[id]
    else next[id] = cap
    concurrencyCapsNow = next
    pool.setAccountCap(id, cap)
    return true
  }

  type DictOp = { op: 'set'; path: readonly string[]; value: unknown } | { op: 'unset'; path: readonly string[] }

  /** 设置里 dict 字段的删键/写入（issue #17 的落地，见 `writeSettingsDictKey`）。 */
  const writeDictKey = async (
    settings: {
      update: (ns: SettingsNamespace, patch: object) => Promise<void>
      mutate?: (ns: SettingsNamespace, ops: readonly DictOp[]) => Promise<void>
    },
    field: string,
    remove: readonly string[],
    put?: { key: string; value: number },
  ): Promise<void> => {
    await writeSettingsDictKey(settings, settingsCompatNamespace(ctx), field, remove, put)
  }

  const setEnabledModels = async (ids: readonly string[]): Promise<boolean> => {
    const settings = ctx.get('settings')
    if (settings === undefined) return false
    await settings.update(settingsCompatNamespace(ctx), { enabledModels: [...ids] })
    return true
  }

  /**
   * 写/清某个模型的窗口覆盖（issue #9）。
   *
   * 除了落 settings，还**当场**把目录里那条改成新值：卡片保存后会立刻重拉 selection，
   * 目录不跟着变的话输入框会弹回旧数字，用户会以为没存上。
   * `window: null` = 删除覆盖，生效值退回上游标称值（`contextWindowDiscovered`）。
   */
  const setContextWindowOverride = async (id: string, window: number | null): Promise<boolean> => {
    const settings = ctx.get('settings')
    if (settings === undefined) return false
    const lower = id.trim().toLowerCase()
    // id 大小写不敏感：上游注册名是大小写混排的，用户不会照着抄。同名的旧拼写顺手删掉。
    const stored = Object.keys(current().contextWindowOverrides ?? {})
      .filter(key => key.trim().toLowerCase() === lower)
    await writeDictKey(
      settings,
      'contextWindowOverrides',
      window === null ? stored : stored.filter(key => key !== id.trim()),
      window === null ? undefined : { key: id.trim(), value: window },
    )
    // 清除一个本来就不存在的覆盖：别动目录 —— 否则会把上游给的信任标记顺手摘掉。
    if (window === null && stored.length === 0) return true
    catalog.set(withContextWindowOverride(catalog.current(), id, window))
    return true
  }

  /**
   * 写/清某个模型的输出上限覆盖（issue #15），语义与窗口覆盖一致。
   *
   * 生效值是模块级状态（`upstream.maxTokensCeilingFor`），必须同时更新它，否则
   * 卡片显示改了、下一条请求仍按旧天花板钳制。
   */
  const setMaxTokensOverride = async (id: string, tokens: number | null): Promise<boolean> => {
    const settings = ctx.get('settings')
    if (settings === undefined) return false
    const lower = id.trim().toLowerCase()
    const stored = Object.keys(current().maxTokensOverrides ?? {})
      .filter(key => key.trim().toLowerCase() === lower)
    await writeDictKey(
      settings,
      'maxTokensOverrides',
      tokens === null ? stored : stored.filter(key => key !== id.trim()),
      tokens === null ? undefined : { key: id.trim(), value: tokens },
    )
    if (tokens === null && stored.length === 0) return true
    catalog.set(withMaxTokensOverride(catalog.current(), id, tokens))
    // 设置变更（document-updated → setSource → applyLiveConfig）会再灌一次；
    // 这里先写，保证接口返回与下一次出网请求之间没有空窗。
    setMaxTokenOverride(id, tokens)
    return true
  }

  // 缺省即显示：老配置没这两个键时不该把已经用惯的那一行变没。
  // 侧边栏入口相反 —— 缺省关闭，没写过就是不要。
  // `modelDetail` 缺省开（保持老版本的样子）；`autoClaim` 缺省关。
  const dock = (): CodeArtsDockFlags => ({
    credits: current().showCreditDock !== false,
    queue: current().showQueueDock !== false,
    sidebar: current().showSidebarPanel === true,
    settingsEntry: current().showSettingsEntry !== false,
    modelDetail: current().showModelDetailDock !== false,
    autoClaim: current().autoClaim === true,
    keepAliveDaemon: current().keepAliveDaemon === true,
    queueWait: current().queueWaitUntilReady === true,
    transportEncrypt: current().transportEncrypt === true,
  })

  const setDock = async (patch: Partial<CodeArtsDockFlags>): Promise<boolean> => {
    const settings = ctx.get('settings')
    if (settings === undefined) return false
    await settings.update(settingsCompatNamespace(ctx), {
      ...patch.credits === undefined ? {} : { showCreditDock: patch.credits },
      ...patch.queue === undefined ? {} : { showQueueDock: patch.queue },
      ...patch.sidebar === undefined ? {} : { showSidebarPanel: patch.sidebar },
      ...patch.settingsEntry === undefined ? {} : { showSettingsEntry: patch.settingsEntry },
      ...patch.modelDetail === undefined ? {} : { showModelDetailDock: patch.modelDetail },
      ...patch.autoClaim === undefined ? {} : { autoClaim: patch.autoClaim },
      ...patch.keepAliveDaemon === undefined ? {} : { keepAliveDaemon: patch.keepAliveDaemon },
      ...patch.queueWait === undefined ? {} : { queueWaitUntilReady: patch.queueWait },
      ...patch.transportEncrypt === undefined ? {} : { transportEncrypt: patch.transportEncrypt },
    })
    return true
  }

  // Same-origin status/token routes backing the Plugin-configuration card.
  // 卡片另外读账号池的槽位占用与用量账本：这两个都是本机事实，不涉及令牌。
  /** 手动「刷新模型列表」的预算：三路来源各打一次，比每小时的后台刷新更该给足时间。 */
  const MANUAL_REFRESH_MS = 60_000

  /**
   * 最近一次**自动**领取的结果，给卡片留痕用，同时落盘到 `$DSH_HOME/.codearts-autoclaim.json`
   *（issue #32）。
   *
   * 为什么要留痕：自动领取是在用户看不见的时候动他的账号余额。只做不说，用户只
   * 会看到积分莫名其妙变多（或者没变），无从判断这个功能到底有没有在工作。落盘
   * 后跨进程重启也知道「今天试过没有」，常驻宿主跨天才能正确补领。
   */
  let lastAutoClaim: CodeArtsAutoClaimRecord | undefined
  let autoClaimLedger: CodeArtsAutoClaimLedger | undefined
  const autoClaimPath = codeartsAutoClaimPath()
  let autoClaimWriteChain: Promise<void> = Promise.resolve()

  const readAutoClaimLedgerOnce = async (): Promise<void> => {
    const ledger = await readAutoClaimLedger(autoClaimPath).catch(() => undefined)
    if (ledger === undefined) return
    if (autoClaimLedger === undefined || (ledger.at ?? 0) > (autoClaimLedger.at ?? 0)) autoClaimLedger = ledger
    // 启动后已经跑过一轮就用内存里的（更新的那条），别被旧账本盖回去。
    if (ledger.last !== undefined && (lastAutoClaim === undefined || ledger.last.at > lastAutoClaim.at)) {
      lastAutoClaim = ledger.last
    }
  }
  const autoClaimLedgerReady = readAutoClaimLedgerOnce()

  const rememberAutoClaim = (record: CodeArtsAutoClaimRecord): void => {
    lastAutoClaim = record
    autoClaimLedger = recordAutoClaim(autoClaimLedger, record)
    const snapshot = autoClaimLedger
    // 写盘串行化：自动轮与手动入口可能同时落库，先后顺序要按记账顺序来。
    autoClaimWriteChain = autoClaimWriteChain
      .then(() => writeAutoClaimLedger(autoClaimPath, snapshot))
      .catch((error: unknown) => {
        ctx.logger.debug('dsh-codearts: failed to write auto-claim ledger', error)
      })
  }

  /**
   * 守护进程：当前活着吗。
   *
   * 「活着」= 状态文件里心跳新鲜 **且** 那个 pid 真能探到（`keeper.ts` 里两个条件都查）。
   * 只看心跳会把刚被 kill 的进程当成活的 —— 心跳是它死前 30 秒内写的，不会自己消失。
   */
  const keeperRunning = (): boolean => keeperStats().alive

  /**
   * 刚点开开关、守护进程还没写出状态文件的那段时间。
   *
   * 秒级的进程启动 + 首次 `writeKeeperState` 之间确实有一段「探不到活」的窗口。
   * 不区分的话，卡片刚被勾上就会因为「没探到进程」而自己把开关关掉 —— 用户看到的是
   * 勾了一下马上弹回去。这段时间里 `alive` 仍是 false（它确实还没活），但带 `starting`。
   */
  const KEEPER_START_GRACE_MS = KEEPER_STALE_MS

  const keeperView = async (): Promise<CodeArtsKeeperView> => {
    const logPath = keeperLogPath()
    const stats = keeperStats()
    if (stats.alive && stats.state !== undefined) {
      keeperLastError = undefined
      return {
        alive: true,
        pid: stats.state.pid,
        startedAt: stats.state.startedAt,
        heartbeatAt: stats.state.heartbeatAt,
        ...stats.state.lastPass === undefined ? {} : { lastPass: stats.state.lastPass },
        logPath,
      }
    }
    const wanted = current().keepAliveDaemon === true
    if (!wanted) return { alive: false, logPath }
    // 开关开着却没进程，两种可能：刚拉起（等一会儿就好）、进程被杀了（要把开关关掉）。
    if (Date.now() - keeperSpawnedAt < KEEPER_START_GRACE_MS) {
      return { alive: false, starting: true, ...keeperLastError === undefined ? {} : { error: keeperLastError }, logPath }
    }
    // 为更新安装让路是**预期内**的退出：开关保持原样，新版应用起来后会照常拉起。
    if (keeperHandoffRecent()) {
      return { alive: false, error: '守护进程为更新安装让路，重启后会自动恢复', logPath }
    }
    // 被 kill 了（或者是启动失败）。用户点过「结束」的情况由 keeper/stop 路由负责，
    // 这里是「进程在别处消失」—— 开关必须跟着关，否则界面会永远顶着一个空 pid。
    try {
      await setDock({ keepAliveDaemon: false })
    } catch {
      // 写不进去也不影响返回：卡片照样知道它没活着。
    }
    return {
      alive: false,
      error: keeperLastError ?? '守护进程已退出，已自动关闭保活开关',
      logPath,
    }
  }

  /**
   * 常驻守护进程：在 DSH 之外续 refresh_token。
   *
   * 与上面 `keepAliveLoop` 的分工：那个只在 DSH 活着时有用，关掉 DSH 就没了；这个起的是
   * 一个 detached 进程，DSH 退出后它还在，20 分钟续一次，把 30 天有效期的 refresh_token
   * 一直续下去 —— 这才是「十几天不用重新登录」的正解。
   *
   * refresh_token 是一次性的：两边同时刷会让后刷的一方拿着作废的 token 失败。所以开关
   * 打开时 `keepAliveLoop` 会主动让路（只从磁盘重读），刷新权独占在守护进程手里。
   */
  const KEEPER_ENSURE_MS = 60 * 1000
  let keeperSpawnedAt = 0
  let keeperLastError: string | undefined
  let keeperTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * 按开关状态把守护进程拉起来。
   *
   * 只在「开关刚被打开」时调用（`armKeepAliveDaemon`）。**不做定时重起**：用户明确要求
   * 「被 kill 了开关就关掉」，而不是「被 kill 了自己又冒出来」—— 后者正是用户按了结束
   * 却看到进程又活了的那种体验。
   */
  const ensureKeeper = (): void => {
    if (stopped) return
    if (current().keepAliveDaemon !== true) return
    if (keeperRunning()) return
    const outcome = spawnKeeper({ scriptPath: keeperScriptPath(), pluginVersion: CODEARTS_VERSION })
    keeperSpawnedAt = Date.now()
    if (outcome.ok) {
      keeperLastError = undefined
      // 新进程已经起来：上一次「为更新让路」的标记到此失效。
      clearKeeperHandoff()
      ctx.logger.debug(`dsh-codearts: credential keeper running (pid ${outcome.pid ?? '?'})`)
    } else {
      keeperLastError = outcome.reason ?? 'spawn failed'
      ctx.logger.debug(`dsh-codearts: credential keeper failed to start: ${keeperLastError}`)
    }
  }

  /**
   * 守护巡检：只在旁边看着，不重起。
   *
   * 三种结局：开关被关掉 → 收工；进程还活着 → 继续看；进程没了（超出启动宽限期）→
   * 把开关关掉并收工。判死必须在服务端做，不能只靠卡片轮询 —— 卡片没打开时也得让
   * 那个「开着却空转」的开关自己消失。
   */
  const keeperLoop = async (): Promise<void> => {
    if (stopped) return
    if (current().keepAliveDaemon !== true) {
      keeperTimer = undefined
      return
    }
    if (!keeperRunning() && Date.now() - keeperSpawnedAt >= KEEPER_START_GRACE_MS) {
      keeperTimer = undefined
      keeperSpawnedAt = 0
      // 为更新安装让路的预期退出：不关开关，重启后 `armKeepAliveDaemon` 会再拉起。
      if (keeperHandoffRecent()) return
      await setDock({ keepAliveDaemon: false }).catch(() => false)
      return
    }
    keeperTimer = setTimeout(() => void keeperLoop(), KEEPER_ENSURE_MS)
    keeperTimer.unref?.()
  }

  let keeperArming = false
  /** 开关变化时立刻响应：打开就马上起，关掉就撤掉巡检（进程本身留给「结束」按钮）。 */
  const armKeepAliveDaemon = (): void => {
    if (stopped) return
    if (current().keepAliveDaemon !== true) {
      if (keeperTimer !== undefined) clearTimeout(keeperTimer)
      keeperTimer = undefined
      keeperSpawnedAt = 0
      return
    }
    if (keeperTimer !== undefined || keeperArming) return
    keeperArming = true
    void store.authMode().then(mode => {
      keeperArming = false
      // 常驻守护进程只续 OAuth refresh_token；AK/SK 模式没有可续的凭证。
      if (stopped || (mode !== 'oauth' && mode !== 'mixed')) return
      if (current().keepAliveDaemon !== true || keeperTimer !== undefined) return
      ensureKeeper()
      keeperTimer = setTimeout(() => void keeperLoop(), KEEPER_ENSURE_MS)
      keeperTimer.unref?.()
    }).catch(() => {
      keeperArming = false
    })
  }

  /**
   * 逐号领取每日签到积分。
   *
   * 手动「领取」按钮和后台自动领取走的是**同一条**路径，只是入口不同：领的是什么、
   * 失败怎么归类、什么时候作废缓存，两处必须完全一致，否则「手动能领到、自动领不到」
   * 这种差异排查起来极其费劲。
   */
  const claimAll = async (accountId?: string): Promise<CodeArtsClaimResult> => {
    // 签到只走 OAuth 账号：AK/SK 是并存的备用账号，不能调用福利接口。
    const ids = accountId === undefined
      ? (await store.dispatchIds()).filter(id => id !== AKSK_ACCOUNT_ID)
      : accountId === AKSK_ACCOUNT_ID
        ? []
        : [accountId]
    if (ids.length === 0) {
      return {
        ok: false,
        claimed: false,
        state: 'failed',
        amount: 0,
        message: '没有启用中的 OAuth 账号可领取签到（AK/SK 模式下福利接口不可用）',
      }
    }
    // 逐号串行领：签到是轻量操作，串行能避免同一时刻对福利中心打一串并发。
    const results: CodeArtsClaimAccountResult[] = []
    for (const id of ids) {
      try {
        const stored = await store.credential(id)
        if (stored === undefined || stored.stale === true) {
          results.push({
            id,
            ok: false,
            claimed: false,
            state: 'failed',
            amount: 0,
            message: stored === undefined ? 'account not found' : 'account needs sign-in',
          })
          continue
        }
        const resolved = await store.resolve(id)
        if (resolved === undefined) {
          results.push({ id, ok: false, claimed: false, state: 'failed', amount: 0, message: 'no usable credential' })
          continue
        }
        // 应用内点「领取」拿的是福利中心的每日签到活动（/v1/ops/delivery + /v1/ops/claim），
        // 不是 claimBenefit 那条限时福利免费模型渠道 —— 后者不发积分。
        const outcome = await claimDailyWelfare(resolved, AbortSignal.timeout(CLAIM_TIMEOUT_MS))
        if (outcome.state === 'claimed') {
          // 余额真的变了，缓存必须丢掉，否则卡片下一次刷新还读旧的。
          credits.invalidate(id)
        }
        results.push({
          id,
          ok: outcome.state !== 'failed',
          claimed: outcome.state === 'claimed',
          state: outcome.state,
          amount: outcome.amount,
          message: outcome.message,
        })
      } catch (error: unknown) {
        results.push({
          id,
          ok: false,
          claimed: false,
          state: 'failed',
          amount: 0,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return summarizeClaims(results)
  }

  /**
   * 启动引导的进度（issue #19）。
   *
   * 「插件 HTTP 面全活、模型选择器里却没有 CodeArts」是宿主上真实出现过的分裂状态；
   * 那一刻唯一能区分「shim 没起来 / 注册被首轮发现拖住 / 注册抛错」的证据就在这里，
   * 由 /api/codearts/doctor 的 `provider` 一项读出去。
   */
  const startup: {
    stage: 'shim' | 'register' | 'discovery' | 'ready'
    registered: boolean
    error?: string
  } = { stage: 'shim', registered: false }

  ctx.inject(['webServer'], webCtx => registerCodeArtsStatusRoute(webCtx, {
    store,
    models: () => catalog.current(),
    providerStatus: () => ({
      registered: startup.registered,
      stage: startup.stage,
      ...(startup.error === undefined ? {} : { error: startup.error }),
    }),
    enabledModels,
    setEnabledModels,
    // 卡片模型列表里那个窗口/输出上限输入框（issue #9 / #15）：读当前覆盖值 + 写入。
    contextWindowOverrides: () => current().contextWindowOverrides,
    setContextWindowOverride,
    maxTokensOverrides: () => current().maxTokensOverrides,
    setMaxTokensOverride,
    concurrency: () => ({ default: concurrencyNow, caps: { ...concurrencyCapsNow } }),
    setAccountConcurrency,
    pool: () => pool.list(),
    // 重新登录/贴新 token/保存 AK/SK 成功后，把这个号从禁用里捞出来（disabled 不清的话登录也救不回来）。
    reviveAccount: id => {
      pool.revive(id)
      armKeepAliveDaemon()
      armAutoClaim()
    },
    usage: () => usage.snapshot(),
    queue: () => queue.snapshot(),
    recentRequests: () => recentRequestShapes(),
    recentUsages: () => recentUsageShapes(),
    credits: signal => loadCredits(signal),
    // 模型页的「已用 N 次」：从积分缓存 peek 当前账号的 modelMetrics（同步、不触发请求）。
    // 冷缓存时给 undefined，等卡片别的链路把积分拉起来之后自然就有了。
    modelMetrics: () => {
      // store.ids() 是异步的，而这里是同步供给 —— 借 loadCredits 每次刷新顺手记下
      // 的「当前账号 id」（order 第一个，与 store.current()/web-status 同源）。
      // 没刷新过积分时拿不到，返回 undefined，模型页就不显示次数。
      const id = currentCreditAccountId
      if (id === undefined) return undefined
      const state = credits.peek(id)
      return state?.phase === 'ok' ? state.value.modelMetrics : undefined
    },
    // 弹层上那个「刷新积分」要看见真数字，所以先清缓存再拉 —— 不然点了还是 60 秒前的旧值。
    refreshCredits: signal => {
      credits.invalidate()
      return loadCredits(signal)
    },
    dock,
    setDock,
    transportEncrypt: () => current().transportEncrypt === true,
    keeper: keeperView,
    stopKeeper: async () => {
      const outcome = await stopKeeperProcess()
      // 自愈：不管 kill 结果如何，先把「刚拉起」的宽限计时清掉，免得下一次对账把它当
      // 成启动中而漏掉关开关。
      keeperSpawnedAt = 0
      return outcome
    },
    claim: claimAll,
    autoClaim: async () => {
      const day = localDayKey()
      const outcome = await claimAll()
      rememberAutoClaim({
        day,
        at: Date.now(),
        claimed: outcome.claimed,
        state: outcome.state,
        amount: outcome.amount,
        message: outcome.message,
      })
      return outcome
    },
    lastAutoClaim: () => lastAutoClaim,
    refreshModels: async () => {
      const outcome = await refreshCatalog(store, catalog, AbortSignal.timeout(MANUAL_REFRESH_MS), current().contextWindowOverrides)
      // 卡片上的手动刷新同样要通知宿主（issue #28）：模型选择器不会自己重拉。
      announceCatalog()
      const models = catalog.current()
      if (outcome?.anySucceeded === true && models.length > 0) persistModelsSnapshot(models)
      return {
        models: models.length,
        benefit: models.filter(model => isBenefitModel(model.id)).length,
        refreshed: outcome?.anySucceeded === true,
      }
    },
  }))

  /**
   * 0.3.0 的插件授权 seam：把「登录 CodeArts」注册成宿主界面可以发起、
   * 带通知与提问的授权流。老宿主没有 `authorization` 服务，`inject` 的回调
   * 不会执行，卡片里的登录按钮照常工作。
   *
   * 真正的令牌仍然写进插件自己的账号库（多账号、轮换、保活都建立在它上面）；
   * 这里额外提交一条不含秘密的 grant 标记 —— seam 要求在**本次尝试内**观察到
   * 对该键的提交，否则会把「流程跑完了」判成 NOT_COMMITTED。
   */
  ctx.inject(['authorization', 'credentials'], authCtx => {
    authCtx.effect(() => authCtx.authorization.registerFlow({
      key: 'dsh-codearts/account' as CredentialKey,
      label: 'CodeArts',
      methods: [{ id: 'oauth', label: '浏览器登录（支持远程粘贴回调）' }],
      async run(session) {
        const outcome = await runInteractiveLogin({
          store,
          reviveAccount: id => {
            pool.revive(id)
            armKeepAliveDaemon()
            armAutoClaim()
          },
          signal: session.signal,
          notify: notice => session.notify(notice),
          prompt: question => session.prompt(question),
        })
        await session.commit({
          kind: 'grant',
          payload: { accountId: outcome.id, signedInAt: new Date().toISOString() },
        })
        session.notify({
          message: outcome.replaced
            ? '账号已重新登录。'
            : outcome.conflict
              ? '登录的是另一个账号，已作为新账号添加。'
              : '账号已添加。',
        })
      },
    }), 'dsh-codearts: authorization flow')
  })

  // The settings section keeps the enabled-model allowlist live. On hosts with
  // a settings provider it contributes the section; without one the plugin
  // still serves its models, it simply has no editable section.
  installSettingsSectionCompat(ctx, CODEARTS_SETTINGS_NS, Config, config, {
    setSource(source) {
      current = () => unwrapConfig(source())
      applyLiveConfig()
      // 开关一变就按新状态重排自动领取：打开了要立刻跟上，关掉了要立刻停手。
      armAutoClaim()
      armKeepAliveDaemon()
    },
    onChange() {
      // 设置项变化时同样重排（有些宿主的 setSource 不会因值变化重新触发）。
      applyLiveConfig()
      armAutoClaim()
      armKeepAliveDaemon()
    },
  })

  let stopped = false
  ctx.effect(() => () => {
    stopped = true
    queue.dispose()
    // 账本落盘再关：不然最后几秒的用量会随进程一起丢。
    void usage.flush().catch(() => {})
    void shim.close().catch(() => {})
  })

  // 动态模型发现：启动后拉一次真实目录（启动引导会等这一轮，见 STARTUP_DISCOVERY_MS），
  // 之后每小时刷新。失败只记日志 —— 目录保留上一次的结果，不因为上游抖动把模型选择器
  // 清空。冷启动时目录就是空的（`CodeArtsCatalog` 不拿历史名单冒充），而首轮仍可能正好
  // 撞上上游抖动，所以下面那条空目录快速重试继续保留。
  const CATALOG_REFRESH_MS = 60 * 60 * 1000
  // 目录还是空（启动/热重载后第一次发现正好撞上上游抖动）就尽快重试，而不是干等
  // 一小时 —— 空目录期间每条消息都会死在 pi-ai 的 "has no configured model"。
  // 但上游长期故障时不能按分钟硬刷：每一轮对**每个号**都要 list + resolve（可能续期）
  // + 多路目录请求，越久不好刷得越凶，所以指数退避到 5 分钟封顶。
  const CATALOG_EMPTY_RETRY_MS = 60 * 1000
  const CATALOG_EMPTY_RETRY_MAX_MS = 5 * 60 * 1000
  /**
   * 启动首轮发现的预算（issue #13）。
   *
   * 一次性宿主（`--list-models`、`dsh headless`、Multica 的本机运行时）在 profile
   * 加载完就列模型 / 解析模型，等不到后台的任何一轮重试 —— 目录空就是定论。所以
   * 首轮发现要挡在注册之前、并让 `apply` 等它。但上游挂住时不能把启动一起拖死：
   * 超时按空目录继续注册，循环随后照常补。手动刷新那条路是 60s，启动不能照抄。
   */
  const STARTUP_DISCOVERY_MS = 10_000
  /** 启动引导的总预算：发现另有 10s 自己的预算，这里防的是 shim 启动 / probe 卡住。 */
  const STARTUP_WAIT_MS = 15_000
  const abort = new AbortController()
  const discover = async (signal: AbortSignal = abort.signal): Promise<void> => {
    if (stopped) return
    try {
      const outcome = await refreshCatalog(store, catalog, signal, current().contextWindowOverrides)
      if (outcome === undefined || stopped) return
      // 目录真的变了才广播（issue #28）：失败的一轮保留旧目录、签名不变，不打扰前端。
      announceCatalog()
      if (outcome.anySucceeded && catalog.current().length > 0) persistModelsSnapshot(catalog.current())
      if (outcome.anySucceeded) {
        const free = outcome.models.filter(model => model.benefit === true).length
        ctx.logger.debug(
          `dsh-codearts: model discovery refreshed the catalog (${outcome.models.length} models, ${free} benefit)`,
        )
      } else {
        ctx.logger.warn(
          'dsh-codearts: model discovery found nothing usable; keeping the current catalog',
          outcome.accounts.flatMap(account => account.errors),
        )
      }
    } catch (error) {
      ctx.logger.debug('dsh-codearts: model discovery failed; keeping the current catalog', error)
    }
  }

  let discoveryTimer: ReturnType<typeof setTimeout> | undefined
  /** 连续多少轮目录是空的（用来算退避）；一旦有货就归零。 */
  let emptyStreak = 0
  /** 下一轮发现该隔多久：目录为空时退避（60s → 5min 封顶），有货后回到每小时。 */
  const nextDiscoveryDelay = (): number => {
    if (catalog.current().length === 0) {
      const delay = Math.min(CATALOG_EMPTY_RETRY_MS * 2 ** emptyStreak, CATALOG_EMPTY_RETRY_MAX_MS)
      emptyStreak += 1
      return delay
    }
    emptyStreak = 0
    return CATALOG_REFRESH_MS
  }
  const scheduleDiscovery = (delay: number): void => {
    discoveryTimer = setTimeout(() => void discoverLoop(), delay)
    discoveryTimer.unref?.()
  }
  /** 自我重排的发现循环：首轮由启动引导跑完后从这里接棒，不再立刻多打一轮上游。 */
  const discoverLoop = async (): Promise<void> => {
    await discover()
    if (stopped) return
    scheduleDiscovery(nextDiscoveryDelay())
  }
  ctx.effect(() => () => {
    abort.abort()
    if (discoveryTimer !== undefined) clearTimeout(discoveryTimer)
  })

  /**
   * 凭证保活：每 20 分钟把所有「快过期」的账号提前续掉。
   *
   * 为什么必须有这个循环：上游签发的 token 有效期是固定的 2 小时（实测，见
   * `auth.ts` 的 `REFRESH_SKEW_MS` 注释），而 `ensureFresh` 只在「有请求进来」时才被
   * 触发。用户开着 DSH 却不聊天时没有任何请求，凭证就一路裸奔到过期 —— 表现就是
   * 「隔天就要重新登录」。有了这个循环，只要 DSH 活着，凭证就不会真的到期。
   *
   * 间隔 20 分钟 + 续期阈值 30 分钟 = 剩 30 分钟以内一定会被扫到至少一次。
   * 关掉 DSH 就无从保活（插件不在进程里），那部分只能靠下次启动时重新登录，
   * 这是纯客户端方案的硬边界，卡片文案里必须讲明白。
   */
  const KEEP_ALIVE_INTERVAL_MS = 20 * 60 * 1000
  let keepAliveTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * 这一轮该不该把续期让给守护进程。
   *
   * 原来只看 `keeperRunning()`（心跳新鲜 + pid 活着）。问题是那个条件在 keeper 的
   * **两轮 tick 之间（20 分钟空窗）同样成立**，于是插件整段时间完全不刷；万一 keeper
   * 那一轮撞上锁忙跳过了，两边就一起不刷，凭证一路裸奔到过期（2026-11-18 凌晨
   * 06:46–08:06 缺 4 轮 tick 时就是这样，见 `keeper-main.ts` 的睡眠补偿注释）。
   *
   * 现在改成「keeper 活着 **且** 它马上要来」才让路：只有当下一轮 tick 已到最后
   * 一个心跳周期的窗口里（或者已经过点了），才把续期权交给它。其余时间插件自己刷，
   * 反正跨进程锁会把两边串起来。
   */
  const shouldDeferToKeeper = (): boolean => {
    const stats = keeperStats()
    if (!stats.alive) return false
    return Date.now() >= keeperNextPassAt(stats.state) - KEEPER_STALE_MS
  }

  const keepAliveLoop = async (): Promise<void> => {
    if (stopped) return
    // 让路：守护进程即将跑下一轮时，续期的独占权在它手里。refresh_token 一次性，
    // 两边同时刷会让后刷的那次拿着已作废的 token 失败，直接就把号写成 stale ——
    // 这正是「隔天就要重新登录」的成因之一。这时候我们只从磁盘重读它写回的结果。
    if (shouldDeferToKeeper()) {
      await store.reloadFromDisk().catch(() => {})
    } else {
      try {
        const outcome = await store.keepAlive()
        if (outcome.refreshed > 0) {
          ctx.logger.debug(`dsh-codearts: refreshed ${outcome.refreshed} credential(s) in the background`)
        }
        if (outcome.needsLogin.length > 0) {
          ctx.logger.debug(`dsh-codearts: ${outcome.needsLogin.length} account(s) need a fresh sign-in`)
        }
      } catch (error: unknown) {
        // 保活失败不能影响聊天：下一轮再试就是。
        ctx.logger.debug('dsh-codearts: credential keep-alive failed; will retry', error)
      }
    }
    if (stopped) return
    keepAliveTimer = setTimeout(() => void keepAliveLoop(), KEEP_ALIVE_INTERVAL_MS)
    keepAliveTimer.unref?.()
  }

  /**
   * 自动领取每日签到积分。
   *
   * 节奏的取舍：上游按天去重（重复领返回 40001 → already），所以多领不会出事；
   * 但也正因为幂等，**没必要**高频轮询 —— 单号一天只值 200 分，每 10 秒刷一次的
   * 上行成本和风控风险都远大于收益。取「启动后 30 秒试一次 + 失败才退避重试
   * （30 分钟一次、最多 3 次）」：装了就领到，领不到也不无限缠着上游。
   *
   * 终止条件：任意一轮里「有号真领到」或「所有号都是 already/unavailable」就停。
   * 只有 genuinely 失败（网络、凭据异常）才值得再试。
   */
  const AUTO_CLAIM_FIRST_DELAY_MS = 30 * 1000
  const AUTO_CLAIM_RETRY_MS = 30 * 60 * 1000
  const AUTO_CLAIM_MAX_TRIES = 3
  /** 跨天检查间隔：只做本地日期字符串比较 + 读内存，不发任何请求。 */
  const AUTO_CLAIM_DAY_CHECK_MS = 60 * 1000
  let autoClaimTimer: ReturnType<typeof setTimeout> | undefined
  let autoClaimDayTimer: ReturnType<typeof setInterval> | undefined
  let autoClaimTries = 0
  /** 自我重排的自动领取循环；开关关掉时直接不排下一轮，下次打开才重新开始。 */
  const autoClaimLoop = async (): Promise<void> => {
    if (stopped) return
    if (!dock().autoClaim) {
      // 开关关着：不排下一轮。用户中途打开时由设置变更路径重新拉起（见下方 onChange）。
      autoClaimTimer = undefined
      return
    }
    if (!['oauth', 'mixed'].includes(await store.authMode())) {
      // 签到福利接口需要 OAuth 登录态；仅有 AK/SK 时跳过，登录 OAuth 后会重新拉起。
      autoClaimTimer = undefined
      return
    }
    autoClaimTries += 1
    // 跨零点要用这一轮**开始时刻**的日期记账：23:59 发起、00:00 结束的一轮
    // 若按结束时刻记，会把新的一天标成已试过，第二天反而整天空转。
    const attemptDay = localDayKey()
    let retry = false
    try {
      const outcome = await claimAll()
      rememberAutoClaim({
        day: attemptDay,
        at: Date.now(),
        claimed: outcome.claimed,
        state: outcome.state,
        amount: outcome.amount,
        message: outcome.message,
      })
      if (outcome.claimed) {
        ctx.logger.debug(`dsh-codearts: auto-claimed daily credits (${outcome.amount})`)
      } else if (outcome.state === 'failed') {
        // 真失败（网络/凭据）才重试；already/unavailable 说明今天没什么可领的，别再缠上游。
        retry = true
      }
    } catch (error: unknown) {
      retry = true
      ctx.logger.debug('dsh-codearts: auto-claim failed; will retry', error)
    }
    if (stopped) return
    if (!retry || autoClaimTries >= AUTO_CLAIM_MAX_TRIES) {
      autoClaimTimer = undefined
      return
    }
    autoClaimTimer = setTimeout(() => void autoClaimLoop(), AUTO_CLAIM_RETRY_MS)
    autoClaimTimer.unref?.()
  }

  /** 按当前开关状态（重新）拉起自动领取；开关关掉时把在等的定时器撤掉。 */
  let autoClaimArming = false
  const armAutoClaim = (): void => {
    if (stopped) return
    if (!dock().autoClaim) {
      if (autoClaimTimer !== undefined) clearTimeout(autoClaimTimer)
      autoClaimTimer = undefined
      autoClaimTries = 0
      return
    }
    if (autoClaimTimer !== undefined || autoClaimArming) return
    autoClaimArming = true
    void store.authMode().then(mode => {
      autoClaimArming = false
      if (stopped || (mode !== 'oauth' && mode !== 'mixed') || !dock().autoClaim || autoClaimTimer !== undefined) return
      autoClaimTries = 0
      autoClaimTimer = setTimeout(() => void autoClaimLoop(), AUTO_CLAIM_FIRST_DELAY_MS)
      autoClaimTimer.unref?.()
    }).catch(() => {
      autoClaimArming = false
    })
  }

  /**
   * 常驻宿主的跨天触发器（issue #32）：宿主不重启时，跨过本地零点也要再领一轮。
   * 只在「没有在等的轮次」且「今天的账还没记」时重新武装，其余时间什么都不做。
   */
  const watchAutoClaimDay = (): void => {
    if (stopped) return
    if (!dock().autoClaim) return
    if (autoClaimTimer !== undefined) return
    if (lastAutoClaim?.day === localDayKey()) return
    armAutoClaim()
  }

  // 上面两个循环都是自我重排的，必须在这里统一收口：插件停用时残留的定时器
  // 会在 nextTick 里继续访问已卸载的 store。
  ctx.effect(() => () => {
    if (keepAliveTimer !== undefined) clearTimeout(keepAliveTimer)
    if (autoClaimTimer !== undefined) clearTimeout(autoClaimTimer)
    if (autoClaimDayTimer !== undefined) clearInterval(autoClaimDayTimer)
    if (keeperTimer !== undefined) clearTimeout(keeperTimer)
  })

  // Build the loopback shim first; the adapter reads its origin at construction.
  /**
   * 槽位取证日志：acquire/release 的时间点与在飞计数。
   *
   * 默认关闭（只有 `DSH_CODEARTS_DEBUG=1` 时写）。issue #8 里「只剩一个在飞请求，
   * 但所有 acquire 都失败」的怀疑，只能靠这份日志证实或排除。
   */
  const writeDebugLog = process.env.DSH_CODEARTS_DEBUG === '1'
    ? (message: string): void => {
      try {
        const path = codeartsDebugLogPath()
        try {
          if (statSync(path).size > 2_000_000) writeFileSync(path, '')
        } catch {
          // 文件还不存在：append 会创建它。
        }
        appendFileSync(path, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 })
      } catch {
        // 取证日志失败绝不能影响转发。
      }
    }
    : undefined
  const shim = createCodeArtsShim({
    store,
    catalog,
    pool,
    usage,
    queue,
    logger: ctx.logger,
    debug: writeDebugLog,
    // 每次请求实时读：用户在设置里改了覆盖值，不必等下一轮模型发现就生效。
    contextWindowOverrides: () => current().contextWindowOverrides,
    waitInQueue: () => current().queueWaitUntilReady === true,
    anthropicModel: () => current().anthropicModel,
    visionModel: () => current().visionModel,
    transportEncrypt: () => current().transportEncrypt === true,
  })

  // 账本懒加载：读盘失败/文件不存在都不影响插件启动。
  void usage.load().catch(() => {})

  // 启动引导：shim 起来 → 注册 provider → 首轮发现，整条链作为 apply 的返回值等待
  // （issue #13）。一次性宿主（--list-models、headless 任务）在 profile 加载完立即
  // 列模型/解析模型，原来的同步 apply 让「加载完成」不等于「provider 就绪」。
  //
  // 注册必须排在首轮发现**之前**（issue #19）：发现要打上游、有自己的预算，一旦它
  // 卡住（或只是慢过宿主的加载窗口），注册就永远轮不到 —— 表现就是插件 HTTP 面全活、
  // 模型选择器和第三方提供商里却什么都没有。注册空目录是安全的：adapter 的
  // getModels/listModels 每次都实时读 catalog，发现完成后模型自然出现；apply 仍然
  // 等首轮发现，一次性宿主照样拿得到清单。
  const bootstrap = shim.ready
    .then(async () => {
      if (stopped) return
      // 凭证保活与自动领取跟模型发现一起起步：它们的首轮都带延迟（保活立即跑一次，
      // 领取等 30 秒），不会和启动瞬间的目录请求抢上游。
      void keepAliveLoop()
      // 先把账本读回来再武装：重启前今天已经领过/试过的，跨天检查要靠它判断。
      await autoClaimLedgerReady
      if (stopped) return
      armAutoClaim()
      if (autoClaimDayTimer === undefined) {
        autoClaimDayTimer = setInterval(watchAutoClaimDay, AUTO_CLAIM_DAY_CHECK_MS)
        autoClaimDayTimer.unref?.()
      }
      // 守护进程跟着启动：开关开着才起，关着什么都不做。
      armKeepAliveDaemon()
      startup.stage = 'register'
      // 版本不兼容时每条消息都会死在出网之前，所以要在这里说明白（卡片上也显示）。
      // probe 只读模块、毫秒级，不挡注册。
      const incompatible = await probePiAiCompat()
      if (incompatible !== undefined) ctx.logger.error(`dsh-codearts: ${incompatible}`)
      writeDebugLog?.(`bootstrap: shim ready, registering provider (catalog=${catalog.current().length})`)
      const codearts = createCodeArtsAdapter({
        shim,
        catalog,
        enabledModels,
        retryPolicy: current().retryPolicy,
        apiProtocol: current().apiProtocol,
        resolveAttachments: () => ctx.get('attachments'),
      })

      let releaseAdapter: (() => void) | undefined
      let releaseDirectory: (() => void) | undefined
      try {
        releaseAdapter = ctx.llm.registerAdapter([CODEARTS_PROVIDER], codearts.adapter)
        releaseDirectory = ctx.llm.registerConfigurableProviders([{
          provider: CODEARTS_PROVIDER,
          displayName: 'CodeArts',
          settingsNs: settingsCompatNamespace(ctx),
          settingsPath: [],
          declared: false,
        }])
        startup.registered = true
        writeDebugLog?.('bootstrap: provider registered')
      } catch (error: unknown) {
        startup.error = error instanceof Error ? error.message : String(error)
        throw error
      } finally {
        if (releaseAdapter === undefined || releaseDirectory === undefined) {
          releaseAdapter?.()
          releaseDirectory?.()
        }
      }
      try {
        ctx.effect(() => () => {
          releaseAdapter?.()
          releaseDirectory?.()
        })
      } catch {
        releaseAdapter?.()
        releaseDirectory?.()
      }
      startup.stage = 'discovery'
      // 首轮发现等它完成（自带超时）；超时就按空目录继续，发现循环随后补上。
      await discover(AbortSignal.any([abort.signal, AbortSignal.timeout(STARTUP_DISCOVERY_MS)]))
      if (stopped) return
      // 全静默是 issue #13 的 C 项：注册时目录仍是空的，至少留一条 warn（宿主侧
      // 拿不到模型时不会报错）。有货的这一轮由 discover 自己打 debug。
      if (catalog.current().length === 0) {
        ctx.logger.warn(
          'dsh-codearts: CodeArts provider registered with an empty model catalog; '
            + 'models stay unavailable until discovery succeeds',
        )
      }
      startup.stage = 'ready'
      writeDebugLog?.(`bootstrap: ready (catalog=${catalog.current().length})`)
      if (!stopped) scheduleDiscovery(nextDiscoveryDelay())
    })
  const settled = bootstrap.catch((error: unknown) => {
    startup.error = error instanceof Error ? error.message : String(error)
    ctx.logger.error('dsh-codearts: loopback shim failed to start; provider not registered', error)
  })
  // 外层兜底：shim 启动或 probe 自己卡住时，不能无限期拖住 profile 加载。
  let startupTimedOut = false
  await Promise.race([
    settled,
    new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        startupTimedOut = true
        resolve()
      }, STARTUP_WAIT_MS)
      timer.unref?.()
    }),
  ])
  // 超时说明引导链没走完：必须留一句能看见的话，否则用户只看到「模型里没有 CodeArts」。
  if (startupTimedOut) {
    ctx.logger.warn(
      `dsh-codearts: 启动等待超时（阶段 ${startup.stage}，provider ${startup.registered ? '已注册' : '尚未注册'}），`
        + '引导链继续在后台执行；可打开设置卡片查看体检，或读取 /api/codearts/doctor 自查',
    )
  }
}
