import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeArtsAccountStore } from '../src/auth.ts'
import {
  CodeArtsCatalog,
  discoveredBenefitModels,
  isBenefitModel,
  setDiscoveredBenefitModels,
  type CodeArtsModelInfo,
} from '../src/catalog.ts'
import { restoreCatalogSnapshot } from '../src/discovery.ts'
import {
  loadModelsSnapshot,
  MODEL_SNAPSHOT_TTL_MS,
  modelSnapshotAccountFingerprint,
  persistModelsSnapshot,
} from '../src/model-snapshot.ts'
import { chatStream, prepareChatBody } from '../src/upstream.ts'

let dir = ''

const model = (id: string, patch: Partial<CodeArtsModelInfo> = {}): CodeArtsModelInfo => ({
  id,
  name: id,
  contextWindow: 128_000,
  maxTokens: 8_000,
  supportsImages: true,
  ...patch,
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codearts-models-'))
  setDiscoveredBenefitModels([])
})

afterEach(() => {
  vi.unstubAllGlobals()
  setDiscoveredBenefitModels([])
  rmSync(dir, { recursive: true, force: true })
})

describe('model snapshot persistence', () => {
  it('writes owner-only JSON without account ids or credentials and loads the model metadata', () => {
    const file = join(dir, '.codearts-models.json')
    const upstream = { model_desc: '旗舰', time_slots: [{ id: 'default' }], nested: { token: 'must-not-persist' } }
    const models = [model('GLM-5.2', {
      benefit: true,
      ratio: '0.18x',
      nightDiscount: true,
      contextWindowKnown: true,
      contextWindowDiscovered: 202_752,
      maxTokensDiscovered: 65_536,
      thinking: { strengths: ['high', 'max'], default: 'high' },
      upstream,
      upstreamSource: 'builtin',
    })]
    const withCredential = models.map(item => ({
      ...item,
      token: 'must-not-persist',
      accessKeyId: 'must-not-persist',
    })) as CodeArtsModelInfo[]

    expect(persistModelsSnapshot(withCredential, ['acct-b', 'acct-a'], file, 1_000_000)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('must-not-persist')
    expect(raw).not.toContain('acct-a')
    expect(raw).not.toContain('acct-b')

    const snapshot = loadModelsSnapshot(['acct-a', 'acct-b'], file, 1_000_001)
    expect(snapshot?.savedAt).toBe(1_000_000)
    expect(snapshot?.models).toEqual(models.map(item => ({
      ...item,
      upstream: undefined,
      upstreamSource: undefined,
    })))
  })

  it('refuses to persist an empty catalogue or a logged-out account set', () => {
    const file = join(dir, '.codearts-models.json')
    expect(persistModelsSnapshot([], ['acct'], file)).toBe(false)
    expect(persistModelsSnapshot([model('GLM-5.2')], [], file)).toBe(false)
    expect(loadModelsSnapshot(['acct'], file)).toBeNull()
  })

  it('treats malformed, legacy, or empty snapshots as absent', () => {
    const file = join(dir, '.codearts-models.json')
    writeFileSync(file, '{not json')
    expect(loadModelsSnapshot(['acct'], file)).toBeNull()
    writeFileSync(file, JSON.stringify({ models: [model('legacy')] }))
    expect(loadModelsSnapshot(['acct'], file)).toBeNull()
  })

  it('enforces the explicit 24 hour TTL and rejects future timestamps', () => {
    const file = join(dir, '.codearts-models.json')
    const savedAt = 10_000_000
    expect(MODEL_SNAPSHOT_TTL_MS).toBe(24 * 60 * 60 * 1000)
    expect(persistModelsSnapshot([model('GLM-5.2')], ['acct'], file, savedAt)).toBe(true)
    expect(loadModelsSnapshot(['acct'], file, savedAt + MODEL_SNAPSHOT_TTL_MS)).not.toBeNull()
    expect(loadModelsSnapshot(['acct'], file, savedAt + MODEL_SNAPSHOT_TTL_MS + 1)).toBeNull()
    expect(loadModelsSnapshot(['acct'], file, savedAt - 1)).toBeNull()
  })

  it('binds the fingerprint to the sorted account set and rejects account changes or logout', () => {
    const file = join(dir, '.codearts-models.json')
    expect(modelSnapshotAccountFingerprint(['b', 'a'])).toBe(modelSnapshotAccountFingerprint(['a', 'b', 'a']))
    expect(persistModelsSnapshot([model('GLM-5.2')], ['b', 'a'], file)).toBe(true)
    expect(loadModelsSnapshot(['a', 'b'], file)).not.toBeNull()
    expect(loadModelsSnapshot(['a', 'c'], file)).toBeNull()
    expect(loadModelsSnapshot(['a', 'b', 'c'], file)).toBeNull()
    expect(loadModelsSnapshot([], file)).toBeNull()
  })

  it('binds the fixed manual account id to its token generation', async () => {
    const file = join(dir, '.codearts-models.json')
    const accounts = join(dir, '.codearts-accounts.json')
    const legacy = join(dir, '.codearts-auth.json')
    const document = (token: string) => JSON.stringify({ version: 1, order: ['manual'], accounts: { manual: { token } } })
    writeFileSync(accounts, document('token-a'))
    const first = await new CodeArtsAccountStore(accounts, legacy).modelSnapshotScope()
    expect(first[0]).not.toContain('token-a')
    expect(persistModelsSnapshot([model('old-model')], first, file)).toBe(true)

    writeFileSync(accounts, document('token-b'))
    const second = await new CodeArtsAccountStore(accounts, legacy).modelSnapshotScope()
    expect(second).not.toEqual(first)
    expect(loadModelsSnapshot(second, file)).toBeNull()
  })

  it('binds the AK/SK account scope to the access key identity', async () => {
    const file = join(dir, '.codearts-models.json')
    const accounts = join(dir, '.codearts-accounts.json')
    const legacy = join(dir, '.codearts-auth.json')
    const document = (accessKeyId: string) => JSON.stringify({
      version: 1,
      order: [],
      accounts: {},
      aksk: { accessKeyId, secretAccessKey: 'not-persisted' },
    })
    writeFileSync(accounts, document('AK-A'))
    const first = await new CodeArtsAccountStore(accounts, legacy).modelSnapshotScope()
    expect(persistModelsSnapshot([model('old-model')], first, file)).toBe(true)

    writeFileSync(accounts, document('AK-B'))
    const second = await new CodeArtsAccountStore(accounts, legacy).modelSnapshotScope()
    expect(second).not.toEqual(first)
    expect(loadModelsSnapshot(second, file)).toBeNull()
  })

  it('keeps an existing snapshot owner-only after an atomic replacement', () => {
    if (process.platform === 'win32') return
    const file = join(dir, '.codearts-models.json')
    writeFileSync(file, 'old', { mode: 0o644 })
    chmodSync(file, 0o644)
    expect(persistModelsSnapshot([model('GLM-5.2')], ['acct'], file)).toBe(true)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })
})

describe('model snapshot restoration', () => {
  it('restores benefits, display names, thinking, windows and discounts without raw records', async () => {
    const file = join(dir, '.codearts-models.json')
    const upstream = { model_id: 'deepseek-v4-flash-0731', model_desc: '福利模型' }
    expect(persistModelsSnapshot([model('deepseek-v4-flash-0731', {
      name: 'DeepSeek-V4-Flash (免费)',
      benefit: true,
      ratio: '0.18x',
      nightDiscount: true,
      contextWindow: 100_000,
      contextWindowKnown: true,
      contextWindowDiscovered: 202_752,
      maxTokens: 32_000,
      maxTokensDiscovered: 65_536,
      thinking: { strengths: ['high', 'max'], default: 'high' },
      upstream,
      upstreamSource: 'benefit',
    })], ['acct'], file)).toBe(true)
    const store = { modelSnapshotScope: async () => ['acct'] } as never
    const catalog = new CodeArtsCatalog()

    expect(await restoreCatalogSnapshot(store, catalog, file)).toBe(true)
    const restored = catalog.current()[0]
    expect(restored?.name).toBe('DeepSeek-V4-Flash · x0.00 · 福利')
    expect(restored?.thinking).toEqual({ strengths: ['high', 'max'], default: 'high' })
    expect(restored?.contextWindow).toBe(100_000)
    expect(restored?.contextWindowKnown).toBe(true)
    expect(restored?.contextWindowDiscovered).toBe(202_752)
    expect(restored?.maxTokensDiscovered).toBe(65_536)
    expect(restored?.nightDiscount).toBe(true)
    expect(restored?.upstream).toBeUndefined()
    expect(restored?.upstreamSource).toBeUndefined()
    expect(isBenefitModel('DEEPSEEK-V4-FLASH-0731')).toBe(true)
    expect(discoveredBenefitModels()).toEqual(['deepseek-v4-flash-0731'])

    let sentHeaders: Record<string, string> = {}
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      sentHeaders = init?.headers as Record<string, string>
      return new Response('data: [DONE]\n\n', { status: 200 })
    })
    const prepared = prepareChatBody(JSON.stringify({
      model: 'deepseek-v4-flash-0731',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    const result = await chatStream({ token: 'sts', securityToken: 'sts' }, prepared)
    expect(result.ok).toBe(true)
    expect(sentHeaders.maas_type).toBe('benefit')
  })

  it('does not replace the current catalog with another account set or an expired snapshot', async () => {
    const file = join(dir, '.codearts-models.json')
    expect(persistModelsSnapshot([model('old-model', { benefit: true })], ['old-acct'], file, 1_000_000)).toBe(true)
    const catalog = new CodeArtsCatalog()
    catalog.set([model('live-model')])
    const otherAccount = { modelSnapshotScope: async () => ['new-acct'] } as never
    expect(await restoreCatalogSnapshot(otherAccount, catalog, file, 1_000_001)).toBe(false)
    expect(catalog.current().map(item => item.id)).toEqual(['live-model'])

    const loggedOut = { modelSnapshotScope: async () => [] as string[] } as never
    expect(await restoreCatalogSnapshot(loggedOut, catalog, file, 1_000_001)).toBe(false)
    expect(catalog.current().map(item => item.id)).toEqual(['live-model'])
  })
})
