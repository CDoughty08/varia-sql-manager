import { useEffect, useMemo, useRef, useState } from 'react'
import {
  allocateFlexPanes,
  clampSplitSize,
  loadSplitSize,
  saveSplitSize,
  type FlexPaneDrag,
  type FlexPaneSpec,
  type SplitSizeBounds
} from '../../kit/resizable-split'

export interface DockLayoutControl {
  readonly size: number
  readonly effectiveMin: number
  readonly effectiveMax: number
  readonly onDragPreview: (size: number | undefined) => void
  readonly onSizeChange: (size: number) => void
  readonly onSizeReset: () => void
}

export interface ManagedFlexPane<TId extends string = string> {
  readonly id: TId
  readonly storageKey: string
  readonly bounds: SplitSizeBounds
  readonly open: boolean
  readonly collapsed?: boolean
  readonly collapsedSize?: number
}

/** The room to keep for the surface beside the panes: `wanted`, or down to `least` where the panes would otherwise go under their own minimums. */
export function minPrimaryBesidePanes(containerSize: number | undefined, fixedOverhead: number, wanted: number, least: number, panes: readonly ManagedFlexPane[]): number {
  if (containerSize === undefined) return wanted
  const paneMinimums = panes.reduce((sum, pane) => pane.open ? sum + (pane.collapsed ? pane.collapsedSize ?? 0 : pane.bounds.minSize) : sum, 0)
  return Math.min(wanted, Math.max(least, containerSize - fixedOverhead - paneMinimums))
}

/**
 * Coordinates stacked horizontal docks or dual vertical side rails sharing one primary surface
 * via a single-pass `allocateFlexPanes` call, persisting user-chosen sizes under `varia.split.*`
 * without mutating siblings' stored preferences.
 */
export function useFlexPanes<const TId extends string>(
  containerSize: number | undefined,
  fixedOverhead: number,
  minPrimarySize: number,
  panes: readonly ManagedFlexPane<TId>[]
): Readonly<Record<TId, DockLayoutControl>> {
  const panesRef = useRef(panes)
  panesRef.current = panes

  const [savedSizes, setSavedSizes] = useState<Readonly<Record<string, number>>>(() => {
    const initial: Record<string, number> = {}
    for (const pane of panes) {
      initial[pane.id] = loadSplitSize(pane.storageKey, pane.bounds)
    }
    return initial
  })

  const [activeDrag, setActiveDrag] = useState<FlexPaneDrag | undefined>(undefined)
  const [priorityIds, setPriorityIds] = useState<readonly string[]>([])

  const activeDragKey = activeDrag?.id
  const activeDragStillInteractive = activeDragKey !== undefined
    && panes.some(p => p.id === activeDragKey && p.open && !p.collapsed)
  useEffect(() => {
    if (activeDragKey !== undefined && !activeDragStillInteractive) {
      setActiveDrag(prev => (prev?.id === activeDragKey ? undefined : prev))
    }
  }, [activeDragKey, activeDragStillInteractive])

  const openSpecs = useMemo<readonly FlexPaneSpec[]>(() => {
    const list: FlexPaneSpec[] = []
    for (const pane of panes) {
      if (!pane.open) continue
      list.push({
        id: pane.id,
        desiredSize: savedSizes[pane.id] ?? pane.bounds.defaultSize,
        bounds: pane.bounds,
        collapsed: pane.collapsed,
        collapsedSize: pane.collapsedSize
      })
    }
    return list
  }, [panes, savedSizes])

  const allocations = useMemo(
    () => allocateFlexPanes(containerSize, fixedOverhead, minPrimarySize, openSpecs, activeDrag, priorityIds),
    [containerSize, fixedOverhead, minPrimarySize, openSpecs, activeDrag, priorityIds]
  )

  const handlersRef = useRef(new Map<string, {
    readonly onDragPreview: (size: number | undefined) => void
    readonly onSizeChange: (size: number) => void
    readonly onSizeReset: () => void
  }>())

  const promotePriority = (id: string) => {
    setPriorityIds(prev => (prev[0] === id ? prev : [id, ...prev.filter(entry => entry !== id)]))
  }

  const getHandlers = (id: string) => {
    let entry = handlersRef.current.get(id)
    if (!entry) {
      entry = {
        onDragPreview: (size: number | undefined) => {
          if (size !== undefined) {
            promotePriority(id)
            setActiveDrag({ id, size })
          } else {
            setActiveDrag(prev => (prev?.id === id ? undefined : prev))
          }
        },
        onSizeChange: (size: number) => {
          const spec = panesRef.current.find(p => p.id === id)
          if (!spec) return
          promotePriority(id)
          const clamped = clampSplitSize(size, spec.bounds)
          setSavedSizes(prev => (prev[id] === clamped ? prev : { ...prev, [id]: clamped }))
          saveSplitSize(spec.storageKey, clamped, spec.bounds)
        },
        onSizeReset: () => {
          const spec = panesRef.current.find(p => p.id === id)
          if (!spec) return
          promotePriority(id)
          const next = clampSplitSize(spec.bounds.defaultSize, spec.bounds)
          setSavedSizes(prev => (prev[id] === next ? prev : { ...prev, [id]: next }))
          saveSplitSize(spec.storageKey, next, spec.bounds)
        }
      }
      handlersRef.current.set(id, entry)
    }
    return entry
  }

  const controls: Record<string, DockLayoutControl> = {}
  for (const pane of panes) {
    const alloc = allocations[pane.id]
    const handlers = getHandlers(pane.id)
    controls[pane.id] = {
      size: alloc?.size ?? (savedSizes[pane.id] ?? pane.bounds.defaultSize),
      effectiveMin: alloc?.effectiveMin ?? pane.bounds.minSize,
      effectiveMax: alloc?.effectiveMax ?? pane.bounds.maxSize,
      onDragPreview: handlers.onDragPreview,
      onSizeChange: handlers.onSizeChange,
      onSizeReset: handlers.onSizeReset
    }
  }
  return controls as Readonly<Record<TId, DockLayoutControl>>
}
