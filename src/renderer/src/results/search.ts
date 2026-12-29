// Search in results (the results toolbar's search box): every grid of a tab's run searched in the backend (results.search)
// through the order it shows, or its column names matched here from the descriptors. Rows never come to the renderer: each
// grid keeps one run of matches (at most limits.search.maxMatches, in whole rows) around the active match, and asks for the
// next run when a step leaves it.
import type { ResultsSearchResult } from '../../../shared/contracts'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { SnapshotStore } from '../core/store'
import { browserTimers, type Timers } from '../core/timers'
import type { Disposable } from '../core/types'
import { cellKey, type GridMarks } from '../grid/marks'
import { ResultError, type ResultHandle } from './ResultClient'
import { setKey, type EntryKey, type ResultsService, type TabResults } from './ResultsService'
import { formatCount } from './status'
import { isHiddenColumn } from '../grid/hidden-columns'
import { isRemoteView } from './remote-views'

export type { GridMarks }

export type SearchMode = 'values' | 'columns' | 'both'

/**
 * One tab's search. `total` counts the matches (values), matching columns (columns), or both (both) over every grid,
 * `current` is the active one's place among them (-1 for none). `columnHits` and `cellHits` break the total down for
 * both mode. `partial`: a grid was still loading, so more rows may match; `approximate`: a truncated value was searched
 * by its stored prefix; `skipped`: a windowed BigQuery result was not searched (its rows are not in memory) while others
 * were, so the count leaves its matches out. `reveal` changes when the active match should scroll into view
 * (`revealEntry` is its grid's entry; `revealSelect`: the grid also makes it its active cell, for a step taken from a
 * grid); `focus` when the search box should take the focus. `marks` and `revealEntry` are by entry key, and name only
 * entries the run still has. `announcement` is what the box's live region says: the count once it
 * has settled for announceDelayMs, so typing and grids arriving one by one do not read out every count in between.
 */
export interface TabSearch {
  readonly text: string
  readonly mode: SearchMode
  readonly status: 'idle' | 'searching' | 'done' | 'failed'
  readonly total: number
  readonly current: number
  /** Columns mode: the columns of every grid. */
  readonly columns: number
  /** Matching column names across every grid (columns and both modes). */
  readonly columnHits: number
  /** Matching cells across every grid (values and both modes). */
  readonly cellHits: number
  readonly partial: boolean
  readonly approximate: boolean
  readonly skipped?: boolean
  readonly error?: string
  readonly marks: ReadonlyMap<EntryKey, GridMarks>
  readonly reveal: number
  readonly revealEntry?: EntryKey
  readonly revealSelect: boolean
  readonly focus: number
  readonly announcement: string
}

/** A grid's search: the entry it searched (`key`), what it searched (`handle`, `signature`), how many matched, the
 *  run of matches held, and every distinct column index that held a match across the searched rows. */
interface GridRun {
  readonly key: EntryKey
  readonly handle: ResultHandle
  /** '' once its rows are known to have gone: the next search again searches it whatever its target says. */
  signature: string
  total: number
  approximate: boolean
  complete: boolean
  searched: number
  /** The matches before `rows[0]`. */
  first: number
  rows: readonly number[]
  columns: readonly number[]
  /** Every distinct column that matched across all searched rows (used in both mode to keep those columns undimmed). */
  matchedColumns: readonly number[]
}
/** Where a new search starts: the entries in the order it looks through them, the one on screen first, then the ones after
 *  it, around the end; and the active cell of the first. */
interface SearchStart { readonly order: readonly EntryKey[]; readonly cell?: { readonly row: number; readonly column: number } }
type ActiveMatch = { readonly kind: 'cell'; readonly grid: GridRun; readonly local: number } | { readonly kind: 'column'; readonly key: EntryKey; readonly column: number }
interface TabState {
  text: string
  mode: SearchMode
  status: TabSearch['status']
  error?: string
  /** Run-level cell-search failure kept across step-level ensureRun failures/recoveries in both mode. */
  partialError?: string
  /** A windowed result answered REMOTE_RESULT while others were searched. */
  skipped?: boolean
  current: number
  /** Where the search that has no active match yet looks for its first. */
  start?: SearchStart
  grids: GridRun[]
  /** Columns mode: each grid's matching columns, by entry key. */
  names: Map<EntryKey, number[]>
  columnCount: number
  /** What the search covers: the run, and each grid's view and completeness; a change searches again. */
  signature: string
  /** The running search of every grid. */
  abort?: AbortController
  /** The running read of the run that holds the active match. */
  fetch?: AbortController
  timer?: unknown
  reveal: number
  /** The entry the active match is in. */
  revealKey?: EntryKey
  revealSelect: boolean
  /** The reveal a grid has carried out. */
  revealed?: number
  /** True while a fresh search has not yet revealed its first match (survives an interrupting resultsChanged re-run). */
  revealPending?: boolean
  /** The signature a released run read searched again at, so a read that fails again says so instead of looping. */
  retried?: string
  announcement: string
  announceTimer?: unknown
  announcePending?: string
  focus: number
  /** A focus asked for that no search box has taken yet. */
  focusPending?: () => boolean
  published?: TabSearch
}

const idle: TabSearch = { text: '', mode: 'values', status: 'idle', total: 0, current: -1, columns: 0, columnHits: 0, cellHits: 0, partial: false, approximate: false, marks: new Map(), reveal: 0, revealSelect: false, focus: 0, announcement: '' }
const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError'
/** Column names match ignoring case and accents, as identifiers do under the usual _CI_AI collations. */
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
/** Typing searches once it pauses this long; Enter searches at once. */
export const searchDelayMs = 200
/** The live region speaks a count only once it has stayed the same this long. */
export const announceDelayMs = 500
const searchFailed = 'The results could not be searched.'
/** A search from an active cell reads its matches from this many rows above it, so the rows on screen above are marked too. */
const rowsAboveStart = 200
/** Whether an answer's run of matches ends above `row` with more of them to come. */
const endsBefore = (found: ResultsSearchResult, row: number) =>
  found.matchRows.length > 0 && found.matchRows[found.matchRows.length - 1]! < row && found.first + found.matchRows.length < found.total
type SearchedResults = Pick<ResultsService, 'getSnapshot' | 'subscribe' | 'sortOf' | 'focusedEntry' | 'viewState'>

export class ResultsSearchService extends SnapshotStore<Readonly<Record<string, TabSearch>>> implements Disposable {
  private readonly results: SearchedResults
  private readonly timers: Timers
  private readonly maxMatches: number
  private readonly tabs = new Map<string, TabState>()
  /** Each held run's matched cells, by its rows (a new run brings new rows): a step only moves the active marker, so it
   *  rebuilds no grid's set. */
  private readonly cellSets = new WeakMap<readonly number[], ReadonlySet<number>>()
  /** What each tab's stack says it has on screen (`trackShown`). */
  private readonly shown = new Map<string, () => EntryKey | undefined>()
  private readonly unsubscribe: () => void
  private disposed = false

  constructor(o: { results: SearchedResults; timers?: Timers; maxMatches?: number }) {
    super({})
    this.results = o.results
    this.timers = o.timers ?? browserTimers
    this.maxMatches = o.maxMatches ?? wire.search.maxMatches
    this.unsubscribe = this.results.subscribe(() => this.resultsChanged())
  }

  /** A tab's search, or the idle one. */
  of(tabId: string): TabSearch { return this.getSnapshot()[tabId] ?? idle }

  /** The search box's text: searched once typing pauses (at once with `now`, or in purely in-memory `columns` mode); empty clears the search. */
  setText(tabId: string, text: string, now = false): void {
    const tab = this.state(tabId)
    const next = text.slice(0, wire.search.maxText)
    if (next === tab.text && !now) return
    tab.text = next
    this.restart(tabId, tab, now || tab.mode === 'columns' ? 0 : searchDelayMs)
  }

  setMode(tabId: string, mode: SearchMode): void {
    const tab = this.state(tabId)
    if (tab.mode === mode) return
    tab.mode = mode
    this.restart(tabId, tab, 0)
  }

  /** Next (1) or previous (-1) match, wrapping; a search still waiting for typing to pause runs first. `select`: the step
   *  came from a grid (F3 there), so the match also becomes the active cell, which the grid announces and Copy copies. */
  step(tabId: string, delta: 1 | -1, select = false): void {
    const tab = this.tabs.get(tabId)
    if (!tab || !tab.text) return
    if (tab.timer !== undefined) return this.restart(tabId, tab, 0)
    const total = this.total(tab)
    if (total === 0) return
    tab.current = tab.current < 0 ? (delta > 0 ? this.startPlace(tab) : total - 1) : (tab.current + delta + total) % total
    this.reveal(tab, select)
    // A failed run read said so; this step reads again if it needs to, and says so again if that fails.
    if (tab.status === 'failed') { tab.status = 'done'; tab.error = tab.partialError }
    this.publishTab(tabId, tab)
    if (tab.mode !== 'columns') void this.ensureRun(tabId, tab)
  }

  /** Whether the grid of the entry `key` should scroll the active match into view: the tab's latest reveal is in it and no
   *  grid has shown it yet (a grid mounted later, once the stack scrolled to it, still does). `revealed` records that one did. */
  pendingReveal(tabId: string, key: EntryKey): boolean {
    const tab = this.tabs.get(tabId)
    return !!tab && tab.reveal > 0 && tab.revealKey === key && tab.revealed !== tab.reveal
  }
  revealed(tabId: string): void { const tab = this.tabs.get(tabId); if (tab) tab.revealed = tab.reveal }

  /** A stack can be scrolled away from the grid last used: while it is drawn it says which of its grids is on screen, which
   *  is where a new search starts. */
  trackShown(tabId: string, shown: () => EntryKey | undefined): Disposable {
    this.shown.set(tabId, shown)
    return { dispose: () => { if (this.shown.get(tabId) === shown) this.shown.delete(tabId) } }
  }

  /** Clears the text and the marks. */
  clear(tabId: string): void { if (this.tabs.get(tabId)?.text) this.setText(tabId, '', true) }

  /** Find in Results (Ctrl+F in a grid): the tab's search box takes the focus. */
  focus(tabId: string, current: () => boolean = () => true): void {
    const tab = this.state(tabId)
    tab.focus++
    tab.focusPending = current
    this.publishTab(tabId, tab)
  }
  /** Whether the tab's search box should take the focus now: once per focus asked for, so a box shown again later (a run
   *  that brings new results, a switch back from Messages) leaves the focus where it is. */
  takeFocus(tabId: string): boolean {
    const tab = this.tabs.get(tabId)
    if (!tab?.focusPending) return false
    const current = tab.focusPending
    tab.focusPending = undefined
    return current()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    for (const tab of this.tabs.values()) { this.stop(tab); this.stopAnnouncing(tab) }
    this.tabs.clear()
    this.clearListeners()
  }

  private state(tabId: string): TabState {
    let tab = this.tabs.get(tabId)
    if (!tab) {
      tab = { text: '', mode: 'values', status: 'idle', current: -1, grids: [], names: new Map(), columnCount: 0, signature: '', reveal: 0, revealSelect: false, focus: 0, announcement: '' }
      this.tabs.set(tabId, tab)
    }
    return tab
  }

  private stop(tab: TabState): void {
    tab.abort?.abort()
    tab.abort = undefined
    tab.fetch?.abort()
    tab.fetch = undefined
    if (tab.timer !== undefined) { this.timers.clearTimeout(tab.timer); tab.timer = undefined }
  }
  private stopAnnouncing(tab: TabState): void {
    if (tab.announceTimer !== undefined) { this.timers.clearTimeout(tab.announceTimer); tab.announceTimer = undefined }
  }

  private restart(tabId: string, tab: TabState, delay: number): void {
    this.stop(tab)
    tab.current = -1
    tab.grids = []
    tab.names = new Map()
    tab.columnCount = 0
    tab.error = undefined
    tab.partialError = undefined
    tab.skipped = false
    tab.retried = undefined
    tab.revealPending = !!tab.text
    tab.status = tab.text ? 'searching' : 'idle'
    // A new search empties the live region, so a count it settles on is said even when it is the last search's.
    tab.announcement = ''
    if (!tab.text) { this.publishTab(tabId, tab); return }
    this.publishTab(tabId, tab)
    if (delay > 0) tab.timer = this.timers.setTimeout(() => { tab.timer = undefined; this.run(tabId, tab, true) }, delay)
    else this.run(tabId, tab, true)
  }

  /** The grids a search covers now: each set, through the view its grid shows (or is about to). */
  private targets(tabId: string, results: TabResults | undefined): { key: EntryKey; handle: ResultHandle; signature: string }[] {
    if (!results) return []
    return results.sets.map(set => {
      const view = this.results.sortOf(tabId, set.key)?.view
      return { key: set.key, handle: view ?? set.handle, signature: `${setKey(set.descriptor)}#${view ? isRemoteView(view) ? 'r' + view.key.resultId : view.viewId : ''}${results.settled.has(setKey(set.descriptor)) ? '' : '+'}` }
    })
  }

  private signatureOf(tabId: string, results: TabResults | undefined): string {
    return results ? results.queryId + '|' + results.status + '|' + this.targets(tabId, results).map(target => target.signature).join(',') : ''
  }

  /** The results changed: a tab whose grids now show other rows (a new run, a sort, a set that finished, a result closed)
   *  searches again, keeping its place, and only the grids that changed (`run`); a tab whose results went is forgotten. */
  private resultsChanged(): void {
    if (this.disposed) return
    const all = this.results.getSnapshot()
    for (const [tabId, tab] of this.tabs) {
      const results = all[tabId]
      if (!results) { this.stop(tab); this.stopAnnouncing(tab); this.tabs.delete(tabId); this.publishAll(); continue }
      if (!tab.text || tab.timer !== undefined) continue
      if (this.signatureOf(tabId, results) !== tab.signature) {
        this.stop(tab)
        this.run(tabId, tab, false)
      }
    }
  }

  /** Matches column names across `results` ignoring case and accents. */
  private matchColumnNames(text: string, results: TabResults | undefined): { names: Map<EntryKey, number[]>; columnCount: number } {
    const query = fold(text)
    const names = new Map<EntryKey, number[]>()
    let columnCount = 0
    for (const set of results?.sets ?? []) {
      // Hidden columns (a tone, a diff's marker and row numbers) are never matched, nor counted among the columns.
      const hits: number[] = []
      set.descriptor.columns.forEach((column, index) => { if (!isHiddenColumn(column) && fold(column.name).includes(query)) hits.push(index) })
      names.set(set.key, hits)
      columnCount += set.descriptor.columns.filter(column => !isHiddenColumn(column)).length
    }
    return { names, columnCount }
  }

  /** Where a search that has no active match yet looks for one: in the grid on screen, from its active cell. */
  private startOf(tabId: string, targets: readonly { readonly key: EntryKey }[]): SearchStart {
    const keys = targets.map(target => target.key), shown = this.shown.get(tabId)?.() ?? this.results.focusedEntry(tabId)?.key
    const first = Math.max(0, keys.findIndex(key => key === shown)), key = keys[first]
    const cell = key === undefined ? undefined : this.results.viewState(tabId).grids.get(key)?.selection?.active
    return { order: [...keys.slice(first), ...keys.slice(0, first)], ...cell ? { cell } : {} }
  }

  /** Searches every grid in turn (one search at a time, as each reads all its rows). `fresh`: a new text or mode, whose
   *  match at or after the active cell of the grid on screen becomes active and scrolls into view; otherwise the active
   *  match keeps its place where it can. */
  private run(tabId: string, tab: TabState, fresh: boolean): void {
    const results = this.results.getSnapshot()[tabId]
    tab.signature = this.signatureOf(tabId, results)
    const targets = this.targets(tabId, results)
    const both = tab.mode === 'both'
    // The grid on screen is searched first, so its match shows without waiting for the others.
    const start = tab.start = fresh || tab.current < 0 ? this.startOf(tabId, targets) : undefined
    const matched = tab.mode === 'columns' || both ? this.matchColumnNames(tab.text, results) : undefined
    if (tab.mode === 'columns') {
      // The active column and the entries that stood before its entry, to find it again among the new matches.
      const at = fresh ? undefined : this.locateColumn(tab), before = new Set<EntryKey>()
      if (at) for (const key of tab.names.keys()) { if (key === at.key) break; before.add(key) }
      tab.names = matched!.names
      tab.columnCount = matched!.columnCount
      tab.status = 'done'
      const total = this.total(tab)
      tab.current = total === 0 ? -1 : start ? this.startPlace(tab) : !at ? Math.min(tab.current, total - 1)
        : placeAmong([...tab.names].map(([key, hits]) => ({ key, total: hits.length })), at.key, before, () => Math.max(0, tab.names.get(at.key)!.indexOf(at.column)), total)
      if (tab.revealPending && total > 0) this.reveal(tab)
      tab.revealPending = false
      this.publishTab(tabId, tab)
      return
    }
    // A search again keeps showing the last matches until the new ones are all in; a new one shows each grid's as it comes.
    // Steps taken while it runs move the active match among the last matches; it keeps that place, shown again at the end.
    const steps = tab.reveal
    // A search again searches only the grids that changed: one whose entry shows the same rows keeps the matches it has.
    const kept = new Map<EntryKey, GridRun>()
    if (!fresh) for (const grid of tab.grids) kept.set(grid.key, grid)
    const same = (target: { key: EntryKey; handle: ResultHandle; signature: string }) => {
      const grid = kept.get(target.key)
      // A grid searched while its rows were still arriving is searched again whenever anything changes (the run ending
      // among them), as its signature cannot say how many rows it had.
      return grid && grid.complete && grid.handle === target.handle && grid.signature === target.signature ? grid : undefined
    }
    const grids: GridRun[] = []
    let skipped = false
    let cellError: string | undefined
    const end = (failure: string | undefined) => {
      tab.abort = undefined
      if (!fresh && tab.current >= 0) {
        tab.current = both ? this.placeInBoth(tab, matched!.names, grids) : this.placeIn(tab, grids)
      }
      if (both) { tab.names = matched!.names; tab.columnCount = matched!.columnCount }
      tab.grids = grids
      if (tab.current < 0) tab.current = this.startPlace(tab)
      const stepped = !fresh && tab.reveal !== steps
      if (tab.revealPending && this.total(tab) > 0) {
        this.reveal(tab)
      } else if (stepped && tab.current >= 0) {
        // Shown again as the step showed it: a step from a grid still moves its active cell.
        this.reveal(tab, tab.revealSelect)
      }
      tab.revealPending = false
      const hasColHits = both && this.columnHitsOf(tab) > 0
      const failedAll = !!failure && grids.length === 0 && !hasColHits
      tab.status = failedAll ? 'failed' : 'done'
      tab.partialError = !failedAll && both && cellError ? cellError : undefined
      tab.error = failedAll ? failure : tab.partialError
      tab.skipped = skipped && (grids.length > 0 || hasColHits)
      this.publishTab(tabId, tab)
      // A kept place may be outside the runs the searches returned.
      if (tab.current >= 0) void this.ensureRun(tabId, tab)
    }
    // Nothing to search (a result was closed, or the run ended with every grid as it was): the others' matches stand.
    if (!fresh && targets.every(same)) {
      for (const target of targets) grids.push(same(target)!)
      end(undefined)
      return
    }
    if (fresh) {
      tab.grids = grids
      tab.current = -1
      tab.skipped = false
      if (both) {
        tab.names = matched!.names
        tab.columnCount = matched!.columnCount
        // In both mode a column-name hit in the grid on screen is the first match, and can reveal at once.
        if (this.startReady(tab, new Set())) { tab.current = this.startPlace(tab); this.reveal(tab) }
      }
    }
    tab.status = 'searching'
    const abort = tab.abort = new AbortController()
    this.publishTab(tabId, tab)
    void (async () => {
      let failure: string | undefined
      const orderOf = new Map(targets.map((target, at) => [target.key, at])), placeOf = (key: EntryKey) => orderOf.get(key) ?? -1
      const byKey = new Map(targets.map(target => [target.key, target])), searched = new Set<EntryKey>()
      // `grids` keeps the order the matches are numbered in, whatever order they are searched in.
      const add = (run: GridRun) => {
        const at = grids.findIndex(grid => placeOf(grid.key) > placeOf(run.key))
        grids.splice(at < 0 ? grids.length : at, 0, run)
      }
      for (const target of start ? start.order.map(key => byKey.get(key)!) : targets) {
        if (abort.signal.aborted) return
        const unchanged = same(target)
        if (unchanged) { add(unchanged); continue }
        try {
          const row = target.key === start?.order[0] ? start.cell?.row : undefined
          let from = Math.max(0, (row ?? 0) - rowsAboveStart)
          let found = await target.handle.search(tab.text, from, { maxMatches: this.maxMatches, signal: abort.signal })
          // Many matches to a row can fill the answer before the active cell: read again from closer to it, then from its row.
          for (let again = 0; again < 2 && !abort.signal.aborted && row !== undefined && from < row && endsBefore(found, row); again++) {
            from = again === 0 ? row - Math.floor((found.matchRows[found.matchRows.length - 1]! - from) / 2) : row
            found = await target.handle.search(tab.text, from, { maxMatches: this.maxMatches, signal: abort.signal })
          }
          if (abort.signal.aborted) return
          const run = this.gridRun(target, found)
          // This grid's matches shift the place of an active match in a grid after it.
          if (fresh && tab.current >= 0 && run.total > 0) {
            const active = this.locateMatch(tab)
            const activeKey = active ? (active.kind === 'column' ? active.key : active.grid.key) : undefined
            if (activeKey !== undefined && placeOf(activeKey) > placeOf(run.key)) tab.current += run.total
          }
          add(run)
        } catch (error) {
          if (abort.signal.aborted || isAbort(error)) return
          if (error instanceof ResultError && error.code === 'REMOTE_RESULT') skipped = true
          else if (!(error instanceof ResultError && error.code === 'RESULT_RELEASED')) cellError ??= error instanceof Error ? error.message : searchFailed
          // A released or lost result has nothing to find; any other failure is said once the others are searched.
          failure ??= error instanceof Error ? error.message : searchFailed
        }
        if (!fresh) continue
        searched.add(target.key)
        const found = tab.current < 0 && this.startReady(tab, searched)
        if (found) { tab.current = this.startPlace(tab); this.reveal(tab) }
        this.publishTab(tabId, tab)
        // Its match can be outside the run the search returned (one before the active cell).
        if (found) void this.ensureRun(tabId, tab)
      }
      if (abort.signal.aborted) return
      end(failure)
    })()
  }

  /** Whether the match a new search starts at is known once the grids in `searched` are: the first grid that has one, in the
   *  order the search looks through them, with none before it still to answer. */
  private startReady(tab: TabState, searched: ReadonlySet<EntryKey>): boolean {
    for (const key of tab.start?.order ?? []) {
      if (tab.mode !== 'values' && (tab.names.get(key)?.length ?? 0) > 0) return true
      if (!searched.has(key)) return false
      if ((tab.grids.find(grid => grid.key === key)?.total ?? 0) > 0) return true
    }
    return false
  }

  /** The place among all matches of the one a new search starts at: in the first grid with a match, looking from the grid on
   *  screen. There it is the first at or after its active cell, else its first of all: matching column names, which are
   *  always on screen, come before cells. -1 with no match. */
  private startPlace(tab: TabState): number {
    const headsOf = (key: EntryKey) => tab.mode === 'values' ? [] : tab.names.get(key) ?? []
    const gridOf = (key: EntryKey) => tab.mode === 'columns' ? undefined : tab.grids.find(grid => grid.key === key)
    const key = tab.start?.order.find(key => headsOf(key).length > 0 || (gridOf(key)?.total ?? 0) > 0)
    if (key === undefined) return this.total(tab) > 0 ? 0 : -1
    let offset = 0
    for (const before of tab.mode === 'values' ? tab.grids.map(grid => grid.key) : tab.names.keys()) {
      if (before === key) break
      offset += headsOf(before).length + (gridOf(before)?.total ?? 0)
    }
    const cell = key === tab.start!.order[0] ? tab.start!.cell : undefined, heads = headsOf(key), grid = gridOf(key)
    if (heads.length > 0) return offset + (cell ? Math.max(0, heads.findIndex(column => column >= cell.column)) : 0)
    if (!cell || !grid) return offset
    const { row, column } = cell, at = grid.rows.findIndex((matchRow, k) => matchRow > row || matchRow === row && grid.columns[k] >= column)
    const local = grid.first + (at < 0 ? grid.rows.length : at)
    return offset + (local < grid.total ? local : 0)
  }

  /**
   * Where the active match stands among `grids`, the matches a search again brought: the same match of the same grid while
   * that grid still has it (its last, when it has fewer now), else the first match after where that grid stood, else the
   * last of all; -1 with no match (`placeAmong`).
   */
  private placeIn(tab: TabState, grids: readonly GridRun[]): number {
    let total = 0
    for (const grid of grids) total += grid.total
    if (total === 0) return -1
    const at = this.locate(tab)
    if (!at) return tab.current < 0 ? 0 : Math.min(tab.current, total - 1)
    const before = new Set<EntryKey>()
    for (const grid of tab.grids) { if (grid === at.grid) break; before.add(grid.key) }
    return placeAmong(grids, at.grid.key, before, count => Math.min(at.local, count - 1), total)
  }

  private placeInBoth(tab: TabState, nextNames: Map<EntryKey, number[]>, grids: readonly GridRun[]): number {
    const byKey = new Map(grids.map(grid => [grid.key, grid]))
    const entries = [...nextNames].map(([key, colHits]) => {
      const grid = byKey.get(key)
      return { key, colHits, grid, total: colHits.length + (grid?.total ?? 0) }
    })
    let total = 0
    for (const entry of entries) total += entry.total
    if (total === 0) return -1
    const at = this.locateMatch(tab)
    if (!at) return tab.current < 0 ? 0 : Math.min(tab.current, total - 1)
    const atKey = at.kind === 'column' ? at.key : at.grid.key
    const before = new Set<EntryKey>()
    for (const key of tab.names.keys()) { if (key === atKey) break; before.add(key) }
    const target = entries.find(entry => entry.key === atKey)
    return placeAmong(entries, atKey, before, count => {
      if (!target) return 0
      if (at.kind === 'column') return Math.max(0, target.colHits.indexOf(at.column))
      if (target.grid && target.grid.total > 0) return target.colHits.length + Math.min(at.local, target.grid.total - 1)
      return Math.min(Math.max(0, target.colHits.length - 1), count - 1)
    }, total)
  }

  private gridRun(target: { key: EntryKey; handle: ResultHandle; signature: string }, found: ResultsSearchResult): GridRun {
    const matchedColumns = found.matchedColumns ?? [...new Set(found.matchColumns)].sort((a, b) => a - b)
    return { key: target.key, handle: target.handle, signature: target.signature, total: found.total, approximate: found.approximate, complete: found.complete, searched: found.rows,
      first: found.first, rows: found.matchRows, columns: found.matchColumns, matchedColumns }
  }

  private columnHitsOf(tab: TabState): number {
    let total = 0
    for (const hits of tab.names.values()) total += hits.length
    return total
  }

  private cellHitsOf(tab: TabState): number {
    let total = 0
    for (const grid of tab.grids) total += grid.total
    return total
  }

  private total(tab: TabState): number {
    if (tab.mode === 'columns') return this.columnHitsOf(tab)
    if (tab.mode === 'both') return this.columnHitsOf(tab) + this.cellHitsOf(tab)
    return this.cellHitsOf(tab)
  }

  /** The grid holding match `current`, and the match's place among that grid's. */
  private locate(tab: TabState): { grid: GridRun; local: number } | undefined {
    let offset = tab.current
    if (offset < 0) return undefined
    for (const grid of tab.grids) {
      if (offset < grid.total) return { grid, local: offset }
      offset -= grid.total
    }
    return undefined
  }

  private locateColumn(tab: TabState): { key: EntryKey; column: number } | undefined {
    let offset = tab.current
    if (offset < 0) return undefined
    for (const [key, hits] of tab.names) {
      if (offset < hits.length) return { key, column: hits[offset] }
      offset -= hits.length
    }
    return undefined
  }

  /** The active match across all three modes: in both mode, each grid's column-name hits come before its cell hits. */
  private locateMatch(tab: TabState): ActiveMatch | undefined {
    if (tab.mode === 'columns') { const hit = this.locateColumn(tab); return hit && { kind: 'column', ...hit } }
    if (tab.mode === 'values') { const hit = this.locate(tab); return hit && { kind: 'cell', ...hit } }
    let offset = tab.current
    if (offset < 0) return undefined
    const byKey = new Map(tab.grids.map(grid => [grid.key, grid]))
    for (const [key, hits] of tab.names) {
      if (offset < hits.length) return { kind: 'column', key, column: hits[offset] }
      offset -= hits.length
      const grid = byKey.get(key)
      if (grid && offset < grid.total) return { kind: 'cell', grid, local: offset }
      offset -= grid?.total ?? 0
    }
    return undefined
  }

  /** Reads the run that holds the active match when the grid's run does not, stepping run by run from the nearest anchor
   *  (start, end, or the current run's edges) until the active match lands inside the held run. */
  private async ensureRun(tabId: string, tab: TabState): Promise<void> {
    // A read for an earlier step is stale either way, including when stepping onto a column-name hit in both mode.
    tab.fetch?.abort()
    tab.fetch = undefined
    const at = this.locateMatch(tab)
    if (!at || at.kind !== 'cell') return
    const { grid, local } = at
    if (local >= grid.first && local < grid.first + grid.rows.length) return
    const abort = tab.fetch = new AbortController()
    const distanceTo = (first: number, count: number) =>
      count === 0 ? Number.POSITIVE_INFINITY : local < first ? first - local : local >= first + count ? local - (first + count - 1) : 0
    try {
      let changed = false
      while (local < grid.first || local >= grid.first + grid.rows.length) {
        const prevDistance = distanceTo(grid.first, grid.rows.length)
        const fromStart = local
        const fromEnd = Math.max(0, grid.total - 1 - local)
        let backward: boolean
        let fromRow: number
        if (prevDistance <= fromStart && prevDistance <= fromEnd && grid.rows.length > 0) {
          backward = local < grid.first
          fromRow = backward ? grid.rows[0] : grid.rows[grid.rows.length - 1] + 1
        } else if (fromEnd < fromStart) {
          backward = true
          fromRow = grid.searched
        } else {
          backward = false
          fromRow = 0
        }
        const found = await grid.handle.search(tab.text, fromRow, { maxMatches: this.maxMatches, backward, signal: abort.signal })
        if (abort.signal.aborted) return
        if (found.matchRows.length === 0) break
        const mergedColumns = found.matchedColumns ?? found.matchColumns
        const matchedColumns = mergedColumns.length > 0
          ? [...new Set([...grid.matchedColumns, ...mergedColumns])].sort((a, b) => a - b)
          : grid.matchedColumns
        Object.assign(grid, { first: found.first, rows: found.matchRows, columns: found.matchColumns, matchedColumns })
        changed = true
        if (local >= grid.first && local < grid.first + grid.rows.length) break
        if (distanceTo(grid.first, grid.rows.length) >= prevDistance) break
      }
      if (abort.signal.aborted) return
      tab.fetch = undefined
      if (changed) {
        if (tab.status === 'failed') { tab.status = 'done'; tab.error = tab.partialError }
        this.publishTab(tabId, tab)
      }
    } catch (error) {
      if (abort.signal.aborted || isAbort(error)) return
      tab.fetch = undefined
      // A search again is running (a sort swapped the grid, closing the view this read): it reads the active match's run
      // itself once it ends, so this failure says nothing.
      if (tab.abort) return
      // The rows searched went (a sorted view closed once its grid swapped, a result released): search again over what the
      // grids show now, keeping the place; once per signature, so a read that keeps failing says so instead of looping.
      if (error instanceof ResultError && error.code === 'RESULT_RELEASED' && tab.retried !== tab.signature) {
        tab.retried = tab.signature
        grid.signature = ''
        this.run(tabId, tab, false)
        return
      }
      // Nothing is marked for the active match: the count says the search failed rather than "3 of 8".
      tab.status = 'failed'
      tab.error = error instanceof Error ? error.message : searchFailed
      this.publishTab(tabId, tab)
    }
  }

  private reveal(tab: TabState, select = false): void {
    tab.reveal++
    tab.revealPending = false
    tab.revealSelect = select
    const active = this.locateMatch(tab)
    tab.revealKey = active ? (active.kind === 'column' ? active.key : active.grid.key) : undefined
  }

  private cellsOf(grid: GridRun): ReadonlySet<number> {
    let cells = this.cellSets.get(grid.rows)
    if (!cells) {
      const built = new Set<number>()
      for (let k = 0; k < grid.rows.length; k++) built.add(cellKey(grid.rows[k], grid.columns[k]))
      this.cellSets.set(grid.rows, cells = built)
    }
    return cells
  }

  private publishTab(tabId: string, tab: TabState): void {
    if (this.disposed) return
    const marks = new Map<EntryKey, GridMarks>()
    let partial = false, approximate = false
    // Marks and the reveal go to the grids by entry key; an entry that has gone has none.
    const sets = this.results.getSnapshot()[tabId]?.sets ?? []
    const shown = new Set(sets.map(set => set.key))
    const revealEntry = tab.revealKey !== undefined && shown.has(tab.revealKey) ? tab.revealKey : undefined
    const total = this.total(tab)
    if (tab.mode === 'columns' && tab.text) {
      if (total > 0) {
        const active = this.locateColumn(tab)
        for (const set of sets) {
          const columns = new Uint8Array(set.descriptor.columns.length)
          for (const column of tab.names.get(set.key) ?? []) columns[column] = 1
          marks.set(set.key, active?.key === set.key ? { columns, currentColumn: active.column } : { columns })
        }
      }
    } else if (tab.mode === 'both' && tab.text) {
      const active = this.locateMatch(tab)
      const byKey = new Map(tab.grids.map(grid => [grid.key, grid]))
      const dim = total > 0 || tab.status === 'searching'
      for (const set of sets) {
        const grid = byKey.get(set.key)
        if (grid) { partial ||= !grid.complete; approximate ||= grid.approximate }
        // In both mode: 1 = column name matched, 2 = kept (has cell matches, or cells still searching/skipped), 0 = dimmed.
        // Once finished with no match in any grid, omit column marks so nothing is faded.
        const columns = dim ? new Uint8Array(set.descriptor.columns.length) : undefined
        if (columns) {
          if (grid) {
            for (const column of grid.matchedColumns) if (column < columns.length) columns[column] = 2
          } else {
            columns.fill(2)
          }
          for (const column of tab.names.get(set.key) ?? []) if (column < columns.length) columns[column] = 1
        }
        const currentColumn = active?.kind === 'column' && active.key === set.key ? active.column : undefined
        let mark: GridMarks = columns ? (currentColumn === undefined ? { columns } : { columns, currentColumn }) : {}
        if (grid && grid.rows.length > 0) {
          const cells = this.cellsOf(grid)
          const at = active?.kind === 'cell' && active.grid === grid ? active.local - grid.first : -1
          const current = at >= 0 && at < grid.rows.length ? { row: grid.rows[at], column: grid.columns[at] } : undefined
          mark = { ...mark, handle: grid.handle, cells, ...current ? { current } : {} }
        }
        if (mark.columns || mark.cells) marks.set(set.key, mark)
      }
    } else if (tab.text) {
      const active = this.locate(tab)
      for (const grid of tab.grids) {
        partial ||= !grid.complete
        approximate ||= grid.approximate
        if (grid.rows.length === 0 || !shown.has(grid.key)) continue
        const cells = this.cellsOf(grid)
        const at = active?.grid === grid ? active.local - grid.first : -1
        const current = at >= 0 && at < grid.rows.length ? { row: grid.rows[at], column: grid.columns[at] } : undefined
        marks.set(grid.key, current ? { handle: grid.handle, cells, current } : { handle: grid.handle, cells })
      }
    }
    const columnHits = tab.mode === 'values' ? 0 : this.columnHitsOf(tab)
    const cellHits = tab.mode === 'columns' ? 0 : this.cellHitsOf(tab)
    tab.published = {
      text: tab.text, mode: tab.mode, status: tab.status, total, current: tab.current, columns: tab.columnCount, columnHits, cellHits, partial, approximate,
      ...tab.error ? { error: tab.error } : {}, ...tab.skipped && tab.mode !== 'columns' ? { skipped: true } : {}, marks, reveal: tab.reveal, ...revealEntry === undefined ? {} : { revealEntry }, revealSelect: tab.revealSelect, focus: tab.focus,
      announcement: tab.announcement
    }
    this.announce(tabId, tab, tab.published)
    this.publishAll()
  }

  /** Schedules the live region's next words: the settled count, said once it has not changed for announceDelayMs; nothing
   *  while a search runs, and silence at once when the box is emptied. */
  private announce(tabId: string, tab: TabState, search: TabSearch): void {
    const next = searchAnnouncement(search, formatCount)
    if (tab.announceTimer !== undefined && next === tab.announcePending) return
    this.stopAnnouncing(tab)
    if (next === tab.announcement || search.status === 'searching') return
    if (!next) { tab.announcement = ''; tab.published = { ...search, announcement: '' }; return }
    tab.announcePending = next
    tab.announceTimer = this.timers.setTimeout(() => {
      tab.announceTimer = undefined
      if (this.disposed || this.tabs.get(tabId) !== tab || !tab.published) return
      tab.announcement = next
      tab.published = { ...tab.published, announcement: next }
      this.publishAll()
    }, announceDelayMs)
  }

  private publishAll(): void {
    const next: Record<string, TabSearch> = {}
    for (const [tabId, tab] of this.tabs) if (tab.published) next[tabId] = tab.published
    this.publish(next)
  }
}

/**
 * The place among all matches of the active one, which was in the entry `key`: after the matches of every entry now listed
 * before that entry (one searched for the first time among them), at `local(its matches)` among its own. When the entry
 * has gone or has no match now, the first match after the entries that stood before it (`before`), else the last of all.
 */
function placeAmong(entries: readonly { readonly key: EntryKey; readonly total: number }[], key: EntryKey, before: ReadonlySet<EntryKey>, local: (count: number) => number, total: number): number {
  let offset = 0
  for (const entry of entries) {
    if (entry.key === key) return entry.total > 0 ? offset + local(entry.total) : Math.min(offset, total - 1)
    offset += entry.total
  }
  offset = 0
  for (const entry of entries) if (before.has(entry.key)) offset += entry.total
  return Math.min(offset, total - 1)
}

/** What a key does in the search box: Enter and Shift+Enter step (never the Enter that commits an IME composition), Escape
 *  clears the text or, with none, leaves for the grid. */
export function searchBoxKeyAction(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey' | 'isComposing' | 'keyCode'>, hasText: boolean): 'next' | 'previous' | 'clear' | 'leave' | undefined {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return undefined
  if (event.key === 'Enter') return event.shiftKey ? 'previous' : 'next'
  if (event.key === 'Escape' && !event.shiftKey) return hasText ? 'clear' : 'leave'
  return undefined
}

/** What the live region says for a search: its count and what it counts ("2 of 8 matches"), the failure, or nothing while it
 *  runs or the box is empty. */
export function searchAnnouncement(search: Pick<TabSearch, 'text' | 'mode' | 'status' | 'total' | 'current' | 'columns' | 'partial' | 'error' | 'skipped'> & Partial<Pick<TabSearch, 'columnHits' | 'cellHits'>>, format: (n: number) => string): string {
  const said = searchAnnouncementOf(search, format)
  if (!said) return ''
  const notes = [search.skipped ? skippedText : '', search.status !== 'failed' && search.error ? `Cell search failed: ${search.error}` : ''].filter(Boolean)
  return notes.length ? `${said}. ${notes.join('. ')}` : said
}

/** Said after the count when a windowed BigQuery result could not be searched. */
export const skippedText = 'A result windowed in BigQuery was not searched'

function searchAnnouncementOf(search: Pick<TabSearch, 'text' | 'mode' | 'status' | 'total' | 'current' | 'columns' | 'partial' | 'error' | 'skipped'> & Partial<Pick<TabSearch, 'columnHits' | 'cellHits'>>, format: (n: number) => string): string {
  if (!search.text || search.status === 'searching') return ''
  if (search.status === 'failed') return search.error ? `Search failed: ${search.error}` : 'Search failed'
  if (search.mode === 'columns') {
    if (search.total === 0) return 'No matches'
    return `${search.current >= 0 ? format(search.current + 1) : '–'} of ${format(search.total)} ${search.total === 1 ? 'column' : 'columns'}`
  }
  if (search.total === 0) return 'No matches'
  const more = search.partial || !!search.error ? '+' : ''
  const base = `${search.current >= 0 ? format(search.current + 1) : '–'} of ${format(search.total)}${more} matches`
  if (search.mode === 'both' && search.columnHits !== undefined && search.cellHits !== undefined) {
    const colLabel = `${format(search.columnHits)} ${search.columnHits === 1 ? 'column' : 'columns'}`
    if (search.error && search.cellHits === 0) return `${base}, ${colLabel}`
    const cellMore = search.partial || search.skipped || !!search.error ? '+' : ''
    const cellLabel = `${format(search.cellHits)}${cellMore} ${search.cellHits === 1 && !cellMore ? 'cell' : 'cells'}`
    return `${base}, ${colLabel} and ${cellLabel}`
  }
  return base
}

/** The search box's count: "3 of 1,204", "No matches", or nothing before a search. The position keeps every digit
 *  however `format` shortens the total, so each step is seen. */
export function searchCount(search: TabSearch, format: (n: number) => string): string {
  if (!search.text) return ''
  if (search.status === 'failed') return 'Search failed'
  // A windowed result left unsearched may hold matches: "No matches+" says the count is not the whole story.
  if (search.total === 0) return search.status === 'searching' ? 'Searching…' : search.skipped || !!search.error ? 'No matches+' : 'No matches'
  const more = search.partial || search.skipped || !!search.error || search.status === 'searching' ? '+' : ''
  return `${search.current >= 0 ? formatCount(search.current + 1) : '–'} of ${format(search.total)}${more}`
}

/** The tooltip for the search box's count: includes the column/cell breakdown in both mode, matching of total columns in
 *  columns mode, and any error or skipped note. */
export function searchCountTitle(search: TabSearch, count: string, format: (n: number) => string): string | undefined {
  if (search.status === 'failed') return search.error || count || undefined
  if (!count) return undefined
  const more = search.partial || search.skipped || !!search.error || search.status === 'searching' ? '+' : ''
  const colLabel = `${format(search.columnHits)} ${search.columnHits === 1 ? 'column' : 'columns'}`
  const cellLabel = `${format(search.cellHits)}${more} ${search.cellHits === 1 && !more ? 'cell' : 'cells'}`
  const base = search.mode === 'both'
    ? search.total > 0
      ? search.error
        ? `${count} (${search.cellHits > 0 ? `${colLabel}, ${cellLabel}` : colLabel}; cell search failed: ${search.error.replace(/\.$/, '')})`
        : `${count} (${colLabel}, ${cellLabel})`
      : search.error
        ? `${count} (cell search failed: ${search.error.replace(/\.$/, '')})`
        : count
    : search.mode === 'columns' ? `${format(search.total)} of ${format(search.columns)} ${search.columns === 1 ? 'column' : 'columns'}` : count
  return search.skipped ? `${base}. ${skippedText}` : base
}
