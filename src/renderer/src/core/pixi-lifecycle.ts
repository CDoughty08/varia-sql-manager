import type { WorkspaceId } from '../../../shared/workspace'
import type { Disposable } from './types'

export interface PixiSurfaceHooks {
  pause(): void
  resume(): void
}

interface RegisteredSurface {
  readonly root: HTMLElement
  readonly hooks: PixiSurfaceHooks
  paused: boolean
}

const hiddenWorkspaces = new Set<WorkspaceId>()
const surfaces = new Set<RegisteredSurface>()

/** Resolves the main-window workspace root containing `root`, or undefined for popout windows / unattached roots. */
function workspaceOf(root: HTMLElement): WorkspaceId | undefined {
  const host = root.closest?.('[data-workspace]')
  const value = host?.getAttribute('data-workspace')
  return value === 'sql' || value === 'ssis' ? value : undefined
}

/** Whether `root` lives inside a main-window workspace layer that is currently hidden behind another workspace. */
export function isSurfaceWorkspaceHidden(root: HTMLElement): boolean {
  const workspace = workspaceOf(root)
  if (workspace !== undefined && hiddenWorkspaces.has(workspace)) return true
  return !!root.closest?.('[data-workspace-hidden="true"]')
}

/**
 * Registers a PixiJS canvas surface so switching workspaces immediately pauses its ticker / animation frames while
 * keeping its WebGL context and camera intact, and resumes it when its workspace returns to view. Surfaces in popout
 * windows have no `[data-workspace]` ancestor and stay active.
 */
export function registerPixiSurface(root: HTMLElement, hooks: PixiSurfaceHooks): Disposable {
  const entry: RegisteredSurface = { root, hooks, paused: isSurfaceWorkspaceHidden(root) }
  surfaces.add(entry)
  if (entry.paused) hooks.pause()
  return { dispose: () => { surfaces.delete(entry) } }
}

/** Marks `workspace` hidden or visible and pauses/resumes every PixiJS surface mounted inside that workspace layer. */
export function setWorkspaceHidden(workspace: WorkspaceId, hidden: boolean): void {
  const wasHidden = hiddenWorkspaces.has(workspace)
  if (hidden) hiddenWorkspaces.add(workspace)
  else hiddenWorkspaces.delete(workspace)
  if (wasHidden === hidden) return
  for (const entry of [...surfaces]) {
    const owner = workspaceOf(entry.root)
    if (owner !== workspace) continue
    if (hidden && !entry.paused) {
      entry.paused = true
      entry.hooks.pause()
    } else if (!hidden && entry.paused) {
      entry.paused = false
      entry.hooks.resume()
    }
  }
}

/** Test helper: resets tracked workspace visibility state. */
export function resetPixiWorkspaceState(): void {
  hiddenWorkspaces.clear()
  for (const entry of [...surfaces]) entry.paused = false
}
