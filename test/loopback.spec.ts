import { describe, expect, it } from 'vitest'
import {
  LOOPBACK_HOSTS,
  hostIsLoopback,
  hostIsTrusted,
  hostMatchesLocalAddress,
  hostnameOfHost,
  originIsLoopback,
  originIsTrusted,
} from '../src/loopback.ts'

describe('hostnameOfHost', () => {
  it('strips the port from an IPv4 host', () => {
    expect(hostnameOfHost('127.0.0.1:39271')).toBe('127.0.0.1')
  })

  it('keeps an IPv6 host intact without a port', () => {
    expect(hostnameOfHost('[::1]')).toBe('[::1]')
  })

  it('strips the port from a bracketed IPv6 host', () => {
    expect(hostnameOfHost('[::1]:39271')).toBe('[::1]')
  })

  it('does not treat a bare IPv6 literal as host:port', () => {
    expect(hostnameOfHost('::1')).toBe('::1')
  })

  it('does not strip a non-numeric suffix after a colon', () => {
    expect(hostnameOfHost('localhost:abc')).toBe('localhost:abc')
  })

  it('lowercases and trims', () => {
    expect(hostnameOfHost('  LocalHost:3080 ')).toBe('localhost')
  })
})

describe('hostIsLoopback', () => {
  it('accepts loopback hosts with and without ports', () => {
    expect(hostIsLoopback('127.0.0.1')).toBe(true)
    expect(hostIsLoopback('127.0.0.1:3080')).toBe(true)
    expect(hostIsLoopback('localhost:3080')).toBe(true)
    expect(hostIsLoopback('[::1]:3080')).toBe(true)
  })

  it('rejects other hostnames, missing, and empty values', () => {
    expect(hostIsLoopback('evil.example')).toBe(false)
    expect(hostIsLoopback('127.0.0.1.evil.example')).toBe(false)
    expect(hostIsLoopback(undefined)).toBe(false)
    expect(hostIsLoopback('')).toBe(false)
    expect(hostIsLoopback('  ')).toBe(false)
  })

  // Regression guard: an earlier revision of this module listed the wildcard
  // *bind* addresses as loopback, which let a request that never traversed the
  // loopback interface satisfy the gate.
  it('rejects wildcard bind addresses', () => {
    expect(hostIsLoopback('0.0.0.0')).toBe(false)
    expect(hostIsLoopback('0.0.0.0:3080')).toBe(false)
    expect(hostIsLoopback('[::]')).toBe(false)
    expect(hostIsLoopback('::')).toBe(false)
    expect(LOOPBACK_HOSTS.has('0.0.0.0')).toBe(false)
    expect(LOOPBACK_HOSTS.has('::')).toBe(false)
  })
})

// issue #25：webserver 绑局域网 IP（没监听回环）时，浏览器只能拿那个 IP 当 Host。
describe('hostMatchesLocalAddress', () => {
  it('matches the address the connection actually landed on', () => {
    expect(hostMatchesLocalAddress('192.168.1.5:3080', '192.168.1.5')).toBe(true)
    expect(hostMatchesLocalAddress('10.0.0.7', '10.0.0.7')).toBe(true)
  })

  it('normalizes IPv4-mapped IPv6 local addresses and bracketed IPv6 hosts', () => {
    expect(hostMatchesLocalAddress('192.168.1.5:3080', '::ffff:192.168.1.5')).toBe(true)
    expect(hostMatchesLocalAddress('[fe80::1]:3080', 'fe80::1%eth0')).toBe(true)
  })

  it('rejects other addresses, hostnames, and missing values', () => {
    expect(hostMatchesLocalAddress('evil.example', '192.168.1.5')).toBe(false)
    expect(hostMatchesLocalAddress('192.168.1.6:3080', '192.168.1.5')).toBe(false)
    expect(hostMatchesLocalAddress('192.168.1.5:3080', undefined)).toBe(false)
    expect(hostMatchesLocalAddress(undefined, '192.168.1.5')).toBe(false)
  })
})

describe('hostIsTrusted', () => {
  it('keeps accepting loopback hosts without a local address', () => {
    expect(hostIsTrusted('127.0.0.1:3080')).toBe(true)
    expect(hostIsTrusted('localhost:3080')).toBe(true)
  })

  it('accepts the LAN address only when it is the connection local address', () => {
    expect(hostIsTrusted('192.168.1.5:3080', '192.168.1.5')).toBe(true)
    // DNS-rebinding 页面发的是自己的域名，对不上连接的本机地址。
    expect(hostIsTrusted('evil.example:3080', '192.168.1.5')).toBe(false)
  })
})

describe('originIsTrusted', () => {
  it('accepts a same-origin LAN request, absent Origin still passes', () => {
    expect(originIsTrusted('http://192.168.1.5:3080', '192.168.1.5')).toBe(true)
    expect(originIsTrusted(undefined, '192.168.1.5')).toBe(true)
  })

  it('rejects a cross-site Origin even with a LAN local address', () => {
    expect(originIsTrusted('https://evil.example', '192.168.1.5')).toBe(false)
    expect(originIsTrusted('not a url', '192.168.1.5')).toBe(false)
  })
})

describe('originIsLoopback', () => {
  it('passes absent and empty Origins (non-browser clients)', () => {
    expect(originIsLoopback(undefined)).toBe(true)
    expect(originIsLoopback('')).toBe(true)
    expect(originIsLoopback('  ')).toBe(true)
  })

  it('accepts loopback origins', () => {
    expect(originIsLoopback('http://127.0.0.1:3080')).toBe(true)
    expect(originIsLoopback('http://localhost:3080')).toBe(true)
    expect(originIsLoopback('http://[::1]:3080')).toBe(true)
  })

  it('rejects non-loopback and unparsable Origins', () => {
    expect(originIsLoopback('http://evil.example')).toBe(false)
    expect(originIsLoopback('http://127.0.0.1.evil.example')).toBe(false)
    expect(originIsLoopback('not a url')).toBe(false)
  })
})
