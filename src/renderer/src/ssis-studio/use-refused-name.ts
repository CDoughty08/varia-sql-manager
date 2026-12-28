import { useEffect, useRef, type RefObject } from 'react'

/** Puts the cursor in the name a refused save asks for, in view, whether a button, a key, a menu or a question asked for it. */
export function useRefusedNameFocus(grid: RefObject<HTMLElement | null>, session: { readonly refusals: number; readonly refusedRow: string }): void {
  const { refusals, refusedRow } = session
  const seen = useRef({ session, refusals })
  useEffect(() => {
    const refused = seen.current.session === session && seen.current.refusals !== refusals
    seen.current = { session, refusals }
    const field = refused ? [...grid.current?.querySelectorAll<HTMLElement>('tr[data-row-key]') ?? []].find(row => row.dataset.rowKey === refusedRow)?.querySelector<HTMLInputElement>('input[aria-invalid="true"]') : undefined
    field?.focus()
    // Focusing what has the focus already does not scroll to it.
    field?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [grid, session, refusals, refusedRow])
}
