// How tall the Query Store page's list and chart are; the plan under them takes the rest, and the page scrolls when that is
// less than a usable plan. Sizes follow the page's height, never the room the Script drawer leaves, so opening the drawer
// takes room from the plan alone and moves nothing above it.
import { useCallback, useState } from 'react'
import { observeResize } from '../core/windows'
import { clampSplitSize, loadSplitSize, saveSplitSize, type SplitSizeBounds } from '../kit/resizable-split'

export const sectionLimits = { listMinimum: 150, listShare: 0.34, chart: 175, chartMinimum: 140, maximum: 900, planMinimum: 240, chrome: 100 } as const

/** Each section's bounds in a page `height` px tall (0 before it is measured). A third goes to the list, less where the plan would fall under its minimum. */
export function sectionBounds(height: number): { readonly list: SplitSizeBounds; readonly chart: SplitSizeBounds } {
  const { listMinimum, listShare, chart, chartMinimum, maximum, planMinimum, chrome } = sectionLimits
  const room = Math.max(0, height - chrome)
  const list = Math.max(listMinimum, Math.min(Math.round(room * listShare), room - chart - planMinimum))
  return {
    list: { defaultSize: list, minSize: listMinimum, maxSize: maximum, minOtherSize: chrome },
    chart: { defaultSize: chart, minSize: chartMinimum, maxSize: maximum, minOtherSize: chrome }
  }
}

type Section = 'list' | 'chart'
const storageKeys: Readonly<Record<Section, string>> = { list: 'query-store.list', chart: 'query-store.chart' }
/** A size the user chose, or undefined while the section keeps its default. */
const stored = (section: Section): number | undefined => {
  const size = loadSplitSize(storageKeys[section], { defaultSize: 0, minSize: 0, maxSize: sectionLimits.maximum, minOtherSize: 0 })
  return size > 0 ? size : undefined
}

export function useSectionSizes() {
  const [height, setHeight] = useState(0)
  const [chosen, setChosen] = useState<Partial<Record<Section, number>>>(() => ({ list: stored('list'), chart: stored('chart') }))
  const [drag, setDrag] = useState<Partial<Record<Section, number>>>({})
  const root = useCallback((element: HTMLElement | null) => {
    if (!element) return
    const measure = () => { if (element.clientHeight > 0) setHeight(element.clientHeight) }
    measure()
    const watch = observeResize(element, measure)
    return () => watch.dispose()
  }, [])
  const bounds = sectionBounds(height)
  const section = (id: Section) => {
    const own = bounds[id], size = clampSplitSize(drag[id] ?? chosen[id] ?? own.defaultSize, own, height || undefined)
    const keep = (next: number | undefined) => {
      setChosen(sizes => ({ ...sizes, [id]: next }))
      saveSplitSize(storageKeys[id], next ?? 0, { ...own, minSize: 0 })
    }
    return {
      size,
      /** The size the user gave it, also during a drag. */
      own: drag[id] ?? chosen[id],
      sash: { value: size, bounds: own, containerSize: height || undefined, onDragPreview: (next: number | undefined) => setDrag({ [id]: next }), onCommit: keep, onReset: () => keep(undefined) }
    }
  }
  return { root, list: section('list'), chart: section('chart') }
}
