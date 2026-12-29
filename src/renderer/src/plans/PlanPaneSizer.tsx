import { SplitSash } from '../kit/ResizableSplit'
import { clampSplitWidth, type SplitBounds } from '../kit/resizable-split'

/** With `room`, the width of the plan's body, a pane takes at most this share of it, so the graph has the largest part beside both
 * panes. A body too narrow for that still gives each pane its minimum. */
const sharedPart = 0.3
const paneBounds = (minimum: number, defaultWidth: number, room: number | undefined): SplitBounds =>
  ({ defaultWidth, minWidth: minimum, maxWidth: 600, minOtherWidth: 0, ...room === undefined ? {} : { maxShare: sharedPart } })
/** The width a pane is drawn with: the one the user chose, which stays theirs for a wider plan. */
export const planPaneWidth = (value: number, minimum: number, room: number | undefined): number =>
  room === undefined ? value : clampSplitWidth(value, paneBounds(minimum, value, room), room)

/** Pointer capture follows the element into popout documents. Save only a completed gesture. */
export function PlanPaneSizer({
  name, value, minimum, defaultWidth = value, room, reverse = false, resize, commit
}: {
  name: string
  value: number
  minimum: number
  defaultWidth?: number
  /** The width the pane shares with the graph and the other pane, where it may take only its part of it. */
  room?: number
  reverse?: boolean
  resize(value: number): void
  commit(value: number): void
}) {
  return (
    <SplitSash
      className="plan-pane-sizer"
      side={reverse ? 'right' : 'left'}
      label={`Resize plan ${name}`}
      value={value}
      bounds={paneBounds(minimum, defaultWidth, room)}
      containerWidth={room}
      step={16}
      shiftStep={32}
      homeAction="min"
      endToMax
      revertOnCancel
      focusOnPointerDown
      onDragPreview={next => { if (next !== undefined) resize(next) }}
      onDragCancel={resize}
      onCommit={next => { resize(next); commit(next) }}
      onReset={() => { resize(defaultWidth); commit(defaultWidth) }}
    />
  )
}
