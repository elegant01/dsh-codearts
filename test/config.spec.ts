import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'

describe('plugin config defaults', () => {
  it('keeps SM4 transport encryption off unless explicitly enabled', () => {
    // `.volatile()` wraps the value behind get(); the plugin unwraps it at apply time.
    const parsed = Config({}) as { transportEncrypt: { get: () => boolean } }
    expect(parsed.transportEncrypt.get()).toBe(false)
    const enabled = Config({ transportEncrypt: true }) as { transportEncrypt: { get: () => boolean } }
    expect(enabled.transportEncrypt.get()).toBe(true)
  })
})