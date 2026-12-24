import { describe, expect, it } from 'vitest'
import { sectionBounds, sectionLimits } from '../src/renderer/src/query-store/section-sizes'

describe('Query Store page sections', () => {
  it('gives the list a third of the page, less where the plan would fall under its minimum, and never less than its own', () => {
    expect(sectionBounds(1100).list.defaultSize).toBe(340)
    const { list, chart } = sectionBounds(760)
    expect(760 - sectionLimits.chrome - list.defaultSize - chart.defaultSize).toBeGreaterThanOrEqual(sectionLimits.planMinimum)
    expect(sectionBounds(400).list.defaultSize).toBe(sectionLimits.listMinimum)
    // Not measured yet: the minimum, never a negative size.
    expect(sectionBounds(0).list.defaultSize).toBe(sectionLimits.listMinimum)
  })
})
