import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveSnapshot } from '../src/client/live-store.ts'
import type { CodeArtsWebStatus } from '../src/web-status.ts'

const PLACEHOLDER_SLOT = 'conversation.input.placeholder' as const
const STATUS_PATH = '/api/codearts/status'
const QUEUE_PATH = '/api/codearts/queue'

const t = (key: string, params?: Record<string, string | number>): string =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`

function snap(over: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return {
    loaded: true,
    status: 'signed-in',
    accounts: [],
    queue: null,
    rateLimitRetryAt: null,
    rateLimitWaitSeconds: null,
    ...over,
  }
}

function statusBody(over: Partial<CodeArtsWebStatus> = {}): CodeArtsWebStatus {
  return {
    status: 'signed-in',
    models: [],
    accounts: [],
    usage: { slots: [] },
    ...over,
  } as CodeArtsWebStatus
}

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

/** 用真实 SlotCore 的注册版本与订阅来驱动链槽选举，记录当前会挂载的条目。 */
async function mountChainOutlet() {
  // 运行时用宿主公开的真实源码，类型仍取 client 声明，避免把宿主 devDependencies 拉进本包类型检查。
  const modulePath = '@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'
  const { SlotCore } = await import(/* @vite-ignore */ modulePath) as typeof import('@deepseek-ai/dsh-client-ui-slots/client')
  const core = new SlotCore()
  const live = await import('../src/client/live-store.ts')
  const { pickComposerHint } = await import('../src/client/CodeArtsComposerHint.tsx')
  const disposeDeclaration = core.register({
    name: 'root',
    children: {
      'conversation.input.placeholder': { kind: 'chain', scope: 'session', inline: true },
    },
  } as never, (() => null) as never)
  let mounted: object | null = null
  let text: string | null = null
  const elect = (): void => {
    mounted = null
    text = null
    for (const entry of core.entries(PLACEHOLDER_SLOT)) {
      const select = entry.select as (owner: { sessionId: string }) => unknown
      const matched = select({ sessionId: 'session-a' })
      if (matched === null) continue
      mounted = entry
      text = pickComposerHint(t)
      break
    }
  }
  const unsubscribe = core.subscribe(PLACEHOLDER_SLOT, elect)
  // 与组件的 useSyncExternalStore 一致：条目不变时，参数仍随 live-store 更新。
  const unsubscribeSnapshot = live.subscribeLive(() => {
    if (mounted !== null) text = pickComposerHint(t)
  })
  elect()
  return {
    core,
    isMounted: () => mounted !== null,
    text: () => text ?? 'host fallback',
    dispose: () => {
      unsubscribeSnapshot()
      unsubscribe()
      disposeDeclaration()
    },
  }
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  vi.stubGlobal('window', {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('pickComposerHint', () => {
  it('keeps signed-out, expired and queued hints ahead of the retry countdown', async () => {
    const { pickComposerHint } = await import('../src/client/CodeArtsComposerHint.tsx')
    const cooling = { rateLimitRetryAt: 1_025_000, rateLimitWaitSeconds: 25 }
    expect(pickComposerHint(t, snap({
      ...cooling,
      status: 'signed-out',
      queue: { position: 3, length: 5 },
    }), true)).toBe('placeholderSignedOut')
    expect(pickComposerHint(t, snap({ ...cooling, status: 'expired' }), true)).toBe('placeholderExpired')
    expect(pickComposerHint(t, snap({
      ...cooling,
      queue: { position: 3, length: 5 },
    }), true)).toBe('placeholderQueued:{"position":3}')
    expect(pickComposerHint(t, snap(cooling), false)).toBeNull()
    expect(pickComposerHint(t, snap({ ...cooling, loaded: false }), true)).toBeNull()
  })

  it('renders the retry countdown in Chinese and English', async () => {
    const { pickComposerHint } = await import('../src/client/CodeArtsComposerHint.tsx')
    const { zh, en } = await import('../src/client/locales.ts')
    const translate = (dictionary: typeof zh) => (
      key: string,
      params?: Record<string, string | number>,
    ): string => dictionary[key].replace('{seconds}', String(params?.seconds))
    const state = snap({ rateLimitRetryAt: 1_025_000, rateLimitWaitSeconds: 25 })

    expect(pickComposerHint(translate(zh), state, true)).toBe('输入消息（上游限流，约 25 秒后重试）')
    expect(pickComposerHint(translate(en), state, true)).toBe('Message (upstream rate limited — retry in ~25s)')
  })
})

describe('live composer chain registration', () => {
  it('mounts on status arrival, decrements from the absolute deadline, and unmounts at expiry', async () => {
    const live = await import('../src/client/live-store.ts')
    const { CodeArtsComposerHint, registerLiveComposerHint } = await import('../src/client/CodeArtsComposerHint.tsx')
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const path = String(input)
      if (path === QUEUE_PATH) return response({ queue: [] })
      if (path === STATUS_PATH) return response(statusBody({ rateLimitRetryAt: Date.now() + 3_000 }))
      throw new Error(`unexpected fetch: ${path}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const outlet = await mountChainOutlet()
    let registrations = 0
    const disposeRegistration = registerLiveComposerHint(select => {
      registrations += 1
      return outlet.core.register({
        name: PLACEHOLDER_SLOT,
        priority: -100,
        select,
      } as never, CodeArtsComposerHint as never)
    })
    const stopLive = live.startLive()

    await vi.advanceTimersByTimeAsync(0)
    expect(outlet.isMounted()).toBe(false)
    expect(outlet.text()).toBe('host fallback')

    live.setLiveActiveProvider(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(outlet.isMounted()).toBe(true)
    expect(outlet.text()).toBe('placeholderCooling:{"seconds":3}')
    expect(registrations).toBe(2) // null → rateLimited 才重注册；挂载后不再每秒重注册。

    live.setLiveActiveProvider(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(outlet.isMounted()).toBe(false)
    live.setLiveActiveProvider(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(outlet.text()).toBe('placeholderCooling:{"seconds":3}')

    await vi.advanceTimersByTimeAsync(1_000)
    expect(outlet.text()).toBe('placeholderCooling:{"seconds":2}')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(outlet.text()).toBe('placeholderCooling:{"seconds":1}')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(outlet.isMounted()).toBe(false)
    expect(outlet.text()).toBe('host fallback')
    expect(live.liveSnapshot().rateLimitRetryAt).toBeNull()
    expect(registrations).toBe(5) // 初始、出现、隐藏、再现、到期共五种类型状态。

    stopLive()
    disposeRegistration()
    outlet.dispose()
  })

  it('clears a live retry hint when the next status request fails', async () => {
    const live = await import('../src/client/live-store.ts')
    const { CodeArtsComposerHint, registerLiveComposerHint } = await import('../src/client/CodeArtsComposerHint.tsx')
    let statusCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const path = String(input)
      if (path === QUEUE_PATH) return response({ queue: [] })
      if (path === STATUS_PATH) {
        statusCalls += 1
        if (statusCalls > 1) throw new Error('host restarting')
        return response(statusBody({ rateLimitRetryAt: Date.now() + 120_000 }))
      }
      throw new Error(`unexpected fetch: ${path}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    live.setLiveActiveProvider(true)
    const outlet = await mountChainOutlet()
    const disposeRegistration = registerLiveComposerHint(select => outlet.core.register({
      name: PLACEHOLDER_SLOT,
      select,
    } as never, CodeArtsComposerHint as never))
    const stopLive = live.startLive()

    await vi.advanceTimersByTimeAsync(0)
    expect(outlet.text()).toBe('placeholderCooling:{"seconds":120}')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(outlet.text()).toBe('placeholderCooling:{"seconds":119}')
    await vi.advanceTimersByTimeAsync(59_000)
    expect(statusCalls).toBe(2)
    expect(outlet.isMounted()).toBe(false)
    expect(outlet.text()).toBe('host fallback')
    expect(live.liveSnapshot().rateLimitWaitSeconds).toBeNull()

    stopLive()
    disposeRegistration()
    outlet.dispose()
  })

  it('clears the hint on 403 and preserves exponential status polling backoff', async () => {
    const live = await import('../src/client/live-store.ts')
    const { CodeArtsComposerHint, registerLiveComposerHint } = await import('../src/client/CodeArtsComposerHint.tsx')
    let statusCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const path = String(input)
      if (path === QUEUE_PATH) return response({ queue: [] })
      if (path === STATUS_PATH) {
        statusCalls += 1
        if (statusCalls > 1) return response({ error: 'request-not-trusted' }, 403)
        return response(statusBody({ rateLimitRetryAt: Date.now() + 300_000 }))
      }
      throw new Error(`unexpected fetch: ${path}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    live.setLiveActiveProvider(true)
    const outlet = await mountChainOutlet()
    const disposeRegistration = registerLiveComposerHint(select => outlet.core.register({
      name: PLACEHOLDER_SLOT,
      select,
    } as never, CodeArtsComposerHint as never))
    const stopLive = live.startLive()

    await vi.advanceTimersByTimeAsync(0)
    expect(outlet.isMounted()).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(statusCalls).toBe(2)
    expect(outlet.isMounted()).toBe(false)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(statusCalls).toBe(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(statusCalls).toBe(3)

    stopLive()
    disposeRegistration()
    outlet.dispose()
  })
})
