// Pure geometry, clamping, keyboard stepping, multi-pane allocation, and localStorage persistence for ResizableSplit, ResizableDock, and SplitSash.
export interface SplitBounds {
  readonly defaultWidth: number
  readonly minWidth: number
  readonly maxWidth: number
  readonly minOtherWidth: number
  /** Optional maximum fraction of container width (0 < maxShare <= 1), e.g. 0.48 for Vitals or 0.42 for Options. */
  readonly maxShare?: number
}

export interface SplitSizeBounds {
  readonly defaultSize: number
  readonly minSize: number
  readonly maxSize: number
  readonly minOtherSize: number
  /** Optional maximum fraction of container size (0 < maxShare <= 1), e.g. 0.48 for Vitals or 0.72 for docks. */
  readonly maxShare?: number
}

export type SplitSide = 'left' | 'right'
export type SplitEdge = 'left' | 'right' | 'top' | 'bottom'
export type SplitOrientation = 'vertical' | 'horizontal'

export interface SplitKeyOptions {
  readonly step?: number
  readonly shiftStep?: number
  readonly homeAction?: 'default' | 'min'
  readonly endToMax?: boolean
  readonly minOverride?: number
  readonly maxOverride?: number
}

export interface SplitClampOverrides {
  readonly minOverride?: number
  readonly maxOverride?: number
}

export interface FlexPaneSpec {
  readonly id: string
  readonly desiredSize: number
  readonly bounds: SplitSizeBounds
  readonly collapsed?: boolean
  readonly collapsedSize?: number
}

export interface FlexPaneDrag {
  readonly id: string
  readonly size: number
}

export interface FlexPaneAllocation {
  readonly id: string
  readonly size: number
  readonly effectiveMin: number
  readonly effectiveMax: number
  readonly collapsed: boolean
}

export const splitLimits = {
  step: 12,
  shiftStep: 24,
  storagePrefix: 'varia.split.'
} as const

const COMPRESSED_PANE_FLOOR = 34

const splitStorage = (): Storage | undefined => {
  try { return globalThis.localStorage } catch { return undefined }
}

/** Derives separator orientation from the docked edge (`left`/`right` -> `vertical`, `top`/`bottom` -> `horizontal`). */
export function splitOrientation(side: SplitEdge): SplitOrientation {
  return side === 'left' || side === 'right' ? 'vertical' : 'horizontal'
}

/** Normalizes legacy width-named `SplitBounds` or axis-agnostic `SplitSizeBounds` into `SplitSizeBounds`. */
export function normalizeSplitBounds(bounds: SplitBounds | SplitSizeBounds): SplitSizeBounds {
  if ('defaultSize' in bounds) return bounds
  return {
    defaultSize: bounds.defaultWidth,
    minSize: bounds.minWidth,
    maxSize: bounds.maxWidth,
    minOtherSize: bounds.minOtherWidth,
    maxShare: bounds.maxShare
  }
}

/** Normalizes a split ID or storage key into `varia.split.<id>`. */
export function splitStorageKey(storageKey: string): string {
  return storageKey.startsWith(splitLimits.storagePrefix) ? storageKey : `${splitLimits.storagePrefix}${storageKey}`
}

function splitMaxShareCap(bounds: Pick<SplitSizeBounds, 'maxShare'>, containerSize: number): number {
  return bounds.maxShare !== undefined && Number.isFinite(bounds.maxShare) && bounds.maxShare > 0
    ? Math.floor(containerSize * bounds.maxShare)
    : Number.POSITIVE_INFINITY
}

/** Maximum pane size (px) that keeps at least `minOtherSize` and respects optional `maxShare` when container size is known. */
export function dynamicSplitSizeMax(
  bounds: Pick<SplitSizeBounds, 'minSize' | 'maxSize' | 'minOtherSize' | 'maxShare'>,
  containerSize?: number
): number {
  const fixedMax = Math.max(bounds.minSize, bounds.maxSize)
  if (containerSize === undefined || !Number.isFinite(containerSize) || containerSize <= 0) return fixedMax
  const cap = Math.min(fixedMax, Math.floor(containerSize - bounds.minOtherSize), splitMaxShareCap(bounds, containerSize))
  return Math.max(bounds.minSize, cap)
}

/** Maximum rail width (px) that keeps at least `minOtherWidth` and respects optional `maxShare` when container width is known. */
export function dynamicSplitMax(
  bounds: Pick<SplitBounds, 'minWidth' | 'maxWidth' | 'minOtherWidth' | 'maxShare'>,
  containerWidth?: number
): number {
  return dynamicSplitSizeMax({
    minSize: bounds.minWidth,
    maxSize: bounds.maxWidth,
    minOtherSize: bounds.minOtherWidth,
    maxShare: bounds.maxShare
  }, containerWidth)
}

/** Clamps a pane size (px) to `[min, max]`, falling back to `defaultSize` when non-finite. */
export function clampSplitSize(
  size: number,
  bounds: SplitSizeBounds,
  containerSize?: number,
  overrides?: SplitClampOverrides
): number {
  const min = overrides?.minOverride !== undefined && Number.isFinite(overrides.minOverride)
    ? Math.max(0, Math.round(overrides.minOverride))
    : bounds.minSize
  const baseMax = overrides?.maxOverride !== undefined && Number.isFinite(overrides.maxOverride)
    ? Math.max(0, Math.round(overrides.maxOverride))
    : dynamicSplitSizeMax(bounds, containerSize)
  const max = Math.max(min, baseMax)
  const fallback = Number.isFinite(bounds.defaultSize) ? Math.round(bounds.defaultSize) : min
  const raw = Number.isFinite(size) ? Math.round(size) : fallback
  return Math.max(min, Math.min(max, raw))
}

/** Clamps a rail width (px) to `[minWidth, dynamicSplitMax(bounds, containerWidth)]`, falling back to `defaultWidth` when non-finite. */
export function clampSplitWidth(width: number, bounds: SplitBounds, containerWidth?: number): number {
  return clampSplitSize(width, normalizeSplitBounds(bounds), containerWidth)
}

/** Reads a persisted pane size from `localStorage` safely, clamping and falling back to `defaultSize` on missing/corrupt values. */
export function loadSplitSize(storageKey: string, bounds: SplitSizeBounds, containerSize?: number): number {
  try {
    const raw = splitStorage()?.getItem(splitStorageKey(storageKey))
    if (raw === null || raw === undefined || raw.trim() === '') return clampSplitSize(bounds.defaultSize, bounds, containerSize)
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? clampSplitSize(parsed, bounds, containerSize) : clampSplitSize(bounds.defaultSize, bounds, containerSize)
  } catch {
    return clampSplitSize(bounds.defaultSize, bounds, containerSize)
  }
}

/** Reads a persisted rail width from `localStorage` safely, clamping and falling back to `defaultWidth` on missing/corrupt values. */
export function loadSplitWidth(storageKey: string, bounds: SplitBounds, containerWidth?: number): number {
  return loadSplitSize(storageKey, normalizeSplitBounds(bounds), containerWidth)
}

/** Saves a pane size to `localStorage` safely, clamping to fixed `[minSize, maxSize]` and ignoring unavailable storage. */
export function saveSplitSize(storageKey: string, size: number, bounds: SplitSizeBounds): void {
  if (!Number.isFinite(size)) return
  try {
    splitStorage()?.setItem(splitStorageKey(storageKey), String(clampSplitSize(size, bounds)))
  } catch { /* Ignored when storage is unavailable or quota-limited. */ }
}

/** Saves a rail width to `localStorage` safely, clamping to fixed `[minWidth, maxWidth]` and ignoring unavailable storage. */
export function saveSplitWidth(storageKey: string, width: number, bounds: SplitBounds): void {
  saveSplitSize(storageKey, width, normalizeSplitBounds(bounds))
}

/** Computes the next pane size (px) for a keyboard resize gesture on the separator, or `undefined` if unhandled. */
export function splitSizeKey(
  size: number,
  key: string,
  side: SplitEdge,
  bounds: SplitSizeBounds,
  containerSize?: number,
  shiftKey = false,
  options: SplitKeyOptions = {}
): number | undefined {
  const resolvedMin = options.minOverride !== undefined && Number.isFinite(options.minOverride)
    ? Math.max(0, Math.round(options.minOverride))
    : bounds.minSize
  const resolvedMax = Math.max(
    resolvedMin,
    options.maxOverride !== undefined && Number.isFinite(options.maxOverride)
      ? Math.max(0, Math.round(options.maxOverride))
      : dynamicSplitSizeMax(bounds, containerSize)
  )
  if (key === 'Home') {
    return options.homeAction === 'min'
      ? resolvedMin
      : clampSplitSize(bounds.defaultSize, bounds, containerSize, { minOverride: resolvedMin, maxOverride: resolvedMax })
  }
  if (key === 'End' && options.endToMax) {
    return resolvedMax
  }
  const orientation = splitOrientation(side)
  const step = shiftKey ? (options.shiftStep ?? splitLimits.shiftStep) : (options.step ?? splitLimits.step)
  let delta: number
  if (orientation === 'vertical') {
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return undefined
    const direction = key === 'ArrowRight' ? 1 : -1
    delta = side === 'left' ? direction * step : -direction * step
  } else {
    if (key !== 'ArrowUp' && key !== 'ArrowDown') return undefined
    const direction = key === 'ArrowDown' ? 1 : -1
    delta = side === 'top' ? direction * step : -direction * step
  }
  return clampSplitSize(size + delta, bounds, containerSize, { minOverride: resolvedMin, maxOverride: resolvedMax })
}

/** Computes the next rail width (px) for a keyboard resize gesture on the separator, or `undefined` if unhandled. */
export function splitWidthKey(
  width: number,
  key: string,
  side: SplitSide,
  bounds: SplitBounds,
  containerWidth?: number,
  shiftKey = false,
  options: SplitKeyOptions = {}
): number | undefined {
  return splitSizeKey(width, key, side, normalizeSplitBounds(bounds), containerWidth, shiftKey, options)
}

/**
 * Maximum draggable size (px) for one open pane in a multi-pane container, reserving `fixedOverhead`, `minPrimarySize`,
 * collapsed siblings (`collapsedTotal`), and open siblings' minimum sizes (`otherOpenMinSum`) so drags claim sibling slack smoothly.
 */
export function paneDragMax(
  containerSize: number | undefined,
  fixedOverhead: number,
  minPrimarySize: number,
  collapsedTotal: number,
  otherOpenMinSum: number,
  bounds: Pick<SplitSizeBounds, 'minSize' | 'maxSize' | 'maxShare'>,
  minFloor: number = bounds.minSize
): number {
  const safeFloor = Number.isFinite(minFloor) ? Math.max(0, Math.round(minFloor)) : bounds.minSize
  if (containerSize === undefined || !Number.isFinite(containerSize) || containerSize <= 0) {
    return Math.max(safeFloor, bounds.maxSize)
  }
  const safeOverhead = Number.isFinite(fixedOverhead) ? Math.max(0, fixedOverhead) : 0
  const safeMinPrimary = Number.isFinite(minPrimarySize) ? Math.max(0, minPrimarySize) : 0
  const safeCollapsed = Number.isFinite(collapsedTotal) ? Math.max(0, collapsedTotal) : 0
  const safeOtherMin = Number.isFinite(otherOpenMinSum) ? Math.max(0, otherOpenMinSum) : 0
  const budget = Math.max(0, containerSize - safeOverhead - safeMinPrimary - safeCollapsed)
  const shareCap = splitMaxShareCap(bounds, containerSize)
  return Math.max(safeFloor, Math.min(bounds.maxSize, shareCap, Math.floor(budget - safeOtherMin)))
}

function resolveDesiredSize(pane: FlexPaneSpec, activeDrag?: FlexPaneDrag): number {
  const candidate = activeDrag && activeDrag.id === pane.id ? activeDrag.size : pane.desiredSize
  if (Number.isFinite(candidate)) return Math.round(candidate)
  return Number.isFinite(pane.bounds.defaultSize) ? Math.round(pane.bounds.defaultSize) : pane.bounds.minSize
}

/**
 * Single-pass deterministic allocator for stacked horizontal docks or dual vertical side rails sharing one primary surface.
 * Preserves `minPrimarySize` in normal and short viewports without mutating siblings' persisted preferences.
 */
export function allocateFlexPanes(
  containerSize: number | undefined,
  fixedOverhead: number,
  minPrimarySize: number,
  panes: readonly FlexPaneSpec[],
  activeDrag?: FlexPaneDrag,
  priorityIds?: readonly string[]
): Record<string, FlexPaneAllocation> {
  const result: Record<string, FlexPaneAllocation> = {}
  const openPanes: FlexPaneSpec[] = []
  let collapsedTotal = 0

  for (const pane of panes) {
    if (pane.collapsed) {
      const cSize = pane.collapsedSize !== undefined && Number.isFinite(pane.collapsedSize)
        ? Math.max(0, Math.round(pane.collapsedSize))
        : 0
      collapsedTotal += cSize
      result[pane.id] = { id: pane.id, size: cSize, effectiveMin: cSize, effectiveMax: cSize, collapsed: true }
    } else {
      openPanes.push(pane)
    }
  }

  if (openPanes.length === 0) return result

  // Branch 1: hidden / unmeasured container guard — never compress hidden panes to the 34 px floor.
  if (containerSize === undefined || !Number.isFinite(containerSize) || containerSize <= 0) {
    for (const pane of openPanes) {
      const min = pane.bounds.minSize
      const max = Math.max(min, pane.bounds.maxSize)
      const size = Math.max(min, Math.min(max, resolveDesiredSize(pane, activeDrag)))
      result[pane.id] = { id: pane.id, size, effectiveMin: min, effectiveMax: max, collapsed: false }
    }
    return result
  }

  const safeOverhead = Number.isFinite(fixedOverhead) ? Math.max(0, fixedOverhead) : 0
  const safeMinPrimary = Number.isFinite(minPrimarySize) ? Math.max(0, minPrimarySize) : 0
  const budget = Math.max(0, containerSize - safeOverhead - safeMinPrimary - collapsedTotal)
  let sumMin = 0
  for (const pane of openPanes) sumMin += pane.bounds.minSize

  // Branch 2: short-viewport compression (sum(minSize) > budget) — compress proportionally toward 34 px floor.
  if (sumMin > budget) {
    const floors = openPanes.map(pane => Math.min(pane.bounds.minSize, COMPRESSED_PANE_FLOOR))
    let sumFloor = 0
    for (const f of floors) sumFloor += f
    const availableAboveFloor = Math.max(0, budget - sumFloor)
    const minAboveFloor = Math.max(1, sumMin - sumFloor)
    for (let i = 0; i < openPanes.length; i++) {
      const pane = openPanes[i]
      const floor = floors[i]
      const size = floor + Math.floor((pane.bounds.minSize - floor) * availableAboveFloor / minAboveFloor)
      result[pane.id] = {
        id: pane.id,
        size,
        effectiveMin: Math.min(pane.bounds.minSize, size),
        effectiveMax: size,
        collapsed: false
      }
    }
    return result
  }

  // Branch 3: normal slack allocation (sum(minSize) <= budget).
  const openById = new Map<string, FlexPaneSpec>()
  const shareCaps = new Map<string, number>()
  const clampedDesired = new Map<string, number>()
  let sumClampedDesired = 0
  for (const pane of openPanes) {
    openById.set(pane.id, pane)
    const shareCap = splitMaxShareCap(pane.bounds, containerSize)
    shareCaps.set(pane.id, shareCap)
    const desired = resolveDesiredSize(pane, activeDrag)
    // Outer Math.max prevents an inverted clamp when maxShareCap < minSize.
    const clamped = Math.max(pane.bounds.minSize, Math.min(pane.bounds.maxSize, shareCap, desired))
    clampedDesired.set(pane.id, clamped)
    sumClampedDesired += clamped
  }

  const allocated = new Map<string, number>()
  if (sumClampedDesired <= budget) {
    for (const pane of openPanes) allocated.set(pane.id, clampedDesired.get(pane.id)!)
  } else {
    const prioritized: FlexPaneSpec[] = []
    const seen = new Set<string>()
    if (activeDrag && openById.has(activeDrag.id)) {
      prioritized.push(openById.get(activeDrag.id)!)
      seen.add(activeDrag.id)
    }
    if (priorityIds) {
      for (const id of priorityIds) {
        if (!seen.has(id) && openById.has(id)) {
          prioritized.push(openById.get(id)!)
          seen.add(id)
        }
      }
    }

    let remainingBudget = budget
    let unallocatedMinSum = sumMin
    for (const pane of prioritized) {
      const otherUnallocatedMin = unallocatedMinSum - pane.bounds.minSize
      const shareCap = shareCaps.get(pane.id)!
      const desired = clampedDesired.get(pane.id)!
      const size = Math.max(
        pane.bounds.minSize,
        Math.min(pane.bounds.maxSize, shareCap, Math.floor(remainingBudget - otherUnallocatedMin), desired)
      )
      allocated.set(pane.id, size)
      remainingBudget -= size
      unallocatedMinSum = otherUnallocatedMin
    }

    const remaining = openPanes.filter(pane => !allocated.has(pane.id))
    if (remaining.length > 0) {
      let remainingDesiredSum = 0
      for (const pane of remaining) remainingDesiredSum += clampedDesired.get(pane.id)!
      if (remainingDesiredSum <= remainingBudget) {
        for (const pane of remaining) allocated.set(pane.id, clampedDesired.get(pane.id)!)
      } else {
        const remainingSlack = Math.max(0, Math.floor(remainingBudget - unallocatedMinSum))
        const desiredSlacks = remaining.map(pane => Math.max(0, clampedDesired.get(pane.id)! - pane.bounds.minSize))
        let totalDesiredSlack = 0
        for (const slack of desiredSlacks) totalDesiredSlack += slack

        if (totalDesiredSlack <= 0 || remainingSlack <= 0) {
          for (const pane of remaining) allocated.set(pane.id, pane.bounds.minSize)
        } else {
          const shares = remaining.map((pane, idx) => {
            const desiredSlack = desiredSlacks[idx]
            const exact = (remainingSlack * desiredSlack) / totalDesiredSlack
            const floor = Math.min(desiredSlack, Math.floor(exact))
            return { pane, desiredSlack, floor, frac: exact - floor, idx }
          })
          let distributed = 0
          for (const entry of shares) distributed += entry.floor
          let leftover = remainingSlack - distributed
          if (leftover > 0) {
            const byRemainder = [...shares].sort((a, b) => (b.frac - a.frac) || (a.idx - b.idx))
            for (const entry of byRemainder) {
              if (leftover <= 0) break
              if (entry.floor < entry.desiredSlack) {
                entry.floor++
                leftover--
              }
            }
          }
          for (const entry of shares) {
            allocated.set(entry.pane.id, entry.pane.bounds.minSize + entry.floor)
          }
        }
      }
    }
  }

  for (const pane of openPanes) {
    const otherOpenMinSum = sumMin - pane.bounds.minSize
    const effectiveMin = pane.bounds.minSize
    const effectiveMax = paneDragMax(
      containerSize,
      safeOverhead,
      safeMinPrimary,
      collapsedTotal,
      otherOpenMinSum,
      pane.bounds,
      effectiveMin
    )
    result[pane.id] = {
      id: pane.id,
      size: allocated.get(pane.id)!,
      effectiveMin,
      effectiveMax,
      collapsed: false
    }
  }

  return result
}

/** Returns whether the split should stack vertically without a horizontal sash at the current container width. */
export function isSplitNarrowStacked(containerWidth: number | undefined, narrowStackWidth?: number): boolean {
  return narrowStackWidth !== undefined && containerWidth !== undefined && Number.isFinite(containerWidth) && containerWidth > 0 && containerWidth <= narrowStackWidth
}
