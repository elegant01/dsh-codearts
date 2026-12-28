import { describe, expect, it } from 'vitest'
import { rateLimitSecondsOf, type LiveSnapshot } from '../src/client/live-store.ts'
import { pickComposerHint } from '../src/client/CodeArtsComposerHint.tsx'
import type { CodeArtsWebAccountSlot, CodeArtsWebStatus } from '../src/web-status.ts'

const t = (key: string, params?: Record<string, string | number>): string =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`

function snap(over: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return { loaded: true, status: 'signed-in', accounts: [], queue: null, rateLimitWaitSeconds: null, ...over }
}

function statusWith(slots: CodeArtsWebAccountSlot[]): CodeArtsWebStatus {
  return { usage: { slots } } as unknown as CodeArtsWebStatus
}

describe('rateLimitSecondsOf', () => {
  it('returns null when any usable account is ok (a request can land on it)', () => {
    expect(rateLimitSecondsOf(statusWith([
      { id: 'a', active: 0, max: 2, state: 'ok' },
      { id: 'b', active: 0, max: 2, state: 'cooling', remainingSeconds: 20 },
    ]))).toBeNull()
  })

  it('returns the soonest remaining seconds when every usable account is cooling/capped', () => {
    expect(rateLimitSecondsOf(statusWith([
      { id: 'a', active: 0, max: 2, state: 'cooling', remainingSeconds: 30 },
      { id: 'b', active: 0, max: 2, state: 'capped', remainingSeconds: 12 },
    ]))).toBe(12)
  })

  it('ignores disabled accounts and returns null when nothing is waiting', () => {
    expect(rateLimitSecondsOf(statusWith([
      { id: 'a', active: 0, max: 2, state: 'disabled' },
    ]))).toBeNull()
    expect(rateLimitSecondsOf(statusWith([]))).toBeNull()
  })
})

describe('pickComposerHint', () => {
  it('prefers the queue hint over the rate-limit hint', () => {
    expect(pickComposerHint(t, snap({ queue: { position: 3, length: 5 }, rateLimitWaitSeconds: 25 }), true))
      .toBe('placeholderQueued:{"position":3}')
  })

  it('shows the rate-limit hint with the remaining seconds', () => {
    expect(pickComposerHint(t, snap({ rateLimitWaitSeconds: 25 }), true))
      .toBe('placeholderCooling:{"seconds":25}')
  })

  it('returns null when the active provider is not codearts', () => {
    expect(pickComposerHint(t, snap({ rateLimitWaitSeconds: 25 }), false)).toBeNull()
  })

  it('returns null before the first status load and for a healthy state', () => {
    expect(pickComposerHint(t, snap({ loaded: false }), true)).toBeNull()
    expect(pickComposerHint(t, snap(), true)).toBeNull()
  })
})
