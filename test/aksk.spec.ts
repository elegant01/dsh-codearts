import { mkdtemp, rm, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AKSK_ACCOUNT_ID,
  CodeArtsAccountStore,
  credentialFromOAuth,
  readAccountDocument,
  writeJsonAtomic,
  type CodeArtsCredential,
} from '../src/auth.ts'
import { createCodeArtsShim } from '../src/shim.ts'
import { SNAP_HOST, chatStream, signedGet, type CodeArtsResolved, type PreparedChatBody } from '../src/upstream.ts'
import { CODEARTS_AKSK_PATH, CODEARTS_STATUS_PATH, registerCodeArtsStatusRoute } from '../src/web-status.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

function mountRoutes(deps: Parameters<typeof registerCodeArtsStatusRoute>[1]): Map<string, Handler> {
  const routes = new Map<string, Handler>()
  const ctx = {
    effect: (fn: () => () => void) => fn(),
    webServer: {
      register: ({ path, handler }: { path: string; handler: Handler }) => {
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
  }
  registerCodeArtsStatusRoute(ctx as never, deps)
  return routes
}

function mockReq(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: string,
): IncomingMessage {
  const req: Record<string, unknown> = { method, url, headers: { host: '127.0.0.1:3080', ...headers } }
  if (body !== undefined) {
    req.on = (event: string, callback: (chunk?: Buffer) => void): unknown => {
      if (event === 'data') callback(Buffer.from(body))
      if (event === 'end') callback()
      return req
    }
    req.destroy = (): void => {}
  }
  return req as unknown as IncomingMessage
}

function mockRes(): { res: ServerResponse; status: () => number; body: () => Record<string, unknown> | undefined } {
  let status = 0
  let payload = ''
  const res = {
    writeHead: (code: number) => { status = code },
    end: (chunk?: string) => { payload = chunk ?? '' },
  } as unknown as ServerResponse
  return {
    res,
    status: () => status,
    body: () => (payload === '' ? undefined : JSON.parse(payload) as Record<string, unknown>),
  }
}

async function call(
  handler: Handler,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  requestBody?: string,
): Promise<{ status: number; body: Record<string, unknown> | undefined; text: string }> {
  const { res, status, body } = mockRes()
  await handler(mockReq(method, url, headers, requestBody), res)
  return { status: status(), body: body(), text: '' }
}

function oauthCredential(userId: string): CodeArtsCredential {
  return credentialFromOAuth({
    securityToken: `sts-${userId}`,
    accessKeyId: 'AKID',
    secretAccessKey: 'SK',
    refreshToken: 'r',
    clientId: 'c',
    dpopPrivateKey: { kty: 'EC', crv: 'P-256' },
    expiration: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    userId,
    userName: userId,
  } as never)
}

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

let dir: string
let accountsPath: string
let store: CodeArtsAccountStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-codearts-aksk-'))
  accountsPath = join(dir, '.codearts-accounts.json')
  store = new CodeArtsAccountStore(accountsPath)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true, maxRetries: 10 })
})

describe('local AK/SK credential store', () => {
  it('saves AK/SK to disk (0600), masks it in summaries and exposes no SK', async () => {
    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE', { label: 'work' })
    if (process.platform !== 'win32') {
      const statMode = (await stat(accountsPath)).mode & 0o777
      expect(statMode).toBe(0o600)
    }

    const reopened = new CodeArtsAccountStore(accountsPath)
    expect(await reopened.authMode()).toBe('aksk')
    expect(await reopened.ids()).toEqual([AKSK_ACCOUNT_ID])
    const summary = (await reopened.list())[0]
    expect(summary).toMatchObject({
      id: AKSK_ACCOUNT_ID,
      label: 'work',
      stale: false,
      signable: true,
      paused: false,
      pinned: false,
      source: 'aksk',
    })
    expect(JSON.stringify(summary)).not.toContain('SECRET-VALUE')
    expect(JSON.stringify(await reopened.akskStatus())).not.toContain('AKIDTEST123456')
    expect(await reopened.akskStatus()).toEqual({
      configured: true,
      active: true,
      accessKeyIdMasked: 'AKID****56',
      label: 'work',
    })
    expect(await reopened.resolve(AKSK_ACCOUNT_ID)).toEqual({
      token: '',
      accessKeyId: 'AKIDTEST123456',
      secretAccessKey: 'SECRET-VALUE',
      securityToken: '',
    })
    const doc = await readAccountDocument(accountsPath)
    expect(doc?.aksk?.accessKeyId).toBe('AKIDTEST123456')
  })

  it('preserves an OAuth refresh token rotated on disk while saving AK/SK', async () => {
    await store.upsert(oauthCredential('uid-a'))
    const before = await readAccountDocument(accountsPath)
    const cred = before?.accounts['uid-a']
    expect(cred).toBeDefined()
    await writeJsonAtomic(accountsPath, {
      version: 1,
      order: before?.order ?? ['uid-a'],
      accounts: {
        ...before?.accounts,
        'uid-a': { ...cred!, refreshToken: 'rotated-by-keeper' },
      },
    })

    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE')
    const after = await readAccountDocument(accountsPath)
    expect(after?.accounts['uid-a']?.refreshToken).toBe('rotated-by-keeper')
    expect(after?.aksk?.accessKeyId).toBe('AKIDTEST123456')
  })

  it('keeps optional securityToken and passes it through', async () => {
    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE', { securityToken: 'sts-1' })
    expect(await store.resolve(AKSK_ACCOUNT_ID)).toEqual({
      token: 'sts-1',
      accessKeyId: 'AKIDTEST123456',
      secretAccessKey: 'SECRET-VALUE',
      securityToken: 'sts-1',
    })
  })

  it('coexists with OAuth accounts and switches to AK/SK when OAuth is paused', async () => {
    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE')
    await store.upsert(oauthCredential('uid-a'))

    // Both enabled: both are in the pool; no OAuth-only exclusivity.
    expect(await store.authMode()).toBe('mixed')
    expect(await store.ids()).toEqual(['uid-a', AKSK_ACCOUNT_ID])
    expect((await store.list()).map(account => account.id)).toEqual(['uid-a', AKSK_ACCOUNT_ID])
    expect(await store.akskStatus()).toMatchObject({ configured: true, active: true })
    expect(await store.dispatchIds()).toEqual(['uid-a', AKSK_ACCOUNT_ID])

    // Turn the OAuth account off via its switch: AK/SK must be dispatched.
    await store.setPaused('uid-a', true)
    expect(await store.authMode()).toBe('aksk')
    expect(await store.dispatchIds()).toEqual([AKSK_ACCOUNT_ID])

    // Removing OAuth leaves AK/SK as the sole account.
    await store.remove('uid-a')
    expect(await store.authMode()).toBe('aksk')
    expect(await store.ids()).toEqual([AKSK_ACCOUNT_ID])
    expect((await store.list()).map(account => account.id)).toEqual([AKSK_ACCOUNT_ID])
    expect(await store.akskStatus()).toMatchObject({ configured: true, active: true })
  })

  it('ignores a legacy manual token when AK/SK is present', async () => {
    await store.set('legacy-token')
    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE')
    expect(await store.authMode()).toBe('aksk')
    expect(await store.ids()).toEqual([AKSK_ACCOUNT_ID])
  })

  it('supports pause/pin/remove/clear for the aksk virtual account', async () => {
    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE')
    expect(await store.setPaused(AKSK_ACCOUNT_ID, true)).toBe(true)
    expect(await store.setPinned(AKSK_ACCOUNT_ID, true)).toBe(true)
    expect(await store.pausedIds()).toEqual([AKSK_ACCOUNT_ID])
    expect(await store.pinnedIds()).toEqual([AKSK_ACCOUNT_ID])
    expect(await store.dispatchIds()).toEqual([])
    expect((await store.list())[0]).toMatchObject({ paused: true, pinned: true })

    await store.remove(AKSK_ACCOUNT_ID)
    expect(await store.authMode()).toBe('none')
    expect(await store.ids()).toEqual([])

    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE')
    await store.upsert(oauthCredential('uid-a'))
    await store.clear()
    expect(await store.authMode()).toBe('none')
    expect(await store.ids()).toEqual([])
  })

  it('never refreshes AK/SK in keepAlive', async () => {
    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE')
    expect(await store.keepAlive()).toEqual({ checked: 0, refreshed: 0, needsLogin: [] })
  })
})

describe('/api/codearts/aksk route', () => {
  it('saves and clears AK/SK with masked status output', async () => {
    const revived: string[] = []
    const routes = mountRoutes({
      store,
      models: () => [],
      reviveAccount: id => revived.push(id),
    })
    const handler = routes.get(CODEARTS_AKSK_PATH)!

    const saved = await call(handler, 'POST', CODEARTS_AKSK_PATH, {
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
      'content-type': 'application/json',
    }, JSON.stringify({ accessKeyId: 'AKIDTEST123456', secretAccessKey: 'SUPERSECRET', label: 'ops' }))
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({
      authMode: 'aksk',
      aksk: { configured: true, active: true, accessKeyIdMasked: 'AKID****56', label: 'ops' },
    })
    expect(JSON.stringify(saved.body)).not.toContain('SUPERSECRET')
    expect(revived).toEqual([AKSK_ACCOUNT_ID])

    const status = await call(routes.get(CODEARTS_STATUS_PATH)!, 'GET', CODEARTS_STATUS_PATH, {
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
    })
    expect(status.status).toBe(200)
    expect(status.body).toMatchObject({ status: 'signed-in', authMode: 'aksk' })

    const removed = await call(handler, 'DELETE', CODEARTS_AKSK_PATH, {
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
    })
    expect(removed.status).toBe(200)
    expect(removed.body).toMatchObject({
      status: 'signed-out',
      authMode: 'none',
      aksk: { configured: false, active: false },
    })
  })

  it('validates input and leaves host/origin admission to the DSH webserver', async () => {
    const routes = mountRoutes({ store, models: () => [] })
    const handler = routes.get(CODEARTS_AKSK_PATH)!

    const crossOrigin = await call(handler, 'POST', CODEARTS_AKSK_PATH, {
      host: '127.0.0.1:3080',
      origin: 'http://evil.example',
      'content-type': 'application/json',
    }, JSON.stringify({ accessKeyId: 'AK', secretAccessKey: 'SK' }))
    // The host webserver already enforced trusted Host/Origin before this route.
    expect(crossOrigin.status).toBe(200)
    await store.clear()

    const missing = await call(handler, 'POST', CODEARTS_AKSK_PATH, {
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
      'content-type': 'application/json',
    }, JSON.stringify({ accessKeyId: 'AK' }))
    expect(missing.status).toBe(400)
    expect(await store.authMode()).toBe('none')
  })
})

describe('AK/SK request headers (no STS token)', () => {
  const aksk: CodeArtsResolved = {
    token: '',
    accessKeyId: 'AKID',
    secretAccessKey: 'SK',
    securityToken: '',
  }

  it('omits x-auth-token / X-Security-Token but signs with AK/SK on signedGet', async () => {
    let captured: Record<string, string> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      captured = init?.headers ?? {}
      return new Response('{}', { status: 200 })
    }))
    const res = await signedGet(`${SNAP_HOST}/v1/model/builtin`, aksk, 'PromptCenter')
    expect(res.ok).toBe(true)
    expect(captured['x-auth-token']).toBeUndefined()
    expect(captured['x-security-token']).toBeUndefined()
    expect(captured['authorization']).toMatch(/^SDK-HMAC-SHA256 Access=AKID,/)
  })

  it('still sends the security token header when present', async () => {
    let captured: Record<string, string> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      captured = init?.headers ?? {}
      return new Response('{}', { status: 200 })
    }))
    const withSt: CodeArtsResolved = { token: 'sts', accessKeyId: 'AKID', secretAccessKey: 'SK', securityToken: 'sts' }
    await signedGet(`${SNAP_HOST}/v1/model/builtin`, withSt, 'PromptCenter')
    // signedGet 只发 AK/SK 签名 + X-Security-Token，不带 x-auth-token。
    expect(captured['x-auth-token']).toBeUndefined()
    expect(captured['x-security-token']).toBe('sts')
  })

  it('chatStream omits both headers without a security token and works end-to-end through the shim', async () => {
    const capturedHeaders: Record<string, string>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      capturedHeaders.push(init?.headers ?? {})
      return sseResponse([
        'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
        'data: [DONE]\n\n',
      ])
    }))
    const prepared: PreparedChatBody = {
      url: `${SNAP_HOST}/api/v2/chat/completions`,
      body: JSON.stringify({ model: 'GLM-5.2', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      model: 'GLM-5.2',
      chatId: '0123456789abcdef0123456789abcdef',
      promptTokens: 1,
    }
    const result = await chatStream(aksk, prepared)
    expect(result.ok).toBe(true)
    if (result.ok) await result.stream.cancel().catch(() => {})
    expect(capturedHeaders[0]?.['x-auth-token']).toBeUndefined()
    expect(capturedHeaders[0]?.['x-security-token']).toBeUndefined()
    expect(capturedHeaders[0]?.['authorization']).toMatch(/^SDK-HMAC-SHA256 Access=AKID,/)

    // Full shim path with a real account store holding only AK/SK.
    await store.setAksk('AKIDTEST', 'SKTEST')
    capturedHeaders.length = 0
    const shim = createCodeArtsShim({
      store,
      catalog: {
        current: () => [{ id: 'GLM-5.2', name: 'GLM-5.2', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true }],
      } as never,
    })
    await shim.ready
    const port = Number(new URL(shim.baseUrl()).port)
    const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const payload = JSON.stringify({ model: 'GLM-5.2', stream: true, messages: [{ role: 'user', content: 'hi' }] })
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${shim.token()}`,
          'content-type': 'application/json',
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
    await shim.close()
    expect(response.status).toBe(200)
    expect(response.text).toContain('"content":"hi"')
    expect(capturedHeaders[0]?.['x-auth-token']).toBeUndefined()
    expect(capturedHeaders[0]?.['x-security-token']).toBeUndefined()
    expect(capturedHeaders[0]?.['authorization']).toMatch(/^SDK-HMAC-SHA256 Access=AKIDTEST,/)
  })

  it('dispatches AK/SK when the only OAuth account is switched off', async () => {
    await store.setAksk('AKIDAKSK', 'SKAKSK')
    await store.upsert(oauthCredential('uid-a'))
    await store.setPaused('uid-a', true)
    expect(await store.dispatchIds()).toEqual([AKSK_ACCOUNT_ID])

    let captured: Record<string, string> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      captured = init?.headers ?? {}
      return sseResponse([
        'data: {"choices":[{"index":0,"delta":{"content":"aksk"},"finish_reason":null}]}\n\n',
        'data: [DONE]\n\n',
      ])
    }))
    const shim = createCodeArtsShim({
      store,
      catalog: {
        current: () => [{ id: 'GLM-5.2', name: 'GLM-5.2', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true }],
      } as never,
    })
    await shim.ready
    try {
      const port = Number(new URL(shim.baseUrl()).port)
      const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const payload = JSON.stringify({ model: 'GLM-5.2', stream: true, messages: [{ role: 'user', content: 'hi' }] })
        const req = httpRequest({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/v1/chat/completions',
          headers: {
            host: `127.0.0.1:${port}`,
            authorization: `Bearer ${shim.token()}`,
            'content-type': 'application/json',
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
      expect(response.status).toBe(200)
      expect(response.text).toContain('"content":"aksk"')
      expect(captured['x-auth-token']).toBeUndefined()
      expect(captured['authorization']).toMatch(/^SDK-HMAC-SHA256 Access=AKIDAKSK,/)
    } finally {
      await shim.close()
    }
  })
})
