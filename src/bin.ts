#!/usr/bin/env node
/**
 * dsh-codearts CLI: sign-in state, diagnostics and sign-out.
 *
 *   dsh plugin --profile web exec dsh-codearts login         # OAuth sign-in (prints the URL)
 *   dsh plugin --profile web exec dsh-codearts status        # sign-in state + seed models
 *   dsh plugin --profile web exec dsh-codearts status --json # machine-readable
 *   dsh plugin --profile web exec dsh-codearts models        # discover the account's real models
 *   dsh plugin --profile web exec dsh-codearts models --json # machine-readable
 *   dsh plugin --profile web exec dsh-codearts usage         # local token accounting
 *   dsh plugin --profile web exec dsh-codearts usage --json  # machine-readable
 *   dsh plugin --profile web exec dsh-codearts identity      # stable upstream user ids per account
 *   dsh plugin --profile web exec dsh-codearts identity --fix # merge duplicate entries onto them
 *   dsh plugin --profile web exec dsh-codearts doctor        # secret-free diagnostics
 *   dsh plugin --profile web exec dsh-codearts logout        # drop the plugin's credential
 *
 * `models` asks the upstream for the account's real catalog (built-in, limited-time
 * benefit and agent-center sources) instead of printing the hand-maintained seed —
 * that is the first thing to run when a model is missing from the picker.
 *
 * `usage` reads the plugin's own ledger of requests this machine sent — not an
 * account balance (account credits live in the card / `credits` route).
 *
 * `identity` asks the gateway which account each stored credential belongs to. The
 * login response carries no user id, so credentials used to be keyed by their DPoP
 * key — which made a re-login of the same account look like a new one. This is the
 * command that reports and (with --fix) merges those duplicates.
 *
 * `doctor` never prints token material — only paths, booleans and versions —
 * so its output is safe to paste into a bug report. `logout` removes only this
 * plugin's own credential copy; nothing outside the plugin is touched.
 *
 * @module dsh-codearts/bin
 */

import { existsSync, statSync } from 'node:fs'
import { AKSK_ACCOUNT_ID, codeartsAccountsPath, CodeArtsAccountStore, type CodeArtsAccountSummary } from './auth.ts'
import { FALLBACK_CODEARTS_MODELS, isBenefitModel } from './catalog.ts'
import { discoverModels } from './discovery.ts'
import { fetchCallerIdentity } from './upstream.ts'
import { installDirectNetworkPolicy } from './http.ts'
import { CodeArtsUsageTracker, codeartsUsagePath } from './usage.ts'
import { CODEARTS_VERSION } from './version.ts'
import { runInteractiveLogin } from './web-status.ts'

/** Bumped when a `--json` document changes shape (7: authMode + local AK/SK). */
const JSON_SCHEMA_VERSION = 7

type Action = 'doctor' | 'identity' | 'login' | 'logout' | 'models' | 'status' | 'usage'

interface AkskStatusOut {
  configured: boolean
  active: boolean
  accessKeyIdMasked?: string
  label?: string
}

interface StatusOut {
  schemaVersion: number
  version: string
  signedIn: boolean
  authMode: 'oauth' | 'aksk' | 'none'
  aksk: AkskStatusOut
  label?: string
  storedAt?: number
  /** ISO expiry of the STS credential, when known. */
  expiration?: string
  /** The stored credential failed its last refresh; the user must sign in again. */
  stale?: boolean
  /** True when at least one account carries AK/SK, i.e. chat requests can be signed. */
  signable: boolean
  /** All stored accounts; requests rotate across them. */
  accounts: readonly CodeArtsAccountSummary[]
}

interface DoctorOut {
  schemaVersion: number
  version: string
  node: string
  platform: string
  authPath: string
  authFileExists: boolean
  signedIn: boolean
  authMode: 'oauth' | 'aksk' | 'none'
  aksk: AkskStatusOut
  /** The stored credential carries AK/SK, so SDK-HMAC signing is possible. */
  signable: boolean
  accounts: readonly CodeArtsAccountSummary[]
  hints: string[]
}

/**
 * 一句话描述一个账号，供人类可读输出用。
 *
 * 注意空串也要当「没有」：`credentialFromOAuth` 会把上游返回的空 `user_name` /
 * `user_id` 原样写进 label，用 `??` 兜底会得到一个空名字，于是 `status` 打印出
 * `-   (expires …)` 这种认不出是哪个账号的行。
 */
function describeAccount(account: CodeArtsAccountSummary): string {
  const name = firstNonEmpty(account.label, account.userName, `${account.id.slice(0, 12)}…`)
  const notes: string[] = []
  if (account.stale) notes.push('needs sign-in')
  else if (typeof account.expiration === 'string') notes.push(`expires ${account.expiration}`)
  if (!account.signable) notes.push('no AK/SK')
  return notes.length === 0 ? name : `${name}  (${notes.join(', ')})`
}

/** 第一个非空（去空白后）的字符串。 */
function firstNonEmpty(...values: readonly (string | undefined)[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function store(): CodeArtsAccountStore {
  return new CodeArtsAccountStore(codeartsAccountsPath())
}

async function status(jsonOutput: boolean): Promise<number> {
  const accountsStore = store()
  const accounts = await accountsStore.list()
  const cred = await accountsStore.current()
  const authMode = await accountsStore.authMode()
  const aksk = await accountsStore.akskStatus()
  const out: StatusOut = {
    schemaVersion: JSON_SCHEMA_VERSION,
    version: CODEARTS_VERSION,
    signedIn: accounts.length > 0,
    authMode,
    aksk,
    signable: accounts.some(account => account.signable),
    accounts,
    // 目录不在 CLI 侧缓存，也不拿参数表冒充「可用模型」：schemaVersion 6 起这个字段
    // 整个去掉了，要看上游此刻给了什么，跑 `dsh-codearts models`（它现问一次上游）。
  }
  if (cred !== undefined) {
    if (cred.label !== undefined) out.label = cred.label
    if (cred.storedAt !== undefined) out.storedAt = cred.storedAt
    if (cred.expiration !== undefined) out.expiration = cred.expiration
    if (cred.stale === true) out.stale = true
  }

  if (jsonOutput) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    return out.signedIn ? 0 : 1
  }

  if (out.signedIn) {
    process.stdout.write(`signed in — ${accounts.length} account${accounts.length === 1 ? '' : 's'} (mode: ${authMode}):\n`)
    for (const account of accounts) process.stdout.write(`  - ${describeAccount(account)}\n`)
    if (aksk.configured && !aksk.active) {
      process.stdout.write(`  note: local AK/SK is saved (${aksk.accessKeyIdMasked ?? '****'}) but OAuth takes priority\n`)
    }
    if (!out.signable) {
      process.stdout.write('warning: no account carries AK/SK, so requests cannot be signed and chats will be rejected\n')
    }
  } else {
    process.stdout.write('not signed in (no account stored; sign in from the CodeArts settings card)\n')
  }
  process.stdout.write('models: CLI 不缓存目录，跑 `dsh-codearts models` 现问上游\n')
  return out.signedIn ? 0 : 1
}

/**
 * 动态发现当前可用模型（三路：内置 / 限时福利 / agent-center）。
 *
 * 这是排查「模型选择器里没有某个模型」的第一手段：它打印的是上游真实返回。
 * 未登录时就是没有目录，直接说明原因 —— 不打印手维护的种子清单冒充上游结果。
 */
async function models(jsonOutput: boolean): Promise<number> {
  const accounts = await store().list()
  if (accounts.length === 0) {
    if (jsonOutput) {
      process.stdout.write(JSON.stringify({
        schemaVersion: JSON_SCHEMA_VERSION,
        version: CODEARTS_VERSION,
        discovered: false,
        reason: 'not signed in',
        models: [],
      }, null, 2) + '\n')
    } else {
      process.stdout.write('not signed in — 没有目录可展示（不会用种子清单冒充上游返回）\n')
    }
    return 1
  }

  const outcome = await discoverModels(store())
  if (jsonOutput) {
    process.stdout.write(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      version: CODEARTS_VERSION,
      discovered: outcome.anySucceeded,
      accounts: outcome.accounts.map(account => ({
        accountId: account.accountId,
        label: account.label,
        ok: account.ok,
        sources: account.sources,
        modelCount: account.models.length,
        errors: account.errors,
      })),
      models: outcome.models.map(m => ({
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        supportsImages: m.supportsImages,
        benefit: m.benefit === true || isBenefitModel(m.id),
      })),
    }, null, 2) + '\n')
    return outcome.anySucceeded ? 0 : 1
  }

  for (const account of outcome.accounts) {
    const name = account.label ?? account.accountId
    process.stdout.write(account.ok
      ? `discovered ${account.models.length} model(s) for ${name} via ${account.sources.join(', ')}\n`
      : `discovery failed for ${name}: ${account.errors.map(e => `${e.source}: ${e.message}`).join('; ')}\n`)
    for (const error of account.ok ? account.errors : []) {
      process.stdout.write(`  warning: ${error.source} source failed (${error.message})\n`)
    }
  }
  if (!outcome.anySucceeded) {
    process.stdout.write('no account could be queried; nothing to list\n')
    return 1
  }
  process.stdout.write(`models (${outcome.models.length}):\n`)
  for (const m of outcome.models) {
    const benefit = m.benefit === true || isBenefitModel(m.id)
    const flags = [
      benefit ? 'benefit' : '',
      m.supportsImages ? 'images' : '',
      `max ${m.maxTokens}`,
      `ctx ${m.contextWindow}`,
    ].filter(Boolean).join(', ')
    process.stdout.write(`  - ${m.id}  ${m.name}  (${flags})\n`)
  }
  return 0
}

/**
 * 本机用量账本（插件自己记的，不是账号额度）。
 *
 * 为什么要用 CLI 暴露它：账本是插件进程边跑边写的，GUI 卡片能看，但这个命令让
 * 「今天到底花了多少 token」在无图形界面时也能查，且输出可以直接贴进问题反馈。
 */
async function usage(jsonOutput: boolean): Promise<number> {
  const tracker = new CodeArtsUsageTracker({ path: codeartsUsagePath() })
  await tracker.load()
  const snapshot = tracker.snapshot()

  if (jsonOutput) {
    process.stdout.write(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      version: CODEARTS_VERSION,
      today: snapshot.today,
      allTime: snapshot.allTime,
      byModelToday: snapshot.byModelToday,
      byAccountToday: snapshot.byAccountToday,
      days: snapshot.days,
      lastAt: snapshot.lastAt,
    }, null, 2) + '\n')
    return 0
  }

  if (snapshot.allTime.requests === 0) {
    process.stdout.write('no usage recorded yet (nothing this plugin has sent)\n')
    return 0
  }
  process.stdout.write(`today      ${snapshot.today.requests} request(s), in ${snapshot.today.promptTokens} / out ${snapshot.today.completionTokens} tokens\n`)
  process.stdout.write(`all time   ${snapshot.allTime.requests} request(s), in ${snapshot.allTime.promptTokens} / out ${snapshot.allTime.completionTokens} tokens (${snapshot.days} day(s) kept)\n`)
  if (snapshot.byModelToday.length > 0) {
    process.stdout.write('today by model:\n')
    for (const entry of snapshot.byModelToday) {
      process.stdout.write(`  - ${entry.id}  ${entry.totals.requests} req  in ${entry.totals.promptTokens} / out ${entry.totals.completionTokens}\n`)
    }
  }
  const accounts = Object.entries(snapshot.byAccountToday)
  if (accounts.length > 0) {
    process.stdout.write('today by account:\n')
    for (const [id, totals] of accounts) {
      process.stdout.write(`  - ${id.slice(0, 12)}…  ${totals.requests} req  in ${totals.promptTokens} / out ${totals.completionTokens}\n`)
    }
  }
  process.stdout.write('note: this counts requests this machine sent through the plugin; account credits are in the card\n')
  return 0
}

/**
 * 身份回填与重复账号清理。
 *
 * 背景：上游登录响应里的 `user_id` 是空串，插件原先只能拿 DPoP 公钥当账号键，
 * 于是「对同一个账号重新登录」会多出一条记录（旧的那条之后因凭据失效而停用）。
 * `/snap-manager/v1/current/user` 能给出稳定 user_id，所以：
 *   - 新登录会自动带上身份（见 web-status 的登录流程）；
 *   - 历史遗留的条目用 `identity --fix` 合并到稳定键上。
 */
async function identity(jsonOutput: boolean, fix: boolean): Promise<number> {
  const accounts = await store()
  // AK/SK 是本地静态凭证，没有可探测的上游身份/续期条目，跳过。
  const ids = (await accounts.ids()).filter(id => id !== AKSK_ACCOUNT_ID)
  if (ids.length === 0) {
    if (jsonOutput) {
      process.stdout.write(JSON.stringify({
        schemaVersion: JSON_SCHEMA_VERSION,
        fixed: fix,
        duplicateIdentities: 0,
        accounts: [],
      }, null, 2) + '\n')
    } else {
      process.stdout.write('not signed in — nothing to inspect\n')
    }
    return 1
  }

  const rows: {
    id: string
    userId?: string
    userName?: string
    ok: boolean
    error?: string
    action?: 'merged' | 'moved' | 'noop'
  }[] = []

  for (const id of ids) {
    const resolved = await accounts.resolve(id)
    if (resolved === undefined) {
      rows.push({ id, ok: false, error: 'credential unavailable (sign in again)' })
      continue
    }
    try {
      const found = await fetchCallerIdentity(resolved)
      const action = fix ? await accounts.adoptIdentity(id, found) : undefined
      rows.push({
        id,
        userId: found.userId,
        ...found.userName === '' ? {} : { userName: found.userName },
        ok: true,
        ...action === undefined ? {} : { action },
      })
    } catch (error) {
      rows.push({ id, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  // 同一个 user_id 出现在多行 = 需要合并的重复账号。
  const byUser = new Map<string, number>()
  for (const row of rows) {
    if (row.userId !== undefined) byUser.set(row.userId, (byUser.get(row.userId) ?? 0) + 1)
  }
  const duplicates = [...byUser.entries()].filter(([, count]) => count > 1).length

  if (jsonOutput) {
    process.stdout.write(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      fixed: fix,
      duplicateIdentities: duplicates,
      accounts: rows,
    }, null, 2) + '\n')
    return 0
  }

  for (const row of rows) {
    if (!row.ok) {
      process.stdout.write(`  - ${row.id.slice(0, 12)}…  identity probe failed: ${row.error}\n`)
      continue
    }
    const label = row.userName === undefined ? '' : ` (${row.userName})`
    const acted = row.action === undefined ? '' : `  [${row.action}]`
    process.stdout.write(`  - ${row.id.slice(0, 12)}…  -> ${row.userId}${label}${acted}\n`)
  }
  if (fix) {
    process.stdout.write('identity backfilled; duplicate entries were merged into the stable user id\n')
  } else if (duplicates > 0) {
    process.stdout.write(`found ${duplicates} user id(s) stored more than once; re-run with --fix to merge them\n`)
  } else {
    process.stdout.write('no duplicate accounts found\n')
  }
  return 0
}

async function doctor(jsonOutput: boolean): Promise<number> {
  const accountsPath = codeartsAccountsPath()
  const exists = existsSync(accountsPath)
  const accountsStore = store()
  const accounts = await accountsStore.list()
  const authMode = await accountsStore.authMode()
  const aksk = await accountsStore.akskStatus()
  const signable = accounts.some(account => account.signable)

  const hints: string[] = []
  if (accounts.length === 0) {
    hints.push('No account stored yet: sign in from the CodeArts settings card.')
  } else {
    const stale = accounts.filter(account => account.stale)
    if (stale.length > 0) {
      hints.push(`${stale.length} of ${accounts.length} account(s) were marked stale after a failed refresh; sign in again.`)
    }
    if (!signable) {
      hints.push('No account carries AK/SK. CodeArts rejects unsigned chat requests — sign in with the OAuth flow rather than pasting a bare token.')
    }
  }
  if (!process.env.DSH_HOME) {
    hints.push('DSH_HOME is unset; the credential path fell back to ~/.dsh — set DSH_HOME if your harness lives elsewhere.')
  }

  const out: DoctorOut = {
    schemaVersion: JSON_SCHEMA_VERSION,
    version: CODEARTS_VERSION,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    authPath: accountsPath,
    authFileExists: exists,
    signedIn: accounts.length > 0,
    authMode,
    aksk,
    signable,
    accounts,
    hints,
  }

  if (jsonOutput) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    return hints.length === 0 ? 0 : 1
  }

  process.stdout.write(`dsh-codearts ${out.version}  (node ${out.node}, ${out.platform})\n`)
  process.stdout.write(`accounts: ${out.authPath}\n`)
  process.stdout.write(`  file exists : ${out.authFileExists ? 'yes' : 'no'}${exists ? ` (${statSync(accountsPath).size} bytes)` : ''}\n`)
  process.stdout.write(`  accounts    : ${accounts.length}\n`)
  for (const account of accounts) process.stdout.write(`    - ${describeAccount(account)}\n`)
  process.stdout.write(`  auth mode   : ${authMode}${aksk.configured ? ` (local AK/SK ${aksk.accessKeyIdMasked ?? '****'}${aksk.active ? '' : ', inactive while OAuth is signed in'})` : ''}\n`)
  process.stdout.write(`  signable    : ${out.signable ? 'yes (AK/SK present)' : 'no (no AK/SK)'}\n`)
  if (hints.length === 0) {
    process.stdout.write('no issues found\n')
  } else {
    process.stdout.write('hints:\n')
    for (const hint of hints) process.stdout.write(`  - ${hint}\n`)
  }
  return hints.length === 0 ? 0 : 1
}

async function logout(jsonOutput: boolean): Promise<number> {
  const accountsPath = codeartsAccountsPath()
  const removed = (await store().list()).length
  await store().clear()
  if (jsonOutput) {
    process.stdout.write(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, signedOut: true, removed, authPath: accountsPath }, null, 2) + '\n')
  } else {
    process.stdout.write(`signed out; removed ${removed} account${removed === 1 ? '' : 's'}\n`)
  }
  return 0
}

/**
 * 命令行 OAuth 登录：打印授权地址，等本机回调后把凭证写入插件账号文档。
 *
 * 卡片登录仍是主路径；这个子命令给没有图形界面的场景用。远程环境无法访问本机
 * 回调端口时不支持粘贴回调（卡片里才有那条路径），因此只等待本机回调。
 */
async function login(jsonOutput: boolean): Promise<number> {
  const accountsStore = store()
  const controller = new AbortController()
  const onInterrupt = (): void => controller.abort()
  process.once('SIGINT', onInterrupt)
  try {
    process.stderr.write('在浏览器打开下面的地址完成 CodeArts 登录（5 分钟内有效）：\n')
    const settlement = await runInteractiveLogin({
      store: accountsStore,
      signal: controller.signal,
      notify: notice => {
        if (notice.url !== undefined) process.stdout.write(`${notice.url}\n`)
        else process.stderr.write(`${notice.message}\n`)
      },
      prompt: async () => {
        throw new Error('CLI login only waits for the local callback')
      },
    })
    if (jsonOutput) {
      process.stdout.write(JSON.stringify({ ok: true, ...settlement }, null, 2) + '\n')
    } else {
      process.stdout.write(`已登录 CodeArts 账号 ${settlement.id}\n`)
      if (settlement.conflict) process.stderr.write('注意：本次授权属于另一个账号，已按新增账号保存。\n')
    }
    return 0
  } catch (error) {
    process.stderr.write(`登录失败：${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    process.removeListener('SIGINT', onInterrupt)
  }
}

async function main(): Promise<void> {
  installDirectNetworkPolicy()
  const args = process.argv.slice(2)
  const jsonOutput = args.includes('--json')
  const fix = args.includes('--fix')
  const positional = args.filter(arg => !arg.startsWith('--'))
  const unknown = args.filter(arg => arg.startsWith('--') && arg !== '--json' && arg !== '--fix')

  const raw = positional[0] ?? 'status'
  const actions: readonly Action[] = ['doctor', 'identity', 'login', 'logout', 'models', 'status', 'usage']
  if (!actions.includes(raw as Action)) {
    process.stderr.write(`dsh-codearts: expected doctor, identity, login, logout, models, status, or usage; got ${JSON.stringify(raw)}\n`)
    process.exit(2)
  }
  if (unknown.length > 0) {
    process.stderr.write(`dsh-codearts: unknown flag ${JSON.stringify(unknown[0])} (only --json and --fix are supported)\n`)
    process.exit(2)
  }

  const action = raw as Action
  const code = action === 'doctor'
    ? await doctor(jsonOutput)
    : action === 'identity'
      ? await identity(jsonOutput, fix)
      : action === 'login'
        ? await login(jsonOutput)
        : action === 'logout'
        ? await logout(jsonOutput)
        : action === 'models'
          ? await models(jsonOutput)
          : action === 'usage'
            ? await usage(jsonOutput)
            : await status(jsonOutput)
  process.exit(code)
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
