import { createECDH, createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sm4 } from 'sm-crypto-v2'
import { createCodeArtsShim, type CodeArtsShim } from '../src/shim.ts'
import {
  decryptResponseStream,
  encryptChatBody,
  isEncryptedResponse,
  negotiateSessionKey,
  sessionKeyUsable,
  type SessionKey,
} from '../src/transport-security.ts'

const PATH = '/api/v2/chat/completions'

function sessionKey(): SessionKey {
  return {
    keyId: 'key-test-1',
    key: new Uint8Array(randomBytes(16)),
    expiresAt: Date.now() + 3_600_000,
  }
}

function encryptedFrame(key: SessionKey, plain: string, index: number): string {
  const iv = new Uint8Array(randomBytes(12))
  const aad = new TextEncoder().encode(`${key.keyId}|${index}`)
  const result = sm4.encrypt(new TextEncoder().encode(plain), key.key, {
    mode: 'gcm',
    output: 'array',
    iv,
    associatedData: aad,
  }) as { output: number[] | Uint8Array; tag: number[] | Uint8Array }
  return [
    Buffer.from(iv).toString('base64'),
    Buffer.from(result.tag).toString('base64'),
    Buffer.from(result.output).toString('base64'),
  ].join(':')
}

describe('transport security primitives', () => {
  it('treats keys within five minutes of expiry as unusable', () => {
    const now = Date.now()
    expect(sessionKeyUsable(null, now)).toBe(false)
    expect(sessionKeyUsable({ ...sessionKey(), expiresAt: now + 301_000 }, now)).toBe(true)
    expect(sessionKeyUsable({ ...sessionKey(), expiresAt: now + 299_000 }, now)).toBe(false)
  })

  it('encrypts a request body with the CLI AAD layout', () => {
    const key = sessionKey()
    const encrypted = encryptChatBody('{"model":"glm-5.3-flash"}', key, 'POST', PATH)
    expect(encrypted.headers['x-encrypt-algo']).toBe('sm4-gcm')
    expect(encrypted.headers['x-encrypt-key-id']).toBe(key.keyId)
    const iv = Buffer.from(encrypted.headers['x-encrypt-iv'] as string, 'base64')
    const tag = new Uint8Array(Buffer.from(encrypted.headers['x-encrypt-tag'] as string, 'base64'))
    const aad = new TextEncoder().encode(`POST|${PATH}|${encrypted.headers['x-encrypt-ts']}`)
    const plain = sm4.decrypt(new Uint8Array(Buffer.from(encrypted.body, 'base64')), key.key, {
      mode: 'gcm',
      output: 'array',
      iv,
      associatedData: aad,
      tag,
    })
    expect(new TextDecoder().decode(plain instanceof Uint8Array ? plain : new Uint8Array(plain))).toBe('{"model":"glm-5.3-flash"}')
  })

  it('negotiates a P-256 session key over a signed request', async () => {
    const server = createECDH('prime256v1')
    const serverPublicKey = server.generateKeys().toString('base64')
    let expected: Uint8Array | null = null
    const key = await negotiateSessionKey(
      { accessKeyId: 'AKID', secretAccessKey: 'SECRET', securityToken: '' },
      async (req, body) => {
        expect(req.url).toBe('http://127.0.0.1:19999/api/v1/security/key-exchange')
        expect(req.headers.get('authorization')).toMatch(/^SDK-HMAC-SHA256 Access=AKID,/)
        const requestBody = JSON.parse(String(body)) as Record<string, unknown>
        const clientPublicKey = Buffer.from(String(requestBody.clientPublicKey), 'base64')
        const shared = server.computeSecret(clientPublicKey)
        expected = new Uint8Array(createHash('sha256').update(shared).digest()).slice(0, 16)
        expect(requestBody.sessionId).toMatch(/^[0-9a-f]{32}$/)
        expect(typeof requestBody.timestamp).toBe('number')
        return new Response(JSON.stringify({ serverPublicKey, keyId: 'k-9', expiresIn: 600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      'http://127.0.0.1:19999',
    )
    expect(key.keyId).toBe('k-9')
    expect(key.expiresAt).toBeGreaterThan(Date.now() + 500_000)
    expect(Buffer.from(key.key).equals(Buffer.from(expected as unknown as Uint8Array))).toBe(true)
  })

  it('decrypts an encrypted SSE stream frame by frame', async () => {
    const key = sessionKey()
    const response = new Response(
      `${encryptedFrame(key, 'data: {"id":"a"}', 0)}\n\n${encryptedFrame(key, 'data: [DONE]', 1)}\n\n`,
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-encrypt-algo': 'sm4-gcm',
          'x-encrypt-key-id': key.keyId,
        },
      },
    )
    expect(isEncryptedResponse(response)).toBe(true)
    const decrypted = decryptResponseStream(response, key)
    expect(decrypted.headers.get('x-encrypt-algo')).toBeNull()
    expect(await decrypted.text()).toBe('data: {"id":"a"}\n\ndata: [DONE]\n\n')
  })

  it('decrypts CRLF-separated frames split across TCP chunks', async () => {
    const key = sessionKey()
    const first = encryptedFrame(key, 'data: {"id":"crlf-1"}', 0)
    const second = encryptedFrame(key, 'data: {"id":"crlf-2"}', 1)
    const decrypted = decryptResponseStream(new Response(`${first}\r\n\r\n${second}\r\n\r\n`, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'x-encrypt-algo': 'sm4-gcm',
        'x-encrypt-key-id': key.keyId,
      },
    }), key)
    expect(await decrypted.text()).toBe('data: {"id":"crlf-1"}\n\ndata: {"id":"crlf-2"}\n\n')
  })

  it('does not treat a plaintext response as encrypted', () => {
    const response = new Response('data: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
    expect(isEncryptedResponse(response)).toBe(false)
  })
})

interface RawResponse {
  status: number
  text: string
}

function raw(port: number, path: string, headers: Record<string, string>, body: unknown): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path,
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...headers,
      },
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

const CATALOG = [
  { id: 'GLM-5.2', name: 'GLM-5.2', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
]

function encryptedSse(key: SessionKey, frames: readonly string[]): string {
  return frames.map((frame, index) => encryptedFrame(key, frame, index)).join('\n\n') + '\n\n'
}

function plainSse(): Response {
  return new Response([
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"明文回退"},"finish_reason":null}]}',
    'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    'data: [DONE]',
    '',
  ].join('\n\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function keyExchangeResponse(): Response {
  const ecdh = createECDH('prime256v1')
  return new Response(JSON.stringify({
    serverPublicKey: ecdh.generateKeys().toString('base64'),
    keyId: 'k-fallback',
    expiresIn: 600,
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

let shim: CodeArtsShim | undefined

beforeEach(() => {
  shim = undefined
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await shim?.close()
})

async function startEncryptedShim(enabled = true): Promise<{
  port: number
  bearer: string
  state: { keyExchanges: number; chatBodies: string[]; chatHeaders: Record<string, string>[] }
}> {
  const state = { keyExchanges: 0, chatBodies: [] as string[], chatHeaders: [] as Record<string, string>[] }
  let serverEcdh: ReturnType<typeof createECDH> | undefined
  let serverKey: SessionKey | undefined
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }) => {
    const url = typeof input === 'string' ? input : String(input)
    if (url.endsWith('/api/v1/security/key-exchange')) {
      state.keyExchanges += 1
      const requestBody = JSON.parse(String(init?.body)) as { clientPublicKey?: string }
      serverEcdh = createECDH('prime256v1')
      const serverPublicKey = serverEcdh.generateKeys().toString('base64')
      const shared = serverEcdh.computeSecret(Buffer.from(String(requestBody.clientPublicKey), 'base64'))
      const digest = new Uint8Array(createHash('sha256').update(shared).digest())
      serverKey = { keyId: 'k-e2e', key: digest.slice(0, 16), expiresAt: Date.now() + 600_000 }
      return new Response(JSON.stringify({ serverPublicKey, keyId: 'k-e2e', expiresIn: 600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    state.chatBodies.push(String(init?.body ?? ''))
    state.chatHeaders.push(init?.headers ?? {})
    if (!enabled) {
      return new Response([
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"明文"},"finish_reason":null}]}',
        'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        'data: [DONE]',
        '',
      ].join('\n\n'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    if (serverKey === undefined) throw new Error('chat arrived before key exchange')
    return new Response(encryptedSse(serverKey, [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"加密"},"finish_reason":null}]}',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ]), {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'x-encrypt-algo': 'sm4-gcm', 'x-encrypt-key-id': serverKey.keyId },
    })
  }))
  shim = createCodeArtsShim({
    store: {
      ids: async () => ['acct'],
      pausedIds: async () => [],
      pinnedIds: async () => [],
      resolve: async () => ({ token: 'sts', accessKeyId: 'AKID-E2E', secretAccessKey: 'SK-E2E', securityToken: 'sts' }),
      forceRefresh: async () => undefined,
    } as never,
    catalog: { current: () => CATALOG } as never,
    transportEncrypt: () => enabled,
  })
  await shim.ready
  return { port: Number(new URL(shim.baseUrl()).port), bearer: shim.token(), state }
}

describe('transport encryption through the shim (both protocols)', () => {
  it('keeps both protocols on signed plaintext when the switch is off', async () => {
    const { port, bearer, state } = await startEncryptedShim(false)
    const openai = await raw(port, '/v1/chat/completions', { authorization: `Bearer ${bearer}` }, {
      model: 'GLM-5.2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(openai.status).toBe(200)
    expect(openai.text).toContain('明文')

    const anthropic = await raw(port, '/anthropic/v1/messages', { 'x-api-key': bearer }, {
      model: 'GLM-5.2',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(anthropic.status).toBe(200)
    expect(anthropic.text).toContain('明文')

    // 开关默认关闭：不协商密钥，两协议都发普通 JSON。
    expect(state.keyExchanges).toBe(0)
    expect(state.chatBodies).toHaveLength(2)
    for (const body of state.chatBodies) {
      expect(JSON.parse(body)).toMatchObject({ messages: [{ role: 'user', content: 'hi' }] })
    }
    for (const headers of state.chatHeaders) {
      expect(headers['content-type']).toBe('application/json')
      expect(headers['x-encrypt-algo']).toBeUndefined()
      expect(headers.authorization).toMatch(/^SDK-HMAC-SHA256 /)
    }
  })

  it('retries signed plaintext when upstream rejects the encrypted request', async () => {
    let keyExchanges = 0
    const chats: { contentType?: string; encryptAlgo?: string; authorization?: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { headers?: Record<string, string> }) => {
      const url = String(input)
      if (url.endsWith('/api/v1/security/key-exchange')) {
        keyExchanges += 1
        return keyExchangeResponse()
      }
      const headers = init?.headers ?? {}
      chats.push({
        contentType: headers['content-type'],
        encryptAlgo: headers['x-encrypt-algo'],
        authorization: headers.authorization,
      })
      return headers['content-type'] === 'application/octet-stream'
        ? new Response('{"error_code":"ENCRYPT_KEY_EXPIRED"}', { status: 400 })
        : plainSse()
    }))
    shim = createCodeArtsShim({
      store: {
        ids: async () => ['acct'],
        pausedIds: async () => [],
        pinnedIds: async () => [],
        resolve: async () => ({ token: 'sts', accessKeyId: 'AKID-E2E', secretAccessKey: 'SK-E2E', securityToken: 'sts' }),
        forceRefresh: async () => undefined,
      } as never,
      catalog: { current: () => CATALOG } as never,
      transportEncrypt: () => true,
    })
    await shim.ready
    const port = Number(new URL(shim.baseUrl()).port)
    const res = await raw(port, '/v1/chat/completions', { authorization: `Bearer ${shim.token()}` }, {
      model: 'GLM-5.2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(res.text).toContain('明文回退')
    expect(keyExchanges).toBe(1)
    expect(chats).toHaveLength(2)
    expect(chats[0]).toMatchObject({ contentType: 'application/octet-stream', encryptAlgo: 'sm4-gcm' })
    expect(chats[1]?.contentType).toBe('application/json')
    expect(chats[1]?.encryptAlgo).toBeUndefined()
    expect(chats[1]?.authorization).toMatch(/^SDK-HMAC-SHA256 /)
  })

  it('falls back to plaintext when the key exchange itself fails', async () => {
    let keyExchanges = 0
    const chatTypes: (string | undefined)[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { headers?: Record<string, string> }) => {
      const url = String(input)
      if (url.endsWith('/api/v1/security/key-exchange')) {
        keyExchanges += 1
        return new Response('key exchange unavailable', { status: 500 })
      }
      chatTypes.push(init?.headers?.['content-type'])
      return plainSse()
    }))
    shim = createCodeArtsShim({
      store: {
        ids: async () => ['acct'],
        pausedIds: async () => [],
        pinnedIds: async () => [],
        resolve: async () => ({ token: 'sts', accessKeyId: 'AKID-E2E', secretAccessKey: 'SK-E2E', securityToken: 'sts' }),
        forceRefresh: async () => undefined,
      } as never,
      catalog: { current: () => CATALOG } as never,
      transportEncrypt: () => true,
    })
    await shim.ready
    const port = Number(new URL(shim.baseUrl()).port)
    const res = await raw(port, '/v1/chat/completions', { authorization: `Bearer ${shim.token()}` }, {
      model: 'GLM-5.2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(res.text).toContain('明文回退')
    expect(keyExchanges).toBe(1)
    expect(chatTypes).toEqual(['application/json'])
  })

  it('encrypts OpenAI and Anthropic requests and decrypts both response streams', async () => {
    const { port, bearer, state } = await startEncryptedShim()
    const openai = await raw(port, '/v1/chat/completions', { authorization: `Bearer ${bearer}` }, {
      model: 'GLM-5.2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(openai.status).toBe(200)
    expect(openai.text).toContain('加密')

    // Same account/key: the second protocol reuses the negotiated key.
    const anthropic = await raw(port, '/anthropic/v1/messages', { 'x-api-key': bearer }, {
      model: 'GLM-5.2',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(anthropic.status).toBe(200)
    expect(anthropic.text).toContain('"type":"text_delta"')

    expect(state.keyExchanges).toBe(1)
    expect(state.chatBodies).toHaveLength(2)
    for (const body of state.chatBodies) {
      // The wire body must be base64 ciphertext, not the plaintext JSON.
      expect(body).not.toContain('"messages"')
      expect(Buffer.from(body, 'base64').toString('utf8')).not.toContain('"messages"')
    }
    for (const headers of state.chatHeaders) {
      expect(headers['content-type']).toBe('application/octet-stream')
      expect(headers['x-encrypt-algo']).toBe('sm4-gcm')
      expect(headers['x-encrypt-key-id']).toBe('k-e2e')
    }
  })
})