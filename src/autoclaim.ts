/**
 * 自动领取每日签到积分的账本（issue #32）。
 *
 * 自动签到是在用户看不见的时候动账号余额，必须留下可查的记录：跨进程重启后
 * 靠它判断「今天试过没有」，卡片靠它显示「上次自动领取发生在几点、领到了没有」。
 * 落盘在 `$DSH_HOME/.codearts-autoclaim.json`，只保留最近 14 天。
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from './auth.ts'
import type { CodeArtsWelfareState } from './upstream.ts'

export const AUTO_CLAIM_HISTORY_LIMIT = 14

export interface CodeArtsAutoClaimRecord {
  /** 这一轮开始时的本地日期 `YYYY-MM-DD`（跨零点不能按结束时刻记）。 */
  day: string
  at: number
  claimed: boolean
  state: CodeArtsWelfareState
  amount: number
  message: string
}

export interface CodeArtsAutoClaimHistoryEntry {
  day: string
  at: number
  state: CodeArtsWelfareState
  claimed: boolean
  amount: number
}

export interface CodeArtsAutoClaimLedger {
  version: 1
  day?: string
  at?: number
  last?: CodeArtsAutoClaimRecord
  history: CodeArtsAutoClaimHistoryEntry[]
}

/** 账本路径：与账号文档同一层（`$DSH_HOME` 或 `~/.dsh`）。 */
export function codeartsAutoClaimPath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.codearts-autoclaim.json')
}

/** 本地日期键。不用 toLocaleDateString：不同 ICU/区域设置下格式不一致。 */
export function localDayKey(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

const STATES: readonly CodeArtsWelfareState[] = ['claimed', 'already', 'unavailable', 'failed']

function asRecord(value: unknown): CodeArtsAutoClaimRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.day !== 'string' || typeof raw.at !== 'number' || typeof raw.claimed !== 'boolean') return undefined
  if (typeof raw.state !== 'string' || !STATES.includes(raw.state as CodeArtsWelfareState)) return undefined
  if (typeof raw.amount !== 'number') return undefined
  return {
    day: raw.day,
    at: raw.at,
    claimed: raw.claimed,
    state: raw.state as CodeArtsWelfareState,
    amount: raw.amount,
    message: typeof raw.message === 'string' ? raw.message : '',
  }
}

/** 读账本；文件不存在/损坏都返回 undefined（不影响插件启动）。 */
export async function readAutoClaimLedger(path: string): Promise<CodeArtsAutoClaimLedger | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<CodeArtsAutoClaimLedger> | null
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const history: CodeArtsAutoClaimHistoryEntry[] = []
    if (Array.isArray(parsed.history)) {
      for (const item of parsed.history) {
        if (typeof item !== 'object' || item === null) continue
        const raw = item as unknown as Record<string, unknown>
        if (typeof raw.day !== 'string' || typeof raw.at !== 'number') continue
        if (typeof raw.state !== 'string' || !STATES.includes(raw.state as CodeArtsWelfareState)) continue
        history.push({
          day: raw.day,
          at: raw.at,
          state: raw.state as CodeArtsWelfareState,
          claimed: raw.claimed === true,
          amount: typeof raw.amount === 'number' ? raw.amount : 0,
        })
      }
    }
    const last = asRecord(parsed.last)
    return {
      version: 1,
      ...last === undefined ? {} : { day: last.day, at: last.at, last },
      history: history.slice(-AUTO_CLAIM_HISTORY_LIMIT),
    }
  } catch {
    return undefined
  }
}

/** 把一轮结果并入账本：同日去重、只留最近 LIMIT 个日期。 */
export function recordAutoClaim(
  ledger: CodeArtsAutoClaimLedger | undefined,
  record: CodeArtsAutoClaimRecord,
): CodeArtsAutoClaimLedger {
  const history = (ledger?.history ?? []).filter(entry => entry.day !== record.day)
  history.push({
    day: record.day,
    at: record.at,
    state: record.state,
    claimed: record.claimed,
    amount: record.amount,
  })
  return {
    version: 1,
    day: record.day,
    at: record.at,
    last: record,
    history: history.slice(-AUTO_CLAIM_HISTORY_LIMIT),
  }
}

export async function writeAutoClaimLedger(path: string, ledger: CodeArtsAutoClaimLedger): Promise<void> {
  await writeJsonAtomic(path, ledger)
}
