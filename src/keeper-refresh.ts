/**
 * keeper 的单账号续期临界区。
 *
 * 独立成模块只是为了能在不启动常驻进程的情况下做并发回归测试；生产入口仍是
 * keeper-main.ts。一次性 refresh_token 的网络调用与最终写入必须共用同一把锁。
 */

import {
  readAccountDocument,
  writeJsonAtomic,
  type CodeArtsCredential,
} from './auth.ts'
import {
  defaultLoginConfig,
  OAuthTokenError,
  refreshToken,
  type OAuthToken,
} from './oauth.ts'
import { withRefreshLock } from './refresh-lock.ts'

/** 与 AccountSlot 对齐：连续三次真实提交路径撞上已用令牌才判死。 */
const USED_MAX_STREAK = 3

export type KeeperRefreshOutcome =
  | { status: 'busy' }
  | { status: 'superseded' }
  | { status: 'refreshed'; token: OAuthToken }
  | { status: 'failed'; failure: unknown; used: boolean; streak: number }
  | { status: 'stale'; failure: unknown; used: boolean; streak: number }

interface KeeperRefreshOptions {
  accountsPath: string
  lockPath: string
  id: string
  expected: CodeArtsCredential
  usedStreak: Map<string, number>
  /** 测试注入；生产默认仍是真实 OAuth 刷新。 */
  refresh?: typeof refreshToken
  /** 测试可缩短锁等待；省略时沿用 refresh-lock 的默认预算。 */
  lockWaitMs?: number
}

function sameGeneration(a: CodeArtsCredential | undefined, b: CodeArtsCredential): boolean {
  return a !== undefined
    && a.token === b.token
    && a.refreshToken === b.refreshToken
    && a.accessKeyId === b.accessKeyId
    && a.secretAccessKey === b.secretAccessKey
    && a.expiration === b.expiration
    && a.storedAt === b.storedAt
    && a.userId === b.userId
    && a.userName === b.userName
    && a.domainId === b.domainId
}

/**
 * 在一个账号的一把锁内完成：核代际 → 网络刷新 → 读最新/核代际 → 写入。
 *
 * busy/superseded 都不是凭证失败：不会累计 usedStreak，也不会写 stale。锁覆盖了
 * 网络请求，所以遵循锁协议的写入方不可能在刷新成功与提交之间插入另一代凭证。
 */
export async function refreshKeeperAccount(options: KeeperRefreshOptions): Promise<KeeperRefreshOutcome> {
  const {
    accountsPath,
    lockPath,
    id,
    expected,
    usedStreak,
    refresh = refreshToken,
    lockWaitMs,
  } = options
  const outcome = await withRefreshLock(lockPath, async (): Promise<KeeperRefreshOutcome> => {
    const initial = await readAccountDocument(accountsPath)
    if (!sameGeneration(initial?.accounts[id], expected)) {
      usedStreak.delete(id)
      return { status: 'superseded' }
    }

    let next: OAuthToken | undefined
    let failure: unknown
    try {
      next = await refresh(defaultLoginConfig(), {
        userId: expected.userId ?? '',
        userName: expected.userName ?? '',
        domainId: expected.domainId ?? '',
        securityToken: expected.token,
        accessKeyId: expected.accessKeyId ?? '',
        secretAccessKey: expected.secretAccessKey ?? '',
        expiration: expected.expiration ?? '',
        refreshToken: expected.refreshToken ?? '',
        clientId: expected.clientId ?? '',
        dpopPrivateKey: expected.dpopPrivateKey as NonNullable<CodeArtsCredential['dpopPrivateKey']>,
      })
    } catch (error: unknown) {
      failure = error
    }

    // 网络结束后仍须再读一次并核对同一代际；虽然所有正常写入方都受锁约束，
    // 这一步继续防御外部手工改文件、崩溃恢复和非协作旧版本写入。
    const latest = await readAccountDocument(accountsPath)
    const current = latest?.accounts[id]
    if (latest === undefined || !sameGeneration(current, expected)) {
      usedStreak.delete(id)
      return { status: 'superseded' }
    }
    const currentCredential = current as CodeArtsCredential

    if (next !== undefined) {
      latest.accounts[id] = {
        ...currentCredential,
        token: next.securityToken,
        accessKeyId: next.accessKeyId,
        secretAccessKey: next.secretAccessKey,
        refreshToken: next.refreshToken === '' ? currentCredential.refreshToken : next.refreshToken,
        dpopPrivateKey: next.dpopPrivateKey,
        clientId: next.clientId,
        expiration: next.expiration,
        storedAt: Date.now(),
        stale: false,
      }
      await writeJsonAtomic(accountsPath, latest)
      usedStreak.delete(id)
      return { status: 'refreshed', token: next }
    }

    const used = failure instanceof OAuthTokenError && failure.refreshTokenUsed
    const permanent = failure instanceof OAuthTokenError && failure.permanent
    if (used) {
      const streak = (usedStreak.get(id) ?? 0) + 1
      usedStreak.set(id, streak)
      if (streak >= USED_MAX_STREAK) {
        latest.accounts[id] = { ...currentCredential, stale: true }
        await writeJsonAtomic(accountsPath, latest)
        return { status: 'stale', failure, used: true, streak }
      }
      return { status: 'failed', failure, used: true, streak }
    }

    usedStreak.delete(id)
    if (permanent) {
      latest.accounts[id] = { ...currentCredential, stale: true }
      await writeJsonAtomic(accountsPath, latest)
      return { status: 'stale', failure, used: false, streak: 0 }
    }
    return { status: 'failed', failure, used: false, streak: 0 }
  }, { waitMs: lockWaitMs })
  return outcome ?? { status: 'busy' }
}
