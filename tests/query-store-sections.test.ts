// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it } from 'vitest'
import { sectionBounds, sectionLimits, useSectionSizes } from '../src/renderer/src/query-store/section-sizes'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('Query Store page sections', () => {
  it('gives the list a third of the page, less where the plan would fall under its minimum, and never less than its own', () => {
    expect(sectionBounds(1100).list.defaultSize).toBe(340)
    const { list, chart } = sectionBounds(760)
    expect(760 - sectionLimits.chrome - list.defaultSize - chart.defaultSize).toBeGreaterThanOrEqual(sectionLimits.planMinimum)
    expect(sectionBounds(400).list.defaultSize).toBe(sectionLimits.listMinimum)
    // Not measured yet: the minimum, never a negative size.
    expect(sectionBounds(0).list.defaultSize).toBe(sectionLimits.listMinimum)
  })

  it('follows the pointer while a divider is dragged, and goes back when the drag is given up', () => {
    localStorage.clear()
    let sizes!: ReturnType<typeof useSectionSizes>
    const root = createRoot(document.createElement('div')), Page = () => { sizes = useSectionSizes(); return null }
    act(() => root.render(createElement(Page)))
    for (const id of ['list', 'chart'] as const) {
      const before = sizes[id].size
      act(() => sizes[id].sash.onDragPreview(300))
      expect([sizes[id].size, sizes[id].sash.value], id).toEqual([300, 300])
      act(() => sizes[id].sash.onDragPreview(undefined))
      expect(sizes[id].size, id).toBe(before)
    }
    act(() => root.unmount())
  })

  it('remembers a chosen size when the page opens again, and a reset one as the default', () => {
    localStorage.clear()
    /** The page opened anew, `run` on it, closed. */
    const page = (run?: (sizes: ReturnType<typeof useSectionSizes>) => void) => {
      let sizes!: ReturnType<typeof useSectionSizes>
      const root = createRoot(document.createElement('div')), Page = () => { sizes = useSectionSizes(); return null }
      act(() => root.render(createElement(Page)))
      const opened = [sizes.list.size, sizes.chart.size]
      if (run) act(() => run(sizes))
      act(() => root.unmount())
      return opened
    }
    const defaults = page(sizes => { sizes.list.sash.onCommit(260); sizes.chart.sash.onCommit(220) })
    expect(defaults).toEqual([sectionLimits.listMinimum, sectionLimits.chart])
    expect(page(sizes => sizes.list.sash.onReset())).toEqual([260, 220])
    expect(page()).toEqual([defaults[0], 220])
    localStorage.clear()
  })
})
