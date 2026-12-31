import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeArtsUsageTracker, codeartsUsagePath, localDateKey, normalizeUsage, RETENTION_DAYS } from '../src/usage.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-codearts-usage-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('localDateKey', () => {
  it('uses the local calendar day, not UTC', () => {
    // 2026-09-30 23:30 本地时间：用 toISOString 会算成 10-01（UTC 已是次日）。
    const at = new Date(2026, 8, 30, 23, 30, 0).getTime()
    expect(localDateKey(at)).toBe('2026-09-30')
  })
})

describe('normalizeUsage', () => {
  it('falls back to prompt+completion when total is missing', () => {
    expect(normalizeUsage({ prompt_tokens: 10, completion_tokens: 5 })).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cachedTokens: 0,
      reasoningTokens: 0,
    })
  })

  // 缓存输入是输入的子集：上游有的用嵌套 details，有的直接平铺几个别名。
  it('reads cached prompt tokens from the nested or flat shape', () => {
    expect(normalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 40 },
    })).toEqual({
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 110,
      cachedTokens: 40,
      reasoningTokens: 0,
    })
    expect(normalizeUsage({ prompt_tokens: 100, completion_tokens: 10, cached_tokens: 30 }).cachedTokens).toBe(30)
    expect(normalizeUsage({ prompt_tokens: 100, completion_tokens: 10, cache_tokens: 20 }).cachedTokens).toBe(20)
    expect(normalizeUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 60 }).cachedTokens).toBe(60)
  })

  // 嵌套写法优先；缓存超过输入是脏数据（命中率会 >100%），钳掉。
  it('never reports more cached tokens than the prompt itself', () => {
    expect(normalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 120 },
    }).cachedTokens).toBe(100)
    expect(normalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 70 },
      prompt_cache_hit_tokens: 90,
    }).cachedTokens).toBe(70)
    // 没有 prompt 就没有缓存可言。
    expect(normalizeUsage({ completion_tokens: 5, cached_tokens: 9 }).cachedTokens).toBe(0)
  })

  // 思考 token 含在输出里：嵌套 details 优先，平铺别名兜底，超过输出就钳掉。
  it('reads reasoning tokens and never lets them exceed the completion itself', () => {
    expect(normalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      completion_tokens_details: { reasoning_tokens: 12 },
    })).toEqual({
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 0,
      reasoningTokens: 12,
    })
    expect(normalizeUsage({ prompt_tokens: 1, completion_tokens: 20, reasoning_tokens: 7 }).reasoningTokens).toBe(7)
    expect(normalizeUsage({
      prompt_tokens: 1,
      completion_tokens: 20,
      completion_tokens_details: { reasoning_tokens: 40 },
    }).reasoningTokens).toBe(20)
    // 没有输出就没有思考可言。
    expect(normalizeUsage({ prompt_tokens: 5, reasoning_tokens: 3 }).reasoningTokens).toBe(0)
  })

  // 按华为实测的帧形状钉住：两个 details 是并存的（见 /api/codearts/debug 的 usages）。
  it('parses the frame shape the upstream actually sends', () => {
    expect(normalizeUsage({
      prompt_tokens: 76_988,
      completion_tokens: 697,
      total_tokens: 77_685,
      prompt_tokens_details: { cached_tokens: 73_728 },
      completion_tokens_details: { reasoning_tokens: 505 },
    })).toEqual({
      promptTokens: 76_988,
      completionTokens: 697,
      totalTokens: 77_685,
      cachedTokens: 73_728,
      reasoningTokens: 505,
    })
  })

  it('ignores junk values instead of writing NaN into the ledger', () => {
    expect(normalizeUsage({ prompt_tokens: 'x' as unknown, completion_tokens: -3, total_tokens: 7.9 })).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 7,
      cachedTokens: 0,
      reasoningTokens: 0,
    })
    expect(normalizeUsage(undefined)).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
    })
  })
})

describe('CodeArtsUsageTracker', () => {
  it('accumulates requests and tokens today, by model and by account', () => {
    const tracker = new CodeArtsUsageTracker()
    tracker.noteRequest('acct-1', 'GLM-5.2')
    tracker.noteUsage('acct-1', 'GLM-5.2', { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 })
    tracker.noteRequest('acct-2', 'deepseek-v4.1-flash')
    tracker.noteUsage('acct-2', 'deepseek-v4.1-flash', { prompt_tokens: 50, completion_tokens: 10 })

    const snapshot = tracker.snapshot()
    expect(snapshot.today).toEqual({
      requests: 2,
      promptTokens: 150,
      completionTokens: 30,
      totalTokens: 180,
      cachedTokens: 0,
      reasoningTokens: 0,
    })
    expect(snapshot.allTime.totalTokens).toBe(180)
    expect(snapshot.byAccountToday['acct-1']?.requests).toBe(1)
    expect(snapshot.byAccountToday['acct-2']?.totalTokens).toBe(60)
    // 便于卡片展示：按 token 降序
    expect(snapshot.byModelToday.map(m => m.id)).toEqual(['GLM-5.2', 'deepseek-v4.1-flash'])
  })

  it('counts a request even when no usage frame ever arrives', () => {
    const tracker = new CodeArtsUsageTracker()
    tracker.noteRequest('acct-1', 'GLM-5.2') // 例如用户中途点了停止生成
    expect(tracker.snapshot().today).toEqual({
      requests: 1,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
    })
  })

  // 缓存与思考都要按「模型 × 账号」两个桶各记一份，否则卡片和弹层对不上。
  it('accumulates cached and reasoning tokens per model and per account', () => {
    const tracker = new CodeArtsUsageTracker()
    tracker.noteUsage('acct-1', 'GLM-5.2', {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 40 },
      completion_tokens_details: { reasoning_tokens: 12 },
    })

    const snapshot = tracker.snapshot()
    expect(snapshot.today.cachedTokens).toBe(40)
    expect(snapshot.today.reasoningTokens).toBe(12)
    expect(snapshot.byAccountToday['acct-1']?.reasoningTokens).toBe(12)
    expect(snapshot.byModelToday[0]?.totals.reasoningTokens).toBe(12)
  })

  it('ignores an all-zero usage frame (no phantom record)', () => {
    const tracker = new CodeArtsUsageTracker()
    tracker.noteUsage('acct-1', 'GLM-5.2', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
    expect(tracker.snapshot().today.requests).toBe(0)
    expect(tracker.snapshot().byModelToday).toEqual([])
  })

  it('keeps days apart so "today" does not include yesterday', () => {
    const tracker = new CodeArtsUsageTracker()
    const yesterday = new Date(2026, 8, 29, 12, 0, 0).getTime()
    const today = new Date(2026, 8, 30, 12, 0, 0).getTime()
    tracker.noteRequest('acct-1', 'GLM-5.2', yesterday)
    tracker.noteUsage('acct-1', 'GLM-5.2', { total_tokens: 500 }, yesterday)
    tracker.noteRequest('acct-1', 'GLM-5.2', today)
    tracker.noteUsage('acct-1', 'GLM-5.2', { total_tokens: 100 }, today)

    const snapshot = tracker.snapshot(today)
    expect(snapshot.today.requests).toBe(1)
    expect(snapshot.today.totalTokens).toBe(100)
    expect(snapshot.allTime.requests).toBe(2)
    expect(snapshot.allTime.totalTokens).toBe(600)
    expect(snapshot.days).toBe(2)
  })

  it('rolls everything up for the last 30 days but keeps the full ledger in allTime', () => {
    const tracker = new CodeArtsUsageTracker()
    const now = new Date(2026, 8, 30, 12, 0, 0).getTime()
    const longAgo = now - 40 * 86_400_000
    tracker.noteUsage('acct-1', 'GLM-5.2', { total_tokens: 500 }, longAgo)
    tracker.noteUsage('acct-1', 'GLM-5.2', { total_tokens: 100 }, now - 5 * 86_400_000)
    tracker.noteUsage('acct-1', 'GLM-5.2', { total_tokens: 20 }, now)

    const snapshot = tracker.snapshot(now)
    expect(snapshot.last30.totalTokens).toBe(120)
    expect(snapshot.allTime.totalTokens).toBe(620)
  })

  it('survives a restart: writes atomically and reads the ledger back', async () => {
    const path = join(dir, '.codearts-usage.json')
    const first = new CodeArtsUsageTracker({ path, saveDebounceMs: 0 })
    first.noteRequest('acct-1', 'GLM-5.2')
    first.noteUsage('acct-1', 'GLM-5.2', { prompt_tokens: 40, completion_tokens: 2 })
    await first.flush()
    expect(existsSync(path)).toBe(true)

    const second = new CodeArtsUsageTracker({ path })
    await second.load()
    const snapshot = second.snapshot()
    expect(snapshot.today.requests).toBe(1)
    expect(snapshot.today.promptTokens).toBe(40)
  })

  it('starts clean when the ledger file is corrupt instead of failing the plugin', async () => {
    const path = join(dir, '.codearts-usage.json')
    await writeFile(path, '{ this is not json', 'utf8')
    const tracker = new CodeArtsUsageTracker({ path })
    await tracker.load()
    tracker.noteRequest('acct-1', 'GLM-5.2')
    expect(tracker.snapshot().today.requests).toBe(1)
  })

  // 旧账本没有 cachedTokens / reasoningTokens，读进来按 0 补齐，别让 NaN 漏进界面。
  it('backfills the newer total fields of a ledger written by an older version', async () => {
    const path = join(dir, '.codearts-usage.json')
    await writeFile(path, JSON.stringify({
      version: 1,
      days: {
        [localDateKey()]: {
          models: { 'GLM-5.2': { requests: 2, promptTokens: 100, completionTokens: 10, totalTokens: 110 } },
          accounts: { 'acct-1': { requests: 2, promptTokens: 100, completionTokens: 10, totalTokens: 110 } },
        },
      },
    }), 'utf8')

    const tracker = new CodeArtsUsageTracker({ path })
    await tracker.load()
    expect(tracker.snapshot().today).toEqual({
      requests: 2,
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 110,
      cachedTokens: 0,
      reasoningTokens: 0,
    })
  })

  it('drops days past the retention window', async () => {
    const path = join(dir, '.codearts-usage.json')
    const now = Date.now()
    const old = localDateKey(now - (RETENTION_DAYS + 5) * 86_400_000)
    const recent = localDateKey(now - 86_400_000)
    await writeFile(path, JSON.stringify({
      version: 1,
      days: {
        [old]: { models: { 'GLM-5.2': { requests: 9, promptTokens: 1, completionTokens: 1, totalTokens: 2 } }, accounts: {} },
        [recent]: { models: { 'GLM-5.2': { requests: 1, promptTokens: 1, completionTokens: 1, totalTokens: 2 } }, accounts: {} },
      },
    }), 'utf8')

    const tracker = new CodeArtsUsageTracker({ path })
    await tracker.load()
    const snapshot = tracker.snapshot()
    expect(snapshot.allTime.requests).toBe(1) // 旧的那天被丢掉
    expect(snapshot.days).toBe(1)
  })

  it('keeps the file readable: version tag plus one entry per day', async () => {
    const path = join(dir, '.codearts-usage.json')
    const tracker = new CodeArtsUsageTracker({ path, saveDebounceMs: 0 })
    tracker.noteRequest('acct-1', 'GLM-5.2')
    await tracker.flush()
    const doc = JSON.parse(await readFile(path, 'utf8')) as { version: number; days: Record<string, unknown> }
    expect(doc.version).toBe(1)
    expect(Object.keys(doc.days)).toEqual([localDateKey()])
  })
})

// 趋势热力图：卡片按天铺 5 周格子、按小时铺 24 格，横轴必须定长（缺的补 0），否则
// 「那天没跑」和「那天没记」在图上长得一模一样。
describe('trend series', () => {
  const at = (day: number, hour = 12): number => new Date(2026, 8, day, hour, 0, 0).getTime()

  it('reports five ascending weeks ending today, zero-filling gaps', () => {
    const tracker = new CodeArtsUsageTracker()
    tracker.noteUsage('acct-1', 'GLM-5.2', { total_tokens: 100 }, at(26))
    tracker.noteUsage('acct-1', 'GLM-5.2', { total_tokens: 40 }, at(30, 9))

    const { recentDays } = tracker.snapshot(at(30, 9))
    expect(recentDays).toHaveLength(35)
    expect(recentDays[0]?.date).toBe('2026-08-27')
    expect(recentDays.at(-1)?.date).toBe('2026-09-30')
    const dates = recentDays.map(day => day.date)
    expect(dates).toEqual([...dates].sort())
    const byDate = new Map(recentDays.map(day => [day.date, day.totals.totalTokens]))
    expect(byDate.get('2026-09-26')).toBe(100)
    expect(byDate.get('2026-09-30')).toBe(40)
    expect(recentDays.filter(day => day.totals.totalTokens > 0)).toHaveLength(2)
  })

  it('buckets today by local hour and leaves the hours not reached yet empty', () => {
    const tracker = new CodeArtsUsageTracker()
    tracker.noteRequest('acct-1', 'GLM-5.2', at(30, 9))
    tracker.noteUsage('acct-1', 'GLM-5.2', {
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      prompt_tokens_details: { cached_tokens: 80 },
    }, at(30, 9))

    const { todayByHour } = tracker.snapshot(at(30, 9))
    expect(todayByHour).toHaveLength(24)
    expect(todayByHour.map(entry => entry.hour)).toEqual(Array.from({ length: 24 }, (_, hour) => hour))
    expect(todayByHour[9]?.totals).toEqual({
      requests: 1,
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 110,
      cachedTokens: 80,
      reasoningTokens: 0,
    })
    // 10 点和 23 点都还没到：只能是空桶，不能把「未来的 0」画成「跑过但没用量」。
    expect(todayByHour[10]?.totals.totalTokens).toBe(0)
    expect(todayByHour[23]?.totals.requests).toBe(0)
  })

  it('drops hour buckets after two days but keeps the daily rollup', async () => {
    const path = join(dir, '.codearts-usage.json')
    const now = at(30)
    const stale = localDateKey(now - 5 * 86_400_000)
    const yesterday = localDateKey(now - 86_400_000)
    const totals = {
      requests: 1,
      promptTokens: 10,
      completionTokens: 1,
      totalTokens: 11,
      cachedTokens: 5,
      reasoningTokens: 0,
    }
    await writeFile(path, JSON.stringify({
      version: 1,
      days: {
        [stale]: { models: { 'GLM-5.2': totals }, accounts: {}, hours: { '09': totals } },
        [yesterday]: { models: { 'GLM-5.2': totals }, accounts: {}, hours: { '09': totals } },
      },
    }), 'utf8')

    const tracker = new CodeArtsUsageTracker({ path, saveDebounceMs: 0, now: () => now })
    await tracker.load()
    await tracker.flush()

    const doc = JSON.parse(await readFile(path, 'utf8')) as {
      days: Record<string, { hours?: Record<string, unknown> }>
    }
    expect(doc.days[stale]?.hours).toBeUndefined()
    expect(doc.days[yesterday]?.hours).toEqual({ '09': totals })
    // 丢的只是逐小时那一层：整天的汇总照旧留着（60 天）。
    expect(tracker.snapshot().allTime.totalTokens).toBe(22)
  })

  it('treats a ledger written before hour buckets existed as an empty hour axis', async () => {
    const path = join(dir, '.codearts-usage.json')
    const now = at(30)
    const today = localDateKey(now)
    await writeFile(path, JSON.stringify({
      version: 1,
      days: {
        [today]: {
          models: {
            'GLM-5.2': {
              requests: 3,
              promptTokens: 30,
              completionTokens: 3,
              totalTokens: 33,
              cachedTokens: 0,
              reasoningTokens: 0,
            },
          },
          accounts: {},
        },
      },
    }), 'utf8')

    const tracker = new CodeArtsUsageTracker({ path, now: () => now })
    await tracker.load()
    const snapshot = tracker.snapshot()
    expect(snapshot.today.totalTokens).toBe(33)
    // 老账本没有 hours 键：24 格全空，但不能因此把「今日合计」也清零。
    expect(snapshot.todayByHour.every(entry => entry.totals.totalTokens === 0)).toBe(true)
  })
})

describe('failure and latency accounting', () => {
  const at = (day: number, hour = 0): number => new Date(2026, 8, day, hour, 30, 0).getTime()

  it('counts failures by kind and by account, and keeps them out of token totals', async () => {
    const path = join(dir, '.codearts-usage.json')
    const now = at(30, 9)
    const tracker = new CodeArtsUsageTracker({ path, saveDebounceMs: 0, now: () => now })
    await tracker.load()
    tracker.noteFailure('queued', 'uid-a')
    tracker.noteFailure('queued', 'uid-a')
    tracker.noteFailure('context_overflow', 'uid-b')
    await tracker.flush()

    const snapshot = tracker.snapshot(now)
    expect(snapshot.failuresToday).toEqual({ total: 3, byKind: { queued: 2, context_overflow: 1 } })
    expect(snapshot.failuresByAccountToday).toEqual({ 'uid-a': 2, 'uid-b': 1 })
    // 失败不是请求成功，不能混进 token 账本里。
    expect(snapshot.today.requests).toBe(0)
    expect(snapshot.today.totalTokens).toBe(0)
  })

  it('buckets first-token latency and reports p50/p95 bucket ceilings', async () => {
    const path = join(dir, '.codearts-usage.json')
    const now = at(30, 9)
    const tracker = new CodeArtsUsageTracker({ path, saveDebounceMs: 0, now: () => now })
    await tracker.load()
    for (const ms of [120, 480, 900, 1_500, 2_500, 4_000, 9_000, 15_000, 25_000]) tracker.noteLatency(ms)
    const snapshot = tracker.snapshot(now)
    expect(snapshot.latencyToday.samples).toBe(9)
    // 9 个样本：p50 的目标位是 ceil(9*0.5)=5，落进 3000ms 档；p95 是 ceil(9*0.95)=9，落进 30s 档。
    expect(snapshot.latencyToday.p50).toBe(3_000)
    expect(snapshot.latencyToday.p95).toBe(30_000)
    expect(snapshot.latencyToday.overflow).toBe(false)
    await tracker.flush()
  })

  it('marks the overflow bucket when p95 is slower than the last observed ceiling', async () => {
    const path = join(dir, '.codearts-usage.json')
    const now = at(30, 9)
    const tracker = new CodeArtsUsageTracker({ path, saveDebounceMs: 0, now: () => now })
    await tracker.load()
    for (let index = 0; index < 20; index += 1) tracker.noteLatency(150)
    tracker.noteLatency(60_000)
    tracker.noteLatency(60_000)
    const snapshot = tracker.snapshot(now)
    // 22 个样本：p95 的目标位是第 21 个，20 个快样本不够，落进溢出档。
    expect(snapshot.latencyToday.p95).toBeUndefined()
    expect(snapshot.latencyToday.overflow).toBe(true)
    await tracker.flush()
  })

  it('survives a reload: failures and latency are part of the day bucket', async () => {
    const path = join(dir, '.codearts-usage.json')
    const now = at(30, 9)
    const tracker = new CodeArtsUsageTracker({ path, saveDebounceMs: 0, now: () => now })
    await tracker.load()
    tracker.noteFailure('queue_full', 'uid-a')
    tracker.noteLatency(700)
    await tracker.flush()

    const reopened = new CodeArtsUsageTracker({ path, now: () => now })
    await reopened.load()
    const snapshot = reopened.snapshot(now)
    expect(snapshot.failuresToday).toEqual({ total: 1, byKind: { queue_full: 1 } })
    expect(snapshot.failuresByAccountToday).toEqual({ 'uid-a': 1 })
    expect(snapshot.latencyToday.samples).toBe(1)
  })
})

describe('reloadFromDiskMerging', () => {
  const at = new Date(2026, 8, 30, 9, 30, 0).getTime()
  const totals = (requests: number): Record<string, number> => ({
    requests,
    promptTokens: requests * 10,
    completionTokens: requests,
    totalTokens: requests * 11,
    cachedTokens: 0,
    reasoningTokens: 0,
  })
  const ledger = (requests: number): string => JSON.stringify({
    version: 1,
    days: {
      [localDateKey(at)]: {
        models: { 'GLM-5.2': totals(requests) },
        accounts: { 'uid-a': totals(requests) },
      },
    },
  })
  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
  }

  it('serializes reload behind a slow initial load', async () => {
    const firstRead = deferred<string>()
    const read = vi.fn((_path: string): Promise<string> => Promise.resolve(ledger(5)))
    read.mockImplementationOnce(() => firstRead.promise)
    const tracker = new CodeArtsUsageTracker({
      path: join(dir, '.codearts-usage.json'),
      now: () => at,
      readFile: read,
    })

    const loading = tracker.load()
    const reloading = tracker.reloadFromDiskMerging()
    await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(1) // 初始读没结束时，reload 不能另起旧快照竞争。

    firstRead.resolve(ledger(2))
    await loading
    await reloading
    expect(read).toHaveBeenCalledTimes(2)
    expect(tracker.snapshot(at).today.requests).toBe(5)
    await tracker.dispose()
  })

  it('keeps a slow reload single-flight', async () => {
    const slowRead = deferred<string>()
    const read = vi.fn((_path: string): Promise<string> => Promise.resolve(ledger(1)))
    const tracker = new CodeArtsUsageTracker({
      path: join(dir, '.codearts-usage.json'),
      now: () => at,
      readFile: read,
    })
    await tracker.load()
    read.mockImplementationOnce(() => slowRead.promise)

    const first = tracker.reloadFromDiskMerging()
    const second = tracker.reloadFromDiskMerging()
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2)) // 一次初始 load + 一次共享 reload。

    slowRead.resolve(ledger(4))
    await Promise.all([first, second])
    expect(tracker.snapshot(at).today.requests).toBe(4)
    await tracker.dispose()
  })

  it('keeps an unsaved in-memory increment and does not count a reread twice', async () => {
    const path = join(dir, '.codearts-usage.json')
    await writeFile(path, ledger(2), 'utf8')
    const tracker = new CodeArtsUsageTracker({ path, now: () => at, saveDebounceMs: 60_000 })
    await tracker.load()
    tracker.noteRequest('uid-a', 'GLM-5.2', at) // 内存 3，磁盘仍是 2。

    await tracker.reloadFromDiskMerging()
    await tracker.reloadFromDiskMerging()
    expect(tracker.snapshot(at).today.requests).toBe(3)
    await tracker.dispose()
  })

  it('absorbs an external disk update after the initial load', async () => {
    const path = join(dir, '.codearts-usage.json')
    await writeFile(path, ledger(1), 'utf8')
    const tracker = new CodeArtsUsageTracker({ path, now: () => at, saveDebounceMs: 60_000 })
    await tracker.load()
    expect(tracker.snapshot(at).today.requests).toBe(1)

    await writeFile(path, ledger(5), 'utf8') // 模拟另一个进程整文件更新账本。
    await tracker.reloadFromDiskMerging()
    await tracker.reloadFromDiskMerging()
    expect(tracker.snapshot(at).today.requests).toBe(5)
    await tracker.dispose()
  })

  it('preserves the loaded ledger and local increments when disposed during the initial load', async () => {
    const slowRead = deferred<string>()
    const write = vi.fn((_path: string, _value: unknown): Promise<void> => Promise.resolve())
    const tracker = new CodeArtsUsageTracker({
      path: join(dir, '.codearts-usage.json'),
      now: () => at,
      saveDebounceMs: 60_000,
      readFile: () => slowRead.promise,
      writeFile: write,
    })

    const loading = tracker.load()
    tracker.noteRequest('uid-a', 'GLM-5.2', at)
    const disposing = tracker.dispose()
    slowRead.resolve(ledger(7))
    await Promise.all([loading, disposing])

    expect(tracker.snapshot(at).today.requests).toBe(8)
    const document = write.mock.calls[0]?.[1] as {
      days: Record<string, { models: Record<string, { requests: number }> }>
    }
    expect(document.days[localDateKey(at)]?.models['GLM-5.2']?.requests).toBe(8)
  })

  it('ignores a late reload after dispose and performs no later reads or writes', async () => {
    const slowRead = deferred<string>()
    const read = vi.fn((_path: string): Promise<string> => Promise.resolve(ledger(1)))
    const write = vi.fn((_path: string, _value: unknown): Promise<void> => Promise.resolve())
    const tracker = new CodeArtsUsageTracker({
      path: join(dir, '.codearts-usage.json'),
      now: () => at,
      saveDebounceMs: 60_000,
      readFile: read,
      writeFile: write,
    })
    await tracker.load()
    tracker.noteRequest('uid-a', 'GLM-5.2', at)
    read.mockImplementationOnce(() => slowRead.promise)
    const reloading = tracker.reloadFromDiskMerging()
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))

    const disposing = tracker.dispose()
    slowRead.resolve(ledger(9))
    await reloading
    await disposing
    expect(tracker.snapshot(at).today.requests).toBe(2) // 停用后的 9 不能盖回内存。
    expect(write).toHaveBeenCalledTimes(1) // dispose 自己的最后一次落账。

    tracker.noteRequest('uid-a', 'GLM-5.2', at)
    await Promise.all([tracker.load(), tracker.reloadFromDiskMerging(), tracker.flush()])
    await tracker.dispose()
    expect(read).toHaveBeenCalledTimes(2)
    expect(write).toHaveBeenCalledTimes(1)
    expect(tracker.snapshot(at).today.requests).toBe(2)
  })
})

describe('codeartsUsagePath', () => {
  it('lives next to the account document under DSH_HOME', () => {
    expect(codeartsUsagePath('/tmp/home')).toBe(join('/tmp/home', '.codearts-usage.json'))
  })
})
