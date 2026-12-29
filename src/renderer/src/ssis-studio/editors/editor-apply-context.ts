import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { openExpressionEditor, type SsisExpressionEditorRequest, type SsisExpressionEditorResult } from '../../../../shared/ssis-studio/expression-hook'

export type SsisEditorApplyHandler = () => Promise<boolean> | boolean

export type SsisEditorApplyRegistrar = (handler: SsisEditorApplyHandler, opened: unknown) => () => void

export const SsisEditorApplyContext = createContext<SsisEditorApplyRegistrar | null>(null)

/** Counts how often the open form was given the item anew, after a change made to it elsewhere. */
export const SsisEditorItemVersionContext = createContext(0)

/**
 * State read from the item an editor shows. It is read again when the editor, having no changes of its own, follows a change
 * made elsewhere. What belongs to the window, such as its tab, a filter or text not added yet, stays in `useState`.
 */
export function useItemState<T>(read: () => T): readonly [T, Dispatch<SetStateAction<T>>] {
  const version = useContext(SsisEditorItemVersionContext)
  const [kept, setKept] = useState(() => ({ version, value: read() }))
  let state = kept
  if (kept.version !== version) {
    state = { version, value: read() }
    setKept(state)
  }
  const setValue = useCallback<Dispatch<SetStateAction<T>>>(action => setKept(prev => {
    const value = typeof action === 'function' ? (action as (value: T) => T)(prev.value) : action
    return Object.is(value, prev.value) ? prev : { ...prev, value }
  }), [])
  return [state.value, setValue]
}

/**
 * Registers the active modal editor's Apply Changes action with `SsisEditorModal` so close-guard saves
 * (package close, solution close, quit) apply the editor's in-progress edits through the exact same path
 * as clicking Apply Changes. `build` gives the item as the editor would apply it; what it gives before the first edit
 * tells the user's changes from the item's other settings (`editor-merge.ts`).
 */
export function useRegisterSsisEditorApply<T>(handler: SsisEditorApplyHandler, build: () => T): void {
  const register = useContext(SsisEditorApplyContext)
  const handlerRef = useRef(handler)
  handlerRef.current = handler
  const [opened] = useItemState(build)

  // Before the next event, which may apply.
  useLayoutEffect(() => {
    if (!register) return
    return register(() => handlerRef.current(), opened)
  }, [register, opened])
}

export type SsisExpressionOpener = (request: SsisExpressionEditorRequest) => Promise<SsisExpressionEditorResult>

/** Opens an Expression Editor that `SsisEditorModal` keeps with the editor it was opened from. */
export const SsisEditorExpressionContext = createContext<SsisExpressionOpener>(request => openExpressionEditor(request))

export const useExpressionOpener = (): SsisExpressionOpener => useContext(SsisEditorExpressionContext)
