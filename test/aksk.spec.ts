import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { refreshTokenMock } = vi.hoisted(() => ({ refreshTokenMock: vi.fn() }))
vi.mock('../src/oauth.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/oauth.ts')>()
  return { ...actual, refreshToken: refreshTokenMock }
})
vi.mock('../src/upstream.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/upstream.ts')>()
  return { ...actual, claimBenefit: vi.fn(async () => {}) }
})

import {
  AKSK_ACCOUNT_ID,
  CodeArtsAccountStore,
  credentialFromOAuth,
  readAccountDocument,
  type CodeArtsCredential,
} from '../src/auth.ts'
import { chatStream, signedGet, SNAP_HOST, type CodeArtsResolved, type PreparedChatBody } from '../src/upstream.ts'
import { CODEARTS_AKSK_PATH, registerCodeArtsStatusRoute } from '../src/web-status.ts'
import { deleteCodeArtsCredential } from '../src/client/credential-actions.ts'

let dir: string
let accountsPath: string

function oauthToken(overrides: Record<string, unknown> = {}): never {
  return {
    securityToken: 'sts-old',
    accessKeyId: 'OAUTH-AK',
    secretAccessKey: 'OAUTH-SK',
    refreshToken: 'refresh-old',
    clientId: 'client-1',
    dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'fixture-x', y: 'fixture-y', d: 'fixture-d' },
    expiration: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    userId: 'uid-a',
    userName: 'tester',
    ...overrides,
  } as never
}

function oauthCredential(userId = 'uid-a', overrides: Record<string, unknown> = {}): CodeArtsCredential {
  return credentialFromOAuth(oauthToken({ userId, userName: userId, ...overrides }))
}

function sseResponse(text = 'ok'): Response {
  return new Response(`data: {"choices":[{"delta":{"content":"${text}"},"finish_reason":null}]}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-codearts-aksk-'))
  accountsPath = join(dir, '.codearts-accounts.json')
  refreshTokenMock.mockReset()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true, maxRetries: 10 })
})

describe('local AK/SK accounts', () => {
  it('coexists with OAuth in rotation and never exposes SK in summaries', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(oauthCredential())
    await store.setAksk('AKIDTEST123456', 'SECRET-VALUE', { label: 'work', securityToken: 'temporary-sts' })

    expect(await store.authMode()).toBe('mixed')
    expect(await store.dispatchIds()).toEqual(['uid-a', AKSK_ACCOUNT_ID])
    expect(JSON.stringify(await store.list())).not.toContain('SECRET-VALUE')
    expect(await store.akskStatus()).toEqual({
      configured: true,
      active: true,
      accessKeyIdMasked: 'AKID****56',
      label: 'work',
    })
    expect(JSON.stringify(await store.akskStatus())).not.toContain('AKIDTEST123456')
    expect(await store.resolve(AKSK_ACCOUNT_ID)).toEqual({
      accountId: AKSK_ACCOUNT_ID,
      token: 'temporary-sts',
      accessKeyId: 'AKIDTEST123456',
      secretAccessKey: 'SECRET-VALUE',
      securityToken: 'temporary-sts',
    })

    await store.setPaused('uid-a', true)
    expect(await store.authMode()).toBe('aksk')
    expect(await store.dispatchIds()).toEqual([AKSK_ACCOUNT_ID])
    await store.setPaused(AKSK_ACCOUNT_ID, true)
    expect(await store.dispatchIds()).toEqual([])
    expect(await store.setPinned(AKSK_ACCOUNT_ID, true)).toBe(true)
    expect(await store.pinnedIds()).toEqual([AKSK_ACCOUNT_ID])
    await store.remove(AKSK_ACCOUNT_ID)
    expect((await new CodeArtsAccountStore(accountsPath).akskStatus()).configured).toBe(false)
  })

  it('queues live AK/SK and flag updates behind the OAuth refresh lock without losing fields', async () => {
    const soon = new Date(Date.now() + 60_000).toISOString()
    const first = new CodeArtsAccountStore(accountsPath)
    const second = new CodeArtsAccountStore(accountsPath)
    await first.upsert(oauthCredential('uid-a', { expiration: soon }))
    let release: (value: unknown) => void = () => {}
    refreshTokenMock.mockImplementation(() => new Promise(resolve => { release = resolve }))
    const pending = first.resolve('uid-a')
    for (let i = 0; i < 200 && refreshTokenMock.mock.calls.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(refreshTokenMock).toHaveBeenCalledTimes(1)

    // 写请求在网络刷新途中到来，但必须等同一把文档锁，不能插入临界区。
    let writesDone = false
    const writes = (async () => {
      await second.setAksk('LIVE-AK', 'LIVE-SK', { label: 'concurrent' })
      await second.setPaused('uid-a', true)
      await second.setPinned('uid-a', true)
    })().then(() => { writesDone = true })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(writesDone).toBe(false)
    release(oauthToken({
      securityToken: 'sts-refreshed',
      refreshToken: 'refresh-rotated-live',
      expiration: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
    }))
    await Promise.all([pending, writes])

    const doc = await readAccountDocument(accountsPath)
    expect(doc?.accounts['uid-a']?.token).toBe('sts-refreshed')
    expect(doc?.accounts['uid-a']?.refreshToken).toBe('refresh-rotated-live')
    expect(doc?.accounts['uid-a']).toMatchObject({ paused: true, pinned: true })
    expect(doc?.aksk).toMatchObject({ accessKeyId: 'LIVE-AK', secretAccessKey: 'LIVE-SK', label: 'concurrent' })
  })

  it('lets a clear requested during the network refresh wait and then win', async () => {
    const soon = new Date(Date.now() + 60_000).toISOString()
    const first = new CodeArtsAccountStore(accountsPath)
    const second = new CodeArtsAccountStore(accountsPath)
    await first.upsert(oauthCredential('uid-a', { expiration: soon }))
    let release: (value: unknown) => void = () => {}
    refreshTokenMock.mockImplementation(() => new Promise(resolve => { release = resolve }))
    const pending = first.resolve('uid-a')
    for (let i = 0; i < 200 && refreshTokenMock.mock.calls.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const clearing = second.clear()
    release(oauthToken({ securityToken: 'refresh-commits-before-clear', refreshToken: 'refresh-commits-before-clear' }))
    await Promise.all([pending, clearing])

    const doc = await readAccountDocument(accountsPath)
    expect(doc?.accounts).toEqual({})
    expect(doc?.aksk).toBeUndefined()
  })

  it('serializes independent upsert/pause/pin/AKSK writers without losing fields', async () => {
    const stores = Array.from({ length: 4 }, () => new CodeArtsAccountStore(accountsPath))
    await stores[0]!.upsert(oauthCredential())
    await Promise.all([
      stores[0]!.upsert(oauthCredential('uid-b')),
      stores[1]!.setPaused('uid-a', true),
      stores[2]!.setPinned('uid-a', true),
      stores[3]!.setAksk('PARALLEL-AK', 'PARALLEL-SK'),
    ])

    const doc = await readAccountDocument(accountsPath)
    expect(doc?.order).toEqual(expect.arrayContaining(['uid-a', 'uid-b']))
    expect(doc?.accounts['uid-a']).toMatchObject({ paused: true, pinned: true, refreshToken: 'refresh-old' })
    expect(doc?.accounts['uid-b']?.refreshToken).toBe('refresh-old')
    expect(doc?.aksk?.secretAccessKey).toBe('PARALLEL-SK')
  })
})

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

function akskRoute(store: CodeArtsAccountStore): Handler {
  let route: Handler | undefined
  const ctx = {
    effect: (fn: () => () => void) => fn(),
    webServer: {
      register: ({ path, handler }: { path: string; handler: Handler }) => {
        if (path === CODEARTS_AKSK_PATH) route = handler
        return () => {}
      },
    },
  }
  registerCodeArtsStatusRoute(ctx as never, { store, models: () => [] })
  if (route === undefined) throw new Error('AK/SK route not mounted')
  return route
}

function req(body: string): IncomingMessage {
  return {
    method: 'POST',
    url: CODEARTS_AKSK_PATH,
    headers: { 'content-type': 'application/json' },
    on(event: string, callback: (chunk?: Buffer) => void) {
      if (event === 'data') callback(Buffer.from(body))
      if (event === 'end') callback()
    },
    destroy() {},
  } as unknown as IncomingMessage
}

describe('/api/codearts/aksk', () => {
  it('returns masked AK and no SK/security token', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    const handler = await akskRoute(store)
    let status = 0
    let payload = ''
    const res = {
      writeHead: (code: number) => { status = code },
      end: (chunk?: string) => { payload = chunk ?? '' },
    } as unknown as ServerResponse
    await handler(req(JSON.stringify({ accessKeyId: 'AKIDTEST123456', secretAccessKey: 'ROUTE-SK', securityToken: 'ROUTE-ST' })), res)
    expect(status).toBe(200)
    const parsed = JSON.parse(payload) as Record<string, unknown>
    expect(parsed).toMatchObject({ authMode: 'aksk', aksk: { accessKeyIdMasked: 'AKID****56' } })
    expect(payload).not.toContain('ROUTE-SK')
    expect(payload).not.toContain('ROUTE-ST')
    expect(payload).not.toContain('AKIDTEST123456')
  })
})

describe('credential deletion client errors', () => {
  it.each([
    ['OAuth account', '/api/codearts/accounts?id=uid-a'],
    ['AK/SK', CODEARTS_AKSK_PATH],
  ])('surfaces the server error.message for a 500 deleting %s', async (_name, path) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: '账号文档正在被另一个进程修改，请稍后重试' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const error = await deleteCodeArtsCredential(path).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('账号文档正在被另一个进程修改，请稍后重试')
    expect(fetchMock).toHaveBeenCalledWith(path, { method: 'DELETE' })
  })
})

describe('AK/SK-only request signing', () => {
  const credential: CodeArtsResolved = {
    token: '',
    accessKeyId: 'MANUAL-AK',
    secretAccessKey: 'MANUAL-SK',
    securityToken: '',
  }

  it('omits empty token headers on signed GET and signs the actual request', async () => {
    let headers: Record<string, string> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      headers = init?.headers ?? {}
      return new Response('{}', { status: 200 })
    }))
    expect((await signedGet(`${SNAP_HOST}/v1/model/builtin`, credential, 'PromptCenter')).ok).toBe(true)
    expect(headers['x-auth-token']).toBeUndefined()
    expect(headers['x-security-token']).toBeUndefined()
    expect(headers.authorization).toMatch(/^SDK-HMAC-SHA256 Access=MANUAL-AK,/)
    expect(headers['x-sdk-content-sha256']).toMatch(/^[0-9a-f]{64}$/)
  })

  it('signs chat with manual AK/SK and does not send empty token headers', async () => {
    let headers: Record<string, string> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      headers = init?.headers ?? {}
      return sseResponse()
    }))
    const prepared: PreparedChatBody = {
      url: `${SNAP_HOST}/api/v2/chat/completions`,
      body: JSON.stringify({ model: 'GLM-5.2', messages: [{ role: 'user', content: 'hi' }] }),
      model: 'GLM-5.2',
      chatId: '0123456789abcdef0123456789abcdef',
      promptTokens: 1,
    }
    const result = await chatStream(credential, prepared)
    expect(result.ok).toBe(true)
    if (result.ok) await result.stream.cancel()
    expect(headers['x-auth-token']).toBeUndefined()
    expect(headers['x-security-token']).toBeUndefined()
    expect(headers.authorization).toMatch(/^SDK-HMAC-SHA256 Access=MANUAL-AK,/)
  })
})
