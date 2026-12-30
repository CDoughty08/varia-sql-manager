import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { observeResize } from '../core/windows'
import Icon from '../Icon'
import { useScrollRow } from './Chip'
import { revealSelectedTabOffset, stepScrollDelta, stripClipState } from './object-inspector'

interface ScrollStripProps {
  readonly label: string
  readonly className: string
  readonly children: ReactNode
  /** Controls after the scrolling ones, always in view. */
  readonly end?: ReactNode
  readonly role?: 'toolbar' | 'group'
  /** A narrow strip with readable text must not skip any of it between steps. */
  readonly overlapSteps?: boolean
  /**
   * Where the scroll arrows go: around the controls, or both at the end of the strip, so one whose content grows once it is
   * shown never moves its controls, nor its arrows when something joins `end`. `between` puts both before `end`, so neither
   * the controls nor `end` move as the arrows come and go.
   */
  readonly arrows?: 'around' | 'after' | 'between'
  /** Finds the row's chosen items (a selected tab, a pressed chip). One of them stays in view as the row narrows or the choice
   *  changes, and a plain wheel moves such a row. */
  readonly chosen?: string
}

/** A single row of mixed controls. Keep the original inputs, popovers and tab order intact at any width. */
export default function ScrollStrip({ label, className, children, end, role = 'toolbar', arrows = 'around', chosen, overlapSteps }: ScrollStripProps) {
  const strip = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const pinned = useRef<HTMLDivElement>(null)
  const [clip, setClip] = useState({ overflow: false, start: false, end: false })

  const measure = useCallback(() => {
    const bar = strip.current, view = viewport.current, row = content.current
    if (!bar || !view || !row) return
    // Measure against the entire bar, less what stays in view, so widening it can remove both arrows in one step.
    const { start, end } = stripClipState(view)
    const overflow = row.offsetWidth > bar.clientWidth - (pinned.current?.offsetWidth ?? 0) + 1
    setClip(prev => prev.start === start && prev.end === end && prev.overflow === overflow ? prev : { start, end, overflow })
  }, [])

  const reveal = useCallback(() => {
    const view = viewport.current, row = content.current
    if (!view || !row || !chosen) return
    const from = row.getBoundingClientRect().left
    const boxes = [...row.querySelectorAll(chosen)].map(item => { const box = item.getBoundingClientRect(); return { left: box.left - from, width: box.width } })
    const seen = (box: { left: number; width: number }) => box.left >= view.scrollLeft - 1 && box.left + box.width <= view.scrollLeft + view.clientWidth + 1
    if (boxes.length && !boxes.some(seen)) view.scrollLeft = revealSelectedTabOffset(view, boxes[0]!)
  }, [chosen])

  useLayoutEffect(() => {
    // Only a new width brings the choice back: content that grows (a count) leaves a row the user scrolled alone.
    let width: number | undefined
    const changed = () => {
      const now = viewport.current!.clientWidth
      if (now !== width) { width = now; reveal() }
      measure()
    }
    changed()
    const observer = observeResize([strip.current!, viewport.current!, content.current!], changed)
    return () => observer.dispose()
  }, [measure, reveal])

  const last = useRef<readonly Element[]>([])
  useLayoutEffect(() => {
    const row = content.current
    if (!row || !chosen) return
    const now = [...row.querySelectorAll(chosen)]
    if (now.length === last.current.length && now.every((item, index) => item === last.current[index])) return
    last.current = now
    // A chip pressed in the row itself is where the user is: the row stays still under the pointer. A chosen tab comes whole.
    if (!row.contains(row.ownerDocument.activeElement) || now[0]?.getAttribute('role') === 'tab') reveal()
  })

  useScrollRow(viewport, !!chosen)

  const arrow = (direction: -1 | 1) => {
    const left = direction === -1
    const title = `Scroll ${label} ${left ? 'left' : 'right'}`
    // Native disabled would discard keyboard focus as soon as the arrow reaches its edge.
    const blocked = left ? !clip.start : !clip.end
    return <button type="button" className="icon-button" aria-label={title} title={title}
      aria-disabled={blocked || undefined} tabIndex={blocked ? -1 : undefined}
      onClick={() => {
        if (blocked) return
        const view = viewport.current!
        view.scrollLeft += overlapSteps ? direction * Math.ceil(view.clientWidth / 2) : stepScrollDelta(view.clientWidth, direction)
      }}>
      <Icon name={left ? 'chevron-left' : 'chevron-right'} />
    </button>
  }

  const pinnedControls = end && <div ref={pinned} className="scroll-strip-end">{end}</div>
  return <div ref={strip} role={role} aria-label={label} className={`scroll-strip ${className}`}>
    {clip.overflow && arrows === 'around' && arrow(-1)}
    <div ref={viewport} className="scroll-strip-viewport" onScroll={measure}
      data-clip-start={clip.start || undefined} data-clip-end={clip.end || undefined}>
      <div ref={content} className="scroll-strip-content">{children}</div>
    </div>
    {arrows === 'after' && pinnedControls}
    {clip.overflow && arrows !== 'around' && arrow(-1)}
    {clip.overflow && arrow(1)}
    {arrows !== 'after' && pinnedControls}
  </div>
}
