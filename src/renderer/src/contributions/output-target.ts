import type { CommandArgs } from '../core/types'
import type { Workbench } from '../core/workbench'
import { pendingFocusedWindow } from '../core/focus'
import { windows } from '../core/windows'
import { outputOf, type MenuTargetService, type OutputTarget } from '../menus/targets'
import { isSummaryActive, type ResultsService } from '../results/ResultsService'

/** The Query Output view that has focus, read as its menu would be: keys and the Edit menu act on it. */
export function focusedOutput(menuTargets: Pick<MenuTargetService, 'targetFor'> & Partial<Pick<MenuTargetService, 'outputFor'>>): OutputTarget | undefined {
  if (typeof document === 'undefined') return undefined
  const element = pendingFocusedWindow()?.document.activeElement ?? windows.activeElement(), hit = menuTargets.targetFor(element)
  if (hit?.target.kind === 'output') return hit.target
  // An owner's menu around the grid (Job Activity Monitor's row menu) replaces Query Output's menu, not its keys.
  return hit ? menuTargets.outputFor?.(element) : undefined
}

type Sources = Pick<Workbench, 'documents' | 'results' | 'menuTargets'>

/** Explicit commands never borrow another surface's focus, even when the named result has gone. */
export function commandView(menuTargets: MenuTargetService, args?: CommandArgs): OutputTarget | undefined {
  if (args?.target) {
    const target = outputOf(args)
    return args.tabId === undefined || target?.tabId === args.tabId ? target : undefined
  }
  return args?.tabId === undefined && args?.outputQueryId === undefined && args?.outputEntry === undefined ? focusedOutput(menuTargets) : undefined
}

/** An entry key survives a new Pivot, comparison or BigQuery result in the same slot. Check the stored rows too,
 *  against the service's current entry even if the renderer has yet to publish the replacement. */
export function currentGrid(results: ResultsService, tabId: string, key: string, source?: Pick<OutputTarget, 'result' | 'drawn'>, capturedPlan = false) {
  const { result, drawn } = source ?? {}
  const set = results.currentEntry(tabId, key, capturedPlan)
  if (!set || result && (set.handle.key.generation !== result.generation || set.handle.key.resultId !== result.resultId)) return undefined
  if (drawn && (results.drawnViewOf(tabId, key) ?? set.handle) !== drawn) return undefined
  const state = set.handle.getSnapshot()
  return state.state === 'lost' || state.state === 'released' ? undefined : { tabId, key, set, rows: state.rowsAvailable, columns: set.descriptor.columns.length }
}

/** A command's query and the grid it explicitly names, if any. A stale address is different from an untargeted
 *  shortcut. Only the latter can fall back to the active document. */
export function outputRun({ documents, results, menuTargets }: Sources, args?: CommandArgs, view = commandView(menuTargets, args)) {
  if (args?.target && !view || view?.view === 'live') return undefined
  const named = view?.tabId ?? args?.tabId
  if (named === undefined && (args?.outputQueryId !== undefined || args?.outputEntry !== undefined)) return undefined
  const tabId = named ?? documents.getSnapshot().activeId
  const tab = tabId ? results.getSnapshot()[tabId] : undefined
  if (!tab || view?.queryId !== undefined && view.queryId !== tab.queryId) return undefined
  if (args?.outputQueryId !== undefined && args.outputQueryId !== tab.queryId) return undefined
  if (args?.outputEntry === null && !isSummaryActive(tab)) return undefined
  const key = view?.view === 'grid' ? view.entry : args?.outputEntry?.key
  const grid = key !== undefined ? currentGrid(results, tabId, key, view ?? args?.outputEntry ?? undefined) : undefined
  if ((view?.view === 'grid' || args?.outputEntry) && !grid) return undefined
  return { tabId, tab, view, grid }
}

/** Grid tools also accept the named query's last grid from its toolbar or the palette. */
export function toolGrid(sources: Sources, args?: CommandArgs) {
  const run = outputRun(sources, args)
  if (!run || run.view && !run.grid) return undefined
  if (run.grid) return { ...run.grid, column: run.view?.column }
  const set = sources.results.focusedEntry(run.tabId)
  return set && { tabId: run.tabId, key: set.key, set, column: undefined }
}
