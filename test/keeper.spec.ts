import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeArtsAccountStore, credentialFromOAuth, readAccountDocument } from '../src/auth.ts'
import { refreshKeeperAccount } from '../src/keeper-refresh.ts'
import { OAuthTokenError } from '../src/oauth.ts'
import { acquireRefreshLock, refreshLockPath } from '../src/refresh-lock.ts'
import {
  KEEPER_STALE_MS,
  KEEPER_TICK_MS,
  bundledNodeExecutable,
  clearKeeperHandoff,
  isDshInstallerTempDir,
  keeperHandoffPath,
  keeperHandoffRecent,
  keeperLogPath,
  keeperStatePath,
  nodeLauncher,
  pidAlive,
  keeperScriptPath,
  keeperNextPassAt,
  keeperStats,
  readKeeperState,
  spawnKeeper,
  stopKeeper,
  writeKeeperHandoff,
  writeKeeperState,
  type CodeArtsKeeperState,
} from '../src/keeper.ts'

/**
 * 守护进程协议层的测试：状态文件的读写、判活、以及「结束」这件事的语义。
 *
 * 这里刻意不真的去 spawn 一个常驻进程 —— 那会把测试变成有副作用的后台泄漏。
 * spawn 只验「脚本不存在时老实报错」这条失败路径，这正是打包漏了 keeper-main
 * 时用户会撞上的情形。
 */

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codearts-keeper-'))
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

function state(overrides: Partial<CodeArtsKeeperState> = {}): CodeArtsKeeperState {
  return {
    version: 1,
    pid: process.pid,
    startedAt: Date.now(),
    heartbeatAt: Date.now(),
    ...overrides,
  }
}

describe('keeper state file', () => {
  it('round-trips the pid and heartbeat', () => {
    writeKeeperState(state({ pid: 4242, lastPass: { at: 1, checked: 2, refreshed: 1, needsLogin: ['a'] } }), home)
    const read = readKeeperState(home)
    expect(read?.pid).toBe(4242)
    expect(read?.lastPass?.refreshed).toBe(1)
    expect(read?.lastPass?.needsLogin).toEqual(['a'])
  })

  it('answers undefined for a missing or malformed file', async () => {
    expect(readKeeperState(home)).toBeUndefined()
    await writeFile(keeperStatePath(home), '{not json', 'utf8')
    expect(readKeeperState(home)).toBeUndefined()
    await writeFile(keeperStatePath(home), '{"pid":"nope"}', 'utf8')
    expect(readKeeperState(home)).toBeUndefined()
  })

  it('parses Windows-style paths without mangling the drive letter', () => {
    // keeperScriptPath 以前是手撕 URL.pathname，Windows 上会得到 `/F:/...`。
    expect(keeperScriptPath()).not.toMatch(/^\/[A-Za-z]:/)
    expect(keeperScriptPath().replace(/\\/g, '/')).toMatch(/keeper-main\.mjs$/)
  })

  it('keeps the log next to the state file', () => {
    expect(keeperLogPath(home)).toBe(join(home, '.codearts-keeper.log'))
    expect(keeperStatePath(home)).toBe(join(home, '.codearts-keeper.json'))
  })
})

describe('keeperStats', () => {
  // 判活必须同时看心跳和 pid：进程被 SIGKILL 时来不及改心跳，只剩新鲜的心跳会让
  // 插件以为「守护还在」，于是自己永不让路，凭证就一直不续。
  it('needs both a fresh heartbeat and a live pid', () => {
    writeKeeperState(state({ pid: process.pid }), home)
    expect(keeperStats(home).alive).toBe(true)
  })

  it('calls a stale heartbeat dead', () => {
    writeKeeperState(state({ pid: process.pid, heartbeatAt: Date.now() - KEEPER_STALE_MS - 1 }), home)
    expect(keeperStats(home).alive).toBe(false)
  })

  it('calls a recycled pid dead even with a fresh heartbeat', () => {
    // 0 是 Windows 的 System Idle Process，永远「在」，用来模拟「心跳很新但进程不是我们的」。
    writeKeeperState(state({ pid: 0 }), home)
    expect(keeperStats(home).alive).toBe(false)
  })

  it('does not treat an idle process as alive', () => {
    expect(pidAlive(0)).toBe(false)
    expect(pidAlive(-1)).toBe(false)
    expect(pidAlive(process.pid)).toBe(true)
  })

  // Windows 上 `process.kill(pid, 0)` 会 TerminateProcess 真的把进程杀掉；这个探活的
  // 调用方是 keeperStats()，用错实现就是「每查一次状态杀一次守护进程」。
  it('probes a live pid without killing it', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' })
    try {
      await new Promise(resolve => child.once('spawn', resolve))
      expect(pidAlive(child.pid as number)).toBe(true)
      // 探活之后它必须还活着。
      expect(child.exitCode).toBeNull()
      expect(pidAlive(child.pid as number)).toBe(true)
    } finally {
      child.kill()
    }
  })
})

describe('keeperNextPassAt', () => {
  // 插件靠这个时间点决定「这一轮该我刷还是让给守护进程」。判错了就是两边一起刷
  // （令牌互相作废）或者两边都不刷（凭证裸奔到过期）。
  it('lands one tick plus a grace period after the last pass', () => {
    const at = 1_700_000_000_000
    expect(keeperNextPassAt(state({ lastPass: { at, checked: 0, refreshed: 0, needsLogin: [] } })))
      .toBe(at + KEEPER_TICK_MS + KEEPER_STALE_MS)
  })

  // 还没跑过任何一轮时（刚起来、账号文档读不出来），以启动时刻为准。
  it('falls back to the start time when no pass has completed', () => {
    const startedAt = 1_700_000_000_000
    expect(keeperNextPassAt(state({ startedAt, lastPass: undefined })))
      .toBe(startedAt + KEEPER_TICK_MS + KEEPER_STALE_MS)
  })

  it('treats a missing state file as never', () => {
    expect(keeperNextPassAt(undefined)).toBe(0)
  })
})

describe('spawnKeeper', () => {
  it('refuses to start when the bundle is missing the entry file', () => {
    const outcome = spawnKeeper({ scriptPath: join(home, 'keeper-main.mjs') })
    expect(outcome.ok).toBe(false)
    expect(outcome.reason).toContain('keeper script missing')
  })
})

describe('stopKeeper', () => {
  // 用户按「结束」时状态文件里可能还留着一个早就没了的 pid；这种情况下「停掉」是
  // 成功，不是失败 —— 目标状态就是「没有守护进程」。
  it('reports success and cleans up when nothing is running', async () => {
    writeKeeperState(state({ pid: 0 }), home)
    const outcome = await stopKeeper(home)
    expect(outcome.ok).toBe(true)
    expect(readKeeperState(home)).toBeUndefined()
    await expect(readFile(join(home, '.codearts-keeper.stop'), 'utf8')).rejects.toThrow()
  })

  it('leaves no state file behind so the switch cannot be flipped on by a ghost', async () => {
    await mkdir(home, { recursive: true })
    // 不能用 process.pid 当假 pid：stopKeeper 会认真地把「那个进程」杀掉，测试进程
    // 自己就成了靶子。用 0（Windows 的 System Idle Process）当「早就没了的 pid」。
    writeKeeperState(state({ pid: 0 }), home)
    await stopKeeper(home)
    expect(readKeeperState(home)).toBeUndefined()
  })
})

describe('update installer handoff', () => {
  // keeper 必须在更新安装器启动后让路，但也不能被"用户装别的软件"误伤 —— 两条判据
  // 缺一不可：目录名像 NSIS 插件目录，且里面真有我们安装器的 window-frame.dll。
  it('recognises only the DSH installer temp dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codearts-inst-'))
    try {
      const ours = join(root, 'nsA123.tmp')
      await mkdir(ours)
      await writeFile(join(ours, 'window-frame.dll'), '')
      expect(isDshInstallerTempDir(ours)).toBe(true)

      const noDll = join(root, 'nsB456.tmp')
      await mkdir(noDll)
      expect(isDshInstallerTempDir(noDll)).toBe(false)

      const otherName = join(root, 'tempA123')
      await mkdir(otherName)
      await writeFile(join(otherName, 'window-frame.dll'), '')
      expect(isDshInstallerTempDir(otherName)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps the switch from being turned off only while the marker is fresh', async () => {
    expect(keeperHandoffRecent(home)).toBe(false)
    expect(keeperHandoffPath(home)).toBe(join(home, '.codearts-keeper.handoff'))

    writeKeeperHandoff('update installer detected', home)
    expect(keeperHandoffRecent(home)).toBe(true)

    await writeFile(keeperHandoffPath(home), JSON.stringify({ at: Date.now() - 16 * 60 * 1000, reason: 'x' }), 'utf8')
    expect(keeperHandoffRecent(home)).toBe(false)
  })

  it('drops the marker so it cannot mask a later real death', () => {
    writeKeeperHandoff('update installer detected', home)
    clearKeeperHandoff(home)
    expect(keeperHandoffRecent(home)).toBe(false)
  })

  // 主路：keeper 用宿主自带的 node.exe 跑，进程名不是 DeepSeek Harness.exe，
  // 安装器就不会把它当成"应用还在跑"。拿不到 bundled node 时才退回宿主 exe。
  it('prefers the bundled node over the host executable', () => {
    const launcher = nodeLauncher()
    expect(launcher.command.length).toBeGreaterThan(0)
    const bundled = bundledNodeExecutable()
    if (bundled !== undefined) expect(launcher.command).toBe(bundled)
  })
})

describe('keeper per-account refresh lock', () => {
  function oauthToken(overrides: Record<string, unknown> = {}): never {
    return {
      securityToken: 'keeper-sts-old',
      accessKeyId: '',
      secretAccessKey: '',
      refreshToken: 'keeper-refresh-old',
      clientId: 'client-1',
      dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'fixture-x', y: 'fixture-y', d: 'fixture-d' },
      expiration: new Date(Date.now() + 60_000).toISOString(),
      userId: 'uid-a',
      userName: 'alice',
      domainId: 'domain-a',
      ...overrides,
    } as never
  }

  async function seed() {
    const accountsPath = join(home, '.codearts-accounts.json')
    const expected = credentialFromOAuth(oauthToken())
    await new CodeArtsAccountStore(accountsPath).upsert(expected)
    return {
      accountsPath,
      expected,
      options: {
        accountsPath,
        lockPath: refreshLockPath(home),
        id: 'uid-a',
        expected,
        usedStreak: new Map<string, number>(),
      },
    }
  }

  it('serializes concurrent network refreshes and preserves the successful rotated token', async () => {
    const { options } = await seed()
    let release: (value: unknown) => void = () => {}
    const refresh = vi.fn(() => new Promise(resolve => { release = resolve }))
    const first = refreshKeeperAccount({ ...options, refresh: refresh as never })
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const second = refreshKeeperAccount({ ...options, refresh: refresh as never })
    release(oauthToken({ securityToken: 'keeper-sts-new', refreshToken: 'keeper-refresh-new' }))
    const [a, b] = await Promise.all([first, second])

    expect(a.status).toBe('refreshed')
    expect(b.status).toBe('superseded')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(options.usedStreak.size).toBe(0)
    expect((await readAccountDocument(options.accountsPath))?.accounts['uid-a']).toMatchObject({
      token: 'keeper-sts-new',
      refreshToken: 'keeper-refresh-new',
      userId: 'uid-a',
      userName: 'alice',
      domainId: 'domain-a',
      stale: false,
    })
  })

  it('does not count lock-busy as a used-token failure or mark stale', async () => {
    const { options } = await seed()
    const release = await acquireRefreshLock(options.lockPath)
    const refresh = vi.fn()
    try {
      const outcome = await refreshKeeperAccount({ ...options, refresh, lockWaitMs: 100 })
      expect(outcome.status).toBe('busy')
      expect(refresh).not.toHaveBeenCalled()
      expect(options.usedStreak.size).toBe(0)
      expect((await readAccountDocument(options.accountsPath))?.accounts['uid-a']?.stale).toBeUndefined()
    } finally {
      await release?.()
    }
  })

  it('does not count a superseded commit as a used-token failure or mark stale', async () => {
    const { options } = await seed()
    options.usedStreak.set('uid-a', 2) // 上一代已有两次失败，换代后不能第三次误标 stale。
    const replacement = { ...options.expected, token: 'replacement-from-relogin', storedAt: Date.now() + 1 }
    await new CodeArtsAccountStore(options.accountsPath).upsert(replacement)
    const refresh = vi.fn(async () => {
      throw new OAuthTokenError('refresh', 400, 'STS5.1806 the refresh token has been used')
    })
    const outcome = await refreshKeeperAccount({ ...options, refresh })

    expect(outcome.status).toBe('superseded')
    expect(refresh).not.toHaveBeenCalled()
    expect(options.usedStreak.size).toBe(0)
    const stored = (await readAccountDocument(options.accountsPath))?.accounts['uid-a']
    expect(stored?.token).toBe('replacement-from-relogin')
    expect(stored?.stale).toBeUndefined()
  })
})
