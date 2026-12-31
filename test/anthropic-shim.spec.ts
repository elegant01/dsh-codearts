import { request as httpRequest } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeArtsAccountPool } from '../src/account-pool.ts'
import { createCodeArtsShim, type CodeArtsShim } from '../src/shim.ts'
import { resetLearnedContextWindows, resetTokenCeilings } from '../src/upstream.ts'

interface RawResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  body: unknown
}

function raw(
  port: number,
  options: {
    method?: string
    path: string
    headers?: Record<string, string>
    body?: string
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: options.method ?? 'GET',
      path: options.path,
      headers: options.headers,
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body: unknown = text
        try {
          body = JSON.parse(text)
        } catch {
          // keep text for SSE
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body })
      })
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function parseSse(text: string): Array<{ event: string; data: Record<string, unknown> }> {
  return text
    .split('\n\n')
    .filter(part => part.trim() !== '')
    .map(part => {
      const lines = part.split('\n')
      const event = (lines.find(line => line.startsWith('event:')) ?? 'event:').slice(6).trim()
      const dataLine = lines.find(line => line.startsWith('data:')) ?? 'data:'
      return { event, data: JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown> }
    })
}

const CATALOG = [
  { id: 'GLM-5.2', name: 'GLM-5.2', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
  { id: 'glm-5.3-flash', name: 'glm-5.3-flash', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
  { id: 'deepseek-v4-flash-0731', name: 'DeepSeek-V4-Flash', contextWindow: 131_072, maxTokens: 65_536, supportsImages: false },
]

const TEXT_CHUNKS = [
  'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
  'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}\n\n',
  'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\n',
  'data: [DONE]\n\n',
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

interface CapturedRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

let shim: CodeArtsShim
let port: number
let bearer: string
let captured: CapturedRequest[]
let storeIds: string[]
let resolveCredential: () => Promise<unknown>
let shimOptions: Parameters<typeof createCodeArtsShim>[0]

async function start(
  chunks: readonly string[] | (() => Response),
  options: Partial<Parameters<typeof createCodeArtsShim>[0]> = {},
): Promise<void> {
  captured = []
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    const url = typeof input === 'string' ? input : String(input)
    const bodyText = typeof init?.body === 'string' ? init.body : Buffer.isBuffer(init?.body) ? init.body.toString('utf8') : ''
    let parsed: Record<string, unknown> = {}
    try {
      parsed = JSON.parse(bodyText) as Record<string, unknown>
    } catch {
      // non-JSON
    }
    captured.push({ url, headers: init?.headers ?? {}, body: parsed })
    if (typeof chunks === 'function') return chunks()
    return sseResponse(chunks)
  }))
  shimOptions = {
    store: {
      ids: async () => storeIds,
      pausedIds: async () => [],
      pinnedIds: async () => [],
      resolve: () => resolveCredential(),
      forceRefresh: async () => undefined,
    } as never,
    catalog: { current: () => CATALOG } as never,
    anthropicModel: () => 'glm-5.3-flash',
    visionModel: () => 'glm-5.3-flash',
    ...options,
  }
  shim = createCodeArtsShim(shimOptions)
  await shim.ready
  port = Number(new URL(shim.baseUrl()).port)
  bearer = shim.token()
}

beforeEach(() => {
  resetTokenCeilings()
  resetLearnedContextWindows()
  storeIds = ['acct']
  resolveCredential = async () => ({
    token: 'sts-token',
    accessKeyId: 'AKID',
    secretAccessKey: 'SK',
    securityToken: 'sts-token',
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await shim?.close()
})

const anthropicHeaders = (): Record<string, string> => ({
  host: `127.0.0.1:${port}`,
  'x-api-key': bearer,
  'content-type': 'application/json',
  'anthropic-version': '2023-06-01',
})

const postMessages = (body: unknown, headers: Record<string, string> = anthropicHeaders()): Promise<RawResponse> =>
  raw(port, { method: 'POST', path: '/anthropic/v1/messages', headers, body: JSON.stringify(body) })

describe('Anthropic shim route & auth', () => {
  it('accepts x-api-key and streams Anthropic SSE events', async () => {
    await start(TEXT_CHUNKS)
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 512,
      stream: true,
      system: [{ type: 'text', text: 'be terse' }],
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    const events = parseSse(res.text)
    expect(events.map(e => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
    expect((events[0]?.data.message as Record<string, unknown>).model).toBe('GLM-5.2')
    const delta = events.find(e => e.event === 'content_block_delta')
    expect(delta?.data.delta).toEqual({ type: 'text_delta', text: '你好' })
    const messageDelta = events.find(e => e.event === 'message_delta')
    expect(messageDelta?.data.usage).toMatchObject({ input_tokens: 11, output_tokens: 4 })

    expect(captured[0]?.url).toContain('/api/v2/chat/completions')
    expect(captured[0]?.body.model).toBe('GLM-5.2')
    expect(captured[0]?.body.stream).toBe(true)
    expect(captured[0]?.body.messages).toEqual([
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'hi' },
    ])
    expect(captured[0]?.headers['x-auth-token']).toBe('sts-token')
    // 入站 anthropic-version 在签名之后追加，不进 SignedHeaders。
    expect(captured[0]?.headers['anthropic-version']).toBe('2023-06-01')
  })

  it('accepts the OpenAI route with both Bearer and x-api-key', async () => {
    await start(TEXT_CHUNKS)
    const res = await raw(port, {
      path: '/healthz',
      headers: { host: `127.0.0.1:${port}`, 'x-api-key': bearer },
    })
    expect(res.status).toBe(200)
    const bearerRes = await raw(port, {
      path: '/healthz',
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${bearer}` },
    })
    expect(bearerRes.status).toBe(200)
  })

  it('preserves the existing OpenAI chat streaming route', async () => {
    await start(TEXT_CHUNKS)
    const res = await raw(port, {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'GLM-5.2',
        stream: true,
        messages: [{ role: 'user', content: 'openai still works' }],
      }),
    })
    expect(res.status).toBe(200)
    expect(res.text).toContain('"content":"你好"')
    expect(res.text).toContain('data: [DONE]')
    expect(res.text).not.toContain('event: message_start')
    expect(captured[0]?.body.messages).toEqual([{ role: 'user', content: 'openai still works' }])
  })

  it('rejects a wrong x-api-key with an Anthropic error', async () => {
    await start(TEXT_CHUNKS)
    const res = await postMessages(
      { model: 'GLM-5.2', max_tokens: 1, messages: [] },
      { host: `127.0.0.1:${port}`, 'x-api-key': 'nope', 'content-type': 'application/json' },
    )
    expect(res.status).toBe(401)
    expect(res.body).toEqual({
      type: 'error',
      error: { type: 'authentication_error', message: expect.any(String) },
    })
  })

  it('rejects malformed JSON with 400 invalid_request_error', async () => {
    await start(TEXT_CHUNKS)
    const res = await raw(port, {
      method: 'POST',
      path: '/anthropic/v1/messages',
      headers: anthropicHeaders(),
      body: '{not json',
    })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } })
  })

  it('reports not-signed-in as 401 authentication_error', async () => {
    storeIds = []
    await start(TEXT_CHUNKS)
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 10,
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(401)
    expect(res.body).toMatchObject({ type: 'error', error: { type: 'authentication_error' } })
  })

  it('marks 429 responses with rate_limit_error and Retry-After: 1', async () => {
    // Body text must not contain "rate limit"/"tpm" wording or the shim treats it as a TPM limit.
    await start(() => new Response('upstream busy', { status: 429 }), { cooldownWaitStepMs: 10 })
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 10,
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(429)
    expect(res.headers['retry-after']).toBe('1')
    expect(res.body).toMatchObject({ type: 'error', error: { type: 'rate_limit_error' } })
  })
})

describe('Anthropic shim protocol details', () => {
  it('maps an unknown model name to the configured Anthropic model but echoes the requested name', async () => {
    await start(TEXT_CHUNKS)
    const res = await postMessages({
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(captured[0]?.body.model).toBe('glm-5.3-flash')
    const events = parseSse(res.text)
    expect((events[0]?.data.message as Record<string, unknown>).model).toBe('claude-sonnet-4-5')
  })

  it('maps tool_choice and tools and emits tool_use content blocks', async () => {
    await start([
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"a\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 512,
      stream: true,
      tools: [
        { name: 'BatchTool', input_schema: { type: 'object' } },
        { name: 'read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'shell', input_schema: { type: 'object' } },
      ],
      tool_choice: { type: 'tool', name: 'read' },
      messages: [{ role: 'user', content: 'read a' }],
    })
    expect(res.status).toBe(200)
    const upstreamBody = captured[0]?.body as {
      tool_choice?: string
      tools?: Array<{ function?: { name?: string } }>
    }
    expect(upstreamBody.tool_choice).toBe('required')
    expect(upstreamBody.tools?.map(tool => tool.function?.name)).toEqual(['read'])
    const events = parseSse(res.text)
    const blockStart = events.find(e => e.event === 'content_block_start')
    expect(blockStart?.data.content_block).toMatchObject({ type: 'tool_use', id: 'call_1', name: 'read', input: {} })
    const inputDelta = events.find(e => e.event === 'content_block_delta')
    expect(inputDelta?.data.delta).toEqual({ type: 'input_json_delta', partial_json: '{"path":"a"}' })
    const messageDelta = events.find(e => e.event === 'message_delta')
    expect(messageDelta?.data.delta).toMatchObject({ stop_reason: 'tool_use' })
  })

  it('routes images from a text-only model to the vision model while keeping the requested model echo', async () => {
    await start(TEXT_CHUNKS)
    const res = await postMessages({
      model: 'deepseek-v4-flash-0731',
      max_tokens: 128,
      stream: true,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
        ],
      }],
    })
    expect(res.status).toBe(200)
    expect(captured[0]?.body.model).toBe('glm-5.3-flash')
    const events = parseSse(res.text)
    expect((events[0]?.data.message as Record<string, unknown>).model).toBe('deepseek-v4-flash-0731')
  })

  it('supports non-streaming requests by aggregating the upstream OpenAI stream', async () => {
    await start([
      'data: {"id":"c1","model":"glm-5.2","choices":[{"index":0,"delta":{"reasoning_content":"think"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"答案"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ])
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 128,
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'glm-5.2',
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 2 },
    })
    expect((res.body as { content?: unknown }).content).toEqual([
      { type: 'thinking', thinking: 'think', signature: '' },
      { type: 'text', text: '答案' },
    ])
    // prepareChatBody still forces stream:true upstream even for a non-streaming client.
    expect(captured[0]?.body.stream).toBe(true)
  })

  it('aggregates fragmented tool calls by OpenAI index in non-streaming mode', async () => {
    await start([
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"before","tool_calls":[{"index":0,"id":"call_","function":{"name":"re","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"after","tool_calls":[{"index":0,"id":"1","function":{"name":"ad","arguments":"\\"a\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 128,
      stream: false,
      messages: [{ role: 'user', content: 'read a' }],
    })
    expect(res.status).toBe(200)
    expect((res.body as { content?: unknown }).content).toEqual([
      { type: 'text', text: 'before' },
      { type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'a' } },
      { type: 'text', text: 'after' },
    ])
  })

  it('deduplicates cumulative tool argument snapshots in non-streaming mode', async () => {
    await start([
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"a\\"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 128,
      stream: false,
      messages: [{ role: 'user', content: 'read a' }],
    })
    expect(res.status).toBe(200)
    expect((res.body as { content?: unknown }).content).toEqual([
      { type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'a' } },
    ])
  })

  it('preserves nested incremental arguments that start with the existing buffer', async () => {
    await start([
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"write","arguments":"{\\"x\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"x\\":1}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 128,
      stream: false,
      messages: [{ role: 'user', content: 'write' }],
    })
    expect(res.status).toBe(200)
    expect((res.body as { content?: unknown }).content).toEqual([
      { type: 'tool_use', id: 'call_1', name: 'write', input: { x: { x: 1 } } },
    ])
  })

  it('returns an explicit error for unfinished tool arguments in non-streaming mode', async () => {
    await start([
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"kept","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 128,
      stream: false,
      messages: [{ role: 'user', content: 'read a' }],
    })
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({
      type: 'error',
      error: { type: 'api_error', message: expect.stringMatching(/Invalid JSON in arguments/) },
    })
    expect(res.text).not.toContain('tool_use')
  })

  it('turns an in-band upstream error chunk into an Anthropic error event', async () => {
    await start([
      'data: {"choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}],"error":{"code":"E_BAD","message":"bad upstream"}}\n\n',
      'data: [DONE]\n\n',
    ])
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 16,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    const events = parseSse(res.text)
    expect(events[events.length - 1]).toEqual({
      event: 'error',
      data: { type: 'error', error: { type: 'api_error', message: 'bad upstream' } },
    })
  })

  it('forwards thinking/adaptive effort as reasoning_effort to the upstream', async () => {
    await start(TEXT_CHUNKS)
    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 256,
      stream: true,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'max' },
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(captured[0]?.body.reasoning_effort).toBe('max')
  })

  it('keeps the Anthropic client alive with ping events while waiting out a cooldown', async () => {
    const pool = new CodeArtsAccountPool([])
    await start(TEXT_CHUNKS, { pool, cooldownWaitStepMs: 1_000, cooldownWaitBudgetMs: 5_000 })
    pool.sync(['acct'])
    pool.cooldown('acct', 200, 'upstream rate limited')

    const res = await postMessages({
      model: 'GLM-5.2',
      max_tokens: 32,
      stream: true,
      messages: [{ role: 'user', content: 'wait for cooldown' }],
    })
    expect(res.status).toBe(200)
    // 等待期间先收到 Anthropic 的 ping（pi-ai 忽略 ping，宿主空闲计时被续上），
    // 解冻后才开始正常的 message_start → ... → message_stop。
    expect(res.text).toContain('event: ping')
    const events = parseSse(res.text)
    expect(events.some(e => e.event === 'ping')).toBe(true)
    expect(events.some(e => e.event === 'message_start')).toBe(true)
    expect(events[events.length - 1]?.event).toBe('message_stop')
  }, 10_000)

  it('aborts the upstream request when the Anthropic client disconnects mid-stream', async () => {
    // Start the shim, then replace the upstream stub with a long-lived stream so we can
    // observe the abort signal after the client drops the connection.
    await start([])
    const encoder = new TextEncoder()
    let observedAbort = false
    let resolveAbort!: () => void
    const aborted = new Promise<void>(resolve => { resolveAbort = resolve })
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
      const signal = init?.signal
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(
            'data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n',
          ))
          signal?.addEventListener('abort', () => {
            observedAbort = true
            resolveAbort()
            try {
              controller.error(new Error('client aborted'))
            } catch {
              // controller already closed
            }
          }, { once: true })
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }))

    const payload = JSON.stringify({
      model: 'GLM-5.2',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'long stream' }],
    })
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/anthropic/v1/messages',
        headers: {
          host: `127.0.0.1:${port}`,
          'x-api-key': bearer,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      }, res => {
        res.once('data', chunk => {
          expect(chunk.toString('utf8')).toContain('event:')
          // Drop the client connection while the upstream stream is still open.
          res.destroy()
          resolve()
        })
        res.on('error', () => {})
      })
      req.on('error', () => {
        // Socket destruction on our side can surface as ECONNRESET; that's expected.
      })
      req.write(payload)
      req.end()
      void aborted.catch(reject)
    })

    await Promise.race([
      aborted,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('upstream was not aborted')), 2_000)),
    ])
    expect(observedAbort).toBe(true)
  })
})
