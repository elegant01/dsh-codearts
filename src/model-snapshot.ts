/**
 * 同一账号集合最近一次成功发现的模型目录快照。
 *
 * 快照只用于冷启动时短暂桥接上游故障：24 小时后失效，账号集合变化后也不能
 * 恢复。账号 ID 只以排序、去重后的 SHA-256 指纹落盘，不写任何凭证材料。
 *
 * @module dsh-codearts/model-snapshot
 */

import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CodeArtsModelInfo } from './catalog.ts'

/** 冷启动快照的有效期：24 小时。 */
export const MODEL_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000

const SNAPSHOT_VERSION = 1

export function codeartsModelsPath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.codearts-models.json')
}

function normalizedAccountIds(accountIds: readonly string[]): readonly string[] {
  return [...new Set(accountIds.map(id => id.trim()).filter(id => id !== ''))].sort()
}

/** 账号集合顺序不影响指纹；指纹不可逆，快照里不出现账号 ID 原文。 */
export function modelSnapshotAccountFingerprint(accountIds: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(normalizedAccountIds(accountIds))).digest('hex')
}

interface SnapshotFile {
  version?: unknown
  savedAt?: unknown
  accountFingerprint?: unknown
  models?: unknown
}

export interface ModelsSnapshot {
  savedAt: number
  models: readonly CodeArtsModelInfo[]
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 只复制目录契约字段，原始上游记录只留内存，避免嵌套敏感字段随快照落盘。 */
function asModel(value: unknown): CodeArtsModelInfo | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (id === '') return null
  const name = typeof record.name === 'string' && record.name.trim() !== '' ? record.name : id
  const contextWindowDiscovered = optionalNumber(record, 'contextWindowDiscovered')
  const maxTokensDiscovered = optionalNumber(record, 'maxTokensDiscovered')
  const strengths = Array.isArray(record.thinking)
    ? undefined
    : typeof record.thinking === 'object' && record.thinking !== null
      ? (record.thinking as Record<string, unknown>).strengths
      : undefined
  const thinkingRecord = typeof record.thinking === 'object' && record.thinking !== null
    ? record.thinking as Record<string, unknown>
    : undefined
  const thinking = Array.isArray(strengths)
    ? {
        strengths: strengths.filter((value): value is string => typeof value === 'string'),
        ...(typeof thinkingRecord?.default === 'string' ? { default: thinkingRecord.default } : {}),
      }
    : undefined
  return {
    id,
    name,
    contextWindow: finiteNumber(record.contextWindow),
    ...(record.contextWindowKnown === true ? { contextWindowKnown: true } : {}),
    ...(contextWindowDiscovered === undefined ? {} : { contextWindowDiscovered }),
    maxTokens: finiteNumber(record.maxTokens),
    ...(maxTokensDiscovered === undefined ? {} : { maxTokensDiscovered }),
    supportsImages: record.supportsImages === true,
    ...(thinking === undefined ? {} : { thinking }),
    ...(typeof record.ratio === 'string' ? { ratio: record.ratio } : {}),
    ...(record.nightDiscount === true ? { nightDiscount: true } : {}),
    ...(record.benefit === true ? { benefit: true } : {}),
  }
}

/**
 * 读取与当前账号集合匹配且未过期的快照。缺文件、损坏、换号、登出和过期都视为没有。
 */
export function loadModelsSnapshot(
  accountIds: readonly string[],
  file: string = codeartsModelsPath(),
  now: number = Date.now(),
): ModelsSnapshot | null {
  const ids = normalizedAccountIds(accountIds)
  if (ids.length === 0) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as SnapshotFile
    if (parsed.version !== SNAPSHOT_VERSION) return null
    if (parsed.accountFingerprint !== modelSnapshotAccountFingerprint(ids)) return null
    if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return null
    const age = now - parsed.savedAt
    if (age < 0 || age > MODEL_SNAPSHOT_TTL_MS) return null
    const list = Array.isArray(parsed.models) ? parsed.models : []
    const models = list.map(asModel).filter((model): model is CodeArtsModelInfo => model !== null)
    if (models.length === 0) return null
    return { savedAt: parsed.savedAt, models }
  } catch {
    return null
  }
}

/** 原子写入 0600 快照；失败时保留旧文件，不用非原子直写兜底。 */
export function persistModelsSnapshot(
  models: readonly CodeArtsModelInfo[],
  accountIds: readonly string[],
  file: string = codeartsModelsPath(),
  now: number = Date.now(),
): boolean {
  const ids = normalizedAccountIds(accountIds)
  const persistedModels = models.map(asModel).filter((model): model is CodeArtsModelInfo => model !== null)
  if (ids.length === 0 || persistedModels.length === 0) return false
  const body = JSON.stringify({
    version: SNAPSHOT_VERSION,
    savedAt: now,
    accountFingerprint: modelSnapshotAccountFingerprint(ids),
    models: persistedModels,
  }, null, 2)
  const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, body, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, file)
    return true
  } catch {
    try { unlinkSync(tmp) } catch { /* 临时文件可能尚未创建。 */ }
    return false
  }
}
