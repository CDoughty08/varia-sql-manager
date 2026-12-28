import { useCallback, useEffect, useRef, useState } from 'react'
import { ssisEditorDirtyDocPrefix, ssisEditorsWithChanges, type SsisEditorKind } from '../services/changed-files'
import type { SsisStudioService } from '../SsisStudioService'

/** The `opening` of the next editor target: a new one builds the form again from the item as it is now, also for the item already shown. */
export const nextOpening = (shown: { readonly opening?: number } | null): number => shown ? (shown.opening ?? 0) + 1 : 0

/**
 * A designer shows one editor at a time, so the next one, or anything else that takes its place, waits for the user's
 * answer about the changes in it. `leave` returns whether the caller may go on now. When it may not, `run` gets the request
 * once the editor has let go, after a render, so that it reads the model with the applied changes. `sameTarget` names the
 * editor asked for: one that is already open with changes only comes forward.
 */
export function useEditorHandover<T extends object>(
  ssisStudio: SsisStudioService,
  packageId: string,
  kinds: readonly SsisEditorKind[],
  run: (request: T) => void
): (request: T, sameTarget?: string) => boolean {
  const [request, setRequest] = useState<T | null>(null)
  const runRef = useRef(run)
  runRef.current = run
  const kindsRef = useRef(kinds)
  const askingRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    if (!request) return
    setRequest(null)
    runRef.current(request)
  }, [request])
  return useCallback((next, sameTarget) => {
    const open = ssisEditorsWithChanges(ssisStudio.getSnapshot().dirtyDocuments, packageId, kindsRef.current)
    if (open.length === 0) return true
    const same = sameTarget && open.find(doc => doc.id === ssisEditorDirtyDocPrefix(packageId) + sameTarget)
    if (same) ssisStudio.dirtyCloseGuard.cancelClose?.(same.id)
    else if (!askingRef.current) {
      askingRef.current = true
      void ssisStudio.confirmPackageEditorsDirty(packageId, kindsRef.current)
        .then(confirmed => { if (confirmed && mountedRef.current) setRequest(next) })
        .finally(() => { askingRef.current = false })
    }
    return false
  }, [ssisStudio, packageId])
}
