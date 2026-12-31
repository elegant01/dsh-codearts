/**
 * CodeArts model catalog.
 *
 * **目录只放上游给的东西。** 唯一来源是动态发现（`src/discovery.ts` +
 * `upstream.fetchModels`）：启动、每小时、以及卡片上「刷新模型列表」各拉一次，
 * 取内置 / 限时福利 / agent-center 三路的并集。上游没返回的模型就是没有，
 * 未登录或三路全失败时目录是空的 —— 不拿一份历史名单冒充「可用模型」。
 *
 * `FALLBACK_CODEARTS_MODELS` 因此**不再往目录里塞模型**，只剩一个按 id 的参数表：
 * 上游有时不给 `contextWindow` / `maxTokens`，而写错的 `maxTokens` 会让每个请求
 * 直接失败（见 `MEASURED_MAX_TOKENS`）。它只给发现到的模型补参数，别的什么都不管。
 *
 * 福利路由同理：只有 `gateway/config` 亲口给出的模型才算福利（见 `isBenefitModel`）。
 * 这条渠道 2026-10-21 起整体不可用，于是福利模型当天就从目录里消失 —— 那是事实，
 * 不是故障，硬撑只会把能正常用的积分模型推到一条不存在的渠道上。
 *
 * @module dsh-codearts/catalog
 */

export type CodeArtsModelUpstreamSource = 'builtin' | 'benefit' | 'agent' | 'thirdparty'

/** One model the adapter exposes to DSH. */
export interface CodeArtsModelThinking {
  /** 上游提供的思考强度（`thinking-variants` 的 `strengths`，如 `['high','max']`）。 */
  strengths: readonly string[]
  /** 上游默认强度（`default_strength`）。宿主不强制使用，只作诊断。 */
  default?: string
}

export interface CodeArtsModelInfo {
  id: string
  name: string
  contextWindow: number
  /**
   * 这个 `contextWindow` 能不能当「上游真实规格」展示。
   *
   * 由各发现源在解析时置位（上游真给了字段、且 > 0），再一路带过合并与 `backfillParams`；
   * 用户按模型覆盖、或进程内实测学到上界时，`fetchModels` 也会把它置位（那些值是我们
   * 确认过的，可以展示）。
   *
   * 参数表补出来的值**永远不带**这个标记：`contextWindow` 同时是守卫输入，补一个保守值
   * 让它保守拦截是对的；但把兜底值印成上游规格就是假数据（issue #9 的遗留项）。
   */
  contextWindowKnown?: boolean
  /**
   * 上游标称的窗口（用户覆盖、实测学习之前的原值）。
   *
   * `contextWindow` 是**生效值**：用户按模型覆盖（issue #9）或进程内学到的上界都会
   * 把它压低。卡片要把窗口改回「跟随上游」时需要这个原值，所以只在两者不等时才带出来。
   */
  contextWindowDiscovered?: number
  maxTokens: number
  /**
   * 上游声明的输出上限（用户覆盖之前的原值，issue #15）。
   *
   * `maxTokens` 是**生效值**：用户按模型覆盖、或进程内降档都会改它。卡片把输出上限
   * 「改回跟随上游」时需要这个原值，所以只在两者不等时才带出来。
   */
  maxTokensDiscovered?: number
  supportsImages: boolean
  /**
   * 该模型可选的思考强度。
   *
   * 由动态发现填入（`POST /v1/model/thinking-variants`，按账号授予）：空/缺省表示
   * 上游没给这条模型开关，宿主就不该显示推理档位选择器。
   */
  thinking?: CodeArtsModelThinking
  /**
   * 积分消耗倍率（上游 `credit[].ratio_display` 的原值，如 `0.18x`）。
   *
   * 来自模型发现；福利模型由展示层强制成 `x0.00`，不依赖上游是否给 credit。
   */
  ratio?: string
  /** 是否存在比 `default` 严格更低的时段倍率；只表示存在优惠，不代表当前生效。 */
  nightDiscount?: boolean
  /**
   * 该模型走限时福利（免费套餐）路由。
   *
   * 由动态发现填入：福利是按账号授予的，只有拉过 `gateway/config` 才知道某个账号
   * 到底有没有它。种子里那份静态名单只是冷启动兜底（见 `isBenefitModel`）。
   */
  benefit?: boolean
  /** 单一路发现的原始模型记录，只在当前进程内使用，不随快照落盘。 */
  upstream?: Record<string, unknown>
  /** `upstream` 来自哪一路发现响应。 */
  upstreamSource?: CodeArtsModelUpstreamSource
}

/**
 * 参数表（不是模型名单）：只给**发现到的**模型补 `contextWindow` / `maxTokens` /
 * `supportsImages`，绝不会因为这里有条目就把模型塞进目录。
 *
 * maxTokens 注记（2026-09-30 实测，scripts/param-probe.mjs 直连上游二分验证）：
 * 福利 DeepSeek 模型的 max_tokens 服务端硬上限是 **65536**，更大的值
 * （73728 / 98304 / 131072 / 384000 / 393216）一律流内报
 * InferHub.001001005.400 "The request param is invalid, Please check it"。
 * 此前的 384000/393216 是占位值：DSH 会把 catalog 的 maxTokens 作为
 * max_tokens 原样发给上游，导致所有请求直接失败。
 */
export const FALLBACK_CODEARTS_MODELS: readonly CodeArtsModelInfo[] = [
  { id: 'GLM-5.2', name: 'GLM-5.2', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
  { id: 'GLM-5.1', name: 'GLM-5.1', contextWindow: 128_000, maxTokens: 8_000, supportsImages: false },
  { id: 'GLM-4.7', name: 'GLM-4.7', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
  { id: 'OpenPangu-2.0-Pro', name: 'OpenPangu 2.0 Pro', contextWindow: 32_000, maxTokens: 4_000, supportsImages: true },
  { id: 'OpenPangu-2.0-Flash', name: 'OpenPangu 2.0 Flash', contextWindow: 32_000, maxTokens: 4_000, supportsImages: true },
  { id: 'Qwen3-VL-235B', name: 'Qwen3-VL-235B', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
  { id: 'Qwen3.5-397B-A17B-VL', name: 'Qwen3.5-397B-A17B-VL', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
  { id: 'Qwen3.6-27B-VL', name: 'Qwen3.6-27B-VL', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
  { id: 'deepseek-v4-flash-0731', name: 'DeepSeek-V4-Flash (福利)', contextWindow: 131_072, maxTokens: 65_536, supportsImages: true },
  { id: 'deepseek-v4-pro-0813', name: 'DeepSeek-V4-Pro (福利)', contextWindow: 131_072, maxTokens: 65_536, supportsImages: true },
  // 裸别名上游不算多模态：带图直接报 "The request model is not multimodal"（issue #4）。
  // 带日期的 -1017 才是多模态那个 —— 上游发现接口对它的 supports_images 也给 false，
  // 但 issue #4 的报告者实测带图可用，按实测为准标 true。
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 131_072, maxTokens: 65_536, supportsImages: false },
  { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017', contextWindow: 1_048_576, maxTokens: 65_536, supportsImages: true },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash (福利)', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
]

/**
 * 倍率的展示写法：福利恒为 `x0.00`，其余用上游的数值，拿不到就不显示。
 *
 * 福利模型不走积分，倍率显示成 0 比显示上游某个残留 credit 更接近事实。
 */
export function creditRatioLabel(ratio: string | undefined, benefit: boolean): string | undefined {
  if (benefit) return 'x0.00'
  const value = (ratio ?? '').trim().replace(/x$/i, '').trim()
  // 与宿主里 dsh-connect-trae 的展示对齐：固定两位小数（x0.70 / x0.18），
  // 避免同一列里 x0.7 和 x0.79 参差不齐。
  return /^\d+(?:\.\d+)?$/.test(value) ? `x${Number(value).toFixed(2)}` : undefined
}

/**
 * 模型在宿主下拉里的**名字**带一个标记尾巴：` · x0.18`、` · x0.00 · 福利`。
 *
 * 写法照搬 dsh-codebuddy-cli 的 provider：倍率在前、上游徽章措辞在后，统一用
 * ` · ` 连接（`Name · x0.71 · 限时免费`）。宿主自己的模型下拉只渲染文字，
 * 插不进 Tag，所以那是用户唯一能看见标记的地方；插件卡片会反过来把尾巴剥掉、
 * 改挂 Tag（见 client 的 modelName），两边都不会重复。
 */
export function modelDisplayName(name: string, benefit: boolean, ratio?: string): string {
  const base = stripModelSuffixes(name)
  const parts = [creditRatioLabel(ratio, benefit), benefit ? '福利' : undefined].filter(
    (part): part is string => part !== undefined,
  )
  return parts.length === 0 ? base : `${base} · ${parts.join(' · ')}`
}

/**
 * 剥掉模型名尾巴上的标记：` · x0.18`、` · x0.00 · 福利`、`(福利)`、`(免费)`、
 * `(x0.18)` 等（兼容旧格式）。
 */
export function stripModelSuffixes(name: string): string {
  let base = name
  for (;;) {
    const next = base.replace(/\s*·\s*(?:x\d+(?:\.\d+)?|(?:限时)?(?:免费|福利)(?:\s+x\d+(?:\.\d+)?)?)\s*$/, '')
    if (next === base) break
    base = next
  }
  return base
    .replace(/\s*[（(]\s*(?:(?:免费|福利)(?:\s+x\d+(?:\.\d+)?)?|x\d+(?:\.\d+)?)\s*[)）]\s*$/, '')
    .trim()
}

/**
 * 目录的稳定签名：判断「本轮发现是否真的改变了对外目录」（issue #28）。
 *
 * 宿主的模型选择器只有在收到 `llm/models-updated(provider)` 时才重算目录；发现
 * 循环每小时跑一次，内容没变就没必要让前端重新拉。只取会影响选择器与请求参数的
 * 字段（顺序已由 `mergeModelLists` 排好），窗口的「可信」标记也算 —— 它决定
 * 卡片展示的是上游规格还是兜底值。
 */
export function catalogSignature(models: readonly CodeArtsModelInfo[]): string {
  return JSON.stringify(models.map(model => [
    model.id,
    model.name,
    model.contextWindow,
    model.contextWindowKnown === true,
    model.maxTokens,
    model.supportsImages,
    model.ratio ?? '',
    model.nightDiscount === true,
    model.benefit === true,
    model.thinking?.strengths.join(',') ?? '',
    model.thinking?.default ?? '',
  ]))
}

/** Mutable catalog shared by the shim's `/v1/models` and the adapter. */
export class CodeArtsCatalog {
  /** 空目录起步：没发现过就是没有模型，不拿历史名单冒充。 */
  private models: readonly CodeArtsModelInfo[] = []

  current(): readonly CodeArtsModelInfo[] {
    return this.models
  }

  set(models: readonly CodeArtsModelInfo[]): void {
    this.models = [...models]
  }
}

/**
 * Narrow a catalog to the user's enabled selection (allowlist of model ids).
 * Same semantics as the codebuddy plugin: absent or empty => serve all.
 */
export function filterEnabledModels(
  models: readonly CodeArtsModelInfo[],
  enabled: readonly string[] | undefined,
): readonly CodeArtsModelInfo[] {
  if (enabled === undefined || enabled.length === 0) return models
  const allow = new Set(enabled)
  const kept = models.filter(model => allow.has(model.id))
  return kept.length === 0 ? models : kept
}

/**
 * 动态发现确认的福利模型（小写 id）—— 这是「是不是福利」的**唯一**依据。
 *
 * 只认 `gateway/config` 给过的名单，没有静态兜底：猜错一次的代价不对称 ——
 * 漏带 `maas_type: benefit` 是福利模型报 404（它本来就不可用），多带一次却是把
 * 一个正常能用的积分模型推进一条不存在的渠道，直接 benefit not found。
 *
 * 与 codearts2api 的差别：那边按账号隔离目录，本插件的聊天链路（shim → upstream）
 * 拿不到账号上下文，所以这里取所有成功账号的并集。
 */
const discoveredBenefit = new Set<string>()

/** 用一次发现的结果替换动态福利集合（传空数组表示「本轮确认没有福利模型」）。 */
export function setDiscoveredBenefitModels(ids: readonly string[]): void {
  discoveredBenefit.clear()
  for (const id of ids) {
    const key = id.trim().toLowerCase()
    if (key !== '') discoveredBenefit.add(key)
  }
}

/** 当前动态发现的福利模型（小写 id，排序后的副本，便于测试与诊断输出）。 */
export function discoveredBenefitModels(): readonly string[] {
  return [...discoveredBenefit].sort()
}

/**
 * 该模型是否走限时福利路由（按小写 ID 判定）。
 *
 * 只认发现结果：`gateway/config` 没给过的模型一律不算福利，没有静态兜底。
 */
export function isBenefitModel(id: string): boolean {
  return discoveredBenefit.has(id.trim().toLowerCase())
}

/**
 * 今天被上游判定「没有福利权益」的模型（小写 id -> 本地日期键）。
 *
 * 判据只有一个：聊天回 `InferHub.4004.200 benefit not found`。上游没有任何接口能
 * 提前告诉我们福利余量（`statistics/plugin` 的 `model_quota_num` 实测恒为 -1，
 * 唯一能给数的 opengw balance 也不覆盖福利池），所以只能「失败一次才知道」。
 *
 * 按本地日期存：福利是每天发的，昨天的失败不代表今天。卡片据此把模型标成
 * 「福利今日不可用」，但**不**替用户取消勾选 —— 那是改他的设置。
 */
const benefitBlocked = new Map<string, string>()

function localDayKey(at: number = Date.now()): string {
  const d = new Date(at)
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${month}-${day}`
}

/** 记一次「这个模型今天没有福利权益」。 */
export function markBenefitBlocked(id: string): void {
  const key = id.trim().toLowerCase()
  if (key !== '') benefitBlocked.set(key, localDayKey())
}

/** 该模型今天是否已经因为福利权益缺失失败过。 */
export function isBenefitBlocked(id: string): boolean {
  const key = id.trim().toLowerCase()
  const day = benefitBlocked.get(key)
  if (day === undefined) return false
  if (day === localDayKey()) return true
  benefitBlocked.delete(key)
  return false
}

/** 今天被福利缺失挡住的模型（排序副本，供状态接口与诊断输出）。 */
export function benefitBlockedModels(): readonly string[] {
  return [...benefitBlocked.keys()].filter(isBenefitBlocked).sort()
}

/** 清空福利缺失记录 —— 手动刷新模型列表时调，给用户一个自救出口。 */
export function clearBenefitBlocked(): void {
  benefitBlocked.clear()
}

/**
 * 今天被上游明确拒绝「模型不存在 / 本账号无权限」的模型（小写 id -> 原因）。
 *
 * 判据只有聊天回的 `InferHub.ModelArts.81003.401`。上游的模型发现**照样列出它**
 * （2026-11-02 实测 `deepseek-v4.1-flash` 两路都在清单里），所以刷新模型列表救不了 ——
 * 只能等上游修好，或第二天再看。这也是「刷新清单 ≠ 验证可调用」的落点。
 *
 * 与福利缺失标记同口径：**只标记，不替用户取消勾选**。多账号下这个错误只有在
 * 所有号都试过之后才会浮上来，所以按模型记全局（不按账号）。
 */
const unavailableModels = new Map<string, { day: string; reason: string }>()

/** 记一次「上游判定这个模型不可用」。 */
export function markModelUnavailable(id: string, reason: string): void {
  const key = id.trim().toLowerCase()
  if (key !== '') unavailableModels.set(key, { day: localDayKey(), reason })
}

/** 该模型今天是否已被上游判定不可用；是则返回原因（卡片悬浮显示）。 */
export function modelUnavailableReason(id: string): string | undefined {
  const key = id.trim().toLowerCase()
  const entry = unavailableModels.get(key)
  if (entry === undefined) return undefined
  if (entry.day === localDayKey()) return entry.reason
  unavailableModels.delete(key)
  return undefined
}

/** 清空上游不可用记录 —— 测试用；日常靠本地日期自然过期。 */
export function clearModelUnavailable(): void {
  unavailableModels.clear()
}

/** 单独清掉一个模型的不可用标记（手动测试成功后调）。 */
export function forgetModelUnavailable(id: string): void {
  unavailableModels.delete(id.trim().toLowerCase())
}

/**
 * 合并多路来源的模型清单（内置 / 限时福利 / agent-center）。
 *
 * 规则对齐 codearts2api 的 `MergeModels`：
 *  - 按小写 id 去重（上游注册名大小写敏感，但同一模型的书写可能不一致）；
 *  - `benefit` 取或：漏标一次就是一次 404；
 *  - 参数更全的一条优先（有 contextWindow > 没有，supportsImages 为真优先）；
 *  - 输出按小写 id 排序，保证 `/v1/models` 在刷新前后顺序稳定。
 */
export function mergeModelLists(
  sets: readonly (readonly CodeArtsModelInfo[])[],
): readonly CodeArtsModelInfo[] {
  const merged = new Map<string, CodeArtsModelInfo>()
  for (const set of sets) {
    for (const model of set) {
      const id = model.id.trim()
      if (id === '') continue
      const key = id.toLowerCase()
      const normalized: CodeArtsModelInfo = { ...model, id }
      const current = merged.get(key)
      merged.set(key, current === undefined ? normalized : richerModel(current, normalized))
    }
  }
  return [...merged.values()].sort((a, b) => {
    const la = a.id.toLowerCase()
    const lb = b.id.toLowerCase()
    return la === lb ? (a.id < b.id ? -1 : 1) : la < lb ? -1 : 1
  })
}

/**
 * 同一模型两条记录取更全的一条；`benefit` 永远取或。
 *
 * 基底用 `{ ...keep }` 而不是逐字段手抄：以前这里只抄自己想到的几个字段，
 * `contextWindowKnown` 被静默丢掉 —— 多账号时每个 id 都要过一次这条函数，卡片的
 * 「上下文」整列就成了「—」，而上游其实给了值。以后新增可选字段不用再记得改这里。
 */
function richerModel(current: CodeArtsModelInfo, next: CodeArtsModelInfo): CodeArtsModelInfo {
  const benefit = current.benefit === true || next.benefit === true
  const keep = richerThan(next, current) ? next : current
  const drop = keep === next ? current : next
  const ratio = keep.ratio ?? drop.ratio
  const thinking = keep.thinking ?? drop.thinking
  const upstream = keep.upstream ?? drop.upstream
  const upstreamSource = keep.upstream !== undefined ? keep.upstreamSource : drop.upstreamSource
  // 上下文窗口取自哪一条，「上游真给的」标记就跟着哪一条，两者不能分家。
  const ctxFrom = keep.contextWindow > 0 ? keep : drop
  const merged: CodeArtsModelInfo = {
    ...keep,
    id: keep.id,
    name: keep.name || drop.name || keep.id,
    contextWindow: ctxFrom.contextWindow,
    maxTokens: keep.maxTokens > 0 ? keep.maxTokens : drop.maxTokens,
    supportsImages: keep.supportsImages || drop.supportsImages,
    ...(ratio === undefined ? {} : { ratio }),
    ...(keep.nightDiscount === true || drop.nightDiscount === true ? { nightDiscount: true } : {}),
    ...(thinking === undefined ? {} : { thinking }),
    ...(upstream === undefined ? {} : { upstream }),
    ...(upstreamSource === undefined ? {} : { upstreamSource }),
    ...(benefit ? { benefit: true } : {}),
  }
  if (ctxFrom.contextWindowKnown === true) merged.contextWindowKnown = true
  else delete merged.contextWindowKnown
  return merged
}

/** a 是否比 b 更值得保留：先认「上游真给的上下文窗口」，再比参数，最后比大小写。 */
function richerThan(a: CodeArtsModelInfo, b: CodeArtsModelInfo): boolean {
  // 跨账号合并时两边的 contextWindow 都 >0（没给的那条被兜底成 32768，见 upstream.ts
  // 的 UNKNOWN_CONTEXT_WINDOW），只比大小分不出谁可信 —— 真值 1M 会被兜底值换掉，
  // 而 shim 拿这个数算上下文预算。
  const aKnown = a.contextWindowKnown === true
  const bKnown = b.contextWindowKnown === true
  if (aKnown !== bKnown) return aKnown
  if ((a.contextWindow > 0) !== (b.contextWindow > 0)) return a.contextWindow > 0
  if ((a.maxTokens > 0) !== (b.maxTokens > 0)) return a.maxTokens > 0
  return a.id !== a.id.toLowerCase() && b.id === b.id.toLowerCase()
}

/**
 * 提交前用上一轮目录兜住上下文窗口（issue #12）。
 *
 * 发现是逐路并行的：某一路（例如租户 thirdparty）瞬时失败时，同一模型仍可能由别的路
 * 返回，但那条记录不带 `contextWindow`，`fetchModels` 于是落 32768 兜底。整份覆盖后，
 * 已经确认过的好窗口（1M）就被抹掉了，而且一直错到下一轮完整发现。
 *
 * 这里只做一件事：本轮没拿到**可信窗口**的记录（`contextWindowKnown !== true`），
 * 沿用上一轮同 id 的可信窗口。两条边界必须守住：
 *  - 不保留上一轮多出来的模型 —— 上游下架的必须消失；
 *  - 不覆盖本轮已可信的值（用户覆盖、实测学习、上游真给的都算）。
 */
export function carryKnownWindows(
  previous: readonly CodeArtsModelInfo[],
  next: readonly CodeArtsModelInfo[],
): readonly CodeArtsModelInfo[] {
  const known = new Map<string, CodeArtsModelInfo>()
  for (const model of previous) {
    if (model.contextWindowKnown === true && model.contextWindow > 0) {
      known.set(model.id.trim().toLowerCase(), model)
    }
  }
  if (known.size === 0) return next
  return next.map(model => {
    if (model.contextWindowKnown === true) return model
    const old = known.get(model.id.trim().toLowerCase())
    if (old === undefined) return model
    return {
      ...model,
      contextWindow: old.contextWindow,
      contextWindowKnown: true,
      // 「改回跟随上游」要用的标称值也跟着旧记录走，不能只搬生效值。
      ...(old.contextWindowDiscovered === undefined ? {} : { contextWindowDiscovered: old.contextWindowDiscovered }),
    }
  })
}

/** thinking-variants 请求失败时保留上一轮档位；成功的响应仍可真实增删档位。 */
export function carryKnownThinking(
  previous: readonly CodeArtsModelInfo[],
  next: readonly CodeArtsModelInfo[],
): readonly CodeArtsModelInfo[] {
  const known = new Map(previous.map(model => [model.id.trim().toLowerCase(), model.thinking] as const))
  return next.map(model => {
    if (model.thinking !== undefined) return model
    const thinking = known.get(model.id.trim().toLowerCase())
    return thinking === undefined ? model : { ...model, thinking }
  })
}

/**
 * 目录里某个模型的窗口覆盖改动（issue #9 / #17）。纯函数，`window: null` = 清除。
 *
 * 设覆盖时**定格里游标称值**：首次覆盖记下当时的标称，之后改覆盖沿用它；清除时
 * 恢复它。修复前的实现把 `contextWindowDiscovered` 解构后就丢了，于是清除只能
 * 把覆盖值自己写回去 —— 空操作（#17）。
 *
 * 没有标称值可回退的条目（上游从没给过窗口、或修复前已经丢过原值）在清除时摘掉
 * `contextWindowKnown`：生效值原样留着（守卫不倒退），但不再算「可信规格」，下一轮
 * 发现能用上游值覆盖它。否则 #12 的携带逻辑会把这个脏值继续兜住。
 */
export function withContextWindowOverride(
  models: readonly CodeArtsModelInfo[],
  id: string,
  window: number | null,
): readonly CodeArtsModelInfo[] {
  const lower = id.trim().toLowerCase()
  return models.map(model => {
    if (model.id.trim().toLowerCase() !== lower) return model
    if (window !== null) {
      const nominal = model.contextWindowDiscovered
        ?? (model.contextWindowKnown === true ? model.contextWindow : undefined)
      const { contextWindowDiscovered: _replaced, ...rest } = model
      return {
        ...rest,
        contextWindow: window,
        contextWindowKnown: true,
        ...(nominal === undefined || nominal === window ? {} : { contextWindowDiscovered: nominal }),
      }
    }
    if (model.contextWindowDiscovered !== undefined) {
      const { contextWindowDiscovered: discovered, ...rest } = model
      return { ...rest, contextWindow: discovered, contextWindowKnown: true }
    }
    if (model.contextWindowKnown !== true) return model
    const { contextWindowKnown: _dropped, ...rest } = model
    return rest
  })
}

/**
 * 目录里某个模型的输出上限覆盖改动（issue #15）。纯函数，`tokens: null` = 清除。
 *
 * 与窗口覆盖同一套语义：设覆盖时记下声明值（`maxTokensDiscovered`），清除时恢复。
 * 历史条目没有声明值可恢复时保持现状 —— 输出上限没有「可信规格」概念，不需要摘标记。
 */
export function withMaxTokensOverride(
  models: readonly CodeArtsModelInfo[],
  id: string,
  tokens: number | null,
): readonly CodeArtsModelInfo[] {
  const lower = id.trim().toLowerCase()
  return models.map(model => {
    if (model.id.trim().toLowerCase() !== lower) return model
    if (tokens !== null) {
      const nominal = model.maxTokensDiscovered ?? model.maxTokens
      const { maxTokensDiscovered: _replaced, ...rest } = model
      return {
        ...rest,
        maxTokens: tokens,
        ...(nominal === tokens ? {} : { maxTokensDiscovered: nominal }),
      }
    }
    if (model.maxTokensDiscovered === undefined) return model
    const { maxTokensDiscovered: discovered, ...rest } = model
    return { ...rest, maxTokens: discovered }
  })
}

/**
 * 用参数表给**发现结果**补 0 值字段。参数表里有、上游这次没返回的模型 —— 不塞进目录。
 *
 * 为什么不能把参数表一起丢进 `mergeModelLists`：那个函数按「参数更全/大小写更像注册名」
 * 选记录，表里的占位值（例如 OpenPangu 的 ctx 32000 / max 4000）会凭大小写规则
 * 压过上游返回的真实值（ctx 524288 / max 131072）。所以顺序必须是
 * 「先合并发现结果 → 再用参数表补 0 值字段」。
 */
export function backfillParams(
  discovered: readonly CodeArtsModelInfo[],
  params: readonly CodeArtsModelInfo[] = FALLBACK_CODEARTS_MODELS,
): readonly CodeArtsModelInfo[] {
  const byId = new Map<string, CodeArtsModelInfo>()
  for (const model of discovered) byId.set(model.id.toLowerCase(), { ...model })
  for (const fallback of params) {
    const current = byId.get(fallback.id.toLowerCase())
    if (current === undefined) continue
    // 上游给了窗口才保留它和它的信任标记；补参数表值时两者都不带。
    const keptWindow = current.contextWindow > 0
    byId.set(fallback.id.toLowerCase(), {
      id: current.id,
      name: current.name || fallback.name,
      contextWindow: keptWindow ? current.contextWindow : fallback.contextWindow,
      ...(keptWindow && current.contextWindowKnown === true ? { contextWindowKnown: true } : {}),
      maxTokens: current.maxTokens > 0 ? current.maxTokens : fallback.maxTokens,
      supportsImages: current.supportsImages || fallback.supportsImages,
      // 倍率只来自发现：参数表里的占位条目没有 ratio，绝不能拿它当兜底。
      ...(current.ratio === undefined ? {} : { ratio: current.ratio }),
      ...(current.nightDiscount === true ? { nightDiscount: true } : {}),
      ...(current.thinking === undefined ? {} : { thinking: current.thinking }),
      ...(current.upstream === undefined ? {} : { upstream: current.upstream }),
      ...(current.upstreamSource === undefined ? {} : { upstreamSource: current.upstreamSource }),
      ...(current.benefit === true ? { benefit: true } : {}),
    })
  }
  return [...byId.values()].sort((a, b) => {
    const la = a.id.toLowerCase()
    const lb = b.id.toLowerCase()
    return la === lb ? (a.id < b.id ? -1 : 1) : la < lb ? -1 : 1
  })
}
