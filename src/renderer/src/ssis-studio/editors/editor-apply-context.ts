import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { openExpressionEditor, type SsisExpressionEditorRequest, type SsisExpressionEditorResult } from '../../../../shared/ssis-studio/expression-hook'

export type SsisEditorApplyHandler = () => Promise<boolean> | boolean

/** What an editor does when a close goes on without its changes, which later questions can still stop. */
export interface SsisEditorLeaving {
  /** Stops what the editor is applying, and ends once that has. */
  readonly leave: () => Promise<void>
  /** The close was stopped, so the editor stays open. */
  readonly stay: () => void
}

/** `onAttempt` runs before a save asks the editor to apply, also when an invalid field then refuses that before `handler` runs. */
export type SsisEditorApplyRegistrar = (handler: SsisEditorApplyHandler, opened: unknown, onAttempt?: () => void, leaving?: SsisEditorLeaving) => () => void

export const SsisEditorApplyContext = createContext<SsisEditorApplyRegistrar | null>(null)

/**
 * Registers the active modal editor's Apply Changes action with `SsisEditorModal` so close-guard saves
 * (package close, solution close, quit) apply the editor's in-progress edits through the exact same path
 * as clicking Apply Changes. `build` gives the item as the editor would apply it; what it gives before the first edit
 * tells the user's changes from the item's other settings (`editor-merge.ts`).
 */
export function useRegisterSsisEditorApply<T>(handler: SsisEditorApplyHandler, build: () => T, onAttempt?: () => void, leaving?: SsisEditorLeaving): void {
  const register = useContext(SsisEditorApplyContext)
  const handlerRef = useRef(handler)
  handlerRef.current = handler
  const attemptRef = useRef(onAttempt)
  attemptRef.current = onAttempt
  const leavingRef = useRef(leaving)
  leavingRef.current = leaving
  const [opened] = useState(build)

  useEffect(() => {
    if (!register) return
    return register(() => handlerRef.current(), opened, () => attemptRef.current?.(), {
      leave: async () => { await leavingRef.current?.leave() },
      stay: () => leavingRef.current?.stay()
    })
  }, [register, opened])
}

export type SsisExpressionOpener = (request: SsisExpressionEditorRequest) => Promise<SsisExpressionEditorResult>

/** Opens an Expression Editor that `SsisEditorModal` keeps with the editor it was opened from. */
export const SsisEditorExpressionContext = createContext<SsisExpressionOpener>(request => openExpressionEditor(request))

export const useExpressionOpener = (): SsisExpressionOpener => useContext(SsisEditorExpressionContext)
