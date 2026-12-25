import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { observeResize } from '../core/windows'
import Icon from '../Icon'
import { stepScrollDelta, stripClipState } from './object-inspector'

interface ScrollStripProps {
  readonly label: string
  readonly className: string
  readonly children: ReactNode
  /** Controls after the scrolling ones, always in view. */
  readonly end?: ReactNode
  readonly role?: 'toolbar' | 'group'
  /**
   * Where the scroll arrows go: around the controls, or both at the end of the strip, so one whose content grows once it is
   * shown never moves its controls, nor its arrows when something joins `end`.
   */
  readonly arrows?: 'around' | 'after'
}

/** A single row of mixed controls. Keep the original inputs, popovers and tab order intact at any width. */
export default function ScrollStrip({ label, className, children, end, role = 'toolbar', arrows = 'around' }: ScrollStripProps) {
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

  useLayoutEffect(() => {
    measure()
    const observer = observeResize([strip.current!, viewport.current!, content.current!], measure)
    return () => observer.dispose()
  }, [measure])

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
        view.scrollLeft += stepScrollDelta(view.clientWidth, direction)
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
    {clip.overflow && arrows === 'after' && arrow(-1)}
    {clip.overflow && arrow(1)}
    {arrows === 'around' && pinnedControls}
  </div>
}
