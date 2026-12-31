import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Api, Model } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { normalizeContext, type Context } from '@earendil-works/pi-ai'
import { createCodeArtsShim, type CodeArtsShim } from '../src/shim.ts'

/**
 * Contract test with the real @earendil-works/pi-ai Anthropic client (the same
 * code DSH's PiAiAdapter runs). It proves that the shim's /anthropic/v1/messages
 * surface, headers and SSE events are consumed correctly by pi-ai.
 */

const CATALOG = [
  { id: 'GLM-5.2', name: 'GLM-5.2', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
  { id: 'glm-5.3-flash', name: 'glm-5.3-flash', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
]

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

let shim: CodeArtsShim
let realFetch: typeof fetch
let upstreamChunks: string[]
let upstreamBodies: Record<string, unknown>[]

beforeEach(() => {
  upstreamChunks = []
  upstreamBodies = []
  realFetch = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { body?: unknown; headers?: unknown }) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : String((input as { url?: unknown })?.url ?? input)
    if (url.includes('snap-access.cn-north-4.myhuaweicloud.com')) {
      const raw = init?.body
      const text = typeof raw === 'string' ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : ''
      try {
        upstreamBodies.push(JSON.parse(text) as Record<string, unknown>)
      } catch {
        upstreamBodies.push({})
      }
      return sseResponse(upstreamChunks)
    }
    return realFetch(input as never, init as never)
  }))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await shim?.close()
})

async function startShim(): Promise<void> {
  shim = createCodeArtsShim({
    store: {
      ids: async () => ['acct'],
      pausedIds: async () => [],
      pinnedIds: async () => [],
      resolve: async () => ({ token: 'sts', accessKeyId: 'AK', secretAccessKey: 'SK', securityToken: 'sts' }),
      forceRefresh: async () => undefined,
    } as never,
    catalog: { current: () => CATALOG } as never,
    anthropicModel: () => 'glm-5.3-flash',
    visionModel: () => 'glm-5.3-flash',
  })
  await shim.ready
}

function model(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: 'GLM-5.2',
    name: 'GLM-5.2',
    api: 'anthropic-messages',
    provider: 'codearts',
    baseUrl: `${shim.baseUrl()}/anthropic`,
    input: ['text'],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_000,
    compat: { forceAdaptiveThinking: true, allowEmptySignature: true },
    ...overrides,
  } as unknown as Model<Api>
}

function prompt(text: string): Context {
  return { messages: [{ role: 'user', content: text, timestamp: Date.now() }] }
}

async function collect(stream: AsyncIterable<unknown>): Promise<{ types: string[]; text: string; done: unknown }> {
  const types: string[] = []
  let text = ''
  let done: unknown
  for await (const raw of stream) {
    const event = raw as Record<string, unknown>
    const type = String(event.type)
    types.push(type)
    if (type === 'text_delta' && typeof event.delta === 'string') text += event.delta
    if (type === 'done' || type === 'error') done = event
  }
  return { types, text, done }
}

describe('pi-ai Anthropic client ↔ shim contract', () => {
  it('streams text and usage through the real Anthropic SDK path', async () => {
    upstreamChunks = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"，世界"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ]
    await startShim()

    const stream = anthropicMessagesApi().streamSimple(model(), normalizeContext(prompt('hi')), {
      apiKey: shim.token(),
      signal: AbortSignal.timeout(5000),
    })
    const result = await collect(stream as unknown as AsyncIterable<unknown>)
    expect(result.text).toBe('你好，世界')
    expect(result.types).toContain('done')
    const done = result.done as { reason?: string; message?: { usage?: { input?: number; output?: number }; stopReason?: string } }
    expect(done.reason).toBe('stop')
    expect(done.message?.usage?.input).toBe(11)
    expect(done.message?.usage?.output).toBe(4)
    expect(done.message?.stopReason).toBe('stop')
    expect(upstreamBodies[0]?.model).toBe('GLM-5.2')
  })

  it('consumes tool_use blocks and produces a pi-ai toolCall', async () => {
    upstreamChunks = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"a\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]
    await startShim()

    const stream = anthropicMessagesApi().streamSimple(model(), normalizeContext(prompt('read a')), {
      apiKey: shim.token(),
      signal: AbortSignal.timeout(5000),
    })
    const result = await collect(stream as unknown as AsyncIterable<unknown>)
    expect(result.types).toContain('toolcall_start')
    const done = result.done as {
      reason?: string
      message?: { stopReason?: string; content?: Array<{ type: string; name?: string; arguments?: unknown }> }
    }
    expect(done.reason).toBe('toolUse')
    expect(done.message?.stopReason).toBe('toolUse')
    const call = done.message?.content?.find(block => block.type === 'toolCall')
    expect(call).toMatchObject({ type: 'toolCall', name: 'read', arguments: { path: 'a' } })
  })

  it('sends adaptive effort as reasoning_effort (preserving max) and receives thinking_delta', async () => {
    upstreamChunks = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"reasoning_content":"思考"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]
    await startShim()
    const reasoningModel = model({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: 'max' },
    })
    const stream = anthropicMessagesApi().streamSimple(reasoningModel, normalizeContext(prompt('hi')), {
      apiKey: shim.token(),
      reasoning: 'max',
      signal: AbortSignal.timeout(5000),
    })
    const result = await collect(stream as unknown as AsyncIterable<unknown>)
    expect(upstreamBodies[0]?.reasoning_effort).toBe('max')
    expect(result.types).toContain('thinking_start')
    expect(result.types).toContain('thinking_delta')
    expect(result.text).toBe('ok')
    const done = result.done as { message?: { content?: Array<Record<string, unknown>> } }
    expect(done.message?.content?.find(block => block.type === 'thinking')).toMatchObject({
      thinking: '思考',
      thinkingSignature: '',
    })
  })

  it('preserves same-delta thinking, text and two serial tool calls through the real client', async () => {
    upstreamChunks = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"reasoning_content":"plan","content":"working","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":\\"a\\"}"}},{"index":1,"id":"call_2","function":{"name":"shell","arguments":"{\\"cmd\\":\\"pwd\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":9,"completion_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ]
    await startShim()
    const stream = anthropicMessagesApi().streamSimple(model(), normalizeContext(prompt('work')), {
      apiKey: shim.token(),
      signal: AbortSignal.timeout(5000),
    })
    const result = await collect(stream as unknown as AsyncIterable<unknown>)
    expect(result.text).toBe('working')
    const done = result.done as {
      reason?: string
      message?: { content?: Array<Record<string, unknown>> }
    }
    expect(done.reason).toBe('toolUse')
    expect(done.message?.content).toEqual([
      { type: 'thinking', thinking: 'plan', thinkingSignature: '' },
      { type: 'text', text: 'working' },
      { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a' } },
      { type: 'toolCall', id: 'call_2', name: 'shell', arguments: { cmd: 'pwd' } },
    ])
  })

  it('keeps fragmented tool arguments when content and thinking share later deltas', async () => {
    upstreamChunks = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"before","tool_calls":[{"index":0,"id":"call_","function":{"name":"re","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"reasoning_content":"check"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"after","tool_calls":[{"index":0,"id":"1","function":{"name":"ad","arguments":"\\"a\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]
    await startShim()
    const stream = anthropicMessagesApi().streamSimple(model(), normalizeContext(prompt('read')), {
      apiKey: shim.token(),
      signal: AbortSignal.timeout(5000),
    })
    const result = await collect(stream as unknown as AsyncIterable<unknown>)
    const done = result.done as { message?: { content?: Array<Record<string, unknown>> } }
    expect(done.message?.content).toEqual([
      { type: 'text', text: 'before' },
      { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a' } },
      { type: 'thinking', thinking: 'check', thinkingSignature: '' },
      { type: 'text', text: 'after' },
    ])
  })
})
