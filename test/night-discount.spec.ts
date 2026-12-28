import { describe, expect, it } from 'vitest'
import { hasOffPeakDiscount } from '../src/upstream.ts'

const rec = (credits: unknown): Record<string, unknown> => ({ credit: credits })

describe('hasOffPeakDiscount', () => {
  it('true when an off_peak slot is strictly cheaper than default', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
      { time_slot_id: 'off_peak', ratio_display: '0.09x' },
    ]))).toBe(true)
  })

  it('false when only the default slot exists', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
    ]))).toBe(false)
  })

  it('false when the off_peak slot is not cheaper', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
      { time_slot_id: 'off_peak', ratio_display: '0.18x' },
    ]))).toBe(false)
  })

  it('falls back to the first slot as the baseline when default is missing', () => {
    expect(hasOffPeakDiscount(rec([
      { ratio_display: '0.20x' },
      { time_slot_id: 'off_peak', ratio_display: '0.10x' },
    ]))).toBe(true)
  })

  it('false for missing or malformed credit', () => {
    expect(hasOffPeakDiscount({})).toBe(false)
    expect(hasOffPeakDiscount(rec('nope'))).toBe(false)
    expect(hasOffPeakDiscount(rec([{ time_slot_id: 'default', ratio_display: 'oops' }]))).toBe(false)
  })
})
