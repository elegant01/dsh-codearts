/**
 * Persisted model-catalogue snapshot.
 *
 * Discovery is account-scoped and runs on every start, so the live answer always
 * wins. The snapshot only bridges the gap before/without a successful refresh:
 * a cold start with stored credentials but a flaky gateway can still show the
 * last known list instead of an empty picker. Ported from opencode-codearts,
 * where the same file backs the next process start.
 *
 * No credential material is stored here — only model metadata.
 *
 * @module dsh-codearts/model-snapshot
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CodeArtsModelInfo } from './catalog.ts'

export function codeartsModelsPath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.codearts-models.json')
}

interface SnapshotFile {
  savedAt?: unknown
  models?: unknown
}

function asModel(value: unknown): CodeArtsModelInfo | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (id === '') return null
  return {
    ...record,
    id,
    name: typeof record.name === 'string' && record.name !== '' ? record.name : id,
    contextWindow: typeof record.contextWindow === 'number' ? record.contextWindow : 0,
    maxTokens: typeof record.maxTokens === 'number' ? record.maxTokens : 0,
    supportsImages: record.supportsImages === true,
  } as CodeArtsModelInfo
}

/** Read the last snapshot; malformed or missing files are simply "no snapshot". */
export function loadModelsSnapshot(file: string = codeartsModelsPath()): {
  savedAt: number
  models: readonly CodeArtsModelInfo[]
} | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as SnapshotFile
    const list = Array.isArray(parsed.models) ? parsed.models : []
    const models = list.map(asModel).filter((model): model is CodeArtsModelInfo => model !== null)
    if (models.length === 0) return null
    return {
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      models,
    }
  } catch {
    return null
  }
}

/** Write the snapshot atomically with owner-only permissions. */
export function persistModelsSnapshot(
  models: readonly CodeArtsModelInfo[],
  file: string = codeartsModelsPath(),
): boolean {
  if (models.length === 0) return false
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), models }, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}