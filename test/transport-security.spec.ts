import { createECDH, createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sm4 } from 'sm-crypto-v2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AKSK_ACCOUNT_ID, CodeArtsAccountStore } from '../src/auth.ts'
import {
  clearTransportSessionKeys,
  decryptResponseStream,
  encryptChatBody,
  obtainTransportSessionKey,
  sessionKeyUsable,
  transportSessionKeyCacheSize,
  type SessionKey,
} from '../src/transport-security.ts'
import { chatStream, SNAP_HOST, type CodeArtsResolved, type PreparedChatBody } from '../src/upstream.ts'

const credential: CodeArtsResolved = {
  accountId: 'acct',
  token: 'sts',
  accessKeyId: 'AKID',
  secretAccessKey: 'SECRET',
  securityToken: 'sts',
}

function prepared(encrypted: boolean): PreparedChatBody {
  return {
    url: `${SNAP_HOST}/api/v2/chat/completions`,
    body: JSON.stringify({ model: 'GLM-5.2', messages: [{ role: 'user', content: 'do-not-leak' }] }),
    model: 'GLM-5.2',
    chatId: '0123456789abcdef0123456789abcdef',
    promptTokens: 2,
    ...(encrypted ? { transportEncrypt: true } : {}),
  }
}

function keyExchange(requestBody: unknown, keyId: string): { response: Response; key: SessionKey } {
  const input = JSON.parse(String(requestBody)) as { clientPublicKey: string }
  const server = createECDH('prime256v1')
  const serverPublicKey = server.generateKeys().toString('base64')
  const shared = server.computeSecret(Buffer.from(input.clientPublicKey, 'base64'))
  const key = new Uint8Array(createHash('sha256').update(shared).digest()).slice(0, 16)
  return {
    response: new Response(JSON.stringify({ serverPublicKey, keyId, expiresIn: 600 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    key: { keyId, key, expiresAt: Date.now() + 600_000 },
  }
}

function encryptedFrame(key: SessionKey, plain: string, index: number): string {
  const iv = new Uint8Array(randomBytes(12))
  const result = sm4.encrypt(new TextEncoder().encode(plain), key.key, {
    mode: 'gcm',
    output: 'array',
    iv,
    associatedData: new TextEncoder().encode(`${key.keyId}|${index}`),
  }) as { output: number[] | Uint8Array; tag: number[] | Uint8Array }
  return [iv, new Uint8Array(result.tag), new Uint8Array(result.output)]
    .map(value => Buffer.from(value).toString('base64')).join(':')
}

function encryptedSse(key: SessionKey): Response {
  return new Response(`${encryptedFrame(key, 'data: {"choices":[{"delta":{"content":"cipher-ok"},"finish_reason":null}]}', 0)}\n\n${encryptedFrame(key, 'data: [DONE]', 1)}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'x-encrypt-algo': 'sm4-gcm', 'x-encrypt-key-id': key.keyId },
  })
}

beforeEach(() => {
  clearTransportSessionKeys()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  clearTransportSessionKeys()
})

describe('SM4-GCM primitives and cache lifecycle', () => {
  it('round-trips authenticated request and SSE encryption', async () => {
    const key: SessionKey = { keyId: 'k1', key: new Uint8Array(randomBytes(16)), expiresAt: Date.now() + 600_000 }
    const encrypted = encryptChatBody('secret-body', key, 'POST', '/api/v2/chat/completions')
    const aad = new TextEncoder().encode(`POST|/api/v2/chat/completions|${encrypted.headers['x-encrypt-ts']}`)
    const plain = sm4.decrypt(new Uint8Array(Buffer.from(encrypted.body, 'base64')), key.key, {
      mode: 'gcm',
      output: 'array',
      iv: new Uint8Array(Buffer.from(encrypted.headers['x-encrypt-iv'] as string, 'base64')),
      tag: new Uint8Array(Buffer.from(encrypted.headers['x-encrypt-tag'] as string, 'base64')),
      associatedData: aad,
    })
    expect(new TextDecoder().decode(plain instanceof Uint8Array ? plain : new Uint8Array(plain))).toBe('secret-body')

    const response = new Response(`${encryptedFrame(key, 'data: [DONE]', 0)}\n\n`, {
      headers: { 'x-encrypt-algo': 'sm4-gcm' },
    })
    expect(await decryptResponseStream(response, key).text()).toBe('data: [DONE]\n\n')
    expect(sessionKeyUsable({ ...key, expiresAt: Date.now() + 1000 })).toBe(false)
  })

  it('expires cached keys and clears them on account removal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-codearts-key-cache-'))
    try {
      const store = new CodeArtsAccountStore(join(dir, '.codearts-accounts.json'))
      await store.setAksk('CACHE-AK', 'CACHE-SK')
      const keyCredential = { accessKeyId: 'CACHE-AK', secretAccessKey: 'CACHE-SK', securityToken: '', accountId: AKSK_ACCOUNT_ID }
      await obtainTransportSessionKey(keyCredential, async (_req, body) => keyExchange(body, 'cache-key').response, SNAP_HOST)
      expect(transportSessionKeyCacheSize()).toBe(1)
      await store.remove(AKSK_ACCOUNT_ID)
      expect(transportSessionKeyCacheSize()).toBe(0)

      await obtainTransportSessionKey(keyCredential, async (_req, body) => keyExchange(body, 'cache-key-2').response, SNAP_HOST)
      expect(transportSessionKeyCacheSize()).toBe(1)
      vi.setSystemTime(Date.now() + 601_000)
      expect(transportSessionKeyCacheSize()).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10 })
    }
  })
})

describe('encrypted SSE framing', () => {
  const key = (): SessionKey => ({ keyId: 'framing', key: new Uint8Array(randomBytes(16)), expiresAt: Date.now() + 600_000 })

  it('rejects a valid tail frame whose delimiter was removed instead of delivering it', async () => {
    const session = key()
    const first = encryptedFrame(session, 'data: first', 0)
    const tail = encryptedFrame(session, 'data: must-not-be-delivered', 1)
    const response = new Response(`${first}\n\n${tail}`, {
      headers: { 'x-encrypt-algo': 'sm4-gcm' },
    })
    await expect(decryptResponseStream(response, session).text()).rejects.toThrow('missing its delimiter')
  })

  it('errors on a ciphertext tail truncated before its delimiter', async () => {
    const session = key()
    const complete = `${encryptedFrame(session, 'data: complete', 0)}\n\n`
    const truncated = `${encryptedFrame(session, 'data: truncated', 1)}\n\n`.slice(0, -8)
    const response = new Response(complete + truncated, {
      headers: { 'x-encrypt-algo': 'sm4-gcm' },
    })
    await expect(decryptResponseStream(response, session).text()).rejects.toThrow('missing its delimiter')
  })

  it('preserves per-frame authentication across arbitrary input chunk boundaries', async () => {
    const session = key()
    const body = `${encryptedFrame(session, 'data: one', 0)}\n\n${encryptedFrame(session, 'data: two', 1)}\n\n`
    const bytes = new TextEncoder().encode(body)
    const cuts = [1, 2, 7, 3, 19, 1, 31]
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let offset = 0
        let part = 0
        while (offset < bytes.length) {
          const size = cuts[part % cuts.length] as number
          controller.enqueue(bytes.slice(offset, offset + size))
          offset += size
          part += 1
        }
        controller.close()
      },
    })
    const response = new Response(stream, { headers: { 'x-encrypt-algo': 'sm4-gcm' } })
    expect(await decryptResponseStream(response, session).text()).toBe('data: one\n\ndata: two\n\n')
  })

  it('rejects a tampered ciphertext frame without delivering plaintext', async () => {
    const session = key()
    const parts = encryptedFrame(session, 'data: authenticated', 0).split(':')
    const ciphertext = Buffer.from(parts[2] as string, 'base64')
    ciphertext[0] = (ciphertext[0] as number) ^ 0x80
    parts[2] = ciphertext.toString('base64')
    const response = new Response(`${parts.join(':')}\n\n`, {
      headers: { 'x-encrypt-algo': 'sm4-gcm' },
    })
    await expect(decryptResponseStream(response, session).text()).rejects.toThrow()
  })
})

describe('SM4 fail-closed network behavior', () => {
  it('keeps the existing signed JSON path when disabled', async () => {
    const urls: string[] = []
    let headers: Record<string, string> = {}
    let body = ''
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { headers?: Record<string, string>; body?: unknown }) => {
      urls.push(String(url))
      headers = init?.headers ?? {}
      body = String(init?.body ?? '')
      return new Response('data: {"choices":[{"delta":{"content":"plain"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', { status: 200 })
    }))
    const result = await chatStream(credential, prepared(false))
    expect(result.ok).toBe(true)
    expect(urls).toEqual([`${SNAP_HOST}/api/v2/chat/completions`])
    expect(JSON.parse(body)).toMatchObject({ messages: [{ content: 'do-not-leak' }] })
    expect(headers['content-type']).toBe('application/json')
    expect(headers['x-encrypt-algo']).toBeUndefined()
  })

  it('does not send chat or plaintext when negotiation fails', async () => {
    const chats: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      if (String(url).endsWith('/api/v1/security/key-exchange')) return new Response('unavailable', { status: 500 })
      chats.push(url)
      return new Response('should not be called')
    }))
    const result = await chatStream(credential, prepared(true))
    expect(result).toMatchObject({ ok: false, kind: 'client', status: 400 })
    expect(chats).toHaveLength(0)
  })

  it('forwards unsigned protocol headers on the encrypted path', async () => {
    let currentKey: SessionKey | undefined
    let chatHeaders: Record<string, string> = {}
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { headers?: Record<string, string>; body?: unknown }) => {
      if (String(url).endsWith('/api/v1/security/key-exchange')) {
        const exchanged = keyExchange(init?.body, 'anthropic-key')
        currentKey = exchanged.key
        return exchanged.response
      }
      chatHeaders = init?.headers ?? {}
      if (currentKey === undefined) throw new Error('missing server key')
      return encryptedSse(currentKey)
    }))
    const body = prepared(true)
    body.extraHeaders = { 'anthropic-version': '2023-06-01' }
    const result = await chatStream(credential, body)
    expect(result.ok).toBe(true)
    expect(chatHeaders['anthropic-version']).toBe('2023-06-01')
    expect(chatHeaders['x-encrypt-algo']).toBe('sm4-gcm')
  })

  it.each([
    ['ENCRYPT_DISABLED', 400],
    ['ordinary parameter error', 400],
    ['ordinary server error', 500],
  ])('does not replay %s as plaintext or ciphertext', async (message, status) => {
    let exchanges = 0
    const chats: { headers: Record<string, string>; body: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { headers?: Record<string, string>; body?: unknown }) => {
      if (String(url).endsWith('/api/v1/security/key-exchange')) {
        exchanges += 1
        return keyExchange(init?.body, `k-${exchanges}`).response
      }
      chats.push({ headers: init?.headers ?? {}, body: String(init?.body ?? '') })
      return new Response(message, { status })
    }))
    const result = await chatStream(credential, prepared(true))
    expect(result).toMatchObject({ ok: false, kind: 'client', status })
    expect(exchanges).toBe(1)
    expect(chats).toHaveLength(1)
    expect(chats[0]?.headers['content-type']).toBe('application/octet-stream')
    expect(chats[0]?.body).not.toContain('do-not-leak')
  })

  it('does not replay an encrypted request after a network failure', async () => {
    let exchanges = 0
    let chats = 0
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { body?: unknown }) => {
      if (String(url).endsWith('/api/v1/security/key-exchange')) {
        exchanges += 1
        return keyExchange(init?.body, 'network-key').response
      }
      chats += 1
      throw new TypeError('socket closed')
    }))
    const result = await chatStream(credential, prepared(true))
    expect(result).toMatchObject({ ok: false, kind: 'client', status: 400 })
    if (!result.ok) expect(result.message).toContain('未重放请求或降级明文')
    expect(exchanges).toBe(1)
    expect(chats).toBe(1)
  })

  it('renegotiates an expired key and retries only as ciphertext once', async () => {
    let exchanges = 0
    let chats = 0
    let currentKey: SessionKey | undefined
    const contentTypes: (string | undefined)[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { headers?: Record<string, string>; body?: unknown }) => {
      if (String(url).endsWith('/api/v1/security/key-exchange')) {
        exchanges += 1
        const exchanged = keyExchange(init?.body, `renewed-${exchanges}`)
        currentKey = exchanged.key
        return exchanged.response
      }
      chats += 1
      contentTypes.push(init?.headers?.['content-type'])
      if (chats === 1) return new Response('{"error_code":"ENCRYPT_KEY_EXPIRED"}', { status: 400 })
      if (currentKey === undefined) throw new Error('missing server key')
      return encryptedSse(currentKey)
    }))
    const result = await chatStream(credential, prepared(true))
    expect(result.ok).toBe(true)
    if (result.ok) expect(await new Response(result.stream).text()).toContain('cipher-ok')
    expect(exchanges).toBe(2)
    expect(chats).toBe(2)
    expect(contentTypes).toEqual(['application/octet-stream', 'application/octet-stream'])
  })
})
