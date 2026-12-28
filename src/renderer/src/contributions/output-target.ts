import type { CommandArgs } from '../core/types'
import type { Workbench } from '../core/workbench'
import { focusQueryPrompt, pendingFocusedWindow, waitingQuery } from '../core/focus'
import type { CommandId } from '../../../shared/commands/catalog'
import { windows } from '../core/windows'
import { outputOf, type MenuTargetService, type OutputTarget } from '../menus/targets'
import { focusedOutputOwner } from './output-focus'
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

/** The Window menu's pane commands (`output-commands.ts`): showing, hiding or moving a query's output, or focus between it
 *  and the editor, would close the popovers its prompt set aside (a column's value list that asks among them). */
const paneCommands: ReadonlySet<CommandId> = new Set<CommandId>(['window.results', 'window.messages', 'window.plan', 'window.statistics', 'view.toggleResultsPane', 'view.toggleOutputPosition', 'window.switchPane'])

/** Execute, Execute Current Statement and query hints that can start a run share the same guard.
 *  While a windowed result's work (sort, filter, value list, sample) asks, a new run
 *  would ask behind it with the same title, and a Run meant for the run would bill the work instead. A run's own prompt
 *  holds them anyway (the query runs). */
const runCommands: ReadonlySet<CommandId> = new Set<CommandId>(['query.execute', 'query.executeStatementAtCaret', 'editor.inspectQueryHints', 'editor.activateQueryHint', 'editor.previewQueryCte'])

/** Whether a Query Output, pane or run command's query waits behind its own prompt (safety, Run Mode or cost), which then takes the focus:
 *  its output waits, inert, as it was, and opens nothing over the prompt, as its editor's commands go to the prompt
 *  (`promptHolds`). */
export function outputHeld({ documents, menuTargets }: Pick<Workbench, 'documents' | 'menuTargets'>, id: CommandId, args?: CommandArgs): boolean {
  const run = runCommands.has(id)
  if (!run && !id.startsWith('output.') && !paneCommands.has(id)) return false
  // A run is for the query named, else the active one, never an output that happens to hold the focus.
  const tabId = run ? args?.tabId ?? documents.getSnapshot().activeId : commandView(menuTargets, args)?.tabId ?? args?.tabId ?? focusedOutputOwner() ?? documents.getSnapshot().activeId
  const host = tabId ? waitingQuery(tabId) : null
  if (host) focusQueryPrompt(host)
  return !!host
}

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
  const tabId = named ?? focusedOutputOwner() ?? documents.getSnapshot().activeId
  const tab = tabId ? results.getSnapshot()[tabId] : undefined
  if (!tab || view?.queryId !== undefined && view.queryId !== tab.queryId) return undefined
  if (args?.outputQueryId !== undefined && args.outputQueryId !== tab.queryId) return undefined
  if (args?.outputEntry === null && (!isSummaryActive(tab) || view?.view === 'grid')) return undefined
  if (args?.outputEntry && view?.view === 'grid' && (args.outputEntry.key !== view.entry || !currentGrid(results, tabId, args.outputEntry.key, args.outputEntry))) return undefined
  const key = view?.view === 'grid' ? view.entry : args?.outputEntry?.key
  const grid = key !== undefined ? currentGrid(results, tabId, key, view?.view === 'grid' ? view : args?.outputEntry ?? undefined) : undefined
  if ((view?.view === 'grid' || args?.outputEntry) && !grid) return undefined
  return { tabId, tab, view, grid }
}

/** Freeze the run and any grid a tool would use before a menu or palette can restore another control’s focus.
 *  Without one, `fallback` takes the grid used last, else the first, as the toolbar's buttons do. With `grid` (Compare, Pin
 *  as Baseline), focus in another view, such as Messages, names no grid either; with `first` it names that view. */
export function captureTool(sources: Sources, args?: CommandArgs, fallback?: 'grid' | 'first'): CommandArgs | undefined {
  const target = commandView(sources.menuTargets, args)
  if (target?.view === 'live') return { ...args, target }
  const run = outputRun(sources, args, target)
  if (!run) return args
  const { tab, tabId, grid } = run
  const entry = grid?.set ?? (fallback ? sources.results.focusedEntry(tabId) : undefined)
  return {
    ...args, tabId, outputQueryId: tab.queryId,
    ...target && (target.view === 'grid' || fallback !== 'grid') ? { target } : {},
    ...entry && args?.outputEntry === undefined ? { outputEntry: { key: entry.key, result: entry.handle.key } } : {}
  }
}

/** Grid tools also accept the named query's last grid from its toolbar or the palette. */
export function toolGrid(sources: Sources, args?: CommandArgs) {
  const run = outputRun(sources, args)
  if (!run || run.view && !run.grid) return undefined
  if (run.grid) return { ...run.grid, column: run.view?.column }
  const set = sources.results.focusedEntry(run.tabId)
  return set && { tabId: run.tabId, key: set.key, set, column: undefined }
}
