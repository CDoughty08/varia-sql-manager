import type { ApiResult, SqlDialect, VariaApi } from '../../../shared/contracts'
import { documentProvider } from '../documents'
import { resolveCopyFormat } from '../../../shared/results/text-writer'
import { beginCopy } from '../grid/copy-generation'
import { messagesEditorOf } from '../results/messages-editor-registry'
import { isQueryDocument } from '../documents'
import { dismissOutput, focusGuard, focusOutput, focusedOutputOwner } from './output-focus'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { resolveBlocks } from '../grid/selection'
import type { LiveOutput, OutputTarget } from '../menus/targets'
import { hasMultiSummary, isSummaryActive, summaryEntryKey, targetOfEntry, type ResultSetEntry, type SelectionFilter } from '../results/ResultsService'
import { pendingFocusedWindow } from '../core/focus'
import { windows } from '../core/windows'
import { captureTool, commandView, currentGrid, outputRun, toolGrid } from './output-target'
import { jumpResult, pickerRequests, stackReveals, stepResult, stepView } from '../grid/result-picker'
import { columnPickerRequests } from '../grid/ColumnPickerPopover'
import { focusHeld } from '../core/modal'
import { isHiddenColumn, visibleColumnCount } from '../grid/hidden-columns'
import { cellPreviewRequests, previewSource } from '../results/cell-preview'
import { gridSetting, panelShown, type GridFlag } from '../services/query-output'

const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }

/** Closing a running job must not reopen hidden output on its way out. Keep the finish itself synchronous. */
export function revealFinishedOutput({ queries, results, documents }: Pick<Workbench, 'queries' | 'results' | 'documents'>, tabId: string, queryId: string, reveal: () => void, choiceRevision?: () => number): void {
  const current = () => {
    const tab = results.getSnapshot()[tabId]
    return !!documents.get(tabId) && tab?.queryId === queryId && tab.status !== 'closed'
  }
  if (!current()) return
  const closing = queries.pendingResultClose(queryId)
  if (!closing) { reveal(); return }
  const choice = choiceRevision?.(), version = queries.executionVersion(tabId)
  void closing.then(closed => {
    if (!closed && current() && version === queries.executionVersion(tabId) && choice === choiceRevision?.()) reveal()
  })
}

/** A query hint may only expose its own retained handle. Recheck across tab navigation, focus and deferred stack mount. */
export function revealRunGrid(
  host: Pick<Workbench, 'output' | 'results' | 'settings' | 'documents' | 'queries' | 'editorGroups'>,
  tabId: string, key: string, current: () => boolean
): boolean {
  const { output, results, documents, settings } = host
  const entry = results.currentEntry(tabId, key)
  if (!entry || !current()) return false
  const { generation, resultId } = entry.descriptor
  const retained = () => {
    const now = results.currentEntry(tabId, key)
    return current() && !!documents.get(tabId) && now?.handle === entry.handle && now.descriptor.generation === generation
      && now.descriptor.resultId === resultId && now.handle.getSnapshot().state === 'complete'
  }
  if (!retained() || !output.reveal(tabId, 'results', retained) || !retained()) return false
  results.focusEntry(tabId, key)
  if (!retained()) return false
  if (gridSetting(output.get(tabId), settings.getSnapshot().values, 'layout') === 'stacked') {
    const focus = focusGuard(host, tabId)
    stackReveals.request(tabId, key, undefined, () => focus() && retained() && output.get(tabId).shown && output.get(tabId).view === 'results')
  }
  return retained()
}

/** Columns whose values open in a document tab: XML (FOR XML too), JSON (FOR JSON too) and execution plans. */
const valueRoles: ReadonlySet<string> = new Set(['xml', 'json', 'plan'])

/** "SQLQuery1" for SQLQuery1.sql: the start of Save Results As's suggested file name. */
const baseName = (name: string) => name.replace(/\.[^.]*$/, '') || 'Results'

/**
 * Copy, Copy with Headers, Select All, Save Results As, Close Results and Open Value in Query Output. A grid copies its
 * selected cells through the backend (ResultsService.copy: SSMS's tab-separated text, with Windows line breaks on
 * Windows); Messages copy the text selected in them. The commands act on the menu's target, else on the view that has
 * focus (Ctrl+C, Ctrl+Shift+C, Ctrl+S, Edit › Copy); Save Results As from the palette acts on the grid that last had
 * focus. Open Value opens the XML, JSON or plan cell a click or Enter names, else the focused grid's active cell. A live
 * view's grid (view `live`) is the same grid with a live source, and a local grid (LocalGrid: a Peek list, a Properties
 * table) the same grid over rows the renderer holds: the commands either takes act through its `LiveOutput`.
 */
export function outputContribution({ commands, results, queries, menuTargets, documents, settings, resultsSearch, output, editorGroups, connections, bigQuerySaveTable }: Pick<Workbench, 'commands' | 'results' | 'queries' | 'menuTargets' | 'documents' | 'settings' | 'resultsSearch' | 'output'> & Partial<Pick<Workbench, 'editorGroups' | 'connections' | 'bigQuerySaveTable'>>, api: Pick<VariaApi, 'writeClipboardText'>): Disposable {
  const sources = { results, documents, menuTargets }
  const focusHost = { results, documents, queries, output, editorGroups }
  const focusResults = (tabId: string) => {
    const current = focusGuard(focusHost, tabId)
    return () => current() && output.get(tabId).shown && output.get(tabId).view === 'results'
  }
  const captureView = (args?: CommandArgs) => {
    const target = commandView(menuTargets, args)
    return target ? { ...args, target } : args
  }
  const targetOf = (args?: CommandArgs) => {
    const view = commandView(menuTargets, args)
    if (!view || view.view === 'live') return view
    const run = results.getSnapshot()[view.tabId]
    if (args?.outputQueryId !== undefined && args.outputQueryId !== run?.queryId) return undefined
    return view.queryId !== undefined && run?.queryId !== view.queryId ? undefined : view
  }
  const tabDialectOf = (tabId: string | undefined): SqlDialect => {
    const doc = tabId ? documents.get(tabId) : undefined
    if (!doc) return 'sqlserver'
    if (doc.kind === 'bigQueryProperties' || doc.kind === 'bigQueryJobs' || doc.kind === 'bigQueryPlan') return 'bigquery'
    return documentProvider(doc) === 'bigquery' ? 'bigquery' : 'sqlserver'
  }
  const entryDialectOf = (tabId: string, set: ResultSetEntry): SqlDialect => {
    const target = targetOfEntry(results.getSnapshot()[tabId], set)
    if (target) return target.provider === 'bigquery' ? 'bigquery' : 'sqlserver'
    if (set.sample || set.descriptor.residence !== undefined) return 'bigquery'
    return tabDialectOf(tabId)
  }
  const singleColumnUnavailable = (args?: CommandArgs): string | undefined => {
    const live = liveOf(args)
    if (live) return live.hasSingleColumnSelection && !live.hasSingleColumnSelection() ? 'Select cells from a single column for SQL IN.' : undefined
    const cells = selected(targetOf(args))
    return cells && !results.isSingleColumn(cells.tabId, cells.key) ? 'Select cells from a single column for SQL IN.' : undefined
  }
  const grid = (target: OutputTarget | undefined) => target?.view === 'grid' && target.entry !== undefined
    ? currentGrid(results, target.tabId, target.entry, target) : undefined
  /** A direct click already names the cell. A menu captures coordinates before keyboard focus can move. */
  const addressedCell = (args?: CommandArgs) => {
    if (args?.cell && args.tabId) {
      const { tabId, cell, outputEntry, outputQueryId } = args
      if (outputQueryId !== undefined && results.getSnapshot()[tabId]?.queryId !== outputQueryId || outputEntry && outputEntry.key !== cell.entry) return undefined
      const shown = currentGrid(results, tabId, cell.entry, { result: outputEntry?.result, drawn: cell.drawn }, cell.capturedPlan)
      return shown && { ...cell, tabId, set: shown.set }
    }
    const target = targetOf(args), shown = grid(target)
    if (!shown) return undefined
    const active = results.selection(shown.tabId, shown.key)?.active
    const row = target?.row ?? active?.row, column = target?.column ?? active?.column
    if (row === undefined || column === undefined) return undefined
    return { tabId: shown.tabId, entry: shown.key, row, column, capturedPlan: undefined, set: shown.set }
  }
  const valueCell = (args?: CommandArgs) => {
    const cell = addressedCell(args), role = cell?.set.descriptor.columns[cell.column]?.role
    return role && valueRoles.has(role) ? cell : undefined
  }
  /** The grid, when it has cells selected. */
  const selected = (target: OutputTarget | undefined) => {
    const shown = grid(target)
    const selection = shown && results.selection(shown.tabId, shown.key)
    return shown && selection && resolveBlocks(selection, shown.rows, shown.columns).length > 0 ? shown : undefined
  }
  /** The hasResultSets context key for a query (a result set a grid shows, not closed nor lost with a stopped backend),
   *  which Find and Save check in their handlers: a live view's grid has rows without a query's results. Not hasResults,
   *  which captured plans keep true after the last result set is closed, when there is no grid to find in or save. */
  const hasResultSets = (tabId: string | undefined) => !!tabId && !!results.resultSets.getSnapshot()[tabId]
  // What Find and Save say without results: a query's, since a live view's grid always has its own source.
  const noResults = 'Execute a query that returns results first.'
  /** A live grid's commands, and the column captured by its menu, else its active cell's. */
  const liveOf = (args?: CommandArgs): LiveOutput | undefined => { const target = targetOf(args); return target?.view === 'live' ? target.live : undefined }
  const liveColumn = (args?: CommandArgs): { live: LiveOutput; column: number } | undefined => {
    const target = targetOf(args), live = target?.view === 'live' ? target.live : undefined
    const column = live && (target!.column ?? live.activeColumn())
    return live && column !== undefined ? { live, column } : undefined
  }
  /** The column captured by the menu, else the focused grid's active cell. */
  const sortTarget = (args?: CommandArgs) => {
    const target = targetOf(args), shown = grid(target)
    const active = shown && results.selection(shown.tabId, shown.key)?.active
    const column = target?.column ?? active?.column
    return shown && column !== undefined && Number.isInteger(column) && column >= 0 && column < shown.columns && !isHiddenColumn(shown.set.descriptor.columns[column])
      ? { tabId: shown.tabId, key: shown.key, set: shown.set, column } : undefined
  }
  /**
   * Fit Column in a grid drawn transposed: a drawn column there shows one row of the result, so it is the target's row
   * that is fitted (a cell's or a drawn header's; from the keyboard the active cell's). A target with a column and no row
   * is a name in the frozen first column, and fits that column to its names.
   */
  const drawnFit = (args?: CommandArgs) => {
    const target = targetOf(args), shown = grid(target)
    return shown && results.orientation(shown.tabId, shown.key).transposed ? { tabId: shown.tabId, key: shown.key, row: target?.row } : undefined
  }
  const liveSort = (args?: CommandArgs) => { const at = liveColumn(args); return at && at.live.sortable && at.live.canSort(at.column) ? at : undefined }
  const sortCommand = (direction: 'ascending' | 'descending', add: boolean) => ({
    capture: captureView,
    when: (args?: CommandArgs) => !!sortTarget(args) || !!liveSort(args),
    run: (args?: CommandArgs) => {
      const at = sortTarget(args), live = liveSort(args)
      if (at) results.sortBy(at.tabId, at.key, at.column, direction, add)
      else if (live) live.live.sort(live.column, direction === 'descending', add)
    }
  })
  /** A filter by the grid's selection: the menu's grid, else the focused one. */
  const selectionFilter = (kind: SelectionFilter) => ({
    capture: captureView,
    when: (args?: CommandArgs) => { const shown = grid(targetOf(args)); return !!shown && results.canFilterSelection(shown.tabId, shown.key, kind) },
    run: (args?: CommandArgs) => { const shown = grid(targetOf(args)); if (shown) results.filterSelection(shown.tabId, shown.key, kind) }
  })
  const duplicatesFilter = (allColumns: boolean) => ({
    capture: captureView,
    when: (args?: CommandArgs) => { const shown = grid(targetOf(args)); return !!shown && results.canFilterDuplicates(shown.tabId, shown.key, allColumns) },
    run: (args?: CommandArgs) => { const shown = grid(targetOf(args)); if (shown) results.filterDuplicates(shown.tabId, shown.key, allColumns) }
  })
  const closeTab = (args?: CommandArgs) => {
    const run = outputRun(sources, args)
    if (!run || run.view?.bare || run.tab.bare || queries.pendingResultClose(run.tab.queryId)) return undefined
    const { tabId, tab } = run
    // BigQuery can report a job before the first result set, when hasResults is still false.
    if (tab.status === 'running' ? !queries.canCloseRunningJob(tabId) || queries.getSnapshot()[tabId]?.running?.queryId !== tab.queryId
      : !results.context.getSnapshot()[tabId]) return undefined
    return { tabId, queryId: tab.queryId, running: tab.status === 'running' }
  }
  /** The view Close Result closes: the menu's grid, else the focused one, else (from the palette) the grid that last had
   *  the focus in the named or active query tab, and nothing when none has had it; once the run has ended, and never a
   *  Peek grid. */
  const closeEntry = (args?: CommandArgs) => {
    const run = outputRun(sources, args)
    if (!run || run.view?.bare || args?.target && !run.grid) return undefined
    const { tabId, tab } = run
    // Never the run's first result for want of one: closing has no undo, so it takes a grid the user has used.
    // The virtual Summary view is not a closable result entry.
    const key = run.grid?.key ?? tab.focused
    if (key === undefined || key === summaryEntryKey || tab.bare || tab.status === 'running' || tab.status === 'closed') return undefined
    const set = results.currentEntry(tabId, key)
    return set && { tabId, key, handle: set.handle }
  }
  /** The query whose results Next Result, Go to Result N, the view commands and Go to Result… act on: the focused output's,
   *  else the active query's, while it has a result to show; `tabs`, only while results show as tabs. A bare grid focused
   *  (a Peek card's rows) is not a query's: from there they act on the active query, as from anywhere else. */
  const tabs = (tabId: string) => gridSetting(output.get(tabId), settings.getSnapshot().values, 'layout') === 'tabs'
  const navigationRun = (args?: CommandArgs) => {
    const view = commandView(menuTargets, args)
    return view?.bare && !args?.target ? outputRun(sources, { tabId: documents.getSnapshot().activeId }) : outputRun(sources, args, view)
  }
  const resultState = (run: ReturnType<typeof outputRun>) => ({
    hasResults: !!run && !!results.context.getSnapshot()[run.tabId], hasResultSets: hasResultSets(run?.tabId)
  })
  const capture = (args?: CommandArgs, navigation = false) => {
    const focused = commandView(menuTargets, args)
    const target = navigation && focused?.bare && !args?.target ? undefined : focused
    if (target?.view === 'live') return { ...args, target }
    if (args?.target && !target || !target && args?.tabId === undefined && (args?.outputQueryId !== undefined || args?.outputEntry !== undefined)) return args
    const tabId = args?.tabId ?? target?.tabId ?? focusedOutputOwner() ?? documents.getSnapshot().activeId
    const outputQueryId = args?.outputQueryId ?? results.getSnapshot()[tabId]?.queryId
    return { ...args, tabId, ...target && (args?.target || target.view === 'grid') ? { target } : {}, outputQueryId }
  }
  const navigation = {
    capture: (args?: CommandArgs) => capture(args, true),
    unavailable: (args?: CommandArgs) => {
      const tabId = capture(args, true)?.tabId
      return !tabId || !isQueryDocument(documents.get(tabId)) ? 'Open a query first.' : undefined
    }
  }
  // An embedded local table (Client Statistics) belongs to the surrounding output for query shortcuts.
  // Keep explicit menus and bare Peek grids tied to the surface that invoked them.
  const captureDisplay = (args?: CommandArgs) => {
    const address = capture(args)
    if (!args?.target && address?.target?.kind === 'output' && address.target.view === 'live') {
      const tabId = focusedOutputOwner(address.target.element)
      if (tabId) return capture({ ...args, tabId })
    }
    return address
  }
  // A query can choose its display before the first run. An addressed grid or toolbar still has to be current.
  const gridOwner = (args?: CommandArgs) => {
    const address = captureDisplay(args)
    const id = address?.tabId
    if (!id || !isQueryDocument(documents.get(id))) return
    if (address.target || address.outputQueryId !== undefined || address.outputEntry !== undefined) {
      const run = navigationRun(address)
      if (!run || run.tab.bare || run.view?.bare) return
    }
    return id
  }
  const gridCommand = {
    capture: captureDisplay, unavailable: navigation.unavailable,
    when: (args?: CommandArgs) => !!gridOwner(args),
    targetState: (args?: CommandArgs) => {
      const id = captureDisplay(args)?.tabId
      if (!id) return { activeDocumentIsQuery: false }
      const state = output.get(id), values = settings.getSnapshot().values
      const sortText = gridSetting(state, values, 'sortText')
      return {
        activeDocumentIsQuery: isQueryDocument(documents.get(id)), resultsTabs: tabs(id),
        resultsSortTextChars: sortText === 'chars', resultsSortTextBytes: sortText === 'bytes',
        resultsColumnProfile: panelShown(state.folded, 'profile', gridSetting(state, values, 'columnProfile')),
        resultsCellPreview: panelShown(state.folded, 'preview', gridSetting(state, values, 'cellPreview')),
        resultsProfileSelectedOnly: gridSetting(state, values, 'columnProfileSelectedOnly'), resultsRowSize: gridSetting(state, values, 'rowSize')
      }
    }
  }
  const displayCommand = (flag: GridFlag, close = false) => ({
    ...gridCommand,
    run: (args?: CommandArgs) => {
      const tabId = gridOwner(args)
      if (!tabId) return
      const state = output.get(tabId), on = gridSetting(state, settings.getSnapshot().values, flag)
      const panel = flag === 'columnProfile' ? 'profile' : flag === 'cellPreview' ? 'preview' : undefined
      const queryId = results.getSnapshot()[tabId]?.queryId
      // A panel that is on but folded away opens over the grid, rather than being turned off unseen.
      const enabled = !close && (!on || !!panel && !panelShown(state.folded, panel, on))
      if (enabled !== on || close) output.setGridSetting(tabId, flag, enabled)
      if (enabled && queryId && !focusHeld() && panel) results.panelRequests.emit({ tabId, queryId, panel })
    }
  })
  const sortTextCommand = (mode: 'chars' | 'bytes') => ({
    ...gridCommand,
    run: (args?: CommandArgs) => {
      const id = gridOwner(args)
      if (!id) return
      if (results.operations.anyBuilding(id)) return results.operations.refused(id)
      const current = gridSetting(output.get(id), settings.getSnapshot().values, 'sortText')
      output.setGridSetting(id, 'sortText', current === mode ? 'value' : mode)
    }
  })
  // Live and standalone grids share the Options choice. Never treat a stale query address as a global change.
  // In SSIS Studio only a focused or explicitly addressed grid owns these commands. Keep a
  // missing target empty during capture so it cannot borrow an off-screen query or its prompt.
  const missingSsisGrid = (args?: CommandArgs) => {
    if (args?.tabId || commands.effectiveWorkspace(args) !== 'ssis') return false
    const view = commandView(menuTargets, args)?.view
    return view !== 'live' && view !== 'grid'
  }
  const whitespaceTarget = (args?: CommandArgs) => {
    const shared = { id: undefined, current: settings.getSnapshot().values['queryResults.grid.whitespace'] }
    if (missingSsisGrid(args)) return
    const view = commandView(menuTargets, args)
    if (view?.view === 'live') return shared
    if (view?.bare) return outputRun(sources, args, view) ? shared : undefined
    const id = gridOwner(args)
    if (id) return { id, current: gridSetting(output.get(id), settings.getSnapshot().values, 'whitespace') }
    if (args?.target || args?.outputQueryId !== undefined || args?.outputEntry !== undefined) return
    if (!args?.tabId) return shared
    const doc = documents.get(args.tabId)
    if (doc && !isQueryDocument(doc)) return shared
  }
  const whitespaceCommand = (mode: 'spaces' | 'all') => ({
    // Use the same empty owner as a live grid so a hidden SQL query's prompt cannot intercept the command.
    capture: (args?: CommandArgs) => missingSsisGrid(args) ? { ...args, tabId: '' } : capture(args),
    when: (args?: CommandArgs) => !!whitespaceTarget(args),
    targetState: (args?: CommandArgs) => {
      const current = whitespaceTarget(args)?.current
      return { resultsWhitespaceSpaces: current === 'spaces', resultsWhitespaceAll: current === 'all' }
    },
    run: (args?: CommandArgs) => {
      const target = whitespaceTarget(args)
      if (!target) return
      const next = target.current === mode ? 'none' : mode
      if (target.id) output.setGridSetting(target.id, 'whitespace', next)
      else return settings.choose('queryResults.grid.whitespace', next)
    }
  })
  const navigationState = (args?: CommandArgs) => {
    const run = navigationRun(args)
    return { ...resultState(run), resultsTabs: !!run && tabs(run.tabId) }
  }
  const resultsRun = (args?: CommandArgs, onlyTabs = false) => {
    const run = navigationRun(args)
    if (!run) return undefined
    const { tabId, tab } = run
    const runnable = hasMultiSummary(tab) ? !!results.context.getSnapshot()[tabId] : tab.sets.length > 0 && hasResultSets(tabId)
    return !tab.bare && tab.status !== 'closed' && runnable && (!onlyTabs || tabs(tabId)) ? { tabId, tab } : undefined
  }
  const tabsRun = (args?: CommandArgs) => resultsRun(args, true)
  const showResults = (tabId: string, queryId: string) => {
    const current = () => !!documents.get(tabId) && results.getSnapshot()[tabId]?.queryId === queryId
    return current() && output.reveal(tabId, 'results', current) && current()
  }
  /** Selects the view `pick` names, revealing the owning query's Results; Stacked
   *  scrolls it into view (and the focus with it, from a grid), Tabs shows it. The view commands are Tabs' only: Stacked
   *  shows a Table and its Pivot together. */
  const selectResult = (pick: (tab: NonNullable<ReturnType<typeof resultsRun>>['tab'], tabId: string) => string | undefined, onlyTabs = false) => ({
    ...navigation, targetState: navigationState,
    when: (args?: CommandArgs) => { const run = resultsRun(args, onlyTabs); return !!run && pick(run.tab, run.tabId) !== undefined },
    run: (args?: CommandArgs) => {
      const run = resultsRun(args, onlyTabs), key = run && pick(run.tab, run.tabId)
      if (!run || key === undefined) return
      const entry = key === summaryEntryKey ? undefined : results.currentEntry(run.tabId, key)
      if (!showResults(run.tabId, run.tab.queryId) || (entry ? results.currentEntry(run.tabId, key)?.handle !== entry.handle : key !== summaryEntryKey)) return
      results.focusEntry(run.tabId, key)
      if (!tabs(run.tabId)) {
        const current = focusResults(run.tabId)
        stackReveals.request(run.tabId, key, undefined, () => current() && (!entry || results.currentEntry(run.tabId, key)?.handle === entry.handle))
      }
    }
  })
  /** Peek and Properties have no Results search box. Live grids provide their own Find. */
  const searchRun = (args?: CommandArgs) => {
    const run = outputRun(sources, args)
    return run && !run.view?.bare && !run.tab.bare && hasResultSets(run.tabId) ? run : undefined
  }
  /** F3 in a grid moves its active cell to the match as well; from the search box or the editor it only scrolls. */
  const findStep = (direction: 1 | -1) => ({
    capture, unavailable: navigation.unavailable,
    targetState: (args?: CommandArgs) => resultState(searchRun(args)),
    when: (args?: CommandArgs) => !!searchRun(args),
    run: (args?: CommandArgs) => {
      const run = searchRun(args)
      if (run && showResults(run.tabId, run.tab.queryId)) resultsSearch.step(run.tabId, direction, run.view?.view === 'grid')
    }
  })
  /** Find in Results is disabled while a multi-server run's Summary view is active in Tabs layout (no grid is shown). */
  const canSearchTab = (run: ReturnType<typeof searchRun>) => !!run && !(tabs(run.tabId) && isSummaryActive(run.tab))
  /** A grid button or menu names the exact result. Else use that query's focused grid (or its first in Stacked). */
  const saveTarget = (args?: CommandArgs): { tabId: string; key: string } | { live: LiveOutput } | { reason: string | undefined } => {
    if (missingSsisGrid(args)) return { reason: 'Select a result grid first.' }
    const live = liveOf(args)
    if (live) return live.hasRows() && (live.canSave?.() ?? true) ? { live } : { reason: undefined }
    const run = outputRun(sources, args)
    if (!run || args?.outputEntry === null || !hasResultSets(run.tabId)) return { reason: noResults }
    const { tabId, tab } = run
    const key = run.grid?.key ?? results.focusedEntry(tabId)?.key ?? (!tabs(tabId) ? tab.sets[0]?.key : undefined)
    return key === undefined ? { reason: 'Select a result grid first.' } : { tabId, key }
  }
  const exportAllExcelTarget = (args?: CommandArgs): { tabId: string } | { reason: string } => {
    const run = outputRun(sources, args)
    if (!run || run.view?.bare || run.tab.bare) return { reason: noResults }
    const status = results.canExportAllExcel(run.tabId)
    return status.ok ? { tabId: run.tabId } : { reason: status.reason }
  }
  const previewCell = (args?: CommandArgs) => {
    if (!args?.cell && !selected(targetOf(args))) return undefined
    const cell = addressedCell(args)
    if (!cell || cell.capturedPlan || results.getSnapshot()[cell.tabId]?.bare) return undefined
    const { tabId, entry, row, column, set } = cell
    const info = set.descriptor.columns[column]
    return info && !isHiddenColumn(info) ? { tabId, entry, row, column, source: previewSource(results.drawnViewOf(tabId, entry) ?? set.handle) } : undefined
  }
  const columnLayoutGrid = (args?: CommandArgs) => {
    const target = toolGrid(sources, args)
    if (!target) return undefined
    const tab = results.getSnapshot()[target.tabId]
    if (!tab || tab.bare || tab.status === 'closed' || results.orientation(target.tabId, target.key).transposed) return undefined
    const totalColumns = visibleColumnCount(target.set.descriptor)
    return totalColumns > 0 ? { ...target, totalColumns } : undefined
  }
  const columnLayoutTarget = (args?: CommandArgs) => {
    const grid = columnLayoutGrid(args)
    if (!grid) return undefined
    // A stale or out-of-bounds header must never fall through to a different active column.
    const column = grid.column ?? results.selection(grid.tabId, grid.key)?.active.column
    return column !== undefined && Number.isInteger(column) && column >= 0 && column < grid.totalColumns
      && !isHiddenColumn(grid.set.descriptor.columns[column]) ? { ...grid, column } : undefined
  }
  const captureColumns = (args?: CommandArgs) => captureTool(sources, args, 'first')
  const registrations = [
    commands.register('output.find', {
      capture,
      unavailable: args => liveOf(args) ? undefined : searchRun(args) ? 'Select a result grid first.' : navigation.unavailable(args) ?? noResults,
      when: args => { const live = liveOf(args); return live ? live.canFind() : canSearchTab(searchRun(args)) },
      run: args => {
        const live = liveOf(args)
        if (live) { live.find(); return }
        const run = searchRun(args)
        if (run && canSearchTab(run) && run.tab.sets.length && showResults(run.tabId, run.tab.queryId)) resultsSearch.focus(run.tabId, focusResults(run.tabId))
      }
    }),
    commands.register('output.findNext', findStep(1)),
    commands.register('output.findPrevious', findStep(-1)),
    commands.register('output.sortAscending', sortCommand('ascending', false)),
    commands.register('output.sortDescending', sortCommand('descending', false)),
    commands.register('output.thenSortAscending', sortCommand('ascending', true)),
    commands.register('output.thenSortDescending', sortCommand('descending', true)),
    commands.register('output.clearSort', {
      capture: captureView,
      when: args => { const shown = grid(targetOf(args)), live = liveOf(args); return live ? live.sortable && live.sorted() : !!shown && !!results.sortOf(shown.tabId, shown.key)?.keys.length },
      run: args => { const shown = grid(targetOf(args)), live = liveOf(args); if (live) { if (live.sortable) live.clearSort() } else if (shown) results.clearSort(shown.tabId, shown.key) }
    }),
    commands.register('output.filterColumnValues', {
      capture: captureView,
      when: args => { const at = sortTarget(args), live = liveColumn(args); return live ? live.live.canFilter(live.column) : !!at && results.canFilterColumn(at.tabId, at.key, at.column) },
      run: args => { const at = sortTarget(args), live = liveColumn(args); if (live) { if (live.live.canFilter(live.column)) live.live.filterColumn(live.column) } else if (at) results.filterColumn(at.tabId, at.key, at.column) }
    }),
    commands.register('output.filterSelection', selectionFilter('in')),
    commands.register('output.excludeSelection', selectionFilter('notIn')),
    commands.register('output.filterBetween', selectionFilter('between')),
    commands.register('output.excludeNulls', selectionFilter('notNull')),
    commands.register('output.filterDuplicates', duplicatesFilter(false)),
    commands.register('output.filterDuplicateRows', duplicatesFilter(true)),
    commands.register('output.keepSelectedRows', {
      capture: captureView,
      when: args => { const shown = grid(targetOf(args)); return !!shown && results.canKeepSelectedRows(shown.tabId, shown.key) },
      run: args => { const shown = grid(targetOf(args)); if (shown) results.keepSelectedRows(shown.tabId, shown.key) }
    }),
    commands.register('output.clearFilters', {
      capture: captureView,
      when: args => { const shown = grid(targetOf(args)), live = liveOf(args); return live ? live.filtered() : !!shown && !!results.sortOf(shown.tabId, shown.key)?.filters.length },
      run: args => { const shown = grid(targetOf(args)), live = liveOf(args); if (live) live.clearFilters(); else if (shown) results.clearFilters(shown.tabId, shown.key) }
    }),
    commands.register('output.sortTextByChars', sortTextCommand('chars')),
    commands.register('output.sortTextByBytes', sortTextCommand('bytes')),
    commands.register('output.copy', {
      capture: captureView,
      when: args => { const target = targetOf(args), live = liveOf(args); return live ? live.hasSelection() : !!selected(target) || (target?.view !== 'grid' && !!target?.selectedText) },
      run: async args => {
        const target = targetOf(args), cells = selected(target), live = liveOf(args)
        // ResultsService starts its own generation for stored rows.
        if (live || target?.selectedText) beginCopy()
        const headers = settings.get('queryResults.grid.copyColumnHeaders')
        if (live) { if (live.hasSelection()) live.copy(headers); return }
        // Tools › Options › Query Results › Results to Grid decides the header row; a single cell without headers copies raw.
        if (cells) {
          const format = resolveCopyFormat({ headers, singleCell: results.isSingleCell(cells.tabId, cells.key), multiline: settings.get('queryResults.grid.copyMultiline') })
          const failure = await results.copy(cells.tabId, cells.key, headers, format)
          if (failure) commands.reportError(failure)
        }
        else if (target && target.view !== 'grid' && target.selectedText) unwrap(await api.writeClipboardText(target.selectedText))
      }
    }),
    commands.register('output.copyWithHeaders', {
      capture: captureView,
      when: args => { const live = liveOf(args); return live ? live.hasSelection() : !!selected(targetOf(args)) },
      run: async args => {
        const live = liveOf(args)
        if (live) { beginCopy(); if (live.hasSelection()) live.copy(true, 'tsv'); return }
        const cells = selected(targetOf(args))
        const failure = cells && await results.copy(cells.tabId, cells.key, true, 'tsv')
        if (failure) commands.reportError(failure)
      }
    }),
    commands.register('output.copyRaw', {
      capture: captureView,
      when: args => { const live = liveOf(args); return live ? live.hasSelection() : !!selected(targetOf(args)) },
      run: async args => {
        const live = liveOf(args)
        if (live) { beginCopy(); if (live.hasSelection()) live.copy(false, 'raw'); return }
        const cells = selected(targetOf(args))
        const failure = cells && await results.copy(cells.tabId, cells.key, false, 'raw')
        if (failure) commands.reportError(failure)
      }
    }),
    ...([
      ['output.copyAsQuotedTsv', 'quotedTsv', true],
      ['output.copyAsCsv', 'csv', true],
      ['output.copyAsJson', 'json', false]
    ] as const).map(([id, format, useHeadersSetting]) => commands.register(id, {
      capture: captureView,
      when: args => { const live = liveOf(args); return live ? live.hasSelection() : !!selected(targetOf(args)) },
      run: async args => {
        const live = liveOf(args), headers = useHeadersSetting ? settings.get('queryResults.grid.copyColumnHeaders') : false
        if (live) { beginCopy(); if (live.hasSelection()) live.copy(headers, format); return }
        const cells = selected(targetOf(args))
        const failure = cells && await results.copy(cells.tabId, cells.key, headers, format)
        if (failure) commands.reportError(failure)
      }
    })),
    ...([
      ['output.copyAsSqlIn', false],
      ['output.copyAsSqlInDistinct', true]
    ] as const).map(([id, distinct]) => commands.register(id, {
      capture: captureView,
      when: args => { const live = liveOf(args); return (live ? live.hasSelection() : !!selected(targetOf(args))) && !singleColumnUnavailable(args) },
      unavailable: singleColumnUnavailable,
      run: async args => {
        const target = targetOf(args), live = liveOf(args)
        if (live) {
          beginCopy()
          const dialect = tabDialectOf(target?.tabId)
          if (live.hasSelection() && (!live.hasSingleColumnSelection || live.hasSingleColumnSelection())) {
            live.copy(false, 'sqlIn', { dialect, ...(distinct ? { distinct: true } : {}) })
          }
          return
        }
        const cells = selected(target)
        if (!cells) return
        if (!results.isSingleColumn(cells.tabId, cells.key)) { commands.reportError('Select cells from a single column for SQL IN.'); return }
        const dialect = entryDialectOf(cells.tabId, cells.set)
        const failure = await results.copy(cells.tabId, cells.key, false, 'sqlIn', { dialect, ...(distinct ? { distinct: true } : {}) })
        if (failure) commands.reportError(failure)
      }
    })),
    commands.register('output.copyAsSqlInsert', {
      capture: captureView,
      when: args => { const live = liveOf(args); return live ? live.hasSelection() : !!selected(targetOf(args)) },
      run: async args => {
        const target = targetOf(args), live = liveOf(args)
        if (live) { beginCopy(); if (live.hasSelection()) live.copy(true, 'sqlInsert', { dialect: tabDialectOf(target?.tabId) }); return }
        const cells = selected(target)
        if (!cells) return
        const dialect = entryDialectOf(cells.tabId, cells.set)
        const rawName = cells.set.descriptor.name?.trim()
        const tableName = rawName ? rawName.slice(0, 256) : undefined
        const failure = await results.copy(cells.tabId, cells.key, true, 'sqlInsert', { dialect, ...(tableName ? { tableName } : {}) })
        if (failure) commands.reportError(failure)
      }
    }),
    commands.register('output.copyAsMarkdown', {
      capture: captureView,
      when: args => { const live = liveOf(args); return live ? live.hasSelection() : !!selected(targetOf(args)) },
      run: async args => {
        const live = liveOf(args)
        if (live) { beginCopy(); if (live.hasSelection()) live.copy(true, 'markdown'); return }
        const cells = selected(targetOf(args))
        const failure = cells && await results.copy(cells.tabId, cells.key, true, 'markdown')
        if (failure) commands.reportError(failure)
      }
    }),
    commands.register('output.copyColumnName', {
      capture: captureView,
      when: args => { const live = liveColumn(args); return live ? live.live.columnName(live.column) !== undefined : !!sortTarget(args) },
      run: async args => {
        const at = sortTarget(args), live = liveColumn(args), name = live?.live.columnName(live.column)
        beginCopy()
        if (name !== undefined) unwrap(await api.writeClipboardText(name))
        else if (at) unwrap(await api.writeClipboardText(at.set.descriptor.columns[at.column].name))
      }
    }),
    commands.register('output.fitColumn', {
      capture: captureView,
      when: args => {
        const drawn = drawnFit(args), at = sortTarget(args), live = liveColumn(args)
        return live ? live.live.hasRows() : drawn ? results.canFitDrawn(drawn.tabId, drawn.key, drawn.row) : !!at && results.canFitColumn(at.tabId, at.key, at.column)
      },
      run: args => {
        const drawn = drawnFit(args), at = sortTarget(args), live = liveColumn(args)
        if (live) live.live.fitColumn(live.column)
        else if (drawn) results.fitDrawn(drawn.tabId, drawn.key, drawn.row)
        else if (at) results.fitColumn(at.tabId, at.key, at.column)
      }
    }),
    commands.register('output.columnPicker', {
      capture: captureColumns,
      when: args => !!columnLayoutGrid(args),
      run: args => {
        const target = columnLayoutGrid(args)
        if (!target) return
        const { tabId, key, set } = target
        const queryId = results.getSnapshot()[tabId]?.queryId
        // The same entry key can acquire a different Pivot or comparison while its toolbar is mounting.
        const current = () => results.getSnapshot()[tabId]?.queryId === queryId && currentGrid(results, tabId, key)?.set.handle === set.handle
          && !results.orientation(tabId, key).transposed
        if (!queryId || !showResults(tabId, queryId) || !current()) return
        const canFocus = focusResults(tabId)
        if (!canFocus()) return
        output.raise(tabId)
        columnPickerRequests.request({ tabId, entry: key, current, canFocus })
      }
    }),
    commands.register('output.pinColumn', {
      capture: captureColumns,
      when: args => !!columnLayoutTarget(args),
      run: args => {
        const at = columnLayoutTarget(args)
        if (!at) return
        const res = results.togglePinColumn(at.tabId, at.key, at.column)
        if (res.blockedReason) results.notify(at.tabId, res.blockedReason)
      }
    }),
    commands.register('output.pinColumnsUpToHere', {
      capture: captureColumns,
      when: args => !!columnLayoutTarget(args),
      run: args => {
        const at = columnLayoutTarget(args)
        if (!at) return
        const res = results.pinColumnsUpTo(at.tabId, at.key, at.column)
        if (res.blockedReason) results.notify(at.tabId, res.blockedReason)
      }
    }),
    commands.register('output.unpinAllColumns', {
      capture: captureColumns,
      when: args => {
        const target = columnLayoutGrid(args)
        return !!target && results.columnLayout(target.tabId, target.key).pinned.length > 0
      },
      run: args => {
        const target = columnLayoutGrid(args)
        if (target) results.unpinAllColumns(target.tabId, target.key)
      }
    }),
    commands.register('output.hideColumn', {
      capture: captureColumns,
      when: args => {
        const at = columnLayoutTarget(args)
        if (!at) return false
        const layout = results.columnLayout(at.tabId, at.key)
        return at.totalColumns - layout.hidden.length > 1
      },
      run: args => {
        const at = columnLayoutTarget(args)
        if (!at) return
        const res = results.hideColumn(at.tabId, at.key, at.column)
        if (res.blockedReason) results.notify(at.tabId, res.blockedReason)
      }
    }),
    commands.register('output.showAllColumns', {
      capture: captureColumns,
      when: args => {
        const target = columnLayoutGrid(args)
        return !!target && results.columnLayout(target.tabId, target.key).hidden.length > 0
      },
      run: args => {
        const target = columnLayoutGrid(args)
        if (target) results.showAllColumns(target.tabId, target.key)
      }
    }),
    commands.register('output.saveResultsAs', {
      capture: args => missingSsisGrid(args) ? { ...args, tabId: '' } : captureTool(sources, args, 'first'),
      unavailable: args => { const target = saveTarget(args); return 'reason' in target ? target.reason : undefined },
      when: args => !('reason' in saveTarget(args)),
      run: async args => {
        const target = saveTarget(args)
        if ('reason' in target) return
        if ('live' in target) { target.live.save(); return }
        const name = documents.get(target.tabId)?.name ?? ''
        const failure = await results.saveAs(target.tabId, target.key, baseName(name))
        if (failure) commands.reportError(failure)
      }
    }),
    commands.register('output.exportAllExcel', {
      capture,
      unavailable: args => { const target = exportAllExcelTarget(args); return 'reason' in target ? target.reason : undefined },
      when: args => !('reason' in exportAllExcelTarget(args)),
      run: async args => {
        const target = exportAllExcelTarget(args)
        if ('reason' in target) return
        const name = documents.get(target.tabId)?.name ?? ''
        const failure = await results.saveAllAsExcel(target.tabId, baseName(name))
        if (failure) commands.reportError(failure)
      }
    }),
    commands.register('output.previewCell', {
      capture: captureView,
      when: args => !!previewCell(args),
      run: args => {
        const preview = previewCell(args)
        if (!preview) return
        output.setGridSetting(preview.tabId, 'cellPreview', true)
        cellPreviewRequests.request(preview)
      }
    }),
    commands.register('output.openValue', {
      capture: captureView,
      when: args => !!valueCell(args),
      run: async args => {
        const cell = valueCell(args)
        if (!cell) return
        const { opened, message } = await results.openValue(cell.tabId, cell.entry, cell.row, cell.column, cell.capturedPlan)
        if (message) commands.reportError(message)
        // The value's tab is active now; typing goes to it, as in SSMS.
        if (opened) documents.focusActive()
      }
    }),
    commands.register('output.closeResult', {
      capture: args => {
        const captured = capture(args), target = closeEntry(captured)
        return target ? { ...captured, outputEntry: { key: target.key, result: target.handle.key } } : captured
      },
      unavailable: navigation.unavailable,
      when: args => !!closeEntry(args),
      run: args => {
        const target = closeEntry(args)
        if (!target) return
        // The grid unmounts: the focus goes to the grid the service gives it to, else to the Results tab, which stays.
        // Only when the focus is in a grid that closes; elsewhere it stays where it is.
        const closing = new Set(results.closing(target.tabId, target.key).map(entry => entry.key))
        const active = pendingFocusedWindow()?.document.activeElement ?? windows.activeElement()
        const from = active?.closest('[data-result-grid]')
        const own = from?.getAttribute('data-tab-id') === target.tabId && closing.has(from.getAttribute('data-result-entry') ?? '')
        if (results.currentEntry(target.tabId, target.key)?.handle !== target.handle || !results.removeEntry(target.tabId, target.key) || !own) return
        const next = results.getSnapshot()[target.tabId]?.focused
        focusOutput(focusHost, target.tabId, next === undefined ? 'tab' : { entry: next })
      }
    }),
    commands.register('output.closeResults', {
      capture, unavailable: navigation.unavailable,
      when: args => !!closeTab(args),
      run: async args => {
        const target = closeTab(args)
        if (!target) return
        const { tabId, queryId, running } = target
        const revision = windows.inputRevision
        if (running && !await queries.closeRunningJob(tabId)) return
        const current = () => {
          const tab = results.getSnapshot()[tabId]
          return tab?.queryId === queryId && tab.status !== 'running' && tab.status !== 'closed' && !!documents.get(tabId)
        }
        if (!current()) return
        const inside = focusedOutputOwner() === tabId && revision === windows.inputRevision && !focusHeld()
        if (inside) dismissOutput(output.root(tabId))
        if (!current()) return
        results.closeResults(tabId)
        if (results.getSnapshot()[tabId]?.queryId !== queryId) return
        queries.selectEstimateView(tabId, 'results')
        if (inside && output.get(tabId).shown) focusOutput(focusHost, tabId, 'tab')
      }
    }),
    commands.register('output.selectAll', {
      capture: captureView,
      when: args => {
        const target = targetOf(args)
        if (target?.view === 'live') return !!target.live?.hasRows()
        if (target?.view === 'grid') { const shown = grid(target); return !!shown && shown.rows > 0 && shown.columns > 0 }
        if (target?.view === 'messages') {
          const editor = messagesEditorOf(target.element)
          if (editor) return editor.hasText()
        }
        return !!target?.element.textContent
      },
      run: args => {
        const target = targetOf(args)
        if (target?.view === 'live') { if (target.live?.hasRows()) target.live.selectAll() }
        else if (target?.view === 'grid') { const shown = grid(target); if (shown) results.selectAll(shown.tabId, shown.key) }
        // Messages keep text selection (through Monaco when mounted); Chromium's Select All would select the whole window.
        else if (target) {
          const editor = target.view === 'messages' ? messagesEditorOf(target.element) : undefined
          if (editor) editor.selectAll()
          else target.element.ownerDocument.getSelection()?.selectAllChildren(target.element)
        }
      }
    }),
    commands.register('output.showSpaces', whitespaceCommand('spaces')),
    commands.register('output.showAllWhitespace', whitespaceCommand('all')),
    commands.register('output.toggleCellPreview', displayCommand('cellPreview')),
    commands.register('output.closeCellPreview', displayCommand('cellPreview', true)),
    commands.register('output.toggleCellPreviewLeft', { run: () => settings.choose('queryResults.grid.cellPreviewPosition', settings.getSnapshot().values['queryResults.grid.cellPreviewPosition'] === 'left' ? 'right' : 'left') }),
    commands.register('output.moveCellPreviewLeft', { run: () => settings.choose('queryResults.grid.cellPreviewPosition', 'left') }),
    commands.register('output.moveCellPreviewRight', { run: () => settings.choose('queryResults.grid.cellPreviewPosition', 'right') }),
    commands.register('output.toggleColumnProfile', displayCommand('columnProfile')),
    commands.register('output.toggleProfileSelectedColumns', displayCommand('columnProfileSelectedOnly')),
    commands.register('output.closeColumnProfile', displayCommand('columnProfile', true)),
    commands.register('output.toggleProfileLeft', { run: () => settings.choose('queryResults.grid.columnProfilePosition', settings.getSnapshot().values['queryResults.grid.columnProfilePosition'] === 'left' ? 'right' : 'left') }),
    commands.register('output.moveProfileLeft', { run: () => settings.choose('queryResults.grid.columnProfilePosition', 'left') }),
    commands.register('output.moveProfileRight', { run: () => settings.choose('queryResults.grid.columnProfilePosition', 'right') }),
    commands.register('output.toggleResultsTabs', {
      ...gridCommand,
      run: args => {
        const id = gridOwner(args)
        if (id) output.setGridSetting(id, 'layout', tabs(id) ? 'stacked' : 'tabs')
      }
    }),
    commands.register('output.nextResult', selectResult((tab, id) => stepResult(tab, 1, tabs(id) || tab.sets.length === 0))),
    commands.register('output.previousResult', selectResult((tab, id) => stepResult(tab, -1, tabs(id) || tab.sets.length === 0))),
    ...([1, 2, 3, 4, 5, 6, 7, 8] as const).map(place => commands.register(`output.goToResult${place}`, selectResult((tab, id) => jumpResult(tab, place, tabs(id) || tab.sets.length === 0)))),
    commands.register('output.goToLastResult', selectResult((tab, id) => jumpResult(tab, 'last', tabs(id) || tab.sets.length === 0))),
    commands.register('output.nextResultView', selectResult(tab => stepView(tab, 1), true)),
    commands.register('output.previousResultView', selectResult(tab => stepView(tab, -1), true)),
    commands.register('output.goToResult', {
      ...navigation, targetState: navigationState,
      when: args => !!tabsRun(args),
      run: args => {
        const run = tabsRun(args)
        if (!run) return
        // The picker is in the Results view's tab row; a layout drawn once the view shows takes the request then.
        if (showResults(run.tabId, run.tab.queryId)) pickerRequests.request(run.tabId, undefined, focusResults(run.tabId))
      }
    }),
    commands.register('output.toggleRowSize', displayCommand('rowSize')),
    commands.register('bigquery.saveResultsToTable', (() => {
      const targetOf = (args?: CommandArgs) => {
        if (!bigQuerySaveTable || !connections) return undefined
        const tabId = args?.tabId ?? documents.getSnapshot().activeId
        const doc = tabId ? documents.get(tabId) : undefined
        const tab = tabId ? results.getSnapshot()[tabId] : undefined
        if (!doc || !tab || tab.bare || tab.status !== 'completed') return undefined
        if (doc.readOnlyLock) return undefined
        const entry = tab.sets.find(s => s.key === args?.outputEntry?.key) ?? results.focusedEntry(tabId) ?? tab.sets[0]
        if (!entry || entry.descriptor.kind !== 'rows' || entry.sample) return undefined
        const activeHandle = results.drawnViewOf?.(tabId, entry.key) ?? entry.handle
        const snap = activeHandle.getSnapshot()
        if (snap.state === 'released' || snap.state === 'lost') return undefined
        const resolvedConnId = results.connectionForResult?.(tabId, entry.descriptor.resultId)
        const connId = resolvedConnId ?? (doc.multiMode ? undefined : doc.connectionId)
        if (!connId) return undefined
        const conn = connections.get(connId)
        if (!conn || !connections.isLiveBigQuery(connId)) return undefined
        const isRemote = snap.residence === 'remote'
        const targetSummary = entry.descriptor.targetKey
          ? tab.multiSummary?.targets.find(t => t.targetKey === entry.descriptor.targetKey)
          : undefined
        const job = targetSummary?.job ?? tab.summary?.job
        let resolvedJobId: string | undefined
        let resolvedLocation: string | undefined
        if (!isRemote) {
          if (!job?.jobId || activeHandle !== entry.handle) return undefined
          if (job.statementType === 'SCRIPT') {
            const childResultIndex = typeof entry.descriptor.index === 'number' ? entry.descriptor.index + 1 : entry.number
            const child = job.childTables?.find(c => c.resultIndex === childResultIndex)
            if (!child?.jobId) return undefined
            resolvedJobId = child.jobId
            resolvedLocation = child.location ?? job.location
          } else {
            resolvedJobId = job.jobId
            resolvedLocation = job.location
          }
        }
        return { doc, conn, entry, activeHandle, snap, isRemote, resolvedJobId, resolvedLocation }
      }
      return {
        when: (args?: CommandArgs) => !!targetOf(args),
        run: (args?: CommandArgs) => {
          const target = targetOf(args)
          if (!target || !bigQuerySaveTable) return
          const { doc, conn, entry, activeHandle, snap, isRemote, resolvedJobId, resolvedLocation } = target
          const totalRows = snap.rowsTotal
          const keptRows = snap.rowsAvailable
          const fullTableNote = totalRows !== undefined && keptRows < totalRows
            ? `grid shows ${keptRows.toLocaleString('en-US')} of ${totalRows.toLocaleString('en-US')} total rows`
            : snap.truncated
              ? `grid was capped at ${keptRows.toLocaleString('en-US')} rows`
              : undefined
          bigQuerySaveTable.open({
            connectionId: conn.id,
            defaultProject: conn.options.provider === 'bigquery' ? conn.options.project : conn.server,
            defaultDataset: doc.database || (conn.options.provider === 'bigquery' ? conn.options.dataset : undefined),
            sourceLabel: entry.label ? `${doc.name} — ${entry.label}` : doc.name,
            ...fullTableNote ? { fullTableNote } : {},
            environment: conn.environment,
            readOnly: Boolean(doc.readOnlyLock),
            ...isRemote
              ? { resultId: activeHandle.key.resultId, generation: activeHandle.key.generation }
              : { jobId: resolvedJobId, ...resolvedLocation ? { location: resolvedLocation } : {} }
          })
        }
      }
    })())
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
