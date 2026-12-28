import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadModelsSnapshot, persistModelsSnapshot } from '../src/model-snapshot.ts'
import type { CodeArtsModelInfo } from '../src/catalog.ts'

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
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('model snapshot', () => {
  it('persists owner-only JSON and loads it back', () => {
    const file = join(dir, '.codearts-models.json')
    const models = [
      model('GLM-5.2', { benefit: true, ratio: '0.18x', upstream: { model_desc: '旗舰' } }),
      model('Qwen3-VL-235B', { contextWindow: 0, maxTokens: 0 }),
    ]
    expect(persistModelsSnapshot(models, file)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ models })

    const snapshot = loadModelsSnapshot(file)
    expect(snapshot?.models).toEqual(models)
    expect(snapshot?.savedAt).toBeGreaterThan(0)
  })

  it('refuses to write an empty catalogue', () => {
    const file = join(dir, '.codearts-models.json')
    expect(persistModelsSnapshot([], file)).toBe(false)
    expect(loadModelsSnapshot(file)).toBeNull()
  })

  it('treats a malformed or empty snapshot as absent', () => {
    const file = join(dir, '.codearts-models.json')
    writeFileSync(file, '{not json')
    expect(loadModelsSnapshot(file)).toBeNull()
    writeFileSync(file, JSON.stringify({ models: [{ name: 'no id' }] }))
    expect(loadModelsSnapshot(file)).toBeNull()
  })

  it('fills the required fields on records written by older versions', () => {
    const file = join(dir, '.codearts-models.json')
    writeFileSync(file, JSON.stringify({ models: [{ id: 'legacy' }] }))
    chmodSync(file, 0o600)
    expect(loadModelsSnapshot(file)?.models[0]).toMatchObject({
      id: 'legacy',
      name: 'legacy',
      contextWindow: 0,
      maxTokens: 0,
      supportsImages: false,
    })
  })
})