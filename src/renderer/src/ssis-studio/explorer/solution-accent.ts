import { useCallback, useSyncExternalStore } from 'react'
import { connectionAccent } from '../../../../shared/theme/connection-colors'
import { resolveBuiltin } from '../../../../shared/theme/resolve'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'

const noopSubscribe = (): (() => void) => () => {}
const fallbackDarkTheme = resolveBuiltin('dark')

/**
 * Resolves a solution's stored `#rrggbb` color into a contrast-safe accent for the active theme.
 * Safe in standalone unit tests where `WorkbenchContext` or `workbench.theme` may be omitted.
 */
export function useOptionalConnectionAccent(color: string | undefined): string | undefined {
  const workbench = useOptionalWorkbench()
  const theme = workbench?.theme
  const subscribe = useCallback(
    (cb: () => void) => (theme?.subscribe ? theme.subscribe(cb) : noopSubscribe()),
    [theme]
  )
  const getSnapshot = useCallback(
    () => (theme?.accent ? theme.accent(color) : connectionAccent(color, fallbackDarkTheme)),
    [theme, color]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
