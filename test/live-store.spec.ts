import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPolling } from '../src/client/live-store.ts'

describe('startPolling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('backs off exponentially on 403 and caps at five minutes', async () => {
    const task = vi.fn<() => Promise<'ok' | 'backoff'>>().mockResolvedValue('backoff')
    const stop = startPolling(task, 5_000)
    await vi.advanceTimersByTimeAsync(0)
    expect(task).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(9_999)
    expect(task).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(task).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(20_000)
    expect(task).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(task).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(80_000)
    expect(task).toHaveBeenCalledTimes(5)
    await vi.advanceTimersByTimeAsync(160_000)
    expect(task).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(task).toHaveBeenCalledTimes(7)
    stop()
  })

  it('returns to the normal interval after a successful response', async () => {
    const task = vi.fn<() => Promise<'ok' | 'backoff'>>()
      .mockResolvedValueOnce('backoff')
      .mockResolvedValueOnce('ok')
      .mockResolvedValue('backoff')
    const stop = startPolling(task, 5_000)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(task).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(task).toHaveBeenCalledTimes(3)
    stop()
  })
})
