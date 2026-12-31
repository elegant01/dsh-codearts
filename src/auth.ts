/**
 * CodeArts credential store.
 *
 * 真实 CodeArts 桌面端聊天需要：STS `security_token` + 临时 AK/SK（HMAC 签名）
 * + refresh_token（绑定 DPoP 私钥用于续期）。本模块持久化这全套 OAuth 凭证，
 * 并提供自动续期。同时也保留"手动粘贴 security_token"的兜底（但无 AK/SK 时只能
 * 作为降级态，聊天会被 APIG 拒）。
 *
 * @module dsh-codearts/auth
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, writeFile, chmod, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { refreshToken, defaultLoginConfig, OAuthTokenError, type OAuthToken } from './oauth.ts'
import { refreshLockPath, withRefreshLock } from './refresh-lock.ts'
import { clearTransportSessionKeys } from './transport-security.ts'
import type { CallerIdentity } from './upstream.ts'

/** 福利领取的上限；失败无所谓，卡住登录才是问题。 */
const CLAIM_TIMEOUT_MS = 15_000

/** 两条凭证里较新的一条（`storedAt` 缺失视为最旧）。 */
function newerCredential(a: CodeArtsCredential, b: CodeArtsCredential): CodeArtsCredential {
  const at = typeof a.storedAt === 'number' ? a.storedAt : 0
  const bt = typeof b.storedAt === 'number' ? b.storedAt : 0
  return bt > at ? b : a
}

/** 持久化的完整凭证。 */
export interface CodeArtsCredential {
  /** STS security_token（聊天鉴权 + AK/SK 签名时的 X-Security-Token）。 */
  token: string
  /** 临时 AK/SK（HMAC 签名用）。手动粘贴场景可能为空。 */
  accessKeyId?: string
  secretAccessKey?: string
  /** refresh_token（续期用）。 */
  refreshToken?: string
  /** 续期绑定的 DPoP 私钥（JWK）。 */
  dpopPrivateKey?: OAuthToken['dpopPrivateKey']
  /** OAuth client_id（刷新需与登录时一致）。 */
  clientId?: string
  /** STS 过期时间（ISO）。 */
  expiration?: string
  /** 用户标识。 */
  userId?: string
  userName?: string
  /** 华为云账号的 domain（`/snap-manager/v1/current/user` 会返回）。 */
  domainId?: string
  /** 可选标注。 */
  label?: string
  /** 存盘时间（epoch ms）。 */
  storedAt?: number
  /** 续期已尝试且失败（多半已过期），需用户重新登录。 */
  stale?: boolean
  /**
   * 用户手动暂停：凭证还在、也未必过期，只是暂时不想用它。
   *
   * 和 `stale` 分开：`stale` 是「这个号坏了，必须重新登录」，这里只是「先别派活」。
   * 恢复时不需要重新登录，也不会清掉池里的禁用/冷却状态。
   */
  paused?: boolean
  /** 用户置顶：轮转时优先用这个号（仍受冷却与并发槽位约束）。 */
  pinned?: boolean
}

/** 从 OAuthToken 落库。 */
export function credentialFromOAuth(t: OAuthToken, label?: string): CodeArtsCredential {
  return {
    token: t.securityToken,
    accessKeyId: t.accessKeyId,
    secretAccessKey: t.secretAccessKey,
    refreshToken: t.refreshToken,
    dpopPrivateKey: t.dpopPrivateKey,
    clientId: t.clientId,
    expiration: t.expiration,
    userId: t.userId,
    userName: t.userName,
    domainId: t.domainId,
    label: label ?? t.userName ?? t.userId,
    storedAt: Date.now(),
  }
}

export function codeartsAuthPath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.codearts-auth.json')
}

export async function loadCredential(path: string): Promise<CodeArtsCredential | undefined> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw) as Partial<CodeArtsCredential>
    if (typeof parsed.token !== 'string' || parsed.token.length === 0) return undefined
    return { ...parsed, token: parsed.token } as CodeArtsCredential
  } catch {
    return undefined
  }
}

/** 原子写一个 JSON 文件（0600）。 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const body = JSON.stringify(value, null, 2)
  // tmp 名必须唯一：登录轮询扇出 / 续期与登录撞车时会对同一路径并发落库，
  // 共用一个 `${path}.tmp` 时先完成的 rename 会把 tmp 挪走，后一个 chmod 就 ENOENT。
  const tmp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await writeFile(tmp, body, { mode: 0o600 })
    // chmod 只是尽力而为（Windows 上近乎空操作），失败不能把整个流程掀翻。
    await chmod(tmp, 0o600).catch(() => {})
    await rename(tmp, path)
  } catch {
    await unlink(tmp).catch(() => {})
    await writeFile(path, body, { mode: 0o600 })
  }
}

export async function saveCredential(path: string, cred: CodeArtsCredential): Promise<void> {
  await writeJsonAtomic(path, cred)
}

export async function clearCredential(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch {
    // already gone
  }
}

export interface ResolvedCredential {
  /** 本地账号 id，仅用于清理对应会话密钥；不含凭证材料。 */
  accountId?: string
  token: string
  accessKeyId?: string
  secretAccessKey?: string
  securityToken: string
}

/** 续期必需的三样；ensureFresh 已确认齐全才会走到 refresh。 */
interface RefreshMaterials {
  refreshToken: string
  dpopPrivateKey: NonNullable<CodeArtsCredential['dpopPrivateKey']>
  clientId: string
}

/**
 * 领取限时福利（幂等）；无 AK/SK 时静默跳过。
 *
 * 必须带超时：领取失败不该拖住登录/续期。早先没传 signal，claimBenefit 的
 * fetch 就没有任何超时 —— 福利接口一旦不响应，ensureFresh() 永远不返回，
 * 跟着卡死的是整个聊天请求。
 */
async function claimIfPossible(cred: CodeArtsCredential): Promise<void> {
  if (!cred.accessKeyId || !cred.secretAccessKey) return
  try {
    const { claimBenefit } = await import('./upstream.ts')
    await claimBenefit(
      {
        token: cred.token,
        accessKeyId: cred.accessKeyId,
        secretAccessKey: cred.secretAccessKey,
        securityToken: cred.token,
      },
      AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    )
  } catch {
    // 领取失败不阻断登录（接口宽松，幂等）。
  }
}

/**
 * 续期判定：距过期不足这个时长就去刷。
 *
 * 上游签发的 token 有效期是**固定的 2 小时**（实测 2026-11-10：落库 09:44:01、
 * 过期 11:44:00），不会因为「一直在用」而顺延。所以「能连续十几天不用登录」
 * 的前提是**总有人在过期前把它续掉**，一旦长时间没有请求进来（比如晚上关了 DSH
 * 超过两小时），第二天必然过期 —— 表现就是「隔天就要重新登录」。
 *
 * 原先这里是 5 分钟，等于只在最后一刻才补救：进程稍一停顿、或者那 5 分钟里恰好
 * 没有请求，这次续期窗口就整个错过了。放宽到 30 分钟，配合后台保活定时器
 * （见 index.ts 的 keepAliveLoop），只要 DSH 开着就几乎不可能真的到期。
 */
const REFRESH_SKEW_MS = 30 * 60 * 1000

/**
 * 一次续期最多试几次。
 *
 * 只对「可能自己好」的失败（网络、超时、5xx、429）重试；`invalid_grant` 这类
 * 试多少次都一样，第一趟就收工。issue #8 之前是「任何失败一次就落 stale」，
 * 一次网络抖动 = 永久失效，只能重新登录。
 */
const REFRESH_MAX_ATTEMPTS = 3
/** 重试退避基数（250ms → 750ms），总等待不到 1 秒，不给请求路径添负担。 */
const REFRESH_RETRY_BASE_MS = 250
/**
 * 瞬时失败用尽重试后，多久内不再碰 refresh_token。
 *
 * 不设这个闸门的话，token 已过期时每个请求都会再刷一遍 —— 上游抖动期间会把
 * 一次性 refresh_token 反复烧掉，把「暂时失败」放大成「真的失效」。
 */
const REFRESH_TRANSIENT_BLOCK_MS = 60_000
/**
 * `STS5.1806`（refresh_token 已被用掉）连续撞上几次才判死。
 *
 * 这个码本身**不能**证明凭证坏了：另一个写入方（守护进程）恰好先用掉了同一个令牌，
 * 撞上的这一方手里拿的就是旧值。绝大多数情况下下一轮重读磁盘就能拿到新令牌。
 * 连续 3 次、每次之间隔一个瞬时冷却还都是这个结果，才算真的没救了 ——
 * 早先一次就判死，2026-11-18 00:06 两个号同时被误杀（见 `refresh-lock.ts` 的说明）。
 */
const REFRESH_USED_MAX_STREAK = 3

/** 失败是不是「凭证真的没了」；只有这一类才允许写 `stale`。 */
function isPermanentRefreshFailure(error: unknown): boolean {
  return error instanceof OAuthTokenError && error.permanent
}

/** 失败是不是「refresh_token 被别处用掉了」（一次性令牌轮换，可以重读磁盘恢复）。 */
function isRefreshTokenUsed(error: unknown): boolean {
  return error instanceof OAuthTokenError && error.refreshTokenUsed
}

/** 日志里只放原因与状态码，别把整段响应体抄进去（可能有账号信息）。 */
function describeRefreshFailure(error: unknown): string {
  if (error instanceof OAuthTokenError) return `HTTP ${error.status} ${error.body.slice(0, 200)}`
  return error instanceof Error ? error.message : String(error)
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** 续期结果：`ok` 为假时仍带当前凭证，调用方据此决定「继续用」还是「别重试」。 */
type RefreshOutcome =
  | { ok: true; cred: CodeArtsCredential }
  | { ok: false; cred: CodeArtsCredential | undefined; permanent: boolean; reason: string }

export class CodeArtsCredentialStore {
  private _current: CodeArtsCredential | undefined
  private _path: string
  /** 正在进行的刷新。并发请求必须共用它，不能各刷一次。 */
  private _inflight: Promise<RefreshOutcome> | undefined
  /** 瞬时失败后的冷却：这之前不再拿 refresh_token 去撞上游。 */
  private _refreshBlockedUntil = 0
  /** 续期失败的落地日志（由宿主注入；测试里没有就是静默）。 */
  private readonly log?: (message: string) => void
  /**
   * 凭证代际。重登/清除会推进它，让还在飞的刷新发现自己过期，
   * 从而不把刷新结果写回去覆盖掉刚拿到的新凭证。
   */
  private _gen = 0

  /** 作废在飞的刷新；任何直接写凭证的路径都要先调它。 */
  private invalidateInflight(): void {
    this._gen += 1
    this._inflight = undefined
    // 换了新凭证就不该再背上一份「上次瞬时失败」的冷却。
    this._refreshBlockedUntil = 0
  }

  constructor(path: string, log?: (message: string) => void) {
    this._path = path
    this.log = log
  }

  setPath(path: string): void {
    this.invalidateInflight()
    this._current = undefined
    this._path = path
  }

  /** 给 shim 用：返回签名所需全套。 */
  async resolve(): Promise<ResolvedCredential | undefined> {
    const cred = await this.ensureFresh()
    if (cred === undefined) return undefined
    return {
      token: cred.token,
      accessKeyId: cred.accessKeyId,
      secretAccessKey: cred.secretAccessKey,
      securityToken: cred.token,
    }
  }

  async current(): Promise<CodeArtsCredential | undefined> {
    return (this._current ??= await loadCredential(this._path))
  }

  /** 从 OAuth 登录结果落库。 */
  async setFromOAuth(t: OAuthToken, label?: string): Promise<void> {
    // 重登拿到的新凭证优先级最高：先作废在飞的刷新，别让旧刷新回头覆盖它。
    this.invalidateInflight()
    const cred = credentialFromOAuth(t, label)
    await saveCredential(this._path, cred)
    this._current = cred
    await this.claimIfPossible(cred)
  }

  /** 领取限时福利（幂等）；无 AK/SK 时静默跳过。 */
  private async claimIfPossible(cred: CodeArtsCredential): Promise<void> {
    await claimIfPossible(cred)
  }

  /** 手动粘贴 security_token（降级态，无 AK/SK）。 */
  async set(token: string, label?: string): Promise<void> {
    this.invalidateInflight()
    const cred: CodeArtsCredential = {
      token: token.trim(),
      label,
      storedAt: Date.now(),
    }
    await saveCredential(this._path, cred)
    this._current = cred
  }

  async clear(): Promise<void> {
    this.invalidateInflight()
    this._current = undefined
    clearTransportSessionKeys()
    await clearCredential(this._path)
  }

  async hasCredential(): Promise<boolean> {
    return (await this.current()) !== undefined
  }

  /**
   * 自动续期：若距过期不足 `REFRESH_SKEW_MS` 且具备 refresh 条件，则刷新并落库。
   * 返回当前（可能已刷新）凭证。
   */
  async ensureFresh(): Promise<CodeArtsCredential | undefined> {
    const gen = this._gen
    const cred = this._current ?? (await loadCredential(this._path))
    // 读盘是异步的，用户可能正好在这个窗口里重登或登出。此时**以内存为准**：
    // 既不重新读盘（clear 的删除也是异步的，可能还没落盘，读回来的是已作废的
    // 那份，会把已登出的凭证复活），也不去刷新（结果会盖掉刚拿到的新凭证）。
    if (this._gen !== gen) return this._current
    this._current = cred
    if (!cred) return undefined
    if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return cred
    const exp = cred.expiration ? Date.parse(cred.expiration) : NaN
    // 这里必须走同一个 REFRESH_SKEW_MS：早先是硬编码的 5 分钟，和常量各自漂移，
    // 改常量对这条路径不生效。
    const soon = Number.isNaN(exp) ? false : exp - Date.now() < REFRESH_SKEW_MS
    if (!soon) return cred
    if (Date.now() < this._refreshBlockedUntil) return cred
    return (await this.runRefresh(cred)).cred
  }

  /** 真正去刷一次；失败按错误类别决定「重试 / 冷却 / 落 stale」。 */
  private async runRefresh(cred: CodeArtsCredential): Promise<RefreshOutcome> {
    const inflight = this._inflight ??= this.refresh(cred, {
      refreshToken: cred.refreshToken ?? '',
      dpopPrivateKey: cred.dpopPrivateKey as NonNullable<CodeArtsCredential['dpopPrivateKey']>,
      clientId: cred.clientId ?? '',
    }).finally(() => {
      this._inflight = undefined
    })
    return inflight
  }

  private async refresh(cred: CodeArtsCredential, mat: RefreshMaterials): Promise<RefreshOutcome> {
    const gen = this._gen
    /**
     * 这次刷新的结果还能不能往回写。光看代际号不够：重登是异步落库的，可能在
     * 本次刷新启动**之后**才把 _current 换掉，那时代际号已经来不及拦。所以还要
     * 确认「当前凭证仍然是这次刷新的那一份」。
     */
    const stillCurrent = (): boolean => this._gen === gen && this._current === cred
    let lastError: unknown
    for (let attempt = 1; attempt <= REFRESH_MAX_ATTEMPTS; attempt += 1) {
      try {
        const refreshed = await refreshToken(
          defaultLoginConfig(),
          {
            userId: cred.userId ?? '',
            userName: cred.userName ?? '',
            domainId: '',
            securityToken: cred.token,
            accessKeyId: cred.accessKeyId ?? '',
            secretAccessKey: cred.secretAccessKey ?? '',
            expiration: cred.expiration ?? '',
            refreshToken: mat.refreshToken,
            clientId: mat.clientId,
            dpopPrivateKey: mat.dpopPrivateKey,
          },
        )
        const next = credentialFromOAuth(refreshed, cred.label)
        this._refreshBlockedUntil = 0
        if (!stillCurrent()) return { ok: true, cred: next }
        await saveCredential(this._path, next)
        this._current = next
        await this.claimIfPossible(next)
        return { ok: true, cred: next }
      } catch (error: unknown) {
        lastError = error
        // 凭证真失效：再试也是同一个结果，直接收工（下面落 stale）。
        if (isPermanentRefreshFailure(error)) break
        this.log?.(`[dsh-codearts] refresh ${cred.label ?? 'account'} attempt ${attempt}/${REFRESH_MAX_ATTEMPTS} failed (transient): ${describeRefreshFailure(error)}`)
        if (attempt < REFRESH_MAX_ATTEMPTS) {
          await sleep(REFRESH_RETRY_BASE_MS * (2 ** (attempt - 1)))
        }
      }
    }
    const used = isRefreshTokenUsed(lastError)
    const permanent = !used && isPermanentRefreshFailure(lastError)
    const reason = describeRefreshFailure(lastError)
    if (permanent) {
      // 只有 invalid_grant 这一类才把账号判死：落 stale 让卡片提示重新登录，
      // 而不是静默用过期凭证。
      cred.stale = true
    } else if (used) {
      // 令牌被别处用掉了：只冷却一会儿，别落 stale —— 也绝不能把这份旧凭证写回去，
      // 那会把对方刚拿到的 refresh_token 覆盖掉（实测过一次，只能重新登录）。
      this._refreshBlockedUntil = Date.now() + 10_000
    } else {
      // 网络/超时/5xx/429：凭证本身没坏，绝不能落 stale —— 那正是 issue #8 里
      // 「一次抖动就必须重登」的根因。冷却一会儿，后面还有机会自己好。
      this._refreshBlockedUntil = Date.now() + REFRESH_TRANSIENT_BLOCK_MS
    }
    this.log?.(`[dsh-codearts] refresh ${cred.label ?? 'account'} failed (${permanent ? 'permanent, marked stale' : used ? 'refresh token already used elsewhere, will reload' : `transient, retry in ${Math.round(REFRESH_TRANSIENT_BLOCK_MS / 1000)}s`}): ${reason}`)
    if (!stillCurrent()) return { ok: false, cred: this._current, permanent, reason }
    this._current = cred
    if (permanent) {
      try {
        await saveCredential(this._path, cred)
      } catch {
        // 落库失败也不阻断，内存里已标记。
      }
    }
    return { ok: false, cred, permanent, reason }
  }
}

export function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

export function makeSharedSecret(): string {
  return randomBytes(32).toString('base64url')
}

// ---------------------------------------------------------------------------
// 多账号
// ---------------------------------------------------------------------------

/**
 * 手工粘贴 token 的降级账号固定用这个 id：再粘一次是**覆盖**，而不是又加一个。
 */
export const MANUAL_ACCOUNT_ID = 'manual'

/** 设置界面输入并本地落盘的 AK/SK 凭证（与 OAuth 账号共存，各自按启用开关参与轮转）。 */
export interface CodeArtsAkskCredential {
  accessKeyId: string
  secretAccessKey: string
  /** 可选：临时 STS security token（配合临时 AK/SK）。 */
  securityToken?: string
  label?: string
  storedAt?: number
  paused?: boolean
  pinned?: boolean
}

/** AK/SK 生效时在账号池中使用的虚拟账号 id。 */
export const AKSK_ACCOUNT_ID = 'aksk'

/** 账号集合文档（`.codearts-accounts.json`）。 */
export interface CodeArtsAccountDocument {
  version: 1
  /** 展示顺序。 */
  order: string[]
  accounts: Record<string, CodeArtsCredential>
  /** 设置界面输入的 AK/SK；与 OAuth 账号共存参与轮转。 */
  aksk?: CodeArtsAkskCredential
}

export interface CodeArtsAccountSummary {
  id: string
  label?: string
  userName?: string
  expiration?: string
  storedAt?: number
  /** 上次续期失败，需要重新登录。 */
  stale: boolean
  /** 带 AK/SK，能产生签名（只有 security_token 的降级凭证不能）。 */
  signable: boolean
  /** 用户手动暂停（不参与轮转）。 */
  paused: boolean
  /** 用户置顶（轮转优先）。 */
  pinned: boolean
  /** 凭证来源（oauth / aksk / manual）。 */
  source?: 'oauth' | 'aksk' | 'manual'
}

/** 是否 OAuth 凭证（用于账号来源与启用模式的判定）。 */
export function isOAuthCredential(cred: CodeArtsCredential): boolean {
  return (typeof cred.refreshToken === 'string' && cred.refreshToken !== '')
    || cred.dpopPrivateKey !== undefined
    || (typeof cred.clientId === 'string' && cred.clientId !== '')
}

/** 只显示 AK 的首尾，SK 永不返回。 */
export function maskedAccessKeyId(accessKeyId: string): string {
  const value = accessKeyId.trim()
  if (value.length <= 6) return '****'
  return `${value.slice(0, 4)}****${value.slice(-2)}`
}

function isOAuthAccount(id: string, cred: CodeArtsCredential): boolean {
  return id !== MANUAL_ACCOUNT_ID && isOAuthCredential(cred)
}

function akskCredential(aksk: CodeArtsAkskCredential): CodeArtsCredential {
  return {
    token: aksk.securityToken ?? '',
    accessKeyId: aksk.accessKeyId,
    secretAccessKey: aksk.secretAccessKey,
    ...(aksk.label === undefined ? {} : { label: aksk.label }),
    ...(aksk.storedAt === undefined ? {} : { storedAt: aksk.storedAt }),
    ...(aksk.paused === true ? { paused: true } : {}),
    ...(aksk.pinned === true ? { pinned: true } : {}),
  }
}

function summarizeAksk(aksk: CodeArtsAkskCredential): CodeArtsAccountSummary {
  const label = typeof aksk.label === 'string' && aksk.label.trim() !== ''
    ? aksk.label.trim()
    : maskedAccessKeyId(aksk.accessKeyId)
  return {
    id: AKSK_ACCOUNT_ID,
    label,
    ...(aksk.storedAt === undefined ? {} : { storedAt: aksk.storedAt }),
    stale: false,
    signable: true,
    paused: aksk.paused === true,
    pinned: aksk.pinned === true,
    source: 'aksk',
  }
}

export function codeartsAccountsPath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.codearts-accounts.json')
}

/**
 * 续期失败的落地日志路径。
 *
 * 宿主对插件 `info`/`debug` 日志没有出口，`warn` 会弹系统通知，所以「续期为什么失败」
 * 只能写插件自己的文件。只记原因、状态码和是否落 stale，不含任何 token。
 */
export function codeartsRefreshLogPath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.codearts-refresh.log')
}

/**
 * 槽位取证日志路径（只有 `DSH_CODEARTS_DEBUG=1` 时才写）。
 *
 * 记 acquire/release 的时间点与在飞计数，用来证实或排除「本地槽位泄漏」
 * （issue #8）。默认关闭：正常使用不需要这份噪音。
 */
export function codeartsDebugLogPath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.codearts-debug.log')
}

/**
 * 账号的自然键，按稳定性依次退让：
 *
 * 1. `userId` —— 最理想，同一个人永远同一个键。
 * 2. `userName`。
 * 3. **DPoP 公钥**。实测上游的 token 响应里 `user_id` / `user_name` **都是空串**
 *    （2026-09-30 用真实账号核对），所以前两级拿不到。DPoP 密钥由每次登录生成、
 *    续期时原样复用，因此「同一次登录」内稳定、不同账号必然不同 —— 比拿 token
 *    做键好，因为 token 每次续期都会轮换。
 * 4. 最后才退回 token 哈希（手工粘贴的降级凭证没有 DPoP 密钥）。
 *
 * 已知代价：上游不给稳定身份，所以**对同一个账号重新登录**会被当成新账号，
 * 旧条目会自己失效（凭据被拒 → 停用）并可在卡片上删掉。
 */
export function accountIdOf(cred: CodeArtsCredential): string {
  if (typeof cred.userId === 'string' && cred.userId !== '') return cred.userId
  if (typeof cred.userName === 'string' && cred.userName !== '') return cred.userName
  const jwk = cred.dpopPrivateKey
  if (jwk !== undefined && typeof jwk.x === 'string' && typeof jwk.y === 'string') {
    return `k${createHash('sha256').update(`${jwk.x}.${jwk.y}`).digest('hex').slice(0, 15)}`
  }
  return `t${createHash('sha256').update(cred.token).digest('hex').slice(0, 15)}`
}

export function summarizeAccount(id: string, cred: CodeArtsCredential): CodeArtsAccountSummary {
  return {
    id,
    ...cred.label === undefined ? {} : { label: cred.label },
    ...cred.userName === undefined ? {} : { userName: cred.userName },
    ...cred.expiration === undefined ? {} : { expiration: cred.expiration },
    ...cred.storedAt === undefined ? {} : { storedAt: cred.storedAt },
    stale: cred.stale === true,
    signable: typeof cred.accessKeyId === 'string' && cred.accessKeyId !== '' &&
      typeof cred.secretAccessKey === 'string' && cred.secretAccessKey !== '',
    paused: cred.paused === true,
    pinned: cred.pinned === true,
    source: isOAuthAccount(id, cred) ? 'oauth' : 'manual',
  }
}

/**
 * 单个账号的内存状态与续期。
 *
 * 每个账号一份、互不干扰。`refresh_token` 是一次性的，上游在刷新时会轮换它：
 * 同一账号内并发刷新会烧掉它、并让失败的那次把 `stale` 盖在成功那次刚拿到的
 * 凭证上，登录态就此写死（本机真实踩过一次）。所以这里保留单凭证时代验证过的
 * 「单飞 + 代际」两条保护，只是作用域缩到单个账号。
 */
class AccountSlot {
  private _cred: CodeArtsCredential
  private _inflight: Promise<RefreshOutcome> | undefined
  private _gen = 0
  // 不用 TS 参数属性（constructor(private x)）：本项目的探针脚本用
  // `node --experimental-strip-types` 直接跑源码，那个模式不支持参数属性。
  private readonly persist: (
    cred: CodeArtsCredential,
    expected: CodeArtsCredential,
    lockHeld?: boolean,
  ) => Promise<boolean>
  private readonly runExclusive: <T>(
    expected: CodeArtsCredential,
    fn: (current: CodeArtsCredential, changed: boolean) => Promise<T>,
  ) => Promise<T | undefined>
  private readonly log?: (message: string) => void
  /** 瞬时失败后的冷却：这之前不再拿 refresh_token 去撞上游。 */
  private _refreshBlockedUntil = 0
  /** 最近一次续期失败的类型，供 store 判断要不要「重读磁盘再试一次」。 */
  private _lastFailure: 'used' | 'permanent' | 'transient' | undefined
  /** `STS5.1806` 连续撞了几次（成功一次就清零）；见 `REFRESH_USED_MAX_STREAK`。 */
  private _usedStreak = 0

  constructor(
    cred: CodeArtsCredential,
    persist: (
      cred: CodeArtsCredential,
      expected: CodeArtsCredential,
      lockHeld?: boolean,
    ) => Promise<boolean>,
    runExclusive: <T>(
      expected: CodeArtsCredential,
      fn: (current: CodeArtsCredential, changed: boolean) => Promise<T>,
    ) => Promise<T | undefined>,
    log?: (message: string) => void,
  ) {
    this._cred = cred
    this.persist = persist
    this.runExclusive = runExclusive
    this.log = log
  }

  get credential(): CodeArtsCredential {
    return this._cred
  }

  /** 最近一次续期失败的类型（只在失败后读；下一次成功会清空）。 */
  get lastFailure(): 'used' | 'permanent' | 'transient' | undefined {
    return this._lastFailure
  }

  /**
   * 这一份凭证是不是真的完了。
   *
   * `_lastFailure === 'used'` 只代表「这一趟撞上了已用过的令牌」，还要看连续撞了几次：
   * 一两次是并发轮换的正常现象，重读磁盘就能恢复。
   */
  get exhausted(): boolean {
    if (this._cred.stale === true) return true
    if (this._lastFailure === 'permanent') return true
    return this._lastFailure === 'used' && this._usedStreak >= REFRESH_USED_MAX_STREAK
  }

  /** 把这份凭证标成 stale 并落库；提交时仍校验开始续期前的代际。 */
  async markStale(): Promise<void> {
    if (this._cred.stale === true) return
    const expected = this._cred
    const next = { ...expected, stale: true }
    if (await this.persist(next, expected)) this._cred = next
  }

  /** 账号被替换或删除：作废在飞的刷新，别让它回头写回旧值。 */
  invalidate(): void {
    this._gen += 1
    this._inflight = undefined
    this._refreshBlockedUntil = 0
  }

  async ensureFresh(): Promise<CodeArtsCredential> {
    const cred = this._cred
    // 已知要重新登录了，再刷也是白刷（而且会白烧一次请求）。
    if (cred.stale === true) return cred
    if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return cred
    const exp = cred.expiration ? Date.parse(cred.expiration) : NaN
    const soon = Number.isNaN(exp) ? false : exp - Date.now() < REFRESH_SKEW_MS
    if (!soon) return cred
    if (Date.now() < this._refreshBlockedUntil) return cred
    await this.runRefresh(cred, 'scheduled')
    return this._cred
  }

  /**
   * 不管还剩多久，立刻续期一次。
   *
   * 给上游回 `invalid_iam_token` 时用：token 可能被提前作废（另一个客户端续期、
   * 上游轮换），而 `expiration` 还写着几小时之后，`ensureFresh` 根本不会动。
   * 仍然走单飞，避免并发请求把一次性的 refresh_token 烧掉。
   *
   * **失败返回 undefined**：调用方拿它判断「要不要用同一个号重试」。以前失败也
   * 返回凭据（已 stale 的旧 token），`!== undefined` 恒成立 ⇒ 必然拿死 token 再打
   * 一次上游（issue #8 的第二个根因）。
   */
  async forceRefresh(): Promise<CodeArtsCredential | undefined> {
    const cred = this._cred
    if (cred.stale === true) return undefined
    if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return undefined
    if (Date.now() < this._refreshBlockedUntil) return undefined
    const outcome = await this.runRefresh(cred, 'force')
    return outcome.ok ? outcome.cred : undefined
  }

  /**
   * 复验一个被判 stale 的账号：拿 refresh_token 再试一次。
   *
   * 只给后台保活循环用（20 分钟一轮）。为什么需要：1.3.0 及以前只要有**一次**续期
   * 失败就永久落 stale，网络抖动也会 —— 那些被误判的账号不该逼用户重新登录。
   * 真的 invalid_grant 会继续失败，一轮只多一个请求，代价可以忽略。
   */
  async verifyStale(): Promise<boolean> {
    const cred = this._cred
    if (!cred.refreshToken || !cred.dpopPrivateKey || !cred.clientId) return false
    if (Date.now() < this._refreshBlockedUntil) return false
    // stale 复验也是一次真正的 refresh_token 网络轮换，必须与 ensureFresh/forceRefresh
    // 共用单飞和同一把跨进程锁，不能绕过 runRefresh 直接调用 refresh()。
    const outcome = await this.runRefresh(cred, 'verify')
    return outcome.ok
  }

  /**
   * 单飞执行一次续期。跨进程锁覆盖网络请求与最终提交，一次性 refresh_token
   * 不会被另一个进程同时使用。拿不到锁时本轮直接跳过，不记失败、不累计
   * usedStreak，也不写 stale；若等锁期间代际已变，则先采用锁内读到的最新凭证。
   */
  private async runRefresh(
    cred: CodeArtsCredential,
    mode: 'scheduled' | 'force' | 'verify',
  ): Promise<RefreshOutcome> {
    const inflight = this._inflight ??= this.runExclusive(cred, async (current, changed) => {
      if (changed) {
        // 仍在本 slot 上继续，但这次 refresh() 必须绑定新代际；不能作废旧 inflight。
        this._gen += 1
        this._refreshBlockedUntil = 0
        this._lastFailure = undefined
        this._usedStreak = 0
      }
      this._cred = current

      // force 的调用目的是换掉刚刚被上游拒绝的 token；等锁时若另一个写入方
      // 已经换掉它，就直接采用新值，不能再无意义地烧一次 refresh_token。
      if (mode === 'force' && changed
        && (current.token !== cred.token || current.refreshToken !== cred.refreshToken)) {
        return { ok: true as const, cred: current }
      }
      // stale 复验同理：另一进程已经复活时无需再刷。
      if (mode === 'verify' && changed && current.stale !== true) {
        return { ok: true as const, cred: current }
      }
      if (mode === 'scheduled') {
        const exp = current.expiration ? Date.parse(current.expiration) : NaN
        const soon = Number.isNaN(exp) ? false : exp - Date.now() < REFRESH_SKEW_MS
        if (current.stale === true || !soon) return { ok: true as const, cred: current }
      }
      if (!current.refreshToken || !current.dpopPrivateKey || !current.clientId) {
        return {
          ok: false as const,
          cred: current,
          permanent: false,
          reason: 'latest credential has no refresh materials',
        }
      }
      return this.refresh(current, {
        refreshToken: current.refreshToken,
        dpopPrivateKey: current.dpopPrivateKey,
        clientId: current.clientId,
      })
    }).then(outcome => outcome ?? {
      ok: false as const,
      cred: this._cred,
      permanent: false,
      reason: 'refresh lock busy or credential superseded',
    }).finally(() => {
      this._inflight = undefined
    })
    return inflight
  }

  private async refresh(cred: CodeArtsCredential, mat: RefreshMaterials): Promise<RefreshOutcome> {
    const gen = this._gen
    // 光看代际号不够：账号被替换是异步落库的，可能在本轮刷新启动**之后**才换掉
    // _cred，那时代际号已经来不及拦。所以还要确认「当前凭证仍是这一份」。
    const stillCurrent = (): boolean => this._gen === gen && this._cred === cred
    let lastError: unknown
    for (let attempt = 1; attempt <= REFRESH_MAX_ATTEMPTS; attempt += 1) {
      try {
        const refreshed = await refreshToken(defaultLoginConfig(), {
          userId: cred.userId ?? '',
          userName: cred.userName ?? '',
          domainId: '',
          securityToken: cred.token,
          accessKeyId: cred.accessKeyId ?? '',
          secretAccessKey: cred.secretAccessKey ?? '',
          expiration: cred.expiration ?? '',
          refreshToken: mat.refreshToken,
          clientId: mat.clientId,
          dpopPrivateKey: mat.dpopPrivateKey,
        })
        const next = credentialFromOAuth(refreshed, cred.label)
        this._refreshBlockedUntil = 0
        this._lastFailure = undefined
        this._usedStreak = 0
        if (!stillCurrent()) return { ok: false, cred: this._cred, permanent: false, reason: 'credential changed while refreshing' }
        if (!await this.persist(next, cred, true)) {
          return { ok: false, cred: this._cred, permanent: false, reason: 'credential changed while refreshing' }
        }
        this._cred = next
        await claimIfPossible(next)
        return { ok: true, cred: next }
      } catch (error: unknown) {
        lastError = error
        // `STS5.1806`（令牌已被别处用掉）也属于「再试同一个令牌毫无意义」：
        // 一次性令牌用掉就用掉了，同一个值重试只会再撞一次。直接出循环，
        // 由下面按 used 处理 —— 交给 store 重读磁盘拿新令牌。
        if (isPermanentRefreshFailure(error) || isRefreshTokenUsed(error)) break
        this.log?.(`[dsh-codearts] refresh ${cred.label ?? 'account'} attempt ${attempt}/${REFRESH_MAX_ATTEMPTS} failed (transient): ${describeRefreshFailure(error)}`)
        if (attempt < REFRESH_MAX_ATTEMPTS) {
          await sleep(REFRESH_RETRY_BASE_MS * (2 ** (attempt - 1)))
        }
      }
    }
    const used = isRefreshTokenUsed(lastError)
    const permanent = !used && isPermanentRefreshFailure(lastError)
    const reason = describeRefreshFailure(lastError)
    if (used) {
      // 令牌被另一个写入方（守护进程）用掉：不能落 stale、更不能把这份旧凭证写回去
      // —— 那会把对方刚拿到的 refresh_token 覆盖掉。留给 store 重读磁盘再试。
      // 连续撞满 REFRESH_USED_MAX_STREAK 次才认账（见 `exhausted`）。
      this._usedStreak += 1
      this._lastFailure = 'used'
      this._refreshBlockedUntil = Date.now() + REFRESH_TRANSIENT_BLOCK_MS
      this.log?.(`[dsh-codearts] refresh ${cred.label ?? 'account'} hit a used refresh token (${this._usedStreak}/${REFRESH_USED_MAX_STREAK}), reloading from disk`)
      if (!stillCurrent()) return { ok: false, cred: this._cred, permanent: false, reason }
      this._cred = cred
      return { ok: false, cred, permanent: false, reason }
    }
    this._usedStreak = 0
    if (permanent) {
      // 只有 invalid_grant 这一类才把账号判死：落 stale 让卡片提示重新登录。
      this._lastFailure = 'permanent'
    } else {
      // 网络/超时/5xx/429：凭证本身没坏，绝不能落 stale（issue #8 的根因）。
      this._lastFailure = 'transient'
      this._refreshBlockedUntil = Date.now() + REFRESH_TRANSIENT_BLOCK_MS
    }
    this.log?.(`[dsh-codearts] refresh ${cred.label ?? 'account'} failed (${used ? 'refresh token already used elsewhere, will reload from disk' : permanent ? 'permanent, marked stale' : `transient, retry in ${Math.round(REFRESH_TRANSIENT_BLOCK_MS / 1000)}s`}): ${reason}`)
    if (!stillCurrent()) return { ok: false, cred: this._cred, permanent, reason }
    if (permanent) {
      const stale = { ...cred, stale: true }
      try {
        if (await this.persist(stale, cred, true)) this._cred = stale
      } catch {
        // 落库失败也不阻断；磁盘未被旧代际覆盖。
      }
    } else {
      this._cred = cred
    }
    return { ok: false, cred: this._cred, permanent, reason }
  }
}

/**
 * 读账号文档。
 *
 * 导出给守护进程（`keeper-main.ts`）用：它跑在 DSH 之外的独立进程里，只做「读文档 →
 * 续期 → 写回」这一件事，不需要 `CodeArtsAccountStore` 那套槽位/冷却/单飞状态。
 */
function parseAkskCredential(value: unknown): CodeArtsAkskCredential | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const accessKeyId = typeof record.accessKeyId === 'string' ? record.accessKeyId.trim() : ''
  const secretAccessKey = typeof record.secretAccessKey === 'string' ? record.secretAccessKey.trim() : ''
  if (accessKeyId === '' || secretAccessKey === '') return undefined
  const out: CodeArtsAkskCredential = { accessKeyId, secretAccessKey }
  if (typeof record.securityToken === 'string' && record.securityToken.trim() !== '') {
    out.securityToken = record.securityToken.trim()
  }
  if (typeof record.label === 'string' && record.label.trim() !== '') out.label = record.label.trim()
  if (typeof record.storedAt === 'number' && Number.isFinite(record.storedAt)) out.storedAt = record.storedAt
  if (record.paused === true) out.paused = true
  if (record.pinned === true) out.pinned = true
  return out
}

export async function readAccountDocument(path: string): Promise<CodeArtsAccountDocument | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<CodeArtsAccountDocument>
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const accounts = (parsed.accounts ?? {}) as Record<string, CodeArtsCredential>
    const order = Array.isArray(parsed.order)
      ? parsed.order.filter((id): id is string => typeof id === 'string')
      : []
    // 防御：文档里存在但不在 order 中的账号也要列出来。
    for (const id of Object.keys(accounts)) if (!order.includes(id)) order.push(id)
    const aksk = parseAkskCredential(parsed.aksk)
    return { version: 1, order, accounts, ...(aksk === undefined ? {} : { aksk }) }
  } catch {
    return undefined
  }
}

function emptyAccountDocument(): CodeArtsAccountDocument {
  return { version: 1, order: [], accounts: {} }
}

/** 续期结果只能覆盖自己开始时的那一代；暂停等展示字段不参与代际判断。 */
function sameCredentialGeneration(a: CodeArtsCredential | undefined, b: CodeArtsCredential): boolean {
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

function sameCredential(a: CodeArtsCredential, b: CodeArtsCredential): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** 多账号凭证存储：一个账号一份槽位，共用一个文档文件。 */
export class CodeArtsAccountStore {
  private _doc: CodeArtsAccountDocument | undefined
  private _slots = new Map<string, AccountSlot>()
  private _loading: Promise<void> | undefined

  private readonly path: string
  /** 旧版单凭证文件；新文档不存在时把它收编成第一个账号。 */
  private readonly legacyPath: string
  /** 续期失败的落地日志（由宿主注入；测试里没有就是静默）。 */
  private readonly log?: (message: string) => void

  constructor(path: string, legacyPath?: string, options: { log?: (message: string) => void } = {}) {
    this.path = path
    this.legacyPath = legacyPath ?? join(dirname(path), '.codearts-auth.json')
    this.log = options.log
  }

  /** 插件、重新登录与 keeper 共用同一把文档锁。 */
  private slotLockPath(): string {
    return refreshLockPath(dirname(this.path))
  }

  private async loaded(): Promise<void> {
    this._loading ??= this.load()
    return this._loading
  }

  /**
   * 唯一的文档写入口：锁内读最新、改最新、原子写，再让内存槽位采用刚写入的文档。
   * `write:false` 用于发现目标已变化时只采用磁盘新值，不做任何回写。
   */
  private async transact<T>(
    change: (doc: CodeArtsAccountDocument) => { value: T; write?: boolean },
    lockHeld = false,
  ): Promise<T> {
    const commit = async (): Promise<{ value: T }> => {
      const latest = await readAccountDocument(this.path) ?? emptyAccountDocument()
      const next = change(latest)
      if (next.write !== false) await writeJsonAtomic(this.path, latest)
      this.adopt(latest)
      return { value: next.value }
    }
    // refresh() 已持有跨进程锁，最终提交必须显式复用该锁；再次 withRefreshLock
    // 会等待自己持锁直到超时，形成重入死锁。
    const result = lockHeld
      ? await commit()
      : await withRefreshLock(this.slotLockPath(), commit)
    if (result === undefined) throw new Error('账号文档正在被另一个进程修改，请稍后重试')
    return result.value
  }

  private async load(): Promise<void> {
    const doc = await readAccountDocument(this.path)
    if (doc !== undefined) {
      this.adopt(doc)
      return
    }
    // 迁移同样走文档锁，避免与另一个进程的首次初始化或登录写撞车。
    const legacy = await loadCredential(this.legacyPath)
    if (legacy === undefined) {
      this.adopt(emptyAccountDocument())
      return
    }
    await this.transact(latest => {
      if (Object.keys(latest.accounts).length > 0 || latest.aksk !== undefined) {
        return { value: undefined, write: false }
      }
      const id = accountIdOf(legacy)
      latest.accounts[id] = legacy
      if (!latest.order.includes(id)) latest.order.push(id)
      return { value: undefined }
    })
  }

  /**
   * 一个账号的完整续期临界区：拿锁后先读最新并核对开始时的代际，再执行网络
   * 刷新；最终 persist(..., true) 在同一临界区内重读、核验、写入并 adopt。
   */
  private refreshLockFor(id: string) {
    return async <T>(
      expected: CodeArtsCredential,
      fn: (current: CodeArtsCredential, changed: boolean) => Promise<T>,
    ): Promise<T | undefined> => withRefreshLock(this.slotLockPath(), async () => {
      const latest = await readAccountDocument(this.path)
      const current = latest?.accounts[id]
      if (current === undefined) return undefined
      const changed = !sameCredentialGeneration(current, expected)
      const value = await fn(current, changed)
      // fn 可能只做“采用最新代际”而不写盘，也可能已通过 persist(..., true)
      // 写入并 adopt。再读当前文件统一收尾，两种情况都不会复活开始时的旧快照。
      const after = await readAccountDocument(this.path)
      if (after !== undefined) this.adopt(after)
      return value
    })
  }

  private adopt(doc: CodeArtsAccountDocument): void {
    const previous = this._slots
    this._doc = doc
    this._slots = new Map()
    for (const [id, slot] of previous) {
      const next = doc.accounts[id]
      if (next === undefined || !sameCredential(slot.credential, next)) slot.invalidate()
    }
    for (const [id, cred] of Object.entries(doc.accounts)) {
      const existing = previous.get(id)
      if (existing !== undefined && sameCredential(existing.credential, cred)) {
        this._slots.set(id, existing)
      } else {
        this._slots.set(id, new AccountSlot(cred, this.persisterFor(id), this.refreshLockFor(id), this.log))
      }
    }
  }

  private persisterFor(id: string): (
    cred: CodeArtsCredential,
    expected: CodeArtsCredential,
    lockHeld?: boolean,
  ) => Promise<boolean> {
    return async (cred, expected, lockHeld = false) => {
      const written = await this.transact(latest => {
        if (!sameCredentialGeneration(latest.accounts[id], expected)) {
          return { value: false, write: false }
        }
        const current = latest.accounts[id] as CodeArtsCredential
        latest.accounts[id] = {
          ...cred,
          // 暂停/置顶/身份可与网络刷新前后发生，不属于被刷新替换的 OAuth 材料。
          // 即使 adoptIdentity 已补全 userId/userName/domainId，旧刷新也不能把它们抹掉。
          ...(current.paused === undefined ? {} : { paused: current.paused }),
          ...(current.pinned === undefined ? {} : { pinned: current.pinned }),
          ...(current.userId === undefined ? {} : { userId: current.userId }),
          ...(current.userName === undefined ? {} : { userName: current.userName }),
          ...(current.domainId === undefined ? {} : { domainId: current.domainId }),
        }
        return { value: true }
      }, lockHeld)
      if (written) clearTransportSessionKeys(id)
      return written
    }
  }

  /**
   * 按展示顺序返回账号摘要：OAuth / 手工账号按存储顺序在前，虚拟 AK/SK 账号在后。
   *
   * OAuth 与 AK/SK 是**共存**的多账号，各自按启用开关参与轮转，没有固定优先级。
   */
  async list(): Promise<CodeArtsAccountSummary[]> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    const stored = doc.order
      .filter(id => doc.accounts[id] !== undefined)
      .map(id => summarizeAccount(id, doc.accounts[id] as CodeArtsCredential))
    if (doc.aksk === undefined) return stored
    return [...stored, summarizeAksk(doc.aksk)]
  }

  /**
   * 参与调度的账号 id：OAuth 账号在前，虚拟 `aksk` 账号在后。
   *
   * 两者共存后，暂停所有 OAuth 账号时账号池会自动落到 AK/SK；没有任何
   * OAuth / AK/SK 时退回旧的手工 token 降级账号（行为兼容）。
   */
  async ids(): Promise<string[]> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    const stored = doc.order.filter(id => doc.accounts[id] !== undefined)
    const oauth = stored.filter(id => isOAuthAccount(id, doc.accounts[id] as CodeArtsCredential))
    const ids = [...oauth]
    if (doc.aksk !== undefined) ids.push(AKSK_ACCOUNT_ID)
    if (ids.length > 0) return ids
    return stored
  }

  /** 模型快照作用域：手工 token 与 AK/SK 都绑定凭据代际，换账号后不得复用旧目录。 */
  async modelSnapshotScope(): Promise<string[]> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    const ids = await this.ids()
    return ids.flatMap(id => {
      if (id === AKSK_ACCOUNT_ID) {
        const aksk = doc.aksk
        if (aksk === undefined) return []
        return [`${id}:${createHash('sha256').update(aksk.accessKeyId).digest('hex')}`]
      }
      const cred = doc.accounts[id]
      if (cred === undefined) return []
      if (id !== MANUAL_ACCOUNT_ID) return [id]
      return [`${id}:${createHash('sha256').update(cred.token).digest('hex')}`]
    })
  }

  async credential(id: string): Promise<CodeArtsCredential | undefined> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    if (id === AKSK_ACCOUNT_ID) return doc.aksk === undefined ? undefined : akskCredential(doc.aksk)
    return doc.accounts[id]
  }

  /** 首个账号——卡片顶部与 CLI 的「当前」。 */
  async current(): Promise<CodeArtsCredential | undefined> {
    const ids = await this.ids()
    if (ids.length === 0) return undefined
    const doc = this._doc as CodeArtsAccountDocument
    if (ids[0] === AKSK_ACCOUNT_ID) return doc.aksk === undefined ? undefined : akskCredential(doc.aksk)
    return doc.accounts[ids[0] as string]
  }

  /**
   * 当前启用的认证来源，完全由账号开关（`paused`）决定：
   * `mixed` = OAuth 与 AK/SK 同时启用，两者都参与轮转，没有优先级。
   */
  async authMode(): Promise<'oauth' | 'aksk' | 'mixed' | 'none'> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    const oauthEnabled = doc.order.some(id => {
      const cred = doc.accounts[id]
      return cred !== undefined && isOAuthAccount(id, cred) && cred.paused !== true
    })
    const akskEnabled = doc.aksk !== undefined && doc.aksk.paused !== true
    if (oauthEnabled && akskEnabled) return 'mixed'
    if (oauthEnabled) return 'oauth'
    if (akskEnabled) return 'aksk'
    return 'none'
  }

  /** 本地保存的 AK/SK（是否存在、掩码 AK；永远不返回 SK）。 */
  async akskStatus(): Promise<{ configured: boolean; active: boolean; accessKeyIdMasked?: string; label?: string }> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    const aksk = doc.aksk
    if (aksk === undefined) return { configured: false, active: false }
    return {
      configured: true,
      // active = 参与轮转（未被暂停），与「当前首选模式」无关：OAuth 与 AK/SK 共存。
      active: aksk.paused !== true,
      accessKeyIdMasked: maskedAccessKeyId(aksk.accessKeyId),
      ...(aksk.label === undefined ? {} : { label: aksk.label }),
    }
  }

  /** 保存设置界面输入的 AK/SK（0600 落盘到账号文档）。 */
  async setAksk(
    accessKeyId: string,
    secretAccessKey: string,
    options: { securityToken?: string; label?: string } = {},
  ): Promise<void> {
    await this.loaded()
    const ak = accessKeyId.trim()
    const sk = secretAccessKey.trim()
    if (ak === '' || sk === '') throw new Error('accessKeyId and secretAccessKey are required')
    await this.transact(latest => {
      latest.aksk = {
        accessKeyId: ak,
        secretAccessKey: sk,
        ...(options.securityToken !== undefined && options.securityToken.trim() !== ''
          ? { securityToken: options.securityToken.trim() }
          : {}),
        ...(options.label !== undefined && options.label.trim() !== ''
          ? { label: options.label.trim() }
          : {}),
        storedAt: Date.now(),
      }
      return { value: undefined }
    })
    clearTransportSessionKeys(AKSK_ACCOUNT_ID)
  }

  /** 删除本地保存的 AK/SK（不影响 OAuth 账号）。 */
  async clearAksk(): Promise<void> {
    await this.remove(AKSK_ACCOUNT_ID)
  }

  async hasCredential(): Promise<boolean> {
    return (await this.ids()).length > 0
  }

  /** 新增或更新一个账号，返回它的 id。 */
  async upsert(cred: CodeArtsCredential, id: string = accountIdOf(cred)): Promise<string> {
    await this.loaded()
    await this.transact(latest => {
      latest.accounts[id] = cred
      if (!latest.order.includes(id)) latest.order.push(id)
      return { value: undefined }
    })
    clearTransportSessionKeys(id)
    await claimIfPossible(cred)
    return id
  }

  /**
   * 从一次 OAuth 登录结果新增/更新账号。
   *
   * 「再登录一次」天然就是「添加账号」：同一账号是更新，别的账号就是新增。
   *
   * 传了 `identity`（来自 `fetchCallerIdentity` 的稳定 user_id）就用它当账号键 ——
   * 这正是「对同一个账号重新登录会被当成新账号」的解药；拿不到身份时退回旧行为
   * （DPoP 公钥当键），也就是每次登录各自成一条。
   */
  async upsertFromOAuth(t: OAuthToken, label?: string, identity?: CallerIdentity): Promise<string> {
    const cred = credentialFromOAuth(t, label)
    if (identity !== undefined) {
      cred.userId = identity.userId
      if (identity.userName !== '') cred.userName = identity.userName
      if (identity.domainId !== '') cred.domainId = identity.domainId
    }
    return this.upsert(cred)
  }

  /**
   * 把一条已有账号迁移到它的稳定身份键上（同键则合并）。
   *
   * 用在两处：登录后回填身份（老条目已经存在时合并掉），以及 `dsh-codearts identity --fix`
   * 清理历史遗留的重复条目。合并时保留 `storedAt` 较新的一份凭证，位置沿用目标键原有的顺序。
   *
   * @returns 迁移结果：`merged` 表示并入了已存在的那条，`moved` 表示只换了键，`noop` 表示键没变
   */
  async adoptIdentity(id: string, identity: CallerIdentity): Promise<'merged' | 'moved' | 'noop'> {
    await this.loaded()
    const outcome = await this.transact(doc => {
      const existing = doc.accounts[id]
      if (existing === undefined) return { value: 'noop' as const, write: false }
      const targetKey = identity.userId
      if (targetKey === '' || targetKey === id) {
        doc.accounts[id] = {
          ...existing,
          userId: identity.userId === '' ? existing.userId : identity.userId,
          ...identity.userName === '' ? {} : { userName: identity.userName },
          ...identity.domainId === '' ? {} : { domainId: identity.domainId },
        }
        return { value: 'noop' as const }
      }

      const target = doc.accounts[targetKey]
      const keep = target === undefined ? existing : newerCredential(target, existing)
      doc.accounts[targetKey] = {
        ...keep,
        userId: identity.userId,
        ...identity.userName === '' ? {} : { userName: identity.userName },
        ...identity.domainId === '' ? {} : { domainId: identity.domainId },
      }
      delete doc.accounts[id]
      doc.order = doc.order.filter(existingId => existingId !== id)
      if (!doc.order.includes(targetKey)) doc.order.push(targetKey)
      return { value: target === undefined ? 'moved' as const : 'merged' as const }
    })
    clearTransportSessionKeys(id)
    if (identity.userId !== '') clearTransportSessionKeys(identity.userId)
    return outcome
  }

  /** 手工粘贴 security_token（降级态，无 AK/SK）——固定覆盖同一个「手工」账号。 */
  async set(token: string, label?: string): Promise<void> {
    await this.upsert({ token: token.trim(), label, storedAt: Date.now() }, MANUAL_ACCOUNT_ID)
  }

  async remove(id: string): Promise<void> {
    await this.loaded()
    await this.transact(doc => {
      if (id === AKSK_ACCOUNT_ID) {
        if (doc.aksk === undefined) return { value: undefined, write: false }
        delete doc.aksk
        return { value: undefined }
      }
      if (doc.accounts[id] === undefined) return { value: undefined, write: false }
      delete doc.accounts[id]
      doc.order = doc.order.filter(existing => existing !== id)
      return { value: undefined }
    })
    clearTransportSessionKeys(id)
  }

  /**
   * 暂停 / 恢复一个账号。
   *
   * 只改标记，不碰凭证：恢复时不需要重新登录。重新装配槽位是因为 AccountSlot
   * 缓存的 `_cred` 是旧对象，续期回写会把它盖回来 —— 换了对象，续期写到新文档里。
   */
  async setPaused(id: string, paused: boolean): Promise<boolean> {
    await this.loaded()
    return this.transact(doc => {
      if (id === AKSK_ACCOUNT_ID) {
        if (doc.aksk === undefined) return { value: false, write: false }
        doc.aksk = { ...doc.aksk, paused }
        return { value: true }
      }
      const cred = doc.accounts[id]
      if (cred === undefined) return { value: false, write: false }
      doc.accounts[id] = { ...cred, paused }
      return { value: true }
    })
  }

  /** 置顶 / 取消置顶：只改变轮转先后，不绕过冷却与并发上限。 */
  async setPinned(id: string, pinned: boolean): Promise<boolean> {
    await this.loaded()
    return this.transact(doc => {
      if (id === AKSK_ACCOUNT_ID) {
        if (doc.aksk === undefined) return { value: false, write: false }
        doc.aksk = { ...doc.aksk, pinned }
        return { value: true }
      }
      const cred = doc.accounts[id]
      if (cred === undefined) return { value: false, write: false }
      doc.accounts[id] = { ...cred, pinned }
      return { value: true }
    })
  }

  /** shim 用：参与轮转的账号 id（排除用户暂停的）。 */
  async dispatchIds(): Promise<string[]> {
    const paused = new Set(await this.pausedIds())
    return (await this.ids()).filter(id => !paused.has(id))
  }

  /** 被用户暂停的账号 id（账号池据此保留状态但不派活）。 */
  async pausedIds(): Promise<string[]> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    const ids = await this.ids()
    return ids.filter(id => id === AKSK_ACCOUNT_ID
      ? doc.aksk?.paused === true
      : doc.accounts[id]?.paused === true)
  }

  /** 置顶账号的 id 列表（给账号池排序用）。 */
  async pinnedIds(): Promise<string[]> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    const ids = await this.ids()
    return ids.filter(id => id === AKSK_ACCOUNT_ID
      ? doc.aksk?.pinned === true
      : doc.accounts[id]?.pinned === true)
  }

  /** 清空全部账号（整体登出）。 */
  async clear(): Promise<void> {
    await this.loaded()
    await this.transact(latest => {
      latest.accounts = {}
      latest.order = []
      delete latest.aksk
      return { value: undefined }
    })
    clearTransportSessionKeys()
    // 旧的单凭证文件也要删：留着它，一旦账号文档被删掉就会「复活」出一个
    // 早已登出的凭证。
    await clearCredential(this.legacyPath)
  }

  /** 给 shim 用：解析某账号的签名材料（内部含续期）。 */
  async resolve(id: string): Promise<ResolvedCredential | undefined> {
    await this.loaded()
    const doc = this._doc as CodeArtsAccountDocument
    if (id === AKSK_ACCOUNT_ID) {
      const aksk = doc.aksk
      if (aksk === undefined) return undefined
      return {
        accountId: AKSK_ACCOUNT_ID,
        token: aksk.securityToken ?? '',
        accessKeyId: aksk.accessKeyId,
        secretAccessKey: aksk.secretAccessKey,
        securityToken: aksk.securityToken ?? '',
      }
    }
    const first = this._slots.get(id)
    if (first === undefined) return undefined
    let cred = await first.ensureFresh()
    cred = this._slots.get(id)?.credential ?? cred
    // refresh_token 被守护进程先一步用掉：重读磁盘拿它刚写回的新令牌再试一次。
    // 这一步同时修掉了「后刷的一方把对方的新令牌覆盖成旧的」。
    if (first.lastFailure === 'used') {
      const advanced = await this.reloadIfPeerAdvanced(id)
      if (advanced) {
        const retry = this._slots.get(id)
        if (retry !== undefined) cred = await retry.ensureFresh()
      }
      // 连续撞满次数才判死。单次「令牌已被用掉」只是并发轮换：对方（守护进程）刚
      // 把新令牌写进磁盘，重读一次就好了。早先这里只要磁盘没变化就判死，正是
      // 2026-11-18 00:06 两个账号同时失效的直接原因。
      if (this._slots.get(id)?.exhausted === true) {
        await this.markStale(id)
        cred = this._slots.get(id)?.credential ?? cred
      }
    }
    return {
      accountId: id,
      token: cred.token,
      accessKeyId: cred.accessKeyId,
      secretAccessKey: cred.secretAccessKey,
      securityToken: cred.token,
    }
  }

  /**
   * 上游报 IAM token 无效时强制续期。
   *
   * `seenToken` 是这次请求实际用的 token：若别的请求已经换过凭证，就别再刷一次
   * （refresh_token 会轮换，白刷一次就多一次失败风险）。
   */
  async forceRefresh(id: string, seenToken?: string): Promise<CodeArtsCredential | undefined> {
    await this.loaded()
    if (id === AKSK_ACCOUNT_ID) return undefined
    let slot = this._slots.get(id)
    if (slot === undefined) return undefined
    // 别的请求已经换过凭证：拿新的去重试；但新凭证自己也是 stale 的话就别再试了。
    if (seenToken !== undefined && slot.credential.token !== seenToken) {
      return slot.credential.stale === true ? undefined : slot.credential
    }
    let next = await slot.forceRefresh()
    if (next === undefined && slot.lastFailure === 'used') {
      if (await this.reloadIfPeerAdvanced(id)) {
        slot = this._slots.get(id)
        next = slot === undefined ? undefined : await slot.forceRefresh()
      }
      // 与 resolve() 同一套判据：只有连续撞满次数才判死。
      if (next === undefined && this._slots.get(id)?.exhausted === true) await this.markStale(id)
    }
    return next
  }

  /**
   * 磁盘上的 refresh_token 和内存里不一样了 → 说明另一个写入方（肯家是守护进程）
   * 已经续过：用磁盘那份重建槽位，返回 true。
   *
   * 只在续期失败后调用，重建会让在飞的刷新结果作废（代际号），这正是我们要的。
   */
  private async reloadIfPeerAdvanced(id: string): Promise<boolean> {
    const result = await withRefreshLock(this.slotLockPath(), async () => {
      const doc = await readAccountDocument(this.path)
      const next = doc?.accounts[id]?.refreshToken
      if (doc === undefined || next === undefined) return { advanced: false }
      if (next === this._slots.get(id)?.credential.refreshToken) return { advanced: false }
      this.adopt(doc)
      return { advanced: true }
    })
    return result?.advanced === true
  }

  /** 标 stale 也经过代际校验；若 keeper 已轮换，不得把新凭证判死。 */
  private async markStale(id: string): Promise<void> {
    await this._slots.get(id)?.markStale().catch(() => {})
  }

  /**
   * 从磁盘重读账号文档，丢掉内存里的槽位缓存。
   *
   * 给「常驻守护进程」（`keeper-main.ts`）用：它在 DSH 之外续期并写回同一个文档，
   * 所以插件这边必须定期重读，否则会一直用启动时那份快照 —— 表现为「守护进程明明
   * 续上了，卡片还显示快过期」，更糟的是插件下一次落库会把守护进程刚写的新
   * refresh_token 覆盖回旧的，那个号就再也续不上了。
   *
   * 只在**没有**在飞的续期时调用（`keepAliveLoop` 里与 `keepAlive` 互斥）；
   * 重读会把所有槽位重建，正在跑的刷新结果会被代际号拦下，不会写回。
   */
  async reloadFromDisk(): Promise<boolean> {
    const result = await withRefreshLock(this.slotLockPath(), async () => {
      const doc = await readAccountDocument(this.path)
      if (doc === undefined) return false
      this.adopt(doc)
      return true
    })
    return result === true
  }

  /**
   * 后台保活：把所有**还能续**的账号过一遍 `ensureFresh`。
   *
   * 为什么需要它：`ensureFresh` 只会被「有请求进来」这条路径触发，而凭证有效期是
   * 固定的 2 小时。用户开着 DSH 但不聊天时，没有任何请求 → 凭证裸奔到过期 → 下一次
   * 发消息前必须先重新登录。定时调这里，只要 DSH 活着凭证就一直被续上。
   *
   * 只刷「距过期不足 `REFRESH_SKEW_MS`」的那些，刚从上游拿到的号不会被白刷一次：
   * `refresh_token` 是一次性的，多余的刷新只会多一份失败风险。
   *
   * `stale` 的号会做一次**低成本复验**：1.3.0 及以前任何一次续期失败（含网络抖动）
   * 都会永久落 stale，那些被误判的账号不该逼用户重新登录。真失效的话一轮只多一个
   * 请求（20 分钟一次），代价可以忽略；复验成功即自动复活。
   */
  async keepAlive(): Promise<{ checked: number; refreshed: number; needsLogin: string[] }> {
    await this.loaded()
    const needsLogin: string[] = []
    let refreshed = 0
    let checked = 0
    for (const [id, slot] of this._slots) {
      const before = slot.credential
      if (before.stale === true) {
        checked += 1
        const revived = await slot.verifyStale().catch(() => false)
        if (revived) {
          refreshed += 1
          continue
        }
        needsLogin.push(id)
        continue
      }
      if (!before.refreshToken || !before.dpopPrivateKey || !before.clientId) continue
      const exp = before.expiration ? Date.parse(before.expiration) : NaN
      // 过期时间读不出来就别乱刷：宁可等真正要用的时候走 invalid_iam_token 兜底。
      if (Number.isNaN(exp)) continue
      // 还没进续期窗口：跳过，别为了「保活」无谓地轮换 refresh_token。
      if (exp - Date.now() >= REFRESH_SKEW_MS) continue
      checked += 1
      const after = await slot.ensureFresh().catch(() => before)
      if (after.token !== before.token) refreshed += 1
      if (after.stale === true) needsLogin.push(id)
    }
    return { checked, refreshed, needsLogin }
  }
}
