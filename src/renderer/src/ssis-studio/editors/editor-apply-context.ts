import { createContext, useContext, useEffect, useRef } from 'react'

export type SsisEditorApplyHandler = () => Promise<boolean> | boolean

export type SsisEditorApplyRegistrar = (handler: SsisEditorApplyHandler) => () => void

export const SsisEditorApplyContext = createContext<SsisEditorApplyRegistrar | null>(null)

/**
 * Registers the active modal editor's Apply Changes action with `SsisEditorModal` so close-guard saves
 * (package close, solution close, quit) apply the editor's in-progress edits through the exact same path
 * as clicking Apply Changes.
 */
export function useRegisterSsisEditorApply(handler: SsisEditorApplyHandler): void {
  const register = useContext(SsisEditorApplyContext)
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    if (!register) return
    return register(() => handlerRef.current())
  }, [register])
}
