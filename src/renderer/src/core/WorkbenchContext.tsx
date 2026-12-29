import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react'
import type { BackendStatus } from '../../../shared/contracts'
import type { WorkspaceId } from '../../../shared/workspace'
import { SnapshotStore } from './store'
import type { ExternalStore } from './types'
import type { Workbench } from './workbench'

const Context = createContext<Workbench | null>(null)
export function WorkbenchProvider({ workbench, children }: { workbench: Workbench; children: ReactNode }) {
  return <Context.Provider value={workbench}>{children}</Context.Provider>
}
/** The workbench, or null outside a WorkbenchProvider (services with their own provider fall back to it). */
export function useOptionalWorkbench(): Workbench | null { return useContext(Context) }
export function useWorkbench(): Workbench {
  const workbench = useContext(Context)
  if (!workbench) throw new Error('WorkbenchProvider is missing.')
  return workbench
}
const ScopeContext = createContext<WorkspaceId | undefined>(undefined)
/** The workspace its children belong to, in the main window or a popout (a portal keeps it), whichever window is active. */
export function WorkspaceScope({ workspace, children }: { workspace: WorkspaceId; children: ReactNode }) {
  return <ScopeContext.Provider value={workspace}>{children}</ScopeContext.Provider>
}
/** The workspace this component belongs to, or undefined for one of no workspace (a dialog), which follows the active window. */
export function useWorkspaceScope(): WorkspaceId | undefined { return useContext(ScopeContext) }
// The same snapshot serves server rendering, so the markup tests can draw a component that reads the workbench.
export function useServiceSnapshot<T>(store: ExternalStore<T>): T { return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot) }
/** One part of a store's snapshot; the component re-renders only when that part changes (`select` must return stable values). */
export function useServiceSelector<T, R>(store: ExternalStore<T>, select: (snapshot: T) => R): R {
  const read = () => select(store.getSnapshot())
  return useSyncExternalStore(store.subscribe, read, read)
}
const readyBackend = new SnapshotStore<{ readonly state: { readonly status: BackendStatus } }>({ state: { status: 'ready' } })
/** What the SQL backend is doing. Outside a workbench it counts as ready. */
export function useBackendStatus(): BackendStatus {
  return useServiceSelector(useOptionalWorkbench()?.backend ?? readyBackend, snapshot => snapshot.state.status)
}
/** A stored connection color as CSS for the active theme; the component re-renders when the theme changes. */
export function useConnectionAccent(color: string | undefined): string | undefined {
  const { theme } = useWorkbench()
  useServiceSnapshot(theme)
  return theme.accent(color)
}
