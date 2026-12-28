import { useCallback, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react'
import { watchCovered } from '../core/windows'
import Icon from '../Icon'
import { pinnedServerLines, type PinnedBand } from './tree-model'

function Overflow({ edge, overflow, lined, renderServer }: {
  edge: 'top' | 'bottom'; overflow: readonly number[]; /** Whether the line between it and the servers is its own. */ lined: boolean; renderServer(index: number, menu: boolean, lines: string): ReactNode
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const direction = edge === 'top' ? 'above' : 'below'
  const focusFirst = useCallback(() => {
    if (trigger.current?.ownerDocument.activeElement === trigger.current) panel.current?.querySelector('button')?.focus()
  }, [])
  useLayoutEffect(() => {
    if (!open) return
    focusFirst()
    const covered = watchCovered(trigger.current, () => panel.current?.hidePopover())
    return () => covered.dispose()
  }, [focusFirst, open])
  const blur = (event: FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget, menu = panel.current
    if (next && next !== trigger.current && menu?.matches(':popover-open') && !menu.contains(next)) menu.hidePopover()
  }
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    // Let Tab continue from the invoker after the browser dismisses the menu and restores its focus.
    if (event.key === 'Tab') { event.currentTarget.hidePopover(); return }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [...event.currentTarget.querySelectorAll('button')], count = items.length
    const index = items.findIndex(button => button === button.ownerDocument.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : (index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count
    event.preventDefault()
    items[next]?.focus()
  }
  return <>
    <button ref={trigger} type="button" className="explorer-pin-more" data-lined={lined ? '' : undefined} popoverTarget={id} aria-controls={id} aria-expanded={open} aria-haspopup="menu" onBlur={blur}>
      <span>… {overflow.length} more {direction}</span><Icon name={edge === 'top' ? 'chevron-down' : 'chevron-up'} />
    </button>
    <div ref={panel} id={id} className="explorer-pin-menu" popover="auto" role="menu" aria-label={`More servers ${direction}`}
      onToggle={event => {
        const shown = event.newState === 'open'
        setOpen(shown)
        // A close followed by a quick reopen can arrive as one toggle. The items may already be rendered.
        if (shown) focusFirst()
      }} onKeyDown={navigate} onBlur={blur}>
      {open && overflow.map((index, at) => renderServer(index, true, pinnedServerLines('top', { headers: overflow, overflow: [] }, at)))}
    </div>
  </>
}

/** Pinned shortcuts sit outside the ARIA tree. The overflow is a light-dismiss popover, including in a popout window. */
export default function ExplorerPinnedBand({ edge, band: pinned, onWheel, renderServer }: {
  edge: 'top' | 'bottom'; band: PinnedBand; onWheel(event: WheelEvent): void; renderServer(index: number, menu: boolean, lines: string, top?: number): ReactNode
}) {
  const { headers, offsets, overflow, overflowHeight, height } = pinned
  const band = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = band.current
    // Keep the non-passive listener off the scrollable tree so Chromium can scroll it directly.
    element?.addEventListener('wheel', onWheel, { passive: false })
    return () => element?.removeEventListener('wheel', onWheel)
  }, [onWheel])
  // The first server above the tree draws the line in its own color, except while it slides under the overflow row.
  const more = overflow.length > 0 && <div className="explorer-pin-overflow" style={{ height: overflowHeight }}><Overflow edge={edge} overflow={overflow} lined={edge === 'bottom' || offsets[0] !== overflowHeight} renderServer={renderServer} /></div>
  return <div ref={band} className="explorer-pin-band" style={{ height }} data-edge={edge} role="group" aria-label={edge === 'top' ? 'Servers above' : 'Servers below'}>
    {edge === 'top' && more}
    {headers.map((index, at) => renderServer(index, false, pinnedServerLines(edge, pinned, at), offsets[at]))}
    {edge === 'bottom' && more}
  </div>
}
