import { describe, expect, it } from 'vitest'
import { describeNetworkError } from '../src/network-error.ts'

const HOST = 'snap-access.cn-north-4.myhuaweicloud.com'

describe('describeNetworkError', () => {
  it('turns DNS, refused, timeout, TLS and reset failures into actionable hints', () => {
    const dns = describeNetworkError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' }, `https://${HOST}/x`)
    expect(dns).toContain(HOST)
    expect(dns).toContain('DNS')

    const refused = describeNetworkError({ cause: { code: 'ECONNREFUSED' } }, `https://${HOST}/x`)
    expect(refused).toContain('connection refused or network unreachable')

    const timeout = describeNetworkError(new Error('operation timed out'), `https://${HOST}/x`)
    expect(timeout).toContain('timed out')

    const tls = describeNetworkError({ message: 'CERT_HAS_EXPIRED: certificate has expired' }, `https://${HOST}/x`)
    expect(tls).toContain('TLS')

    const reset = describeNetworkError({ message: 'socket hang up' }, `https://${HOST}/x`)
    expect(reset).toContain('interrupted')
  })

  it('leaves non-network failures alone', () => {
    expect(describeNetworkError({ message: 'HTTP 400 bad request' })).toBeNull()
    expect(describeNetworkError(undefined)).toBeNull()
  })

  it('falls back to a generic gateway name for a malformed URL', () => {
    expect(describeNetworkError({ code: 'ENOTFOUND' }, 'not a url')).toContain('the CodeArts gateway')
  })
})