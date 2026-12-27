import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AUTO_CLAIM_HISTORY_LIMIT,
  codeartsAutoClaimPath,
  localDayKey,
  readAutoClaimLedger,
  recordAutoClaim,
  writeAutoClaimLedger,
  type CodeArtsAutoClaimRecord,
} from '../src/autoclaim.ts'

function record(day: string, overrides: Partial<CodeArtsAutoClaimRecord> = {}): CodeArtsAutoClaimRecord {
  return {
    day,
    at: Date.parse(`${day}T00:01:00Z`),
    claimed: true,
    state: 'claimed',
    amount: 200,
    message: 'ok',
    ...overrides,
  }
}

describe('autoclaim ledger', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-codearts-autoclaim-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('formats the local day key with zero padding', () => {
    expect(localDayKey(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05')
    expect(localDayKey(new Date(2026, 11, 17, 0, 0))).toBe('2026-12-17')
  })

  it('writes the ledger under DSH_HOME-style directory', () => {
    expect(codeartsAutoClaimPath('F:\\dsh-home')).toContain('.codearts-autoclaim.json')
    expect(codeartsAutoClaimPath('F:\\dsh-home')).toContain('dsh-home')
  })

  it('deduplicates history entries for the same day and keeps the latest', () => {
    const first = recordAutoClaim(undefined, record('2026-12-17', { state: 'failed', claimed: false, amount: 0, at: 1 }))
    const second = recordAutoClaim(first, record('2026-12-17', { at: 2 }))
    expect(second.history).toHaveLength(1)
    expect(second.history[0]).toMatchObject({ day: '2026-12-17', at: 2, state: 'claimed', amount: 200 })
    expect(second.last).toMatchObject({ day: '2026-12-17', at: 2 })
    expect(second.day).toBe('2026-12-17')
  })

  it('keeps only the most recent 14 distinct days', () => {
    let ledger = undefined as ReturnType<typeof recordAutoClaim> | undefined
    for (let i = 1; i <= AUTO_CLAIM_HISTORY_LIMIT + 3; i += 1) {
      const day = `2026-12-${String(i).padStart(2, '0')}`
      ledger = recordAutoClaim(ledger, record(day))
    }
    expect(ledger?.history).toHaveLength(AUTO_CLAIM_HISTORY_LIMIT)
    expect(ledger?.history[0]?.day).toBe('2026-12-04')
    expect(ledger?.history.at(-1)?.day).toBe('2026-12-17')
  })

  it('round-trips through disk and tolerates a corrupt file', async () => {
    const path = join(dir, '.codearts-autoclaim.json')
    const written = recordAutoClaim(undefined, record('2026-12-17'))
    await writeAutoClaimLedger(path, written)
    const loaded = await readAutoClaimLedger(path)
    expect(loaded?.last).toMatchObject({ day: '2026-12-17', state: 'claimed', amount: 200 })
    expect(loaded?.history).toHaveLength(1)

    await writeFile(path, '{not json', 'utf8')
    expect(await readAutoClaimLedger(path)).toBeUndefined()
    expect(await readAutoClaimLedger(join(dir, 'missing.json'))).toBeUndefined()
  })
})
