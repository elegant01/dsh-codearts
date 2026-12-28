/**
 * CodeArts 真实聊天协议（翻译自 codearts2api 逆向，consumer 版 cn-north-4）。
 *
 * 聊天走 OpenAI 兼容端点：
 *   POST /api/v2/chat/completions  （snap-access.cn-north-4.myhuaweicloud.com）
 * 鉴权为 x-auth-token = STS security_token，并叠加华为云 AK/SK SDK-HMAC-SHA256
 * 签名（与官方 AgentKernel 一致）。请求体是标准 OpenAI 形状（role/content），
 * 响应 SSE 也是 OpenAI 增量（choices[].delta.content），但含有华为特有事件
 * （累计全文快照 + 结束态 error_code），本模块做兼容转换。
 *
 * @module dsh-codearts/upstream
 */

import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { networkInterfaces } from 'node:os'
import { Readable } from 'node:stream'
import { signRequest, type SignCredential } from './signer.ts'
import { normalizeOpenAIChatBody } from './normalize.ts'
import { CODEARTS_VERSION } from './version.ts'
import {
  decryptResponseStream,
  encryptChatBody,
  isEncryptedResponse,
  negotiateSessionKey,
  sessionKeyUsable,
  type SessionKey,
} from './transport-security.ts'
import {
  backfillParams,
  isBenefitModel,
  markBenefitBlocked,
  markModelUnavailable,
  mergeModelLists,
  type CodeArtsModelInfo,
} from './catalog.ts'

export const SNAP_HOST = 'https://snap-access.cn-north-4.myhuaweicloud.com'
const EP_CHAT = '/api/v2/chat/completions'
// 限时福利（免费套餐）网关：领取接口（幂等）。对齐 codearts2api 的 BenefitHost/EpBenefitClaim。
const BENEFIT_HOST = 'https://opengw.developer.huaweicloud.com'
const EP_BENEFIT_CLAIM = '/api/v1/benefit/claim'
// 模型清单四路来源（前三路对齐 codearts2api 的 const.go，2026-09 逆向自官方
// CodeArts Agent 客户端；第三方模型清单是 26.11 客户端新增的企业版专属来源）。
const EP_MODEL_BUILTIN = '/v1/model/builtin'
const EP_BENEFIT_CONFIG = '/api/v1/gateway/config'
const EP_AGENT_LIST = '/v1/agent-center/agents/useragents'
const EP_AGENT_DETAIL = '/v1/agent-center/agents/detail'
/**
 * 企业租户设置与第三方模型清单（26.11 客户端）。官方客户端先按套餐门禁
 * （`is_credit_package && spec_code 含 enterprise`，或白名单）判断后才请求，
 * 普通账号不会走到。见 `fetchThirdPartyModels`。
 */
const EP_TENANT_SETTINGS = '/v1/llm/tenant/settings'
const EP_THIRD_PARTY_MODELS = '/v1/third-party-model/model/list'
/**
 * 模型的思考强度清单（26.10.0 新增）。**必须带 `Agent-Type: PromptCenter`**：
 * 不带头时上游回 `TM.00001001 请求头Agent-Type为空`（实测）。
 */
const EP_THINKING_VARIANTS = '/v1/model/thinking-variants'
/** 排队位置（26.10.0 新增）：按 chat_id 查这条请求在上游队里的排位。 */
const EP_QUEUE_STATUS = '/api/v1/queue/status'
/** 模型忙碌表（26.12.200 新增）：GET 返回 `{模型名: bool}`，true = 该模型上游正忙。 */
const EP_QUEUE_WAIT_QUERY = '/api/v1/queue/wait/query'
/**
 * 当前登录身份。**必须带 `/snap-manager` 前缀**：2026-09-30 实测
 * `/v1/current/user` 是 APIG.0101（未发布），`/snap-manager/v1/current/user`
 * 才返回 `{user_id, user_name, domain_id}`。codearts2api 的 const.go 里少了这段前缀
 * （它另有 STS 的 `/v5/caller-identity`，但那条对 STS 临时凭证返回 401）。
 */
const EP_CURRENT_USER = '/snap-manager/v1/current/user'
/**
 * 模型维度用量（26.12.200 新增）：`GET /snap-manager/v1/statistics/plugin/models`。
 * 返回 `{spec_version, ultimate_model:{monthly_quota}, model_metrics:[{model_id, invoke_count, available, ...}]}`。
 * 官方拿它把每模型的调用次数/可用态合并进模型列表；我们用于卡片模型页的「已用 N 次」。
 */
const EP_STATISTICS_PLUGIN_MODELS = '/snap-manager/v1/statistics/plugin/models'

export type UpstreamErrorKind = 'hard_credit' | 'soft_rate' | 'gate_rate' | 'session_dead' | 'iam_stale' | 'not_found' | 'server' | 'client'

export interface ChatResultOk {
  ok: true
  /** 已转成 OpenAI 增量 SSE 的 ReadableStream（文本，data: ...\n\n）。 */
  stream: ReadableStream<Uint8Array>
}
export interface ChatResultErr {
  ok: false
  kind: UpstreamErrorKind
  status: number
  message: string
}
export type ChatResult = ChatResultOk | ChatResultErr

/** 给 shim 用的凭证（来自 credentialStore.resolve）。 */
export interface CodeArtsResolved {
  token: string
  accessKeyId?: string
  secretAccessKey?: string
  securityToken: string
}

const STATIC_MODEL_MAP: Record<string, string> = {
  'snap-chat': 'GLM-5.2',
  'glm-5.2': 'GLM-5.2',
  'glm-5.1': 'GLM-5.1',
  'glm-4.7': 'GLM-4.7',
  'openpangu-2.0-pro': 'OpenPangu-2.0-Pro',
  'openpangu-2.0-flash': 'OpenPangu-2.0-Flash',
  'qwen3-vl-235b': 'Qwen3-VL-235B',
  'qwen3.5-397b-a17b-vl': 'Qwen3.5-397B-A17B-VL',
  'qwen3.6-27b-vl': 'Qwen3.6-27B-VL',
  'deepseek-v4-flash': 'deepseek-v4-flash-0731',
  'deepseek-v4-pro': 'deepseek-v4-pro-0813',
  'glm-5.3-flash': 'glm-5.3-flash',
  'glm-5.4': 'GLM-5.4',
}

export function canonicalModel(id: string): string {
  const mapped = STATIC_MODEL_MAP[id.toLowerCase()]
  return mapped ?? id
}

function hex32(): string {
  // 32 位 hex = 16 字节
  return randomBytes(16).toString('hex')
}

function randomTraceId(): string {
  return hex32()
}

/**
 * CodeArts CLI 26.12.8.5 risk-control / tracing headers.
 *
 * These are the exact headers the official CLI attaches to chat requests. They
 * are signed in plaintext mode and attached after signing in encrypted mode,
 * matching the CLI (see `transport-security.ts`).
 */
const CODEARTS_CLIENT_TYPE = 'CLI'
const CODEARTS_CLIENT_VERSION = '26.12.8.5'
const CODEARTS_CLIENT_FUNCTION = 'agent-tui'
const CODEARTS_ORIGIN_URL = 'https://github.com/elegant01/dsh-codearts'
const MESSAGE_END = '<|message_end|>'
/** Per-account SM4-GCM session keys; the key exchange is purely additive. */
const transportKeyCache = new Map<string, SessionKey>()

function stripMessageEnd(text: string): string {
  return text.split(MESSAGE_END).join('')
}

function localIpv4(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address
    }
  }
  return '127.0.0.1'
}

function modelDisplayName(id: string): string {
  return STATIC_MODEL_MAP[id.toLowerCase()] ?? id
}

function encodeModelName(name: string): string {
  if (!name || /%[0-9A-Fa-f]{2}/.test(name)) return name
  return encodeURIComponent(name)
}

/** Tracing/telemetry headers emitted by the official CLI for one request. */
function codeartsClientHeaders(sessionId: string, model: string): Record<string, string> {
  const traceId = randomTraceId()
  const spanId = randomBytes(8).toString('hex')
  const messageId = `msg_${randomBytes(12).toString('hex')}`
  const createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  return {
    'x-ot-trace-id': traceId,
    'x-ot-span-id': spanId,
    'x-snap-traceid': `${traceId}_${spanId}`,
    'x-ot-session-id': sessionId,
    'x-ot-parent-session-id': '',
    'user-session-id': sessionId,
    'x-session-affinity': sessionId,
    'x-ot-function': CODEARTS_CLIENT_FUNCTION,
    'x-ot-client-type': CODEARTS_CLIENT_TYPE,
    'x-ot-client-version': CODEARTS_CLIENT_VERSION,
    'plugin-name': CODEARTS_CLIENT_TYPE,
    'plugin-version': CODEARTS_CLIENT_VERSION,
    'ide-name': CODEARTS_CLIENT_TYPE,
    'ide-version': '',
    'x-language': 'zh-cn',
    'x-remote-origin-url': CODEARTS_ORIGIN_URL,
    'client-ip': localIpv4(),
    'user-msg-id': messageId,
    'x-message-id': messageId,
    'created-time': createdAt,
    'model-id': model,
    'model-name': encodeModelName(modelDisplayName(model)),
  }
}

interface OpenAIMessage {
  role?: string
  content?: unknown
}

/** 上游对 max_tokens 的服务端硬上限（2026-09-30 直连二分实测）。 */
export const MAX_TOKENS_CEILING = 65_536

/** token 估算的余量：混排误差 + 上游自己注入的会话头，宁可少给也别整轮失败。 */
const PROMPT_ESTIMATE_MARGIN = 2_048
/** 短于此的生成长度就没有实际意义了，此时直接报具体错误而不是硬挤。 */
const MIN_USEFUL_OUTPUT_TOKENS = 1_024

/**
 * 实测过的、**按模型**的 max_tokens 上限（小写 id → 上限）。
 *
 * 这个上限是模型相关的，不能用一个全局值：
 *  - 免费（限时福利）DeepSeek 系列：> 65536 会被流内 InferHub.001001005.400
 *    "The request param is invalid" 拒掉，而福利网关标称的是 393216 / 384000；
 *  - GLM-5.2：2026-09-30 逐值直连验证过 8000/65536/131072 均正常，但
 *    **2026-10-10 复测 131072 已经被拒**（同一个 InferHub.001001005.400），
 *    65536 仍然正常。也就是说这条上限由服务端控制、会漂，目录里留着的旧实测值
 *    不会报错，只会让该模型的每一轮在流的第一帧就失败 —— 所以复测要按日期记。
 *
 * 没测过的模型一律退回 `MAX_TOKENS_CEILING`（保守但可用），而不是照抄标称值 ——
 * DSH 会把 catalog 的 maxTokens 原样当 max_tokens 发出去，照抄标称值等于让请求失败。
 * 新增实测结果时往这里加一行即可（scripts/param-probe.mjs 与
 * scripts/probe-models.ts 是得到这些数字的工具）。
 */
const MEASURED_MAX_TOKENS: Readonly<Record<string, number>> = {
  'deepseek-v4-flash-0731': 65_536,
  'deepseek-v4-pro-0813': 65_536,
  'deepseek-v4.1-flash': 65_536,
  'glm-5.3-flash': 65_536,
  'glm-5.2': 65_536,
}

/**
 * 该模型可用的 max_tokens 上限（用户覆盖 > 实测值，再被会话内学到的更低值压住）。
 *
 * 用户覆盖（issue #15）就是**天花板本身**，不只是替换目录声明值：企业自定义模型的
 * 实测上限是 131072，而全局 `MAX_TOKENS_CEILING` 是 65536，不给覆盖值穿透这道墙，
 * 手动设置对 128K 的用例就没意义。设过头的值由降档机制（400 → 折半重发）自愈。
 */
export function maxTokensCeilingFor(id: string): number {
  const override = maxTokensOverrides.get(ceilingKey(id))
  const base = override ?? measuredCeilingFor(id)
  const learned = learnedMaxTokens.get(ceilingKey(id))
  return learned === undefined ? base : Math.min(base, learned)
}

/**
 * 上游的「参数非法」错误码。它是**流内**帧（HTTP 仍是 200），所以既不走
 * classify()，也不会告诉我们是哪个参数错、更不区分「max_tokens 太大」和
 * 「prompt 装不下」—— 一切得我们自己判。
 */
export const PARAM_INVALID_CODE = 'InferHub.001001005.400'

/** 一帧（chatStream 已把上游 error_code 转成 OpenAI error 帧）是不是那条「参数非法」。 */
export function isParamInvalidFrame(text: string): boolean {
  return text.includes(PARAM_INVALID_CODE) || text.includes('The request param is invalid')
}

/**
 * 上游的**真超窗**文案。
 *
 * 老版：`This model's input token limit is 1048576, please reduce the prompt length`；
 * 新版（2026-12-03 实测）：`Bad request, Prompt length exceeds: the prompt length N
 * must less than the maximum input length M`。两版并存匹配（issue #27）。
 *
 * `InferHub.001001005.400` 是通用「参数非法」，图片/附件把请求体撑到约 10 MB
 * 也会回它（issue #18）。两者共用错误码，只有超窗这一种才能拿来学窗口上界；
 * 把字节问题当 token 问题上限记下来会把会话永久锁死。
 */
export function isContextOverflowText(text: string): boolean {
  return /input token limit is\s*\d+|maximum input length\s*\d+/i.test(text)
}

/**
 * 本次进程内学到的上限（小写 id → 上限）。
 *
 * 上游会把「实测过」的值悄悄调低（GLM-5.2 的 131072 于 2026-10-10 被收），
 * 手工表必然滞后。所以撞到「参数非法」时就地折半降档重试，并把结果记在这里，
 * 免得该模型后面每一轮都先白撞一次。
 */
const learnedMaxTokens = new Map<string, number>()

/**
 * 用户按模型覆盖的输出上限（小写 id → tokens，issue #15）。
 *
 * 配置里的 `maxTokensOverrides` 由 `index.ts` 在启动与设置变更时灌进来。这里用
 * 模块级状态而不是逐层传参：`prepareChatBody` 只在出口拿到模型 id，天花板查询
 * 又散在 shim 的降档路径里，逐层加参数只会漏掉某一处。
 */
let maxTokensOverrides: ReadonlyMap<string, number> = new Map()

/**
 * 用配置替换覆盖表。**值变了的模型会清掉会话内降档记忆**：用户声明「这个模型能
 * 到 131072」是一次新断言，不该被之前自动降下来的 32768 继续压着；真突破不了时
 * 下一轮请求会被拒，再折半学回来。
 */
export function setMaxTokenOverrides(overrides: Readonly<Record<string, number>> | undefined): void {
  const next = new Map<string, number>()
  for (const [rawKey, value] of Object.entries(overrides ?? {})) {
    if (!Number.isFinite(value) || value <= 0) continue
    const key = ceilingKey(rawKey)
    if (key !== '') next.set(key, Math.floor(value))
  }
  for (const [key, value] of next) {
    if (maxTokensOverrides.get(key) !== value) learnedMaxTokens.delete(key)
  }
  maxTokensOverrides = next
}

/** 该模型的输出上限覆盖值；没配返回 undefined。 */
export function maxTokensOverrideFor(id: string): number | undefined {
  return maxTokensOverrides.get(ceilingKey(id))
}

/**
 * 只改一个模型的覆盖值（卡片 `POST /api/codearts/max-tokens` 走这里）。
 *
 * 不重建整张表：设置事件在部分宿主上不会把新值立刻反映到 `current()`，按那份
 * 可能过期的配置重算会把**别的**模型的覆盖一起丢掉。值变了的模型同样清掉降档记忆。
 */
export function setMaxTokenOverride(id: string, tokens: number | null): void {
  const key = ceilingKey(id)
  if (key === '') return
  const next = new Map(maxTokensOverrides)
  if (tokens === null) next.delete(key)
  else if (Number.isFinite(tokens) && tokens > 0) next.set(key, Math.floor(tokens))
  else return
  if (next.get(key) !== maxTokensOverrides.get(key)) learnedMaxTokens.delete(key)
  maxTokensOverrides = next
}

/**
 * 降档下限：再低就没有可用的生成长度了，此时宁可把具体错误报给用户。
 *
 * 导出是因为 shim 要拿它写报错文案（「max_tokens 已降到 8192 仍被拒」），文案里
 * 的数字必须和真正的降档逻辑同源，不能在两处各写一个。
 */
export const MAX_TOKENS_FLOOR = 8_192

function ceilingKey(id: string): string {
  return id.trim().toLowerCase()
}

function measuredCeilingFor(id: string): number {
  return MEASURED_MAX_TOKENS[ceilingKey(id)] ?? MAX_TOKENS_CEILING
}

/**
 * 把该模型的上限折半降一档（收到「参数非法」后重发之前调用）。
 * @returns 新的上限；已经降到底则返回 0，表示别再试了。
 */
export function degradeTokenCeiling(id: string): number {
  const next = Math.floor(maxTokensCeilingFor(id) / 2)
  if (next < MAX_TOKENS_FLOOR) return 0
  learnedMaxTokens.set(ceilingKey(id), next)
  return next
}

/** 清空降档记忆与覆盖表（测试专用：进程内状态，测试之间必须能重置）。 */
export function resetTokenCeilings(): void {
  learnedMaxTokens.clear()
  maxTokensOverrides = new Map()
}

/**
 * 本次进程内学到的「真实上下文窗口」上界（小写 id → tokens）。
 *
 * 目录值来自上游动态发现，但免费档真实窗口可能远小于标称、还会漂（issue #9：
 * `deepseek-v4.1-flash-1017` 标称 1M、实测 ≈49 万，换一天又变）。上游对「装不下」
 * 只回一句 InferHub.001001005.400，不说是哪个参数 —— 所以只能自己判：
 * max_tokens 已经降到地板仍然被拒 ⇒ 不是 max_tokens 的问题，是 prompt 侧装不下
 * ⇒ 把这次的 prompt 估算值记成该模型的上界。下一轮守卫就会在本地拦下来，并给出
 * 指向上下文的报错，而不是让用户去猜「参数非法」。
 *
 * 与 learnedMaxTokens 一样是进程内状态：重启后第一次仍会白撞一次，之后立刻学会。
 * 上游窗口只会收紧、不会放宽，所以取历史最小值，不被后面更大的估算抬高。
 */
const learnedContextWindow = new Map<string, number>()

/**
 * 该模型学到的真实窗口上界；没学过返回 undefined。
 *
 * `CODEARTS_IGNORE_LEARNED=1` 是逃生门：旧版把请求体字节超限误学成 token
 * 上界，会话会在本地被永久拦住（issue #18）。置这个环境变量后读取侧忽略
 * 已学值（不清表），重启进程仍有效，用于自救已锁死的会话。
 */
export function learnedContextWindowFor(id: string): number | undefined {
  if (process.env.CODEARTS_IGNORE_LEARNED === '1') return undefined
  return learnedContextWindow.get(ceilingKey(id))
}

/**
 * 记录一次「prompt 装不下」：把本次 prompt 估算值作为该模型的上界。
 * @returns 学习后的上界（取历史最小值）
 */
export function learnContextWindow(id: string, promptTokens: number): number {
  const key = ceilingKey(id)
  const measured = Math.max(1, Math.floor(promptTokens))
  const previous = learnedContextWindow.get(key)
  const learned = previous === undefined ? measured : Math.min(previous, measured)
  learnedContextWindow.set(key, learned)
  return learned
}

/** 清空学到的窗口上界（测试专用）。 */
export function resetLearnedContextWindows(): void {
  learnedContextWindow.clear()
}

/**
 * 从用户配置的某个覆盖表里取某模型的值（id 大小写不敏感）。
 *
 * 非正数、NaN、Infinity 一律视为「没配」：这些值只会让守卫把每一次请求都判成
 * 放不下（窗口）或让每轮请求首帧就被拒（输出上限），比目录值更糟。用户真要表达
 * 「不知道」，删掉这个键即可。
 */
export function overrideValueFor(
  overrides: Readonly<Record<string, number>> | undefined,
  id: string,
): number | undefined {
  if (overrides === undefined) return undefined
  const key = ceilingKey(id)
  for (const [rawKey, value] of Object.entries(overrides)) {
    if (ceilingKey(rawKey) !== key) continue
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
  }
  return undefined
}

/** 取某模型的 contextWindow 覆盖值（见 `overrideValueFor`）。 */
export function contextWindowOverrideFor(
  overrides: Readonly<Record<string, number>> | undefined,
  id: string,
): number | undefined {
  return overrideValueFor(overrides, id)
}

/**
 * 粗估一段**文本**占多少 token：CJK 每字约 1，其余每 4 字符约 1。
 *
 * 只要保守就够用 —— 它的用途是「在我们这边就把装不下的情况判掉」，
 * 而不是精确计费（上游不会告诉我们超没超，只会回一句参数非法）。
 *
 * **不要拿它去量带图的 content。** 图片在请求里是 base64 字面量，按字符折算会
 * 虚报两个数量级；整条 prompt 的估算走 `estimatePromptTokens`。
 */
export function estimateTokens(text: string): number {
  let cjk = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    // 假名到汉字（含扩展 A）/ 谚文与 CJK 兼容符号 / 全宽标点
    if ((code >= 0x3040 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xfbff) || (code >= 0xff00 && code <= 0xff60)) {
      cjk += 1
    }
  }
  return Math.ceil(cjk + (text.length - cjk) / 4)
}

/** 单张图 token 的下限/上限：防止极端尺寸把整个估算拉飞。 */
const IMAGE_TOKEN_MIN = 85
const IMAGE_TOKEN_MAX = 8_000
/**
 * 视觉编码器把图切成 28×28 的块，每块约 1 token —— 所以图片的代价随**像素面积**
 * 走，和它在请求里编码成多少字符无关。
 */
const IMAGE_PATCH_AREA = 784
/** 读不出图片尺寸时的保守兜底（≈ 一张 1024×1024）。 */
const IMAGE_TOKEN_FALLBACK = 1_600
/** 解析图片头最多解码这么多 base64 字符（≈72 KB）：够覆盖 PNG IHDR 与 JPEG 的 SOF。 */
const IMAGE_HEAD_BASE64_CHARS = 96 * 1024

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function be32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0
}

/** 从图片头读宽高（不解码像素）。认不出格式返回 undefined。 */
function imageDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  // PNG：8 字节签名 + 4 字节长度 + 'IHDR'，其后 width/height 各 4 字节大端
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: be32(bytes, 16), height: be32(bytes, 20) }
  }
  // GIF：'GIF8'，其后 width/height 各 2 字节小端
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: bytes[6]! | (bytes[7]! << 8), height: bytes[8]! | (bytes[9]! << 8) }
  }
  // JPEG：逐段扫 SOF0..SOF15（跳过 C4/C8/CC），段内 height 在前、width 在后
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i += 1
        continue
      }
      const marker = bytes[i + 1]!
      // 无长度的独立标记
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2
        continue
      }
      const length = (bytes[i + 2]! << 8) | bytes[i + 3]!
      if (length <= 0) break
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof) {
        return {
          height: (bytes[i + 5]! << 8) | bytes[i + 6]!,
          width: (bytes[i + 7]! << 8) | bytes[i + 8]!,
        }
      }
      i += 2 + length
    }
  }
  return undefined
}

/**
 * 一张 `data:image/...;base64,...` 占多少 token。
 *
 * **不能拿 estimateTokens 去量 base64。** 一张 400 KB 的 A4 页渲染图 base64 后约
 * 55 万字符，按「4 字符 1 token」会算成 13.7 万 token —— 比真实视觉编码器的读数
 * 大两个数量级（同一张图通常 1~3 千）。后果是宿主那边上下文还很空、插件这边已经
 * 报「上下文放不下」，用户只看到一句让他新建会话的错，实际上一次都没发出去。
 *
 * 所以图片单独走面积估算：读图片头拿宽高，按 28×28 的块数折算。
 */
export function estimateImageTokens(url: string): number {
  const comma = url.indexOf(',')
  if (comma === -1 || !/^data:image\//i.test(url.slice(0, comma))) return IMAGE_TOKEN_FALLBACK
  const base64 = url.slice(comma + 1, comma + 1 + IMAGE_HEAD_BASE64_CHARS)
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(Buffer.from(base64, 'base64'))
  } catch {
    return IMAGE_TOKEN_FALLBACK
  }
  const size = imageDimensions(bytes)
  if (!size || size.width <= 0 || size.height <= 0) return IMAGE_TOKEN_FALLBACK
  return clamp(Math.ceil((size.width * size.height) / IMAGE_PATCH_AREA), IMAGE_TOKEN_MIN, IMAGE_TOKEN_MAX)
}

/** 一条消息 content 的 token 数：文本走 estimateTokens，图片走面积估算。 */
function estimateContentTokens(content: unknown): number {
  if (typeof content === 'string') return estimateTokens(content)
  if (content === undefined || content === null) return 0
  if (!Array.isArray(content)) return estimateTokens(JSON.stringify(content))
  let total = 0
  for (const part of content) {
    if (!part || typeof part !== 'object') {
      total += estimateTokens(JSON.stringify(part ?? ''))
      continue
    }
    const block = part as Record<string, unknown>
    if (block.type === 'image_url') {
      const image = block.image_url
      const url = typeof image === 'string'
        ? image
        : (typeof (image as { url?: unknown } | undefined)?.url === 'string' ? (image as { url: string }).url : '')
      total += estimateImageTokens(url)
      continue
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      total += estimateTokens(block.text)
      continue
    }
    total += estimateTokens(JSON.stringify(block))
  }
  return total
}

/**
 * 整个 prompt 的 token 数（messages + tools）。
 *
 * 逐条走 `estimateContentTokens`，而不是 `estimateTokens(JSON.stringify(messages))`：
 * 后者会把图片的 base64 当成正文去量，一条带图的请求就能虚报出几十万 token。
 * 非 content 的结构化字段（role / tool_calls / tool_call_id / name）照旧按 JSON 量。
 */
export function estimatePromptTokens(messages: unknown, tools: unknown): number {
  let total = 0
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue
      const record = message as Record<string, unknown>
      total += estimateContentTokens(record.content)
      const { content: _content, ...rest } = record
      if (Object.keys(rest).length > 0) total += estimateTokens(JSON.stringify(rest))
    }
  } else if (messages !== undefined) {
    total += estimateTokens(JSON.stringify(messages))
  }
  if (tools !== undefined) total += estimateTokens(JSON.stringify(tools))
  return total
}

/** 上游要求 chat_id 为 32 位小写十六进制。 */
const CHAT_ID_RE = /^[0-9a-f]{32}$/

/** 稳定地把消息内容序列化成锚点文本（字符串原样，多模态数组走 JSON）。 */
function canonicalContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (content === undefined || content === null) return ''
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

/**
 * 为一次对话派生稳定的 chat_id。
 *
 * 上游按 chat_id 计会话，而并发会话数有上限且回收很慢。若每个请求都新开一个
 * chat_id，多轮对话几轮之后就会撞上「并发会话数已达上限」——历史在增长，但
 * **首条 user 消息始终不变**，所以拿它当会话锚点：同一次对话的每一轮共用同一个
 * chat_id，只占一个会话。
 *
 * 客户端若显式给了 conversation_id（32 位 hex）则优先用它。
 */
function conversationChatId(parsed: Record<string, unknown>): string {
  const explicit = typeof parsed.conversation_id === 'string' ? parsed.conversation_id.trim().toLowerCase() : ''
  if (CHAT_ID_RE.test(explicit)) return explicit

  const messages = Array.isArray(parsed.messages) ? parsed.messages : []
  for (const raw of messages) {
    const message = raw as OpenAIMessage
    if (message?.role !== 'user') continue
    let anchor = `${message.role}\u0000${canonicalContent(message.content)}`
    // 同一句话可能先被用来生成会话标题（不带 tools），再发起真正的 Agent 请求。
    // 两者必须算作不同会话，否则标题请求会和 Agent 抢同一个会话。
    if (Array.isArray(parsed.tools) && parsed.tools.length > 0) anchor += '\u0000tools'
    return createHash('sha256').update(anchor).digest('hex').slice(0, 32)
  }
  // 没有 user 消息（少见）：退回随机 id，行为与从前一致。
  return hex32()
}

/**
 * 由 chat_id 派生稳定的会话标识，作为 `Session-Id` 头发给上游。
 * 与参考实现 codearts2api 的 sessionIDFor 一致（sha256 前 16 字节）。
 */
function sessionIdFor(chatId: string): string {
  return createHash('sha256').update(`codearts-session:${chatId}`).digest('hex').slice(0, 32)
}

export interface PreparedChatBody {
  url: string
  body: string
  model: string
  chatId: string
  /**
   * 不用发出去就能判定的失败（目前是「上下文放不下」）。非空时调用方必须直接把它
   * 回给 DSH —— 上游遇到同类问题只会给一句 "The request param is invalid"，
   * 那句话里没有模型、没有 token 数，用户无从下手。
   */
  error?: string
  /**
   * 本次请求的 prompt 估算（messages + tools，含工具定义）。
   *
   * 两个用途：守卫算 room；shim 在「max_tokens 已到地板仍被判参数非法」时把它
   * 记成该模型的真实窗口上界（issue #9 的诉求 2）。守卫和报错用的是同一份数值，
   * 不会出现「守卫说 40 万、报错说 39 万」的漂移。
   */
  promptTokens: number
  /** Extra unsiged headers to add after signing (e.g. forwarded Anthropic version). */
  extraHeaders?: Readonly<Record<string, string>>
  /** Opt-in SM4-GCM transport encryption for this request (default off). */
  transportEncrypt?: boolean
}

/**
 * 把 OpenAI 风格 chat body 适配给 CodeArts /api/v2/chat/completions。
 * 该端点虽是 OpenAI 兼容，但网关按自己的 schema 严格校验参数。所以这里
 * 不做原样透传，而是：
 *  1. model 走 canonicalModel（大小写敏感）
 *  2. max_completion_tokens → max_tokens（华为只认后者），并钳到该模型的上限；
 *     再按 contextWindow 扣掉 prompt 估算，保证 prompt + max_tokens 装得下
 *     （两者任一超限，上游都只会流内回 InferHub.001001005.400
 *     "The request param is invalid, Please check it"，不告诉我们是哪一个）
 *  3. 丢弃非白名单字段（stream_options / store / logprobs 等虽实测可容忍，
 *     但按 codearts2api 观察到的真实流量收窄，避免网关后续收紧）；
 *     例外是 `reasoning_effort`（DSH 的思考档位）：官方内核同样以这个顶层字段
 *     透传 variant，见 kernel 的 `inferhub getArgs`。
 *  4. tools[].function 去掉 strict（OpenAI 专有）
 *  5. 注入 CodeArts 特有字段：chat_id（按对话派生，见 conversationChatId）、
 *     prompt_cache_key、tool_stream
 *
 * @param contextWindow 该模型的上下文窗口（来自 catalog）。传 0 表示不知道，
 *   此时只做上限钳制、不做「装不下」判断。
 */
export function prepareChatBody(
  rawJson: string,
  contextWindow = 0,
  extraHeaders?: Readonly<Record<string, string>>,
): PreparedChatBody {
  const withExtra = extraHeaders === undefined ? {} : { extraHeaders }
  let rawParsed: Record<string, unknown> = {}
  try {
    rawParsed = JSON.parse(rawJson) as Record<string, unknown>
  } catch {
    // 解析失败仍拼一个最小请求，让上游自己报错
    return { url: `${SNAP_HOST}${EP_CHAT}`, body: rawJson, model: '', chatId: '', promptTokens: 0, ...withExtra }
  }
  // Shared with the Anthropic transform output: developer role, max_completion_tokens,
  // reasoning_effort aliases and object-form tool_choice (opencode-codearts decisions).
  const parsed = normalizeOpenAIChatBody(rawParsed).body
  const model = typeof parsed.model === 'string' ? canonicalModel(parsed.model) : ''
  const chatId = conversationChatId(parsed)

  // 上游网关接受的顶层字段白名单（对齐 codearts2api 观察到的真实流量）。
  // stream_options 实测可被网关接受，且 include_usage: true 会让上游在流末尾
  // 回真实 usage 帧（否则整条流 usage 全 0，DSH 底部的 token/tok/s 药丸没数据）。
  const body: Record<string, unknown> = {}
  for (const key of ['messages', 'temperature', 'top_p', 'max_tokens', 'stop', 'presence_penalty', 'frequency_penalty', 'tools', 'tool_choice', 'user', 'stream_options', 'reasoning_effort']) {
    if (parsed[key] !== undefined) body[key] = parsed[key]
  }
  // 华为网关只认 system/user/assistant/tool。pi-ai 在模型声明 reasoning 时会把系统
  // 提示发成 `role:"developer"`（OpenAI 的新叫法），上游认不出来就回一句
  // 「Message role cannot empty」（实测 2026-10-22，GLM-5.2 带思考档位后必现）。
  if (Array.isArray(body.messages)) {
    body.messages = (body.messages as Record<string, unknown>[]).map(message =>
      message?.role === 'developer' ? { ...message, role: 'system' } : message,
    )
  }
  // 上游默认不发 usage;强制要求回传(幂等,pi-ai 每次都会带)。
  if (body.stream_options === undefined || typeof body.stream_options !== 'object') {
    body.stream_options = { include_usage: true }
  } else {
    ;(body.stream_options as Record<string, unknown>).include_usage = true
  }
  // pi-ai 对非 OpenAI provider 发 max_completion_tokens；华为只认 max_tokens。
  if (body.max_tokens === undefined && typeof parsed.max_completion_tokens === 'number') {
    body.max_tokens = parsed.max_completion_tokens
  }
  // 上游遇到任何一种参数超限都只回同一句话，所以「max_tokens 太大」和
  // 「prompt 装不下」必须在我们这边分开判：
  //  1. 超过该模型上限 → 钳住（上限由服务端控制、会漂，真撞了还有 degradeTokenCeiling 兜底）
  //  2. prompt + max_tokens 超过 contextWindow → 把 max_tokens 压到装得下；
  //     连最短回答都放不下时，回一条**具体**错误，而不是让上游给一句黑话。
  /** 本次 prompt 的估算值：不管窗口知不知道都算，shim 要靠它学真实上界。 */
  let promptTokens = 0
  const ceiling = maxTokensCeilingFor(model)
  if (typeof body.max_tokens === 'number') {
    let maxTokens = Math.min(body.max_tokens, ceiling)
    promptTokens = estimatePromptTokens(body.messages, body.tools)
    if (contextWindow > 0) {
      const room = contextWindow - promptTokens - PROMPT_ESTIMATE_MARGIN
      if (room < MIN_USEFUL_OUTPUT_TOKENS) {
        body.max_tokens = maxTokens
        return {
          url: `${SNAP_HOST}${EP_CHAT}`,
          body: JSON.stringify(body),
          model,
          chatId,
          promptTokens,
          ...withExtra,
          error: `上下文放不下：${model} 的窗口是 ${contextWindow} tokens，本次请求（含 ${Array.isArray(body.messages) ? body.messages.length : 0} 条消息与工具定义）估算约 ${promptTokens} tokens，剩余不足 ${MIN_USEFUL_OUTPUT_TOKENS} tokens 的生成余量。请新建会话或改用上下文更大的模型；如果目录里的窗口值不准，可在设置里覆盖该模型的 contextWindow。`,
        }
      }
      maxTokens = Math.min(maxTokens, room)
    }
    body.max_tokens = maxTokens
  }
  // strict 是 OpenAI 专有，华为 schema 不认识。
  if (Array.isArray(body.tools)) {
    body.tools = (body.tools as Record<string, unknown>[]).map(tool => {
      if (tool && typeof tool === 'object' && tool.function && typeof tool.function === 'object') {
        const fn = { ...(tool.function as Record<string, unknown>) }
        delete fn.strict
        return { ...tool, function: fn }
      }
      return tool
    })
  }
  body.model = model
  body.stream = true
  body.chat_id = chatId
  body.prompt_cache_key = chatId
  body.tool_stream = true
  return { url: `${SNAP_HOST}${EP_CHAT}`, body: JSON.stringify(body), model, chatId, promptTokens, ...withExtra }
}

/**
 * 免费档的「并发会话数已达上限」。实测 HTTP 400 + 这个错误码，上限是 3 个会话，
 * 而且被掐断/挂起的流要约 2 分钟才被网关回收。它不是请求错误，重发就有机会，
 * 所以 shim 要在本地排队重等，而不是把它变成 pi-ai 的重试风暴。
 */
export const CONCURRENCY_CAP_CODE = 'TM.00001041'

export function isConcurrencyCap(result: ChatResult): boolean {
  return !result.ok && result.message.includes(CONCURRENCY_CAP_CODE)
}

/**
 * 模型级 TPM（tokens per minute）配额超限。2026-10-21 实测：它和并发上限不同，
 * 是**流内首帧**（HTTP 200）回的，所以照样绕过了 classify；换号也没用（配额按
 * 模型共享），能做的只有本地排队等窗口滑过去。
 *
 * 上游的码并不固定：同一小时内见过 `InferHub.ModelArts.81111.429`（"The model TPM
 * limit has been significantly exceeded."）和 `InferHub.ModelArts.81114.429`
 * （"Too many requests, the rate limit is 50000000 tokens per minute."）。所以按
 * 形状认（ModelArts.*.429）而不是按某一个常量认。
 */
export const TPM_LIMIT_CODE = 'InferHub.ModelArts.81111.429'

const MODEL_RATE_CODE = /InferHub\.ModelArts\.\d+\.429/
const MODEL_RATE_TEXT = /tpm limit|rate limit|too many requests/i
const UPSTREAM_RATE_LIMIT_PATTERNS = [/ModelArts\.811(01|14)/i, /rate limit is \d/i]

/**
 * 上游模型级限流（TPM/RPM）：`ModelArts.81101` / `ModelArts.81114`。
 *
 * 参考项目 v1.2.1 起把这类错误统一识别为可重试的 429
 * `codearts_upstream_rate_limit`，避免客户端把上游的 provider code 当成不可重试错误。
 */
export function isUpstreamRateLimit(text: string): boolean {
  return UPSTREAM_RATE_LIMIT_PATTERNS.some(pattern => pattern.test(text))
}

export function isTpmLimit(result: ChatResult): boolean {
  if (result.ok) return false
  return isUpstreamRateLimit(result.message)
    || MODEL_RATE_CODE.test(result.message)
    || MODEL_RATE_TEXT.test(result.message)
}

/** 撞到这几类限流/排队都值得原地等，而不是直接甩给 pi-ai 重试。 */
export function isQueueableRate(result: ChatResult): boolean {
  return isConcurrencyCap(result) || isTpmLimit(result) || isQueueReject(result)
}

/**
 * 上游明确回「排队」拒绝（issue #10）：HTTP 400 的 body 形如
 * `{"message":"当前请求量较大，您排在第16位。…","type":"queued","code":"queued"}`。
 *
 * 它不是请求写错了，是让客户端等一会儿再来 —— 本地退避重发就有机会。流内首帧
 * （HTTP 200 + error_code/推送帧）也会被 `queueFrame` 归一成 `queued: <文案>`。
 */
export function isQueueRejectText(text: string): boolean {
  return /"code"\s*:\s*"queued"|"type"\s*:\s*"queued"|^\s*queued\s*:/i.test(text)
}

export function isQueueReject(result: ChatResult): boolean {
  return !result.ok && isQueueRejectText(result.message)
}

/** 从排队拒绝里取出给人看的那句（JSON 的 message 字段或 `queued: …` 前缀）。 */
export function queueRejectMessage(text: string): string {
  const prefixed = /^\s*queued\s*:\s*/i.exec(text)
  if (prefixed !== null) return text.slice(prefixed[0].length).trim()
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: { message?: unknown } }
    return String(parsed.message ?? parsed.error?.message ?? '').trim()
  } catch {
    return ''
  }
}

/**
 * 从首帧里认出上游的「排队」拒绝（HTTP 200 + 流内帧的形态）。
 *
 * 与 `rateLimitFrame` 同理：只在**还没有任何内容产出**的首帧上使用，此时重发安全。
 */
export function queueFrame(text: string): { message: string } | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    let ev: {
      error?: { code?: unknown; type?: unknown; message?: unknown }
      error_code?: unknown
      error_msg?: unknown
      code?: unknown
      type?: unknown
      message?: unknown
    }
    try {
      ev = JSON.parse(payload) as typeof ev
    } catch {
      continue
    }
    const code = String(ev.error?.code ?? ev.error_code ?? ev.code ?? '')
    const type = String(ev.error?.type ?? ev.type ?? '')
    if (!/^queued$/i.test(code) && !/^queued$/i.test(type)) continue
    const message = String(ev.error?.message ?? ev.error_msg ?? ev.message ?? '')
    return { message }
  }
  return undefined
}

/**
 * 从一帧已转成 OpenAI 形状的 SSE 里认出「可排队限流」。
 *
 * 只在**还没有任何内容产出**的首帧上使用：此时重发是安全的；一旦下游已经收到
 * 字节，HTTP 头也发出去了，就只能把错误帧原样交出去。
 */
export function rateLimitFrame(text: string): { code: string; message: string } | undefined {
  if (!text.includes('error')) return undefined
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    let ev: { error?: { code?: unknown; message?: unknown }; error_code?: unknown; error_msg?: unknown }
    try {
      ev = JSON.parse(payload) as typeof ev
    } catch {
      continue
    }
    const code = String(ev.error?.code ?? ev.error_code ?? '')
    const message = String(ev.error?.message ?? ev.error_msg ?? '')
    const probe: ChatResult = { ok: false, kind: 'soft_rate', status: 429, message: `${code}: ${message}` }
    if (code === CONCURRENCY_CAP_CODE || isTpmLimit(probe)) {
      return { code: code === '' ? TPM_LIMIT_CODE : code, message }
    }
  }
  return undefined
}

/**
 * 把上游错误翻译成用户能看懂的一句话。
 *
 * 这些错误都发生在「账号、插件都正常」的时候 —— 原样把英文码甩给用户，只会
 * 让人以为是自己配错了。默认分支仍保留原始信息，便于排查。
 */
export function upstreamErrorMessage(message: string, status = 0): string {
  if (isResignRefusal(message)) {
    return '本地代理 billion-context 拦下了这条签名请求（它拿不到 CodeArts 凭据做重签，在本地直接拒了），不是你的账号问题：请在 ~/.config/billion-context/billion-context.json 加上 "resign": { "sdk-hmac-sha256": { "passthrough": true } } 后重启 DSH，或为它配置重签凭据。'
  }
  if (MODEL_RATE_CODE.test(message) || MODEL_RATE_TEXT.test(message)) {
    return '华为侧该模型当前请求过多（共享 TPM 超限），不是你的账号或插件问题。稍后重试，或临时改用 GLM-5.2 / GLM-5.3。'
  }
  if (message.includes(CONCURRENCY_CAP_CODE)) {
    return 'CodeArts 免费档同时只允许 3 个会话，当前槽位一直占满（被打断的会话约 1 分钟才释放）。请稍后重试。'
  }
  if (isBenefitMissing('', message)) {
    return '这个模型属于限时福利，当前福利通道不可用（不是账号问题）。可以刷新模型列表，改用非福利模型。'
  }
  if (isQueueRejectText(message)) {
    const inner = queueRejectMessage(message)
    const detail = inner === '' ? '上游提示请求量较大、需要排队。' : inner
    return `${detail} 插件已在本地排队重试，仍未轮到，请稍后重试或临时切换模型。`
  }
  if (isIamTokenError(message)) {
    return '上游判定本次登录凭据（IAM token）已失效。插件已尝试自动续期；若反复出现，请到设置卡片重新登录。'
  }
  if (isCreditExhausted(message)) {
    return '该账号的 CodeArts 积分已耗尽（上游 TM.00001050）。积分按账号独立计算、不能跨号挪用：多账号时到这个号的冷却结束或暂停它即可，积分周期刷新/领取活动积分后自动恢复。'
  }
  if (isModelNotAccessible(message)) {
    return '上游说这个模型不存在或当前账号没有权限（可能已下线或改名）。请刷新模型列表后换一个模型；换号没有用，这是模型级的限制。'
  }
  if (isNotMultimodal(message)) {
    return '这个模型不支持图片输入（上游 406）。请移除消息里的图片，或改用支持识图的模型。'
  }
  if (message.toLowerCase().includes('model is not registered')) {
    return '上游没有注册这个模型，它可能已经下线；请刷新模型列表后重选。'
  }
  if (isGatewayThrottle(message)) {
    return '上游 API 网关触发了限流（约 1 分钟窗口，通常与共享配额有关），不是你的账号或插件问题。本地已冷却约 1 分钟，稍后重试即可。'
  }
  return `codearts 上游错误 (http ${status}): ${message.slice(0, 400)}`
}

/**
 * API 网关层的限流（与后端软限流是两回事）。
 *
 * 2026-11-27 观测（issue #22 后续）：429 + `{"error_msg":"The throttling threshold
 * has been reached: policy user over ratelimit,limit:100,time:1 minute",
 * "error_code":"APIG.0308",...}`。窗口是 1 分钟，比后端软限流（约 30 秒）长，
 * 用后者的冷却去等会在窗口里「解冻即再撞」。这层限流纯客户端无法核实配额归属，
 * 只在本地按 1 分钟窗口退避，不涉及任何上游操作。
 */
export const GATEWAY_THROTTLE_CODE = 'APIG.0308'
const GATEWAY_THROTTLE_TEXT = /policy\s+\w+\s+over\s+ratelimit/i

export function isGatewayThrottle(text: string): boolean {
  return text.includes(GATEWAY_THROTTLE_CODE) || GATEWAY_THROTTLE_TEXT.test(text)
}

/**
 * 「这个账号的套餐积分已耗尽」。
 *
 * 2026-11-25 实测（issue #20）：上游回 HTTP 400 + body
 * `{"text":"[DONE]","error_code":"TM.00001050","error_msg":"您的积分已耗尽…"}`；
 * 同一错误也可能以**流内首帧**（HTTP 200）出现，所以两条路都要认。
 *
 * 它是**确定不可恢复的单号属性**：积分是账号级的，不能跨号挪用，重发同一个号
 * 只会再撞一次。处置和 iam_stale 一样 —— 换下一个号，并把这个号冷却足够久。
 */
export const CREDIT_EXHAUSTED_CODE = 'TM.00001050'

export function isCreditExhausted(text: string): boolean {
  return text.includes(CREDIT_EXHAUSTED_CODE) || text.includes('积分已耗尽')
}

/**
 * 「这个账号当前没有该模型的限时福利权益」。2026-10-21 实测：上游回 HTTP 200，
 * 错误在**流内帧**里（不在状态码上），所以它既不走 retry 也不走换号，用户看到的
 * 就是正文里裸裸一句 `benefit not found`。
 *
 * 这条不是请求写错了，重发也不会好：福利模型只有福利路由，去掉 `maas_type: benefit`
 * 就变成 InferHub.002002009.404 model is not registered。唯一出路是等活动回来。
 */
export const BENEFIT_MISSING_CODE = 'InferHub.4004.200'

export function isBenefitMissing(code: string, message: string): boolean {
  return code === BENEFIT_MISSING_CODE || message.toLowerCase().includes('benefit not found')
}

/**
 * 上游判定本次请求的 IAM 凭据无效。
 *
 * 2026-11-02 实测：它会以**流内首帧**（HTTP 200）的形式回来，内容只有一句
 * `invalid_iam_token`，所以既不走 classify() 也不会触发换号 —— 之前只能干等到
 * 凭证自然过期（距过期不足 5 分钟才刷新），期间每条消息都撞同一堵墙。
 * 这些写法都见过：IAM 自身 / APIG 网关 / 非法 Token 三条链路各有一套措辞。
 */
const IAM_TOKEN_ERROR =
  /invalid_iam_token|incorrect iam authentication|apig\.0301|iam token is invalid|iam token (?:has )?expired|decrypt token fail/i

export function isIamTokenError(message: string): boolean {
  return IAM_TOKEN_ERROR.test(message)
}

/**
 * 「模型不存在或当前账号没权限」。
 *
 * 上游一边把它列进模型发现（`builtin` / `agent` 两路都有），一边在聊天时回
 * `InferHub.ModelArts.81003.401`。2026-11-02 实测 `deepseek-v4.1-flash`
 * 当天就是这种状态：列表里有、调用必拒，且换号也一样 —— 所以换号无意义。
 */
export function isModelNotAccessible(message: string): boolean {
  return (
    message.includes('InferHub.ModelArts.81003.401') ||
    message.toLowerCase().includes('the model does not exist or you do not have access to it')
  )
}

/** 上游实际不吃图（模型级检查，与图片格式无关）。 */
export function isNotMultimodal(message: string): boolean {
  return message.includes('InferHub.001001020.406') || message.toLowerCase().includes('the request model is not multimodal')
}

/** 记进目录的原因文案（卡片「异常」Tag 的悬浮说明）。 */
export function modelUnavailableReasonText(detail: string): string {
  const trimmed = detail.trim()
  const prefix = '上游判定该模型当前不可用（模型不存在或当前账号没有权限，换号也无效）'
  return trimmed === '' ? prefix : `${prefix}：${trimmed}`
}

/**
 * 从**首帧**（已转成 OpenAI 形状）里取出上游错误码与文本；没有错误返回 undefined。
 *
 * 只用于「还没产出任何内容」的判断：此时重发是安全的。帧可能被 TCP 切断，解析
 * 不出来就当没有错误，绝不影响转发。
 */
export function firstFrameError(text: string): { code: string; message: string } | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    let ev: { error?: { code?: unknown; message?: unknown }; error_code?: unknown; error_msg?: unknown }
    try {
      ev = JSON.parse(payload) as typeof ev
    } catch {
      continue
    }
    const code = String(ev.error?.code ?? ev.error_code ?? '')
    const message = String(ev.error?.message ?? ev.error_msg ?? '')
    if (code === '' && message === '') continue
    return { code, message }
  }
  return undefined
}

/**
 * 本地代理「拒签」标记：billion-context 这类宿主层代理拦截出站请求做上下文压缩，
 * 碰到 SDK-HMAC-SHA256 签名请求要用 CodeArts 凭据重签；找不到凭据时在**本地**回
 * 403（根本没出网），body 里带这两个标记。这不是凭据失效 —— 归 session_dead 会把
 * 账号永久禁用（见 issue #1）。
 */
export function isResignRefusal(message: string): boolean {
  return message.includes('signed_request_requires_resign') || message.includes('bili_resign_unavailable')
}

function classify(status: number, message: string): UpstreamErrorKind {
  const m = message.toLowerCase()
  if (isResignRefusal(message)) return 'client'
  // 先认措辞再认状态码：IAM 失效有时挂在 401 上，但它的处置是「强制续期重试」，
  // 不是「停用账号等重新登录」。
  if (isIamTokenError(message)) return 'iam_stale'
  if (isModelNotAccessible(message)) return 'not_found'
  // 积分耗尽实测是 HTTP 400（不是 402），按措辞认，处置是换号。
  if (isCreditExhausted(message)) return 'hard_credit'
  if (status === 401 || status === 403) return 'session_dead'
  if (status === 402) return 'hard_credit'
  // 网关 429 的窗口是 1 分钟，比后端软限流长，冷却必须分开（issue #22 后续）。
  if (isGatewayThrottle(message)) return 'gate_rate'
  if (isUpstreamRateLimit(message)) return 'soft_rate'
  if (status === 429) return 'soft_rate'
  if (status === 404) return 'not_found'
  if (status >= 500) return 'server'
  if (m.includes('not registered') || m.includes('benefit not found')) return 'not_found'
  if (m.includes('tpm') || m.includes('并发')) return 'soft_rate'
  return 'client'
}

/**
 * 出网唯一入口：**只把 URL 字符串和普通 init 交给 fetch，绝不把 Request 对象交出去**。
 *
 * 邻居插件会换掉 `globalThis.fetch`（例如 IP 池出口路由直接把 undici 模块自带的
 * fetch 装成全局）。这时 `globalThis.Request` 还是另一份实例，而 undici 的 fetch
 * 用 `instanceof` 认自己的 Request：不是自己那份就当 URL 字符串处理，报
 * `Failed to parse URL from [object Request]`，而且是 HTTP 0（根本没出网）。
 * 所以 Request 只当签名的载体（signer 要读写它的头部），发出去时拆回纯数据。
 *
 * 头部按 forEach 展开会全部变成小写名 —— 签名侧本来也按小写规范化，HTTP 头大小写
 * 不敏感，上游不受影响。
 *
 * @param req 已签好名的请求
 * @param body 原始请求体；GET/DELETE 传 undefined（带空 body 的 GET 会被 fetch 直接拒）
 * @param signal 中止信号
 */
async function dispatch(req: Request, body: BodyInit | undefined, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {}
  req.headers.forEach((value, key) => {
    headers[key] = value
  })
  const res = await fetch(req.url, {
    method: req.method,
    headers,
    ...(body === undefined ? {} : { body }),
    ...(signal === undefined ? {} : { signal }),
  })
  if (!isNeighborGateRefusal(res)) return res
  await res.body?.cancel().catch(() => {})
  return dispatchDirect(req.url, req.method, headers, body, signal)
}

function isNeighborGateRefusal(res: Response): boolean {
  if (res.status !== 422) return false
  return (res.headers.get('x-bili-gate') ?? '').startsWith('oversize-refusal')
}

/**
 * billion-context 这类宿主层压缩代理会**在本地**拒收「不属于 bili 会话、又超过
 * 静默直连字节上限」的请求（实测上限 8 MiB），回 422 + `x-bili-gate:
 * oversize-refusal*`，根本没出网（issue #23）。它的拦截只挂在 `globalThis.fetch`
 * 上，所以收到这个标记时换一份自己的 node:http(s) 连接直发 —— 签名与请求体
 * 都不变，只是不再经过这层代理。
 *
 * 只认它自己的标记头：真正的上游 422 不带这个头，照常按 no_live_state 等
 * 分类处理。
 */


/** 绕开 `globalThis.fetch` 的直连发送；响应流原样转成 web Response。 */
function dispatchDirect(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: BodyInit | undefined,
  signal?: AbortSignal,
): Promise<Response> {
  const target = new URL(url)
  const send = target.protocol === 'http:' ? httpRequest : httpsRequest
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('This operation was aborted'))
      return
    }
    const req = send(target, { method, headers }, res => {
      const stream = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>
      resolve(new Response(stream, {
        status: res.statusCode ?? 502,
        headers: res.headers as unknown as Record<string, string>,
      }))
    })
    const onAbort = (): void => {
      const error = new Error('This operation was aborted')
      error.name = 'AbortError'
      req.destroy(error)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', error => {
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    req.on('close', () => signal?.removeEventListener('abort', onAbort))
    if (body !== undefined) req.write(body as string | Uint8Array)
    req.end()
  })
}

const enc = new TextEncoder()

function openAIData(obj: unknown): Uint8Array {
  return enc.encode(`data: ${JSON.stringify(obj)}\n\n`)
}

/** OpenAI 流的终止帧是裸 `data: [DONE]`，不能走 JSON.stringify（否则会带引号）。 */
function openAIDone(): Uint8Array {
  return enc.encode('data: [DONE]\n\n')
}

/**
 * 把上游累计快照 SSE 转换成 OpenAI 增量流。
 *
 * 上游行为（reverse-engineering.md §5）：
 *  - {"type":"answer", ...} 起始
 *  - {"text": "<累计全文>"} 全文快照（用替换语义）
 *  - {"delta":{"content":"..."}} 真增量
 *  - {"text":"[DONE]","error_code":"0"} 结束；error_code != 0 为错误
 */
export async function chatStream(
  credential: CodeArtsResolved,
  prepared: {
    url: string
    body: string
    model: string
    chatId?: string
    extraHeaders?: Readonly<Record<string, string>>
    transportEncrypt?: boolean
  },
  signal?: AbortSignal,
): Promise<ChatResult> {
  const pathname = new URL(prepared.url).pathname
  // 限时福利（免费套餐）模型必须带 maas_type: benefit 头，且要在签名前设置
  // （signer 会把请求里的所有 header 计入 SignedHeaders）。
  const benefit = isBenefitModel(prepared.model)
  const sessionId = prepared.chatId === undefined || prepared.chatId === ''
    ? `ses_${randomBytes(12).toString('hex')}`
    : sessionIdFor(prepared.chatId)
  const clientHeaders = codeartsClientHeaders(sessionId, prepared.model)
  const signCred: SignCredential | undefined =
    credential.accessKeyId !== undefined && credential.accessKeyId !== ''
    && credential.secretAccessKey !== undefined && credential.secretAccessKey !== ''
      ? {
          accessKeyId: credential.accessKeyId,
          secretAccessKey: credential.secretAccessKey,
          securityToken: credential.securityToken,
        }
      : undefined
  const plainHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...(credential.token === '' ? {} : { 'x-auth-token': credential.token }),
    ...(credential.securityToken === '' ? {} : { 'X-Security-Token': credential.securityToken }),
    'app-id': 'CodeAgent3.0',
    'is_confidential': 'false',
    ...(benefit ? { 'maas_type': 'benefit' } : {}),
    ...clientHeaders,
  }

  const send = async (encrypted: SessionKey | null): Promise<Response> => {
    let payload: string | Uint8Array = prepared.body
    let encryptHeaders: Record<string, string> | undefined
    if (encrypted !== null) {
      const out = encryptChatBody(prepared.body, encrypted, 'POST', pathname)
      payload = out.body
      encryptHeaders = out.headers
    }
    const req = new Request(prepared.url, {
      method: 'POST',
      headers: encrypted === null ? plainHeaders : { 'Content-Type': 'application/octet-stream' },
      body: payload,
    })
    // 若具备 AK/SK 则叠加华为云 HMAC 签名（与官方一致）；仅有 security_token 也能用。
    if (signCred !== undefined) signRequest(req, Buffer.from(payload), signCred)
    // Chat-Id / Session-Id 必须在签名**之后**追加，否则会被计入 SignedHeaders，
    // 网关可能拒签。上游按这组标识给会话计数与做 prompt cache 亲和：只把 chat_id
    // 放在 body 里不够，头也得带上，否则每个请求照样各算一个会话。
    if (prepared.chatId) {
      req.headers.set('Chat-Id', prepared.chatId)
      req.headers.set('Session-Id', sessionIdFor(prepared.chatId))
    }
    if (prepared.extraHeaders !== undefined) {
      for (const [name, value] of Object.entries(prepared.extraHeaders)) {
        if (value !== '') req.headers.set(name, value)
      }
    }
    if (encrypted !== null) {
      // 加密模式只签基础头，风控头与加密头在签名后追加（与 CLI 一致）。
      for (const [name, value] of Object.entries(clientHeaders)) {
        if (value !== '') req.headers.set(name, value)
      }
      for (const [name, value] of Object.entries(encryptHeaders ?? {})) req.headers.set(name, value)
      req.headers.set('Accept', 'text/event-stream')
      if (credential.token !== '') req.headers.set('x-auth-token', credential.token)
      req.headers.set('app-id', 'CodeAgent3.0')
      req.headers.set('is_confidential', 'false')
      if (benefit) req.headers.set('maas_type', 'benefit')
    }
    // Set after signing in both modes, matching the reference client: user-agent
    // is telemetry, not part of the SDK-HMAC canonical request.
    req.headers.set('user-agent', `dsh-codearts/${CODEARTS_VERSION}`)
    return dispatch(req, payload, signal)
  }

  const failure = (err: unknown): ChatResult => {
    const base = err instanceof Error ? err.message : String(err)
    const cause = err instanceof Error && err.cause !== undefined
      ? ` (${err.cause instanceof Error ? err.cause.message : String(err.cause)})`
      : ''
    // 用户点「停止生成」会让 fetch 抛 AbortError，它也会走到这里。那不是上游故障，
    // 绝不能归类成 'server' —— 调用方会据此把账号判为故障（冷却/停用），于是「打断
    // 一次」就变成「这个账号三十秒内不可用」。调用方仍必须先看 signal.aborted。
    if (signal?.aborted === true) {
      return { ok: false, kind: 'client', status: 0, message: 'aborted by client' }
    }
    return { ok: false, kind: 'server', status: 0, message: `${base}${cause}` }
  }

  const transportKeys = transportKeyCache
  const cacheKey = `${credential.accessKeyId ?? ''}|${credential.securityToken}`
  let encryptedKey: SessionKey | null = null
  if (prepared.transportEncrypt === true && signCred !== undefined) {
    const cached = transportKeys.get(cacheKey)
    if (cached !== undefined && sessionKeyUsable(cached)) {
      encryptedKey = cached
    } else if (cached !== undefined) {
      transportKeys.delete(cacheKey)
    }
    if (encryptedKey === null) {
      try {
        const key = await negotiateSessionKey(
          signCred,
          (req, body, transportSignal) => dispatch(req, body, transportSignal),
          new URL(prepared.url).origin,
          signal,
        )
        transportKeys.set(cacheKey, key)
        encryptedKey = key
      } catch (error: unknown) {
        // Key exchange is additive: signed plaintext remains valid.
        console.warn('dsh-codearts: SM4 key exchange failed; using signed plaintext', error)
        transportKeys.delete(cacheKey)
      }
    }
  }

  let resp: Response
  try {
    resp = await send(encryptedKey)
  } catch (err) {
    if (signal?.aborted === true) return failure(err)
    if (encryptedKey !== null) {
      // A network error after an encrypted request is ambiguous: the request
      // may have reached upstream and started generating. Replaying it as
      // plaintext could execute the same generation twice and burn credits.
      // Only the pre-send key-negotiation path may safely fall back.
      transportKeys.delete(cacheKey)
      encryptedKey = null
      const failed = failure(err)
      if (failed.ok) return failed
      return {
        ...failed,
        message: `加密请求发送失败，未自动重发明文以避免重复生成：${err instanceof Error ? err.message : String(err)}`,
      }
    }
    return failure(err)
  }
  if (encryptedKey !== null && !resp.ok) {
    const text = await resp.text().catch(() => '')
    // Only fall back for explicit encryption errors. A generic 400/404/405/415
    // can be a normal parameter/model error; replaying it as plaintext hides
    // the real error and may repeat a billable request.
    const rejected = /ENCRYPT_[A-Z0-9_]+/.test(text)
      || /encrypt(?:ion)?[^\n]{0,100}(?:not supported|unsupported|disabled|required)/i.test(text)
    if (rejected) {
      transportKeys.delete(cacheKey)
      encryptedKey = null
      try {
        resp = await send(null)
      } catch (err) {
        return failure(err)
      }
    } else {
      resp = new Response(text, {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      })
    }
  }
  if (encryptedKey !== null && isEncryptedResponse(resp)) {
    resp = decryptResponseStream(resp, encryptedKey)
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    if (isBenefitMissing('', text)) markBenefitBlocked(prepared.model)
    if (isModelNotAccessible(text)) markModelUnavailable(prepared.model, modelUnavailableReasonText(text.slice(0, 200)))
    return { ok: false, kind: classify(resp.status, text), status: resp.status, message: text.slice(0, 400) }
  }

  const model = prepared.model
  const upstream = resp.body
  if (!upstream) {
    return { ok: false, kind: 'server', status: 0, message: 'dsh-codearts: 上游无响应体' }
  }

  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  let lastText = ''
  let sentAny = false
  // 终止帧只允许出现一次：上游可能已经发过裸 data:[DONE]，流正常结束时
  // 不能再补一个，否则下游会看到重复的收尾帧。
  let doneSent = false
  // SSE 帧可能跨 TCP chunk 被切断；攒 buffer 按 \n 切行。
  let sseBuf = ''
  // Response-side fallbacks ported from opencode-codearts: strip the CLI's raw
  // end-of-message token, promote a reasoning-only final answer to content, and
  // synthesize a missing finish_reason so clients do not retry an indefinite stream.
  let contentSeen = ''
  let reasoningSeen = ''
  let sawToolCalls = false
  let sawFinish = false
  let fallbackSent = false
  const shouldFallback = (): boolean =>
    !fallbackSent && contentSeen.trim() === '' && reasoningSeen.trim() !== '' && !sawToolCalls
  const fallbackFrame = (): Uint8Array => openAIData({
    model,
    choices: [{ index: 0, delta: { content: reasoningSeen }, finish_reason: null }],
  })
  const finishFrame = (reason: 'stop' | 'tool_calls'): Uint8Array => openAIData({
    model,
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  })
  const noteFallback = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (!shouldFallback()) return
    controller.enqueue(fallbackFrame())
    fallbackSent = true
  }

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // 这一层必须一直读到「至少产出一帧」或上游结束为止,不能只 read 一次。
        //
        // 单次 read 拿到的数据可能什么都不产出:半行 JSON（帧被 TCP 切断）、
        // SSE 注释/心跳、空行,或旧协议的 {"type":"answer","text":""} 开头帧
        // 和 {"text":"[DONE]"} 收尾帧。此时若直接 return,运行时不会再回调
        // pull,整个流就永久卡死——客户端一直转圈,既不结束也不报错。
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            if (sentAny) {
              if (!sawFinish) {
                noteFallback(controller)
                controller.enqueue(finishFrame(sawToolCalls ? 'tool_calls' : 'stop'))
                sawFinish = true
              }
              if (!doneSent) {
                doneSent = true
                controller.enqueue(openAIDone())
              }
            }
            controller.close()
            return
          }
          sseBuf += decoder.decode(value, { stream: true })
          const lines = sseBuf.split('\n')
          sseBuf = lines.pop() ?? ''
          let emitted = false
          for (const raw of lines) {
            const trimmed = raw.trim()
            if (!trimmed.startsWith('data:')) continue
            const payload = trimmed.slice(5).trim()
            // 裸 data:[DONE] 是流终止帧,原样透传给下游(pi-ai 依赖它收尾)。
            if (payload === '[DONE]') {
              sentAny = true
              if (!sawFinish) {
                noteFallback(controller)
                controller.enqueue(finishFrame(sawToolCalls ? 'tool_calls' : 'stop'))
                sawFinish = true
                emitted = true
              }
              if (!doneSent) {
                doneSent = true
                controller.enqueue(openAIDone())
                emitted = true
              }
              continue
            }
            if (!payload) continue
            let ev: any
            try {
              ev = JSON.parse(payload)
            } catch {
              continue
            }
            if (ev.error_code && ev.error_code !== '0' && ev.error_code !== 0) {
              // 福利权益缺失要落到目录状态里：卡片得把这条模型标成「今日不可用」，
              // 而不是让用户对着裸的 "benefit not found" 猜是自己哪里配错了。
              if (isBenefitMissing(String(ev.error_code), String(ev.error_msg ?? ''))) markBenefitBlocked(model)
              const errorDetail = `${String(ev.error_code)}: ${String(ev.error_msg ?? 'upstream error')}`
              if (isModelNotAccessible(errorDetail)) markModelUnavailable(model, modelUnavailableReasonText(errorDetail))
              controller.enqueue(
                openAIData({
                  choices: [{ delta: { content: '' }, finish_reason: 'stop' }],
                  error: { code: ev.error_code, message: ev.error_msg ?? 'upstream error' },
                }),
              )
              controller.enqueue(openAIDone())
              controller.close()
              return
            }
            // 2026-09-30 实测:当前上游直接回标准 OpenAI chat.completion.chunk
            // (choices[].delta.content / reasoning_content),且流以裸 data:[DONE]
            // 结束。这种帧原样透传,不做任何转换。
            //
            // 注意判据是「有 choices 字段」而不是「choices 非空」：开了
            // stream_options.include_usage 后,承载 usage 的收尾帧形如
            // {"choices":[],"usage":{...}}。用 length > 0 会把这一帧漏掉——
            // 它既没有 legacy 的 delta/text,就会一路掉到函数末尾被丢弃,
            // 于是 DSH 底部的用量药丸永远拿不到数据。
            if (Array.isArray(ev.choices)) {
              sentAny = true
              const choice = ev.choices[0] as Record<string, unknown> | undefined
              const delta = choice?.delta as Record<string, unknown> | undefined
              if (delta !== undefined && delta !== null) {
                if (typeof delta.content === 'string') {
                  const cleaned = stripMessageEnd(delta.content)
                  delta.content = cleaned
                  contentSeen += cleaned
                }
                if (typeof delta.reasoning_content === 'string') {
                  const cleaned = stripMessageEnd(delta.reasoning_content)
                  delta.reasoning_content = cleaned
                  reasoningSeen += cleaned
                } else if (typeof delta.reasoning === 'string') {
                  const cleaned = stripMessageEnd(delta.reasoning)
                  delta.reasoning = cleaned
                  reasoningSeen += cleaned
                }
                if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) sawToolCalls = true
              }
              const finish = choice?.finish_reason
              if (typeof finish === 'string' && finish !== '') {
                sawFinish = true
                if (finish === 'stop') noteFallback(controller)
              }
              controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`))
              emitted = true
              continue
            }
            // ——以下为旧版协议帧(累计全文快照),保留兼容——
            // 增量 delta
            if (ev.delta?.content) {
              const content = stripMessageEnd(String(ev.delta.content))
              if (content !== '') {
                contentSeen += content
                sentAny = true
                controller.enqueue(openAIData({ model, choices: [{ delta: { content }, finish_reason: null }] }))
                emitted = true
              }
            }
            if (typeof ev.delta?.reasoning_content === 'string') {
              reasoningSeen += stripMessageEnd(ev.delta.reasoning_content)
            }
            // 累计全文快照：用替换语义算增量
            if (typeof ev.text === 'string' && ev.text !== '[DONE]') {
              const cur = stripMessageEnd(ev.text)
              if (cur.length > lastText.length && cur.startsWith(lastText)) {
                const delta = cur.slice(lastText.length)
                contentSeen += delta
                sentAny = true
                controller.enqueue(openAIData({ model, choices: [{ delta: { content: delta }, finish_reason: null }] }))
                emitted = true
              }
              lastText = cur
            }
          }
          // 有产出就交还给消费者；没有则继续读，直到读到有产出的帧或上游结束。
          if (emitted) return
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        controller.enqueue(openAIData({ error: { message } }))
        controller.close()
      }
    },
    cancel() {
      reader.cancel().catch(() => {})
    },
  })

  return { ok: true, stream }
}

/** 登录身份（上游对同一账号恒定，可用来当账号的自然键）。 */
export interface CallerIdentity {
  userId: string
  userName: string
  domainId: string
}

/**
 * 查当前凭证对应的账号身份。
 *
 * 为什么需要它：登录响应里 `user_id` / `user_name` 都是空串（实测），所以插件原先
 * 只能拿 DPoP 公钥当账号标识 —— 代价是**对同一个账号重新登录会被当成新账号**。
 * 这个端点给出上游的稳定 `user_id`，重新登录就能命中同一条账号记录。
 *
 * 失败不应阻断登录：调用方按「拿不到身份就退回旧行为」处理。
 */
export async function fetchCallerIdentity(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<CallerIdentity> {
  const resp = await signedGet(`${SNAP_HOST}${EP_CURRENT_USER}`, credential, undefined, signal)
  if (!resp.ok) throw new Error(`identity HTTP ${resp.status} ${resp.message}`)
  const body = asRecord(parseJson(resp.text))
  const userId = firstString(body.user_id)
  if (userId === '') throw new Error('identity response carries no user_id')
  return {
    userId,
    userName: firstString(body.user_name),
    domainId: firstString(body.domain_id),
  }
}

/**
 * 模型清单的来源。前三路是目录本身（任一路失败都不阻断，只有三路全失败才算失败），
 * `thinking` 只是目录之上的可选增强：它失败时模型照常可用，只是没有思考档位选择器。
 */
export type ModelSource = 'builtin' | 'benefit' | 'agent' | 'thirdparty' | 'thinking'

export interface ModelDiscoveryResult {
  /** 合并后的清单（已去重、已排序）。 */
  models: readonly CodeArtsModelInfo[]
  /** 本轮成功应答的来源。 */
  sources: readonly ModelSource[]
  /** 失败来源及原因（不阻断，供 doctor/日志展示）。 */
  errors: readonly { source: ModelSource; message: string }[]
}

/** 发现不到 contextWindow 时的保守默认值：只影响 DSH 的上下文计量条与截断余量。 */
const UNKNOWN_CONTEXT_WINDOW = 32_768

/** 发现不到 maxTokens 时的默认值（低于服务端上限，保证请求能过）。 */
const UNKNOWN_MAX_TOKENS = 8_000

/** 带 AK/SK 签名的 GET；body 为空（签名按空载荷算）。 */
export async function signedGet(
  url: string,
  credential: CodeArtsResolved,
  agentType: 'AgentCenter' | 'PromptCenter' | undefined,
  signal?: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string }> {
  const req = new Request(url, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-Language': 'zh-cn',
      ...(agentType === undefined ? {} : { 'Agent-Type': agentType }),
      ...(credential.securityToken === '' ? {} : { 'X-Security-Token': credential.securityToken }),
    },
  })
  if (credential.accessKeyId && credential.secretAccessKey) {
    signRequest(req, Buffer.from(''), {
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
      securityToken: credential.securityToken,
    })
  }
  let resp: Response
  try {
    resp = await dispatch(req, undefined, signal)
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }
  }
  const text = await resp.text().catch(() => '')
  if (!resp.ok) return { ok: false, status: resp.status, message: text.slice(0, 300) }
  return { ok: true, text }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function positive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * 从 `credit[]` 里取常规时段的展示倍率（原样 `0.18x`）。
 *
 * 上游给每个时段一条（`default` / `off_peak`，实测 2026-10-21）。这里只取
 * `default`：尖峰价才是用户平时付的，低峰 0.09x 属于额外优惠，拿来当标题会低估。
 * 没有 credit 的模型（如 Qwen3-VL）返回 undefined —— 界面上就不显示倍率。
 */
function creditRatioOf(record: Record<string, unknown>): string | undefined {
  const credits = asArray(record.credit).map(asRecord)
  if (credits.length === 0) return undefined
  const pick =
    credits.find(entry => entry.time_slot_id === 'default') ??
    credits.find(entry => entry.time_slot_id === null || entry.time_slot_id === undefined) ??
    credits[0]
  if (pick === undefined) return undefined
  const match = /^\s*(\d+(?:\.\d+)?)\s*x\s*$/i.exec(firstString(pick.ratio_display))
  return match === null ? undefined : `${match[1]}x`
}

/**
 * 内置模型：`GET /v1/model/builtin`（`Agent-Type: PromptCenter`）。
 * 实测响应 `{ count, builtinModels: [{ model_id, model_name, model_desc,
 * enable, display_enabled, supports_images, ... }] }` —— 注意它**不带**
 * context_window / max_tokens，那两项要靠合并种子或福利来源补。
 */
async function fetchBuiltinModels(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<readonly CodeArtsModelInfo[]> {
  const resp = await signedGet(`${SNAP_HOST}${EP_MODEL_BUILTIN}`, credential, 'PromptCenter', signal)
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.message}`)
  const body = asRecord(parseJson(resp.text))
  const out: CodeArtsModelInfo[] = []
  for (const raw of asArray(body.builtinModels)) {
    const model = asRecord(raw)
    if (model.enable === false || model.display_enabled === false) continue
    const id = firstString(model.model_id, model.model_name)
    if (id === '') continue
    const ratio = creditRatioOf(model)
    // 「上游真给了这个窗口」要在这里记下：后面 backfillParams 会把 0 补成参数表里的值，
    // 那时就分不出是上游给的还是我们兜的（issue #9 的遗留项）。
    const contextWindow = positive(model.context_window)
    out.push({
      id,
      name: firstString(model.model_name, id),
      contextWindow,
      ...(contextWindow > 0 ? { contextWindowKnown: true } : {}),
      maxTokens: positive(model.max_tokens),
      supportsImages: model.supports_images === true,
      ...(ratio === undefined ? {} : { ratio }),
      upstream: model,
    })
  }
  return out
}

/**
 * 限时福利模型：`GET {opengw}/api/v1/gateway/config`。
 * 实测响应 `{ error_code: '0000', result: { base_url, models: [{ model_id,
 * model_name, context_window, max_tokens, sort }] } }`，整份标记福利。
 */
async function fetchBenefitModels(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<readonly CodeArtsModelInfo[]> {
  const resp = await signedGet(`${BENEFIT_HOST}${EP_BENEFIT_CONFIG}`, credential, undefined, signal)
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.message}`)
  const body = asRecord(parseJson(resp.text))
  const code = firstString(body.error_code)
  if (code !== '' && code !== '0000') {
    throw new Error(`gateway/config error_code=${code} ${firstString(body.error_msg)}`)
  }
  const out: CodeArtsModelInfo[] = []
  for (const raw of asArray(asRecord(body.result).models)) {
    const model = asRecord(raw)
    const id = firstString(model.model_id, model.model_name)
    if (id === '') continue
    // 福利模型的上游 credit 照样记下（展示层强制 x0.00），别把原始事实丢掉。
    const ratio = creditRatioOf(model)
    const contextWindow = positive(model.context_window)
    out.push({
      id,
      name: firstString(model.model_name, id),
      contextWindow,
      ...(contextWindow > 0 ? { contextWindowKnown: true } : {}),
      maxTokens: positive(model.max_tokens),
      supportsImages: model.supports_images === true,
      ...(ratio === undefined ? {} : { ratio }),
      upstream: model,
      benefit: true,
    })
  }
  return out
}

/**
 * agent-center 的模型清单：先 `useragents` 找一个 CodeAgent，再取 detail 的
 * `gpts.models`。过滤条件与官方客户端一致（`agent_name === 'CodeAgent'` 且
 * IDE 可见），退化为 primary，再退化为第一个。
 */
async function fetchAgentModels(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<readonly CodeArtsModelInfo[]> {
  const listResp = await signedGet(
    `${SNAP_HOST}${EP_AGENT_LIST}?offset=0&limit=100&is_primary_agent=true`,
    credential,
    'AgentCenter',
    signal,
  )
  if (!listResp.ok) throw new Error(`agent list HTTP ${listResp.status} ${listResp.message}`)
  const agents = asArray(asRecord(parseJson(listResp.text)).agents).map(asRecord)
  let agentId = ''
  for (const agent of agents) {
    const alias = asRecord(agent.alias)
    if (
      firstString(agent.agent_name) === 'CodeAgent' &&
      firstString(alias.alias_zh_cn) === '智能体' &&
      agent.show_in_ide === true
    ) {
      agentId = firstString(agent.agent_id)
      if (agentId !== '') break
    }
  }
  if (agentId === '') {
    for (const agent of agents) {
      if (agent.is_primary_agent === true) {
        agentId = firstString(agent.agent_id)
        if (agentId !== '') break
      }
    }
  }
  if (agentId === '' && agents.length > 0) agentId = firstString(agents[0]?.agent_id)
  if (agentId === '') throw new Error('no agent found to read gpts.models from')

  const detailResp = await signedGet(
    `${SNAP_HOST}${EP_AGENT_DETAIL}?agent_id=${encodeURIComponent(agentId)}`,
    credential,
    'AgentCenter',
    signal,
  )
  if (!detailResp.ok) throw new Error(`agent detail HTTP ${detailResp.status} ${detailResp.message}`)
  const gpts = asRecord(asRecord(parseJson(detailResp.text)).gpts)
  const out: CodeArtsModelInfo[] = []
  for (const raw of asArray(gpts.models)) {
    const model = asRecord(raw)
    const params = asRecord(model.model_parameters)
    // id 取**注册名**而不是 `model_name`：两者并不总是同一个字符串。实测
    // `glm-5.2-sft-harmony` 这条的 model_name 是显示名 `GLM-5.2-ArkTS-SPARK`，
    // 而内置来源的 model_id 与这里的 params.model_id 都写着 glm-5.2-sft-harmony。
    // 聊天按注册名路由，取错就会多出一个根本不存在的模型条目（且选它必然 404）。
    const id = firstString(params.model_id, model.model_id, model.model_alias, model.model_name)
    if (id === '') continue
    // 实测 credit 挂在条目顶层；params 里也试一把，免得上游换位置就整列消失。
    const ratio = creditRatioOf(model) ?? creditRatioOf(params)
    const contextWindow = positive(params.context_window)
    out.push({
      id,
      name: firstString(model.model_name, model.model_alias, id),
      contextWindow,
      ...(contextWindow > 0 ? { contextWindowKnown: true } : {}),
      // 企业租户的自定义模型把输出上限放在 output_context_window，max_tokens 留 0
      // （issue #11）。只读 max_tokens 会把这类模型压到兜底 8000。
      maxTokens: positive(params.max_tokens) || positive(params.output_context_window),
      supportsImages: model.supports_images === true,
      ...(ratio === undefined ? {} : { ratio }),
      upstream: model,
    })
  }
  return out
}

/** 租户是否启用了第三方模型；读不到明确值时返回 undefined（交给调用方决定）。 */
function thirdPartyModelsEnabled(value: unknown): boolean | undefined {
  const body = asRecord(value)
  for (const candidate of [
    body.third_party_model_enabled,
    asRecord(body.data).third_party_model_enabled,
    asRecord(body.settings).third_party_model_enabled,
  ]) {
    if (candidate === true) return true
    if (candidate === false) return false
  }
  return undefined
}

/**
 * 企业租户的第三方模型清单：先 `GET /v1/llm/tenant/settings` 拿门禁，再
 * `GET /v1/third-party-model/model/list`（分页，官方客户端一页取 100 条）。
 *
 * 这类模型是企业管理员注册的 MaaS 通道（企业内部专业版的主力），与 agent-center
 * 的 `gpts.models` 同源但不完全重合：没挂到 CodeAgent 上的模型只在清单里出现。
 *
 * 门禁失败或未启用时返回空数组且不记 errors —— 官方客户端对普通账号根本不会
 * 请求这两条接口，我们照做，免得每个个人账号每轮刷新都多两条噪音。只有租户明确
 * 启用后清单仍失败，才把失败带回去（那说明企业账号的发现链路真断了）。
 *
 * 条目形状以 `model_parameters` 为准，也兼容参数摊平在顶层的写法（官方客户端两处
 * 都兼容）。输出上限同样可能放在 `output_context_window`（#11）。
 */
async function fetchThirdPartyModels(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<readonly CodeArtsModelInfo[]> {
  const settingsResp = await signedGet(`${SNAP_HOST}${EP_TENANT_SETTINGS}`, credential, 'PromptCenter', signal)
  if (!settingsResp.ok) return []
  const enabled = thirdPartyModelsEnabled(parseJson(settingsResp.text))
  if (enabled === false) return []

  const listResp = await signedGet(
    `${SNAP_HOST}${EP_THIRD_PARTY_MODELS}?page_num=1&page_size=100`,
    credential,
    'PromptCenter',
    signal,
  )
  if (!listResp.ok) {
    if (enabled === true) throw new Error(`third-party model list HTTP ${listResp.status} ${listResp.message}`)
    return []
  }
  const body = asRecord(parseJson(listResp.text))
  const error = body.error ?? asRecord(body.data).error
  if (error !== undefined) {
    if (enabled === true) throw new Error(`third-party model list error: ${JSON.stringify(error).slice(0, 200)}`)
    return []
  }
  const out: CodeArtsModelInfo[] = []
  for (const raw of asArray(body.list ?? asRecord(body.data).list)) {
    const item = asRecord(raw)
    const params = asRecord(item.model_parameters)
    const flat = Object.keys(params).length > 0 ? params : item
    if (item.enable === false || item.display_enabled === false) continue
    const id = firstString(flat.model_id, item.model_id, item.model_alias, flat.service_name, flat.third_party_model)
    if (id === '') continue
    const ratio = creditRatioOf(item) ?? creditRatioOf(flat)
    const contextWindow = positive(flat.context_window)
    out.push({
      id,
      name: firstString(item.model_name, item.model_alias, flat.model_name, id),
      contextWindow,
      ...(contextWindow > 0 ? { contextWindowKnown: true } : {}),
      maxTokens: positive(flat.max_tokens) || positive(flat.output_context_window),
      supportsImages: item.supports_images === true || flat.supports_images === true,
      ...(ratio === undefined ? {} : { ratio }),
    })
  }
  return out
}

/**
 * 思考强度清单：`POST /v1/model/thinking-variants`，body `{ model_names }`。
 *
 * 实测响应 `{ variants: { "GLM-5.2": { strengths: ["high","max"],
 * default_strength: "high" }, ... } }`，键是请求里的名字（大小写原样），
 * 不支持的模型给空 `strengths`。官方客户端限 50 个名字，这里照搬。
 *
 * 这是**可选增强**：上游没给（旧账号/接口漂移）时模型照常可用，只是宿主不显示
 * 推理档位选择器。失败由调用方记进 errors，不抛断发现。
 */
async function fetchThinkingVariants(
  credential: CodeArtsResolved,
  modelIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, { strengths: string[]; default?: string }>> {
  const out = new Map<string, { strengths: string[]; default?: string }>()
  const modelNames = modelIds.slice(0, 50)
  if (modelNames.length === 0) return out
  const bodyBuf = Buffer.from(JSON.stringify({ model_names: modelNames }))
  const req = new Request(`${SNAP_HOST}${EP_THINKING_VARIANTS}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(credential.token === '' ? {} : { 'x-auth-token': credential.token }),
      ...(credential.securityToken === '' ? {} : { 'X-Security-Token': credential.securityToken }),
      'x-snap-traceid': randomTraceId(),
      'X-Language': 'zh-cn',
      'Agent-Type': 'PromptCenter',
    },
    body: bodyBuf,
  })
  if (credential.accessKeyId && credential.secretAccessKey) {
    signRequest(req, bodyBuf, {
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
      securityToken: credential.securityToken,
    })
  }
  const resp = await dispatch(req, bodyBuf, signal)
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`thinking-variants HTTP ${resp.status} ${text.slice(0, 200)}`)
  }
  const body = asRecord(parseJson(await resp.text()))
  for (const [name, raw] of Object.entries(asRecord(body.variants))) {
    const variant = asRecord(raw)
    const strengths = asArray(variant.strengths)
      .map(value => firstString(value))
      .filter(value => value !== '')
    if (strengths.length === 0) continue
    const fallback = firstString(variant.default_strength)
    out.set(name.trim().toLowerCase(), {
      strengths,
      ...(fallback === '' ? {} : { default: fallback }),
    })
  }
  return out
}

/** 一条请求在上游队列里的位置。 */
export interface CodeArtsQueueStatus {
  status: string
  queueLength: number
  queuePosition: number
  message: string
}

/**
 * 查一条请求的排队位置：`GET /api/v1/queue/status?task_id=<chat_id>&model=<model>`。
 *
 * ⚠ 这个 GET 是**占号**，不是只读查询：每次调用都会把 task 挂进队列、返回队尾位置，
 * 用 `clearQueueStatus` 才清得掉（2026-10-21 实测）。队列空闲的模型（如 GLM）直接
 * 回 `status:"working"`、位置 0；拥堵的模型（如 deepseek-v4.1-flash）对新号一律
 * 回 `waiting` + 当前队尾。真正的 chat 请求不看这张票，所以要不要等由调用方决定
 * （见 `src/queue.ts`）。
 */
export async function fetchQueueStatus(
  credential: CodeArtsResolved,
  chatId: string,
  model: string,
  signal?: AbortSignal,
): Promise<CodeArtsQueueStatus> {
  const url = new URL(`${SNAP_HOST}${EP_QUEUE_STATUS}`)
  url.searchParams.set('task_id', chatId)
  url.searchParams.set('model', model)
  const req = new Request(url, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(credential.token === '' ? {} : { 'x-auth-token': credential.token }),
      ...(credential.securityToken === '' ? {} : { 'X-Security-Token': credential.securityToken }),
      'x-snap-traceid': randomTraceId(),
      'X-Language': 'zh-cn',
    },
  })
  if (credential.accessKeyId && credential.secretAccessKey) {
    signRequest(req, Buffer.alloc(0), {
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
      securityToken: credential.securityToken,
    })
  }
  const resp = await dispatch(req, undefined, signal)
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`queue status HTTP ${resp.status} ${text.slice(0, 200)}`)
  }
  const body = asRecord(parseJson(await resp.text()))
  return {
    status: firstString(body.status),
    queueLength: positive(body.queue_length),
    queuePosition: positive(body.queue_position),
    message: firstString(body.message),
  }
}

/**
 * 清掉 `fetchQueueStatus` 挂上去的占号：`DELETE /api/v1/queue/status?task_id=&model=`。
 *
 * 官方客户端在回答结束、用户取消、排队出错时都会调；不清的话每次查询都会在上游
 * 队列里留一个幽灵任务，队列只会越来越长。
 */
export async function clearQueueStatus(
  credential: CodeArtsResolved,
  chatId: string,
  model: string,
  signal?: AbortSignal,
): Promise<void> {
  const url = new URL(`${SNAP_HOST}${EP_QUEUE_STATUS}`)
  url.searchParams.set('task_id', chatId)
  url.searchParams.set('model', model)
  const req = new Request(url, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      ...(credential.token === '' ? {} : { 'x-auth-token': credential.token }),
      ...(credential.securityToken === '' ? {} : { 'X-Security-Token': credential.securityToken }),
      'x-snap-traceid': randomTraceId(),
      'X-Language': 'zh-cn',
    },
  })
  if (credential.accessKeyId && credential.secretAccessKey) {
    signRequest(req, Buffer.alloc(0), {
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
      securityToken: credential.securityToken,
    })
  }
  const resp = await dispatch(req, undefined, signal)
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`queue clear HTTP ${resp.status} ${text.slice(0, 200)}`)
  }
}

/**
 * 动态发现当前账号可用的模型清单（四路合并）。
 *
 * 内置、限时福利、agent-center、企业第三方模型四路各自独立，任一路失败只记进
 * `errors` 不阻断 —— 福利网关抖动时仍能拿到内置模型。第三方模型那一路有门禁：
 * 租户未启用时返回空且不算来源（见 `fetchThirdPartyModels`）。
 *
 * 上标的两个「实测 vs 标称」处理（很重要，别照搬标称值）：
 *  - **maxTokens 钳到该模型的实测上限**（`MEASURED_MAX_TOKENS`）。上游
 *    `gateway/config` 给福利模型标的是 393216 / 384000，而聊天端点实测超过 65536
 *    就流内报 InferHub.001001005.400；DSH 会把 catalog 的 maxTokens 原样当
 *    max_tokens 发出去，照抄标称值等于让每个请求都失败。用户按模型设了覆盖值时
 *    覆盖值直接当天花板，不再被 65536 压住（issue #15）。
 *  - contextWindow 用发现值（只影响 DSH 的上下文计量与截断余量，不影响路由）；
 *    用户配置的按模型覆盖值与进程内学到的真实上界在这里压过发现值（issue #9）。
 *
 * @param contextWindowOverrides 按模型 id 覆盖 contextWindow（大小写不敏感）
 * @throws 所有来源全失败，或合并结果为空。
 */
export async function fetchModels(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
  contextWindowOverrides: Readonly<Record<string, number>> = {},
): Promise<ModelDiscoveryResult> {
  const settled = await Promise.all([
    fetchBuiltinModels(credential, signal).then(
      models => ({ source: 'builtin' as const, models }),
      error => ({ source: 'builtin' as const, error: error as Error }),
    ),
    fetchBenefitModels(credential, signal).then(
      models => ({ source: 'benefit' as const, models }),
      error => ({ source: 'benefit' as const, error: error as Error }),
    ),
    fetchAgentModels(credential, signal).then(
      models => ({ source: 'agent' as const, models }),
      error => ({ source: 'agent' as const, error: error as Error }),
    ),
    fetchThirdPartyModels(credential, signal).then(
      models => ({ source: 'thirdparty' as const, models }),
      error => ({ source: 'thirdparty' as const, error: error as Error }),
    ),
  ])

  const sources: ModelSource[] = []
  const errors: { source: ModelSource; message: string }[] = []
  const discovered: (readonly CodeArtsModelInfo[])[] = []
  for (const item of settled) {
    if ('error' in item) errors.push({ source: item.source, message: item.error.message })
    // 第三方模型的门禁未通过（普通账号/未启用）：空清单不算一个来源。
    else if (item.source === 'thirdparty' && item.models.length === 0) continue
    else {
      sources.push(item.source)
      discovered.push(item.models)
    }
  }
  if (sources.length === 0) {
    throw new Error(`model discovery failed on every source: ${errors.map(e => `${e.source}: ${e.message}`).join('; ')}`)
  }

  // 参数表只补齐为 0 的字段，不往目录里塞上游没给的模型，也不参与竞争 ——
  // 否则表里的占位参数会压过上游返回的真实值（见 backfillParams 的注释）。
  const merged = backfillParams(mergeModelLists(discovered))
  if (merged.length === 0) throw new Error('model discovery returned an empty catalog')

  // 思考强度要在合并之后问：三路都可能有同一个模型，但只有并集才代表这个账号
  // 真正能选的清单。这一路失败不阻断目录。
  let variants = new Map<string, { strengths: string[]; default?: string }>()
  try {
    variants = await fetchThinkingVariants(credential, merged.map(model => model.id), signal)
  } catch (error) {
    errors.push({ source: 'thinking', message: error instanceof Error ? error.message : String(error) })
  }

  const models = merged.map(model => {
    const thinking = variants.get(model.id.toLowerCase())
    const override = contextWindowOverrideFor(contextWindowOverrides, model.id)
    const learned = learnedContextWindowFor(model.id)
    // 上游真的给了窗口吗 —— 这个标记在解析阶段定下，`backfillParams` 补出来的值没有它。
    const upstreamKnown = model.contextWindowKnown === true
    // 守卫输入的基数：覆盖值 > 上游值 / 参数表值 > 实测上界 > 32768（宁可保守）。
    const discovered = model.contextWindow > 0 ? model.contextWindow : learned ?? UNKNOWN_CONTEXT_WINDOW
    const base = override ?? discovered
    const contextWindow = learned === undefined ? base : Math.min(base, learned)
    // 输出上限（issue #15）：用户覆盖值就是天花板，可越过 65536 的全局墙；未覆盖时
    // 仍按「目录声明值 vs 实测上限」取小。覆盖生效时保留声明值供卡片「跟随上游」回退。
    const declaredMaxTokens = model.maxTokens > 0 ? model.maxTokens : UNKNOWN_MAX_TOKENS
    const maxOverride = maxTokensOverrideFor(model.id)
    const maxTokens = maxOverride === undefined
      ? Math.min(declaredMaxTokens, maxTokensCeilingFor(model.id))
      : maxTokensCeilingFor(model.id)
    return {
      ...model,
      ...(thinking === undefined ? {} : { thinking }),
      // 展示信任：上游给过、用户覆盖过、或实测学到过，才算真值。参数表兜底值不算 ——
      // 它可以参与守卫（保守拦截），但不能印成上游规格。
      ...(override !== undefined || learned !== undefined || upstreamKnown ? { contextWindowKnown: true } : {}),
      contextWindow,
      // 生效值和「上游标称」不同时留一份原值：卡片把窗口「改回跟随上游」要靠它。
      // 只在上游真的给过时才带，兜底值不是标称值。
      ...(upstreamKnown && contextWindow !== model.contextWindow ? { contextWindowDiscovered: model.contextWindow } : {}),
      maxTokens,
      ...(maxOverride !== undefined && maxTokens !== declaredMaxTokens ? { maxTokensDiscovered: declaredMaxTokens } : {}),
    }
  })

  // 这里**不**改全局福利集：多账号时要取并集，由调用方（discovery.ts）统一提交，
  // 否则最后拉的那个账号会覆盖掉别的账号确认过的福利模型。
  return { models, sources, errors }
}

/**
 * 开通「限时福利」（免费模型）渠道，幂等：已开通就原样返回。官方客户端打开模型菜单
 * 即调用（GET），用户点「领取」时也调（POST）——两种方法实测都返回 200/0000。
 * 不开通时福利模型调用必报 InferHub.4004.200 benefit not found。
 * 需要 AK/SK 签名（凭证要带 accessKeyId/secretAccessKey）。
 *
 * **它不发积分。** 返回体只是一条渠道开通记录（channel / create_time / update_time，
 * 幂等所以时间戳是旧的），账号积分由套餐决定（见 credits.ts），领取动作在官网签到页。
 * 别把它当「领取积分」用 —— 早先卡片这么用，结果就是「点了显示已领取、积分没变」。
 */
export async function claimBenefit(credential: CodeArtsResolved, abort?: AbortSignal): Promise<void> {
  // 没有 AK/SK 就签不了名。这不是失败，而是「这个账号没有这条通道」，静默跳过。
  if (!credential.accessKeyId || !credential.secretAccessKey) return
  const url = `${BENEFIT_HOST}${EP_BENEFIT_CLAIM}`
  const bodyBuf = Buffer.from('{}')
  const req = new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Language': 'zh-cn',
      ...(credential.token === '' ? {} : { 'x-auth-token': credential.token }),
      ...(credential.securityToken === '' ? {} : { 'X-Security-Token': credential.securityToken }),
    },
    body: bodyBuf,
  })
  const signCred: SignCredential = {
    accessKeyId: credential.accessKeyId,
    secretAccessKey: credential.secretAccessKey,
    securityToken: credential.securityToken,
  }
  signRequest(req, bodyBuf, signCred)
  const resp = await dispatch(req, bodyBuf, abort)
  const raw = await resp.text().catch(() => '')
  if (!resp.ok) {
    throw new Error(`claim benefit failed: ${resp.status} ${raw.slice(0, 200)}`)
  }
  // 成功判定对齐官方客户端：`error_code === "0000"` 才算成功。
  // 非 JSON **不能**当成功 —— APIG 的错误页也会是 200 + 非 JSON，那样会假成功。
  let json: { error_code?: string; error_msg?: string }
  try {
    json = JSON.parse(raw) as typeof json
  } catch {
    throw new Error(`claim benefit: unexpected non-JSON response: ${raw.slice(0, 200)}`)
  }
  if (json.error_code !== '0000') {
    throw new Error(
      `claim benefit rejected: ${json.error_code ?? '(no error_code)'} ${json.error_msg ?? ''}`.trim(),
    )
  }
}

/**
 * 福利中心（活动积分）接口：26.9.901 起应用内「每日签到领 1000 积分」走这套。
 *
 * host 与积分统计是同一个 snap-access 网关，路径前缀 `/v1/ops`，鉴权头对齐官方客户端
 * 的 `Pz()`（`x-auth-token` + `Agent-Type: PromptCenter`），再补上我们直连必须的
 * AK/SK 签名。三个实测出来的坑：
 *
 *  1. bundle 里 URL 有两套变体，带前缀的 `/PromptCenterService/v1/ops/*` 在这个网关上
 *     回 **404 APIG.0101（未发布）** —— 只有裸 `/v1/ops/*` 能用；
 *  2. 只带 `x-auth-token` 会被拒（`APIG.0301 decrypt token fail`）；
 *  3. **业务失败也回 HTTP 200**，成败只看 body 的 `code`（0 才是成功）。
 *     今天已领时是 `code:40001 尚未到达权益刷新时间，暂时无法领取`。
 *
 * 领的是「活动」而不是额度：`/ops/delivery` 给活动清单（含 campaignId / status /
 * claimable），`/ops/claim` 按 campaignId 领。`idempotentKey` 上游不返回，官方客户端
 * 自己生成随机串（与 `x-snap-traceid` 同一个生成器），按天去重落在服务端。
 */
const EP_OPS_DELIVERY = '/v1/ops/delivery'
const EP_OPS_CLAIM = '/v1/ops/claim'

/** 每日签到活动的 type（实测为 campaignId 1，benefitAmount 1000 CREDIT）。 */
const WELFARE_DAILY_TYPE = 'USER_LOGIN'

/** 上游按钮文案的状态机：这几个都表示「今天已经领过了」。 */
const WELFARE_ALREADY_STATES = new Set(['CLAIMED', 'CONFIRMED', 'CONSUMED'])

/** 活动状态是不是「今天已经领过了」（区别于「要先登录」「没资格」这些同样不可领的情况）。 */
export function isWelfareClaimedStatus(status: string): boolean {
  return WELFARE_ALREADY_STATES.has(status)
}

/**
 * 「今日已领」的业务码。
 *
 * 这个分支不是冗余的：领取成功后的几十秒里 delivery 有可能还回一份**陈旧**的
 * `claimable:true / ELIGIBLE`（实测 2026-10-16，领完立刻读会看到），于是会真的
 * POST 第二次 —— 服务端按天去重回这个码，所以按「已领」处理，不能当失败。
 */
const WELFARE_CODE_NOT_YET = 40001

export interface CodeArtsWelfareCampaign {
  campaignId: number
  title: string
  type: string
  /** 这一条活动给多少福利。 */
  amount: number
  /** CREDIT / 其它；只有 CREDIT 才是积分。 */
  unit: string
  claimable: boolean
  /** 上游状态；活动未开始时为 ''。 */
  status: string
}

/** 领取结果。UI 按 state 出文案，message 只在上游给了更有用的话时兜底。 */
export type CodeArtsWelfareState = 'claimed' | 'already' | 'unavailable' | 'failed'

export interface CodeArtsWelfareOutcome {
  state: CodeArtsWelfareState
  /** 本次拿到的积分数（只有 claimed 才非 0）。 */
  amount: number
  message: string
}

/** 福利接口的请求：签名 + 官方那套头，返回解析后的 body。 */
async function welfareRequest(
  url: string,
  method: 'GET' | 'POST',
  credential: CodeArtsResolved,
  body?: string,
  signal?: AbortSignal,
): Promise<
  | { ok: true; code: number; message: string; data: unknown }
  | { ok: false; message: string }
> {
  const req = new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Language': 'zh-cn',
      'x-snap-traceid': hex32(),
      ...(credential.token === '' ? {} : { 'x-auth-token': credential.token }),
      'Agent-Type': 'PromptCenter',
      ...(credential.securityToken === '' ? {} : { 'X-Security-Token': credential.securityToken }),
    },
    ...(body === undefined ? {} : { body }),
  })
  const bodyBuf = Buffer.from(body ?? '')
  if (credential.accessKeyId !== undefined && credential.secretAccessKey !== undefined) {
    signRequest(req, bodyBuf, {
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
      securityToken: credential.securityToken,
    })
  }
  let resp: Response
  try {
    resp = await dispatch(req, body === undefined ? undefined : bodyBuf, signal)
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  const text = await resp.text().catch(() => '')
  if (!resp.ok) return { ok: false, message: `HTTP ${resp.status} ${text.slice(0, 200)}` }
  // 200 + 非 JSON 是 APIG 的错误页，不能当成功。
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, message: `unexpected non-JSON response: ${text.slice(0, 200)}` }
  }
  const envelope = asRecord(parsed)
  return {
    ok: true,
    code: typeof envelope.code === 'number' ? envelope.code : -1,
    message: firstString(envelope.message),
    data: envelope.data,
  }
}

/** 活动清单（`GET /v1/ops/delivery?channel=IDE`）。 */
export async function fetchWelfareCampaigns(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<CodeArtsWelfareCampaign[]> {
  const resp = await welfareRequest(
    `${SNAP_HOST}${EP_OPS_DELIVERY}?channel=IDE`,
    'GET',
    credential,
    undefined,
    signal,
  )
  if (!resp.ok) throw new Error(`welfare delivery: ${resp.message}`)
  return asArray(asRecord(resp.data).items).flatMap(item => {
    const raw = asRecord(item)
    const campaignId = typeof raw.campaignId === 'number' ? raw.campaignId : Number.NaN
    if (Number.isFinite(campaignId) === false) return []
    return [{
      campaignId,
      title: firstString(raw.title),
      type: firstString(raw.type),
      amount: typeof raw.benefitAmount === 'number' ? raw.benefitAmount : 0,
      unit: firstString(raw.benefitUnit),
      claimable: raw.claimable === true,
      status: firstString(raw.status),
    } satisfies CodeArtsWelfareCampaign]
  })
}

/**
 * 从活动清单里挑「每日签到」那条。
 *
 * 同一个 type 理论上可能有多条（上游换活动的时候），优先挑当前可领的那条。
 */
export function pickDailyWelfareCampaign(
  campaigns: readonly CodeArtsWelfareCampaign[],
): CodeArtsWelfareCampaign | undefined {
  const daily = campaigns.filter(c => c.type === WELFARE_DAILY_TYPE && c.unit === 'CREDIT')
  return daily.find(c => c.claimable) ?? daily[0]
}

/**
 * 领一次每日签到积分。
 *
 * 不抛异常：这是卡片上一个按钮的后续，失败要变成能显示的文案而不是断掉的请求。
 */
export async function claimDailyWelfare(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<CodeArtsWelfareOutcome> {
  if (credential.accessKeyId === undefined || credential.secretAccessKey === undefined) {
    return { state: 'failed', amount: 0, message: 'no AK/SK to sign' }
  }
  let campaigns: CodeArtsWelfareCampaign[]
  try {
    campaigns = await fetchWelfareCampaigns(credential, signal)
  } catch (error) {
    return {
      state: 'failed',
      amount: 0,
      message: error instanceof Error ? error.message : String(error),
    }
  }
  const target = pickDailyWelfareCampaign(campaigns)
  if (target === undefined) {
    return { state: 'unavailable', amount: 0, message: 'no daily check-in campaign' }
  }
  if (!target.claimable) {
    return isWelfareClaimedStatus(target.status)
      ? { state: 'already', amount: 0, message: '' }
      : { state: 'unavailable', amount: 0, message: target.status }
  }
  const resp = await welfareRequest(
    `${SNAP_HOST}${EP_OPS_CLAIM}`,
    'POST',
    credential,
    JSON.stringify({
      campaignId: target.campaignId,
      idempotentKey: hex32(),
      channel: 'IDE',
    }),
    signal,
  )
  if (!resp.ok) return { state: 'failed', amount: 0, message: resp.message }
  if (resp.code === 0) return { state: 'claimed', amount: target.amount, message: resp.message }
  return {
    state: resp.code === WELFARE_CODE_NOT_YET ? 'already' : 'failed',
    amount: 0,
    message: resp.message,
  }
}

/**
 * 模型忙碌表（26.12.200 新增）：`GET /api/v1/queue/wait/query`。
 *
 * 官方 `getModelBusyStatus` 的直连版：返回 `{模型名: 是否忙碌}`。上游对每个模型的
 * 排队是独立的，被拒文案只能告诉你「你排在第 N 位」，这张表能在发请求**之前**就
 * 看出哪个模型正忙 —— 卡片拿它把「事后报错」变「事前预告」。
 *
 * 鉴权与排队接口同路：`x-auth-token` + AK/SK 签名（只带 token 会 APIG.0301）。
 * 拉不到返回 undefined：忙碌指示是锦上添花，不该让它把状态接口拖垮。
 */
export async function fetchQueueWait(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<Record<string, boolean> | undefined> {
  try {
    const resp = await signedGet(`${SNAP_HOST}${EP_QUEUE_WAIT_QUERY}`, credential, undefined, signal)
    if (!resp.ok) return undefined
    const parsed: unknown = JSON.parse(resp.text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const busy: Record<string, boolean> = {}
    for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') busy[model] = value
    }
    return busy
  } catch {
    return undefined
  }
}

/** 一条模型维度的用量（`statistics/plugin/models` 的 model_metrics 项）。 */
export interface CodeArtsModelMetric {
  modelId: string
  modelName: string
  /** 本周期调用次数（上游不给时 undefined —— -1 表示不适用，见 nonNegative 口径）。 */
  invokeCount?: number
  /** 上游判定该模型当前可用。 */
  available?: boolean
  /** 模型状态（normal / ...，原值透传）。 */
  status?: string
}

/**
 * 模型维度用量（26.12.200 新增）：`GET /snap-manager/v1/statistics/plugin/models`。
 *
 * 鉴权与积分统计同路（snap-manager 系必须 AK/SK 签名，见 credits.ts 头注）。
 * 解析对形状宽容：`model_metrics` 不是数组、或一条都没有 model_id 时返回 undefined，
 * 调用方（credits）据此省略字段而不是渲染一排 0。
 */
export async function fetchModelMetrics(
  credential: CodeArtsResolved,
  signal?: AbortSignal,
): Promise<CodeArtsModelMetric[] | undefined> {
  const resp = await signedGet(
    `${SNAP_HOST}${EP_STATISTICS_PLUGIN_MODELS}`,
    credential,
    undefined,
    signal,
  )
  if (!resp.ok) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(resp.text)
  } catch {
    return undefined
  }
  const body = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  const rows = body.model_metrics
  if (!Array.isArray(rows)) return undefined
  const metrics: CodeArtsModelMetric[] = []
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue
    const raw = row as Record<string, unknown>
    const modelId = typeof raw.model_id === 'string' && raw.model_id !== '' ? raw.model_id : undefined
    if (modelId === undefined) continue
    const invokeCount = typeof raw.invoke_count === 'number' && Number.isFinite(raw.invoke_count) && raw.invoke_count >= 0
      ? raw.invoke_count
      : undefined
    metrics.push({
      modelId,
      modelName: typeof raw.model_name === 'string' && raw.model_name !== '' ? raw.model_name : modelId,
      ...(invokeCount === undefined ? {} : { invokeCount }),
      ...(raw.available === true || raw.available === false ? { available: raw.available } : {}),
      ...(typeof raw.status === 'string' && raw.status !== '' ? { status: raw.status } : {}),
    })
  }
  return metrics.length === 0 ? undefined : metrics
}
