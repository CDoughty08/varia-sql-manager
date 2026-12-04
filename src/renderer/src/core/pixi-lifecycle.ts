import type { WorkspaceId } from '../../../shared/workspace'
import type { Disposable } from './types'

export interface PixiSurfaceHooks {
  pause(): void
  resume(): void
}

export interface PixiSurfaceHandle extends Disposable {
  /** Re-evaluates whether `root` sits inside a hidden workspace layer (e.g. after popout adoption) and pauses/resumes. */
  sync(): void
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

function syncEntry(entry: RegisteredSurface): void {
  const hidden = isSurfaceWorkspaceHidden(entry.root)
  if (hidden && !entry.paused) {
    entry.paused = true
    entry.hooks.pause()
  } else if (!hidden && entry.paused) {
    entry.paused = false
    entry.hooks.resume()
  }
}

/**
 * Registers a PixiJS canvas surface so switching workspaces immediately pauses its ticker / animation frames while
 * keeping its WebGL context and camera intact, and resumes it when its workspace returns to view. Surfaces in popout
 * windows have no `[data-workspace]` ancestor and stay active.
 */
export function registerPixiSurface(root: HTMLElement, hooks: PixiSurfaceHooks): PixiSurfaceHandle {
  const entry: RegisteredSurface = { root, hooks, paused: isSurfaceWorkspaceHidden(root) }
  surfaces.add(entry)
  if (entry.paused) hooks.pause()
  return {
    sync: () => { if (surfaces.has(entry)) syncEntry(entry) },
    dispose: () => { surfaces.delete(entry) }
  }
}

/** Resyncs any registered PixiJS surface mounted on `root` after DOM reparenting (e.g. popout adoption or re-docking). */
export function syncPixiSurface(root: HTMLElement): void {
  for (const entry of [...surfaces]) {
    if (entry.root === root) syncEntry(entry)
  }
}

/** Marks `workspace` hidden or visible and pauses/resumes every PixiJS surface mounted inside that workspace layer. */
export function setWorkspaceHidden(workspace: WorkspaceId, hidden: boolean): void {
  const wasHidden = hiddenWorkspaces.has(workspace)
  if (hidden) hiddenWorkspaces.add(workspace)
  else hiddenWorkspaces.delete(workspace)
  if (wasHidden === hidden) return
  for (const entry of [...surfaces]) syncEntry(entry)
}

/** Test helper: resets tracked workspace visibility state. */
export function resetPixiWorkspaceState(): void {
  hiddenWorkspaces.clear()
  for (const entry of [...surfaces]) entry.paused = false
}
