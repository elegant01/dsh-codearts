import { afterEach, describe, expect, it, vi } from 'vitest'
import { startLogin } from '../src/oauth.ts'

/**
 * issue #26：远程部署时浏览器回调落在用户自己的 127.0.0.1，到不了服务器上的
 * 回调口。用户把浏览器地址栏里的完整回调 URL 粘回来，服务端解析出 code 后
 * 走原来的 PKCE 兑换流程。
 */
describe('startLogin remote callback paste', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('resolves the login with the code parsed from a pasted callback URL', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      user_id: 'u1',
      user_name: 'tester',
      domain_id: 'd1',
      credentials: {
        security_token: 'sts',
        access_key_id: 'ak',
        secret_access_key: 'sk',
        expiration: '2099-01-01T00:00:00Z',
      },
      refresh_token: 'r1',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    const session = await startLogin()
    try {
      const verdict = session.submitCallbackUrl('http://127.0.0.1:49000/oauth/callback?code=the-code&state=x')
      expect(verdict).toEqual({ ok: true })
      const token = await session.promise
      expect(token.userId).toBe('u1')

      const init = (fetchMock.mock.calls[0] as unknown[])[1] as { body?: string } | undefined
      const body = String(init?.body ?? '')
      expect(body).toContain('code=the-code')
      expect(body).toContain(encodeURIComponent(`http://127.0.0.1:${session.port}/oauth/callback`))
    } finally {
      session.close()
    }
  })

  it('rejects a callback URL without a usable code instead of resolving the login', async () => {
    const session = await startLogin()
    try {
      expect(session.submitCallbackUrl('not a url')).toEqual({ ok: false, error: '回调地址不是合法 URL' })
      expect(session.submitCallbackUrl('http://127.0.0.1:1/other?code=x').ok).toBe(false)
      expect(session.submitCallbackUrl('http://127.0.0.1:1/oauth/callback').ok).toBe(false)
    } finally {
      session.close()
    }
  })
})
