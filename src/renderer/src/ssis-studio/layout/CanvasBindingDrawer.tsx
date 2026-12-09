import { useEffect, useState, type ReactNode } from 'react'
import { SplitSash } from '../../kit/ResizableSplit'
import {
  clampSplitSize,
  loadSplitSize,
  saveSplitSize,
  type SplitSizeBounds
} from '../../kit/resizable-split'
import Icon from '../../Icon'

export const CANVAS_BINDING_DRAWER_STORAGE_KEY = 'ssis.canvas.bindingDrawer'

export const CANVAS_BINDING_DRAWER_BOUNDS: SplitSizeBounds = {
  defaultSize: 360,
  minSize: 260,
  maxSize: 560,
  minOtherSize: 260,
  maxShare: 0.48
}

export interface CanvasBindingDrawerProps {
  readonly title: string
  readonly containerWidth: number | undefined
  readonly getContainerWidth: () => number | undefined
  readonly onClose: () => void
  readonly children: ReactNode
}

/**
 * Scoped `position: absolute` overlay drawer anchored inside `.ssis-designer-body` or `.ssis-df-body`,
 * with an absolutely positioned left-edge `SplitSash` (`side="right"` polarity) persisted under `varia.split.ssis.canvas.bindingDrawer`.
 */
export default function CanvasBindingDrawer({
  title,
  containerWidth,
  getContainerWidth,
  onClose,
  children
}: CanvasBindingDrawerProps) {
  const [savedWidth, setSavedWidth] = useState<number>(() =>
    loadSplitSize(CANVAS_BINDING_DRAWER_STORAGE_KEY, CANVAS_BINDING_DRAWER_BOUNDS)
  )
  const [dragWidth, setDragWidth] = useState<number | undefined>(undefined)

  useEffect(() => () => { setDragWidth(undefined) }, [])

  const effectiveWidth = clampSplitSize(dragWidth ?? savedWidth, CANVAS_BINDING_DRAWER_BOUNDS, containerWidth)

  const handleCommit = (next: number) => {
    const clamped = clampSplitSize(next, CANVAS_BINDING_DRAWER_BOUNDS)
    setSavedWidth(clamped)
    saveSplitSize(CANVAS_BINDING_DRAWER_STORAGE_KEY, clamped, CANVAS_BINDING_DRAWER_BOUNDS)
  }

  const handleReset = () => {
    const next = clampSplitSize(CANVAS_BINDING_DRAWER_BOUNDS.defaultSize, CANVAS_BINDING_DRAWER_BOUNDS)
    setSavedWidth(next)
    saveSplitSize(CANVAS_BINDING_DRAWER_STORAGE_KEY, next, CANVAS_BINDING_DRAWER_BOUNDS)
  }

  return <div
    className="ssis-bp-binding-drawer"
    role="complementary"
    aria-label="Linked Script Binding Inspector"
    style={{ width: `${effectiveWidth}px` }}
  >
    <SplitSash
      className="ssis-bp-binding-sash"
      side="right"
      label="Resize Linked Script Binding Inspector"
      value={effectiveWidth}
      bounds={CANVAS_BINDING_DRAWER_BOUNDS}
      containerSize={containerWidth}
      getContainerSize={getContainerWidth}
      onDragPreview={setDragWidth}
      onCommit={handleCommit}
      onReset={handleReset}
    />
    <div className="ssis-bp-binding-drawer-inner">
      <div className="ssis-bp-binding-drawer-bar">
        <span className="ssis-bp-binding-drawer-title">
          <Icon name="link" />
          <span>{title}</span>
        </span>
        <button
          type="button"
          className="ui-button icon-button"
          aria-label="Close Binding Inspector"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      {children}
    </div>
  </div>
}
