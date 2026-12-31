import { describe, expect, it } from 'vitest'
import { ModelChoiceMeta } from '../src/client/CodeArtsPluginCard.tsx'
import { hasOffPeakDiscount } from '../src/upstream.ts'
import { selectionOf } from '../src/web-status.ts'

const rec = (credits: unknown): Record<string, unknown> => ({ credit: credits })

describe('hasOffPeakDiscount', () => {
  it('is true when another time slot is strictly cheaper than default', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
      { time_slot_id: 'off_peak', ratio_display: '0.09x' },
    ]))).toBe(true)
  })

  it('finds default even when credit entries are out of order', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'off_peak', ratio_display: '0.18x' },
      { time_slot_id: 'weekend', ratio_display: '0.20x' },
      { time_slot_id: 'default', ratio_display: '0.20x' },
    ]))).toBe(true)
  })

  it('uses the existing unnamed-slot then first-slot contract when default is missing', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'off_peak', ratio_display: '0.20x' },
      { ratio_display: '0.30x' },
      { time_slot_id: 'weekend', ratio_display: '0.10x' },
    ]))).toBe(true)
    expect(hasOffPeakDiscount(rec([
      { ratio_display: '0.20x' },
      { time_slot_id: 'off_peak', ratio_display: '0.10x' },
    ]))).toBe(true)
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'off_peak', ratio_display: '0.20x' },
      { ratio_display: '0.10x' },
      { time_slot_id: 'weekend', ratio_display: '0.15x' },
    ]))).toBe(false)
  })

  it('is false when no other slot is strictly lower', () => {
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
    ]))).toBe(false)
    expect(hasOffPeakDiscount(rec([
      { time_slot_id: 'default', ratio_display: '0.18x' },
      { time_slot_id: 'off_peak', ratio_display: '0.18x' },
      { time_slot_id: 'weekend', ratio_display: '0.20x' },
    ]))).toBe(false)
  })

  it('is false for missing or malformed credit', () => {
    expect(hasOffPeakDiscount({})).toBe(false)
    expect(hasOffPeakDiscount(rec('nope'))).toBe(false)
    expect(hasOffPeakDiscount(rec([{ time_slot_id: 'default', ratio_display: 'oops' }]))).toBe(false)
  })
})

describe('model discount rendering', () => {
  const t = (key: string, params?: Record<string, string | number>): string => {
    if (key === 'modelInvoked') return `已用 ${params?.n ?? 0} 次`
    if (key === 'modelOffPeakDiscount') return '存在分时段优惠（不代表当前生效）'
    return '识图'
  }
  const render = (choice: Parameters<typeof ModelChoiceMeta>[0]['choice']): string =>
    JSON.stringify(ModelChoiceMeta({ choice, t }))

  it('puts the small green leaf beside the unchanged default ratio', () => {
    const markup = render({ ratio: 'x0.18', nightDiscount: true })
    expect(markup).toContain('rgb(92,179,0)')
    expect(markup).toContain('存在分时段优惠（不代表当前生效）')
    expect(markup).toContain('x0.18')
    expect(markup.indexOf('存在分时段优惠')).toBeLessThan(markup.indexOf('x0.18'))
  })

  it('does not add a second discount mark to a welfare x0.00 row', () => {
    const markup = render({ benefit: true, ratio: 'x0.00', nightDiscount: true })
    expect(markup).toContain('x0.00')
    expect(markup).not.toContain('存在分时段优惠')
  })

  it('renders the flag carried through the selection contract', () => {
    const selection = selectionOf([
      { id: 'GLM-5.2', name: 'GLM-5.2 · x0.18', ratio: 'x0.18', nightDiscount: true },
    ], undefined, true)
    expect(render(selection.choices[0]!)).toContain('存在分时段优惠')
  })
})
