/**
 * 只读探针（26.12.200 新接口适用性验证）：
 *   1. GET /snap-manager/v1/statistics/plugin/models —— 模型维度用量（x-auth-token）
 *   2. GET /api/v1/queue/wait/query —— 模型忙碌/排队位查询
 *   3. GET /v1/ops/credit/usage?type=session&id=probe —— 积分用量明细（已知 type=session）
 * 只 GET，不发起任何改状态的 POST。
 * 运行：node --experimental-strip-types scripts/probe-2612200.mjs
 */
import { CodeArtsAccountStore, codeartsAccountsPath } from '../src/auth.ts'
import { signedGet, SNAP_HOST } from '../src/upstream.ts'

async function main() {
  const store = new CodeArtsAccountStore(codeartsAccountsPath())
  const ids = await store.ids()
  if (ids.length === 0) { console.log('没有已登录账号。'); return }
  const id = ids[0]
  const cred = await store.resolve(id)
  if (cred === undefined) { console.log(`账号 ${id} 解析失败。`); return }
  console.log(`账号: ${id}`)

  // 1) statistics/plugin/models：官方用 x-auth-token + GET，无 AK/SK（走 signedGet 兜底签名也可以）
  console.log('\n=== 1. /snap-manager/v1/statistics/plugin/models')
  {
    const url = `${SNAP_HOST}/snap-manager/v1/statistics/plugin/models`
    const req = new Request(url, { headers: { 'Content-Type': 'application/json', 'X-Language': 'zh-cn', 'x-auth-token': cred.token } })
    try {
      const r = await fetch(req, { signal: AbortSignal.timeout(20_000) })
      const text = await r.text()
      console.log(`  HTTP ${r.status}, ${text.length} 字节`)
      console.log(`  ${text.slice(0, 800)}`)
    } catch (e) { console.log('  异常:', e instanceof Error ? e.message : String(e)) }
  }

  // 2) queue/wait/query
  console.log('\n=== 2. /api/v1/queue/wait/query')
  {
    const url = `${SNAP_HOST}/api/v1/queue/wait/query`
    try {
      const r = await signedGet(url, cred, undefined, AbortSignal.timeout(20_000))
      if (r.ok) console.log(`  HTTP 200: ${r.text.slice(0, 600)}`)
      else console.log(`  HTTP ${r.status}: ${r.message.slice(0, 400)}`)
    } catch (e) { console.log('  异常:', e instanceof Error ? e.message : String(e)) }
  }

  // 3) ops/credit/usage
  console.log('\n=== 3. /v1/ops/credit/usage?type=session&id=probe-0001')
  {
    const url = `${SNAP_HOST}/v1/ops/credit/usage?type=session&id=probe-0001`
    try {
      const r = await signedGet(url, cred, 'PromptCenter', AbortSignal.timeout(20_000))
      if (r.ok) console.log(`  HTTP 200: ${r.text.slice(0, 600)}`)
      else console.log(`  HTTP ${r.status}: ${r.message.slice(0, 400)}`)
    } catch (e) { console.log('  异常:', e instanceof Error ? e.message : String(e)) }
  }
}

await main()
