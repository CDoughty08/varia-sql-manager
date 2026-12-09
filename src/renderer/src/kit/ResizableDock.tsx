import {
  useEffect, useLayoutEffect, useRef, useState,
  type AriaRole, type CSSProperties, type ReactNode, type RefObject
} from 'react'
import { observeResize } from '../core/windows'
import { SplitSash } from './ResizableSplit'
import {
  clampSplitSize, loadSplitSize, saveSplitSize,
  type SplitSizeBounds
} from './resizable-split'

export type DockSide = 'top' | 'bottom'

type DataAttributes = {
  readonly [key: `data-${string}`]: string | number | boolean | undefined
}

export interface ResizableDockProps extends DataAttributes {
  readonly id?: string
  readonly as?: 'div' | 'section' | 'aside'
  readonly className?: string
  readonly sashClassName?: string
  readonly style?: CSSProperties
  readonly role?: AriaRole
  readonly 'aria-label'?: string
  readonly 'aria-labelledby'?: string
  readonly side: DockSide
  readonly label: string
  readonly defaultSize: number
  readonly minSize: number
  readonly maxSize: number
  readonly minOtherSize: number
  readonly maxShare?: number
  readonly step?: number
  readonly shiftStep?: number
  readonly homeAction?: 'default' | 'min'
  readonly endToMax?: boolean
  readonly disabled?: boolean
  readonly collapsed?: boolean
  readonly storageKey?: string
  readonly containerRef?: RefObject<HTMLElement | null>
  readonly size?: number
  readonly effectiveMin?: number
  readonly effectiveMax?: number
  readonly sashTitle?: string | null
  readonly onDragPreview?: (size: number | undefined) => void
  readonly onSizeChange?: (size: number) => void
  readonly onSizeReset?: () => void
  readonly onContainerSizeChange?: (size: number | undefined) => void
  readonly children: ReactNode
}

/**
 * Reusable horizontal (`top`/`bottom`) dock owning its sized flex item directly via a React Fragment
 * (`[SplitSash, Dock]` for `bottom`, `[Dock, SplitSash]` for `top`).
 *
 * - Controlled mode (`size !== undefined`): renders `size` directly as inline `height` with zero internal
 *   `observeResize`, zero local drag state, and zero re-clamping against `minSize` so multi-pane controllers
 *   (`allocateFlexPanes`) drive compressed sizes and live sibling updates cleanly.
 * - Self-persisted mode (`size === undefined`): persists under `storageKey` (`varia.split.<id>`), observes
 *   `containerRef?.current ?? dock.parentElement` via popout-safe `observeResize`, clamps dynamically, and
 *   supports keyboard + double-click reset.
 * - Collapsible mode (`collapsed === true`): hides the sash, omits inline `height`, and never mutates `localStorage`.
 */
export default function ResizableDock({
  id, as = 'div', className, sashClassName, style, role,
  'aria-label': ariaLabel, 'aria-labelledby': ariaLabelledBy,
  side, label, defaultSize, minSize, maxSize, minOtherSize, maxShare,
  step, shiftStep, homeAction = 'default', endToMax = false, disabled = false,
  collapsed = false, storageKey, containerRef, size, effectiveMin, effectiveMax, sashTitle,
  onDragPreview, onSizeChange, onSizeReset, onContainerSizeChange, children, ...dataAttrs
}: ResizableDockProps) {
  const bounds: SplitSizeBounds = { defaultSize, minSize, maxSize, minOtherSize, maxShare }
  const controlled = size !== undefined
  const dockRef = useRef<HTMLElement | null>(null)
  const [containerSize, setContainerSize] = useState<number | undefined>(undefined)
  const containerCbRef = useRef(onContainerSizeChange)
  containerCbRef.current = onContainerSizeChange

  useLayoutEffect(() => {
    if (controlled || collapsed) {
      setContainerSize(undefined)
      return
    }
    const target = containerRef?.current ?? dockRef.current?.parentElement
    if (!target) return
    const measure = () => {
      const measured = target.clientHeight
      const next = measured > 0 ? measured : undefined
      setContainerSize(next)
      containerCbRef.current?.(next)
    }
    measure()
    const observer = observeResize(target, measure)
    return () => observer.dispose()
  }, [controlled, collapsed, containerRef])

  const [storedSize, setStoredSize] = useState<number>(() => {
    if (controlled) return clampSplitSize(defaultSize, bounds)
    return storageKey ? loadSplitSize(storageKey, bounds) : clampSplitSize(defaultSize, bounds)
  })
  useEffect(() => {
    if (controlled) return
    setStoredSize(storageKey ? loadSplitSize(storageKey, bounds) : clampSplitSize(defaultSize, bounds))
  }, [controlled, storageKey, defaultSize, minSize, maxSize, minOtherSize, maxShare])

  const [dragSize, setDragSize] = useState<number | undefined>(undefined)

  useEffect(() => {
    if (collapsed || controlled) setDragSize(undefined)
  }, [collapsed, controlled])

  const renderedSize = controlled
    ? size
    : clampSplitSize(dragSize ?? storedSize, bounds, containerSize)

  const handleCommit = (next: number) => {
    if (controlled) {
      onSizeChange?.(next)
      return
    }
    const clamped = clampSplitSize(next, bounds)
    setStoredSize(clamped)
    if (storageKey) saveSplitSize(storageKey, clamped, bounds)
  }

  const handleReset = () => {
    if (controlled) {
      if (onSizeReset) onSizeReset()
      else onSizeChange?.(clampSplitSize(defaultSize, bounds))
      return
    }
    const next = clampSplitSize(defaultSize, bounds)
    setStoredSize(next)
    if (storageKey) saveSplitSize(storageKey, next, bounds)
  }

  const sashEl = (
    <SplitSash
      className={sashClassName}
      side={side}
      label={label}
      value={renderedSize}
      bounds={bounds}
      containerSize={controlled ? undefined : containerSize}
      getContainerSize={controlled
        ? undefined
        : () => (containerRef?.current ?? dockRef.current?.parentElement)?.clientHeight || containerSize}
      effectiveMin={controlled ? effectiveMin : undefined}
      effectiveMax={controlled ? effectiveMax : undefined}
      step={step}
      shiftStep={shiftStep}
      homeAction={homeAction}
      endToMax={endToMax}
      disabled={disabled}
      title={sashTitle}
      onDragPreview={controlled ? onDragPreview : setDragSize}
      onCommit={handleCommit}
      onReset={handleReset}
    />
  )

  const DockTag = as
  const dockStyle: CSSProperties | undefined = collapsed
    ? style
    : { ...style, height: `${renderedSize}px` }

  return (
    <>
      {!collapsed && side === 'bottom' && sashEl}
      <DockTag
        ref={dockRef as never}
        id={id}
        className={['varia-split-dock', className].filter(Boolean).join(' ')}
        role={role}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        style={dockStyle}
        {...dataAttrs}
      >
        {children}
      </DockTag>
      {!collapsed && side === 'top' && sashEl}
    </>
  )
}
