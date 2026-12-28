import { useEffect, useRef, type RefObject } from 'react'

/** Puts the cursor in the first marked name when a save is refused, whether a button, a key, a menu or a question asked for it. */
export function useRefusedNameFocus(grid: RefObject<HTMLElement | null>, session: { readonly refusals: number }): void {
  const { refusals } = session
  const seen = useRef({ session, refusals })
  useEffect(() => {
    const refused = seen.current.session === session && seen.current.refusals !== refusals
    seen.current = { session, refusals }
    if (refused) grid.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus()
  }, [grid, session, refusals])
}
