import { useLayoutEffect, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { observeResize } from '../../core/windows'

/**
 * The width of a designer's body, undefined until it is first measured. A designer that is not displayed keeps its last width, and
 * one that is displayed again has its new width before it is painted, so its Toolbox never shows for a moment where it has no room.
 */
export function useDesignerWidth(body: RefObject<HTMLElement | null>, mounted: boolean): number | undefined {
  const [width, setWidth] = useState<number | undefined>(undefined)
  useLayoutEffect(() => {
    const element = body.current
    if (!mounted || !element) return
    let displayed = element.clientWidth > 0
    if (displayed) setWidth(element.clientWidth)
    const observer = observeResize(element, () => {
      const next = element.clientWidth, returns = !displayed
      displayed = next > 0
      if (!displayed) return
      if (returns) flushSync(() => setWidth(next))
      else setWidth(next)
    })
    return () => observer.dispose()
  }, [body, mounted])
  return width
}
