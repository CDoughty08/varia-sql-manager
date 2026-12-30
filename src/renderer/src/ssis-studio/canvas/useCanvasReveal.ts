import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'

/** What a canvas may take to draw. After that its controls show without it, whatever keeps it from drawing. */
const MAX_WAIT_MS = 1000

export interface CanvasReveal {
  /** Hides the canvas and what lies over it until the next drawing, for a new engine. */
  readonly hold: () => void
  /** Shows them without a drawing, because none is coming. */
  readonly show: () => void
  /** The engine has drawn its content: call it in the same frame. */
  readonly drawn: () => void
}

/**
 * Lets a canvas, its minimap and its zoom buttons appear in one frame, in the final view: until the engine has drawn, the shell
 * around `hostRef` carries `data-undrawn`, which only hides them, so their boxes can be measured to fit the diagram. A canvas that
 * was drawn once stays, unless its content is `loading` again.
 */
export function useCanvasReveal(hostRef: RefObject<HTMLElement | null>, active: boolean, mounted = true, loading = false): CanvasReveal {
  const drawnRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const loadingRef = useRef(loading)
  loadingRef.current = loading

  const show = useCallback(() => {
    clearTimeout(timerRef.current)
    hostRef.current?.parentElement?.removeAttribute('data-undrawn')
  }, [hostRef])
  const hold = useCallback(() => {
    drawnRef.current = false
    clearTimeout(timerRef.current)
    hostRef.current?.parentElement?.setAttribute('data-undrawn', '')
    // Content that is still loading says so itself; the wait for its drawing starts when it is there.
    if (!loadingRef.current) timerRef.current = setTimeout(show, MAX_WAIT_MS)
  }, [hostRef, show])
  const drawn = useCallback(() => {
    if (drawnRef.current) return
    drawnRef.current = true
    show()
  }, [show])

  // Before the first paint, also of a view that was hidden until now.
  useLayoutEffect(() => {
    if (loading) drawnRef.current = false
    if (active && mounted && !drawnRef.current) hold()
  }, [active, mounted, loading, hold])
  useLayoutEffect(() => () => clearTimeout(timerRef.current), [])

  return useMemo(() => ({ hold, show, drawn }), [hold, show, drawn])
}
