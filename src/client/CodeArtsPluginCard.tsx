import { useEffect, useId, useRef, useState } from 'react'
import { Button, Checkbox, Input, SegmentedTabs, StateDot, Switch, Tag, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SegmentedTab, StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  CodeArtsDoctorReport,
  CodeArtsWebStatus,
  CodeArtsWebUsage,
  CodeArtsCreditSnapshot,
  CodeArtsWelfareState,
} from '../web-status.ts'
import { stripModelSuffixes } from '../catalog.ts'
import { CODEARTS_VERSION } from '../version.ts'
import { setSettingsEntryWanted, setSidebarPanelWanted } from './panel-switch.ts'
import { dockSnapshot, publishDock, subscribeDock } from './dock-store.ts'
import { concurrencySnapshot, publishConcurrency, subscribeConcurrency } from './concurrency-store.ts'
import { latencyP95Label } from './latency-label.ts'
import { deleteCodeArtsCredential } from './credential-actions.ts'
import styles from './CodeArtsPluginCard.module.css'

export interface CodeArtsPluginCardInjected {
  t: (key: string, params?: Record<string, string | number>) => string
}

interface LocalStatus extends Omit<CodeArtsWebStatus, 'models' | 'usage'> {
  models?: readonly { id: string; name: string }[]
  /** 老宿主/取不到账本时可能没有这一块，卡片据此隐藏用量区块。 */
  usage?: CodeArtsWebUsage
}

interface ModelChoice {
  id: string
  name: string
  enabled: boolean
  benefit?: boolean
  blocked?: boolean
  /** 后端已经格式化好的倍率（`x0.18`，福利为 `x0.00`）。 */
  ratio?: string
  /** 是否存在更低的时段倍率；只挂优惠标，不改变展示倍率。 */
  nightDiscount?: boolean
  /** 支持图片输入（挂「识图」Tag；纯文本模型缺省）。 */
  supportsImages?: boolean
  /** 本周期累计调用次数（26.12.200 statistics/plugin/models）；没拉到时缺省不显示。 */
  invokeCount?: number
  /** 上游今天判定该模型不可用的原因（挂「异常」Tag，悬浮显示）。 */
  error?: string
  /** 上游返回的上下文窗口；undefined 表示没返回（后端那个 32768 是兜底值，不能当真）。 */
  contextWindow?: number
  /** 上游标称窗口（被覆盖/学习压低之前的原值）：输入框清空后要回到这里。 */
  contextWindowDiscovered?: number
  /** 用户给这个模型设的窗口覆盖值；undefined = 跟随上游。 */
  contextWindowOverride?: number
  /** 上游返回的最大输出 token（生效值：覆盖后的天花板）。 */
  maxTokens?: number
  /** 上游声明的输出上限（覆盖之前的原值）：输入框清空后要回到这里（issue #15）。 */
  maxTokensDiscovered?: number
  /** 用户给这个模型设的输出上限覆盖值；undefined = 跟随上游。 */
  maxTokensOverride?: number
}

interface ModelSelectionDoc {
  selection: {
    choices: ModelChoice[]
    restricted: boolean
    writable: boolean
  }
}

/** POST /api/codearts/refresh-models 的响应（后端契约见 web-status.ts）。 */
interface RefreshModelsResponse {
  ok?: boolean
  models?: number
  benefit?: number
  refreshed?: boolean
  selection?: ModelSelectionDoc['selection']
  message?: string
}

function formatStored(ts: number | undefined): string {
  if (ts === undefined || !Number.isFinite(ts)) return ''
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return String(ts)
  }
}

/** 目录里的 name 自带「 · x0.18 · 福利」尾巴，这里已经用 Tag 表达了就别重复。 */
function modelName(choice: ModelChoice): string {
  return stripModelSuffixes(choice.name)
}

/** 模型行尾倍率与能力信息；绿叶只表示有时段优惠，福利的 x0.00 不再重复标记。 */
export function ModelChoiceMeta({
  choice,
  t,
}: {
  choice: Pick<ModelChoice, 'benefit' | 'ratio' | 'nightDiscount' | 'supportsImages' | 'invokeCount'>
  t: CodeArtsPluginCardInjected['t']
}): React.ReactElement | null {
  const discount = choice.benefit !== true && choice.nightDiscount === true
  const text = [
    choice.ratio,
    choice.supportsImages === true ? t('modelImages') : undefined,
    choice.invokeCount !== undefined ? t('modelInvoked', { n: choice.invokeCount }) : undefined,
  ].filter(Boolean).join(' · ')
  if (!discount && text === '') return null
  return (
    <span className={styles.modelMeta}>
      {discount && (
        <span
          role="img"
          title={t('modelOffPeakDiscount')}
          aria-label={t('modelOffPeakDiscount')}
          style={{ display: 'inline-flex', alignItems: 'center', marginRight: text === '' ? 0 : 4 }}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="rgb(92,179,0)" aria-hidden="true">
            <path d="M4 20C6 9 13 3 21 3c-1 9-6 15-17 17Z" />
          </svg>
        </span>
      )}
      {text}
    </span>
  )
}

/** 官方用量明细页。 */
const OFFICIAL_USAGE_URL = 'https://codearts.huaweicloud.com/portal/settings/personal-usage'

/**
 * 购买积分包页（26.12.100 product.json `individualAddPoints` 直出）。
 *
 * 上游对个人/企业给两条 URL，个人版入口在这里兜底；响应里的 package_url
 * 是套餐管理页，跟「买包」不是一回事，所以单独放一条链接。
 */
const ADD_POINTS_URL =
  'https://console.huaweicloud.com/devcloud/?region=cn-north-4&locale=zh-cn#/subscribe/packageBuy?packageType=codearts_doer_credits_pkg_individual_buy'

/** 插件仓库：卡片上唯一值得跳出去的外链，顺带求一个 Star。 */
const GITHUB_REPO_URL = 'https://github.com/elegant01/dsh-codearts'

/** token 数按人类习惯缩写：12345 -> 12.3k。 */
function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

function formatCount(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value)) : '0'
}

/** GitHub 胶囊里的猫标；描边跟随文字颜色。 */
function GitHubGlyph(): React.ReactElement {
  return (
    <svg className={styles.repoMark} viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M9 18c-4.51 2-5-2-7-2"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 实心五角星：平时跟文字一个灰阶，悬停整枚胶囊时变金色。 */
function StarGlyph(): React.ReactElement {
  return (
    <svg className={styles.repoStar} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        d="M12 2.6l2.95 5.98 6.6.96-4.78 4.66 1.13 6.57L12 17.67l-5.9 3.1 1.13-6.57L2.45 9.54l6.6-.96L12 2.6z"
        fill="currentColor"
      />
    </svg>
  )
}


/** 积分/token 千分位格式化（2000 → "2,000"）。 */
function formatCredits(value: number): string {
  return Number.isFinite(value) ? new Intl.NumberFormat().format(Math.round(value)) : '0'
}

/** 浮层里的明细数字要精确到个位并带千分位，不用 k/M 缩写。 */
function exactCount(value: number): string {
  return formatCredits(value)
}

/** POST /api/codearts/claim 的响应（后端契约见 web-status.ts 的 CodeArtsClaimResult）。 */
interface ClaimResponse {
  ok?: boolean
  claimed?: boolean
  state?: CodeArtsWelfareState
  amount?: number
  message?: string
  /** 逐账号结果：批量领取时卡片按 id 把文案挂回各自的积分块。 */
  results?: ({ id?: string } & Omit<ClaimResponse, 'results'>)[]
}

/** 批量领取的 claimingId 哨兵（真实账号 id 不会等于它）。 */
const CLAIM_ALL = '*'

/** 一次领取操作的文案：优先用后端逐号结果，老后端只回一条时按 id 归位。 */
function claimMessagesOf(
  data: ClaimResponse | null,
  accountIds: readonly string[],
  t: Translate,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (data === null) return out
  const results = data.results ?? []
  if (results.length > 0) {
    for (const result of results) {
      if (result.id !== undefined) out[result.id] = claimText(result, t)
    }
    return out
  }
  for (const id of accountIds) out[id] = claimText(data, t)
  return out
}

type Translate = CodeArtsPluginCardInjected['t']

type CardTab = 'accounts' | 'models' | 'usage' | 'display'

/** 「显示」页的开关键（与 CodeArtsDockFlags 一一对应）。 */
type DockKey = 'credits' | 'queue' | 'sidebar' | 'settingsEntry' | 'modelDetail' | 'autoClaim' | 'keepAliveDaemon' | 'queueWait' | 'transportEncrypt'

/** GET/POST /api/codearts/dock 的文档（后端契约见 web-status.ts 的 CodeArtsDockFlags）。 */
interface DockDoc {
  dock?: {
    credits: boolean
    queue: boolean
    sidebar?: boolean
    settingsEntry?: boolean
    modelDetail?: boolean
    autoClaim?: boolean
    keepAliveDaemon?: boolean
    queueWait?: boolean
    transportEncrypt?: boolean
  }
  writable?: boolean
}

/**
 * 上一次读到的状态。`/api/codearts/status` 会顺带去上游拉积分（有 TTL 缓存），
 * 冷的时候要等近一秒；模块级留一份快照，再进这一页就能立刻按旧值画出来，
 * 后台再刷新 —— 比每次都先闪骨架舒服，也不会把「还没读到」误判成未登录。
 */
let lastStatusSnapshot: LocalStatus | null = null

/**
 * 实测结果也要跨挂载保留：一次实测要真发一次请求、等上游回话，用户切到别的
 * 页再回来就清空，等于逼他重测。模块级存一份，进程内不丢。
 */
type ModelTestResult = { ok: boolean; message: string; ms?: number }
const lastTestResults: Record<string, ModelTestResult> = {}

/**
 * 上下文窗口这类数字不适合印全值（1048576 比 1M 难读），按 K/M 取整。
 *
 * undefined 表示上游没给 —— 此时后端下发的 32768 是兜底值，不能当成真的印出来。
 */
function formatWindow(tokens: number | undefined): string {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return '—'
  if (tokens >= 1_048_576) return `${Math.round(tokens / 1_048_576)}M`
  if (tokens >= 1_024) return `${Math.round(tokens / 1_024)}K`
  return String(tokens)
}

/**
 * 窗口滑块的刻度。
 *
 * 不按 token 线性拖动：8K 到 2M 线性铺开的话，前 90% 的行程都在 100K 以下，最该调
 * 的那一段（目录标称 1M、实际只有 49 万）反而只有几像素。刻度按「人眼能分辨的档」摆，
 * 输入框仍然可以填任意值。
 */
const WINDOW_STOPS = [
  8_192, 16_384, 32_768, 65_536, 131_072, 196_608, 262_144, 393_216,
  491_520, 524_288, 774_000, 1_048_576, 1_572_864, 2_097_152,
] as const

/** 当前值落在哪个刻度上（不在刻度里就取最近的）。 */
function windowStopIndex(tokens: number | undefined): number {
  const fallback = WINDOW_STOPS.indexOf(1_048_576)
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return fallback
  let best = 0
  for (let i = 1; i < WINDOW_STOPS.length; i += 1) {
    if (Math.abs(WINDOW_STOPS[i] - tokens) < Math.abs(WINDOW_STOPS[best] - tokens)) best = i
  }
  return best
}

/**
 * 输出上限的档位（issue #15）。
 *
 * 和窗口刻度分开：输出上限的常见值集中在 8K~128K，把 2M 那几档摆进来只会让
 * 前半段挤成一团。企业自定义模型实测的 131072 必须在列表里 —— 否则「开覆盖
 * 越过 65536 的墙」这件事在滑块上根本点不出来（输入框仍可填任意值）。
 */
const OUTPUT_STOPS = [
  1_024, 2_048, 4_096, 8_000, 8_192, 16_000, 16_384, 32_000, 32_768,
  65_536, 98_304, 131_072, 196_608, 262_144,
] as const

/** 卡片上并发调节的上限。服务端允许到 16，界面按套餐留到 8 就够用了。 */
const MAX_CONCURRENCY_UI = 8

/** 当前值落在哪个输出档位上（不在刻度里就取最近的）。 */
function outputStopIndex(tokens: number | undefined): number {
  const fallback = OUTPUT_STOPS.indexOf(65_536)
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return fallback
  let best = 0
  for (let i = 1; i < OUTPUT_STOPS.length; i += 1) {
    if (Math.abs(OUTPUT_STOPS[i] - tokens) < Math.abs(OUTPUT_STOPS[best] - tokens)) best = i
  }
  return best
}

/** 体检里一条检查的标题。账号级检查按 id 找回备注名，别让用户对着哈希猜。 */
function doctorCheckLabel(
  id: string,
  accounts: readonly { id: string; label?: string; userName?: string }[],
  t: CodeArtsPluginCardInjected['t'],
): string {
  if (id.startsWith('account:')) {
    const accountId = id.slice('account:'.length)
    const account = accounts.find(entry => entry.id === accountId)
    const name = account?.label?.trim() || account?.userName?.trim() || accountId
    return `${t('doctorCheckAccount')} ${name}`
  }
  switch (id) {
    case 'runtime': return t('doctorCheckRuntime')
    case 'accounts': return t('doctorCheckAccounts')
    case 'models': return t('doctorCheckModels')
    case 'usage': return t('doctorCheckUsage')
    case 'pi-ai': return t('doctorCheckPiAi')
    default: return id
  }
}

/** 体检的 hints 是稳定 id（见 web-status.ts 的 doctorReport），这里翻成人话。 */
function doctorHintText(id: string, t: CodeArtsPluginCardInjected['t']): string {
  switch (id) {
    case 'no-account': return t('doctorHintNoAccount')
    case 'account-stale': return t('doctorHintAccountStale')
    case 'account-no-key': return t('doctorHintAccountNoKey')
    case 'account-expired': return t('doctorHintAccountExpired')
    case 'empty-catalog': return t('doctorHintEmptyCatalog')
    case 'usage-missing': return t('doctorHintUsageMissing')
    case 'dsh-home-missing': return t('doctorHintDshHome')
    case 'pi-ai': return t('doctorHintPiAi')
    default: return t('doctorHintOther', { id })
  }
}

/** 一个 Tab 面板；未选中的用 hidden 留在 DOM 里，草稿和滚动位置都别丢。 */
function TabPanel({
  id,
  labelledBy,
  active,
  className,
  children,
}: {
  id: string
  labelledBy: string
  active: boolean
  className?: string
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div
      role="tabpanel"
      id={id}
      aria-labelledby={labelledBy}
      hidden={!active}
      tabIndex={0}
      className={[styles.tabPanel, className].filter(Boolean).join(' ')}
    >
      {children}
    </div>
  )
}

/**
 * 领取结果 → 文案。
 *
 * 本地状态（claimed/already/没有这个活动）用界面自己的话；只有 failed 才透出
 * 上游给的 reason —— 那句往往才是排障要的东西（签名失败、404、非 JSON…）。
 */
function claimText(data: ClaimResponse | null, t: Translate): string {
  if (data?.claimed === true) {
    return t('claimDone', { amount: formatCredits(data.amount ?? 0) })
  }
  if (data?.state === 'already') return t('claimAlready')
  if (data?.state === 'unavailable') return t('claimUnavailable')
  const message = typeof data?.message === 'string' && data.message !== '' ? data.message : 'request failed'
  return t('claimFailed', { message })
}

function formatClock(ts: number | undefined): string {
  if (ts === undefined || !Number.isFinite(ts)) return ''
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

/** 后端拿不到积分时的几种「账号本身不可用」原因，换成用户能懂的一句话。 */
function creditErrorText(message: string, t: Translate): string {
  switch (message) {
    case 'account needs sign-in':
    case 'no usable credential':
    case 'account not found':
    case 'account no longer stored':
      return t('creditsNeedSignIn')
    default:
      return message
  }
}

/** AK/SK 登录表单：本地保存 AK/SK，与 OAuth 账号共存、各自有启用开关。 */
function AkskForm({
  t,
  accessKeyId,
  secretAccessKey,
  securityToken,
  label,
  busy,
  onAccessKeyId,
  onSecretAccessKey,
  onSecurityToken,
  onLabel,
  onSubmit,
}: {
  t: Translate
  accessKeyId: string
  secretAccessKey: string
  securityToken: string
  label: string
  busy: boolean
  onAccessKeyId: (value: string) => void
  onSecretAccessKey: (value: string) => void
  onSecurityToken: (value: string) => void
  onLabel: (value: string) => void
  onSubmit: (event: React.FormEvent) => void
}): React.ReactElement {
  return (
    <form onSubmit={onSubmit}>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="codearts-ak">{t('akskAccessKeyLabel')}</label>
        <Input
          id="codearts-ak"
          value={accessKeyId}
          autoComplete="off"
          onChange={(e) => onAccessKeyId(e.target.value)}
          placeholder={t('akskAccessKeyPlaceholder')}
        />
      </div>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="codearts-sk">{t('akskSecretKeyLabel')}</label>
        <Input
          id="codearts-sk"
          type="password"
          value={secretAccessKey}
          autoComplete="off"
          onChange={(e) => onSecretAccessKey(e.target.value)}
          placeholder={t('akskSecretKeyPlaceholder')}
        />
      </div>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="codearts-st">{t('akskSecurityTokenLabel')}</label>
        <Input
          id="codearts-st"
          type="password"
          value={securityToken}
          autoComplete="off"
          onChange={(e) => onSecurityToken(e.target.value)}
          placeholder={t('akskSecurityTokenPlaceholder')}
        />
      </div>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="codearts-label">{t('labelLabel')}</label>
        <Input
          id="codearts-label"
          value={label}
          onChange={(e) => onLabel(e.target.value)}
          placeholder={t('labelPlaceholder')}
        />
      </div>
      <div className={styles.actions}>
        <Button
          variant="primary"
          size="sm"
          type="submit"
          disabled={busy || accessKeyId.trim() === '' || secretAccessKey.trim() === ''}
        >
          {t('akskSave')}
        </Button>
      </div>
    </form>
  )
}

/**
 * 远程部署的登录兜底（issue #26）：浏览器在另一台机器上时，华为回调落在用户
 * 自己的 127.0.0.1，到不了服务器。浏览器地址栏里仍留着完整的回调地址 —— 粘贴
 * 回来即可；code 一次性、PKCE verifier 只留在服务端，这一步没有额外风险。
 */
function CallbackPasteForm({ t, sessionUrl }: { t: Translate; sessionUrl: string }): React.ReactElement {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy || value.trim() === '') return
    setBusy(true)
    setNote(null)
    try {
      const res = await fetch(`/api/codearts/login/callback?url=${encodeURIComponent(sessionUrl)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ callback: value.trim() }),
      })
      const data = (await res.json().catch(() => null)) as { error?: string } | null
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`)
      setNote(t('remoteCallbackSubmitted'))
    } catch (err) {
      setNote(t('remoteCallbackFailed', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={(e) => void submit(e)}>
      <p className={styles.hint}>{t('remoteCallbackHint')}</p>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="codearts-callback">{t('remoteCallbackLabel')}</label>
        <Input
          id="codearts-callback"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t('remoteCallbackPlaceholder')}
        />
      </div>
      <div className={styles.actions}>
        <Button variant="outline" size="sm" type="submit" disabled={busy || value.trim() === ''}>
          {busy ? t('saving') : t('remoteCallbackSubmit')}
        </Button>
      </div>
      {note !== null && <p className={styles.hint}>{note}</p>}
    </form>
  )
}

/** 一条用量条的数据：模型和账号共用同一套渲染。 */
interface UsageBarRow {
  id: string
  label: string
  totals: CodeArtsWebUsage['today']
}

/**
 * 缓存命中率：缓存输入 / 全部输入，钳在 0~100。
 *
 * 上游没给缓存字段、或今天压根没有输入时返回 undefined —— 统计块里显示「—」，
 * 不要把「没有数据」写成「0%」。
 */
function hitPercentOf(totals: CodeArtsWebUsage['today']): number | undefined {
  const cached = totals.cachedTokens ?? 0
  if (cached <= 0 || totals.promptTokens <= 0) return undefined
  return Math.min(100, Math.round((cached / totals.promptTokens) * 100))
}

/**
 * 悬停明细卡的正文：标题（账号 / 模型 / 日期 / 钟点）+ 输入 / 输出 / 思考 / 缓存 /
 * 请求 / 命中率。用量条和热力图格子共用这一份，改文案或加字段只需动这里。
 */
function UsageTipBody({
  label,
  totals,
  t,
}: {
  label: string
  totals: CodeArtsWebUsage['today']
  t: CodeArtsPluginCardInjected['t']
}): React.ReactElement {
  const cached = totals.cachedTokens
  const pct = hitPercentOf(totals)
  return (
    <>
      <div className={styles.usageTipName}>{label}</div>
      <div className={styles.usageTipSep} />
      <div className={styles.usageTipRow}>
        <span>{t('usageTipInput')}</span><span>{exactCount(totals.promptTokens)}</span>
      </div>
      <div className={styles.usageTipRow}>
        <span>{t('usageTipOutput')}</span><span>{exactCount(totals.completionTokens)}</span>
      </div>
      {(totals.reasoningTokens ?? 0) > 0 && (
        <div className={styles.usageTipRow}>
          <span>{t('usageTipReasoning')}</span><span>{exactCount(totals.reasoningTokens ?? 0)}</span>
        </div>
      )}
      <div className={styles.usageTipRow}>
        <span>{t('usageTipCached')}</span>
        <span>{cached === undefined ? t('usageTipNoCache') : exactCount(cached)}</span>
      </div>
      <div className={styles.usageTipSep} />
      <div className={styles.usageTipRow}>
        <span>{t('usageTipRequests')}</span>
        <span>{t('usageRequestCount', { n: formatCount(totals.requests) })}</span>
      </div>
      {pct !== undefined && (
        <div className={styles.usageTipRow}>
          <span>{t('usageTipHit')}</span><span>{pct}%</span>
        </div>
      )}
    </>
  )
}

/**
 * 悬停卡贴着指针画：热力图格子只有 36px 宽，卡片锚在格子上会横穿整张卡片，
 * 所以和 agent-acta 一样用 fixed + 指针坐标，靠近右下边界时翻到另一侧。
 */
function tipPointStyle(point: { x: number; y: number }): React.CSSProperties {
  const width = 230
  const height = 190
  const viewWidth = typeof window === 'undefined' ? 0 : window.innerWidth
  const viewHeight = typeof window === 'undefined' ? 0 : window.innerHeight
  const left = viewWidth > 0 && point.x + 16 + width > viewWidth ? point.x - 16 - width : point.x + 16
  const top = viewHeight > 0 && point.y + 16 + height > viewHeight ? point.y - 16 - height : point.y + 16
  return { left: Math.max(8, left), top: Math.max(8, top) }
}

/**
 * 横向条形列表：名称 / 条 / token / 占比 / 请求数。
 *
 * 条长按「占组内总量的比例」画（不是按最大值归一化），所以几条加起来就是全部。
 * token 全 0 的日子（只有请求数、没收到 usage 帧）退回按请求数画。
 */
function UsageBars({
  rows,
  t,
}: {
  rows: readonly UsageBarRow[]
  t: CodeArtsPluginCardInjected['t']
}): React.ReactElement | null {
  /** 当前悬停的那一行；卡片浮层只在它上面出现。 */
  const [hovered, setHovered] = useState<string | null>(null)
  const tokenMode = rows.some(row => row.totals.totalTokens > 0)
  const valueOf = (row: UsageBarRow): number =>
    tokenMode ? row.totals.totalTokens : row.totals.requests
  const sum = rows.reduce((total, row) => total + valueOf(row), 0)
  const top = [...rows].sort((a, b) => valueOf(b) - valueOf(a)).slice(0, 5)
  if (top.length === 0) return null
  return (
    <div className={styles.modelChart}>
      {top.map(row => {
        const value = valueOf(row)
        const share = sum > 0 ? (value / sum) * 100 : 0
        const totals = row.totals
        const detail = [
          t('usageRequests', { n: formatCount(totals.requests) }),
          t('usageTokens', {
            prompt: formatTokens(totals.promptTokens),
            completion: formatTokens(totals.completionTokens),
          }),
        ].join(' · ')
        return (
          <div
            key={row.id}
            className={styles.modelRow}
            title={`${row.label} · ${detail}`}
            onMouseEnter={() => setHovered(row.id)}
            onMouseLeave={() => setHovered(prev => (prev === row.id ? null : prev))}
          >
            <span className={styles.modelName}>{row.label}</span>
            <span className={styles.modelTrack}>
              <span
                className={styles.modelFill}
                // 有值但占比极小的项也留 1.5% 的条，否则看起来像没用量。
                style={{ width: `${value > 0 ? Math.max(share, 1.5) : 0}%` }}
              />
            </span>
            <span className={styles.modelTokens}>
              {tokenMode ? formatTokens(value) : formatCount(value)}
            </span>
            <span className={styles.modelShare}>{share.toFixed(1)}%</span>
            <span className={styles.modelRequests}>
              {t('usageRequestCount', { n: formatCount(totals.requests) })}
            </span>

            {hovered === row.id && (
              <div className={styles.usageTip} role="tooltip">
                <UsageTipBody label={row.label} totals={totals} t={t} />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** 一格 token 量在整组里的深浅档：0 是空格，其余按相对最大值分 5 档。 */
function toneOf(volume: number, max: number): string {
  if (volume <= 0 || max <= 0) return 'empty'
  const ratio = volume / max
  if (ratio < 0.15) return 'lv1'
  if (ratio < 0.35) return 'lv2'
  if (ratio < 0.6) return 'lv3'
  if (ratio < 0.85) return 'lv4'
  return 'lv5'
}

/** 「YYYY-MM-DD」是本地日历日，不能丢给 `new Date(string)`（会被当成 UTC）。返回周一=0…周日=6。 */
function weekdayOf(date: string): number {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  return (new Date(year, month - 1, day).getDay() + 6) % 7
}

/**
 * 当月的每日热力图：7 列是周一到周日，格子里的数字是「几号」，底色深浅是那天的 token 量。
 *
 * 画整月而不是「最近 N 天」：日历是熟人界面，缺的格子一眼就知道是「还没到」还是「没用量」；
 * 颜色用 agent-acta 那套绿阶。精确数字（输入 / 缓存 / 命中率 / 条数）全放进悬停提示。
 */
function UsageHeat({
  days,
  t,
}: {
  days: readonly { date: string; totals: CodeArtsWebUsage['today'] }[]
  t: CodeArtsPluginCardInjected['t']
}): React.ReactElement {
  const [hovered, setHovered] = useState<string | null>(null)
  /** 指针离开格子就清掉，卡片跟着指针停在那一次进入的位置。 */
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null)
  const last = days.at(-1)
  const month = last?.date.slice(0, 7) ?? ''
  const inMonth = days.filter(day => day.date.startsWith(month))
  const max = inMonth.reduce((peak, day) => Math.max(peak, day.totals.totalTokens), 0)
  const [year, monthNo] = month.split('-').map(Number) as [number, number]
  const span = month === '' ? [] : Array.from({ length: new Date(year, monthNo, 0).getDate() }, (_, index) => {
    const day = index + 1
    const date = `${month}-${String(day).padStart(2, '0')}`
    const found = inMonth.find(entry => entry.date === date)
    return { date, day, totals: found?.totals, future: last !== undefined && date > last.date }
  })
  // 1 号要落在它自己的星期列上，前面补透明格。
  const offset = month === '' ? 0 : weekdayOf(`${month}-01`)
  const shown = span.find(entry => entry.date === hovered)
  return (
    <>
      <div className={styles.heatLegend}>
        <span>{t('usageHeatLess')}</span>
        {['lv1', 'lv2', 'lv3', 'lv4', 'lv5'].map(tone => (
          <span key={tone} className={styles.heatLegendChip} data-tone={tone} />
        ))}
        <span>{t('usageHeatMore')}</span>
      </div>
      <div className={styles.heatGrid}>
        {t('usageHeatWeekdays').split(' ').map(label => (
          <span key={label} className={styles.heatWeekday}>
            {label}
          </span>
        ))}
        {Array.from({ length: offset }, (_, index) => (
          <span key={`pad-${String(index)}`} className={styles.heatCell} data-tone="pad" />
        ))}
        {span.map(entry => {
          // 未来的日子只留日期；本月里已经过去却没有记录的日子是浅底空格，不参与深浅编码。
          const tone = entry.future
            ? 'out'
            : entry.totals === undefined
              ? 'empty'
              : toneOf(entry.totals.totalTokens, max)
          return (
            <span
              key={entry.date}
              className={styles.heatCell}
              data-tone={tone}
              data-today={entry.date === last?.date ? 'true' : undefined}
              onMouseEnter={entry.totals === undefined ? undefined : event => {
                setHovered(entry.date)
                setPoint({ x: event.clientX, y: event.clientY })
              }}
              onMouseLeave={entry.totals === undefined ? undefined : () => {
                setHovered(null)
              }}
            >
              {entry.day}
            </span>
          )
        })}
      </div>
      {shown?.totals !== undefined && point !== null && (
        <div
          className={styles.usageTip}
          data-float="true"
          role="tooltip"
          style={tipPointStyle(point)}
        >
          <UsageTipBody label={shown.date} totals={shown.totals} t={t} />
        </div>
      )}
      <p className={styles.trendTip}>{t('usageTrendHint')}</p>
    </>
  )
}

/**
 * 今天逐小时：一行 24 格，深浅同样是相对最大值的档位，轴标签每 6 格画一个。
 *
 * 只在有真实小时桶时画 —— 功能上线前的小时没有回填，全画成空格会被误读成「跑了但没用量」。
 */
function UsageHours({
  hours,
  t,
}: {
  hours: readonly { hour: number; totals: CodeArtsWebUsage['today'] }[]
  t: CodeArtsPluginCardInjected['t']
}): React.ReactElement {
  const [hovered, setHovered] = useState<number | null>(null)
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null)
  const max = hours.reduce((peak, hour) => Math.max(peak, hour.totals.totalTokens), 0)
  const shown = hovered === null ? undefined : hours.find(entry => entry.hour === hovered)
  return (
    <>
      <div className={styles.heatHours}>
        {hours.map(entry => (
          <span
            key={entry.hour}
            className={styles.heatHourCell}
            data-tone={toneOf(entry.totals.totalTokens, max)}
            onMouseEnter={event => {
              setHovered(entry.hour)
              setPoint({ x: event.clientX, y: event.clientY })
            }}
            onMouseLeave={() => {
              setHovered(null)
            }}
          />
        ))}
      </div>
      <div className={styles.heatAxis}>
        {hours.map(entry => (
          <span key={entry.hour} className={styles.heatAxisSlot}>
            {entry.hour % 6 === 0 ? entry.hour : ''}
          </span>
        ))}
      </div>
      {shown !== undefined && point !== null && (
        <div
          className={styles.usageTip}
          data-float="true"
          role="tooltip"
          style={tipPointStyle(point)}
        >
          <UsageTipBody
            label={`${String(shown.hour).padStart(2, '0')}:00`}
            totals={shown.totals}
            t={t}
          />
        </div>
      )}
      <p className={styles.trendTip}>{t('usageTrendHint')}</p>
    </>
  )
}

/**
 * 用量区块。
 *
 * 只展示**本机经插件发出**的请求（不等于账号总额度 —— 账号额度见上方积分区块）；
 * 会话槽位是真事实 —— 每账号 3 个并发会话、被占时要等约 52 秒才释放，这也正是
 * 「打断后重新提问要等」的原因。
 */
function UsageSection({
  usage,
  accounts,
  t,
}: {
  usage: CodeArtsWebUsage
  accounts: readonly { id: string; label?: string; userName?: string }[]
  t: CodeArtsPluginCardInjected['t']
}): React.ReactElement {
  const stateLabel: Record<CodeArtsWebUsage['slots'][number]['state'], string> = {
    ok: t('usageStateOk'),
    capped: t('usageStateCapped'),
    cooling: t('usageStateCooling'),
    disabled: t('usageStateDisabled'),
  }
  // 已删账号的当日用量仍会留在账本里，这时只能退回显示 id。
  const nameOf = new Map(
    accounts.map(account => [account.id, account.label?.trim() || account.userName?.trim() || account.id]),
  )
  const accountRows: UsageBarRow[] = Object.entries(usage.byAccountToday).map(([id, totals]) => ({
    id,
    label: nameOf.get(id) ?? id,
    totals,
  }))
  const modelRows: UsageBarRow[] = usage.byModelToday.map(entry => ({
    id: entry.id,
    label: entry.id.split(' · ')[0],
    totals: entry.totals,
  }))
  const today = usage.today
  // 失败率的分母是「进了 shim 的请求」，不是上游收到的请求 —— 排队/换号失败也该算。
  const failures = usage.failuresToday ?? { total: 0, byKind: {} }
  // 「一次都没成功、但一直在失败」也要能看到失败率，不能因为 requests=0 就整段空着。
  const hasUsage = usage.allTime.requests > 0 || today.requests > 0 || failures.total > 0
  const hit = hitPercentOf(today)
  const attempts = today.requests + failures.total
  const failRate = attempts > 0 ? Math.round((failures.total / attempts) * 100) : undefined
  const latency = usage.latencyToday ?? { samples: 0, overflow: false }
  return (
    <div className={styles.section}>
      <div className={styles.sectionHead}>
        <span className={styles.sectionLabel}>{t('usageTitle')}</span>
        <span className={styles.count}>
          {t('usageRange', {
            today: formatCount(today.requests),
            last30: formatCount(usage.last30.requests),
          })}
        </span>
      </div>

      {!hasUsage ? (
        <p className={styles.hint}>{t('usageEmpty')}</p>
      ) : (
        <>
          <p className={styles.statLine}>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatTokens')}</span>
              <span className={styles.statValue}>{formatTokens(today.totalTokens)}</span>
              <span className={styles.statSub}>
                {t('usageStatIn', { n: formatTokens(today.promptTokens) })}
                {/* 思考 token 是输出的子集：不进列里占宽度，挂在这里。 */}
                {(today.reasoningTokens ?? 0) > 0
                  ? ` · ${t('usageStatThinking', { n: formatTokens(today.reasoningTokens ?? 0) })}`
                  : ''}
              </span>
            </span>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatHit')}</span>
              <span className={styles.statValue}>{hit === undefined ? '—' : `${hit}%`}</span>
            </span>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatRequests')}</span>
              <span className={styles.statValue}>{formatCount(today.requests)}</span>
            </span>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatFailures')}</span>
              <span className={styles.statValue}>{failRate === undefined ? '—' : `${failRate}%`}</span>
              <span className={styles.statSub}>
                {t('usageStatFailureCount', { n: formatCount(failures.total) })}
              </span>
            </span>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatLatency')}</span>
              <span className={styles.statValue}>{latencyP95Label(latency)}</span>
              <span className={styles.statSub}>
                {latency.p50 === undefined
                  ? t('usageStatLatencyEmpty')
                  : t('usageStatLatencyDetail', { p50: formatCount(latency.p50), n: formatCount(latency.samples) })}
              </span>
            </span>
          </p>

          {(usage.recentDays ?? []).length > 0 && (
            <>
              <p className={styles.hint}>{t('usageTrendWeek')}</p>
              <UsageHeat days={usage.recentDays ?? []} t={t} />
            </>
          )}
          {(usage.todayByHour ?? []).length > 0 && (
            <>
              <p className={styles.hint}>{t('usageTrendHour')}</p>
              {/* 逐小时是这次才有的口径：启用前的小时没有回填，别画成「跑了但没用量」。 */}
              {(usage.todayByHour ?? []).some(entry => entry.totals.requests > 0) ? (
                <UsageHours hours={usage.todayByHour ?? []} t={t} />
              ) : (
                <p className={styles.trendTip}>{t('usageTrendHourEmpty')}</p>
              )}
            </>
          )}

          {accounts.length > 1 && accountRows.length > 0 && (
            <>
              <p className={styles.hint}>{t('usageByAccount')}</p>
              <UsageBars rows={accountRows} t={t} />
            </>
          )}
          {modelRows.length > 0 && (
            <>
              <p className={styles.hint}>{t('usageByModel')}</p>
              <UsageBars rows={modelRows} t={t} />
            </>
          )}
        </>
      )}

      {usage.slots.length > 0 && (
        <>
          <p className={styles.hint}>{t('usageSlots')}</p>
          {usage.slots.map(slot => (
            <div key={slot.id} className={styles.choiceRow}>
              <span className={styles.name}>{`${slot.active}/${slot.max}`}</span>
              {slot.state === 'ok' ? (
                <Tag tone="success">{stateLabel.ok}</Tag>
              ) : (
                <Tag>{stateLabel[slot.state]}</Tag>
              )}
            </div>
          ))}
        </>
      )}

      <p className={styles.hint}>
        {t('usageNoQuota')}
        {' '}
        <a className={styles.link} href={OFFICIAL_USAGE_URL} target="_blank" rel="noreferrer">
          {OFFICIAL_USAGE_URL}
        </a>
      </p>
    </div>
  )
}

export function CodeArtsPluginCard({ t }: CodeArtsPluginCardInjected): React.ReactElement {
  const [status, setStatus] = useState<LocalStatus | null>(lastStatusSnapshot)
  const [akskAk, setAkskAk] = useState('')
  const [akskSk, setAkskSk] = useState('')
  const [akskSt, setAkskSt] = useState('')
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [loginUrl, setLoginUrl] = useState<string | null>(null)
  const [loginPending, setLoginPending] = useState(false)
  /** 正在进行的是哪个账号的「重新登录」（无则 null）。用来只让那一行的按钮变「登录中」。 */
  const [reloginId, setReloginId] = useState<string | null>(null)
  const [selection, setSelection] = useState<ModelSelectionDoc['selection'] | null>(null)
  const [draft, setDraft] = useState<string[]>([])
  const [savingModels, setSavingModels] = useState(false)
  const [savedModels, setSavedModels] = useState(false)
  const [modelError, setModelError] = useState<string | null>(null)
  /** 正在编辑的窗口值（拖动/输入过程中不提交，松手或失焦才写后端）。 */
  const [windowDrafts, setWindowDrafts] = useState<Record<string, string>>({})
  /** 正在保存窗口的模型 id。 */
  const [windowSaving, setWindowSaving] = useState<string | null>(null)
  const [windowError, setWindowError] = useState<string | null>(null)
  /** 正在编辑的输出上限草稿（issue #15），语义与窗口草稿一致。 */
  const [outputDrafts, setOutputDrafts] = useState<Record<string, string>>({})
  /** 正在保存输出上限的模型 id。 */
  const [outputSaving, setOutputSaving] = useState<string | null>(null)
  /** 弹层展开的模型 id（同一时间只开一个，行内只留一个按钮）。 */
  const [windowOpenFor, setWindowOpenFor] = useState<string | null>(null)
  /** 正在提交窗口值的模型 id（state 更新有延迟，去重用 ref）。 */
  const windowCommitInFlight = useRef<Set<string>>(new Set())
  const outputCommitInFlight = useRef<Set<string>>(new Set())
  const [refreshing, setRefreshing] = useState(false)
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null)
  /** 正在实测的模型 id；同一时间只测一个，避免把上游并发槽位占满。 */
  const [testingId, setTestingId] = useState<string | null>(null)
  /** 逐模型的测试结果（通过/失败 + 原因）。 */
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult>>(() => ({ ...lastTestResults }))
  /** 正在提交 paused/pinned 的账号 id。 */
  const [flagBusy, setFlagBusy] = useState<string | null>(null)
  /** 展开了行尾「⋯」菜单的账号 id（同一时间只开一个）。 */
  const [accountMenuFor, setAccountMenuFor] = useState<string | null>(null)
  const [doctor, setDoctor] = useState<CodeArtsDoctorReport | null>(null)
  const [doctorBusy, setDoctorBusy] = useState(false)
  const [doctorError, setDoctorError] = useState<string | null>(null)
  /** 正在领取的账号 id；批量领取时是 CLAIM_ALL。null 表示没有在飞。 */
  const [claimingId, setClaimingId] = useState<string | null>(null)
  /** 逐账号的领取结果文案。 */
  const [claimResults, setClaimResults] = useState<Record<string, string>>({})
  /** 这次会话里刚领成的账号（快照刷新前先把按钮改成「今日已领」）。 */
  const [claimedIds, setClaimedIds] = useState<Record<string, true>>({})
  const [manualOpen, setManualOpen] = useState(false)
  const [tab, setTab] = useState<CardTab>('accounts')
  const tabIdBase = useId()
  /** 对话底部那一行的两个显隐开关（后端 = 插件 settings 里的两个布尔）。 */
  const [dock, setDock] = useState(() => dockSnapshot().dock)
  const [dockWritable, setDockWritable] = useState(() => dockSnapshot().writable)
  /** 每个账号各自的并发上限（issue #16）：卡片上点一下就能改，改完立即生效。 */
  const [concurrencyDefault, setConcurrencyDefault] = useState(() => concurrencySnapshot().default)
  const [concurrencyCaps, setConcurrencyCaps] = useState(() => concurrencySnapshot().caps)
  const [concurrencyWritable, setConcurrencyWritable] = useState(() => concurrencySnapshot().writable)
  const [concurrencySavingId, setConcurrencySavingId] = useState<string | null>(null)
  const [concurrencyError, setConcurrencyError] = useState<string | null>(null)
  /**
   * 正在保存的开关（按键记录）。
   *
   * 早先是一个共享布尔：点任何一个勾选框都会把**全部**勾选框置灰，POST 回来再恢复 ——
   * 肉眼就是「整个配置页的勾选都在闪」。现在只有被点的那一个在处理中。
   */
  const [dockSavingKeys, setDockSavingKeys] = useState<ReadonlySet<DockKey>>(() => new Set())
  const [dockError, setDockError] = useState<string | null>(null)
  /** 「结束守护进程」按钮在飞，防止连点。 */
  const [keeperStopping, setKeeperStopping] = useState(false)
  /** 结束按钮的结果/失败原因（成功也留一句，让用户知道进程真没了）。 */
  const [keeperNotice, setKeeperNotice] = useState<string | null>(null)
  /**
   * 首次读取状态的三态。为什么要单独记：`status === null` 只说明「还没读到」，
   * 直接按它画就会先闪一下「未登录」，等数据回来再翻成「已登录」—— 看起来像
   * 掉线又自己好了。只有服务端明确回 signed-out 才允许画登录框。
   */
  const [statusPhase, setStatusPhase] = useState<'loading' | 'ready' | 'failed'>(
    lastStatusSnapshot === null ? 'loading' : 'ready',
  )
  const [loadError, setLoadError] = useState<string | null>(null)

  async function refreshDock(): Promise<void> {
    try {
      const res = await fetch('/api/codearts/dock', { headers: { Accept: 'application/json' } })
      if (!res.ok) return
      const data = (await res.json()) as DockDoc
      if (data.dock !== undefined) {
        // 写进共享状态：另一张开着的卡片（设置页 / 侧边栏）会立刻跟着变。
        publishDock({ dock: data.dock })
        setSidebarPanelWanted(data.dock.sidebar === true)
        setSettingsEntryWanted(data.dock.settingsEntry !== false)
      }
      publishDock({ writable: data.writable === true })
    } catch {
      // 老后端没这条路由：保持默认（都显示 / 侧边栏关闭），勾选框置灰，别把整张卡片报成出错。
    }
  }

  async function refreshConcurrency(): Promise<void> {
    try {
      const res = await fetch('/api/codearts/concurrency', { headers: { Accept: 'application/json' } })
      if (!res.ok) return
      const data = (await res.json()) as { default?: number; caps?: Record<string, number>; writable?: boolean }
      publishConcurrency({
        ...(typeof data.default === 'number' ? { default: data.default } : {}),
        ...(typeof data.caps === 'object' && data.caps !== null ? { caps: data.caps } : {}),
        writable: data.writable === true,
      })
    } catch {
      // 老后端没这条路由：保持默认并隐藏调节器，不影响其他功能。
    }
  }

  /**
   * 改某个账号的并发：点一下就写，先按新值渲染、失败再退回去。
   *
   * 不做「攒草稿再保存」——用户点完必须马上看到结果（issue #16 的诉求就是「傻瓜式」）。
   * 写成功后池里这个号的上限立刻生效，其他号不受影响。
   */
  async function saveAccountConcurrency(accountId: string, next: number): Promise<void> {
    const previous = concurrencyCaps
    const before = previous[accountId]
    if (before === next || concurrencySavingId !== null) return
    setConcurrencyCaps({ ...previous, [accountId]: next })
    setConcurrencySavingId(accountId)
    setConcurrencyError(null)
    try {
      const res = await fetch('/api/codearts/concurrency', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id: accountId, value: next }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        default?: number
        caps?: Record<string, number>
        error?: string
      }
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
      publishConcurrency({
        ...(typeof data.default === 'number' ? { default: data.default } : {}),
        ...(typeof data.caps === 'object' && data.caps !== null ? { caps: { ...data.caps } } : {}),
        writable: true,
      })
      // 「用量」页的会话槽位分母取自 `/status`（池里的上限），卡片本身不轮询它 ——
      // 不在这里顺手改掉，就要等到下一次刷新才看到 0/3，用户会以为没生效。
      setStatus(current => {
        if (current?.usage === undefined) return current
        return {
          ...current,
          usage: {
            ...current.usage,
            slots: current.usage.slots.map(slot => (slot.id === accountId ? { ...slot, max: next } : slot)),
          },
        }
      })
    } catch (error: unknown) {
      setConcurrencyCaps(previous)
      setConcurrencyError(error instanceof Error ? error.message : String(error))
    } finally {
      setConcurrencySavingId(null)
    }
  }

  /**
   * 改一个开关：先按新值渲染，写失败再退回去。
   *
   * 这里不像模型勾选那样攒草稿再点保存 —— 只有几个布尔，攒草稿反而让用户猜
   * 「我刚才那一下到底生效没有」。
   */
  async function toggleDock(key: DockKey, on: boolean): Promise<void> {
    const previous = dock
    setDock({ ...dock, [key]: on })
    setDockSavingKeys(current => new Set(current).add(key))
    setDockError(null)
    // 侧边栏开关要立刻反映到导航行上，不等 POST 回来（乐观更新，失败再退回去）。
    // 设置左侧入口不能这么做：一改就要把承载本卡片的设置页整段拆掉（组件卸载），
    // POST 失败时连错误提示都没机会画出来 —— 表现为「闪一下又变回勾选」。
    if (key === 'sidebar') setSidebarPanelWanted(on)
    try {
      const res = await fetch('/api/codearts/dock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ [key]: on }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`)
      }
      const data = (await res.json()) as DockDoc
      if (data.dock !== undefined) {
        // 成功后写共享状态：别的卡片实例（设置页 / 侧边栏）立刻同步。
        publishDock({ dock: data.dock })
        setSidebarPanelWanted(data.dock.sidebar === true)
        setSettingsEntryWanted(data.dock.settingsEntry !== false)
      }
    } catch (error: unknown) {
      setDock(previous)
      if (key === 'sidebar') setSidebarPanelWanted(previous.sidebar)
      setDockError(error instanceof Error ? error.message : String(error))
    } finally {
      setDockSavingKeys(current => {
        if (!current.has(key)) return current
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }

  /**
   * 结束守护进程。
   *
   * 服务端在kill之后**顺手把开关写成 false**（见 web-status.ts 的 keeperStopHandler）：
   * 只杀进程不改开关会留下「开关开着却没进程」的矛盾状态，插件下次启动还会把它拉起来。
   * 这里拿响应里的 `dock` 直接覆盖本地状态，不等下一轮 refreshDock —— 否则按钮点完
   * 界面上开关还亮着，用户会以为没生效。
   */
  async function stopKeeper(): Promise<void> {
    setKeeperStopping(true)
    setKeeperNotice(null)
    try {
      const res = await fetch('/api/codearts/keeper/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
      })
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        reason?: string
        dock?: DockDoc['dock']
        error?: string
      }
      if (data.dock !== undefined) publishDock({ dock: data.dock })
      if (!res.ok || data.ok === false) {
        setKeeperNotice(t('displayKeeperStopFailed', { message: data.reason ?? data.error ?? `HTTP ${res.status}` }))
      } else {
        setKeeperNotice(t('displayKeeperStopped'))
      }
    } catch (error: unknown) {
      setKeeperNotice(t('displayKeeperStopFailed', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setKeeperStopping(false)
      // 无论成败都再读一次真相：状态页可能已经因为「进程没了」把开关关了。
      await Promise.all([refreshDock(), refresh()])
    }
  }

  /**
   * 领每日签到积分。给 id 就只领那个号，不给就逐个号都领一遍。
   *
   * 除了这一次刚领成，「今天已领」都来自上游的福利活动状态（积分快照里的 welfare），
   * 所以刷新、重开窗口都不会把按钮说错。领完不记日期：去重在上游按天做。
   */
  async function claim(accountId?: string): Promise<void> {
    const ids = accountId === undefined
      ? (status?.accounts ?? []).map(account => account.id)
      : [accountId]
    setClaimingId(accountId ?? CLAIM_ALL)
    try {
      const res = await fetch('/api/codearts/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(accountId === undefined ? {} : { id: accountId }),
      })
      const data = (await res.json().catch(() => null)) as ClaimResponse | null
      const messages = claimMessagesOf(data, ids, t)
      if (Object.keys(messages).length > 0) {
        setClaimResults(prev => ({ ...prev, ...messages }))
      }
      const won = data?.results !== undefined && data.results.length > 0
        ? data.results.filter(result => result.claimed === true && result.id !== undefined)
        : data?.claimed === true
          ? ids.map(id => ({ id }))
          : []
      if (won.length > 0) {
        setClaimedIds(prev => {
          const next = { ...prev }
          for (const result of won) next[result.id!] = true
          return next
        })
        await refresh()
      }
    } catch (error: unknown) {
      const message = t('claimFailed', {
        message: error instanceof Error ? error.message : String(error),
      })
      setClaimResults(prev => {
        const next = { ...prev }
        for (const id of ids) next[id] = message
        return next
      })
    } finally {
      setClaimingId(null)
    }
  }

  async function refresh(): Promise<void> {
    try {
      const res = await fetch('/api/codearts/status', { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as LocalStatus
      lastStatusSnapshot = data
      setStatus(data)
      setLoadError(null)
      setStatusPhase('ready')
    } catch (error: unknown) {
      // 拉不到 ≠ 没登录。首次失败停在「重试」页，已经读到过数据就静默保留旧值。
      setLoadError(error instanceof Error ? error.message : String(error))
      setStatusPhase(phase => (phase === 'ready' ? 'ready' : 'failed'))
    }
  }

  async function refreshSelection(): Promise<void> {
    try {
      const res = await fetch('/api/codearts/enabled-models', { headers: { Accept: 'application/json' } })
      const data = (await res.json()) as ModelSelectionDoc
      setSelection(data.selection)
      setDraft(data.selection.choices.filter(c => c.enabled).map(c => c.id))
      setSavedModels(true)
    } catch {
      setSelection(null)
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  useEffect(() => {
    void refreshSelection()
  }, [])

  useEffect(() => {
    void refreshDock()
    void refreshConcurrency()
  }, [])

  // 共享状态变了（另一张卡片改了开关）就跟着刷新，别一直显示旧快照。
  useEffect(() => subscribeDock(() => {
    setDock(dockSnapshot().dock)
    setDockWritable(dockSnapshot().writable)
  }), [])

  useEffect(() => subscribeConcurrency(() => {
    const snap = concurrencySnapshot()
    setConcurrencyDefault(snap.default)
    setConcurrencyCaps(snap.caps)
    setConcurrencyWritable(snap.writable)
  }), [])

  useEffect(() => {
    if (status?.status === 'signed-in') void refreshSelection()
  }, [status?.status])

  // 窗口弹层：点别处、按 Esc 收起。用 closest 查锚点，避免给每一行挂 ref。
  // 用 click 而不是 mousedown —— 先让浏览器把焦点挪走再收起，输入框里的草稿不会丢。
  // 监听器闭包拿的是注册那一刻的草稿快照，所以两处草稿（窗口/输出）都必须进依赖：
  // 第一版只依赖窗口草稿，清空输出后点外面收起，提交的是不含输出值的旧快照（#15）。
  useEffect(() => {
    if (windowOpenFor === null) return
    function onPointerDown(event: MouseEvent): void {
      const target = event.target
      if (target instanceof Element && target.closest('[data-window-anchor]') !== null) return
      closeWindow()
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closeWindow()
      }
    }
    document.addEventListener('click', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [windowOpenFor, windowDrafts, outputDrafts, selection])

  // 账号行尾「⋯」菜单：点别处、按 Esc 收起（与窗口弹层同一套做法）。
  useEffect(() => {
    if (accountMenuFor === null) return
    function onPointerDown(event: MouseEvent): void {
      const target = event.target
      if (target instanceof Element && target.closest('[data-account-menu]') !== null) return
      setAccountMenuFor(null)
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setAccountMenuFor(null)
      }
    }
    document.addEventListener('click', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [accountMenuFor])

  async function saveAksk(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    setBusy(true)
    setMsg(null)
    try {
      const res = await fetch('/api/codearts/aksk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accessKeyId: akskAk.trim(),
          secretAccessKey: akskSk.trim(),
          ...(akskSt.trim() === '' ? {} : { securityToken: akskSt.trim() }),
          ...(label.trim() === '' ? {} : { label: label.trim() }),
        }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        setMsg(data.error ?? `HTTP ${res.status}`)
      } else {
        setAkskAk('')
        setAkskSk('')
        setAkskSt('')
        setLabel('')
        await refresh()
      }
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function clearAksk(): Promise<void> {
    setBusy(true)
    setMsg(null)
    try {
      await deleteCodeArtsCredential('/api/codearts/aksk')
      await refresh()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function clearToken(): Promise<void> {
    setBusy(true)
    setMsg(null)
    try {
      await deleteCodeArtsCredential('/api/codearts/token')
      await refresh()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function removeAccount(id: string): Promise<void> {
    setBusy(true)
    setMsg(null)
    try {
      await deleteCodeArtsCredential(`/api/codearts/accounts?id=${encodeURIComponent(id)}`)
      await refresh()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /**
   * 改一个账号的 paused/pinned 标记。
   *
   * 暂停 ≠ 删除：凭证还在，只是不参与轮转（比如这个号今天额度用完了，但明天还要用）。
   * 置顶改变的是 pick() 的优先级，不是顺序本身 —— 取消置顶就回到「最久未用优先」。
   */
  async function setAccountFlag(id: string, patch: { paused?: boolean; pinned?: boolean }): Promise<void> {
    setFlagBusy(id)
    setMsg(null)
    try {
      const res = await fetch('/api/codearts/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id, ...patch }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`)
      }
      await refresh()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setFlagBusy(null)
    }
  }

  /** 点「体检」拉一次本机报告；只读，不改任何状态。 */
  async function runDoctor(): Promise<void> {
    setDoctorBusy(true)
    setDoctorError(null)
    try {
      const res = await fetch('/api/codearts/doctor', { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setDoctor((await res.json()) as CodeArtsDoctorReport)
    } catch (err) {
      setDoctorError(err instanceof Error ? err.message : String(err))
    } finally {
      setDoctorBusy(false)
    }
  }

  // 服务端把「空数组」当作「不加限制 = 全部可用」，所以全选时回写空数组。
  const all = selection?.choices.length ?? 0
  const blockedCount = selection?.choices.filter(c => c.blocked === true).length ?? 0
  const wire = draft.length === all ? [] : draft
  const savedIds = selection?.choices.filter(c => c.enabled).map(c => c.id) ?? []
  const dirty = savedIds.length !== draft.length || savedIds.some(id => !draft.includes(id))

  function setModel(id: string, on: boolean): void {
    setSavedModels(false)
    setModelError(null)
    setDraft(current => (on ? [...current, id] : current.filter(e => e !== id)))
  }

  async function saveModels(): Promise<void> {
    setSavingModels(true)
    setModelError(null)
    try {
      const res = await fetch('/api/codearts/enabled-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ enabledModels: wire }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error ?? `HTTP ${res.status}`)
      }
      const data = (await res.json()) as ModelSelectionDoc
      setSelection(data.selection)
      setDraft(data.selection.choices.filter(c => c.enabled).map(c => c.id))
      setSavedModels(true)
    } catch (err) {
      setModelError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingModels(false)
    }
  }

  /** 输入框里该显示的窗口值：编辑中优先显示草稿，否则显示服务端生效值。 */
  function windowValueText(choice: ModelChoice): string {
    const draft = windowDrafts[choice.id]
    if (draft !== undefined) return draft
    const value = choice.contextWindowOverride ?? choice.contextWindow
    return value === undefined ? '' : String(value)
  }

  function windowNumberValue(choice: ModelChoice): number | undefined {
    const parsed = Number(windowValueText(choice))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }

  function setWindowDraft(id: string, value: string): void {
    setWindowDrafts(current => ({ ...current, [id]: value }))
  }

  function clearWindowDraft(id: string): void {
    setWindowDrafts(current => {
      if (!(id in current)) return current
      const next = { ...current }
      delete next[id]
      return next
    })
  }

  /** 输出上限输入框里该显示的值：编辑中优先显示草稿，否则显示服务端生效值。 */
  function outputValueText(choice: ModelChoice): string {
    const draft = outputDrafts[choice.id]
    if (draft !== undefined) return draft
    return String(choice.maxTokensOverride ?? choice.maxTokens ?? '')
  }

  function outputNumberValue(choice: ModelChoice): number | undefined {
    const parsed = Number(outputValueText(choice))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }

  function setOutputDraft(id: string, value: string): void {
    setOutputDrafts(current => ({ ...current, [id]: value }))
  }

  function clearOutputDraft(id: string): void {
    setOutputDrafts(current => {
      if (!(id in current)) return current
      const next = { ...current }
      delete next[id]
      return next
    })
  }

  /**
   * 提交一个模型的输出上限（滑块松手、回车、收起弹层都走这里）。
   *
   * 与窗口同一套规则：空值 / 非法值 / 填回上游声明值 = 删除覆盖（issue #15）。
   */
  async function commitOutput(choice: ModelChoice, raw: string): Promise<void> {
    if (outputCommitInFlight.current.has(choice.id)) return
    const base = choice.maxTokensDiscovered ?? choice.maxTokens
    const text = raw.trim()
    let target: number | null = null
    if (text !== '') {
      const parsed = Math.floor(Number(text))
      if (!Number.isFinite(parsed) || parsed <= 0) {
        clearOutputDraft(choice.id)
        return
      }
      target = base !== undefined && parsed === base ? null : parsed
    }
    const before = choice.maxTokensOverride ?? null
    if (target === before) {
      clearOutputDraft(choice.id)
      return
    }
    outputCommitInFlight.current.add(choice.id)
    setOutputSaving(choice.id)
    setWindowError(null)
    try {
      const res = await fetch('/api/codearts/max-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id: choice.id, tokens: target }),
      })
      const data = (await res.json().catch(() => null)) as (ModelSelectionDoc & { error?: string }) | null
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`)
      if (data !== null && data.selection !== undefined) setSelection(data.selection)
    } catch (err) {
      setWindowError(err instanceof Error ? err.message : String(err))
    } finally {
      clearOutputDraft(choice.id)
      outputCommitInFlight.current.delete(choice.id)
      setOutputSaving(null)
    }
  }

  /**
   * 提交一个模型的窗口值（滑块松手、回车、收起弹层都走这里）。
   *
   * 空值 / 非法值 / 填回上游标称值 = 删除覆盖。这样不需要额外的「重置」按钮 ——
   * 清空就是重置，和 Qoder 那种「跟随默认」是一个意思，只是少一次点击。
   */
  async function commitWindow(choice: ModelChoice, raw: string): Promise<void> {
    // 同一次改动可能被「滑块松手」和「收起弹层」两条路径先后触发，别重复打后端。
    if (windowCommitInFlight.current.has(choice.id)) return
    const base = choice.contextWindowDiscovered ?? choice.contextWindow
    const text = raw.trim()
    let target: number | null = null
    if (text !== '') {
      const parsed = Math.floor(Number(text))
      if (!Number.isFinite(parsed) || parsed <= 0) {
        clearWindowDraft(choice.id)
        return
      }
      target = base !== undefined && parsed === base ? null : parsed
    }
    const before = choice.contextWindowOverride ?? null
    if (target === before) {
      clearWindowDraft(choice.id)
      return
    }
    windowCommitInFlight.current.add(choice.id)
    setWindowSaving(choice.id)
    setWindowError(null)
    try {
      const res = await fetch('/api/codearts/context-window', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id: choice.id, window: target }),
      })
      const data = (await res.json().catch(() => null)) as (ModelSelectionDoc & { error?: string }) | null
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`)
      if (data !== null && data.selection !== undefined) setSelection(data.selection)
    } catch (err) {
      setWindowError(err instanceof Error ? err.message : String(err))
    } finally {
      // 无论成败都丢草稿：失败要退回服务端值，成功则服务端值已经是新的。
      clearWindowDraft(choice.id)
      windowCommitInFlight.current.delete(choice.id)
      setWindowSaving(null)
    }
  }

  /**
   * 收起弹层；输入框里还有没提交的草稿就先提交。
   *
   * 不靠输入框 onBlur 提交：点外面收起时输入框会被卸载，blur 未必来得及触发，
   * 用户刚敲的数字就白丢了。收起是唯一的「提交时机」，逻辑放一处就不会漏。
   */
  function closeWindow(): void {
    const id = windowOpenFor
    setWindowOpenFor(null)
    if (id === null) return
    const choice = (selection?.choices ?? []).find(entry => entry.id === id)
    if (choice === undefined) return
    const draft = windowDrafts[id]
    if (draft !== undefined) void commitWindow(choice, draft)
    const outputDraft = outputDrafts[id]
    if (outputDraft !== undefined) void commitOutput(choice, outputDraft)
  }

  /**
   * 实测某个模型现在能不能调用。
   *
   * 上游的清单会列出调不动的模型（81003.401），刷新救不了；只有真发一次最小请求
   * 才知道。测试成功会清掉后端记的「异常」标记，所以结束后重拉一次 selection。
   */
  function recordTest(id: string, result: ModelTestResult): void {
    // 模块级缓存与组件 state 同步写：切换页签/重开卡片时不至于把结果丢掉。
    lastTestResults[id] = result
    setTestResults(current => ({ ...current, [id]: result }))
  }

  async function testModel(id: string): Promise<void> {
    setTestingId(id)
    delete lastTestResults[id]
    setTestResults(current => {
      const next = { ...current }
      delete next[id]
      return next
    })
    try {
      const res = await fetch('/api/codearts/test-model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id }),
      })
      const data = (await res.json().catch(() => null)) as { ok?: boolean; message?: string; ms?: number } | null
      if (!res.ok) throw new Error(data?.message ?? `HTTP ${res.status}`)
      recordTest(id, { ok: data?.ok === true, message: data?.message ?? '', ms: data?.ms })
      await refreshSelection()
    } catch (err) {
      recordTest(id, { ok: false, message: err instanceof Error ? err.message : String(err) })
    } finally {
      setTestingId(null)
    }
  }

  /**
   * 手动重拉一次模型目录。
   *
   * 存在的理由：限时福利名单会轮换（模型被移出、被转正），后台每小时才拉一次，
   * 干等或重启都不是办法。顺带清掉「福利今日不可用」标记 —— 活动回来时这是唯一
   * 不用等第二天的出口。
   */
  async function refreshCatalog(): Promise<void> {
    setRefreshing(true)
    setRefreshMsg(null)
    try {
      const res = await fetch('/api/codearts/refresh-models', { method: 'POST' })
      const data = (await res.json().catch(() => null)) as RefreshModelsResponse | null
      if (!res.ok) throw new Error(data?.message ?? `HTTP ${res.status}`)
      if (data?.selection !== undefined) {
        setSelection(data.selection)
        setDraft(data.selection.choices.filter(c => c.enabled).map(c => c.id))
        setSavedModels(true)
      }
      setRefreshMsg(
        data?.refreshed === false
          ? t('refreshStale', { n: data.models ?? 0 })
          : t('refreshed', { n: data?.models ?? 0, benefit: data?.benefit ?? 0 }),
      )
    } catch (err) {
      setRefreshMsg(t('refreshFailed', {
        message: err instanceof Error ? err.message : String(err),
      }))
    } finally {
      setRefreshing(false)
    }
  }

  /**
   * 开始一次浏览器登录。
   *
   * 不带 `targetId` 是「添加账号」；带 `targetId` 是「重新登录这个账号」——
   * 服务端会把新凭证写回原条目（保留顺序与备注），而不是又长出一条。
   */
  async function startOAuthLogin(targetId?: string): Promise<void> {
    setBusy(true)
    setMsg(null)
    setLoginPending(true)
    if (targetId !== undefined) setReloginId(targetId)
    const finish = (): void => {
      setLoginUrl(null)
      setLoginPending(false)
      setReloginId(null)
    }
    try {
      const query = targetId === undefined ? '' : `?account=${encodeURIComponent(targetId)}`
      const res = await fetch(`/api/codearts/login${query}`, { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || typeof data.url !== 'string') {
        setMsg(data.error ?? `HTTP ${res.status}`)
        finish()
        return
      }
      setLoginUrl(data.url)
      // 打开浏览器让用户登录
      if (typeof window !== 'undefined') window.open(data.url, '_blank')
      // 轮询登录结果
      const poll = async (): Promise<void> => {
        const r = await fetch(`/api/codearts/login/status?url=${encodeURIComponent(data.url)}`, {
          headers: { Accept: 'application/json' },
        })
        const st = await r.json().catch(() => ({ status: 'pending' })) as {
          status?: string
          replaced?: boolean
          conflict?: boolean
        }
        if (st.status === 'done') {
          finish()
          // 点了「重新登录」却登了另一个号：已作为新账号添加，原账号没动。
          if (st.conflict === true) setMsg(t('reloginOtherAccount'))
          await refresh()
          return
        }
        if (st.status === 'error') {
          finish()
          setMsg(t('loginFailed'))
          return
        }
        // 服务端已经不认识这个会话：登录完成/超时/插件重载都会走到这。继续空转
        // 按钮就会永远停在「登录中」——把 idle 也当终止态，刷新一次让卡片反映
        // 真实结果（加上就是多一个账号，没加上就是没变）。
        if (st.status === 'idle') {
          finish()
          await refresh()
          return
        }
        setTimeout(() => void poll(), 1500)
      }
      void poll()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
      finish()
    } finally {
      setBusy(false)
    }
  }

  const signedIn = status?.status === 'signed-in'
  const expired = status?.status === 'expired'
  /** 首次数据还没回来：标题栏说「加载中」，正文放骨架，别画登录框。 */
  const loading = statusPhase === 'loading'
  /** 连状态都读不到（服务没起 / 路由 404）：给错误和重试，不要假装没登录。 */
  const failed = statusPhase === 'failed' && status === null
  const accounts = status?.accounts ?? []
  const accountName = (account: { label?: string; userName?: string; id: string }): string =>
    account.label?.trim() || account.userName?.trim() || account.id
  /**
   * 每个账号的「获取时间 + 过期状态」。同一账号重复登录可能留下多条记录（上游不给
   * 稳定身份时的妥协），把时间摆出来用户才能一眼认出哪条是旧的、放心删。
   */
  const accountMeta = (account: { storedAt?: number; expiration?: string }): string => {
    const parts: string[] = []
    const stored = formatStored(account.storedAt)
    if (stored !== '') parts.push(t('accountStored', { time: stored }))
    const exp = typeof account.expiration === 'string' ? Date.parse(account.expiration) : NaN
    if (Number.isFinite(exp)) {
      parts.push(exp <= Date.now()
        ? t('accountExpired', { time: formatStored(exp) })
        : t('accountExpires', { time: formatStored(exp) }))
    }
    return parts.join(' · ')
  }
  const dotState: StateDotState = !loading && signedIn ? 'done' : !loading && expired ? 'warning' : 'idle'
  const statusText = loading
    ? t('statusLoading')
    : failed
      ? t('statusUnavailable')
      : signedIn ? t('statusSignedIn') : expired ? t('statusExpired') : t('statusSignedOut')
  /** 读不到状态时别在下面写「去登录」—— 用户可能已经登录了，只是接口没起来。 */
  const descText = loading ? t('descLoading') : failed ? null : signedIn ? t('descSignedIn') : t('descSignedOut')
  const storedTime = formatStored(status?.storedAt)
  const storedLabel = status?.label?.trim() ?? ''
  const meta = !signedIn || storedTime === ''
    ? ''
    : storedLabel === ''
      ? t('storedMetaNoLabel', { time: storedTime })
      : t('storedMeta', { label: storedLabel, time: storedTime })

  const tabId = (value: CardTab): string => `${tabIdBase}-tab-${value}`
  const panelId = (value: CardTab): string => `${tabIdBase}-panel-${value}`
  const creditEntries = new Map((status?.creditsByAccount ?? []).map(entry => [entry.id, entry]))
  /** 某账号的积分：新后端按 id 给；老后端只有全局快照，单账号时退回它。 */
  const creditFor = (id: string): { credits?: CodeArtsCreditSnapshot; creditsError?: string } | undefined => {
    const entry = creditEntries.get(id)
    if (entry !== undefined) return entry
    if (creditEntries.size === 0 && accounts.length === 1) {
      if (status?.credits === undefined && status?.creditsError === undefined) return undefined
      return { credits: status?.credits, creditsError: status?.creditsError }
    }
    return undefined
  }
  const usageAvailable = status?.usage !== undefined
  const tabItems: Record<CardTab, SegmentedTab<CardTab>> = {
    accounts: {
      value: 'accounts',
      label: t('tabAccounts', { n: accounts.length }),
      id: tabId('accounts'),
      panelId: panelId('accounts'),
    },
    models: {
      value: 'models',
      label: t('tabModels', { n: draft.length, total: all }),
      id: tabId('models'),
      panelId: panelId('models'),
    },
    usage: {
      value: 'usage',
      label: t('tabUsage'),
      id: tabId('usage'),
      panelId: panelId('usage'),
    },
    display: {
      value: 'display',
      label: t('tabDisplay'),
      id: tabId('display'),
      panelId: panelId('display'),
    },
  }
  // 登录中至少有账号、模型和显示三页；用量没数据时整页不出现，别给空 Tab。
  const tabs: [SegmentedTab<CardTab>, ...SegmentedTab<CardTab>[]] = [
    tabItems.accounts,
    tabItems.models,
    ...(usageAvailable ? [tabItems.usage] : []),
    tabItems.display,
  ]
  // 数据变化（比如积分改为不可用）可能让当前页消失，退回答账号页。
  const activeTab: CardTab = tabs.some(item => item.value === tab) ? tab : 'accounts'

  return (
    <div className={styles.card}>
      <div className={styles.header}>
        <div className={styles.headText}>
          <span className={styles.nameRow}>
            <span className={styles.name}>{t('cardTitle')}</span>
            <span className={styles.version}>v{CODEARTS_VERSION}</span>
          </span>
          <span className={styles.statusLine}>
            <StateDot state={dotState} />
            {statusText}
          </span>
          {meta !== '' && <span className={styles.meta}>{meta}</span>}
          {descText !== null && <span className={styles.desc}>{descText}</span>}
        </div>
        <div className={styles.headerAside}>
          <a
            className={styles.repoLink}
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noreferrer"
            title={GITHUB_REPO_URL}
          >
            <GitHubGlyph />
            {t('repoStar')}
            <StarGlyph />
          </a>
          <Button variant="outline" size="sm" disabled={busy || loading} onClick={() => void refresh()}>
            {t('refresh')}
          </Button>
        </div>
      </div>

      <div className={styles.body}>
        {status?.piAiError !== undefined && <p className={styles.error}>{status.piAiError}</p>}
        {failed ? (
          <div className={styles.section}>
            <p className={styles.error}>{t('loadFailed', { message: loadError ?? '' })}</p>
            <div className={styles.actions}>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void refresh()}>
                {t('retry')}
              </Button>
            </div>
          </div>
        ) : loading ? (
          <div className={styles.skeleton} aria-busy="true" aria-label={t('statusLoading')}>
            <span className={styles.skeletonRow} />
            <span className={styles.skeletonRow} />
            <span className={styles.skeletonRow} />
          </div>
        ) : signedIn ? (
          <>
            <SegmentedTabs
              size="sm"
              className={styles.tabs}
              items={tabs}
              value={activeTab}
              onChange={setTab}
              label={t('tabsLabel')}
            />

            <TabPanel
              id={panelId('accounts')}
              labelledBy={tabId('accounts')}
              active={activeTab === 'accounts'}
            >
              <div className={styles.section}>
                <div className={`${styles.listHead} ${styles.listHeadEnd}`}>
                  <span className={styles.listOps}>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-expanded={manualOpen}
                      disabled={busy}
                      onClick={() => setManualOpen(open => !open)}
                    >
                      {t('akskToolbarAdd')}
                    </Button>
                    <Button variant="primary" size="sm" disabled={busy || loginPending} onClick={() => void startOAuthLogin()}>
                      {loginPending ? t('signingIn') : t('addAccount')}
                    </Button>
                  </span>
                </div>

                {status?.authMode === 'aksk' && status.aksk?.active === true && (
                  <p className={styles.hint}>{t('akskActiveHint')}</p>
                )}
                {(status?.authMode === 'oauth' || status?.authMode === 'mixed')
                  && status.aksk?.configured === true
                  && status.aksk.active === true
                  && (
                  <p className={styles.hint}>
                    {t('akskInactiveHint', { ak: status.aksk.accessKeyIdMasked ?? '****' })}
                    {' '}
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => void clearAksk()}>
                      {t('akskClear')}
                    </Button>
                  </p>
                )}

                {loginUrl !== null && (
                  <p className={styles.hint}>
                    {t('openManually')}
                    {' '}
                    <a className={styles.link} href={loginUrl} target="_blank" rel="noreferrer">{loginUrl}</a>
                  </p>
                )}
                {loginUrl !== null && loginPending && (
                  <div className={styles.manualForm}>
                    <CallbackPasteForm key={loginUrl} t={t} sessionUrl={loginUrl} />
                  </div>
                )}
                {manualOpen && (
                  <div className={styles.manualForm}>
                    <AkskForm
                      t={t}
                      accessKeyId={akskAk}
                      secretAccessKey={akskSk}
                      securityToken={akskSt}
                      label={label}
                      busy={busy}
                      onAccessKeyId={setAkskAk}
                      onSecretAccessKey={setAkskSk}
                      onSecurityToken={setAkskSt}
                      onLabel={setLabel}
                      onSubmit={(e) => void saveAksk(e)}
                    />
                  </div>
                )}

                {/* 每个账号卡片始终展示完整额度与操作信息。 */}
                <div className={styles.accList}>
                  {accounts.map((account, accountIndex) => {
                    const isAkskAccount = account.id === 'aksk'
                    const accountLine = accountMeta(account)
                    const credit = creditFor(account.id)
                    const accountCap = concurrencyCaps[account.id] ?? concurrencyDefault
                    const snapshot = credit?.credits
                    const c = snapshot?.credits
                    const claimedToday = claimedIds[account.id] === true || snapshot?.welfare?.claimedToday === true
                    const claimAmount = snapshot?.welfare?.amount ?? 0
                    const expiring = c?.total.expiring ?? 0
                    const usedRatio = c !== undefined && c.total.total > 0
                      ? Math.min(100, Math.max(0, (c.total.used / c.total.total) * 100))
                      : 0
                    const updated = formatClock(c?.fetchedAt)
                    return (
                      <div key={account.id} className={styles.accItem}>
                        <div className={styles.accLine}>
                          <span className={styles.avatar} data-tone={accountIndex % 4} aria-hidden="true">
                            {Array.from(accountName(account))[0] ?? '*'}
                          </span>
                          <div className={styles.accWho}>
                            <span className={styles.accountNameRow}>
                              <span className={styles.accountName}>{accountName(account)}</span>
                              {isAkskAccount && <Tag tone="success">{t('akskTag')}</Tag>}
                              {account.paused && <Tag>{t('accountPaused')}</Tag>}
                              {account.pinned && <Tag tone="success">{t('accountPinned')}</Tag>}
                              {account.stale && <Tag>{t('accountNeedsSignIn')}</Tag>}
                              {!account.signable && <Tag>{t('accountNoKey')}</Tag>}
                            </span>
                            {c !== undefined && (
                              <span className={styles.accountTags}>
                                {c !== undefined && <Tag tone="outline">{c.planName}</Tag>}
                                {c?.agentTeamTrial !== undefined && c.agentTeamTrial.trialDaysLeft !== null && (
                                  <Tag tone={c.agentTeamTrial.enabled ? 'info' : 'outline'}>
                                    {t('creditsAgentTeamTrial', {
                                      left: c.agentTeamTrial.trialDaysLeft,
                                      total: c.agentTeamTrial.trialDays,
                                    })}
                                  </Tag>
                                )}
                              </span>
                            )}
                          </div>
                          <span className={styles.accountToggle} title={t('accountEnabled')}>
                            <Switch
                              className={styles.accountSwitch}
                              checked={!account.paused}
                              disabled={busy || loginPending || flagBusy === account.id}
                              label={`${accountName(account)} ${t('accountEnabled')}`}
                              onChange={next => void setAccountFlag(account.id, { paused: !next })}
                            />
                          </span>
                        </div>
                        <div className={styles.accDetail}>
                          <div className={styles.accDetailPad}>
                          {credit !== undefined && (
                            <div className={styles.quotaBlock}>
                              <div className={styles.quotaRow}>
                                <span className={styles.quotaMain}>
                                  <strong className={styles.quotaValue}>
                                    {c !== undefined ? formatCredits(c.total.remain) : '—'}
                                  </strong>
                                  {c !== undefined && (
                                    <span className={styles.quotaLabel}>
                                      {t('creditsTotal', { total: formatCredits(c.total.total) })}
                                      {' · '}{t('creditsUsed', { used: formatCredits(c.total.used) })}
                                    </span>
                                  )}
                                </span>
                                {expiring > 0 && (
                                  <span className={styles.expireBadge}>
                                    {t('creditsExpiringLabel')} {formatCredits(expiring)}
                                  </span>
                                )}
                              </div>
                              {c !== undefined && <span className={styles.quotaProgress} aria-label={`${formatCredits(c.total.used)} / ${formatCredits(c.total.total)}`}>
                                <span style={{ width: `${usedRatio}%` }} />
                              </span>}
                              <div className={styles.quotaMeta}>
                                {c?.periodEnd !== undefined && <span>{t('creditsReset', { date: c.periodEnd })}</span>}
                                {updated !== '' && <span>{t('creditsUpdated', { time: updated })}</span>}
                              </div>
                            </div>
                          )}
                          <div className={styles.kv}>
                            <span>
                              {t('accountToday', {
                                n: formatCount(status?.usage?.byAccountToday[account.id]?.requests ?? 0),
                                failed: formatCount(status?.usage?.failuresByAccountToday?.[account.id] ?? 0),
                              })}
                            </span>
                            {/*
                              这个号自己的并发上限（issue #16）：上游槽位按账号算，
                              点一下立即写配置并生效，只影响这个号。
                            */}
                            {concurrencyWritable && (
                              <span className={styles.accountConcurrencyInline}>
                                <span className={styles.accountConcurrencyLabel}>
                                  {t('concurrencyLabel')}
                                </span>
                                <Tooltip label={t('concurrencyHint')} side="top" portal maxWidth={280}>
                                  <span className={styles.concurrencyTip} tabIndex={0}>?</span>
                                </Tooltip>
                                <span
                                  className={styles.concurrencyStepper}
                                  role="group"
                                  aria-label={`${accountName(account)} ${t('concurrencyLabel')}`}
                                >
                                  <button
                                    type="button"
                                    className={styles.concurrencyButton}
                                    aria-label={t('concurrencyLess')}
                                    disabled={concurrencySavingId !== null || accountCap <= 1}
                                    onClick={() => void saveAccountConcurrency(account.id, accountCap - 1)}
                                  >
                                    −
                                  </button>
                                  <span className={styles.concurrencyValue} aria-live="polite">{accountCap}</span>
                                  <button
                                    type="button"
                                    className={styles.concurrencyButton}
                                    aria-label={t('concurrencyMore')}
                                    disabled={concurrencySavingId !== null || accountCap >= MAX_CONCURRENCY_UI}
                                    onClick={() => void saveAccountConcurrency(account.id, accountCap + 1)}
                                  >
                                    +
                                  </button>
                                </span>
                              </span>
                            )}
                          </div>
                          <div className={styles.divider} />
                          {credit !== undefined && (
                            <>
                              {c === undefined && (
                                <p className={styles.creditHint}>
                                  {t('creditsUnavailable', { message: creditErrorText(credit.creditsError ?? '', t) })}
                                </p>
                              )}
                              <div className={styles.detailFoot}>
                                {(() => {
                                  const claimEnabled = account.source === 'oauth' && !account.paused
                                    && (status?.authMode === 'oauth' || status?.authMode === 'mixed')
                                  return (
                                <Button
                                  className={styles.accountActionButton}
                                  variant="primary"
                                  size="sm"
                                  disabled={!claimEnabled || claimingId === account.id || claimingId === CLAIM_ALL || claimedToday}
                                  onClick={() => void claim(account.id)}
                                >
                                  {claimingId === account.id || claimingId === CLAIM_ALL
                                    ? t('claimPending')
                                    : claimedToday
                                      ? t('claimButtonDone')
                                      : t('claimButton')}
                                </Button>
                                  )
                                })()}
                                <span className={styles.detailActions}>
                                {/*
                                  「重新登录」把新凭证写回这一条：以前只有删除，凭证一过期
                                  就只能删掉再加回来，顺序和备注全丢。
                                */}
                                {!isAkskAccount && (
                                <Button
                                  className={styles.accountActionButton}
                                  variant={account.stale ? 'primary' : 'outline'}
                                  size="sm"
                                  disabled={busy || loginPending}
                                  onClick={() => void startOAuthLogin(account.id)}
                                >
                                  {reloginId === account.id && loginPending
                                    ? t('reloginPending')
                                    : t('accountRelogin')}
                                </Button>
                                )}
                                {/*
                                  置顶/删除是低频动作，删除还不可逆 —— 收进行尾菜单，
                                  免得四个控件挤在名字右边、窄列时换行把信息挤扁。
                                */}
                                <span className={styles.accountMenuAnchor} data-account-menu>
                                  <Button
                                    className={styles.accountActionButton}
                                    variant="outline"
                                    size="sm"
                                    aria-expanded={accountMenuFor === account.id}
                                    aria-label={t('accountMore')}
                                    disabled={busy || loginPending || flagBusy === account.id}
                                    onClick={() => setAccountMenuFor(current => (current === account.id ? null : account.id))}
                                  >
                                    ⋯
                                  </Button>
                                  {accountMenuFor === account.id && (
                                    <div className={styles.accountMenu} role="menu">
                                      <a
                                        role="menuitem"
                                        className={styles.accountMenuItem}
                                        href={c?.packageUrl ?? OFFICIAL_USAGE_URL}
                                        target="_blank"
                                        rel="noreferrer"
                                        onClick={() => setTimeout(() => setAccountMenuFor(null), 0)}
                                      >
                                        {t('creditsDetailLink')}
                                      </a>
                                      <a
                                        role="menuitem"
                                        className={styles.accountMenuItem}
                                        href={ADD_POINTS_URL}
                                        target="_blank"
                                        rel="noreferrer"
                                        onClick={() => setTimeout(() => setAccountMenuFor(null), 0)}
                                      >
                                        {t('creditsBuyPackLink')}
                                      </a>
                                      <button
                                        type="button"
                                        role="menuitem"
                                        className={styles.accountMenuItem}
                                        onClick={() => {
                                          setAccountMenuFor(null)
                                          void setAccountFlag(account.id, { pinned: !account.pinned })
                                        }}
                                      >
                                        {account.pinned ? t('accountUnpin') : t('accountPin')}
                                      </button>
                                      <button
                                        type="button"
                                        role="menuitem"
                                        className={`${styles.accountMenuItem} ${styles.danger}`}
                                        onClick={() => {
                                          setAccountMenuFor(null)
                                          void removeAccount(account.id)
                                        }}
                                      >
                                        {t('accountRemove')}
                                      </button>
                                    </div>
                                  )}
                                </span>
                                </span>
                              </div>
                              {/*
                                金额别写死：上游的每日签到活动会变（2026-11-13 实测已经是「每日签到领100积分」，
                                而文案还写着 1000 —— 那是另一条「推荐码上有礼」活动的数）。welfare.amount 就来自
                                同一次 delivery 请求，直接用；拉不到时才退回到不带数字的说法。
                              */}
                              {accountLine !== '' && <span className={styles.accountLineMeta}>{accountLine}</span>}
                              <p className={styles.creditHint}>
                                {account.source === 'oauth' && !account.paused
                                  && (status?.authMode === 'oauth' || status?.authMode === 'mixed')
                                  ? claimResults[account.id] ?? (claimAmount > 0
                                    ? t('claimHintAmount', { amount: formatCredits(claimAmount) })
                                    : t('claimHint'))
                                  : t('akskClaimHint')}
                              </p>
                            </>
                          )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
                  {accounts.length > 1 && (
                    <div className={styles.claimAllRow}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={claimingId !== null}
                        onClick={() => void claim()}
                      >
                        {claimingId === CLAIM_ALL ? t('claimPending') : t('claimAll')}
                      </Button>
                    </div>
                  )}
                  {concurrencyError !== null && <p className={styles.error}>{concurrencyError}</p>}

                <div className={styles.accountClear}>
                  <Button variant="outline" size="sm" className={styles.danger} disabled={busy} onClick={() => void clearToken()}>
                    {t('clearToken')}
                  </Button>
                </div>
              </div>
            </TabPanel>

            <TabPanel
              id={panelId('models')}
              labelledBy={tabId('models')}
              active={activeTab === 'models'}
            >
              {selection ? (
                <div className={styles.section}>
                  {/*
                    工具行上移：刷新/全选/保存以前散在顶部和列表最底部，
                    勾完一堆还得滚到底找保存 —— 全部收进列表头右侧。
                  */}
                  <div className={styles.listHead}>
                    <span className={styles.listTitle}>{t('modelsTitle')} · {t('selectedCount', { n: draft.length, total: all })}</span>
                    <span className={styles.listOps}>
                      <Button variant="outline" size="sm" disabled={refreshing} onClick={() => void refreshCatalog()}>
                        {refreshing ? t('refreshing') : t('refreshModels')}
                      </Button>
                      {selection.writable && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={draft.length === all}
                            onClick={() => {
                              setSavedModels(false)
                              setModelError(null)
                              setDraft(selection.choices.map(c => c.id))
                            }}
                          >
                            {t('selectAll')}
                          </Button>
                          <Button variant="primary" size="sm" disabled={!dirty || savingModels} onClick={() => void saveModels()}>
                            {savingModels ? t('saving') : savedModels && !dirty ? t('saved') : t('saveModels')}
                          </Button>
                        </>
                      )}
                    </span>
                  </div>
                  <p className={styles.hint}>
                    {selection.restricted ? t('optionalModelsHint') : t('optionalModelsAllHint')}
                  </p>
                  {blockedCount > 0 && <p className={styles.hint}>{t('benefitBlockedHint', { n: blockedCount })}</p>}
                  <div className={styles.modelChoices}>
                    {(selection.choices ?? []).map(choice => {
                      const result = testResults[choice.id]
                      return (
                        <div
                          key={choice.id}
                          className={[
                            styles.choiceRow,
                            windowOpenFor === choice.id ? styles.choiceRowOpen : '',
                          ].filter(Boolean).join(' ')}>
                          <Checkbox
                            className={`${styles.check} ${styles.modelCheck}`}
                            checked={draft.includes(choice.id)}
                            disabled={!selection.writable || savingModels}
                            onChange={(on) => setModel(choice.id, on)}
                            label={modelName(choice)}
                          />
                          {/*
                            上下文窗口体现「这个模型能不能装下整份代码」。上游 agent 来源
                            确实返回值；builtin 来源没有，后端会兜底成 32768 并置
                            contextWindow=undefined，这里就显示「—」而不是假的 32K。
                          */}
                          {/*
                            行内只放一枚按钮（issue #9）：点开才弹出滑块 + 输入框，不占行宽。
                            清空或填回上游标称值 = 回到跟随上游。
                          */}
                          <span className={styles.windowAnchor} data-window-anchor>
                            <button
                              type="button"
                              className={[
                                styles.windowButton,
                                windowOpenFor === choice.id ? styles.windowButtonOpen : '',
                                choice.contextWindowOverride === undefined && choice.maxTokensOverride === undefined
                                  ? ''
                                  : styles.windowButtonSet,
                              ].filter(Boolean).join(' ')}
                              aria-expanded={windowOpenFor === choice.id}
                              aria-label={t('modelWindowLabel', { model: modelName(choice) })}
                              title={t('modelWindowTitle', {
                                model: modelName(choice),
                                value: formatWindow(choice.contextWindowDiscovered ?? choice.contextWindow),
                              })}
                              onClick={() => {
                                // 收起必须走 closeWindow：它会提交两处草稿。直接置 null 会
                                // 让「清空后点 ▾ 收起」静默丢掉改动，徽标也就一直停在旧值。
                                if (windowOpenFor === choice.id) {
                                  closeWindow()
                                  return
                                }
                                if (windowOpenFor !== null) closeWindow()
                                setWindowOpenFor(choice.id)
                              }}
                            >
                              {t('modelSpec', {
                                context: formatWindow(windowNumberValue(choice)),
                                output: formatWindow(choice.maxTokens),
                              })}
                              <span className={styles.windowCaret} aria-hidden="true">▾</span>
                            </button>
                            <div
                              className={styles.windowPopover}
                              role="group"
                              aria-label={t('modelWindowLabel', { model: modelName(choice) })}
                              aria-hidden={windowOpenFor !== choice.id}
                              inert={windowOpenFor !== choice.id}
                            >
                              <div className={styles.windowPopoverInner}>
                              <div className={styles.windowPopoverBody}>
                                <div className={styles.windowPopoverHead}>
                                  <span>{t('modelWindowHeading')}</span>
                                  <span className={styles.windowPopoverValue}>{windowValueText(choice) || '—'}</span>
                                </div>
                                <input
                                  type="range"
                                  className={styles.windowRange}
                                  style={{ '--range-fill': `${(windowStopIndex(windowNumberValue(choice)) / (WINDOW_STOPS.length - 1)) * 100}%` } as React.CSSProperties}
                                  min={0}
                                  max={WINDOW_STOPS.length - 1}
                                  step={1}
                                  value={windowStopIndex(windowNumberValue(choice))}
                                  aria-label={t('modelWindowLabel', { model: modelName(choice) })}
                                  disabled={!selection.writable || windowSaving === choice.id}
                                  onChange={e => setWindowDraft(choice.id, String(WINDOW_STOPS[Number(e.target.value)] ?? ''))}
                                  onPointerUp={e => void commitWindow(choice, String(WINDOW_STOPS[Number(e.currentTarget.value)] ?? ''))}
                                  onKeyUp={e => void commitWindow(choice, String(WINDOW_STOPS[Number(e.currentTarget.value)] ?? ''))}
                                />
                                <div className={styles.windowPopoverRow}>
                                  <input
                                    type="number"
                                    className={
                                      choice.contextWindowOverride === undefined
                                        ? styles.windowInput
                                        : `${styles.windowInput} ${styles.windowInputSet}`
                                    }
                                    value={windowValueText(choice)}
                                    min={1}
                                    step={1024}
                                    inputMode="numeric"
                                    placeholder={t('modelWindowFollow')}
                                    aria-label={t('modelWindowLabel', { model: modelName(choice) })}
                                    disabled={!selection.writable || windowSaving === choice.id}
                                    onChange={e => setWindowDraft(choice.id, e.target.value)}
                                    onKeyDown={e => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault()
                                        closeWindow()
                                      }
                                    }}
                                  />
                                  <span className={styles.windowUnit}>tokens</span>
                                </div>
                                <p className={styles.windowHint}>
                                  {t('modelWindowHint', { value: formatWindow(choice.contextWindowDiscovered ?? choice.contextWindow) })}
                                </p>
                                {/*
                                  输出上限（issue #15）：企业自定义模型实测到 128K，而插件
                                  全局天花板 65536 会把请求压回去。覆盖值直接当天花板，
                                  越过全局墙；清空或填回声明值 = 跟随上游。
                                */}
                                <div className={styles.windowSection}>
                                  <div className={styles.windowPopoverHead}>
                                    <span>{t('modelOutputHeading')}</span>
                                    <span className={styles.windowPopoverValue}>{outputValueText(choice) || '—'}</span>
                                  </div>
                                  <input
                                    type="range"
                                    className={styles.windowRange}
                                    style={{ '--range-fill': `${(outputStopIndex(outputNumberValue(choice)) / (OUTPUT_STOPS.length - 1)) * 100}%` } as React.CSSProperties}
                                    min={0}
                                    max={OUTPUT_STOPS.length - 1}
                                    step={1}
                                    value={outputStopIndex(outputNumberValue(choice))}
                                    aria-label={t('modelOutputLabel', { model: modelName(choice) })}
                                    disabled={!selection.writable || outputSaving === choice.id}
                                    onChange={e => setOutputDraft(choice.id, String(OUTPUT_STOPS[Number(e.target.value)] ?? ''))}
                                    onPointerUp={e => void commitOutput(choice, String(OUTPUT_STOPS[Number(e.currentTarget.value)] ?? ''))}
                                    onKeyUp={e => void commitOutput(choice, String(OUTPUT_STOPS[Number(e.currentTarget.value)] ?? ''))}
                                  />
                                  <div className={styles.windowPopoverRow}>
                                    <input
                                      type="number"
                                      className={
                                        choice.maxTokensOverride === undefined
                                          ? styles.windowInput
                                          : `${styles.windowInput} ${styles.windowInputSet}`
                                      }
                                      value={outputValueText(choice)}
                                      min={1}
                                      step={1024}
                                      inputMode="numeric"
                                      placeholder={t('modelWindowFollow')}
                                      aria-label={t('modelOutputLabel', { model: modelName(choice) })}
                                      disabled={!selection.writable || outputSaving === choice.id}
                                      onChange={e => setOutputDraft(choice.id, e.target.value)}
                                      onKeyDown={e => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault()
                                          closeWindow()
                                        }
                                      }}
                                    />
                                    <span className={styles.windowUnit}>tokens</span>
                                  </div>
                                  <p className={styles.windowHint}>
                                    {t('modelOutputHint', { value: formatWindow(choice.maxTokensDiscovered ?? choice.maxTokens) })}
                                  </p>
                                </div>
                              </div>
                              </div>
                            </div>
                          </span>
                          {/*
                            行尾信息簇：语义 Tag 在前；倍率/识图合成一段文字（少两个胶囊，
                            不是每条都得扫一遍色块），窄列时整簇换到下一行。
                          */}
                          <span className={styles.choiceTail}>
                            {status?.modelBusy?.[choice.id] === true && (
                              <Tag tone="warning">{t('modelBusyNow')}</Tag>
                            )}
                            {choice.benefit === true && (
                              <Tag tone={choice.blocked === true ? 'warning' : 'success'}>
                                {choice.blocked === true ? t('benefitBlocked') : t('benefit')}
                              </Tag>
                            )}
                            {choice.error !== undefined && (
                              <span title={choice.error} style={{ cursor: 'help' }}>
                                <Tag tone="warning">{t('modelError')}</Tag>
                              </span>
                            )}
                            <ModelChoiceMeta choice={choice} t={t} />
                            {draft.includes(choice.id) && (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={testingId !== null}
                                onClick={() => void testModel(choice.id)}
                              >
                                {testingId === choice.id ? t('testingModel') : t('testModel')}
                              </Button>
                            )}
                            {result !== undefined && (
                              <span title={result.ms === undefined ? result.message : `${result.message}（${result.ms} ms）`}>
                                <Tag tone={result.ok ? 'success' : 'warning'}>{result.ok ? t('testOk') : t('testFailed')}</Tag>
                              </span>
                            )}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                  {modelError !== null && <p className={styles.error}>{modelError}</p>}
                  {windowError !== null && <p className={styles.error}>{windowError}</p>}
                </div>
              ) : (
                <p className={styles.hint}>{t('modelsLoading')}</p>
              )}
            </TabPanel>

            {status?.usage !== undefined && (
              <TabPanel
                id={panelId('usage')}
                labelledBy={tabId('usage')}
                active={activeTab === 'usage'}
              >
                <UsageSection usage={status.usage} accounts={accounts} t={t} />
              </TabPanel>
            )}

            <TabPanel
              id={panelId('display')}
              labelledBy={tabId('display')}
              active={activeTab === 'display'}
              className={styles.displaySections}
            >
              {/*
                这一页混着两类开关：只改界面的（底部两行、入口图标）和会动后台的
                （自动签到、排队挂等、常驻进程）。分组标题把它们分开，免得「不影响
                任何请求」这句话被下面几段行为开关打脸。
              */}
              <div className={`${styles.groupHead} ${styles.groupHeadFirst}`}>
                <span className={styles.groupLabel}>{t('displayGroupUi')}</span>
              </div>
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('displayTitle')}</span>
                </div>
                <p className={styles.hint}>{t('displayHint')}</p>
                <div className={styles.choices}>
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.credits}
                      disabled={!dockWritable || dockSavingKeys.has('credits')}
                      onChange={on => void toggleDock('credits', on)}
                      label={t('displayCreditsToggle')}
                    />
                  </div>
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.queue}
                      disabled={!dockWritable || dockSavingKeys.has('queue')}
                      onChange={on => void toggleDock('queue', on)}
                      label={t('displayQueueToggle')}
                    />
                  </div>
                  {/*
                    「Model 及其右侧」：只收模型名、倍率、排队这三段。`Provider CodeArts`
                    是插件的身份标识，永远显示 —— 关掉之后那一行是
                    `积分 24,091 · Provider CodeArts`。
                  */}
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.modelDetail}
                      disabled={!dockWritable || dockSavingKeys.has('modelDetail')}
                      onChange={on => void toggleDock('modelDetail', on)}
                      label={t('displayModelDetailToggle')}
                    />
                  </div>
                </div>
                {!dockWritable && <p className={styles.hint}>{t('displayNotWritable')}</p>}
                {dockError !== null && <p className={styles.error}>{t('displayFailed', { message: dockError })}</p>}
              </div>

              {/*
                设置导航入口：默认显示。用户找插件的第一反应是「设置里从左列找」，
                只挂在「内置插件 → 详情页」里等于默认找不到（issue #7）。
              */}
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('displaySettingsEntryTitle')}</span>
                </div>
                <p className={styles.hint}>{t('displaySettingsEntryHint')}</p>
                <div className={styles.choices}>
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.settingsEntry}
                      disabled={!dockWritable || dockSavingKeys.has('settingsEntry')}
                      onChange={on => void toggleDock('settingsEntry', on)}
                      label={t('displaySettingsEntryToggle')}
                    />
                  </div>
                </div>
              </div>

              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('displaySidebarTitle')}</span>
                </div>
                <p className={styles.hint}>{t('displaySidebarHint')}</p>
                <div className={styles.choices}>
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.sidebar}
                      disabled={!dockWritable || dockSavingKeys.has('sidebar')}
                      onChange={on => void toggleDock('sidebar', on)}
                      label={t('displaySidebarToggle')}
                    />
                  </div>
                </div>
              </div>

              <div className={styles.groupHead}>
                <span className={styles.groupLabel}>{t('displayGroupBehavior')}</span>
              </div>

              {/*
                自动领取单独一段：它不是「显不显示」，而是在后台动账号余额，所以要有
                自己的说明（什么时候跑、失败怎么退避），并且默认关闭。
              */}
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('displayAutoClaimTitle')}</span>
                </div>
                <p className={styles.hint}>{t('displayAutoClaimHint')}</p>
                <div className={styles.choices}>
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.autoClaim}
                      disabled={!dockWritable || dockSavingKeys.has('autoClaim')}
                      onChange={on => void toggleDock('autoClaim', on)}
                      label={t('displayAutoClaimToggle')}
                    />
                  </div>
                </div>
                {status?.lastAutoClaim !== undefined && (
                  <p className={styles.hint}>
                    {t('displayAutoClaimLast', {
                      time: formatStored(status.lastAutoClaim.at),
                      result: claimText(status.lastAutoClaim, t),
                    })}
                  </p>
                )}
              </div>

              {/*
                排队等待：上游明确回「排队」时，是直接报错还是挂着等（issue #10）。
                它会影响请求本身的形态（提前开流），所以单独一段、默认关。
              */}
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('displayQueueWaitTitle')}</span>
                </div>
                <p className={styles.hint}>{t('displayQueueWaitHint')}</p>
                <div className={styles.choices}>
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.queueWait === true}
                      disabled={!dockWritable || dockSavingKeys.has('queueWait')}
                      onChange={on => void toggleDock('queueWait', on)}
                      label={t('displayQueueWaitToggle')}
                    />
                  </div>
                </div>
              </div>

              {/*
                SM4-GCM 传输加密：所有入站协议共用，默认关闭。
                开启后采用 fail-closed，协商/加密失败会把错误交给用户，不发送明文。
              */}
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('displayTransportEncryptTitle')}</span>
                </div>
                <p className={styles.hint}>{t('displayTransportEncryptHint')}</p>
                <div className={styles.choices}>
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.transportEncrypt === true}
                      disabled={!dockWritable || dockSavingKeys.has('transportEncrypt')}
                      onChange={on => void toggleDock('transportEncrypt', on)}
                      label={t('displayTransportEncryptToggle')}
                    />
                  </div>
                </div>
              </div>

              {/*
                常驻保活：在 DSH 之外起一个后台进程续 refresh_token。
                和上面几段不同，这一段要显示**进程号**和**结束**按钮 —— 用户必须能确认
                「它真的在跑」，也必须能亲手停掉一个不经他同意就在系统里活着的进程。
              */}
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('displayKeeperTitle')}</span>
                  {/*
                    结束按钮只在「开关开着」时出现：开关关着就说明本来不该有进程，
                    再给一个结束按钮反而让人以为有东西在跑。开关开着却没探到活进程
                    （被 kill 了/启动失败）时也显示 —— 那时正需要点一下把状态清干净。
                  */}
                  {dock.keepAliveDaemon && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={keeperStopping}
                      onClick={() => void stopKeeper()}
                    >
                      {keeperStopping ? t('displayKeeperStopping') : t('displayKeeperStop')}
                    </Button>
                  )}
                </div>
                <p className={styles.hint}>{t('displayKeeperHint')}</p>
                <div className={styles.choices}>
                  <div className={styles.choiceRow}>
                    <Checkbox
                      className={styles.check}
                      checked={dock.keepAliveDaemon}
                      disabled={!dockWritable || dockSavingKeys.has('keepAliveDaemon')}
                      onChange={on => void toggleDock('keepAliveDaemon', on)}
                      label={t('displayKeeperToggle')}
                    />
                  </div>
                </div>
                {/* 进程状态：活着的给 pid 与心跳，没活的把原因讲清楚，别只是留一个空标签。 */}
                {dock.keepAliveDaemon && (
                  <p className={styles.hint}>
                    {status?.keeper?.alive === true
                      ? t('displayKeeperRunning', {
                        pid: status.keeper.pid ?? '?',
                        time: formatStored(status.keeper.heartbeatAt),
                      })
                      : status?.keeper?.starting === true
                        ? t('displayKeeperStarting')
                        : t('displayKeeperDown', { message: status?.keeper?.error ?? '' })}
                  </p>
                )}
                {keeperNotice !== null && <p className={styles.hint}>{keeperNotice}</p>}
                {status?.keeper?.logPath !== undefined && dock.keepAliveDaemon && (
                  <p className={styles.hint}>{t('displayKeeperLog', { path: status.keeper.logPath })}</p>
                )}
              </div>

              {/*
                设置导航入口：默认显示。用户找插件的第一反应是「设置里从左列找」，
                只挂在「内置插件 → 详情页」里等于默认找不到（issue #7）。
              */}
              {/* 体检：CLI doctor 的可视化版本，只查本机可判定的东西，不联网。 */}
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('doctorTitle')}</span>
                  <Button variant="outline" size="sm" disabled={doctorBusy} onClick={() => void runDoctor()}>
                    {doctorBusy ? t('doctorRunning') : t('doctorRun')}
                  </Button>
                </div>
                <p className={styles.hint}>{t('doctorHint')}</p>
                {doctorError !== null && <p className={styles.error}>{t('doctorFailed', { message: doctorError })}</p>}
                {doctor !== null && (
                  <>
                    <div className={styles.doctorList}>
                      {doctor.checks.map(check => (
                        <div key={check.id} className={styles.doctorRow}>
                          <StateDot state={check.ok ? 'done' : 'warning'} />
                          <span className={styles.doctorName}>{doctorCheckLabel(check.id, accounts, t)}</span>
                          {check.detail !== undefined && <span className={styles.meta}>{check.detail}</span>}
                        </div>
                      ))}
                    </div>
                    {doctor.hints.length > 0 && (
                      <p className={styles.hint}>{doctor.hints.map(id => doctorHintText(id, t)).join('；')}</p>
                    )}
                  </>
                )}
              </div>
            </TabPanel>
          </>
        ) : (
          <div className={styles.section}>
            {expired && <p className={styles.hint}>{t('expiredHint')}</p>}
            <div className={styles.actions}>
              <Button variant="primary" disabled={busy || loginPending} onClick={() => void startOAuthLogin()}>
                {loginPending ? t('signingIn') : t('signIn')}
              </Button>
            </div>
            {loginUrl !== null && (
              <p className={styles.hint}>
                {t('openManually')}
                {' '}
                <a className={styles.link} href={loginUrl} target="_blank" rel="noreferrer">{loginUrl}</a>
              </p>
            )}
            {loginUrl !== null && loginPending && (
              <div className={styles.manualForm}>
                <CallbackPasteForm key={loginUrl} t={t} sessionUrl={loginUrl} />
              </div>
            )}
            <details className={styles.manual}>
              <summary className={styles.manualSummary}>{t('akskLogin')}</summary>
              <AkskForm
                t={t}
                accessKeyId={akskAk}
                secretAccessKey={akskSk}
                securityToken={akskSt}
                label={label}
                busy={busy}
                onAccessKeyId={setAkskAk}
                onSecretAccessKey={setAkskSk}
                onSecurityToken={setAkskSt}
                onLabel={setLabel}
                onSubmit={(e) => void saveAksk(e)}
              />
            </details>
          </div>
        )}

        {msg !== null && <p className={styles.error}>{msg}</p>}
      </div>
    </div>
  )
}
