/**
 * 动态模型发现：把「已登录账号」变成「当前可用模型清单」。
 *
 * 为什么要单独一层：模型目录是**按账号**授予的（限时福利尤其如此：A 账号有、
 * B 账号没有），而插件对外只暴露一份目录。所以这里逐账号发现、取并集，再把
 * 结果提交给全局目录与福利集合。
 *
 * 失败一律不抛出：拉不到就继续用现有目录（冷启动时是种子清单），把失败原因
 * 带回去给 CLI / 日志展示。真正「不可用」的信号是 0 个账号。
 *
 * @module dsh-codearts/discovery
 */

import {
  carryKnownThinking,
  carryKnownWindows,
  isBenefitModel,
  mergeModelLists,
  modelDisplayName,
  setDiscoveredBenefitModels,
  type CodeArtsCatalog,
  type CodeArtsModelInfo,
} from './catalog.ts'
import { fetchModels, type ModelSource } from './upstream.ts'
import { loadModelsSnapshot } from './model-snapshot.ts'
import type { CodeArtsAccountStore } from './auth.ts'

export interface AccountDiscovery {
  accountId: string
  label?: string
  ok: boolean
  models: readonly CodeArtsModelInfo[]
  sources: readonly ModelSource[]
  errors: readonly { source: ModelSource; message: string }[]
}

export interface DiscoveryOutcome {
  /** 本轮开始时的快照作用域；手工账号包含 token 代际，避免中途换号错绑。 */
  snapshotScope: readonly string[]
  /** 合并所有账号后的目录（已去重、已排序、已钳制上限）。 */
  models: readonly CodeArtsModelInfo[]
  /** 逐账号的结果，含失败原因。 */
  accounts: readonly AccountDiscovery[]
  /** 至少一个账号成功。 */
  anySucceeded: boolean
}

/**
 * 逐账号发现并合并（不改全局状态）。
 *
 * @param store 账号文档；逐个 `resolve()` 以拿到已续期的签名材料
 * @param signal 取消信号（宿主关停时用）
 * @param contextWindowOverrides 用户按模型 id 配置的窗口覆盖值（issue #9）
 */
export async function discoverModels(
  store: CodeArtsAccountStore,
  signal?: AbortSignal,
  contextWindowOverrides?: Readonly<Record<string, number>>,
): Promise<DiscoveryOutcome> {
  const ids = await store.ids()
  const snapshotScope = await store.modelSnapshotScope()
  const accounts: AccountDiscovery[] = []
  for (const id of ids) {
    if (signal?.aborted === true) break
    const summary = (await store.list()).find(account => account.id === id)
    const label = summary?.label ?? summary?.userName
    const resolved = await store.resolve(id)
    if (resolved === undefined) {
      accounts.push({
        accountId: id,
        ...(label === undefined ? {} : { label }),
        ok: false,
        models: [],
        sources: [],
        errors: [{ source: 'agent', message: 'credential unavailable (sign in again)' }],
      })
      continue
    }
    try {
      const result = await fetchModels(resolved, signal, contextWindowOverrides)
      accounts.push({
        accountId: id,
        ...(label === undefined ? {} : { label }),
        ok: true,
        models: result.models,
        sources: result.sources,
        errors: result.errors,
      })
    } catch (error) {
      accounts.push({
        accountId: id,
        ...(label === undefined ? {} : { label }),
        ok: false,
        models: [],
        sources: [],
        errors: [{ source: 'agent', message: error instanceof Error ? error.message : String(error) }],
      })
    }
  }

  const ok = accounts.filter(account => account.ok)
  // 并集：一个账号能看到某模型，就把它展示出来（能否真正调用由上游决定）。
  const models = mergeModelLists(ok.map(account => account.models))
  return { snapshotScope, models, accounts, anySucceeded: ok.length > 0 }
}

/** 目录与福利集合必须一起提交；名字只看提交后的福利集合。 */
function commitCatalogModels(catalog: CodeArtsCatalog, models: readonly CodeArtsModelInfo[]): void {
  setDiscoveredBenefitModels(models.filter(model => model.benefit === true).map(model => model.id))
  // 福利模型的 id 也可能同时出现在内置 / agent 两路里，只看单条 model.benefit 会漏标。
  // 宿主模型下拉只渲染文字，倍率与福利尾巴要在这里统一重建，快照恢复也走同一入口。
  catalog.set(models.map(model => ({
    ...model,
    name: modelDisplayName(model.name, isBenefitModel(model.id), model.ratio),
  })))
}

/**
 * 发现并**提交**到全局目录：目录内容 + 福利集合。
 *
 * @returns 提交后的目录；没有任何账号成功时返回 `undefined`（调用方保留原目录）
 */
export async function refreshCatalog(
  store: CodeArtsAccountStore,
  catalog: CodeArtsCatalog,
  signal?: AbortSignal,
  contextWindowOverrides?: Readonly<Record<string, number>>,
): Promise<DiscoveryOutcome | undefined> {
  const outcome = await discoverModels(store, signal, contextWindowOverrides)
  if (!outcome.anySucceeded || outcome.models.length === 0) return outcome
  // 「成功但不完整」的一轮不许把已知窗口降级（issue #12）：本轮没拿到可信窗口的
  // 记录沿用上一轮同 id 的值，其余一切以本轮为准（下架的模型照常消失）。
  const carriedWindows = carryKnownWindows(catalog.current(), outcome.models)
  // thinking-variants 整体失败也不能把已知档位抹成「不支持推理」（issue #34）。
  // 只有明确看到这一路失败才携带；成功响应里没给某模型，仍然是真实的无档位。
  const thinkingFailed = outcome.accounts.some(account =>
    account.ok && account.errors.some(error => error.source === 'thinking'),
  )
  const models = thinkingFailed ? carryKnownThinking(catalog.current(), carriedWindows) : carriedWindows
  commitCatalogModels(catalog, models)
  return outcome
}

/** 冷启动发现完成前恢复同账号集合的近期快照；失败时不改当前目录。 */
export async function restoreCatalogSnapshot(
  store: CodeArtsAccountStore,
  catalog: CodeArtsCatalog,
  file?: string,
  now?: number,
): Promise<boolean> {
  const snapshot = loadModelsSnapshot(await store.modelSnapshotScope(), file, now)
  if (snapshot === null) return false
  // 福利集合与名字必须一起恢复，否则聊天会漏掉 maas_type，或残留上一个账号的标记。
  commitCatalogModels(catalog, snapshot.models)
  return true
}
