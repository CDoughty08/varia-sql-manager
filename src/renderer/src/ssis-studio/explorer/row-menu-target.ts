import { createContext, useContext, type RefCallback } from 'react'

/** Gives each Solution Explorer row the tree's context menu, so the row is outlined while its menu is open, not the tree. */
export const RowMenuTargetContext = createContext<RefCallback<HTMLElement> | undefined>(undefined)

export function useRowMenuTarget(): RefCallback<HTMLElement> | undefined {
  return useContext(RowMenuTargetContext)
}
