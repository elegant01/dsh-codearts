import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** 可手动兑现的 promise，用来驱动假登录会话。 */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const { startLoginMock, identityMock } = vi.hoisted(() => ({
  startLoginMock: vi.fn(),
  identityMock: vi.fn(async (): Promise<unknown> => null),
}))

vi.mock('../src/oauth.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/oauth.ts')>()
  return { ...actual, startLogin: startLoginMock }
})

// 登录成功后 web-status 会立刻问一次上游身份。真实实现是带签名的网络请求
// （最长等 8s），在 CI 上会拖过 vi.waitFor 默认的 1s 超时，让「迟到的轮询必须
// 拿到 done」这条回归测试误报成 idle。这里默认让它立刻返回 null，走「拿不到身份
// 就退回 token.userId」的既有分支；需要验证「重新登录时身份对不上」的分支再
// 单独给某个测试设置返回值。
vi.mock('../src/upstream.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/upstream.ts')>()
  return { ...actual, fetchCallerIdentity: identityMock }
})

import { CodeArtsAccountStore, credentialFromOAuth } from '../src/auth.ts'
import {
  clearBenefitBlocked,
  clearModelUnavailable,
  isBenefitBlocked,
  markBenefitBlocked,
  markModelUnavailable,
  modelUnavailableReason,
  setDiscoveredBenefitModels,
} from '../src/catalog.ts'
import {
  CODEARTS_ACCOUNTS_PATH,
  CODEARTS_CLAIM_PATH,
  CODEARTS_CONCURRENCY_PATH,
  CODEARTS_CONTEXT_WINDOW_PATH,
  CODEARTS_DOCTOR_PATH,
  CODEARTS_LOGIN_CALLBACK_PATH,
  CODEARTS_LOGIN_PATH,
  CODEARTS_LOGIN_STATUS_PATH,
  CODEARTS_MAX_TOKENS_PATH,
  CODEARTS_MODELS_SELECTION_PATH,
  CODEARTS_QUEUE_PATH,
  CODEARTS_REFRESH_MODELS_PATH,
  CODEARTS_STATUS_PATH,
  CODEARTS_DOCK_PATH,
  CODEARTS_KEEPER_STOP_PATH,
  CODEARTS_TEST_MODEL_PATH,
  CODEARTS_TOKEN_PATH,
  registerCodeArtsStatusRoute,
  summarizeClaims,
  DEFAULT_DOCK_FLAGS,
  type CodeArtsClaimResult,
  type CodeArtsDockFlags,
} from '../src/web-status.ts'

/**
 * 路由层的测试：直接驱动注册进去的 handler，不经过 socket —— handler 只用到
 * method / url / headers 和 writeHead / end，用最小替身就够，比开真端口快得多。
 */

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

/** 捕获 registerCodeArtsStatusRoute 注册的每个路由。 */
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
  localAddress?: string,
): IncomingMessage {
  const req: Record<string, unknown> = { method, url, headers: { host: '127.0.0.1:3080', ...headers } }
  if (localAddress !== undefined) req.socket = { localAddress }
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
  localAddress?: string,
): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
  const { res, status, body } = mockRes()
  await handler(mockReq(method, url, headers, requestBody, localAddress), res)
  return { status: status(), body: body() }
}

const LOOPBACK = 'http://127.0.0.1:3080'

let dir: string
let store: CodeArtsAccountStore
let routes: Map<string, Handler>

function credential(userId: string) {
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

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-codearts-routes-'))
  store = new CodeArtsAccountStore(join(dir, '.codearts-accounts.json'))
  routes = mountRoutes({ store, models: () => [] })
  startLoginMock.mockReset()
  identityMock.mockReset()
  identityMock.mockResolvedValue(null)
})

afterEach(async () => {
  // Windows 上原子写落盘的句柄可能还没释放，直接 rmdir 会以 EBUSY 偶发失败 ——
  // 断言其实已经过了，挂掉的是收尾。让它自己重试。
  await rm(dir, { recursive: true, force: true, maxRetries: 10 })
})

/** 一次假登录：startLogin 返回一个由测试手动控制的会话。 */
function fakeLogin(
  url = 'https://codearts.huaweicloud.com/portal/authorize?fake=1',
  submitCallbackUrl: (callback: string) => { ok: true } | { ok: false; error: string } = () => ({ ok: true }),
) {
  const outcome = deferred<Parameters<typeof credentialFromOAuth>[0]>()
  startLoginMock.mockResolvedValue({
    url,
    port: 49000,
    promise: outcome.promise,
    close: () => {},
    submitCallbackUrl,
  })
  return outcome
}

const POST = 'POST'
const GET = 'GET'

describe('login flow', () => {
  const poll = (url: string): Promise<{ status: number; body: Record<string, unknown> | undefined }> =>
    call(routes.get(CODEARTS_LOGIN_STATUS_PATH)!, GET, `${CODEARTS_LOGIN_STATUS_PATH}?url=${encodeURIComponent(url)}`)

  it('reports pending while the login is in flight', async () => {
    const outcome = fakeLogin()
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, CODEARTS_LOGIN_PATH)
    const res = await poll('https://codearts.huaweicloud.com/portal/authorize?fake=1')
    expect(res.body?.status).toBe('pending')
    expect(startLoginMock).toHaveBeenCalledTimes(1)
  })

  // 回归守卫：这是用户实际撞到的 bug。旧实现里，登录完成只会把「done」交给
  // 当时正好在等的那一个轮询；它兑现后所有叠着的回调还会把会话从表里删掉，
  // 于是下一次轮询只拿到 'idle'，客户端不处理 idle，按钮永远停在「登录中」。
  // 现在终态被服务端记住，**第一个**迟到的轮询必须拿到 done。
  it('delivers done to a poll that arrives after the login completed', async () => {
    const outcome = fakeLogin()
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, CODEARTS_LOGIN_PATH)
    outcome.resolve({
      securityToken: 'sts', accessKeyId: '', secretAccessKey: '', refreshToken: 'r',
      clientId: 'c', dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
      expiration: new Date(Date.now() + 3600_000).toISOString(), userId: 'uid-new', userName: 'tester',
    } as never)

    // 终态在落库（异步文件写）完成后才记录；idle 不会消费 recent，所以持续轮询
    // 直到拿到 done —— 旧实现里迟到的轮询永远只能拿到 idle，这里会超时报错。
    await vi.waitFor(async () => {
      expect((await poll('https://codearts.huaweicloud.com/portal/authorize?fake=1')).body?.status).toBe('done')
    })
    expect(await store.ids()).toEqual(['uid-new'])
  })

  it('persists the account exactly once no matter how many polls race the settle', async () => {
    const outcome = fakeLogin()
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, CODEARTS_LOGIN_PATH)
    // 兑现前先叠几个轮询（真实场景：卡片每 1.5s 一次，登录瞬间往往叠着好几个）
    const p1 = poll('https://codearts.huaweicloud.com/portal/authorize?fake=1')
    const p2 = poll('https://codearts.huaweicloud.com/portal/authorize?fake=1')
    outcome.resolve({
      securityToken: 'sts', accessKeyId: '', secretAccessKey: '', refreshToken: 'r',
      clientId: 'c', dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
      expiration: new Date(Date.now() + 3600_000).toISOString(), userId: 'uid-new', userName: 'tester',
    } as never)
    await Promise.all([p1, p2])
    // 落库是异步文件写，等它真正完成再断言。
    await vi.waitFor(async () => {
      expect(await store.ids()).toEqual(['uid-new'])
    })
  })

  it('reports error when the login fails', async () => {
    const outcome = fakeLogin()
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, CODEARTS_LOGIN_PATH)
    outcome.reject(new Error('exchange failed'))
    await new Promise(r => setImmediate(r))
    expect((await poll('https://codearts.huaweicloud.com/portal/authorize?fake=1')).body?.status).toBe('error')
  })

  it('reports idle for a session that never existed', async () => {
    expect((await poll('https://nope.example/')).body?.status).toBe('idle')
  })

  // issue #26：远程部署时浏览器回调落在用户本机，卡片把地址栏里的回调地址粘回来。
  it('hands a pasted callback URL to the active login session', async () => {
    const submit = vi.fn((_callback: string) => ({ ok: true as const }))
    fakeLogin(undefined, submit)
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, CODEARTS_LOGIN_PATH)
    const sessionUrl = 'https://codearts.huaweicloud.com/portal/authorize?fake=1'
    const callback = 'http://127.0.0.1:49000/oauth/callback?code=abc&state=x'
    const res = await call(
      routes.get(CODEARTS_LOGIN_CALLBACK_PATH)!,
      POST,
      `${CODEARTS_LOGIN_CALLBACK_PATH}?url=${encodeURIComponent(sessionUrl)}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ callback }),
    )
    expect(res.status).toBe(200)
    expect(res.body?.status).toBe('submitted')
    expect(submit).toHaveBeenCalledWith(callback)
  })

  it('rejects a callback URL the session cannot parse', async () => {
    fakeLogin(undefined, () => ({ ok: false, error: '回调地址里没有 code 参数' }))
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, CODEARTS_LOGIN_PATH)
    const sessionUrl = 'https://codearts.huaweicloud.com/portal/authorize?fake=1'
    const res = await call(
      routes.get(CODEARTS_LOGIN_CALLBACK_PATH)!,
      POST,
      `${CODEARTS_LOGIN_CALLBACK_PATH}?url=${encodeURIComponent(sessionUrl)}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ callback: 'http://127.0.0.1:49000/oauth/callback' }),
    )
    expect(res.status).toBe(400)
    expect(res.body?.error).toContain('code')
  })

  it('answers 404 for an unknown login session', async () => {
    const res = await call(
      routes.get(CODEARTS_LOGIN_CALLBACK_PATH)!,
      POST,
      `${CODEARTS_LOGIN_CALLBACK_PATH}?url=${encodeURIComponent('https://nope.example/')}`,
      { 'content-type': 'application/json' },
      JSON.stringify({ callback: 'http://127.0.0.1:49000/oauth/callback?code=abc' }),
    )
    expect(res.status).toBe(404)
  })

  // issue #1：账号被禁用后，「重新登录」必须把池里的 disabled 清掉，否则登录也救不回来。
  it('revives the account in the pool once the login lands', async () => {
    const revived: string[] = []
    routes = mountRoutes({ store, models: () => [], reviveAccount: id => revived.push(id) })
    const outcome = fakeLogin()
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, CODEARTS_LOGIN_PATH)
    outcome.resolve({
      securityToken: 'sts', accessKeyId: '', secretAccessKey: '', refreshToken: 'r',
      clientId: 'c', dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
      expiration: new Date(Date.now() + 3600_000).toISOString(), userId: 'uid-new', userName: 'tester',
    } as never)

    // 身份探测被 mock 成 null → 退回 token 里的键；revive 的必须是落库的那个 id。
    await vi.waitFor(async () => {
      expect(await store.ids()).toHaveLength(1)
      expect(revived).toHaveLength(1)
    })
    expect(revived).toEqual(await store.ids())
  })
})

// 用户诉求（issue）：账号过期时界面上只有「删除」，删了再加回来会把顺序和备注
// 弄丢。现在每个账号都能「重新登录」，凭证写回原条目。
describe('relogin an existing account', () => {
  const URL = 'https://codearts.huaweicloud.com/portal/authorize?fake=1'
  const poll = (): Promise<{ status: number; body: Record<string, unknown> | undefined }> =>
    call(routes.get(CODEARTS_LOGIN_STATUS_PATH)!, GET, `${CODEARTS_LOGIN_STATUS_PATH}?url=${encodeURIComponent(URL)}`)

  /** 轮询到终态为止；idle 不消费终态记录，所以可以安全重试。 */
  async function pollUntilDone(): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {}
    await vi.waitFor(async () => {
      body = (await poll()).body ?? {}
      expect(body.status).toBe('done')
    })
    return body
  }

  function token(userId: string, userName: string) {
    return {
      securityToken: `sts-${userId}-new`, accessKeyId: '', secretAccessKey: '', refreshToken: 'r2',
      clientId: 'c', dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
      expiration: new Date(Date.now() + 3600_000).toISOString(), userId, userName,
    } as never
  }

  it('writes the fresh credential back to the same entry', async () => {
    await store.upsert(credential('uid-a'))
    const outcome = fakeLogin()
    const res = await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, `${CODEARTS_LOGIN_PATH}?account=uid-a`)
    expect(res.status).toBe(200)
    outcome.resolve(token('uid-a', 'alice'))

    const body = await pollUntilDone()
    expect(body.replaced).toBe(true)
    expect(body.conflict).toBe(false)
    // 还是同一条，token 换成了新的 —— 没有第二条账号。
    expect(await store.ids()).toEqual(['uid-a'])
    expect((await store.credential('uid-a'))?.token).toBe('sts-uid-a-new')
    // 备注沿用原条目，不会因为重登被清掉。
    expect((await store.credential('uid-a'))?.label).toBe('uid-a')
  })

  it('adds a new account when the relogin turns out to be someone else', async () => {
    await store.upsert(credential('uid-a'))
    identityMock.mockResolvedValue({ userId: 'uid-b', userName: 'bob', domainId: 'd' })
    const outcome = fakeLogin()
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, `${CODEARTS_LOGIN_PATH}?account=uid-a`)
    outcome.resolve(token('uid-b', 'bob'))

    const body = await pollUntilDone()
    expect(body.conflict).toBe(true)
    // 原账号一个字节都没动，新账号另起一条。
    expect((await store.credential('uid-a'))?.token).toBe('sts-uid-a')
    expect((await store.credential('uid-b'))?.token).toBe('sts-uid-b-new')
    expect((await store.ids()).sort()).toEqual(['uid-a', 'uid-b'])
  })

  // 没有 account 参数就是原来的「添加账号」，行为必须完全不变。
  it('keeps plain add-account behaviour without the account parameter', async () => {
    await store.upsert(credential('uid-a'))
    const outcome = fakeLogin()
    await call(routes.get(CODEARTS_LOGIN_PATH)!, POST, CODEARTS_LOGIN_PATH)
    outcome.resolve(token('uid-b', 'bob'))

    await pollUntilDone()
    expect((await store.credential('uid-a'))?.token).toBe('sts-uid-a')
    expect((await store.credential('uid-b'))?.token).toBe('sts-uid-b-new')
  })
})

describe('POST /api/codearts/token', () => {
  // 手工贴 token 同样是凭据换新：「手工」账号被禁用后，贴新 token 要立刻能用。
  it('revives the manual account after a token is pasted', async () => {
    const revived: string[] = []
    routes = mountRoutes({ store, models: () => [], reviveAccount: id => revived.push(id) })

    const res = await call(
      routes.get(CODEARTS_TOKEN_PATH)!,
      POST,
      CODEARTS_TOKEN_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ token: 'pasted' }),
    )

    expect(res.status).toBe(200)
    expect(revived).toEqual(['manual'])
  })
})


describe('DELETE /api/codearts/accounts', () => {
  it('removes the named account and answers with the fresh status document', async () => {
    await store.upsert(credential('uid-a'))
    await store.upsert(credential('uid-b'))

    const res = await call(routes.get(CODEARTS_ACCOUNTS_PATH)!, 'DELETE', `${CODEARTS_ACCOUNTS_PATH}?id=uid-a`)

    expect(res.status).toBe(200)
    expect(await store.ids()).toEqual(['uid-b'])
    expect((res.body?.accounts as { id: string }[]).map(a => a.id)).toEqual(['uid-b'])
  })

  it('rejects a request with no id', async () => {
    const res = await call(routes.get(CODEARTS_ACCOUNTS_PATH)!, 'DELETE', CODEARTS_ACCOUNTS_PATH)
    expect(res.status).toBe(400)
  })

  it('rejects a non-DELETE/POST method', async () => {
    const res = await call(routes.get(CODEARTS_ACCOUNTS_PATH)!, 'PUT', CODEARTS_ACCOUNTS_PATH)
    expect(res.status).toBe(405)
  })

  // 改状态的路由：只校验 Host 不够，DNS-rebinding 页面也能把 Host 写成 127.0.0.1。
  it('rejects a cross-origin request', async () => {
    await store.upsert(credential('uid-a'))
    const res = await call(
      routes.get(CODEARTS_ACCOUNTS_PATH)!,
      'DELETE',
      `${CODEARTS_ACCOUNTS_PATH}?id=uid-a`,
      { origin: 'http://evil.example' },
    )
    expect(res.status).toBe(403)
    expect(await store.ids()).toEqual(['uid-a'])
  })

  it('rejects a non-loopback Host', async () => {
    const res = await call(
      routes.get(CODEARTS_ACCOUNTS_PATH)!,
      'DELETE',
      `${CODEARTS_ACCOUNTS_PATH}?id=uid-a`,
      { host: 'evil.example' },
    )
    expect(res.status).toBe(403)
  })

  it('requires a loopback Origin for the status route too', async () => {
    const res = await call(routes.get(CODEARTS_ACCOUNTS_PATH)!, 'DELETE', `${CODEARTS_ACCOUNTS_PATH}?id=x`, { origin: LOOPBACK })
    expect(res.status).toBe(200)
  })
})

describe('POST /api/codearts/accounts', () => {
  it('pauses and pins an account, answering with the fresh status document', async () => {
    await store.upsert(credential('uid-a'))

    const paused = await call(
      routes.get(CODEARTS_ACCOUNTS_PATH)!,
      POST,
      CODEARTS_ACCOUNTS_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'uid-a', paused: true }),
    )

    expect(paused.status).toBe(200)
    expect((paused.body?.accounts as { id: string; paused?: boolean }[])[0]?.paused).toBe(true)

    const pinned = await call(
      routes.get(CODEARTS_ACCOUNTS_PATH)!,
      POST,
      CODEARTS_ACCOUNTS_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'uid-a', pinned: true }),
    )
    expect(pinned.status).toBe(200)
    expect((pinned.body?.accounts as { id: string; pinned?: boolean }[])[0]?.pinned).toBe(true)
  })

  it('rejects an unknown account with 404', async () => {
    const res = await call(
      routes.get(CODEARTS_ACCOUNTS_PATH)!,
      POST,
      CODEARTS_ACCOUNTS_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'nope', paused: true }),
    )
    expect(res.status).toBe(404)
  })

  it('rejects a body that changes nothing', async () => {
    await store.upsert(credential('uid-a'))
    const res = await call(
      routes.get(CODEARTS_ACCOUNTS_PATH)!,
      POST,
      CODEARTS_ACCOUNTS_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'uid-a' }),
    )
    expect(res.status).toBe(400)
  })

  it('rejects a cross-origin request', async () => {
    await store.upsert(credential('uid-a'))
    const res = await call(
      routes.get(CODEARTS_ACCOUNTS_PATH)!,
      POST,
      CODEARTS_ACCOUNTS_PATH,
      { origin: 'https://evil.example', 'content-type': 'application/json' },
      JSON.stringify({ id: 'uid-a', paused: true }),
    )
    expect(res.status).toBe(403)
  })
})

describe('GET /api/codearts/doctor', () => {
  it('reports runtime checks and a hint when there is no account', async () => {
    const res = await call(routes.get(CODEARTS_DOCTOR_PATH)!, GET, CODEARTS_DOCTOR_PATH)
    expect(res.status).toBe(200)
    const checks = res.body?.checks as { id: string; ok: boolean }[]
    expect(checks.map(check => check.id)).toContain('runtime')
    expect(checks.find(check => check.id === 'accounts')?.ok).toBe(false)
    expect(res.body?.hints as string[]).toContain('no-account')
    expect(res.body?.ok).toBe(false)
  })

  it('rejects a non-GET request', async () => {
    const res = await call(routes.get(CODEARTS_DOCTOR_PATH)!, POST, CODEARTS_DOCTOR_PATH)
    expect(res.status).toBe(405)
  })

  // issue #19：「插件 HTTP 面全活、模型选择器里却没有 CodeArts」只能靠这一项自查。
  it('reports the provider registration state and where startup stopped', async () => {
    const withProvider = mountRoutes({
      store,
      models: () => [],
      providerStatus: () => ({ registered: false, stage: 'register', error: 'registerAdapter failed' }),
    })
    const res = await call(withProvider.get(CODEARTS_DOCTOR_PATH)!, GET, CODEARTS_DOCTOR_PATH)
    const checks = res.body?.checks as { id: string; ok: boolean; detail?: string }[]
    const provider = checks.find(check => check.id === 'provider')
    expect(provider?.ok).toBe(false)
    expect(provider?.detail).toContain('stage=register')
    expect(provider?.detail).toContain('registerAdapter failed')
    expect(res.body?.hints as string[]).toContain('provider-not-registered')
  })
})

describe('GET /api/codearts/status', () => {
  it('reports signed-out with no accounts', async () => {
    const res = await call(routes.get(CODEARTS_STATUS_PATH)!, 'GET', CODEARTS_STATUS_PATH)
    expect(res.status).toBe(200)
    expect(res.body?.status).toBe('signed-out')
    expect(res.body?.accounts).toEqual([])
  })

  it('lists stored accounts', async () => {
    await store.upsert(credential('uid-a'))
    const res = await call(routes.get(CODEARTS_STATUS_PATH)!, 'GET', CODEARTS_STATUS_PATH)
    expect(res.body?.status).toBe('signed-in')
    expect((res.body?.accounts as { id: string }[]).map(a => a.id)).toEqual(['uid-a'])
  })

  // issue #25：DSH webserver 绑局域网 IP 时，浏览器发的 Host/Origin 都是那个 IP，
  // 以前只认回环地址，整组路由 403。信任「连接实际落到的本机地址」即可恢复。
  it('accepts a LAN-bound request whose Host matches the socket local address', async () => {
    const res = await call(
      routes.get(CODEARTS_STATUS_PATH)!,
      'GET',
      CODEARTS_STATUS_PATH,
      { host: '192.168.1.5:3080', origin: 'http://192.168.1.5:3080' },
      undefined,
      '192.168.1.5',
    )
    expect(res.status).toBe(200)
  })

  it('still rejects a cross-site Origin even when the Host matches the local address', async () => {
    const res = await call(
      routes.get(CODEARTS_STATUS_PATH)!,
      'GET',
      CODEARTS_STATUS_PATH,
      { host: '192.168.1.5:3080', origin: 'https://evil.example' },
      undefined,
      '192.168.1.5',
    )
    expect(res.status).toBe(403)
  })

  // 底部那一行要把倍率印成**独立的一段**（`Model X · x0.18`），所以模型条目除了带
  // 尾巴的名字，还得给一份算好的倍率；福利模型恒为 x0.00，上游没给倍率的则缺席。
  it('carries a formatted ratio per model for the composer line', async () => {
    setDiscoveredBenefitModels(['glm-5.3-flash'])
    const scoped = mountRoutes({
      store,
      models: () => [
        { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash · x0.00 · 福利', contextWindow: 1, maxTokens: 1, supportsImages: false },
        { id: 'GLM-5.2', name: 'GLM-5.2 · x0.70', contextWindow: 1, maxTokens: 1, supportsImages: false, ratio: '0.7x' },
        { id: 'Qwen3-VL-235B', name: 'Qwen3-VL-235B', contextWindow: 1, maxTokens: 1, supportsImages: false },
      ],
    })
    const res = await call(scoped.get(CODEARTS_STATUS_PATH)!, 'GET', CODEARTS_STATUS_PATH)
    expect(res.body?.models).toEqual([
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash · x0.00 · 福利', ratio: 'x0.00' },
      { id: 'GLM-5.2', name: 'GLM-5.2 · x0.70', ratio: 'x0.70' },
      { id: 'Qwen3-VL-235B', name: 'Qwen3-VL-235B' },
    ])
    clearBenefitBlocked()
    setDiscoveredBenefitModels([])
  })

  it('reports every account credits separately and keeps one snapshot for the dock', async () => {
    await store.upsert(credential('uid-a'))
    await store.upsert(credential('uid-b'))
    const snapshot = (remain: number) => ({
      credits: {
        planName: '体验版',
        planNameEn: 'Trial',
        specCode: 'trial',
        planStatus: 'active' as const,
        isCreditPackage: true,
        total: { total: 2000, used: 2000 - remain, remain, expiring: 0 },
        fetchedAt: Date.now(),
      },
    })
    const scoped = mountRoutes({
      store,
      models: () => [],
      credits: async () => [
        { id: 'uid-a', credits: snapshot(2500) },
        { id: 'uid-b', creditsError: 'decrypt token fail' },
      ],
    })
    const res = await call(scoped.get(CODEARTS_STATUS_PATH)!, 'GET', CODEARTS_STATUS_PATH)
    const entries = res.body?.creditsByAccount as { id: string; creditsError?: string }[]
    expect(entries.map(entry => entry.id)).toEqual(['uid-a', 'uid-b'])
    expect(entries[1].creditsError).toBe('decrypt token fail')
    // 底部积分条仍读单份快照（第一份拿到的），不显示错误账号。
    expect((res.body?.credits as { credits: { total: { remain: number } } }).credits.total.remain).toBe(2500)
  })

  // 一个账号过期不该让整张卡片显示「未登录」——别的账号还能用。
  it('stays signed-in while any account is still usable', async () => {
    await store.upsert(credential('uid-a'))
    await store.upsert({
      token: 'pasted',
      storedAt: Date.now(),
      expiration: '2000-01-01T00:00:00Z',
    })
    const res = await call(routes.get(CODEARTS_STATUS_PATH)!, 'GET', CODEARTS_STATUS_PATH)
    expect(res.body?.status).toBe('signed-in')
  })

  // 用量页的四段式要按账号/按近 30 天看数据，这两项必须在契约里透传。
  it('passes per-account and last-30-day usage through to the card', async () => {
    const totals = { requests: 2, promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 4, reasoningTokens: 3 }
    const usageRoutes = mountRoutes({
      store,
      models: () => [],
      usage: () => ({
        today: totals,
        allTime: totals,
        last30: totals,
        byModelToday: [{ id: 'GLM-5.2', totals }],
        byAccountToday: { 'uid-a': totals },
        days: 1,
        recentDays: [{ date: '2026-11-03', totals }],
        todayByHour: [{ hour: 13, totals }],
        failuresToday: { total: 1, byKind: { queued: 1 } },
        failuresByAccountToday: { 'uid-a': 1 },
        latencyToday: { samples: 2, p50: 500, p95: 2000, overflow: false },
      }),
    })
    const res = await call(usageRoutes.get(CODEARTS_STATUS_PATH)!, GET, CODEARTS_STATUS_PATH)
    const usage = res.body?.usage as Record<string, unknown>
    expect(usage.last30).toEqual(totals)
    expect((usage.byAccountToday as Record<string, Record<string, number>>)['uid-a']?.totalTokens).toBe(15)
    // 趋势曲线靠这两个序列：日期轴固定 7 格、钟点轴固定 24 格，缺了卡片就画不出来。
    expect(usage.recentDays).toEqual([{ date: '2026-11-03', totals }])
    expect(usage.todayByHour).toEqual([{ hour: 13, totals }])
  })

  it('reports expired when every account is stale', async () => {
    await store.upsert({ token: 'pasted', storedAt: Date.now(), expiration: '2000-01-01T00:00:00Z' })
    const res = await call(routes.get(CODEARTS_STATUS_PATH)!, 'GET', CODEARTS_STATUS_PATH)
    expect(res.body?.status).toBe('expired')
  })

  // 底部积分条靠这一份开关决定画不画，所以它必须搭 /status 的车 —— 为两个布尔
  // 多开一条轮询链路没道理。没接 settings 的宿主上 deps.dock 缺席，字段就该整个没有。
  it('carries the dock visibility flags so the composer bar does not need its own poll', async () => {
    const flags = { credits: false, queue: true, sidebar: false, settingsEntry: true, modelDetail: true, autoClaim: false, keepAliveDaemon: false, queueWait: false, transportEncrypt: false }
    const scoped = mountRoutes({ store, models: () => [], dock: () => flags })
    const res = await call(scoped.get(CODEARTS_STATUS_PATH)!, GET, CODEARTS_STATUS_PATH)
    expect(res.body?.dock).toEqual(flags)
    expect((await call(routes.get(CODEARTS_STATUS_PATH)!, GET, CODEARTS_STATUS_PATH)).body?.dock).toBeUndefined()
  })

  // 守护进程状态跟着 /status 走：卡片要显示 pid 与心跳，还要能分辨「还没起来」和
  // 「已经死了」—— 后者意味着开关该被关掉。
  it('carries the keeper view so the card can show the pid', async () => {
    const scoped = mountRoutes({
      store,
      models: () => [],
      keeper: async () => ({ alive: true, pid: 4242, heartbeatAt: 1_700_000_000_000, logPath: 'C:\\x.log' }),
    })
    const res = await call(scoped.get(CODEARTS_STATUS_PATH)!, GET, CODEARTS_STATUS_PATH)
    const keeper = res.body?.keeper as Record<string, unknown>
    expect(keeper.alive).toBe(true)
    expect(keeper.pid).toBe(4242)
    expect(keeper.logPath).toBe('C:\\x.log')
    // 没接 keeper 的注入方（老宿主）字段整个缺席，卡片就不画那一段。
    expect((await call(routes.get(CODEARTS_STATUS_PATH)!, GET, CODEARTS_STATUS_PATH)).body?.keeper).toBeUndefined()
  })
  // 自动领取留痕：卡片要靠 /status 显示「上次自动领取是几点、领到没有」。
  it('carries the latest auto-claim record when the injector provides it', async () => {
    const last = { day: '2026-12-17', at: 1_700_000_000_000, claimed: true, state: 'claimed' as const, amount: 200, message: 'ok' }
    const scoped = mountRoutes({ store, models: () => [], lastAutoClaim: () => last })
    const res = await call(scoped.get(CODEARTS_STATUS_PATH)!, GET, CODEARTS_STATUS_PATH)
    expect(res.body?.lastAutoClaim).toEqual(last)
    expect((await call(routes.get(CODEARTS_STATUS_PATH)!, GET, CODEARTS_STATUS_PATH)).body?.lastAutoClaim).toBeUndefined()
  })
  it('takes the force path through refreshCredits instead of the cached loader', async () => {
    const cached = vi.fn(async () => [])
    const forced = vi.fn(async () => [])
    const scoped = mountRoutes({ store, models: () => [], credits: cached, refreshCredits: forced })
    await store.upsert(credential('uid-a'))
    await call(scoped.get(CODEARTS_STATUS_PATH)!, GET, CODEARTS_STATUS_PATH)
    expect(cached).toHaveBeenCalledTimes(1)
    await call(scoped.get(CODEARTS_STATUS_PATH)!, GET, `${CODEARTS_STATUS_PATH}?force=1`)
    expect(forced).toHaveBeenCalledTimes(1)
    expect(cached).toHaveBeenCalledTimes(1)
  })
})

describe('/api/codearts/dock', () => {
  it('answers the current flags and reports writability', async () => {
    const flags = { credits: true, queue: false, sidebar: true, settingsEntry: false, modelDetail: false, autoClaim: true, keepAliveDaemon: true, queueWait: true, transportEncrypt: true }
    const scoped = mountRoutes({ store, models: () => [], dock: () => flags })
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, GET, CODEARTS_DOCK_PATH)
    expect(res.body?.dock).toEqual(flags)
    expect(res.body?.writable).toBe(false)
    // 没接 dock 读取面的老注入方：底部那行按原有行为「都显示」，侧边栏缺省不开，
    // 自动领取缺省关（不替用户动余额）。
    expect((await call(routes.get(CODEARTS_DOCK_PATH)!, GET, CODEARTS_DOCK_PATH)).body?.dock)
      .toEqual(DEFAULT_DOCK_FLAGS)
    expect(DEFAULT_DOCK_FLAGS).toEqual({
      credits: true,
      queue: true,
      sidebar: false,
      settingsEntry: true,
      modelDetail: true,
      autoClaim: false,
      keepAliveDaemon: false,
      queueWait: false,
      transportEncrypt: false,
    })
  })

  it('writes one flag without touching the others', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS }
    const patches: Partial<CodeArtsDockFlags>[] = []
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        patches.push(patch)
        flags = { ...flags, ...patch }
        return true
      },
    })
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ credits: false }))
    expect(res.status).toBe(200)
    expect(patches).toEqual([{ credits: false }])
    expect(res.body?.dock).toEqual({ ...DEFAULT_DOCK_FLAGS, credits: false })
  })

  // 侧边栏入口走同一把开关：写成功必须回读到新值，卡片据此挂/拆导航行。
  it('writes the sidebar flag', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS }
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        flags = { ...flags, ...patch }
        return true
      },
    })
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ sidebar: true }))
    expect(res.status).toBe(200)
    expect(res.body?.dock).toEqual({ ...DEFAULT_DOCK_FLAGS, sidebar: true })
  })

  // 设置左侧入口默认显示（issue #7：默认关闭等于默认找不到）。
  it('writes the settingsEntry flag', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS }
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        flags = { ...flags, ...patch }
        return true
      },
    })
    expect(flags.settingsEntry).toBe(true)
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ settingsEntry: false }))
    expect(res.status).toBe(200)
    expect(res.body?.dock).toEqual({ ...DEFAULT_DOCK_FLAGS, settingsEntry: false })
  })

  // 「Model 及其右侧」是独立的一把开关：打开 provider 不受它影响，只关这一段。
  it('writes the modelDetail flag on its own', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS }
    const patches: Partial<CodeArtsDockFlags>[] = []
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        patches.push(patch)
        flags = { ...flags, ...patch }
        return true
      },
    })
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ modelDetail: false }))
    expect(res.status).toBe(200)
    expect(patches).toEqual([{ modelDetail: false }])
    expect(res.body?.dock).toEqual({ ...DEFAULT_DOCK_FLAGS, modelDetail: false })
  })

  it('writes the autoClaim flag on its own', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS }
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        flags = { ...flags, ...patch }
        return true
      },
    })
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ autoClaim: true }))
    expect(res.status).toBe(200)
    expect(res.body?.dock).toEqual({ ...DEFAULT_DOCK_FLAGS, autoClaim: true })
  })

  it('writes the queueWait flag on its own', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS }
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        flags = { ...flags, ...patch }
        return true
      },
    })
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ queueWait: true }))
    expect(res.status).toBe(200)
    expect(res.body?.dock).toEqual({ ...DEFAULT_DOCK_FLAGS, queueWait: true })
  })

  it('writes the transportEncrypt flag on its own', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS }
    const patches: Partial<CodeArtsDockFlags>[] = []
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        patches.push(patch)
        flags = { ...flags, ...patch }
        return true
      },
    })
    // 默认关闭：两个协议共用同一个开关。
    expect(flags.transportEncrypt).toBe(false)
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ transportEncrypt: true }))
    expect(res.status).toBe(200)
    expect(patches).toEqual([{ transportEncrypt: true }])
    expect(res.body?.dock).toEqual({ ...DEFAULT_DOCK_FLAGS, transportEncrypt: true })
  })

  it('rejects a non-boolean or unknown-only body', async () => {
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => DEFAULT_DOCK_FLAGS,
      setDock: async () => true,
    })
    const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ modelDetail: 'no' }))
    expect(res.status).toBe(400)
  })

  it('refuses to write when no settings provider is attached', async () => {
    const res = await call(routes.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
      'content-type': 'application/json',
    }, JSON.stringify({ credits: false }))
    expect(res.status).toBe(403)
  })

  it('rejects an empty or non-boolean body', async () => {
    const scoped = mountRoutes({ store, models: () => [], setDock: async () => true })
    for (const body of ['{}', '{"credits":"no"}', '{"queue":1}', '{"sidebar":"yes"}']) {
      const res = await call(scoped.get(CODEARTS_DOCK_PATH)!, POST, CODEARTS_DOCK_PATH, {
        'content-type': 'application/json',
      }, body)
      expect(res.status).toBe(400)
    }
  })

  it('rejects a cross-origin request', async () => {
    const res = await call(routes.get(CODEARTS_DOCK_PATH)!, GET, CODEARTS_DOCK_PATH, { origin: 'https://evil.example' })
    expect(res.status).toBe(403)
  })
})

// 结束守护进程必须和关开关原子地一起做：只杀进程会留下「开关开着却没进程」的状态，
// 插件下次启动还会把它拉起来 —— 用户刚 kill 掉的东西自己回来了。
describe('POST /api/codearts/keeper/stop', () => {
  it('stops the process and turns the switch off in one call', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS, keepAliveDaemon: true }
    const patches: Partial<CodeArtsDockFlags>[] = []
    const stop = vi.fn(async () => ({ ok: true, pid: 4242 }))
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        patches.push(patch)
        flags = { ...flags, ...patch }
        return true
      },
      stopKeeper: stop,
    })
    const res = await call(scoped.get(CODEARTS_KEEPER_STOP_PATH)!, POST, CODEARTS_KEEPER_STOP_PATH)
    expect(res.status).toBe(200)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(patches).toEqual([{ keepAliveDaemon: false }])
    expect(res.body?.pid).toBe(4242)
    expect((res.body?.dock as CodeArtsDockFlags).keepAliveDaemon).toBe(false)
  })

  // kill 失败（比如没权限）也要把开关关掉：用户点结束的意图是明确的，留着「开着却没
  // 进程」比关掉更糟。失败原因必须回给卡片，不能吞掉。
  it('still turns the switch off when the kill fails', async () => {
    let flags: CodeArtsDockFlags = { ...DEFAULT_DOCK_FLAGS, keepAliveDaemon: true }
    const scoped = mountRoutes({
      store,
      models: () => [],
      dock: () => flags,
      setDock: async patch => {
        flags = { ...flags, ...patch }
        return true
      },
      stopKeeper: async () => ({ ok: false, pid: 7, reason: 'access denied' }),
    })
    const res = await call(scoped.get(CODEARTS_KEEPER_STOP_PATH)!, POST, CODEARTS_KEEPER_STOP_PATH)
    expect(res.status).toBe(500)
    expect(res.body?.reason).toBe('access denied')
    expect(flags.keepAliveDaemon).toBe(false)
  })

  it('answers 503 when the host never wired keeper control', async () => {
    const scoped = mountRoutes({ store, models: () => [] })
    const res = await call(scoped.get(CODEARTS_KEEPER_STOP_PATH)!, POST, CODEARTS_KEEPER_STOP_PATH)
    expect(res.status).toBe(503)
    expect(res.body?.error).toBe('keeper-control-unavailable')
  })

  it('rejects a GET and a cross-origin request', async () => {
    const scoped = mountRoutes({
      store,
      models: () => [],
      stopKeeper: async () => ({ ok: true }),
      setDock: async () => true,
    })
    expect((await call(scoped.get(CODEARTS_KEEPER_STOP_PATH)!, 'GET', CODEARTS_KEEPER_STOP_PATH)).status).toBe(405)
    expect((await call(scoped.get(CODEARTS_KEEPER_STOP_PATH)!, POST, CODEARTS_KEEPER_STOP_PATH, {
      origin: 'https://evil.example',
    })).status).toBe(403)
  })
})

describe('GET /api/codearts/queue', () => {
  it('returns the tracker snapshot', async () => {
    const queued = [{ id: 'chat-1', model: 'GLM-5.2', position: 2, length: 4, status: 'queued', updatedAt: 1 }]
    const scoped = mountRoutes({ store, models: () => [], queue: () => queued })
    const res = await call(scoped.get(CODEARTS_QUEUE_PATH)!, 'GET', CODEARTS_QUEUE_PATH)
    expect(res.status).toBe(200)
    expect(res.body?.queue).toEqual(queued)
  })

  it('answers an empty queue when no tracker is wired', async () => {
    const res = await call(routes.get(CODEARTS_QUEUE_PATH)!, 'GET', CODEARTS_QUEUE_PATH)
    expect(res.status).toBe(200)
    expect(res.body?.queue).toEqual([])
  })

  it('rejects untrusted requests', async () => {
    const res = await call(routes.get(CODEARTS_QUEUE_PATH)!, 'GET', CODEARTS_QUEUE_PATH, { host: 'evil.example' })
    expect(res.status).toBe(403)
  })
})

describe('POST /api/codearts/claim', () => {
  function claimHandler(claim: () => Promise<CodeArtsClaimResult>): Handler {
    return mountRoutes({ store, models: () => [], claim }).get(CODEARTS_CLAIM_PATH)!
  }

  it('answers with the outcome so the card can tell 领到了 from 今日已领', async () => {
    const res = await call(
      claimHandler(async () => ({ ok: true, claimed: true, state: 'claimed', amount: 1000, message: 'ok' })),
      POST,
      CODEARTS_CLAIM_PATH,
    )
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ claimed: true, state: 'claimed', amount: 1000 })
  })

  // 「今天已经领了」不是错误：把它发成 500 会让卡片显示「领取失败」，用户以为没签到。
  it('does not turn already-claimed into an HTTP error', async () => {
    const res = await call(
      claimHandler(async () => ({ ok: true, claimed: false, state: 'already', amount: 0, message: '' })),
      POST,
      CODEARTS_CLAIM_PATH,
    )
    expect(res.status).toBe(200)
    expect(res.body?.claimed).toBe(false)
  })

  it('reports a failed claim as 500 with the upstream reason', async () => {
    const res = await call(
      claimHandler(async () => ({ ok: false, claimed: false, state: 'failed', amount: 0, message: 'decrypt token fail' })),
      POST,
      CODEARTS_CLAIM_PATH,
    )
    expect(res.status).toBe(500)
    expect(res.body?.message).toBe('decrypt token fail')
  })

  it('passes the account id from the JSON body so one account can be claimed alone', async () => {
    let received: string | undefined = 'unset'
    const handler = mountRoutes({
      store,
      models: () => [],
      claim: async (id) => {
        received = id
        return { ok: true, claimed: true, state: 'claimed', amount: 1000, message: 'ok' }
      },
    }).get(CODEARTS_CLAIM_PATH)!
    const res = await call(
      handler,
      POST,
      CODEARTS_CLAIM_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'uid-b' }),
    )
    expect(received).toBe('uid-b')
    expect(res.status).toBe(200)
  })

  it('claims every account when the body carries no id', async () => {
    let received: string | undefined = 'unset'
    const handler = mountRoutes({
      store,
      models: () => [],
      claim: async (id) => {
        received = id
        return { ok: true, claimed: true, state: 'claimed', amount: 1000, message: 'ok' }
      },
    }).get(CODEARTS_CLAIM_PATH)!
    const res = await call(
      handler,
      POST,
      CODEARTS_CLAIM_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({}),
    )
    expect(received).toBeUndefined()
    expect(res.status).toBe(200)
  })

  it('404s when no claim handler is attached', async () => {
    const res = await call(routes.get(CODEARTS_CLAIM_PATH)!, POST, CODEARTS_CLAIM_PATH)
    expect(res.status).toBe(404)
  })
})

describe('summarizeClaims', () => {
  it('reports the batch as claimed when any account won, with per-account results', () => {
    const summary = summarizeClaims([
      { id: 'uid-a', ok: true, claimed: true, state: 'claimed', amount: 1000, message: 'ok' },
      { id: 'uid-b', ok: true, claimed: false, state: 'already', amount: 0, message: '' },
    ])
    expect(summary).toMatchObject({ ok: true, claimed: true, state: 'claimed', amount: 1000 })
    expect(summary.results?.map(result => result.id)).toEqual(['uid-a', 'uid-b'])
  })

  it('marks the batch failed when any account failed, keeping the others', () => {
    const summary = summarizeClaims([
      { id: 'uid-a', ok: false, claimed: false, state: 'failed', amount: 0, message: 'decrypt token fail' },
      { id: 'uid-b', ok: true, claimed: true, state: 'claimed', amount: 1000, message: 'ok' },
    ])
    expect(summary.ok).toBe(false)
    expect(summary.claimed).toBe(true)
    expect(summary.amount).toBe(1000)
    expect(summary.results).toHaveLength(2)
  })
})

describe('POST /api/codearts/refresh-models', () => {
  afterEach(() => {
    clearBenefitBlocked()
    clearModelUnavailable()
    setDiscoveredBenefitModels([])
  })

  const benefitCatalog = [
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash · x0.00 · 福利', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true },
    { id: 'GLM-5.2', name: 'GLM-5.2 · x0.70', contextWindow: 128_000, maxTokens: 8_000, supportsImages: true, ratio: '0.7x' },
  ]

  function refreshHandler(refreshModels?: () => Promise<{ models: number; benefit: number; refreshed: boolean }>): Handler {
    return mountRoutes({ store, models: () => benefitCatalog, refreshModels }).get(CODEARTS_REFRESH_MODELS_PATH)!
  }

  // 福利权益缺失是按天记的；用户点刷新就是「上游回来了，别再灰着」。
  it('clears today\'s benefit-blocked marks and answers with the fresh selection', async () => {
    setDiscoveredBenefitModels(['glm-5.3-flash'])
    markBenefitBlocked('glm-5.3-flash')
    // 「上游判定模型不可用」不随刷新清掉：刷新只重拉清单，不会让死模型复活。
    markModelUnavailable('GLM-5.2', '上游判定该模型当前不可用：InferHub.ModelArts.81003.401')
    const refreshModels = vi.fn(async () => ({ models: 2, benefit: 1, refreshed: true }))
    const res = await call(refreshHandler(refreshModels), POST, CODEARTS_REFRESH_MODELS_PATH)
    expect(refreshModels).toHaveBeenCalledOnce()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, models: 2, benefit: 1, refreshed: true })
    const choices = (res.body?.selection as { choices: { id: string; benefit?: boolean; blocked?: boolean; ratio?: string; supportsImages?: boolean; error?: string }[] }).choices
    // 福利模型不论上游给的 credit，倍率一律是 x0.00；普通模型照抄上游。
    expect(choices.find(c => c.id === 'glm-5.3-flash')).toMatchObject({ benefit: true, blocked: false, ratio: 'x0.00' })
    expect(choices.find(c => c.id === 'GLM-5.2')).toMatchObject({ benefit: false, ratio: 'x0.70' })
    // 识图能力透传给卡片（挂「识图」Tag 用）。
    expect(choices.find(c => c.id === 'GLM-5.2')).toMatchObject({ supportsImages: true })
    // 异常原因透传给卡片（挂「异常」Tag，悬浮显示）。
    expect(choices.find(c => c.id === 'GLM-5.2')?.error).toContain('81003.401')
    expect(isBenefitBlocked('glm-5.3-flash')).toBe(false)
    expect(modelUnavailableReason('GLM-5.2')).toContain('81003.401')
  })

  it('still reports the blocked ones when upstream did not answer', async () => {
    setDiscoveredBenefitModels(['glm-5.3-flash'])
    markBenefitBlocked('glm-5.3-flash')
    const res = await call(refreshHandler(async () => ({ models: 2, benefit: 1, refreshed: false })), POST, CODEARTS_REFRESH_MODELS_PATH)
    expect(res.status).toBe(200)
    expect(res.body?.refreshed).toBe(false)
    expect(isBenefitBlocked('glm-5.3-flash')).toBe(false)
  })

  it('reports a failing refresh as 500 with the reason', async () => {
    const res = await call(refreshHandler(async () => {
      throw new Error('model discovery failed on every source')
    }), POST, CODEARTS_REFRESH_MODELS_PATH)
    expect(res.status).toBe(500)
    expect(res.body?.message).toContain('every source')
  })

  it('404s when no refresh handler is attached', async () => {
    const res = await call(routes.get(CODEARTS_REFRESH_MODELS_PATH)!, POST, CODEARTS_REFRESH_MODELS_PATH)
    expect(res.status).toBe(404)
  })
})

describe('POST /api/codearts/test-model', () => {
  const catalog = [{ id: 'GLM-5.2', name: 'GLM-5.2', contextWindow: 128_000, maxTokens: 8_000, supportsImages: false }]

  function testHandler(): Handler {
    return mountRoutes({ store, models: () => catalog }).get(CODEARTS_TEST_MODEL_PATH)!
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    clearModelUnavailable()
  })

  function sse(body: string): Response {
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  it('sends one minimal request and clears the model\'s error mark on success', async () => {
    await store.upsert(credential('u-test'))
    markModelUnavailable('GLM-5.2', '上游判定该模型当前不可用：InferHub.ModelArts.81003.401')
    const bodies: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: { body?: unknown }) => {
      bodies.push(String(init?.body ?? ''))
      return sse('data: {"choices":[{"index":0,"delta":{"content":"pong"}}]}\n\ndata: [DONE]\n\n')
    }))

    const res = await call(testHandler(), POST, CODEARTS_TEST_MODEL_PATH, { 'content-type': 'application/json' }, JSON.stringify({ id: 'GLM-5.2' }))

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true })
    // 只花一句 ping 的积分：max_tokens 固定很小。
    expect(JSON.parse(bodies[0] ?? '{}').max_tokens).toBe(16)
    // 测试通过 = 重新验证过，异常标记必须摘掉。
    expect(modelUnavailableReason('GLM-5.2')).toBeUndefined()
  })

  it('records the reason when the probe is rejected with 81003.401', async () => {
    await store.upsert(credential('u-test'))
    vi.stubGlobal('fetch', vi.fn(async () => sse(
      'data: {"error_code":"InferHub.ModelArts.81003.401","error_msg":"The model does not exist or you do not have access to it."}\n\n',
    )))

    const res = await call(testHandler(), POST, CODEARTS_TEST_MODEL_PATH, { 'content-type': 'application/json' }, JSON.stringify({ id: 'GLM-5.2' }))

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: false })
    expect(String(res.body?.message)).toContain('没有权限')
    expect(modelUnavailableReason('GLM-5.2')).toContain('81003.401')
  })

  it('rejects a model that is not in the current catalog', async () => {
    const res = await call(testHandler(), POST, CODEARTS_TEST_MODEL_PATH, { 'content-type': 'application/json' }, JSON.stringify({ id: 'not-a-model' }))
    expect(res.status).toBe(404)
  })
})

/**
 * 窗口覆盖（issue #9）：目录标称 1M、免费档实际装不下时，用户要在模型行里自己调。
 *
 * 这里只测路由契约：卡片拿到什么、写进去什么、非法输入怎么拒。真正把值用起来的是
 * shim 的守卫（见 e2e-stream.spec.ts）。
 */
describe('context window override route', () => {
  const model = {
    id: 'GLM-5.2',
    name: 'GLM-5.2',
    // 生效值：已经被用户覆盖过。
    contextWindow: 491_520,
    // 上游标称值：卡片据此判断「清空后应该回到哪」。
    contextWindowDiscovered: 1_048_576,
    contextWindowKnown: true,
    maxTokens: 65_536,
    supportsImages: true,
  }

  function mount(sub: {
    overrides?: Record<string, number>
    set?: (id: string, window: number | null) => Promise<boolean>
  } = {}) {
    const set = vi.fn(sub.set ?? (async () => true))
    return {
      local: mountRoutes({
        store,
        models: () => [model] as never,
        enabledModels: () => undefined,
        contextWindowOverrides: () => sub.overrides,
        ...(sub.set === undefined ? {} : { setContextWindowOverride: set }),
      }),
      set,
    }
  }

  type Choice = { id: string; contextWindow?: number; contextWindowDiscovered?: number; contextWindowOverride?: number }
  const choicesOf = (body: Record<string, unknown> | undefined): Choice[] =>
    (body?.selection as { choices: Choice[] } | undefined)?.choices ?? []

  it('tells the card both the effective window and the upstream value', async () => {
    const { local } = mount({ overrides: { 'glm-5.2': 491_520 } })
    const res = await call(local.get(CODEARTS_MODELS_SELECTION_PATH)!, GET, CODEARTS_MODELS_SELECTION_PATH)
    const choice = choicesOf(res.body)[0]
    expect(choice?.contextWindow).toBe(491_520)
    expect(choice?.contextWindowDiscovered).toBe(1_048_576)
    // 大小写不敏感：上游注册名是混排的，用户不会照着抄。
    expect(choice?.contextWindowOverride).toBe(491_520)
  })

  // issue #9 的遗留项：兜底值可以参与守卫，但绝不能下发给卡片当「上游规格」。
  it('omits a window the catalog could not vouch for', async () => {
    const local = mountRoutes({
      store,
      models: () => [{
        id: 'Qwen3-VL-235B',
        name: 'Qwen3-VL-235B',
        // 参数表补出来的 128K：守卫用它，卡片不该印。
        contextWindow: 128_000,
        maxTokens: 8_000,
        supportsImages: true,
      }] as never,
    })
    const res = await call(local.get(CODEARTS_MODELS_SELECTION_PATH)!, GET, CODEARTS_MODELS_SELECTION_PATH)
    expect(choicesOf(res.body)[0]?.contextWindow).toBeUndefined()
  })

  it('writes a window and answers with the refreshed selection', async () => {
    const { local, set } = mount({ set: async () => true })
    const res = await call(
      local.get(CODEARTS_CONTEXT_WINDOW_PATH)!,
      POST,
      CODEARTS_CONTEXT_WINDOW_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'GLM-5.2', window: 774_000 }),
    )
    expect(res.status).toBe(200)
    expect(set).toHaveBeenCalledWith('GLM-5.2', 774_000)
    expect(choicesOf(res.body)[0]?.id).toBe('GLM-5.2')
  })

  it('clears the override when window is null', async () => {
    const { local, set } = mount({ set: async () => true })
    const res = await call(
      local.get(CODEARTS_CONTEXT_WINDOW_PATH)!,
      POST,
      CODEARTS_CONTEXT_WINDOW_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'GLM-5.2', window: null }),
    )
    expect(res.status).toBe(200)
    expect(set).toHaveBeenCalledWith('GLM-5.2', null)
  })

  it('rejects a non-positive or non-finite window instead of writing junk', async () => {
    const { local, set } = mount({ set: async () => true })
    for (const window of [0, -1, 'abc', null]) {
      if (window === null) continue
      const res = await call(
        local.get(CODEARTS_CONTEXT_WINDOW_PATH)!,
        POST,
        CODEARTS_CONTEXT_WINDOW_PATH,
        { 'content-type': 'application/json' },
        JSON.stringify({ id: 'GLM-5.2', window }),
      )
      expect(res.status).toBe(400)
    }
    expect(set).not.toHaveBeenCalled()
  })

  it('is read-only when the host has no settings provider', async () => {
    const local = mountRoutes({ store, models: () => [model] as never })
    const res = await call(
      local.get(CODEARTS_CONTEXT_WINDOW_PATH)!,
      POST,
      CODEARTS_CONTEXT_WINDOW_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'GLM-5.2', window: 1000 }),
    )
    expect(res.status).toBe(403)
  })
})

/**
 * 并发上限按账号独立（issue #16）：上游槽位随套餐不同（个人 3 / 企业 5），
 * 卡片里每张账号卡各有一枚加减器。这里只测路由契约；真正生效的是
 * `index.ts` 对池的热更新（见 account-pool.spec.ts）。
 */
describe('concurrency route', () => {
  function mount(sub: {
    snapshot?: { default: number; caps: Record<string, number> }
    set?: (id: string, value: number | null) => Promise<boolean>
  } = {}) {
    // 真实实现写成功后会更新这份值，这里让假的 setter 也照做，响应才可断言。
    const held = { default: sub.snapshot?.default ?? 2, caps: { ...(sub.snapshot?.caps ?? {}) } }
    const set = vi.fn(sub.set ?? (async (id: string, value: number | null) => {
      if (value === null) delete held.caps[id]
      else held.caps[id] = value
      return true
    }))
    return {
      local: mountRoutes({
        store,
        models: () => [],
        concurrency: () => ({ default: held.default, caps: held.caps }),
        setAccountConcurrency: set,
      }),
      set,
      held,
    }
  }

  it('reports the default, the per-account caps and writability', async () => {
    const { local } = mount({ snapshot: { default: 2, caps: { b: 5 } }, set: async () => true })
    const res = await call(local.get(CODEARTS_CONCURRENCY_PATH)!, GET, CODEARTS_CONCURRENCY_PATH)
    expect(res.status).toBe(200)
    expect(res.body?.default).toBe(2)
    expect(res.body?.caps).toEqual({ b: 5 })
    expect(res.body?.writable).toBe(true)
  })

  it('sets one account and answers with the refreshed caps', async () => {
    const { local, set } = mount()
    const res = await call(
      local.get(CODEARTS_CONCURRENCY_PATH)!,
      POST,
      CODEARTS_CONCURRENCY_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'a', value: 3 }),
    )
    expect(res.status).toBe(200)
    expect(set).toHaveBeenCalledWith('a', 3)
    expect(res.body?.caps).toEqual({ a: 3 })
  })

  it('clears an account cap when value is null', async () => {
    const { local, set } = mount({ snapshot: { default: 2, caps: { a: 3 } } })
    const res = await call(
      local.get(CODEARTS_CONCURRENCY_PATH)!,
      POST,
      CODEARTS_CONCURRENCY_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'a', value: null }),
    )
    expect(res.status).toBe(200)
    expect(set).toHaveBeenCalledWith('a', null)
    expect(res.body?.caps).toEqual({})
  })

  it('rejects out-of-range or non-integer values', async () => {
    const { local, set } = mount()
    for (const value of [0, -1, 2.5, 17, '3']) {
      const res = await call(
        local.get(CODEARTS_CONCURRENCY_PATH)!,
        POST,
        CODEARTS_CONCURRENCY_PATH,
        { 'content-type': 'application/json' },
        JSON.stringify({ id: 'a', value }),
      )
      expect(res.status).toBe(400)
    }
    expect(set).not.toHaveBeenCalled()
  })

  it('rejects a missing account id', async () => {
    const { local, set } = mount()
    const res = await call(
      local.get(CODEARTS_CONCURRENCY_PATH)!,
      POST,
      CODEARTS_CONCURRENCY_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ value: 3 }),
    )
    expect(res.status).toBe(400)
    expect(set).not.toHaveBeenCalled()
  })

  it('is read-only when the host has no settings provider', async () => {
    const local = mountRoutes({
      store,
      models: () => [],
      concurrency: () => ({ default: 2, caps: {} }),
    })
    const get = await call(local.get(CODEARTS_CONCURRENCY_PATH)!, GET, CODEARTS_CONCURRENCY_PATH)
    expect(get.body?.writable).toBe(false)
    const post = await call(
      local.get(CODEARTS_CONCURRENCY_PATH)!,
      POST,
      CODEARTS_CONCURRENCY_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'a', value: 5 }),
    )
    expect(post.status).toBe(403)
  })
})

/**
 * 输出上限覆盖（issue #15）：企业自定义模型实测 128K，而插件全局天花板是 65536。
 * 这里同样只测路由契约，真正把值用起来的是 upstream 的天花板查询（见 pure.test.ts）
 * 与 fetchModels（见 models.spec.ts）。
 */
describe('max tokens override route', () => {
  const model = {
    id: 'custom-model',
    name: 'custom-model',
    contextWindow: 1_016_000,
    contextWindowKnown: true,
    // 生效值：用户把天花板设成了 131072。
    maxTokens: 131_072,
    // 上游声明值：卡片清空后要回到这里。
    maxTokensDiscovered: 16_000,
    supportsImages: false,
  }

  function mount(sub: {
    overrides?: Record<string, number>
    set?: (id: string, tokens: number | null) => Promise<boolean>
  } = {}) {
    const set = vi.fn(sub.set ?? (async () => true))
    return {
      local: mountRoutes({
        store,
        models: () => [model] as never,
        enabledModels: () => undefined,
        maxTokensOverrides: () => sub.overrides,
        ...(sub.set === undefined ? {} : { setMaxTokensOverride: set }),
      }),
      set,
    }
  }

  type Choice = { id: string; maxTokens?: number; maxTokensDiscovered?: number; maxTokensOverride?: number }
  const choicesOf = (body: Record<string, unknown> | undefined): Choice[] =>
    (body?.selection as { choices: Choice[] } | undefined)?.choices ?? []

  it('tells the card the effective limit, the declared value and the override', async () => {
    const { local } = mount({ overrides: { 'custom-model': 131_072 } })
    const res = await call(local.get(CODEARTS_MODELS_SELECTION_PATH)!, GET, CODEARTS_MODELS_SELECTION_PATH)
    const choice = choicesOf(res.body)[0]
    expect(choice?.maxTokens).toBe(131_072)
    expect(choice?.maxTokensDiscovered).toBe(16_000)
    // 大小写不敏感，和窗口覆盖同一套查找。
    expect(choice?.maxTokensOverride).toBe(131_072)
  })

  it('writes a limit and answers with the refreshed selection', async () => {
    const { local, set } = mount({ set: async () => true })
    const res = await call(
      local.get(CODEARTS_MAX_TOKENS_PATH)!,
      POST,
      CODEARTS_MAX_TOKENS_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'custom-model', tokens: 131_072 }),
    )
    expect(res.status).toBe(200)
    expect(set).toHaveBeenCalledWith('custom-model', 131_072)
    expect(choicesOf(res.body)[0]?.id).toBe('custom-model')
  })

  it('clears the override when tokens is null', async () => {
    const { local, set } = mount({ set: async () => true })
    const res = await call(
      local.get(CODEARTS_MAX_TOKENS_PATH)!,
      POST,
      CODEARTS_MAX_TOKENS_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'custom-model', tokens: null }),
    )
    expect(res.status).toBe(200)
    expect(set).toHaveBeenCalledWith('custom-model', null)
  })

  it('rejects a non-positive or non-finite limit instead of writing junk', async () => {
    const { local, set } = mount({ set: async () => true })
    for (const tokens of [0, -1, 'abc']) {
      const res = await call(
        local.get(CODEARTS_MAX_TOKENS_PATH)!,
        POST,
        CODEARTS_MAX_TOKENS_PATH,
        { 'content-type': 'application/json' },
        JSON.stringify({ id: 'custom-model', tokens }),
      )
      expect(res.status).toBe(400)
    }
    expect(set).not.toHaveBeenCalled()
  })

  it('is read-only when the host has no settings provider', async () => {
    const local = mountRoutes({ store, models: () => [model] as never })
    const res = await call(
      local.get(CODEARTS_MAX_TOKENS_PATH)!,
      POST,
      CODEARTS_MAX_TOKENS_PATH,
      { 'content-type': 'application/json' },
      JSON.stringify({ id: 'custom-model', tokens: 131_072 }),
    )
    expect(res.status).toBe(403)
  })
})
