import { describe, expect, it } from 'vitest'
import { isUpstreamRateLimit } from '../src/upstream.ts'

describe('upstream model rate limits', () => {
  it('recognizes ModelArts TPM/RPM codes and the rate-limit wording', () => {
    expect(isUpstreamRateLimit('InferHub.ModelArts.81101.429: Too many requests')).toBe(true)
    expect(isUpstreamRateLimit('InferHub.ModelArts.81114.429: the rate limit is 50000000 tokens per minute')).toBe(true)
    expect(isUpstreamRateLimit('the rate limit is 4 requests per second')).toBe(true)
  })

  it('does not treat unrelated client errors as rate limits', () => {
    expect(isUpstreamRateLimit('InferHub.ModelArts.81003.401')).toBe(false)
    expect(isUpstreamRateLimit('The request param is invalid')).toBe(false)
  })
})