import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { refreshTokenMock } = vi.hoisted(() => ({ refreshTokenMock: vi.fn() }))

vi.mock('../src/oauth.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/oauth.ts')>()
  return { ...actual, refreshToken: refreshTokenMock }
})

// 登录/续期后会去领福利；真打网络会让测试挂住（那条路径没有超时可言）。
vi.mock('../src/upstream.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/upstream.ts')>()
  return { ...actual, claimBenefit: vi.fn(async () => {}) }
})

import {
  accountIdOf,
  CodeArtsAccountStore,
  credentialFromOAuth,
  MANUAL_ACCOUNT_ID,
} from '../src/auth.ts'
import { OAuthTokenError } from '../src/oauth.ts'
import {
  acquireRefreshLock,
  REFRESH_LOCK_WAIT_MS,
  refreshLockPath,
} from '../src/refresh-lock.ts'

let dir: string
let accountsPath: string
let legacyPath: string

function token(overrides: Record<string, unknown> = {}): never {
  return {
    securityToken: 'sts-token',
    accessKeyId: 'AKID',
    secretAccessKey: 'SK',
    refreshToken: 'refresh-1',
    clientId: 'client-1',
    // 账号身份在拿不到 userId 时会落到 DPoP 公钥（x/y）上，所以这套 fixture 必须
    // 带上它们，否则测的就不是真实形状。
    dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'fixture-x', y: 'fixture-y', d: 'fixture-d' },
    expiration: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    userId: 'uid-1',
    userName: 'tester',
    ...overrides,
  } as never
}

function credential(userId: string, overrides: Record<string, unknown> = {}) {
  return credentialFromOAuth(token({ userId, userName: userId, ...overrides }))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-codearts-accounts-'))
  accountsPath = join(dir, '.codearts-accounts.json')
  legacyPath = join(dir, '.codearts-auth.json')
  refreshTokenMock.mockReset()
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

describe('migration from the single-credential file', () => {
  it('adopts the legacy credential as the first account', async () => {
    await writeFile(legacyPath, JSON.stringify(credential('uid-legacy')), 'utf8')

    const store = new CodeArtsAccountStore(accountsPath)
    const ids = await store.ids()

    expect(ids).toEqual(['uid-legacy'])
    expect((await store.current())?.userId).toBe('uid-legacy')
    // 收编后写下账号文档，下次直接读它。
    expect(existsSync(accountsPath)).toBe(true)
  })

  it('leaves the legacy file in place so the change is reversible', async () => {
    await writeFile(legacyPath, JSON.stringify(credential('uid-legacy')), 'utf8')
    await new CodeArtsAccountStore(accountsPath).ids()
    expect(existsSync(legacyPath)).toBe(true)
  })

  it('starts empty when there is nothing to migrate', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    expect(await store.ids()).toEqual([])
    expect(await store.hasCredential()).toBe(false)
  })

  it('does not re-adopt a legacy file once the account document exists', async () => {
    // 先有账号文档……
    await new CodeArtsAccountStore(accountsPath).upsert(credential('uid-new'))
    // ……之后旧版单凭证文件才出现。迁移只发生在新文档不存在时，所以它应当被忽略。
    await writeFile(legacyPath, JSON.stringify(credential('uid-legacy')), 'utf8')

    const reopened = new CodeArtsAccountStore(accountsPath)
    expect(await reopened.ids()).toEqual(['uid-new'])
  })
})

describe('account management', () => {
  it('keys accounts by userId', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a'))
    await store.upsert(credential('uid-b'))
    expect(await store.ids()).toEqual(['uid-a', 'uid-b'])
  })

  it('updates in place when the same account signs in again', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', { securityToken: 'first' }))
    await store.upsert(credential('uid-a', { securityToken: 'second' }))

    expect(await store.ids()).toEqual(['uid-a'])
    expect((await store.credential('uid-a'))?.token).toBe('second')
  })

  it('removes one account without touching the others', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a'))
    await store.upsert(credential('uid-b'))
    await store.remove('uid-a')

    expect(await store.ids()).toEqual(['uid-b'])
    expect((await store.resolve('uid-a'))).toBeUndefined()
  })

  it('persists across instances', async () => {
    await new CodeArtsAccountStore(accountsPath).upsert(credential('uid-a'))
    expect(await new CodeArtsAccountStore(accountsPath).ids()).toEqual(['uid-a'])
  })

  it('stores paused and pinned flags, and keeps them across instances', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a'))
    await store.upsert(credential('uid-b'))

    expect(await store.setPaused('uid-a', true)).toBe(true)
    expect(await store.setPinned('uid-b', true)).toBe(true)
    expect(await store.pausedIds()).toEqual(['uid-a'])
    expect(await store.pinnedIds()).toEqual(['uid-b'])
    // 暂停的账号仍在列表里（还能重新登录、删除），只是不参与分派。
    expect(await store.list()).toHaveLength(2)
    expect((await store.list()).find(account => account.id === 'uid-a')?.paused).toBe(true)

    const reopened = new CodeArtsAccountStore(accountsPath)
    expect(await reopened.pausedIds()).toEqual(['uid-a'])
    expect(await reopened.pinnedIds()).toEqual(['uid-b'])
  })

  it('rejects flag changes for an unknown account', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    expect(await store.setPaused('nope', true)).toBe(false)
    expect(await store.setPinned('nope', true)).toBe(false)
  })

  it('resolves the signing material for a specific account', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', { securityToken: 'tok-a' }))
    await store.upsert(credential('uid-b', { securityToken: 'tok-b' }))

    expect((await store.resolve('uid-b'))?.token).toBe('tok-b')
    expect((await store.resolve('uid-a'))?.token).toBe('tok-a')
  })

  it('clear() drops every account and the legacy file', async () => {
    await writeFile(legacyPath, JSON.stringify(credential('uid-legacy')), 'utf8')
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-b'))

    await store.clear()

    expect(await store.ids()).toEqual([])
    expect(existsSync(legacyPath)).toBe(false)
    expect(existsSync(accountsPath)).toBe(true)
  })

  it('falls back to a token hash when there is no userId (pasted token)', () => {
    const pasted = { token: 'pasted-token' }
    expect(accountIdOf(pasted)).toBe(accountIdOf(pasted))
    expect(accountIdOf(pasted)).not.toBe(accountIdOf({ token: 'other' }))
  })

  it('keys by userId when the provider gives one', () => {
    expect(accountIdOf(credentialFromOAuth(token({ userId: 'uid-1' })))).toBe('uid-1')
  })

  // 实测（2026-09-30，真实账号）：上游的 token 响应里 user_id / user_name 都是空串，
  // 所以真实登录只能落到 DPoP 公钥这一级。
  it('keys by the DPoP public key when the provider gives no identity', () => {
    const cred = credentialFromOAuth(token({ userId: '', userName: '' }))
    expect(accountIdOf(cred)).toMatch(/^k[0-9a-f]{15}$/)
  })

  it('gives two accounts different keys even without a user id', () => {
    const a = credentialFromOAuth(token({ userId: '', userName: '', dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'aaa', y: 'bbb', d: 'ccc' } }))
    const b = credentialFromOAuth(token({ userId: '', userName: '', dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'xxx', y: 'yyy', d: 'zzz' } }))
    expect(accountIdOf(a)).not.toBe(accountIdOf(b))
  })

  // 关键性质：续期会轮换 token，账号身份**不能**跟着变，否则每次续期都多出一个账号。
  it('keeps the key stable across a token rotation', () => {
    const before = credentialFromOAuth(token({ userId: '', userName: '' }))
    const after = credentialFromOAuth(token({
      userId: '', userName: '', securityToken: 'rotated', refreshToken: 'rotated',
    }))
    expect(accountIdOf(after)).toBe(accountIdOf(before))
  })

  it('pasting a token overwrites the same manual account instead of adding one', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    await store.set('first-paste')
    await store.set('second-paste')

    expect(await store.ids()).toEqual([MANUAL_ACCOUNT_ID])
    expect((await store.credential(MANUAL_ACCOUNT_ID))?.token).toBe('second-paste')
  })

  it('reports signable only when the account carries AK/SK', async () => {
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a'))
    await store.set('pasted-token')

    const byId = new Map((await store.list()).map(a => [a.id, a]))
    expect(byId.get('uid-a')?.signable).toBe(true)
    expect(byId.get(MANUAL_ACCOUNT_ID)?.signable).toBe(false)
  })
})

describe('per-account refresh', () => {
  const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

  function slowRefresh(result: unknown): void {
    refreshTokenMock.mockImplementation(() => new Promise(resolve => {
      setTimeout(() => resolve(result), 30)
    }))
  }

  const soon = (): Record<string, unknown> => ({ expiration: new Date(Date.now() + 60_000).toISOString() })

  it('refreshes each account independently', async () => {
    const refreshed: string[] = []
    refreshTokenMock.mockImplementation(async (_config: unknown, payload: { userId?: string }) => {
      refreshed.push(payload.userId ?? '')
      return token({ userId: payload.userId, securityToken: 'fresh' })
    })
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))
    await store.upsert(credential('uid-b', soon()))

    await store.resolve('uid-a')
    await store.resolve('uid-b')

    expect(refreshed.sort()).toEqual(['uid-a', 'uid-b'])
  })

  // refresh_token 是一次性的：同一个账号并发刷新会烧掉它，并把失败那次的 stale
  // 盖在成功那次刚拿到的凭证上。本机真实踩过一次。
  it('refreshes a single account only once under concurrency', async () => {
    slowRefresh(token({ userId: 'uid-a', securityToken: 'fresh' }))
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))

    const results = await Promise.all([
      store.resolve('uid-a'),
      store.resolve('uid-a'),
      store.resolve('uid-a'),
    ])

    expect(refreshTokenMock).toHaveBeenCalledTimes(1)
    expect(results.map(r => r?.token)).toEqual(['fresh', 'fresh', 'fresh'])
  })

  it('a sign-in requested during an in-flight refresh waits for the lock and wins', async () => {
    let release: (value: unknown) => void = () => {}
    refreshTokenMock.mockImplementation(() => new Promise(resolve => { release = resolve }))
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))

    const pending = store.resolve('uid-a')
    // 等到「刷新真的发出去」再重登：`resolve` 前面还有一次异步读盘，一个 setImmediate
    // 不等它走到刷新那一步（实测那时还没调用 refreshToken，重登反而把刷新整个替掉了）。
    for (let i = 0; i < 200 && refreshTokenMock.mock.calls.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(refreshTokenMock).toHaveBeenCalledTimes(1)
    // 网络刷新期间同一把锁也保护 UI/重登写入；重登排队并最终覆盖刷新结果。
    const signingIn = store.upsert(credential('uid-a', { securityToken: 'brand-new-token', expiration: new Date(Date.now() + 24 * 3600 * 1000).toISOString() }))
    release(token({ userId: 'uid-a', securityToken: 'stale-refresh' }))
    await Promise.all([pending, signingIn])

    expect((await store.credential('uid-a'))?.token).toBe('brand-new-token')
    expect(JSON.parse(await readFile(accountsPath, 'utf8')).accounts['uid-a'].token).toBe('brand-new-token')
  })

  it('serializes the network refresh itself across stores without losing the rotated token', async () => {
    const first = new CodeArtsAccountStore(accountsPath)
    const second = new CodeArtsAccountStore(accountsPath)
    await first.upsert(credential('uid-a', soon()))
    await second.ids()
    let release: (value: unknown) => void = () => {}
    let active = 0
    let maxActive = 0
    refreshTokenMock.mockImplementation(() => {
      active += 1
      maxActive = Math.max(maxActive, active)
      expect(existsSync(refreshLockPath(dir))).toBe(true)
      return new Promise(resolve => {
        release = value => {
          active -= 1
          resolve(value)
        }
      })
    })

    const resolvingFirst = first.resolve('uid-a')
    for (let i = 0; i < 200 && refreshTokenMock.mock.calls.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const resolvingSecond = second.resolve('uid-a')
    release(token({ userId: 'uid-a', securityToken: 'fresh-shared', refreshToken: 'refresh-rotated-once' }))
    const [a, b] = await Promise.all([resolvingFirst, resolvingSecond])

    expect(refreshTokenMock).toHaveBeenCalledTimes(1)
    expect(maxActive).toBe(1)
    expect(a?.token).toBe('fresh-shared')
    expect(b?.token).toBe('fresh-shared')
    const stored = JSON.parse(await readFile(accountsPath, 'utf8')).accounts['uid-a']
    expect(stored.token).toBe('fresh-shared')
    expect(stored.refreshToken).toBe('refresh-rotated-once')
    expect(stored.stale).toBeUndefined()
  })

  it('holds the same refresh lock during the direct stale-recovery path', async () => {
    refreshTokenMock.mockImplementation(async () => {
      expect(existsSync(refreshLockPath(dir))).toBe(true)
      return token({ userId: 'uid-a', securityToken: 'revived', refreshToken: 'refresh-revived' })
    })
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', { ...soon(), stale: true }))

    const result = await store.keepAlive()

    expect(result).toMatchObject({ checked: 1, refreshed: 1, needsLogin: [] })
    const stored = JSON.parse(await readFile(accountsPath, 'utf8')).accounts['uid-a']
    expect(stored.token).toBe('revived')
    expect(stored.refreshToken).toBe('refresh-revived')
    expect(stored.stale).toBeUndefined()
  })

  it('does not let an older refresh erase identity adopted while it was running', async () => {
    const first = new CodeArtsAccountStore(accountsPath)
    const second = new CodeArtsAccountStore(accountsPath)
    await first.upsert(credential('', soon()), 'legacy')
    await second.ids()
    let release: (value: unknown) => void = () => {}
    refreshTokenMock.mockImplementation(() => new Promise(resolve => { release = resolve }))
    const refreshing = first.resolve('legacy')
    for (let i = 0; i < 200 && refreshTokenMock.mock.calls.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }

    let adopted = false
    const adopting = second.adoptIdentity('legacy', {
      userId: 'uid-real', userName: 'alice', domainId: 'domain-real',
    }).then(() => { adopted = true })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(adopted).toBe(false)
    release(token({ userId: '', userName: '', securityToken: 'fresh-without-identity', refreshToken: 'refresh-identity-safe' }))
    await Promise.all([refreshing, adopting])

    const doc = JSON.parse(await readFile(accountsPath, 'utf8'))
    expect(doc.accounts.legacy).toBeUndefined()
    expect(doc.accounts['uid-real']).toMatchObject({
      token: 'fresh-without-identity',
      refreshToken: 'refresh-identity-safe',
      userId: 'uid-real',
      userName: 'alice',
      domainId: 'domain-real',
    })
  })
})

// issue #8：`forceRefresh` 曾经的失败路径也返回凭据（已 stale 的旧 token），
// shim 判 `!== undefined` 恒成立 ⇒ 必然拿死 token 再打一次上游。
describe('forceRefresh', () => {
  const soon = (): Record<string, unknown> => ({ expiration: new Date(Date.now() + 60_000).toISOString() })

  it('returns the fresh credential when the refresh succeeds', async () => {
    refreshTokenMock.mockResolvedValue(token({ userId: 'uid-a', securityToken: 'fresh' }))
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))

    expect((await store.forceRefresh('uid-a'))?.token).toBe('fresh')
  })

  it('returns undefined when the refresh token is dead', async () => {
    refreshTokenMock.mockRejectedValue(new OAuthTokenError('refresh', 400, '{"error":"invalid_grant"}'))
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))

    expect(await store.forceRefresh('uid-a')).toBeUndefined()
    // 凭证真失效才落 stale；卡片据此提示重新登录。
    expect((await store.credential('uid-a'))?.stale).toBe(true)
  })

  it('returns undefined for a transient failure instead of handing back the dead token', async () => {
    refreshTokenMock.mockRejectedValue(new TypeError('fetch failed'))
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))

    expect(await store.forceRefresh('uid-a')).toBeUndefined()
    // 临时失败不能把账号判死 —— 这正是 issue #8 里「重启也救不回来」的根因。
    expect((await store.credential('uid-a'))?.stale).toBeUndefined()
  })
})

// 2026-11-13 现场：守护进程和插件同时持有同一账号的刷新权。keeper 先刷成功、
// 轮换了 refresh_token；插件拿着旧令牌去刷，上游回 STS5.1806「已经用过」。
// 旧逻辑把它当永久失效，并且把带旧令牌的凭证写回磁盘，覆盖掉 keeper 刚写的新令牌。
describe('refresh token rotated by another writer', () => {
  const soon = (): Record<string, unknown> => ({ expiration: new Date(Date.now() + 60_000).toISOString() })
  const USED = '{"error_code":"STS5.1806","error_msg":"invalid refresh token: \'the refresh token has been used\'"}'

  /** 模拟 keeper 先一步把磁盘上的令牌换掉。 */
  async function keeperRotated(): Promise<void> {
    const doc = {
      version: 1,
      order: ['uid-a', 'uid-b'],
      accounts: {
        'uid-a': credential('uid-a', { ...soon(), refreshToken: 'refresh-a-new' }),
        'uid-b': credential('uid-b', { ...soon(), refreshToken: 'refresh-b-new' }),
      },
    }
    await writeFile(accountsPath, JSON.stringify(doc), 'utf8')
  }

  it('reloads the rotated token and succeeds instead of marking the account stale', async () => {
    refreshTokenMock.mockImplementation(async (_cfg: unknown, payload: { userId?: string; refreshToken?: string }) => {
      if (payload.refreshToken === 'refresh-1') throw new OAuthTokenError('refresh', 400, USED)
      return token({ userId: payload.userId, securityToken: 'fresh' })
    })
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))
    await store.upsert(credential('uid-b'))
    await keeperRotated()

    const resolved = await store.resolve('uid-a')
    expect(refreshTokenMock).toHaveBeenCalledTimes(1)
    // 初始核代际已经拦下旧令牌，唯一一次就必须用 keeper 写的新令牌。
    expect((refreshTokenMock.mock.calls[0]?.[1] as { refreshToken?: string }).refreshToken).toBe('refresh-a-new')
    expect(resolved?.token).toBe('fresh')
    // 也不许把账号判死。
    expect(JSON.parse(await readFile(accountsPath, 'utf8')).accounts['uid-a'].stale).toBeUndefined()
    // 关键回归点：另一个账号刚被轮换出来的令牌不能被覆盖回旧的。
    expect(JSON.parse(await readFile(accountsPath, 'utf8')).accounts['uid-b'].refreshToken).toBe('refresh-b-new')
  })

  it('keeps retrying instead of marking stale when the disk token did not move yet', async () => {
    // 2026-11-18 00:06 的现场回归：插件正在刷、还没写回磁盘的那一小会儿，守护进程
    // （或这边的重读）看到的是旧令牌。旧实现在这里直接判死，两个账号一起要求重新登录。
    refreshTokenMock.mockRejectedValue(new OAuthTokenError('refresh', 400, USED))
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))
    await store.upsert(credential('uid-b'))

    await store.resolve('uid-a')

    const doc = JSON.parse(await readFile(accountsPath, 'utf8'))
    expect(doc.accounts['uid-a'].stale).toBeUndefined()
    expect(doc.accounts['uid-b'].stale).toBeUndefined()
  })

  it('marks stale only after the used streak reaches the limit', async () => {
    refreshTokenMock.mockRejectedValue(new OAuthTokenError('refresh', 400, USED))
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))

    // 前两次只是冷却，第三次才认账。冷却窗口内 ensureFresh 不会再打网络，
    // 所以这里直接反复调 forceRefresh 把连续次数推上去。
    for (let round = 1; round <= 3; round += 1) {
      await store.forceRefresh('uid-a')
      const doc = JSON.parse(await readFile(accountsPath, 'utf8'))
      if (round < 3) expect(doc.accounts['uid-a'].stale, `round ${round}`).toBeUndefined()
      // 让冷却早点结束，模拟下一次真实调用发生在 60 秒后。
      vi.setSystemTime(new Date(Date.now() + 61_000))
    }
    const doc = JSON.parse(await readFile(accountsPath, 'utf8'))
    expect(doc.accounts['uid-a'].stale).toBe(true)
  })

  it('does not count a busy lock as a used-token failure and reports UI writes as busy', async () => {
    refreshTokenMock.mockRejectedValue(new OAuthTokenError('refresh', 400, USED))
    const store = new CodeArtsAccountStore(accountsPath)
    await store.upsert(credential('uid-a', soon()))
    await store.ids()
    const release = await acquireRefreshLock(refreshLockPath(dir))
    expect(release).toBeDefined()
    vi.useFakeTimers()
    try {
      for (let round = 0; round < 3; round += 1) {
        const pending = store.forceRefresh('uid-a')
        await vi.advanceTimersByTimeAsync(REFRESH_LOCK_WAIT_MS + 200)
        await expect(pending).resolves.toBeUndefined()
      }
      expect(refreshTokenMock).not.toHaveBeenCalled()
      let doc = JSON.parse(await readFile(accountsPath, 'utf8'))
      expect(doc.accounts['uid-a'].stale).toBeUndefined()

      const writing = store.setAksk('BLOCKED-AK', 'BLOCKED-SK')
      await vi.advanceTimersByTimeAsync(REFRESH_LOCK_WAIT_MS + 200)
      await expect(writing).rejects.toThrow('账号文档正在被另一个进程修改，请稍后重试')
      doc = JSON.parse(await readFile(accountsPath, 'utf8'))
      expect(doc.aksk).toBeUndefined()
    } finally {
      vi.useRealTimers()
      await release?.()
    }
  })
})
