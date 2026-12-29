import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { ColumnProfile, ProfileLengths } from '../../../shared/contracts'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { isElement } from '../core/focus'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { useGridSetting } from './useGridSetting'
import { sqlTypeLabel } from '../grid/measure'
import { selectedColumns } from '../grid/selection'
import { filterHiddenColumns } from '../grid/column-layout'
import Icon from '../Icon'
import { ResultError, type OperationProgressListener, type ResultHandle, type ResultSnapshot, type ResultView } from './ResultClient'
import { isRemoteView } from './remote-views'
import { entryOf, entryTitle, filtersIdentity, setKey, type EntryKey, type ResultSetEntry, type TabResults } from './ResultsService'
import { chunked, columnChangeCounts, columnChangeShares, columnChangeText, histogramCaptions, histogramHeights, profileLines, profileList, profileStrip, rowSizeText, type ColumnChangeCounts } from './profile-format'
import { measureCards, playCardMoves, revealCard, type CardPlace } from './profile-motion'
import { formatCount, plural } from './status'
import { isHiddenColumn, visibleColumnCount } from '../grid/hidden-columns'
import { diffKeyFlags } from '../grid/diff-gutter'
import EmptyState from '../kit/EmptyState'
import { SplitSash } from '../kit/ResizableSplit'
import { clampSplitWidth } from '../kit/resizable-split'
import { cellPreviewWidthBounds } from './cell-preview'
import { observeResize } from '../core/windows'
import { useMenuTarget } from '../menus/useMenuTarget'
import WindowedProfileView from '../bigquery/WindowedProfileView'

interface Profiled { readonly profile: ColumnProfile; readonly rows: number }

interface Profiles {
  /** The stored result the figures are of and the rows they describe there (`profiledRows`). */
  readonly base: ResultHandle
  readonly of: ProfiledRows
  readonly rows?: number
  readonly complete?: boolean
  /** Every chunk covered the same completed result. `complete` alone describes the latest chunk. */
  readonly reusable?: boolean
  readonly rowBytes?: ProfileLengths
  /** Each column's figures with the rows they were computed over: requests of 32 columns each see the rows sealed when
   *  they ran, so a set still loading gives each chunk its own count. */
  readonly columns: ReadonlyMap<number, Profiled>
  readonly loading: boolean
  /** An explicit Cancel keeps the cards it has. Hiding and showing the pane must not restart this request. */
  readonly cancelled?: boolean
  readonly error?: string
  /** The handle the grid showed when the request failed: a view of the same rows shown after that asks again. */
  readonly failed?: ResultHandle
}

/** One column's card: its name and type, its figures, and its histogram (drawn from theme colours, decorative: the
 *  figures say what it shows). A selected column's card is tinted and the active cell's column's is shaded (colour only,
 *  cross-faded); a click or Enter selects its column in the grid. */
interface CardProps {
  readonly column: number; readonly name: string; readonly type: string; readonly profile: ColumnProfile | undefined; readonly rows: number
  readonly selected: boolean; readonly current: boolean; readonly tabStop: boolean; readonly cardRef: (element: HTMLElement | null) => void; readonly onPick: (column: number) => void
  /** The id of the panel's hidden hint that a card selects its column (Enter). */
  readonly hint: string
  /** A comparison's column: its change counts (drawn as a stacked bar and said in a line), whether it is a key column,
   *  and whether the panel shows value statistics (else the card has only its changes). */
  readonly changes?: ColumnChangeCounts; readonly isKey?: boolean; readonly statistics?: boolean; readonly pendingText?: string
}
// Memoised: a selection move re-renders the panel, and only the cards whose highlight or Tab stop changed redraw.
const ProfileCard = memo(function ProfileCard({ column, name, type, profile, rows, selected, current, tabStop, cardRef, onPick, hint, changes, isKey, statistics = true, pendingText }: CardProps) {
  const histogram = statistics ? profile?.histogram : undefined
  return <section ref={cardRef} className={'profile-card' + (selected ? ' selected' : '') + (current ? ' current' : '')} aria-label={isKey ? `${name}, key column` : name}
    aria-current={current || undefined} aria-describedby={hint} data-column={column} tabIndex={tabStop ? 0 : -1} onClick={() => onPick(column)}>
    <div className="profile-card-title"><b>{name}{isKey && <span className="profile-key" aria-hidden="true" title="Key column" />}</b>{selected && <span className="visually-hidden">Selected</span>}<span className="profile-type" title={type}>{type}</span></div>
    {changes && <>
      <div className="profile-changes" aria-hidden="true">
        {columnChangeShares(changes).map(({ kind, share }) => <i key={kind} className={kind} style={{ width: share + '%' }} />)}
      </div>
      <div className="profile-change-counts">{columnChangeText(changes)}</div>
    </>}
    {!statistics ? null : profile ? <dl className="profile-figures">
      {profileLines(profile, rows).map(([label, value]) => <div key={label}><dt>{label}</dt><dd title={value}>{value}</dd></div>)}
    </dl> : <div className="profile-pending">{pendingText ?? 'Profiling…'}</div>}
    {histogram && <>
      <div className="profile-histogram" aria-hidden="true" title={`Histogram ${histogramCaptions[histogram.basis]}`}>
        {histogramHeights(histogram.counts).map((height, index) => <i key={index} style={{ height: height + '%' }} />)}
      </div>
      <div className="profile-caption">{histogramCaptions[histogram.basis]}</div>
    </>}
  </section>
})

/**
 * The column profile panel (queryResults.grid.columnProfile), beside the stacked grids: a card per column of the set that
 * last had focus, computed in the backend over the rows its grid shows (results.profile through its view), 32 columns a
 * request. Its figures belong to those rows, not their order: it asks again when the grid's filters keep other rows or the
 * set finishes loading (a sort of a set still loading builds its view over more rows), not for a sort of a loaded set (a
 * column, direction or Sort Text By change builds a new view of the same rows) unless the last profile failed. A newer
 * request cancels the older. It holds only aggregates, never rows.
 */
/** The grid a profile follows: its entry, and for a query's own result its number in the run. */
export interface ProfileTarget { readonly entry: EntryKey; readonly ordinal?: number }
/** The target for the grid that took the focus. */
export const profileTarget = (sets: readonly ResultSetEntry[], entry: EntryKey): ProfileTarget => {
  const ordinal = entryOf(sets, entry)?.ordinal
  return ordinal === undefined ? { entry } : { entry, ordinal }
}
/** The entry of a run a target names: the entry itself, else the run's result of that number, so a query run again is
 *  profiled on the same result once it arrives (as its highlights follow it). A derived entry is found only by itself. */
export const profiledEntry = (sets: readonly ResultSetEntry[], target: ProfileTarget | undefined): ResultSetEntry | undefined =>
  target === undefined ? undefined : entryOf(sets, target.entry) ?? (target.ordinal === undefined ? undefined : sets.find(set => set.ordinal === target.ordinal))

/** Which of a result's rows a profile describes, whatever their order: the filters of the view the grid shows (none for
 *  the result's own rows), and `settled`, the rows those filters were applied to. A loading set is profiled once and again
 *  when it completes; a complete one, or a view, by the rows it was built from. A view without filters over every row has
 *  the result's own rows, so going from SQL Server's order to a sort (or back) keeps the profile too. Every profile figure
 *  is order-free (results.profile reads rows in base order through a bitmap of the view's), and neither a filter nor a
 *  profile compares text by the sort's mode, so Sort Text By changes neither. */
export interface ProfiledRows { readonly filters: string; readonly settled: string }
/** A view's filters never change: their identity (which sorts each filter's rows) is worked out once, not every render. */
const identities = new WeakMap<ResultView, string>()
const viewFilters = (view: ResultView): string => {
  let identity = identities.get(view)
  if (identity === undefined) identities.set(view, identity = filtersIdentity(view.filters))
  return identity
}
export const profiledRows = (snapshot: ResultSnapshot | undefined, view: ResultView | undefined): ProfiledRows => ({
  filters: view ? viewFilters(view) : '',
  // Led by the result's revision: a BigQuery residence switch discards the rows the figures came from.
  settled: !snapshot ? '' : `${snapshot.revision ?? 0}|` + (view ? (view.complete ? 'complete:' : 'partial:') + view.baseRows : snapshot.state === 'complete' ? 'complete:' + snapshot.rowsAvailable : snapshot.state)
})
/** The revision part of `ProfiledRows.settled`: figures carry over to more rows of the same revision only. */
export const profiledRevision = (settled: string): string => settled.slice(0, settled.indexOf('|') + 1)

/** The panel's width limits: the setting's range, and never more than half the results so the grid keeps room. */
export const profileWidthBounds = { defaultWidth: 300, minWidth: 200, maxWidth: 800, minOtherWidth: 160, maxShare: 0.5 } as const
/** The width the panel draws at: the one asked for, held to half of the room the results leave beside the panels next to
 *  it (Pivot), so a narrow pane draws the width its sash says. */
const besidePreview = { ...profileWidthBounds, minOtherWidth: profileWidthBounds.minOtherWidth + cellPreviewWidthBounds.minWidth }
export const profileWidthIn = (width: number, results: number | undefined, beside = 0, previewOpen = false): number =>
  clampSplitWidth(width, previewOpen ? besidePreview : profileWidthBounds, results === undefined ? undefined : Math.max(0, results - beside))

export default function ColumnProfilePanel({ tabId, tab, shown: shownEntry, pivotOpen = false, previewOpen = false, paneVisible = true }: {
  tabId: string; tab: TabResults; shown?: EntryKey; pivotOpen?: boolean; previewOpen?: boolean; paneVisible?: boolean
}) {
  const { results, commands, output, settings, profilePeek, gestures, compare, documents } = useWorkbench()
  useServiceSnapshot(results)
  const preferences = useServiceSnapshot(settings).values
  const docksLeft = preferences['queryResults.grid.columnProfilePosition'] === 'left'
  const preferredWidth = useGridSetting(tabId, 'columnProfileWidth')
  const [dragWidth, setDragWidth] = useState<number | undefined>(undefined)
  const panel = useRef<HTMLElement | null>(null)
  // The results' width and Pivot's beside it, so the panel and its sash's value keep to half of what is left, as drawn.
  const [room, setRoom] = useState<{ results: number; beside: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const host = panel.current?.parentElement
    if (!paneVisible || !host) return
    // Only a change of width redraws the panel, not every resize callback (a window or dock sash drag sends one a frame).
    const measure = () => {
      const pivot = host.querySelector<HTMLElement>(':scope > .pivot-panel')
      const next = host.clientWidth ? { results: host.clientWidth, beside: pivot?.offsetWidth ?? 0 } : undefined
      setRoom(last => last && next && last.results === next.results && last.beside === next.beside ? last : next)
    }
    measure()
    const pivot = host.querySelector(':scope > .pivot-panel')
    const watch = observeResize(pivot ? [host, pivot] : host, measure)
    return () => watch.dispose()
  }, [pivotOpen, paneVisible])
  const containerWidth = room ? Math.max(0, room.results - room.beside) : undefined
  // Reserve Preview's minimum first. Preview measures the actual Profile width, so the two
  // sashes cannot chase each other and a constrained layout never writes back to preferences.
  const bounds = { ...(previewOpen ? besidePreview : profileWidthBounds), defaultWidth: preferences['queryResults.grid.columnProfileWidth'] }
  const width = profileWidthIn(dragWidth ?? preferredWidth, room?.results, room?.beside, previewOpen)
  // Moving to the other side moves the panel's element or the grids' (React keeps one in place), and the page drops the
  // focus and scroll offsets of what it moved: they are read before the move and put back after it, the grids' included.
  const side = useRef(docksLeft), restore = useRef<{ focus: HTMLElement | null; scrolls: [Element, number, number][] } | undefined>(undefined)
  if (side.current !== docksLeft && !restore.current) {
    const host = panel.current?.parentElement
    if (host && paneVisible) {
      const active = host.ownerDocument.activeElement
      const scrolls: [Element, number, number][] = []
      // Only what can scroll: the grids' scrollers, the stack, the results' tab strip and the cards (not every pooled cell of a large result).
      for (const element of host.querySelectorAll('.rg-scroll, .rs-stack, .rt-strip, .profile-cards')) if (element.scrollTop || element.scrollLeft) scrolls.push([element, element.scrollTop, element.scrollLeft])
      restore.current = { focus: isElement(active) && host.contains(active) ? active : null, scrolls }
    }
  }
  useLayoutEffect(() => {
    side.current = docksLeft
    const saved = restore.current
    restore.current = undefined
    if (!saved) return
    for (const [element, top, left] of saved.scrolls) if (element.isConnected && (element.scrollTop !== top || element.scrollLeft !== left)) { element.scrollTop = top; element.scrollLeft = left }
    // The sash is drawn anew on its new edge: focus held there goes to the new one.
    const element = saved.focus?.isConnected ? saved.focus : saved.focus?.classList.contains('profile-sash') ? panel.current?.querySelector<HTMLElement>(':scope > .profile-sash') : null
    if (element && element.ownerDocument.activeElement !== element) element.focus({ preventScroll: true })
  }, [docksLeft])
  const menuTarget = useMenuTarget<HTMLElement>(() => ({ kind: 'columnProfile', tabId }))
  const panelRef = useCallback((element: HTMLElement | null) => { panel.current = element; menuTarget(element) }, [menuTarget])
  // The grid the pane last saw take the focus, else the one the stack says had it (the first, before any did).
  const entry = entryOf(tab.sets, shownEntry) ?? entryOf(tab.sets, results.focusedEntry(tabId)?.key)
  // A comparison needs explicit opt-in even before its change counts arrive. The choice follows this grid through
  // remounts. Replacing the comparison creates a fresh grid state even if the entry key stays the same.
  const grid = entry?.descriptor.kind === 'diff' ? results.gridState(tabId, entry.key) : undefined
  const compared = useSyncExternalStore(compare.subscribe, () => grid && entry ? compare.getSnapshot().info.get(setKey(entry.descriptor)) : undefined)
  const statistics = !!grid?.profileStatistics
  const [, refreshStatistics] = useReducer((version: number) => version + 1, 0)
  const toggleStatistics = () => {
    if (!paneVisible || !grid || !entry || results.currentEntry(tabId, entry.key)?.handle !== entry.handle) return
    // A passive reveal respects Cancel. Explicitly switching statistics back on starts a fresh request.
    if (!statistics) setProfiles(previous => previous?.base === entry.handle && (previous.cancelled || previous.failed) ? undefined : previous)
    grid.profileStatistics = !statistics
    refreshStatistics()
  }
  const diffColumns = useMemo(() => {
    if (!compared || !entry) return undefined
    const keys = diffKeyFlags(compared.match, entry.descriptor.columns.slice(0, visibleColumnCount(entry.descriptor)).map(column => column.name))
    return keys.map((isKey, column) => ({ isKey, changes: columnChangeCounts(compared, column) }))
  }, [compared, entry])
  const view = entry ? results.sortOf(tabId, entry.key)?.view : undefined
  // A remote view is a new query result, even when it represents the same sort and filters.
  const base = isRemoteView(view) ? view : entry?.handle
  const handle = view ?? base
  const snapshot = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noSnapshot)
  const isRemoteBigQuery = snapshot?.residence === 'remote' && !!entry
  const tabFallbackConnectionId = useSyncExternalStore(
    documents?.subscribe ?? noSubscribe,
    () => { const doc = documents?.get(tabId); return doc?.multiMode ? undefined : doc?.connectionId },
    () => { const doc = documents?.get(tabId); return doc?.multiMode ? undefined : doc?.connectionId }
  )
  const [profiles, setProfiles] = useState<Profiles | undefined>(undefined)
  // The latest profiles, read when a new request starts: asking again for the same rows keeps the cards shown until each
  // chunk's new figures arrive, rather than going back to "Profiling…".
  const latest = useRef(profiles)
  latest.current = profiles
  const columns = entry ? entry.descriptor.columns.flatMap((column, at) => isHiddenColumn(column) ? [] : [at]) : []
  const columnKey = columns.join(',')
  const held = snapshot && snapshot.state !== 'released' && snapshot.state !== 'lost'
  const { filters, settled } = profiledRows(snapshot, view)
  // What a request reads through, read when one starts: a sort alone changes the view but not the rows, so starts none.
  const reading = useRef({ base, handle, view, key: entry?.key, filters, settled })
  reading.current = { base, handle, view, key: entry?.key, filters, settled }
  const needProfile = !grid || statistics
  // A profile that failed is asked again when the grid shows another view of the same rows (a sort after closing other
  // results, say), as a new view always did before sorts kept the profile. Other rows start a request anyway.
  const [retry, setRetry] = useState(0)
  const enabled = paneVisible && needProfile && !isRemoteBigQuery
  const wasEnabled = useRef(false)
  useEffect(() => {
    // Revealing the panel already checks the newest view. Retry separately only during a visible sort.
    const retrySort = wasEnabled.current && enabled
    wasEnabled.current = enabled
    if (!retrySort) return
    const last = latest.current
    if (last?.error && last.failed !== handle && last.base === base && last.of.filters === filters && last.of.settled === settled) setRetry(count => count + 1)
  }, [handle, enabled])
  useEffect(() => {
    const { handle, view, key } = reading.current
    // An interrupted refresh still carries earlier cards. Only a finished request can satisfy a later reveal.
    if (!enabled || !base || !handle || !held || key === undefined) return
    const wanted = columnKey ? columnKey.split(',').map(Number) : []
    const hasAll = (columns: Profiles['columns']) => columns.size === wanted.length && wanted.every(col => columns.has(col))
    const completeSource = snapshot.state === 'complete' && (!view || view.complete)
    const existing = latest.current
    if (existing && existing.base === base && existing.of.filters === filters && existing.of.settled === settled && !existing.loading) {
      if (existing.cancelled || existing.failed === handle) return
      // Streaming cards may show different row counts until the result finishes.
      const valid = !completeSource || existing.reusable && existing.rows === snapshot.rowsAvailable
      if (valid && !existing.error && hasAll(existing.columns)) return
    }
    const state = results.viewState(tabId)
    const cached = state.lastProfile?.get(base)
    if (completeSource && cached && cached.of.filters === filters && cached.of.settled === settled && cached.rows === snapshot.rowsAvailable && hasAll(cached.columns)) {
      setProfiles({ ...cached, base, complete: true, reusable: true, loading: false })
      return
    }
    const abort = new AbortController()
    const of: ProfiledRows = { filters, settled }
    // The same filters over more rows (the set completed): the cards stay until their new figures arrive.
    const previous = latest.current?.base === base && latest.current.of.filters === filters && profiledRevision(latest.current.of.settled) === profiledRevision(settled) ? latest.current : undefined
    let current: Profiles = previous ? { ...previous, of, loading: true, cancelled: undefined, error: undefined, failed: undefined } : { base, of, columns: new Map(), loading: true }
    setProfiles(current)
    // The grid may sort again while this reads its view: the view stays open until the profile is done with it.
    let reader = handle
    let release = view ? results.holdView(tabId, key, view) : undefined
    const done = () => { release?.(); release = undefined }
    // The toolbar's strip and the grid's bar show it; their Cancel (or Escape in the grid) stops it, keeping the cards it has.
    let cancelled = false, outcome: 'done' | 'dropped' = 'dropped'
    const ticket = results.operations.begin(tabId, { kind: 'profile', target: entryTitle(entry!), entry: entry!.key, cancel: () => {
      cancelled = true
      abort.abort()
      setProfiles({ ...current, loading: false, cancelled: true })
    } })
    const parts = wanted.length ? chunked(wanted, wire.profile.maxColumns) : [[]]
    // Never promote carried cards or a partially loaded result to a completed scan on remount.
    let reusable = completeSource
    void (async () => {
      try {
        for (const [at, part] of parts.entries()) {
          // Each request reports its own 0 – 100: the strip shows the share of every chunk.
          const onProgress: OperationProgressListener = (phase, percent) => ticket.progress(phase, percent === undefined ? undefined : Math.floor((at * 100 + percent) / parts.length))
          let result
          try { result = await reader.profile(part, abort.signal, onProgress) }
          catch (error) {
            // The backend may still drop a held view (its views per result are bounded): the rest is read through the
            // grid's newer view of the same rows, as a pivot build does. Any other failure is reported, never sent again.
            const now = reading.current
            if (abort.signal.aborted || !(error instanceof ResultError) || error.code !== 'VIEW_NOT_FOUND' || !now.handle || now.handle === reader
              || now.key === undefined || now.base !== base || now.filters !== filters || now.settled !== settled) throw error
            done()
            reader = now.handle
            release = now.view ? results.holdView(tabId, now.key, now.view) : undefined
            result = await reader.profile(part, abort.signal, onProgress)
          }
          if (abort.signal.aborted) return
          reusable &&= result.complete && result.rows === snapshot.rowsAvailable
            && part.every(index => result.columns.some(column => column.column === index))
          const merged = new Map(current.columns)
          for (const column of result.columns) merged.set(column.column, { profile: column, rows: result.rows })
          current = { base, of, rows: result.rows, complete: result.complete, rowBytes: result.rowBytes, columns: merged, loading: true }
          setProfiles(current)
        }
        if (reusable) state.lastProfile = new WeakMap([[base, { of, rows: snapshot.rowsAvailable, rowBytes: current.rowBytes, columns: current.columns }]])
        setProfiles({ ...current, reusable, loading: false })
        outcome = 'done'
      } catch (error) {
        if (abort.signal.aborted) return
        setProfiles({ ...current, loading: false, error: error instanceof Error ? error.message : String(error), failed: reading.current.handle })
      } finally { done(); ticket.end(cancelled ? 'cancelled' : outcome) }
    })()
    return () => { abort.abort(); done(); ticket.end(cancelled ? 'cancelled' : 'dropped') }
  }, [results, tabId, base, held, filters, settled, columnKey, retry, enabled])
  const shown = held && profiles && profiles.base === base && profiles.of.filters === filters && profiledRevision(profiles.of.settled) === profiledRevision(settled) ? profiles : undefined
  const name = entry ? entryTitle(entry) : ''
  // A comparison's name is long and is what the panel is about: it stands on its own line under the title ("Column
  // profile", then "Differences: Result 1 → Result 3"), and the facts beside the title keep only the rows.
  const subject = entry?.descriptor.kind === 'diff' ? name : undefined
  const facts = shown?.rows === undefined ? '' : `${formatCount(shown.rows)} ${plural(shown.rows, 'row')}${shown.complete ? '' : ' so far'}`
  const headFacts = [subject ? '' : name, facts].filter(Boolean).join(' · ')

  // The grid's selection: its columns' cards are highlighted, its active cell's column's card is kept in view, and Selected
  // Columns Only lists just them. A peek (the gesture's modifier held over the panel) shows the other list while held.
  useSyncExternalStore(results.selections.subscribe, results.selections.getSnapshot)
  useSyncExternalStore(results.columnLayouts.subscribe, results.columnLayouts.getSnapshot)
  const selection = entry ? results.selection(tabId, entry.key) : undefined
  const colLayout = entry ? results.columnLayout(tabId, entry.key) : undefined
  const rawSelected = selectedColumns(selection, entry?.descriptor.columns.length ?? 0)
  const selected = entry && colLayout && colLayout.hidden.length > 0 && !results.orientation(tabId, entry.key).transposed
    ? filterHiddenColumns(rawSelected, colLayout.hidden)
    : rawSelected
  const active = selection?.active.column
  const selectedOnly = useGridSetting(tabId, 'columnProfileSelectedOnly')
  const peeking = useSyncExternalStore(profilePeek.subscribe, profilePeek.getSnapshot) === tabId
  useServiceSnapshot(gestures)
  const list = profileList(held ? columns : [], selected, selectedOnly, peeking)
  const strip = held ? profileStrip(list, columns.length, peeking) : undefined
  // One line under the head, there for as long as the result is, so neither a new profile nor a shorter list moves the cards.
  // Blank while the first figures are read; without row sizes it counts the columns.
  const sizes = needProfile ? rowSizeText(shown?.rowBytes) : undefined
  const sizing = needProfile && !isRemoteBigQuery && (!shown || shown.loading)
  const lineText = sizes ?? (strip || sizing ? '' : `${formatCount(columns.length)} ${plural(columns.length, 'column')}`)
  const tabStop = active !== undefined && list.columns.includes(active) ? active : list.columns[0]

  // Motion: the cards' places are read before a change to the list reaches the page (here, while rendering: the page
  // still shows the last list), and played from there once it has (playCardMoves). Another result's cards never move.
  const scroller = useRef<HTMLDivElement>(null), ghosts = useRef<HTMLDivElement>(null)
  const cardEls = useRef(new Map<number, HTMLElement>()), left = useRef(new Map<number, HTMLElement>())
  const refs = useRef(new Map<number, (element: HTMLElement | null) => void>())
  const cardRef = (column: number) => {
    let ref = refs.current.get(column)
    if (!ref) refs.current.set(column, ref = element => {
      const old = cardEls.current.get(column)
      if (element) cardEls.current.set(column, element)
      else if (old) { left.current.set(column, old); cardEls.current.delete(column) }
    })
    return ref
  }
  const motionKey = `${list.only ? 1 : 0}|${strip ? 1 : 0}|${list.columns.join(',')}`
  // Motion: committed card rects are captured in useLayoutEffect (never in the render body) so FLIP stays safe under
  // StrictMode and concurrent renders; passive scroll tracking keeps pre-commit screen coordinates exact across scrolls.
  const committed = useRef<{ readonly key: string; readonly entry: EntryKey | undefined; readonly places: Map<number, CardPlace>; readonly scrollTop: number } | undefined>(undefined)
  const lastScrollTop = useRef(0)
  // Whether a card had the focus before the change: one that leaves the list hands it to the cards' Tab stop, not the page.
  const hadFocus = useRef(false)
  const scrollOwnerRef = useRef<{ readonly entry: EntryKey | undefined; readonly active: number | undefined; readonly visible: boolean }>({ entry: entry?.key, active, visible: paneVisible })
  scrollOwnerRef.current = { entry: entry?.key, active, visible: paneVisible }
  const saveProfileScroll = useCallback((top: number) => {
    const current = scrollOwnerRef.current
    const viewState = results.viewState?.(tabId)
    if (viewState && current.visible && current.entry !== undefined) {
      viewState.profileScroll = { entry: current.entry, top, active: current.active }
    }
  }, [results, tabId])
  useEffect(() => {
    const element = scroller.current
    if (!element) return
    const onScroll = () => {
      lastScrollTop.current = element.scrollTop
      if (pendingScrollTop.current === undefined) saveProfileScroll(element.scrollTop)
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      element.removeEventListener('scroll', onScroll)
    }
  }, [saveProfileScroll])
  useLayoutEffect(() => {
    const element = scroller.current
    if (!paneVisible) {
      committed.current = undefined
      hadFocus.current = false
      left.current.clear()
      return
    }
    const prev = committed.current
    if (prev && prev.entry === entry?.key && prev.key !== motionKey && element && ghosts.current) {
      const scrollDelta = lastScrollTop.current - prev.scrollTop
      const places = scrollDelta === 0 ? prev.places : new Map([...prev.places].map(([col, place]) => [col, { ...place, top: place.top - scrollDelta }]))
      playCardMoves({ before: places, cards: cardEls.current, left: left.current, scroller: element, ghosts: ghosts.current })
    }
    left.current.clear()
    if (hadFocus.current && element && !element.contains(element.ownerDocument.activeElement)) cardEls.current.get(tabStop ?? -1)?.focus({ preventScroll: true })
    hadFocus.current = !!element?.contains(element.ownerDocument.activeElement)
    const scrollTop = element?.scrollTop ?? 0
    if (prev?.entry === entry?.key) lastScrollTop.current = scrollTop
    committed.current = { key: motionKey, entry: entry?.key, places: element ? measureCards(cardEls.current) : new Map(), scrollTop }
  }, [motionKey, entry?.key, paneVisible])
  // The cards are short until the entry's first figures arrive, and then push the active one out of view: it is brought back
  // until those have all arrived, unless the user has moved the list. Later figures leave the list where it is read.
  const arriving = useRef<EntryKey | undefined>(undefined)
  const pendingScrollTop = useRef<number | undefined>(undefined)
  useLayoutEffect(() => { arriving.current = entry?.key; pendingScrollTop.current = undefined }, [entry?.key])
  // Refresh cached card coordinates after layout or card-height changes without triggering a FLIP animation.
  useLayoutEffect(() => {
    const element = scroller.current
    if (!paneVisible || !element) return
    if (pendingScrollTop.current !== undefined && element.scrollHeight > element.clientHeight) {
      element.scrollTop = pendingScrollTop.current
      if (shown && !shown.loading) pendingScrollTop.current = undefined
    }
    const scrollTop = element.scrollTop
    lastScrollTop.current = scrollTop
    if (committed.current) committed.current = { ...committed.current, places: measureCards(cardEls.current), scrollTop }
  }, [width, docksLeft, room, profiles, statistics, held, paneVisible, shown])
  // The active cell's column's card scrolls into view as the selection moves (as little as it takes), while returning to
  // Results after visiting Messages or another query tab restores the user's scroll position for the same result.
  const shownRef = useRef<{ tabId: string; entry: EntryKey | undefined; active: number | undefined; visible: boolean }>({ tabId, entry: entry?.key, active, visible: false })
  useLayoutEffect(() => {
    const prev = shownRef.current
    const element = scroller.current
    if (prev.visible && prev.entry !== undefined && (!paneVisible || prev.tabId !== tabId) && element) {
      const prevState = results.viewState?.(prev.tabId)
      if (prevState) prevState.profileScroll = { entry: prev.entry, top: pendingScrollTop.current ?? (element.scrollTop || lastScrollTop.current), active: prev.active }
    }
    shownRef.current = { tabId, entry: entry?.key, active, visible: paneVisible }
    if (!paneVisible || !element) return
    const entering = !prev.visible || prev.tabId !== tabId
    const viewState = results.viewState?.(tabId)
    const saved = viewState?.profileScroll
    if (entering && saved && saved.entry === entry?.key && saved.active === active) {
      pendingScrollTop.current = saved.top
      element.scrollTop = saved.top
      if (shown && !shown.loading && (element.scrollTop >= saved.top - 1 || element.scrollHeight > element.clientHeight)) pendingScrollTop.current = undefined
      lastScrollTop.current = element.scrollTop
      arriving.current = undefined
      return
    }
    pendingScrollTop.current = undefined
    const card = active === undefined ? undefined : cardEls.current.get(active)
    if (card) revealCard(card, element)
    lastScrollTop.current = element.scrollTop
    if (viewState && entry?.key !== undefined) viewState.profileScroll = { entry: entry.key, top: element.scrollTop, active }
  }, [active, entry?.key, motionKey, paneVisible, results, tabId])
  useLayoutEffect(() => {
    const element = scroller.current
    if (!element) return
    return () => {
      const current = shownRef.current
      const viewState = results.viewState?.(current.tabId)
      if (viewState && current.visible && current.entry !== undefined) {
        viewState.profileScroll = { entry: current.entry, top: pendingScrollTop.current ?? (element.scrollTop || lastScrollTop.current), active: current.active }
      }
    }
  }, [results, isRemoteBigQuery])
  const figures = shown?.columns, loading = !!shown?.loading
  useLayoutEffect(() => {
    if (!paneVisible || !figures?.size || arriving.current === undefined || arriving.current !== entry?.key) return
    const card = active === undefined ? undefined : cardEls.current.get(active)
    if (card && scroller.current) {
      revealCard(card, scroller.current)
      lastScrollTop.current = scroller.current.scrollTop
      const viewState = results.viewState?.(tabId)
      if (viewState) viewState.profileScroll = { entry: entry.key, top: scroller.current.scrollTop, active }
    }
    if (!loading) arriving.current = undefined
  }, [figures, loading, paneVisible])
  const moved = () => { arriving.current = undefined; pendingScrollTop.current = undefined }
  // Said once when the list narrows or widens, not at every selection move (the grid reads out the selection itself).
  const [said, setSaid] = useState('')
  const count = useRef(list.columns.length)
  count.current = list.columns.length
  const saidOnly = useRef(list.only)
  useEffect(() => {
    if (saidOnly.current === list.only) return
    saidOnly.current = list.only
    setSaid(list.only ? `Showing ${formatCount(count.current)} of ${formatCount(columns.length)} columns` : 'Showing all columns')
  }, [list.only, columns.length])

  // A panel that goes away under the pointer (its Close button) gets no pointerleave: the peek forgets it here.
  useEffect(() => () => profilePeek.leave(tabId), [profilePeek, tabId])
  // Stable for the memoised cards: it reads the entry the panel shows when called.
  const picking = useRef<(column: number) => void>(() => {})
  picking.current = column => { if (entry) results.selectColumn(tabId, entry.key, column) }
  const [pick] = useState(() => (column: number) => picking.current(column))
  // The cards are one Tab stop (the active column's card); arrows, Home and End move between them, Enter or Space selects one.
  const cardKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const card = (event.target as HTMLElement).closest<HTMLElement>('.profile-card[data-column]')
    if (!card || event.altKey || event.ctrlKey || event.metaKey) return
    const order = list.columns.map(column => cardEls.current.get(column)).filter((element): element is HTMLElement => !!element)
    const at = order.indexOf(card)
    const to = event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 : undefined
    if (to !== undefined) {
      event.preventDefault()
      order[Math.max(0, Math.min(order.length - 1, to))]?.focus()
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      pick(Number(card.dataset.column))
    }
  }
  const hint = useId()
  const peekWords = gestures.phrase('output.profilePeekHover')
  const toggleTitle = peekWords === 'off' ? 'Selected Columns Only' : `Selected Columns Only (${peekWords} the panel to peek)`
  const moveTo = docksLeft ? 'Right' : 'Left'
  // On the edge that faces the grid, and in Tab order where it is seen: first docked right, last docked left.
  const sash = <SplitSash className="profile-sash" side={docksLeft ? 'left' : 'right'} label="Resize column profile" value={width} bounds={bounds}
    containerWidth={containerWidth} step={16} shiftStep={48} revertOnCancel
    onDragPreview={setDragWidth}
    onCommit={next => output.setGridSetting(tabId, 'columnProfileWidth', next)}
    onReset={() => output.setGridSetting(tabId, 'columnProfileWidth', undefined)} />
  const nothingSelected = !!held && list.only && list.columns.length === 0
  const noColumns = <EmptyState icon="graph" title="No columns selected" detail="Select cells or columns in the grid to see their profiles here." />
  return <aside ref={panelRef} className={'profile-panel column-profile' + (docksLeft ? ' left' : '')} style={{ flexBasis: width }} aria-label="Column profile" {...subject ? { 'aria-description': subject } : {}} aria-busy={enabled && shown?.loading || undefined}
    onPointerMove={event => profilePeek.pointer(tabId, gestures.matches('output.profilePeekHover', event))} onPointerLeave={() => profilePeek.pointer(undefined)}>
    {!docksLeft && sash}
    <div className={'profile-head' + (subject ? ' with-subject' : '')}>
      <span className="profile-title">Column profile</span>
      <span className="profile-facts" title={headFacts}>{headFacts}</span>
      <button type="button" className="icon-button" aria-label={'Move to ' + moveTo} title={`Move Column Profile to the ${moveTo}`}
        onClick={() => void commands.execute('output.toggleProfileLeft', undefined, 'toolbar')}><Icon name={docksLeft ? 'dock-right' : 'dock-left'} /></button>
      <button type="button" className="icon-button" aria-label="Selected Columns Only" title={toggleTitle} aria-pressed={selectedOnly}
        onClick={() => void commands.execute('output.toggleProfileSelectedColumns', { tabId, outputQueryId: tab.queryId }, 'toolbar')}><Icon name="filter" /></button>
      <button type="button" className="icon-button" aria-label="Close Column Profile" title="Close Column Profile"
        onClick={() => void commands.execute('output.closeColumnProfile', { tabId, outputQueryId: tab.queryId }, 'toolbar')}><Icon name="close" /></button>
    </div>
    {subject && <div className="profile-subject" title={subject}>{subject}</div>}
    {grid && held && <div className="profile-statistics">
      <button type="button" className="profile-strip-action" aria-pressed={statistics} onClick={toggleStatistics}>Show value statistics</button>
      {statistics && <span>Values shown: new side, old side for removed rows</span>}
    </div>}
    {held && <div className="profile-line">
      {strip && <div className={'profile-strip' + (peeking ? ' peek' : '')}>
        {peeking && <Icon name="eye" />}<span title={strip}>{strip}</span>
        {!peeking && <button type="button" className="profile-strip-action" onClick={() => void commands.execute('output.toggleProfileSelectedColumns', { tabId, outputQueryId: tab.queryId }, 'toolbar')}>Show all</button>}
      </div>}
      {lineText && <span className="profile-line-text" title={lineText}>{lineText}</span>}
    </div>}
    {!held ? <div className="profile-note">{snapshot?.state === 'lost' ? 'These results are no longer available.' : 'These results were closed.'}</div>
      : isRemoteBigQuery && entry && handle ? (nothingSelected
        ? noColumns
        : paneVisible ? <WindowedProfileView
          key={`${handle.key.generation}:${handle.key.resultId}`}
          connectionId={results.connectionForResult?.(tabId, entry.descriptor.resultId) ?? tabFallbackConnectionId}
          resultId={handle.key.resultId}
          generation={handle.key.generation}
          columns={list.columns.length > 0 ? list.columns : columns}
          totalRows={snapshot?.rowsTotal}
          keptRows={snapshot?.rowsAvailable}
          timeoutSeconds={preferences['queryExecution.executionTimeout']}
          prices={preferences['queryExecution.bigQuery.showCost'] !== 'bytes'}
          onPickColumn={pick}
        /> : null)
      : needProfile && shown?.error ? <div className="profile-note error" role="status">The profile could not be computed: {shown.error}</div>
      : nothingSelected ? noColumns : null}
    {!isRemoteBigQuery && <div className="profile-cards" ref={scroller} hidden={nothingSelected} onKeyDown={event => { moved(); cardKeys(event) }} onWheel={moved} onPointerDown={moved}
      onFocus={() => { hadFocus.current = true }}
      onBlur={event => { if (!scroller.current?.contains(event.relatedTarget as Node | null)) hadFocus.current = false }}>
      <div className="profile-ghosts" ref={ghosts} aria-hidden="true" />
      {entry && held && list.columns.map(column => {
        const info = entry.descriptor.columns[column]
        const profiled = shown?.columns.get(column), diff = diffColumns?.[column]
        return <ProfileCard key={column} column={column} name={info.name || '(No column name)'} type={sqlTypeLabel(info)} profile={profiled?.profile} rows={profiled?.rows ?? 0}
          selected={selected.has(column)} current={column === active} tabStop={column === tabStop} cardRef={cardRef(column)} onPick={pick} hint={hint}
          {...diff ? { changes: diff.changes, isKey: diff.isKey } : {}} statistics={needProfile} pendingText={shown?.cancelled ? 'Canceled' : shown?.failed ? 'Unavailable' : undefined} />
      })}
    </div>}
    <div className="visually-hidden" role="status">{said}</div>
    <span id={hint} hidden>Enter selects this column in the grid.</span>
    {docksLeft && sash}
  </aside>
}

const noSubscribe = () => () => {}
const noSnapshot = () => undefined
