import { describe, expect, it } from 'vitest'
import { installDirectNetworkPolicy } from '../src/http.ts'

describe('direct network policy', () => {
  it('leaves the environment alone when no proxy is configured', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
    expect(installDirectNetworkPolicy(env)).toEqual([])
    expect(env.NO_PROXY).toBeUndefined()
    expect(env.no_proxy).toBeUndefined()
  })

  it('pins NO_PROXY=* when a proxy variable is present', () => {
    const env: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://127.0.0.1:7890', http_proxy: 'http://127.0.0.1:7890' }
    expect(installDirectNetworkPolicy(env)).toEqual(['HTTPS_PROXY', 'http_proxy'])
    expect(env.NO_PROXY).toBe('*')
    expect(env.no_proxy).toBe('*')
  })
})