import { useLayoutEffect, useRef, type RefObject } from 'react'

/** For something that goes away by itself while it may hold the focus: `onFocusLost` then places the focus, which would
 *  otherwise be left on the page, where keys reach nothing. */
export function useFocusLost<T extends HTMLElement>(onFocusLost?: () => void): RefObject<T | null> {
  const element = useRef<T>(null)
  const lost = useRef(onFocusLost)
  lost.current = onFocusLost
  useLayoutEffect(() => {
    const mounted = element.current!
    return () => {
      const page = mounted.ownerDocument
      if (!mounted.contains(page.activeElement)) return
      const place = () => { if (!page.activeElement || page.activeElement === page.body) lost.current?.() }
      // Placing the focus may raise the window, so with another application in front it waits for the user to come back.
      if (page.hasFocus?.() === false) page.defaultView?.addEventListener('focus', place, { once: true })
      else queueMicrotask(place)
    }
  }, [])
  return element
}
