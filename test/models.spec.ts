import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  backfillParams,
  benefitBlockedModels,
  carryKnownThinking,
  carryKnownWindows,
  catalogSignature,
  clearBenefitBlocked,
  clearModelUnavailable,
  CodeArtsCatalog,
  creditRatioLabel,
  discoveredBenefitModels,
  FALLBACK_CODEARTS_MODELS,
  isBenefitBlocked,
  isBenefitModel,
  markBenefitBlocked,
  markModelUnavailable,
  mergeModelLists,
  modelDisplayName,
  modelUnavailableReason,
  setDiscoveredBenefitModels,
  stripModelSuffixes,
  withContextWindowOverride,
  withMaxTokensOverride,
  type CodeArtsModelInfo,
} from '../src/catalog.ts'
import { refreshCatalog } from '../src/discovery.ts'
import { thinkingFields } from '../src/adapter.ts'
import {
  contextWindowOverrideFor,
  fetchModels,
  learnContextWindow,
  learnedContextWindowFor,
  maxTokensCeilingFor,
  MAX_TOKENS_CEILING,
  resetLearnedContextWindows,
  resetTokenCeilings,
  setMaxTokenOverrides,
} from '../src/upstream.ts'

const model = (id: string, patch: Partial<CodeArtsModelInfo> = {}): CodeArtsModelInfo => ({
  id,
  name: id,
  contextWindow: 0,
  maxTokens: 0,
  supportsImages: false,
  ...patch,
})

describe('mergeModelLists', () => {
  it('dedupes case-insensitively and keeps the richer row', () => {
    const merged = mergeModelLists([
      [model('GLM-5.2', { contextWindow: 0, maxTokens: 0 })],
      [model('glm-5.2', { contextWindow: 202_752, maxTokens: 131_072 })],
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.contextWindow).toBe(202_752)
    expect(merged[0]?.maxTokens).toBe(131_072)
  })

  it('unions the benefit flag: a missing header is a 404, never a false negative', () => {
    const merged = mergeModelLists([
      [model('glm-5.3-flash', { benefit: true })],
      [model('glm-5.3-flash', { contextWindow: 1024 })],
    ])
    expect(merged[0]?.benefit).toBe(true)
  })

  it('selects one complete raw record instead of fabricating a merged upstream response', () => {
    const builtin = { model_id: 'GLM-5.2', model_desc: '内置原文' }
    const agent = { model_name: 'GLM-5.2', model_desc: 'agent 原文' }
    const merged = mergeModelLists([
      [model('GLM-5.2', { upstream: builtin, upstreamSource: 'builtin' })],
      [model('GLM-5.2', {
        contextWindow: 202_752,
        contextWindowKnown: true,
        upstream: agent,
        upstreamSource: 'agent',
      })],
    ])
    expect(merged[0]?.upstream).toEqual(agent)
    expect(merged[0]?.upstreamSource).toBe('agent')
    expect(merged[0]?.upstream).not.toHaveProperty('model_id')
  })

  it('sorts by lowercase id so the picker order is stable across refreshes', () => {
    const merged = mergeModelLists([[model('Qwen3-VL-235B')], [model('GLM-5.2')], [model('deepseek-v4.1-flash')]])
    expect(merged.map(m => m.id)).toEqual(['deepseek-v4.1-flash', 'GLM-5.2', 'Qwen3-VL-235B'])
  })

  it('keeps the ratio even when it came from the row that lost the param tie-break', () => {
    // 实测 agent-center 带 credit、内置不带；合并后倍率不能丢。
    const merged = mergeModelLists([
      [model('glm-5.2-sft-harmony', { contextWindow: 202_752, maxTokens: 65_536 })],
      [model('glm-5.2-sft-harmony', { ratio: '0.7x', nightDiscount: true })],
    ])
    expect(merged[0]?.ratio).toBe('0.7x')
    expect(merged[0]?.nightDiscount).toBe(true)
    expect(merged[0]?.maxTokens).toBe(65_536)
  })

  // 多号才是这个插件的核心场景：两个号都列同一个模型，而「上游真给的上下文窗口」
  // 只在一个号的返回里。以前 richerModel 逐字段手抄，把 contextWindowKnown 丢了
  // ⇒ 卡片那一列「上下文」整列成「—」（上游其实给了值），而且 shim 可能拿兜底值
  // 32768 去算上下文预算。
  it('carries contextWindowKnown through the merge and keeps the real window', () => {
    const merged = mergeModelLists([
      [model('glm-5.3', { contextWindow: 32_768 })],
      [model('glm-5.3', { contextWindow: 1_048_576, contextWindowKnown: true })],
    ])
    expect(merged[0]?.contextWindow).toBe(1_048_576)
    expect(merged[0]?.contextWindowKnown).toBe(true)
  })

  // 兜底值也是 >0，所以「谁可信」只能看标记，不能看大小。
  it('prefers the known window over a bigger unknown one', () => {
    const merged = mergeModelLists([
      [model('glm-5.2', { contextWindow: 32_768, contextWindowKnown: true })],
      [model('glm-5.2', { contextWindow: 524_288 })],
    ])
    expect(merged[0]?.contextWindow).toBe(32_768)
    expect(merged[0]?.contextWindowKnown).toBe(true)
  })

  // 两边都只是兜底值时不许留下标记：印出来就是假数据。
  it('leaves the flag off when neither row got a real window', () => {
    const merged = mergeModelLists([
      [model('kimi-k3', { contextWindow: 32_768 })],
      [model('kimi-k3', { contextWindow: 32_768 })],
    ])
    expect(merged[0]?.contextWindowKnown).toBeUndefined()
  })
})

// issue #12：某一路瞬时失败时，同一模型会由别的路「成功但不完整」地返回，
// 兜底 32768 把上一轮确认过的好窗口抹掉，且一直错到下一轮完整发现。
// issue #28：发现完成后按签名决定要不要广播 `llm/models-updated`。签名必须
// 「内容变了才变」，否则每小时一轮发现会把前端目录白刷；但空目录 → 有货必须
// 算变化，否则重启后的空目录缓存就再也唤不醒。
describe('catalogSignature', () => {
  it('is stable for the same catalog and differs once a row appears', () => {
    const rows = [model('GLM-5.2', { contextWindow: 128_000, maxTokens: 8_000 })].map(row => ({ ...row }))
    expect(catalogSignature([])).toBe(catalogSignature([]))
    expect(catalogSignature(rows)).toBe(catalogSignature(rows.map(row => ({ ...row }))))
    expect(catalogSignature(rows)).not.toBe(catalogSignature([]))
  })

  it('tracks every field the picker or the request depends on', () => {
    const base = model('GLM-5.2', { contextWindow: 128_000, maxTokens: 8_000 })
    const variants: CodeArtsModelInfo[] = [
      { ...base, name: 'GLM 5.2' },
      { ...base, contextWindow: 202_752 },
      { ...base, contextWindowKnown: true },
      { ...base, maxTokens: 65_536 },
      { ...base, supportsImages: true },
      { ...base, ratio: '0.18x' },
      { ...base, nightDiscount: true },
      { ...base, benefit: true },
      { ...base, thinking: { strengths: ['high', 'max'], default: 'high' } },
    ]
    const signatures = new Set([catalogSignature([base]), ...variants.map(row => catalogSignature([row]))])
    expect(signatures.size).toBe(variants.length + 1)
  })
})

describe('carryKnownWindows', () => {
  it('keeps the last known-good window when this round lost it', () => {
    const previous = [model('Custom-1M', { contextWindow: 1_016_000, contextWindowKnown: true, maxTokens: 65_536 })]
    const next = [model('Custom-1M', { contextWindow: 32_768, maxTokens: 65_536 })]
    const carried = carryKnownWindows(previous, next)
    expect(carried[0]?.contextWindow).toBe(1_016_000)
    expect(carried[0]?.contextWindowKnown).toBe(true)
  })

  it('carries the nominal window too so "follow upstream" still works', () => {
    const previous = [model('Custom-1M', {
      contextWindow: 500_000,
      contextWindowKnown: true,
      contextWindowDiscovered: 1_016_000,
    })]
    const carried = carryKnownWindows(previous, [model('Custom-1M', { contextWindow: 32_768 })])
    expect(carried[0]?.contextWindow).toBe(500_000)
    expect(carried[0]?.contextWindowDiscovered).toBe(1_016_000)
  })

  it('never overrides a window this round can already trust', () => {
    const previous = [model('GLM-5.2', { contextWindow: 128_000, contextWindowKnown: true })]
    const next = [model('GLM-5.2', { contextWindow: 202_752, contextWindowKnown: true })]
    expect(carryKnownWindows(previous, next)[0]?.contextWindow).toBe(202_752)
  })

  it('does not resurrect models that disappeared upstream', () => {
    const previous = [model('retired', { contextWindow: 128_000, contextWindowKnown: true })]
    const carried = carryKnownWindows(previous, [model('GLM-5.2', { contextWindow: 32_768 })])
    expect(carried.map(m => m.id)).toEqual(['GLM-5.2'])
  })

  it('matches ids case-insensitively', () => {
    const previous = [model('custom-1m', { contextWindow: 1_016_000, contextWindowKnown: true })]
    const carried = carryKnownWindows(previous, [model('Custom-1M', { contextWindow: 32_768 })])
    expect(carried[0]?.contextWindow).toBe(1_016_000)
  })

  it('does nothing when the previous round had no trustworthy window either', () => {
    const previous = [model('Custom-1M', { contextWindow: 32_768 })]
    const carried = carryKnownWindows(previous, [model('Custom-1M', { contextWindow: 32_768 })])
    expect(carried[0]?.contextWindow).toBe(32_768)
    expect(carried[0]?.contextWindowKnown).toBeUndefined()
  })
})

describe('carryKnownThinking', () => {
  it('keeps known strengths without replacing a fresh upstream value', () => {
    const previous = [model('GLM-5.2', { thinking: { strengths: ['high', 'max'], default: 'high' } })]
    const missing = carryKnownThinking(previous, [model('glm-5.2')])
    expect(missing[0]?.thinking).toEqual({ strengths: ['high', 'max'], default: 'high' })

    const fresh = carryKnownThinking(previous, [model('GLM-5.2', { thinking: { strengths: ['low'] } })])
    expect(fresh[0]?.thinking?.strengths).toEqual(['low'])
  })

  it('does not resurrect models or invent thinking for unknown models', () => {
    const previous = [model('retired', { thinking: { strengths: ['high'] } })]
    expect(carryKnownThinking(previous, [model('GLM-5.2')])).toEqual([model('GLM-5.2')])
  })
})

// issue #17：设覆盖时原始值被解构丢弃，清除只能把覆盖值写回去（空操作）。
describe('withContextWindowOverride', () => {
  const base = (patch: Partial<CodeArtsModelInfo> = {}): CodeArtsModelInfo => model('GLM-5.2', {
    contextWindow: 1_048_576,
    contextWindowKnown: true,
    maxTokens: 65_536,
    ...patch,
  })

  it('records the nominal value the first time an override is set', () => {
    const [patched] = withContextWindowOverride([base()], 'glm-5.2', 500_000)
    expect(patched?.contextWindow).toBe(500_000)
    expect(patched?.contextWindowDiscovered).toBe(1_048_576)
    expect(patched?.contextWindowKnown).toBe(true)
  })

  it('keeps the first nominal when the override changes again', () => {
    const first = withContextWindowOverride([base()], 'GLM-5.2', 500_000)
    const [second] = withContextWindowOverride(first, 'GLM-5.2', 700_000)
    expect(second?.contextWindow).toBe(700_000)
    expect(second?.contextWindowDiscovered).toBe(1_048_576)
  })

  it('restores the nominal on clear', () => {
    const set = withContextWindowOverride([base()], 'GLM-5.2', 500_000)
    const [cleared] = withContextWindowOverride(set, 'GLM-5.2', null)
    expect(cleared?.contextWindow).toBe(1_048_576)
    expect(cleared?.contextWindowDiscovered).toBeUndefined()
    expect(cleared?.contextWindowKnown).toBe(true)
  })

  // 修复前设过覆盖的条目没有标称值可回退：生效值不倒退，但不再算可信规格。
  it('drops the trust flag when a legacy entry has no nominal to restore', () => {
    const dirty = { ...base({ contextWindow: 500_000 }), contextWindowDiscovered: undefined }
    const [cleared] = withContextWindowOverride([dirty], 'GLM-5.2', null)
    expect(cleared?.contextWindow).toBe(500_000)
    expect(cleared?.contextWindowKnown).toBeUndefined()
  })

  // 脏值不该被 #12 的携带逻辑继续兜住：下一轮没拿到可信窗口时也不能复活它。
  it('does not let carryKnownWindows resurrect a cleared dirty value', () => {
    const dirty = { ...base({ contextWindow: 500_000 }), contextWindowDiscovered: undefined }
    const [cleared] = withContextWindowOverride([dirty], 'GLM-5.2', null)
    const next = [model('GLM-5.2', { contextWindow: 32_768, maxTokens: 65_536 })]
    expect(carryKnownWindows([cleared!], next)[0]?.contextWindow).toBe(32_768)
  })
})

// issue #15：输出上限覆盖与窗口覆盖同一套「记原值 / 清除恢复」语义。
describe('withMaxTokensOverride', () => {
  const base = (): CodeArtsModelInfo => model('custom-model', { contextWindow: 1_016_000, maxTokens: 16_000 })

  it('records the declared limit and restores it on clear', () => {
    const [set] = withMaxTokensOverride([base()], 'CUSTOM-MODEL', 131_072)
    expect(set?.maxTokens).toBe(131_072)
    expect(set?.maxTokensDiscovered).toBe(16_000)
    const [cleared] = withMaxTokensOverride([set!], 'custom-model', null)
    expect(cleared?.maxTokens).toBe(16_000)
    expect(cleared?.maxTokensDiscovered).toBeUndefined()
  })

  it('keeps the declared limit when the override changes again', () => {
    const first = withMaxTokensOverride([base()], 'custom-model', 131_072)
    const [second] = withMaxTokensOverride(first, 'custom-model', 98_304)
    expect(second?.maxTokens).toBe(98_304)
    expect(second?.maxTokensDiscovered).toBe(16_000)
  })

  it('leaves models that are not mentioned untouched', () => {
    const other = model('GLM-5.2', { contextWindow: 128_000, maxTokens: 65_536 })
    const out = withMaxTokensOverride([base(), other], 'custom-model', 131_072)
    expect(out[1]).toBe(other)
  })
})

describe('backfillParams', () => {
  const params = [model('OpenPangu-2.0-Pro', { name: 'OpenPangu 2.0 Pro', contextWindow: 32_000, maxTokens: 4_000 })]

  it('never lets placeholder parameters beat discovered ones', () => {
    // 回归用例：表里的占位值曾靠「大小写更像注册名」压过上游真实值。
    const filled = backfillParams(
      [model('openpangu-2.0-pro', { name: 'OpenPangu-2.0-Pro', contextWindow: 524_288, maxTokens: 131_072 })],
      params,
    )
    expect(filled).toHaveLength(1)
    expect(filled[0]?.contextWindow).toBe(524_288)
    expect(filled[0]?.maxTokens).toBe(131_072)
  })

  it('fills zeroed fields but never adds a model discovery did not return', () => {
    const filled = backfillParams(
      [model('OpenPangu-2.0-Pro', { contextWindow: 524_288, maxTokens: 0, ratio: '0.7x', nightDiscount: true })],
      [...params, model('GLM-5.1', { contextWindow: 128_000, maxTokens: 8_000 })],
    )
    const pro = filled.find(m => m.id === 'OpenPangu-2.0-Pro')
    expect(pro?.maxTokens).toBe(4_000) // 发现没给 -> 参数表补
    expect(pro?.contextWindow).toBe(524_288) // 发现给了 -> 不被占位值覆盖
    expect(pro?.ratio).toBe('0.7x') // 倍率只来自发现，补参数时原样带过去
    expect(pro?.nightDiscount).toBe(true)
    // 表里有、上游没给：目录里就不该出现它（列表只反映上游现状，不做兜底）。
    expect(filled.map(m => m.id)).toEqual(['OpenPangu-2.0-Pro'])
  })

  // issue #9 的遗留项：backfill 补出来的值不能冒充「上游真给的」。
  it('keeps the upstream flag only on windows discovery actually provided', () => {
    const kept = backfillParams(
      [model('GLM-5.2', { contextWindow: 202_752, contextWindowKnown: true, maxTokens: 0 })],
      params,
    )
    expect(kept[0]?.contextWindow).toBe(202_752)
    expect(kept[0]?.contextWindowKnown).toBe(true)

    const filled = backfillParams([model('OpenPangu-2.0-Pro', { contextWindow: 0, maxTokens: 0 })], params)
    expect(filled[0]?.contextWindow).toBe(32_000)
    expect(filled[0]?.contextWindowKnown).toBeUndefined()
  })

  it('carries the selected raw record through parameter backfill', () => {
    const upstream = { model_desc: '旗舰', credit: [{ ratio_display: '0.18x' }] }
    const filled = backfillParams(
      [model('OpenPangu-2.0-Pro', { contextWindow: 0, maxTokens: 0, upstream, upstreamSource: 'agent' })],
      params,
    )
    expect(filled[0]?.upstream).toEqual(upstream)
    expect(filled[0]?.upstreamSource).toBe('agent')
  })
})

describe('isBenefitModel', () => {
  beforeEach(() => setDiscoveredBenefitModels([]))
  afterEach(() => setDiscoveredBenefitModels([]))

  // 没有任何静态兜底：没发现过就没有福利模型。猜错方向的代价不对称 ——
  // 漏带一次头是福利模型报 404（它本来就不可用），多带一次是把能用的积分模型
  // 推进一条不存在的渠道，直接 benefit not found。
  it('knows no benefit model until discovery says so', () => {
    expect(isBenefitModel('glm-5.3-flash')).toBe(false)
    expect(isBenefitModel('deepseek-v4-flash-0731')).toBe(false)
  })

  it('lets a successful discovery add and remove benefit routes', () => {
    setDiscoveredBenefitModels(['some-new-free-model', 'glm-5.3-flash'])
    expect(isBenefitModel('SOME-NEW-FREE-MODEL')).toBe(true)
    expect(isBenefitModel('glm-5.3-flash')).toBe(true)
    setDiscoveredBenefitModels(['some-new-free-model'])
    // 下一轮发现把它移出了福利名单（模型「转正」）—— 立刻不再带 maas_type 头。
    expect(isBenefitModel('glm-5.3-flash')).toBe(false)
    expect(discoveredBenefitModels()).toEqual(['some-new-free-model'])
  })
})

describe('福利权益缺失（benefit not found）', () => {
  afterEach(() => {
    vi.useRealTimers()
    clearBenefitBlocked()
  })

  it('按小写 id 记账，并且只记被点名的那个', () => {
    markBenefitBlocked('DeepSeek-V4.1-Flash')
    expect(isBenefitBlocked('deepseek-v4.1-flash')).toBe(true)
    expect(isBenefitBlocked('glm-5.2')).toBe(false)
    expect(benefitBlockedModels()).toEqual(['deepseek-v4.1-flash'])
  })

  it('过完当天就忘掉 —— 福利每天重发，昨天的失败不能留到今天', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 9, 21, 10, 0, 0))
    markBenefitBlocked('glm-5.3-flash')
    expect(isBenefitBlocked('glm-5.3-flash')).toBe(true)
    vi.setSystemTime(new Date(2026, 9, 22, 0, 5, 0))
    expect(isBenefitBlocked('glm-5.3-flash')).toBe(false)
    expect(benefitBlockedModels()).toEqual([])
  })

  it('手动刷新目录时清空，给用户一个不用等明天的出口', () => {
    markBenefitBlocked('glm-5.3-flash')
    clearBenefitBlocked()
    expect(isBenefitBlocked('glm-5.3-flash')).toBe(false)
  })
})

describe('modelUnavailableReason', () => {
  afterEach(() => {
    vi.useRealTimers()
    clearModelUnavailable()
  })

  it('按小写 id 记住上游给的原因，供卡片悬浮显示', () => {
    markModelUnavailable('DeepSeek-V4.1-Flash', '上游判定该模型当前不可用：InferHub.ModelArts.81003.401')
    expect(modelUnavailableReason('deepseek-v4.1-flash')).toContain('81003.401')
    expect(modelUnavailableReason('glm-5.2')).toBeUndefined()
  })

  it('过完当天就忘掉 —— 上游恢复后不必等重启', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 2, 10, 0, 0))
    markModelUnavailable('deepseek-v4.1-flash', '上游判定该模型当前不可用')
    expect(modelUnavailableReason('deepseek-v4.1-flash')).toBeDefined()
    vi.setSystemTime(new Date(2026, 10, 3, 0, 5, 0))
    expect(modelUnavailableReason('deepseek-v4.1-flash')).toBeUndefined()
  })
})

describe('stripModelSuffixes', () => {
  it('只剥尾巴：codebuddy 式「 · 倍率 · 标签」与旧格式', () => {
    expect(stripModelSuffixes('GLM-5.2 · x0.70')).toBe('GLM-5.2')
    expect(stripModelSuffixes('DeepSeek-V4-Flash · x0.00 · 福利')).toBe('DeepSeek-V4-Flash')
    expect(stripModelSuffixes('DeepSeek-V4-Flash · 限时免费')).toBe('DeepSeek-V4-Flash')
    expect(stripModelSuffixes('DeepSeek-V4-Flash (福利) · x0.00')).toBe('DeepSeek-V4-Flash')
    expect(stripModelSuffixes('DeepSeek-V4-Flash (免费)')).toBe('DeepSeek-V4-Flash')
    expect(stripModelSuffixes('GLM-5.3-Flash（福利）')).toBe('GLM-5.3-Flash')
    expect(stripModelSuffixes('GLM-5.2 (x0.7)')).toBe('GLM-5.2')
  })

  it('不动名字中间的同形文字', () => {
    expect(stripModelSuffixes('GLM-5.2')).toBe('GLM-5.2')
    expect(stripModelSuffixes('Foo (Bar)')).toBe('Foo (Bar)')
    expect(stripModelSuffixes('Foo (福利) Bar')).toBe('Foo (福利) Bar')
    expect(stripModelSuffixes('Foo · x0.5 Bar')).toBe('Foo · x0.5 Bar')
  })
})

describe('creditRatioLabel', () => {
  it('普通模型固定两位小数，福利恒为 x0.00', () => {
    expect(creditRatioLabel('0.18x', false)).toBe('x0.18')
    expect(creditRatioLabel('0.7x', false)).toBe('x0.70')
    expect(creditRatioLabel('0.79x', false)).toBe('x0.79')
    expect(creditRatioLabel('0.18x', true)).toBe('x0.00')
    expect(creditRatioLabel(undefined, true)).toBe('x0.00')
  })

  it('没有倍率就不显示，畸形值也不硬编', () => {
    expect(creditRatioLabel(undefined, false)).toBeUndefined()
    expect(creditRatioLabel('', false)).toBeUndefined()
    expect(creditRatioLabel('free', false)).toBeUndefined()
  })
})

describe('modelDisplayName', () => {
  it('照 codebuddy 的「Name · 倍率 · 标签」顺序，福利标签在后，重复调用不叠加', () => {
    expect(modelDisplayName('DeepSeek-V4-Flash (免费)', true, '0.18x')).toBe('DeepSeek-V4-Flash · x0.00 · 福利')
    expect(modelDisplayName('DeepSeek-V4-Flash · x0.00 · 福利', true)).toBe('DeepSeek-V4-Flash · x0.00 · 福利')
    expect(modelDisplayName('GLM-5.2', false, '0.7x')).toBe('GLM-5.2 · x0.70')
    expect(modelDisplayName('GLM-5.2 · x0.70', false, '0.7x')).toBe('GLM-5.2 · x0.70')
  })

  it('没有倍率的模型（上游无 credit）保持原名', () => {
    expect(modelDisplayName('Qwen3-VL-235B', false)).toBe('Qwen3-VL-235B')
    expect(modelDisplayName('Qwen3-VL-235B · x0.70', false)).toBe('Qwen3-VL-235B')
  })
})

describe('maxTokensCeilingFor', () => {
  it('keeps the measured per-model ceiling instead of the advertised one', () => {
    expect(maxTokensCeilingFor('deepseek-v4-flash-0731')).toBe(65_536)
    // 2026-09-30 实测 131072 可用，2026-10-10 复测已被网关拒（InferHub.001001005.400）。
    expect(maxTokensCeilingFor('GLM-5.2')).toBe(65_536)
  })

  it('falls back to the conservative global ceiling for unmeasured models', () => {
    expect(maxTokensCeilingFor('openpangu-2.0-pro')).toBe(MAX_TOKENS_CEILING)
  })
})

describe('thinkingFields', () => {
  // pi-ai 把「没写」当支持：只报 high/max 的模型必须把其余档位钉成 null，
  // 否则选择器里会冒出 Off/Minimal/Low/Medium。
  it('offers only the declared levels and pins the rest to null', () => {
    const fields = thinkingFields(['high', 'max'])
    expect(fields.reasoning).toBe(true)
    expect(fields.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: 'high',
      xhigh: null,
      max: 'max',
    })
  })

  it('stays a plain chat model without a usable strength', () => {
    expect(thinkingFields(undefined)).toEqual({ reasoning: false })
    expect(thinkingFields([])).toEqual({ reasoning: false })
    // 不认识的档位名不能编成推理能力，否则会发出上游不认的 reasoning_effort。
    expect(thinkingFields(['ultra'])).toEqual({ reasoning: false })
    expect(thinkingFields(['off'])).toEqual({ reasoning: false })
  })
})

/** 三路响应都按 2026-09-30 实测形状裁剪。 */
const BUILTIN_BODY = JSON.stringify({
  count: 4,
  builtinModels: [
    {
      model_id: 'GLM-5.2',
      model_name: 'GLM-5.2',
      enable: true,
      display_enabled: true,
      supports_images: false,
      // 实测默认时段与低峰时段各一条；展示只取 default。
      credit: [
        { ratio: 0.7, ratio_display: '0.7x', time_slot_id: 'default' },
        { ratio: 0.35, ratio_display: '0.35x', time_slot_id: 'off_peak' },
      ],
    },
    { model_id: 'glm-5.2-sft-harmony', model_name: 'GLM-5.2-ArkTS-SPARK', enable: true, shows_images: false },
    { model_id: 'Qwen3-VL-235B', model_name: 'Qwen3-VL-235B', enable: true, supports_images: true },
    { model_id: 'retired-model', model_name: 'Retired', enable: false },
  ],
})

const BENEFIT_BODY = JSON.stringify({
  error_code: '0000',
  error_msg: 'success',
  result: {
    base_url: 'https://opengw.developer.huaweicloud.com/v2',
    models: [
      {
        context_window: 1_048_576,
        max_tokens: 393_216,
        model_id: 'deepseek-v4-flash-0731',
        model_name: 'DeepSeek-V4-Flash (免费)',
        sort: 10,
        credit: [
          { ratio: 0.18, ratio_display: '0.18x', time_slot_id: 'default' },
          { ratio: 0.09, ratio_display: '0.09x', time_slot_id: 'off_peak' },
        ],
      },
      { context_window: 1_048_576, max_tokens: 131_072, model_id: 'glm-5.3-flash', model_name: 'glm-5.3-flash', sort: 20 },
    ],
  },
})

const AGENT_LIST_BODY = JSON.stringify({
  total: 2,
  agents: [
    { agent_id: 'aaa', agent_name: 'CodeAgent', show_in_ide: true, is_primary_agent: true, alias: { alias_zh_cn: '智能体' } },
    { agent_id: 'bbb', agent_name: 'OtherAgent', is_primary_agent: true, alias: { alias_zh_cn: '别的' } },
  ],
})

const AGENT_DETAIL_BODY = JSON.stringify({
  agent_id: 'aaa',
  gpts: {
    models: [
      {
        model_alias: 'GLM-5.2',
        model_name: 'GLM-5.2',
        model_parameters: { model_id: 'GLM-5.2', context_window: 202_752, max_tokens: 131_072 },
        // 顺序故意颠倒：展示取 default，不能按数组第一条。
        credit: [
          { ratio: 0.35, ratio_display: '0.35x', time_slot_id: 'off_peak' },
          { ratio: 0.7, ratio_display: '0.7x', time_slot_id: 'default' },
        ],
      },
      {
        // 实测：model_name 是显示名，注册名在 params.model_id —— 取错会多出假模型。
        model_alias: 'glm-5.2-sft-harmony',
        model_name: 'GLM-5.2-ArkTS-SPARK',
        model_parameters: { model_id: 'glm-5.2-sft-harmony', context_window: 202_752, max_tokens: 131_072 },
        credit: [{ ratio: 0.7, ratio_display: '0.7x', time_slot_id: 'default' }],
      },
    ],
  },
})

// 26.10.0 的思考档位：只有 GLM 系报了 high/max，其余空 strengths。
const THINKING_BODY = JSON.stringify({
  variants: {
    'GLM-5.2': { strengths: ['high', 'max'], default_strength: 'high' },
    'glm-5.2-sft-harmony': { strengths: ['high'], default_strength: 'high' },
    'Qwen3-VL-235B': { strengths: [] },
  },
})

const credential = {
  token: 'sts-token',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret',
  securityToken: 'sts-token',
}

function stubFetch(handlers: Record<string, () => Response>): void {
  vi.stubGlobal('fetch', async (input: Request | string | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    for (const [fragment, handler] of Object.entries(handlers)) {
      if (url.includes(fragment)) return handler()
    }
    return new Response('{"error_msg":"not found","error_code":"APIG.0101"}', { status: 404 })
  })
}

const json = (body: string): Response => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })

describe('fetchModels', () => {
  beforeEach(() => {
    setDiscoveredBenefitModels([])
    resetLearnedContextWindows()
    resetTokenCeilings()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    setDiscoveredBenefitModels([])
    resetLearnedContextWindows()
    resetTokenCeilings()
  })

  it('merges the three sources and clamps max_tokens to the measured ceiling', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => json(THINKING_BODY),
    })

    const result = await fetchModels(credential)
    expect([...result.sources].sort()).toEqual(['agent', 'benefit', 'builtin'])
    expect(result.errors).toEqual([])

    const byId = new Map(result.models.map(m => [m.id, m]))
    // 福利网关标称 393216，实测上限 65536：必须钳住，否则每个请求都 400。
    expect(byId.get('deepseek-v4-flash-0731')?.maxTokens).toBe(65_536)
    // GLM-5.2 的实测上限同样要钳住：上游 2026-10-10 起拒 131072。
    expect(byId.get('GLM-5.2')?.maxTokens).toBe(65_536)
    expect(byId.get('GLM-5.2')?.contextWindow).toBe(202_752)
    // 上游真给过的窗口才可以当规格展示。
    expect(byId.get('GLM-5.2')?.contextWindowKnown).toBe(true)
    // issue #9 的遗留项：Qwen3-VL 只有内置来源、没带 context_window。守卫仍拿参数表的
    // 128K 兜底（宁可保守），但这一列不能印成上游规格。
    expect(byId.get('Qwen3-VL-235B')?.contextWindow).toBe(128_000)
    expect(byId.get('Qwen3-VL-235B')?.contextWindowKnown).toBeUndefined()
    // 倍率取默认时段；内置 / agent 两路都给的模型合并后不能丢。
    expect(byId.get('GLM-5.2')?.ratio).toBe('0.7x')
    expect(byId.get('GLM-5.2')?.nightDiscount).toBe(true)
    expect(byId.get('glm-5.2-sft-harmony')?.ratio).toBe('0.7x')
    expect(byId.get('glm-5.2-sft-harmony')?.nightDiscount).toBeUndefined()
    expect(byId.get('deepseek-v4-flash-0731')?.ratio).toBe('0.18x')
    expect(byId.get('deepseek-v4-flash-0731')?.nightDiscount).toBe(true)
    // 上游没有 credit 的模型：不编造倍率，界面上就不显示。
    expect(byId.get('Qwen3-VL-235B')?.ratio).toBeUndefined()
    // 显示名不等于注册名时，注册名当 id（否则会多出一个选不得的假模型）。
    expect(byId.has('glm-5.2-sft-harmony')).toBe(true)
    expect(byId.get('glm-5.2-sft-harmony')?.name).toBe('GLM-5.2-ArkTS-SPARK')
    expect(byId.has('GLM-5.2-ArkTS-SPARK')).toBe(false)
    // enable=false 的内置模型不进目录。
    expect(byId.has('retired-model')).toBe(false)
    // 参数表里有 GLM-5.1，但这次三路都没返回它 —— 目录里就不该出现（不做兜底）。
    expect(byId.has('GLM-5.1')).toBe(false)
    expect(result.models.every(m => m.maxTokens > 0 && m.contextWindow > 0)).toBe(true)
    // 思考档位按上游清单挂上；声明了空清单的不带。
    expect(byId.get('GLM-5.2')?.thinking).toEqual({ strengths: ['high', 'max'], default: 'high' })
    expect(byId.get('glm-5.2-sft-harmony')?.thinking?.strengths).toEqual(['high'])
    expect(byId.get('Qwen3-VL-235B')?.thinking).toBeUndefined()
  })

  it('keeps the complete builtin raw record through discovery and backfill', async () => {
    const builtin = {
      model_id: 'GLM-5.2',
      model_name: 'GLM-5.2',
      model_desc: '最新旗舰模型',
      model_mode: 'fastmode',
      model_category: '文本生成',
      model_sku: 'sku-1',
      provider: 'glm',
      channel_source: 'builtin',
      enable: true,
      display_enabled: true,
      supports_images: true,
      context_window: 202_752,
      max_tokens: 65_536,
      credit: [{ time_slot_id: 'default', ratio_display: '0.18x' }],
      time_slots: [{ id: 'default' }],
      intervals: [{ start: 0, end: 24 }],
    }
    stubFetch({
      '/v1/model/builtin': () => json(JSON.stringify({
        count: 2,
        builtinModels: [builtin, { model_id: 'hidden', enable: true, display_enabled: false }],
      })),
      '/api/v1/gateway/config': () => json('{"error_code":"0000","result":{"models":[]}}'),
      '/v1/agent-center/agents/useragents': () => new Response('none', { status: 404 }),
      '/v1/model/thinking-variants': () => json('{"variants":{}}'),
    })

    const result = await fetchModels(credential)
    const discovered = result.models.find(item => item.id === 'GLM-5.2')
    expect(discovered?.upstream).toEqual(builtin)
    expect(discovered?.upstreamSource).toBe('builtin')
    expect(result.models.some(item => item.id === 'hidden')).toBe(false)
  })

  it('does not invent GLM-5.4 capabilities or OR an explicit supports_images false into true', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(JSON.stringify({
        count: 1,
        builtinModels: [{
          model_id: 'glm-5.4',
          model_name: 'GLM-5.4',
          enable: true,
          display_enabled: true,
          supports_images: false,
        }],
      })),
      '/api/v1/gateway/config': () => json('{"error_code":"0000","result":{"models":[]}}'),
      '/v1/agent-center/agents/useragents': () => new Response('none', { status: 404 }),
      '/v1/model/thinking-variants': () => json('{"variants":{}}'),
    })

    const result = await fetchModels(credential)
    const glm = result.models.find(item => item.id === 'glm-5.4')
    expect(glm?.supportsImages).toBe(false)
    expect(glm?.contextWindow).toBe(32_768)
    expect(glm?.contextWindowKnown).toBeUndefined()
    expect(glm?.maxTokens).toBe(8_000)
    expect(FALLBACK_CODEARTS_MODELS.some(item => item.id.toLowerCase() === 'glm-5.4')).toBe(false)
  })

  // issue #11：企业专业版的自定义模型把输出上限放在 output_context_window，
  // model_parameters.max_tokens 留 0。只读 max_tokens 会落到 8000 兜底。
  it('falls back to output_context_window when max_tokens is 0', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () =>
        json(
          JSON.stringify({
            agent_id: 'aaa',
            gpts: {
              models: [
                {
                  model_name: 'glm-5.3-1m-自定义模型',
                  model_parameters: {
                    model_id: '3ac4ab8e6f31425199088bbcf4c09a06',
                    context_window: 1_016_000,
                    input_context_window: 1_000_000,
                    output_context_window: 16_000,
                    max_tokens: 0,
                  },
                },
                {
                  model_name: 'glm-5.2-自定义模型',
                  model_parameters: {
                    model_id: 'ae0fa0ec00000000000000000000abcd',
                    context_window: 1_100_000,
                    input_context_window: 1_000_000,
                    output_context_window: 100_000,
                    max_tokens: 0,
                  },
                },
              ],
            },
          }),
        ),
      '/v1/model/thinking-variants': () => json('{"variants":{}}'),
    })

    const result = await fetchModels(credential)
    const byId = new Map(result.models.map(m => [m.id, m]))
    expect(byId.get('3ac4ab8e6f31425199088bbcf4c09a06')?.maxTokens).toBe(16_000)
    expect(byId.get('3ac4ab8e6f31425199088bbcf4c09a06')?.contextWindow).toBe(1_016_000)
    // 声明 100000 超过实测上限，仍要钳住。
    expect(byId.get('ae0fa0ec00000000000000000000abcd')?.maxTokens).toBe(65_536)
  })

  // issue #15：覆盖值直接当天花板 —— 越过 65536 的全局墙，目录保留声明值供回退。
  it('lets a maxTokens override win over the declared value and the global cap', async () => {
    setMaxTokenOverrides({ '3ac4ab8e6f31425199088bbcf4c09a06': 131_072 })
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () =>
        json(
          JSON.stringify({
            agent_id: 'aaa',
            gpts: {
              models: [
                {
                  model_name: 'glm-5.3-1m-自定义模型',
                  model_parameters: {
                    model_id: '3ac4ab8e6f31425199088bbcf4c09a06',
                    context_window: 1_016_000,
                    input_context_window: 1_000_000,
                    output_context_window: 16_000,
                    max_tokens: 0,
                  },
                },
              ],
            },
          }),
        ),
      '/v1/model/thinking-variants': () => json('{"variants":{}}'),
    })

    const result = await fetchModels(credential)
    const target = result.models.find(m => m.id === '3ac4ab8e6f31425199088bbcf4c09a06')
    expect(target?.maxTokens).toBe(131_072)
    // 声明值 16K 留着：卡片「跟随上游」要回到它。
    expect(target?.maxTokensDiscovered).toBe(16_000)
  })

  // 企业租户（#11 那类用户）的第三方模型清单：先租户设置门禁，再拉清单。
  it('merges the third-party model list when the tenant enables it', async () => {
    const thirdParty = {
      // 官方清单的常见形状：参数挂在 model_parameters 下。
      model_name: 'kimi-k2.6-256k-企业自定义模型',
      model_desc: '企业租户原文',
      provider: 'enterprise-vendor',
      model_parameters: {
        model_id: '6237543e00000000000000000000abcd',
        context_window: 216_000,
        input_context_window: 200_000,
        output_context_window: 16_000,
        max_tokens: 0,
      },
    }
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/llm/tenant/settings': () => json(JSON.stringify({ third_party_model_enabled: true })),
      '/v1/third-party-model/model/list': () =>
        json(
          JSON.stringify({
            total: 2,
            list: [
              thirdParty,
              {
                // 也兼容参数摊平在顶层，且缺 context_window 时靠参数表兜底。
                model_id: 'flat-model',
                model_name: 'flat-model',
                max_tokens: 4_000,
              },
            ],
          }),
        ),
      '/v1/model/thinking-variants': () => json('{"variants":{}}'),
    })

    const result = await fetchModels(credential)
    expect(result.sources).toContain('thirdparty')
    const byId = new Map(result.models.map(m => [m.id, m]))
    expect(byId.get('6237543e00000000000000000000abcd')?.maxTokens).toBe(16_000)
    expect(byId.get('6237543e00000000000000000000abcd')?.contextWindow).toBe(216_000)
    expect(byId.get('6237543e00000000000000000000abcd')?.contextWindowKnown).toBe(true)
    expect(byId.get('6237543e00000000000000000000abcd')?.upstream).toEqual(thirdParty)
    expect(byId.get('6237543e00000000000000000000abcd')?.upstreamSource).toBe('thirdparty')
    expect(byId.get('flat-model')?.maxTokens).toBe(4_000)
  })

  it('skips the third-party model list for tenants that do not enable it', async () => {
    const calls: string[] = []
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/llm/tenant/settings': () => json(JSON.stringify({ third_party_model_enabled: false })),
      '/v1/third-party-model/model/list': () => {
        calls.push('list')
        return json(JSON.stringify({ total: 0, list: [] }))
      },
      '/v1/model/thinking-variants': () => json('{"variants":{}}'),
    })

    const result = await fetchModels(credential)
    expect(calls).toEqual([])
    // 普通账号这两条接口本来就不该出现，不能算来源、也不能记错误。
    expect(result.sources).not.toContain('thirdparty')
    expect(result.errors).toEqual([])
  })

  it('keeps discovering other sources when an enabled tenant list fails', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/llm/tenant/settings': () => json(JSON.stringify({ third_party_model_enabled: true })),
      '/v1/third-party-model/model/list': () => new Response('boom', { status: 500 }),
      '/v1/model/thinking-variants': () => json('{"variants":{}}'),
    })

    const result = await fetchModels(credential)
    expect(result.sources).toEqual(expect.arrayContaining(['builtin', 'benefit', 'agent']))
    expect(result.errors.some(e => e.source === 'thirdparty')).toBe(true)
    expect(result.models.some(m => m.id === 'GLM-5.2')).toBe(true)
  })

  // issue #9：目录给的 1M 是标称值，免费档实际窗口小得多。用户配置必须能压过发现值，
  // 且 id 大小写不敏感 —— 上游注册名是大小写混排的，用户不会照着抄。
  it('applies per-model contextWindow overrides over the discovered value', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => json(THINKING_BODY),
    })

    const result = await fetchModels(credential, undefined, { 'glm-5.2': 100_000 })
    const glm = result.models.find(m => m.id === 'GLM-5.2')
    expect(glm?.contextWindow).toBe(100_000)
    expect(glm?.contextWindowKnown).toBe(true)
    expect(glm?.contextWindowDiscovered).toBe(202_752)
  })

  // 覆盖值可以展示（是我们自己确认的），但「上游标称值」不能拿参数表的兜底数来顶。
  it('does not present the fallback table value as the upstream nominal window', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => json(THINKING_BODY),
    })

    const result = await fetchModels(credential, undefined, { 'qwen3-vl-235b': 100_000 })
    const qwen = result.models.find(m => m.id === 'Qwen3-VL-235B')
    expect(qwen?.contextWindow).toBe(100_000)
    expect(qwen?.contextWindowKnown).toBe(true)
    // 上游没给过窗口 -> 没有「标称值」可还原，卡片不该显示「跟随上游 128K」。
    expect(qwen?.contextWindowDiscovered).toBeUndefined()
  })

  // 学到的上界来自实测（max_tokens 到地板仍被拒），它必须继续压在覆盖值/发现值之下，
  // 而且只能收紧不能放宽。
  it('clamps the discovered value by the learned upper bound', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => json(THINKING_BODY),
    })

    learnContextWindow('GLM-5.2', 90_000)
    // 更大的估算不能把上界抬高。
    learnContextWindow('GLM-5.2', 120_000)
    expect(learnedContextWindowFor('GLM-5.2')).toBe(90_000)

    const result = await fetchModels(credential, undefined, { 'GLM-5.2': 100_000 })
    expect(result.models.find(m => m.id === 'GLM-5.2')?.contextWindow).toBe(90_000)
  })

  it('ignores non-positive / non-finite overrides instead of freezing every request', () => {
    expect(contextWindowOverrideFor({ 'GLM-5.2': 0 }, 'glm-5.2')).toBeUndefined()
    expect(contextWindowOverrideFor({ 'GLM-5.2': Number.NaN }, 'GLM-5.2')).toBeUndefined()
    expect(contextWindowOverrideFor({ 'GLM-5.2': Number.POSITIVE_INFINITY }, 'GLM-5.2')).toBeUndefined()
    expect(contextWindowOverrideFor({ 'GLM-5.2': 49_152.9 }, 'GLM-5.2')).toBe(49_152)
    expect(contextWindowOverrideFor(undefined, 'GLM-5.2')).toBeUndefined()
  })

  it('keeps working when a source fails (benefit gateway down)', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/api/v1/gateway/config': () => new Response('{"error_code":"0500"}', { status: 500 }),
      '/v1/model/thinking-variants': () => json(THINKING_BODY),
    })

    const result = await fetchModels(credential)
    expect([...result.sources].sort()).toEqual(['agent', 'builtin'])
    expect(result.errors.map(e => e.source)).toEqual(['benefit'])
    expect(result.models.map(m => m.id)).toContain('GLM-5.2')
  })

  // 思考档位只是增强：这一路挂了不能把目录一起带走。
  it('keeps the catalog when only thinking-variants fails', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => new Response('nope', { status: 500 }),
    })

    const result = await fetchModels(credential)
    expect(result.errors.map(e => e.source)).toEqual(['thinking'])
    const glm = result.models.find(m => m.id === 'GLM-5.2')
    expect(glm).toBeDefined()
    expect(glm?.thinking).toBeUndefined()
  })

  it('reports an error when every source rejects the request', async () => {
    stubFetch({
      '/v1/model/builtin': () => new Response('nope', { status: 403 }),
      '/api/v1/gateway/config': () => new Response('nope', { status: 403 }),
      '/v1/agent-center/agents/useragents': () => new Response('nope', { status: 403 }),
    })

    await expect(fetchModels(credential)).rejects.toThrow(/every source/)
  })
})

describe('refreshCatalog 的显示名', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    setDiscoveredBenefitModels([])
  })

  function oneAccountStore() {
    return {
      ids: async () => ['acct'],
      modelSnapshotScope: async () => ['acct'],
      pausedIds: async () => [],
      pinnedIds: async () => [],
      list: async () => [{ id: 'acct', label: 'acct' }],
      resolve: async () => credential,
    } as never
  }

  // 宿主的模型下拉只渲染文字，插不进 Tag —— 「 · x0.70 · 福利」这些尾巴就是
  // 那里唯一能看见福利与倍率的地方。上游把福利叫「免费」，统一成我们的措辞。
  it('名字带福利与倍率尾巴，没 credit 的不硬编', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => json(THINKING_BODY),
    })
    const catalog = new CodeArtsCatalog()
    await refreshCatalog(oneAccountStore(), catalog)
    const byId = new Map(catalog.current().map(m => [m.id, m]))
    // 福利模型不带上游残留的 0.18x，倍率强制成 x0.00；标签照 codebuddy 放在最后。
    expect(byId.get('deepseek-v4-flash-0731')?.name).toBe('DeepSeek-V4-Flash · x0.00 · 福利')
    expect(byId.get('glm-5.3-flash')?.name).toBe('glm-5.3-flash · x0.00 · 福利')
    expect(byId.get('GLM-5.2')?.name).toBe('GLM-5.2 · x0.70')
    expect(byId.get('GLM-5.2')?.nightDiscount).toBe(true)
    expect(byId.get('glm-5.2-sft-harmony')?.name).toBe('GLM-5.2-ArkTS-SPARK · x0.70')
    // 上游没给 credit 的保持原名，不硬编 x1.00。
    expect(byId.get('Qwen3-VL-235B')?.name).toBe('Qwen3-VL-235B')
  })

  // issue #12：第二轮某路失败，模型只会从别的路「成功但不完整」地回来（不带窗口，
  // 由参数表补 128000）。上一轮确认过的 202752 不能就此被抹掉。
  it('第二轮缺窗口时沿用上一轮的已知窗口', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => json(THINKING_BODY),
    })
    const catalog = new CodeArtsCatalog()
    await refreshCatalog(oneAccountStore(), catalog)
    expect(catalog.current().find(m => m.id === 'GLM-5.2')?.contextWindow).toBe(202_752)

    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => new Response('nope', { status: 500 }),
      '/v1/model/thinking-variants': () => new Response('nope', { status: 500 }),
    })
    const outcome = await refreshCatalog(oneAccountStore(), catalog)
    // 这一轮仍算「成功」—— 失败的是其中一路，不是整轮。
    expect(outcome?.anySucceeded).toBe(true)
    const glm = catalog.current().find(m => m.id === 'GLM-5.2')
    expect(glm?.contextWindow).toBe(202_752)
    expect(glm?.contextWindowKnown).toBe(true)
    expect(glm?.thinking).toEqual({ strengths: ['high', 'max'], default: 'high' })
  })

  it('thinking-variants 成功返回空档位时允许清除旧值', async () => {
    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => json(THINKING_BODY),
    })
    const catalog = new CodeArtsCatalog()
    await refreshCatalog(oneAccountStore(), catalog)
    expect(catalog.current().find(m => m.id === 'GLM-5.2')?.thinking).toBeDefined()

    stubFetch({
      '/v1/model/builtin': () => json(BUILTIN_BODY),
      '/api/v1/gateway/config': () => json(BENEFIT_BODY),
      '/v1/agent-center/agents/useragents': () => json(AGENT_LIST_BODY),
      '/v1/agent-center/agents/detail': () => json(AGENT_DETAIL_BODY),
      '/v1/model/thinking-variants': () => json('{"variants":{}}'),
    })
    await refreshCatalog(oneAccountStore(), catalog)
    expect(catalog.current().find(m => m.id === 'GLM-5.2')?.thinking).toBeUndefined()
  })
})
