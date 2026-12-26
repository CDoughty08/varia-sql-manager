import { useLayoutEffect, useState, type RefObject } from 'react'
import { observeResize } from '../../core/windows'
import { minimapFits } from './canvas-overlays'

/** Whether the canvas around `surface` has room for the minimap. A canvas that is not displayed keeps the last answer. */
export function useMinimapFits(surface: RefObject<HTMLElement | null>, mounted = true): boolean {
  const [fits, setFits] = useState(true)
  useLayoutEffect(() => {
    const shell = surface.current?.closest<HTMLElement>('.ssis-canvas-shell')
    if (!mounted || !shell) return
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = shell
      if (width > 0 && height > 0) setFits(minimapFits({ width, height }))
    }
    measure()
    const observer = observeResize(shell, measure)
    return () => observer.dispose()
  }, [surface, mounted])
  return fits
}

/** What a designer's Toggle Minimap button shows and does: off, with the reason, where the canvas has no room for it. */
export const minimapToggleProps = (shown: boolean, fits: boolean) => ({
  className: `ui-button icon-button${shown && fits ? ' is-active' : ''}`,
  title: fits ? 'Toggle Minimap' : 'The minimap is hidden in a canvas this small',
  'aria-pressed': shown && fits,
  disabled: !fits
})
