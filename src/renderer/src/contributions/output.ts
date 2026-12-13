import type { ApiResult, SqlDialect, VariaApi } from '../../../shared/contracts'
import { documentProvider } from '../documents'
import { resolveCopyFormat } from '../../../shared/results/text-writer'
import { beginCopy } from '../grid/copy-generation'
import { messagesEditorOf } from '../results/messages-editor-registry'
import { outputPaneIds } from '../../../shared/layouts'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { resolveBlocks } from '../grid/selection'
import type { LiveOutput, OutputTarget } from '../menus/targets'
import { hasMultiSummary, isSummaryActive, summaryEntryKey, targetOfEntry, type ResultSetEntry, type SelectionFilter } from '../results/ResultsService'
import { requestFrame, windows } from '../core/windows'
import { commandView, currentGrid, outputRun, toolGrid } from './output-target'
import { jumpResult, pickerRequests, stackReveals, stepResult, stepView } from '../grid/result-picker'
import { columnPickerRequests } from '../grid/ColumnPickerPopover'
import { focusHeld } from '../core/modal'
import { isHiddenColumn, visibleColumnCount } from '../grid/hidden-columns'
import { cellPreviewRequests, previewSource } from '../results/cell-preview'

const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }

/** Closing a running job must not reopen hidden output on its way out. Keep the finish itself synchronous. */
export function revealFinishedOutput({ queries, results, documents }: Pick<Workbench, 'queries' | 'results' | 'documents'>, tabId: string, queryId: string, reveal: () => void): void {
  const current = () => {
    const tab = results.getSnapshot()[tabId]
    return tabId === documents.getSnapshot().activeId && tab?.queryId === queryId && tab.status !== 'closed'
  }
  if (!current()) return
  const closing = queries.pendingResultClose(queryId)
  if (!closing) { reveal(); return }
  const input = windows.inputRevision, version = queries.executionVersion(tabId), view = results.getSnapshot()[tabId].view
  void closing.then(closed => {
    if (!closed && current() && version === queries.executionVersion(tabId) && input === windows.inputRevision && view === results.getSnapshot()[tabId].view) reveal()
  })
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
export function outputContribution({ commands, results, queries, menuTargets, documents, settings, resultsSearch, panes }: Pick<Workbench, 'commands' | 'results' | 'queries' | 'menuTargets' | 'documents' | 'settings' | 'resultsSearch' | 'panes'>, api: Pick<VariaApi, 'writeClipboardText'>): Disposable {
  // The setting changes once main has saved it, so a second toggle meanwhile toggles the layout still being saved: two quick
  // presses cancel out, as SettingsService.toggle's do.
  let layoutTarget: 'stacked' | 'tabs' | undefined
  const toggleLayout = async () => {
    const next = (layoutTarget ?? settings.getSnapshot().values['queryResults.grid.layout']) === 'tabs' ? 'stacked' : 'tabs'
    layoutTarget = next
    try { await settings.choose('queryResults.grid.layout', next) } finally { if (layoutTarget === next) layoutTarget = undefined }
  }
  const showWhitespace = (mode: 'spaces' | 'all') =>
    settings.choose('queryResults.grid.whitespace', settings.getSnapshot().values['queryResults.grid.whitespace'] === mode ? 'none' : mode)
  const sources = { results, documents, menuTargets }
  const targetOf = (args?: CommandArgs) => {
    const view = commandView(menuTargets, args)
    return view?.queryId !== undefined && results.getSnapshot()[view.tabId]?.queryId !== view.queryId ? undefined : view
  }
  const tabDialectOf = (tabId: string | undefined): SqlDialect => {
    const doc = tabId ? documents.get(tabId) : undefined
    if (!doc) return 'sqlserver'
    if (doc.kind === 'bigQueryProperties' || doc.kind === 'bigQueryJobs') return 'bigquery'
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
  // Sort text by sorts every text-sorted grid again: while a sort or filter is built it is held off like the grid's own.
  const showSortText = (mode: 'chars' | 'bytes', args?: CommandArgs) => results.operations.anyBuilding() ? results.operations.refused(undefined, undefined, targetOf(args)?.tabId ?? args?.tabId) :
    settings.choose('queryResults.grid.sortText', settings.getSnapshot().values['queryResults.grid.sortText'] === mode ? 'value' : mode)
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
    when: (args?: CommandArgs) => !!sortTarget(args) || !!liveSort(args),
    run: (args?: CommandArgs) => {
      const at = sortTarget(args), live = liveSort(args)
      if (at) results.sortBy(at.tabId, at.key, at.column, direction, add)
      else if (live) live.live.sort(live.column, direction === 'descending', add)
    }
  })
  /** A filter by the grid's selection: the menu's grid, else the focused one. */
  const selectionFilter = (kind: SelectionFilter) => ({
    when: (args?: CommandArgs) => { const shown = grid(targetOf(args)); return !!shown && results.canFilterSelection(shown.tabId, shown.key, kind) },
    run: (args?: CommandArgs) => { const shown = grid(targetOf(args)); if (shown) results.filterSelection(shown.tabId, shown.key, kind) }
  })
  const duplicatesFilter = (allColumns: boolean) => ({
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
  const tabs = () => settings.getSnapshot().values['queryResults.grid.layout'] === 'tabs'
  const navigationRun = (args?: CommandArgs) => {
    const view = commandView(menuTargets, args)
    return view?.bare ? outputRun(sources, { tabId: documents.getSnapshot().activeId }) : outputRun(sources, args, view)
  }
  const resultState = (run: ReturnType<typeof outputRun>) => ({
    hasResults: !!run && !!results.context.getSnapshot()[run.tabId], hasResultSets: hasResultSets(run?.tabId)
  })
  const navigationState = (args?: CommandArgs) => resultState(navigationRun(args))
  const resultsRun = (args?: CommandArgs, onlyTabs = false) => {
    const run = navigationRun(args)
    if (!run) return undefined
    const { tabId, tab } = run
    const runnable = hasMultiSummary(tab) ? !!results.context.getSnapshot()[tabId] : tab.sets.length > 0 && hasResultSets(tabId)
    return !tab.bare && tab.status !== 'closed' && runnable && (!onlyTabs || tabs()) ? { tabId, tab } : undefined
  }
  const tabsRun = (args?: CommandArgs) => resultsRun(args, true)
  /** Shows the Results view and its panel without moving the focus: in a popout, its tab; with every output panel closed
   *  (Ctrl+R), the output panels Ctrl+R hid, back as they were, with Results' tab selected; otherwise the dock's reveal,
   *  which opens it again when closed, shows its hidden group, ends another group's maximize and selects its tab. */
  const showResults = (tabId: string, queryId: string) => {
    // The dock follows the active document. Activate the named owner before asking its toolbar or picker to mount.
    if (documents.getSnapshot().activeId !== tabId) documents.activate(tabId)
    const current = () => documents.getSnapshot().activeId === tabId && results.getSnapshot()[tabId]?.queryId === queryId
    if (!current()) return false
    results.setView(tabId, 'results')
    if (!current()) return false
    if (!panes.getSnapshot().results) {
      if (panes.location('results') === 'window') panes.select('results')
      else if (outputPaneIds.every(id => panes.location(id) === 'closed')) { void commands.execute('view.toggleResultsPane', undefined, 'toolbar'); panes.select('results') }
      else void commands.execute('window.results', undefined, 'toolbar')
    }
    return current()
  }
  /** Selects the view `pick` names, showing the Results view if Messages or another output panel had its place; Stacked
   *  scrolls it into view (and the focus with it, from a grid), Tabs shows it. The view commands are Tabs' only: Stacked
   *  shows a Table and its Pivot together. */
  const selectResult = (pick: (tab: NonNullable<ReturnType<typeof resultsRun>>['tab']) => string | undefined, onlyTabs = false) => ({
    targetState: navigationState,
    when: (args?: CommandArgs) => { const run = resultsRun(args, onlyTabs); return !!run && pick(run.tab) !== undefined },
    run: (args?: CommandArgs) => {
      const run = resultsRun(args, onlyTabs), key = run && pick(run.tab)
      if (!run || key === undefined || !showResults(run.tabId, run.tab.queryId)) return
      results.focusEntry(run.tabId, key)
      if (!tabs()) stackReveals.request(run.tabId, key)
    }
  })
  /** Peek and Properties have no Results search box. Live grids provide their own Find. */
  const searchRun = (args?: CommandArgs) => {
    const run = outputRun(sources, args)
    return run && !run.view?.bare && !run.tab.bare && hasResultSets(run.tabId) ? run : undefined
  }
  /** F3 in a grid moves its active cell to the match as well; from the search box or the editor it only scrolls. */
  const findStep = (direction: 1 | -1) => ({
    targetState: (args?: CommandArgs) => resultState(searchRun(args)),
    when: (args?: CommandArgs) => !!searchRun(args),
    run: (args?: CommandArgs) => {
      const run = searchRun(args)
      if (run && showResults(run.tabId, run.tab.queryId)) resultsSearch.step(run.tabId, direction, run.view?.view === 'grid')
    }
  })
  /** Find in Results is disabled while a multi-server run's Summary view is active in Tabs layout (no grid is shown). */
  const canSearchTab = (run: ReturnType<typeof searchRun>) => !!run && !(tabs() && isSummaryActive(run.tab))
  /** A grid button or menu names the exact result. Else use that query's focused grid (or its first in Stacked). */
  const saveTarget = (args?: CommandArgs): { tabId: string; key: string } | { live: LiveOutput } | { reason: string | undefined } => {
    const live = liveOf(args)
    if (live) return live.hasRows() && (live.canSave?.() ?? true) ? { live } : { reason: undefined }
    const run = outputRun(sources, args)
    if (!run || args?.outputEntry === null || !hasResultSets(run.tabId)) return { reason: noResults }
    const { tabId, tab } = run
    const key = run.grid?.key ?? results.focusedEntry(tabId)?.key ?? (!tabs() ? tab.sets[0]?.key : undefined)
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
    const at = sortTarget(args)
    if (at) {
      const tab = results.getSnapshot()[at.tabId]
      if (!tab || tab.bare || tab.status === 'closed' || results.orientation(at.tabId, at.key).transposed) return undefined
      const totalColumns = visibleColumnCount(at.set.descriptor)
      return at.column < totalColumns ? { ...at, totalColumns } : undefined
    }
    const g = columnLayoutGrid(args)
    if (!g) return undefined
    const activeCol = results.selection(g.tabId, g.key)?.active.column
    if (activeCol === undefined || !Number.isInteger(activeCol) || activeCol < 0 || activeCol >= g.totalColumns) return undefined
    return { tabId: g.tabId, key: g.key, set: g.set, column: activeCol, totalColumns: g.totalColumns }
  }
  const registrations = [
    commands.register('output.find', {
      unavailable: args => liveOf(args) ? undefined : searchRun(args) ? 'Select a result grid first.' : noResults,
      when: args => { const live = liveOf(args); return live ? live.canFind() : canSearchTab(searchRun(args)) },
      run: args => {
        const live = liveOf(args)
        if (live) { live.find(); return }
        const run = searchRun(args)
        if (run && canSearchTab(run) && run.tab.sets.length && showResults(run.tabId, run.tab.queryId)) resultsSearch.focus(run.tabId)
      }
    }),
    commands.register('output.findNext', findStep(1)),
    commands.register('output.findPrevious', findStep(-1)),
    commands.register('output.sortAscending', sortCommand('ascending', false)),
    commands.register('output.sortDescending', sortCommand('descending', false)),
    commands.register('output.thenSortAscending', sortCommand('ascending', true)),
    commands.register('output.thenSortDescending', sortCommand('descending', true)),
    commands.register('output.clearSort', {
      when: args => { const shown = grid(targetOf(args)), live = liveOf(args); return live ? live.sortable && live.sorted() : !!shown && !!results.sortOf(shown.tabId, shown.key)?.keys.length },
      run: args => { const shown = grid(targetOf(args)), live = liveOf(args); if (live) { if (live.sortable) live.clearSort() } else if (shown) results.clearSort(shown.tabId, shown.key) }
    }),
    commands.register('output.filterColumnValues', {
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
      when: args => { const shown = grid(targetOf(args)); return !!shown && results.canKeepSelectedRows(shown.tabId, shown.key) },
      run: args => { const shown = grid(targetOf(args)); if (shown) results.keepSelectedRows(shown.tabId, shown.key) }
    }),
    commands.register('output.clearFilters', {
      when: args => { const shown = grid(targetOf(args)), live = liveOf(args); return live ? live.filtered() : !!shown && !!results.sortOf(shown.tabId, shown.key)?.filters.length },
      run: args => { const shown = grid(targetOf(args)), live = liveOf(args); if (live) live.clearFilters(); else if (shown) results.clearFilters(shown.tabId, shown.key) }
    }),
    commands.register('output.sortTextByChars', { run: args => showSortText('chars', args) }),
    commands.register('output.sortTextByBytes', { run: args => showSortText('bytes', args) }),
    commands.register('output.copy', {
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
      when: args => { const live = liveColumn(args); return live ? live.live.columnName(live.column) !== undefined : !!sortTarget(args) },
      run: async args => {
        const at = sortTarget(args), live = liveColumn(args), name = live?.live.columnName(live.column)
        beginCopy()
        if (name !== undefined) unwrap(await api.writeClipboardText(name))
        else if (at) unwrap(await api.writeClipboardText(at.set.descriptor.columns[at.column].name))
      }
    }),
    commands.register('output.fitColumn', {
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
      when: args => !!columnLayoutGrid(args),
      run: args => {
        const target = columnLayoutGrid(args)
        if (!target) return
        const queryId = results.getSnapshot()[target.tabId]?.queryId
        if (!queryId || !showResults(target.tabId, queryId)) return
        columnPickerRequests.request(target.tabId, target.key, args?.anchor instanceof HTMLElement ? args.anchor : undefined)
      }
    }),
    commands.register('output.pinColumn', {
      when: args => !!columnLayoutTarget(args),
      run: args => {
        const at = columnLayoutTarget(args)
        if (!at) return
        const res = results.togglePinColumn(at.tabId, at.key, at.column)
        if (res.blockedReason) results.notify(at.tabId, res.blockedReason)
      }
    }),
    commands.register('output.pinColumnsUpToHere', {
      when: args => !!columnLayoutTarget(args),
      run: args => {
        const at = columnLayoutTarget(args)
        if (!at) return
        const res = results.pinColumnsUpTo(at.tabId, at.key, at.column)
        if (res.blockedReason) results.notify(at.tabId, res.blockedReason)
      }
    }),
    commands.register('output.unpinAllColumns', {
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
      when: args => !!previewCell(args),
      run: async args => {
        const preview = previewCell(args)
        if (!preview) return
        cellPreviewRequests.request(preview)
        await settings.choose('queryResults.grid.cellPreview', true)
      }
    }),
    commands.register('output.openValue', {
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
      when: args => !!closeEntry(args),
      run: args => {
        const target = closeEntry(args)
        if (!target) return
        // The grid unmounts: the focus goes to the grid the service gives it to, else to the Results tab, which stays.
        // Only when the focus is in a grid that closes; elsewhere it stays where it is.
        const closing = new Set(results.closing(target.tabId, target.key).map(entry => entry.key))
        const from = windows.activeElement()?.closest('[data-result-grid]')
        const own = from?.getAttribute('data-tab-id') === target.tabId && closing.has(from.getAttribute('data-result-entry') ?? '') ? from.closest('.output-panel') : undefined
        own?.querySelector<HTMLElement>('[role="tab"][data-output-tab="results"]')?.focus({ preventScroll: true })
        if (results.currentEntry(target.tabId, target.key)?.handle !== target.handle || !results.removeEntry(target.tabId, target.key) || !own) return
        const next = results.getSnapshot()[target.tabId]?.focused
        if (next !== undefined) own.querySelector<HTMLElement>(`[data-result-grid][data-result-entry="${next}"]`)?.focus({ preventScroll: true })
      }
    }),
    commands.register('output.closeResults', {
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
        // The grid and its tools unmount. Leave focus on the surviving Results tab in their own window; closing another
        // query's contextual results leaves focus in the current query alone.
        const active = windows.activeElement(), panel = active?.closest('.output-panel')
        const ownPanel = panel?.getAttribute('data-tab-id') === tabId && revision === windows.inputRevision && !focusHeld() ? panel : undefined
        const before = ownPanel?.querySelector<HTMLElement>('[role="tab"][data-output-tab="results"]')
        before?.focus({ preventScroll: true })
        if (!current()) return
        results.closeResults(tabId)
        if (results.getSnapshot()[tabId]?.queryId !== queryId) return
        queries.selectEstimateView(tabId, 'results')
        if (ownPanel && ownPanel.getAttribute('data-output-panel') !== 'results') {
          const doc = ownPanel.ownerDocument
          let moved = false
          const input = () => { moved = true }, events = ['pointerdown', 'focusin'] as const
          for (const event of events) doc.addEventListener(event, input, true)
          panes.select('results')
          // Messages' copy of the Results tab leaves when its panel switches. Focus the surviving tab after that render,
          // provided the same output still owns focus; a later editor, menu, dialog or execution takes precedence.
          requestFrame(() => {
            for (const event of events) doc.removeEventListener(event, input, true)
            const focused = doc.activeElement, run = results.getSnapshot()[tabId]
            if (moved || revision !== windows.inputRevision || focusHeld() || windows.activeDocument() !== doc || !run || run.queryId !== queryId || run.status !== 'closed'
              || focused && focused !== doc.body && focused !== before && focused !== active) return
            const target = doc.querySelector<HTMLElement>(`[data-tab-id="${tabId}"][data-output-panel="results"] [data-output-tab="results"]`)
            if (target?.closest('[data-tab-id]')?.getAttribute('data-tab-id') === tabId && target.checkVisibility()) target.focus({ preventScroll: true })
          })
        }
      }
    }),
    commands.register('output.selectAll', {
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
    // Saved, or applied for this session when the save fails (SettingsService.choose); a choice already on turns the marks off.
    commands.register('output.showSpaces', { run: () => showWhitespace('spaces') }),
    commands.register('output.showAllWhitespace', { run: () => showWhitespace('all') }),
    commands.register('output.toggleCellPreview', { run: () => settings.toggle('queryResults.grid.cellPreview') }),
    commands.register('output.closeCellPreview', { run: () => settings.choose('queryResults.grid.cellPreview', false) }),
    commands.register('output.toggleCellPreviewLeft', { run: () => settings.choose('queryResults.grid.cellPreviewPosition', settings.getSnapshot().values['queryResults.grid.cellPreviewPosition'] === 'left' ? 'right' : 'left') }),
    commands.register('output.moveCellPreviewLeft', { run: () => settings.choose('queryResults.grid.cellPreviewPosition', 'left') }),
    commands.register('output.moveCellPreviewRight', { run: () => settings.choose('queryResults.grid.cellPreviewPosition', 'right') }),
    commands.register('output.toggleColumnProfile', { run: () => settings.toggle('queryResults.grid.columnProfile') }),
    commands.register('output.toggleProfileSelectedColumns', { run: () => settings.toggle('queryResults.grid.columnProfileSelectedOnly') }),
    commands.register('output.closeColumnProfile', { run: () => settings.choose('queryResults.grid.columnProfile', false) }),
    commands.register('output.toggleProfileLeft', { run: () => settings.choose('queryResults.grid.columnProfilePosition', settings.getSnapshot().values['queryResults.grid.columnProfilePosition'] === 'left' ? 'right' : 'left') }),
    commands.register('output.moveProfileLeft', { run: () => settings.choose('queryResults.grid.columnProfilePosition', 'left') }),
    commands.register('output.moveProfileRight', { run: () => settings.choose('queryResults.grid.columnProfilePosition', 'right') }),
    commands.register('output.toggleResultsTabs', { run: toggleLayout }),
    commands.register('output.nextResult', selectResult(tab => stepResult(tab, 1, tabs() || tab.sets.length === 0))),
    commands.register('output.previousResult', selectResult(tab => stepResult(tab, -1, tabs() || tab.sets.length === 0))),
    ...([1, 2, 3, 4, 5, 6, 7, 8] as const).map(place => commands.register(`output.goToResult${place}`, selectResult(tab => jumpResult(tab, place, tabs() || tab.sets.length === 0)))),
    commands.register('output.goToLastResult', selectResult(tab => jumpResult(tab, 'last', tabs() || tab.sets.length === 0))),
    commands.register('output.nextResultView', selectResult(tab => stepView(tab, 1), true)),
    commands.register('output.previousResultView', selectResult(tab => stepView(tab, -1), true)),
    commands.register('output.goToResult', {
      targetState: navigationState,
      when: args => !!tabsRun(args),
      run: args => {
        const run = tabsRun(args)
        if (!run) return
        // The picker is in the Results view's tab row; a layout drawn once the view shows takes the request then.
        if (showResults(run.tabId, run.tab.queryId)) pickerRequests.request(run.tabId)
      }
    }),
    commands.register('output.toggleRowSize', { run: () => settings.toggle('queryResults.grid.rowSize') })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
