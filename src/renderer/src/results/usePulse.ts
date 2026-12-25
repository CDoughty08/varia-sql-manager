import { useState, type AnimationEvent } from 'react'
import { pulseName } from './operations'

/**
 * The pulse of an element for each refused click `count` counts, once: neither drawing the element again (a query tab
 * shown again, the popover opened) nor moving it to another group plays it. `seen` is what was counted before it was drawn.
 */
export function usePulse(count: number, seen = count): { readonly 'data-pulse': 'a' | 'b' | undefined; readonly onAnimationEnd: (event: AnimationEvent) => void } {
  const [played, setPlayed] = useState(seen)
  // The count started again, so its next click may have a number already played.
  if (count < played) setPlayed(count)
  return { 'data-pulse': count > played ? pulseName(count) : undefined, onAnimationEnd: event => { if (event.target === event.currentTarget) setPlayed(count) } }
}
