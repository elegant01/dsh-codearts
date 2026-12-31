import { afterEach, describe, expect, it } from 'vitest'
import {
  filterEnabledModels,
  isBenefitModel,
  setDiscoveredBenefitModels,
  FALLBACK_CODEARTS_MODELS,
} from '../src/catalog.ts'
import {
  canonicalModel,
  degradeTokenCeiling,
  estimatePromptTokens,
  estimateTokens,
  isContextOverflowText,
  isTpmLimit,
  learnContextWindow,
  learnedContextWindowFor,
  maxTokensCeilingFor,
  prepareChatBody,
  rateLimitFrame,
  resetLearnedContextWindows,
  resetTokenCeilings,
  setMaxTokenOverride,
  setMaxTokenOverrides,
  SNAP_HOST,
  MAX_TOKENS_CEILING,
  upstreamErrorMessage,
} from '../src/upstream.ts'
import { REQUEST_IMAGE_BUDGETS, resolveCodeArtsRetryPolicy } from '../src/adapter.ts'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'

describe('canonicalModel', () => {
  it('maps the friendly alias to the upstream-registered spelling', () => {
    expect(canonicalModel('deepseek-v4-flash')).toBe('deepseek-v4-flash-0731')
    expect(canonicalModel('deepseek-v4-pro')).toBe('deepseek-v4-pro-0813')
  })

  it('is case-insensitive on the key but preserves the mapped casing', () => {
    expect(canonicalModel('GLM-5.2')).toBe('GLM-5.2')
    expect(canonicalModel('glm-5.1')).toBe('GLM-5.1')
    expect(canonicalModel('glm-5.4')).toBe('GLM-5.4')
  })

  it('passes unknown ids through untouched (route errors surface upstream)', () => {
    expect(canonicalModel('some-new-model')).toBe('some-new-model')
  })
})

describe('isBenefitModel', () => {
  afterEach(() => setDiscoveredBenefitModels([]))

  // 名单只来自 gateway/config 的发现结果，没有静态种子：没发现过就不是福利模型。
  it('is empty until discovery confirms, and matches case-insensitively after', () => {
    expect(isBenefitModel('glm-5.3-flash')).toBe(false)
    expect(isBenefitModel('GLM-5.2')).toBe(false)
    setDiscoveredBenefitModels(['glm-5.3-flash'])
    expect(isBenefitModel('GLM-5.3-Flash')).toBe(true)
    expect(isBenefitModel('GLM-5.2')).toBe(false)
  })
})

describe('filterEnabledModels', () => {
  const models = FALLBACK_CODEARTS_MODELS

  it('serves everything when the allowlist is absent or empty', () => {
    expect(filterEnabledModels(models, undefined)).toEqual(models)
    expect(filterEnabledModels(models, [])).toEqual(models)
  })

  it('narrows to the allowlist when it matches something', () => {
    const kept = filterEnabledModels(models, ['GLM-5.2'])
    expect(kept.map(m => m.id)).toEqual(['GLM-5.2'])
  })

  it('falls back to everything when the allowlist matches nothing', () => {
    expect(filterEnabledModels(models, ['nope'])).toEqual(models)
  })
})

describe('prepareChatBody', () => {
  it('canonicalises the model and injects the CodeArts-specific fields', () => {
    const { url, body, model } = prepareChatBody(JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] }))
    expect(url).toBe(`${SNAP_HOST}/api/v2/chat/completions`)
    expect(model).toBe('deepseek-v4-flash-0731')
    const parsed = JSON.parse(body)
    expect(parsed.model).toBe('deepseek-v4-flash-0731')
    expect(parsed.stream).toBe(true)
    expect(parsed.tool_stream).toBe(true)
    expect(parsed.chat_id).toMatch(/^[0-9a-f]{32}$/)
    expect(parsed.prompt_cache_key).toBe(parsed.chat_id)
    expect(parsed.messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('rewrites the OpenAI "developer" role to system — 华为网关只认四种 role', () => {
    const { body } = prepareChatBody(JSON.stringify({
      model: 'GLM-5.2',
      messages: [
        { role: 'developer', content: '系统提示' },
        { role: 'user', content: 'hi' },
      ],
    }))
    const parsed = JSON.parse(body)
    expect(parsed.messages).toEqual([
      { role: 'system', content: '系统提示' },
      { role: 'user', content: 'hi' },
    ])
  })

  it('passes malformed input through so the upstream can report the error', () => {    const raw = '{not json'
    const { body, model } = prepareChatBody(raw)
    expect(body).toBe(raw)
    expect(model).toBe('')
  })

  it('normalizes OpenAI-only fields and keeps include_usage for real usage frames', () => {
    const { body } = prepareChatBody(JSON.stringify({
      model: 'GLM-4.7',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: false },
      store: false,
      max_completion_tokens: 8000,
      logprobs: true,
      top_logprobs: 2,
      tools: [{
        type: 'function',
        function: { name: 'read', description: 'd', parameters: { type: 'object' }, strict: false },
      }],
      prompt_cache_key: 'from-client',
    }))
    const parsed = JSON.parse(body)
    // include_usage 被强制为 true(上游只在此时回真实 usage,DSH 底部用量药丸依赖它)
    expect(parsed.stream_options).toEqual({ include_usage: true })
    expect(parsed.store).toBeUndefined()
    expect(parsed.logprobs).toBeUndefined()
    expect(parsed.top_logprobs).toBeUndefined()
    expect(parsed.tools[0].function.strict).toBeUndefined()
    // max_completion_tokens 被翻译成华为认识的 max_tokens
    expect(parsed.max_tokens).toBe(8000)
    expect(parsed.max_completion_tokens).toBeUndefined()
    // 客户端伪造的 prompt_cache_key 被替换成注入的 chat_id
    expect(parsed.prompt_cache_key).toBe(parsed.chat_id)
  })

  it('injects stream_options.include_usage when the client did not send it', () => {
    const { body } = prepareChatBody(JSON.stringify({
      model: 'GLM-4.7',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(JSON.parse(body).stream_options).toEqual({ include_usage: true })
  })

  it('keeps standard OpenAI fields the gateway accepts', () => {
    const { body } = prepareChatBody(JSON.stringify({
      model: 'GLM-4.7',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.7,
      top_p: 0.9,
      max_tokens: 512,
      stop: ['\n'],
      tool_choice: 'auto',
    }))
    const parsed = JSON.parse(body)
    expect(parsed.temperature).toBe(0.7)
    expect(parsed.top_p).toBe(0.9)
    expect(parsed.max_tokens).toBe(512)
    expect(parsed.stop).toEqual(['\n'])
    expect(parsed.tool_choice).toBe('auto')
  })

  // DSH 的思考档位由 pi-ai 发成顶层 reasoning_effort；网关按官方内核的写法接受它。
  it('forwards the reasoning effort pi-ai sends for thinking models', () => {
    const { body } = prepareChatBody(JSON.stringify({
      model: 'GLM-5.2',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'max',
    }))
    expect(JSON.parse(body).reasoning_effort).toBe('max')
  })

  it('clamps max_tokens to the upstream ceiling (InferHub.001001005.400 beyond it)', () => {
    const { body } = prepareChatBody(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 384_000,
    }))
    const parsed = JSON.parse(body)
    expect(parsed.max_tokens).toBe(MAX_TOKENS_CEILING)
    // 恰好等于上限的值不应被改动
    const { body: atLimit } = prepareChatBody(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: MAX_TOKENS_CEILING,
    }))
    expect(JSON.parse(atLimit).max_tokens).toBe(MAX_TOKENS_CEILING)
  })

  // 上游的 max_tokens 上限由服务端控制、会漂：GLM-5.2 在 2026-09-30 实测 131072 可用，
  // 2026-10-10 复测同一个值已被流内 InferHub.001001005.400 拒掉。目录里留着过期的
  // 实测值不会有任何报错，只会让该模型每一轮都失败，所以这条钉死在当前可用值上。
  it('clamps GLM-5.2 below the ceiling the gateway retired', () => {
    const { body } = prepareChatBody(JSON.stringify({
      model: 'GLM-5.2',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 131_072,
    }))
    expect(JSON.parse(body).max_tokens).toBe(65_536)
  })
})

describe('conversation-scoped chat_id', () => {
  const bodyWith = (messages: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> =>
    JSON.parse(prepareChatBody(JSON.stringify({ model: 'GLM-5.2', messages, ...extra })).body)
  const chatIdOf = (messages: unknown[], extra?: Record<string, unknown>): string =>
    bodyWith(messages, extra).chat_id as string

  it('is 32 lowercase hex, as the upstream requires', () => {
    expect(chatIdOf([{ role: 'user', content: 'hi' }])).toMatch(/^[0-9a-f]{32}$/)
  })

  // The point of the whole scheme. A conversation's later turns carry more
  // history, but the first user message is unchanged — so they must land on the
  // same chat_id. Minting a fresh id per request opens a new upstream session
  // every turn, and the concurrency cap is reached after a few turns.
  it('stays the same as the conversation history grows', () => {
    const first = [{ role: 'user', content: '写一个快排' }]
    const later = [
      ...first,
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '改成降序' },
      { role: 'assistant', content: '改好了' },
      { role: 'user', content: '再加个测试' },
    ]
    expect(chatIdOf(later)).toBe(chatIdOf(first))
  })

  it('differs between conversations that open differently', () => {
    expect(chatIdOf([{ role: 'user', content: '问题 A' }]))
      .not.toBe(chatIdOf([{ role: 'user', content: '问题 B' }]))
  })

  it('anchors on the first user message, ignoring a leading system message', () => {
    const withSystem = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '同一个开场' },
    ]
    expect(chatIdOf(withSystem)).toBe(chatIdOf([{ role: 'user', content: '同一个开场' }]))
  })

  // Session-title generation and the real agent request can carry the same
  // opening user message; without this they collide on one upstream session.
  it('separates a tool-carrying request from the same one without tools', () => {
    const messages = [{ role: 'user', content: '同一个开场' }]
    const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
    expect(chatIdOf(messages, { tools })).not.toBe(chatIdOf(messages))
  })

  it('honours an explicit conversation_id from the client', () => {
    const explicit = 'a'.repeat(32)
    expect(chatIdOf([{ role: 'user', content: 'hi' }], { conversation_id: explicit })).toBe(explicit)
  })

  it('falls back to a fresh id when there is no user message', () => {
    const only = [{ role: 'system', content: 'x' }]
    expect(chatIdOf(only)).toMatch(/^[0-9a-f]{32}$/)
    expect(chatIdOf(only)).not.toBe(chatIdOf(only))
  })

  it('keeps prompt_cache_key equal to chat_id', () => {
    const parsed = bodyWith([{ role: 'user', content: 'hi' }])
    expect(parsed.prompt_cache_key).toBe(parsed.chat_id)
  })
})

describe('estimateTokens', () => {
  it('counts CJK as one token per char and the rest at four chars', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('你好世界')).toBe(4)
    // 同样 10 个字符：中文按每字 1、ASCII 按每 4 字符 1 —— 窗口预算必须按重的算。
    expect(estimateTokens('a'.repeat(10))).toBe(3)
    expect(estimateTokens('你好'.repeat(5))).toBe(10)
  })
})

describe('estimatePromptTokens', () => {
  /** 造一张宽 w 高 h 的 PNG data URL（只有 IHDR 是真的，后面填 0）。 */
  const png = (w: number, h: number, paddingBytes = 0): string => {
    const head = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0)
    head.writeUInt32BE(13, 8)
    head.write('IHDR', 12, 'ascii')
    head.writeUInt32BE(w, 16)
    head.writeUInt32BE(h, 20)
    const body = Buffer.concat([head, Buffer.alloc(paddingBytes)])
    return `data:image/png;base64,${body.toString('base64')}`
  }
  const imageMessage = (url: string) => ({
    role: 'user',
    content: [{ type: 'image_url', image_url: { url } }],
  })

  it('counts a picture by area, not by its base64 length', () => {
    // 1024×1024 ≈ 1338 个 28×28 块。base64 长度对这个数没有影响。
    const small = estimatePromptTokens([imageMessage(png(1024, 1024))], undefined)
    const padded = estimatePromptTokens([imageMessage(png(1024, 1024, 400_000))], undefined)
    expect(small).toBeGreaterThan(1_000)
    expect(small).toBeLessThan(2_000)
    expect(padded).toBe(small)
  })

  // 这条是 bug 本身：8 张 A4 页渲染图（约 3.7 MB）曾被算成 128 万 token，
  // 于是 1M 窗口的模型直接报「上下文放不下」，一次都没发出去。
  it('keeps a multi-page PDF render well inside a 1M window', () => {
    const pages = Array.from({ length: 8 }, () => imageMessage(png(1240, 1754, 400_000)))
    const total = estimatePromptTokens(pages, undefined)
    expect(total).toBeLessThan(200_000)
  })

  it('falls back to a conservative constant when the image header is unreadable', () => {
    const total = estimatePromptTokens([imageMessage('data:image/png;base64,bm90LWEtcG5n')], undefined)
    expect(total).toBeGreaterThan(0)
    expect(total).toBeLessThan(10_000)
  })

  it('still counts plain text exactly as before', () => {
    const messages = [{ role: 'user', content: '你好世界' }]
    const textOnly = estimatePromptTokens(messages, undefined)
    // 正文 4 + role/结构约 1
    expect(textOnly).toBeGreaterThanOrEqual(4)
    expect(textOnly).toBeLessThan(30)
  })
})

describe('degradeTokenCeiling', () => {
  afterEach(() => {
    resetTokenCeilings()
  })

  it('halves the ceiling and remembers it for the rest of the process', () => {
    expect(maxTokensCeilingFor('GLM-5.2')).toBe(65_536)
    expect(degradeTokenCeiling('GLM-5.2')).toBe(32_768)
    expect(maxTokensCeilingFor('glm-5.2')).toBe(32_768)
    resetTokenCeilings()
    expect(maxTokensCeilingFor('GLM-5.2')).toBe(65_536)
  })

  // 降档是为了绕开「上游把上限调低」，不是为了让生成长度趋近 0。
  it('stops at the floor instead of squeezing generation to nothing', () => {
    expect([degradeTokenCeiling('GLM-5.2'), degradeTokenCeiling('GLM-5.2'), degradeTokenCeiling('GLM-5.2')])
      .toEqual([32_768, 16_384, 8_192])
    expect(degradeTokenCeiling('GLM-5.2')).toBe(0)
  })
})

// issue #15：企业自定义模型实测 128K，而全局墙是 65536 —— 覆盖值必须能越过它。
describe('maxTokens override', () => {
  afterEach(() => {
    resetTokenCeilings()
  })

  it('lets a user override exceed the global ceiling', () => {
    expect(maxTokensCeilingFor('vendor-model')).toBe(MAX_TOKENS_CEILING)
    setMaxTokenOverrides({ 'Vendor-Model': 131_072 })
    expect(maxTokensCeilingFor('vendor-model')).toBe(131_072)
  })

  it('degrades from the override, not from the global ceiling', () => {
    setMaxTokenOverrides({ 'vendor-model': 131_072 })
    expect(degradeTokenCeiling('vendor-model')).toBe(65_536)
    expect(maxTokensCeilingFor('vendor-model')).toBe(65_536)
  })

  it('a changed override clears the learned downgrade', () => {
    setMaxTokenOverrides({ 'glm-5.2': 131_072 })
    expect(degradeTokenCeiling('GLM-5.2')).toBe(65_536)
    setMaxTokenOverrides({ 'glm-5.2': 98_304 })
    expect(maxTokensCeilingFor('GLM-5.2')).toBe(98_304)
  })

  it('ignores junk values instead of pinning the model to zero', () => {
    setMaxTokenOverrides({ 'glm-5.2': 0, junk: Number.NaN })
    expect(maxTokensCeilingFor('GLM-5.2')).toBe(65_536)
  })

  // 卡片一次只改一个模型：不能按一份可能过期的整表重算，把别的模型的覆盖冲掉。
  it('updates one model without dropping the others', () => {
    setMaxTokenOverrides({ 'model-a': 131_072 })
    setMaxTokenOverride('model-b', 98_304)
    expect(maxTokensCeilingFor('model-a')).toBe(131_072)
    expect(maxTokensCeilingFor('model-b')).toBe(98_304)
    setMaxTokenOverride('model-a', null)
    expect(maxTokensCeilingFor('model-a')).toBe(MAX_TOKENS_CEILING)
    expect(maxTokensCeilingFor('model-b')).toBe(98_304)
  })

  // 入口那道钳制也要跟着走：覆盖了天花板却在外层被 65536 压回，等于没设。
  it('lets the outgoing request use the overridden ceiling', () => {
    const request = (): number => {
      const { body } = prepareChatBody(JSON.stringify({
        model: 'vendor-model',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 131_072,
      }))
      return (JSON.parse(body) as { max_tokens: number }).max_tokens
    }
    expect(request()).toBe(MAX_TOKENS_CEILING)
    setMaxTokenOverrides({ 'vendor-model': 131_072 })
    expect(request()).toBe(131_072)
  })
})

describe('TPM rate limiting', () => {
  const tpm = (message = 'The model TPM limit has been significantly exceeded. Please reduce the request rate and retry later.') =>
    ({ ok: false as const, kind: 'soft_rate' as const, status: 200, message })

  it('recognises the upstream TPM error by code or by message', () => {
    expect(isTpmLimit(tpm())).toBe(true)
    expect(isTpmLimit(tpm('InferHub.ModelArts.81111.429: too many tokens'))).toBe(true)
    // 同一天另一个实测形状：码是 81114，报文里根本没有 "TPM limit" 这个词。
    expect(isTpmLimit(tpm('InferHub.ModelArts.81114.429: Too many requests, the rate limit is 50000000 tokens per minute.')))
      .toBe(true)
    expect(isTpmLimit({ ok: false, kind: 'soft_rate', status: 429, message: 'session expired' })).toBe(false)
    expect(isTpmLimit({ ok: true, stream: new ReadableStream() })).toBe(false)
  })

  // 首帧限流帧有两种形状：chatStream 已转换过的 OpenAI error 帧，
  // 以及上游原始 error_code 帧。两种都得认出来，否则排队逻辑永远不触发。
  it('detects a first-frame rate error in both frame shapes', () => {
    const openai = 'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"error":{"code":"InferHub.ModelArts.81111.429","message":"The model TPM limit has been significantly exceeded."}}\n\n'
    const legacy = 'data: {"error_code":"InferHub.ModelArts.81114.429","error_msg":"Too many requests, the rate limit is 50000000 tokens per minute."}\n\n'
    expect(rateLimitFrame(openai)?.code).toBe('InferHub.ModelArts.81111.429')
    expect(rateLimitFrame(legacy)?.code).toBe('InferHub.ModelArts.81114.429')
    expect(rateLimitFrame('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n')).toBeUndefined()
  })

  // 用户看到的必须是「不是你的错、可以怎么办」，而不是英文错误码。
  it('explains known upstream failures in Chinese', () => {
    expect(upstreamErrorMessage('InferHub.ModelArts.81111.429: The model TPM limit has been significantly exceeded.'))
      .toContain('不是你的账号或插件问题')
    expect(upstreamErrorMessage('InferHub.ModelArts.81114.429: Too many requests, the rate limit is 50000000 tokens per minute.'))
      .toContain('不是你的账号或插件问题')
    expect(upstreamErrorMessage('TM.00001041: 并发会话数已达上限(3个)'))
      .toContain('3 个会话')
    expect(upstreamErrorMessage('InferHub.4004.200: benefit not found'))
      .toContain('限时福利')
    expect(upstreamErrorMessage('weird failure', 500)).toContain('weird failure')
  })
})

describe('context window learning guard (issue #18)', () => {
  afterEach(() => {
    delete process.env.CODEARTS_IGNORE_LEARNED
    resetLearnedContextWindows()
  })

  // 字节侧超限与真超窗共用 InferHub.001001005.400，只有后者能学窗口上界。
  it('only treats the explicit overflow wording as a window overflow', () => {
    expect(isContextOverflowText(
      'data: {"error_code":"InferHub.001001005.400","error_msg":"input token limit is 1048576"}',
    )).toBe(true)
    expect(isContextOverflowText(
      'data: {"error_code":"InferHub.001001005.400","error_msg":"The request param is invalid, Please check it"}',
    )).toBe(false)
    expect(isContextOverflowText('')).toBe(false)
  })

  it('ignores learned windows while CODEARTS_IGNORE_LEARNED=1', () => {
    learnContextWindow('deepseek-v4.1-flash-1017', 717_069)
    expect(learnedContextWindowFor('deepseek-v4.1-flash-1017')).toBe(717_069)
    process.env.CODEARTS_IGNORE_LEARNED = '1'
    expect(learnedContextWindowFor('deepseek-v4.1-flash-1017')).toBeUndefined()
    delete process.env.CODEARTS_IGNORE_LEARNED
    expect(learnedContextWindowFor('deepseek-v4.1-flash-1017')).toBe(717_069)
  })
})

describe('codearts retry policy', () => {
  // retryableCodes 是替换语义：漏掉宿主默认项会让限流/超时不再重试。
  it('retries MALFORMED_RESPONSE while keeping every host default code', () => {
    const policy = resolveCodeArtsRetryPolicy()
    expect(policy.mode).toBe('normal')
    expect(policy.retryableCodes).toEqual(expect.arrayContaining([
      'EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'MALFORMED_RESPONSE',
    ]))
  })

  it('keeps the aggregate image budget under the upstream ~10 MB refusal', () => {
    expect(REQUEST_IMAGE_BUDGETS.maxRequestImageBytes).toBeLessThan(8 * 1024 * 1024)
  })

  it('caps either image dimension below the upstream 4096px limit', () => {
    const budget = REQUEST_IMAGE_BUDGETS
    const project = (width: number, height: number) => requestImageDimensions(
      width,
      height,
      budget.requestImagePixelBudget,
      budget.requestImageMaxDimension,
      budget.requestImageMaxDimension,
    )
    expect(project(5280, 1000)).toEqual({ width: 3840, height: 727 })
    expect(project(1000, 5280)).toEqual({ width: 727, height: 3840 })
    expect(project(1920, 1080)).toEqual({ width: 1920, height: 1080 })
  })

  // issue #21：宿主 0.2.3+ 会拿 requestImageBudgetCount 做除数，漏了它得到 NaN，
  // 带图请求在附件层就炸（INVALID_ATTACHMENT_REF）；除数太小又会让「均分」悄悄
  // 顶替 1 MiB 的单图上限。两条都钉住。
  it('declares every image budget field host 0.2.3 divides by', () => {
    const budget = REQUEST_IMAGE_BUDGETS
    expect(budget.requestImageBudgetCount).toBeGreaterThan(0)
    expect(Number.isInteger(budget.requestImageBudgetCount)).toBe(true)
    const share = Math.floor(budget.maxRequestImageBytes / budget.requestImageBudgetCount / 4) * 3
    expect(Number.isFinite(share)).toBe(true)
    expect(share).toBeGreaterThanOrEqual(budget.maxImageBytes)
    // 0.2.2 读旧拼写、0.2.3 读新拼写，两个必须是同一个上限。
    expect(budget.maxImageBytes).toBe(budget.requestImageMaxBytes)
  })
})
