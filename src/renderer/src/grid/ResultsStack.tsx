import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { nextFrame } from '../core/frame'
import { observeResize } from '../core/windows'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import EnvironmentTag from '../EnvironmentTag'
import Icon from '../Icon'
import { successfulTargetCount } from '../results/multi-results-contract'
import MultiRunSummary, { multiModeLabel, multiOutcomeInfo, normalizeMultiEnvironment } from '../results/MultiRunSummary'
import { distinctName, entryName, entryNumber, entrySecondary, entryTitle, hasMultiSummary, pivotOutOfDate, setKey, slotNamed, summaryEntryKey, targetOfEntry, transposedView, type EntryKey, type GridSort, type GridViewState, type ResultSetEntry, type TabResults } from '../results/ResultsService'
import { formatCount, plural, rowsFact } from '../results/status'
import { useCanceling } from '../results/use-canceling'
import { gridLimits as g } from './constants'
import ResultGrid from './ResultGrid'
import { combinedTargetCount, stackReveals } from './result-picker'
import { visibleColumnCount } from './hidden-columns'
import { scrollbarSize } from './scrollbar'
import { contentHeight, dragSplitter, minGridHeight, gridInView, heldLayout, mountedRange, revealLeft, revealScrollTop, setFloors, splitterMoves, stackLayout, stackMinimum, type StackPlacement } from './stack'

export { scrollbarSize }

/** Height (px) of one multi-server grid notice strip (Rolled-back preview, Stale Combined, or Partial-merge/Schema-drift). */
export const multiNoticeHeight = 28
/** Height (px) of the collapsible summary header band above grids in Stacked layout. */
export const multiStackHeaderHeight = 32
/** The most an open summary band takes: this many px, or this share of the stack (.rs-multi-summary-band[data-open]). */
export const multiSummaryBand = { most: 210, share: 0.45 } as const
/** Height (px) of the compact statement selector strip in Stacked layout when statements > 1. */
export const multiStmtBarHeight = 28
/** Minimum comfortable height (px) for the MultiRunSummary view when sets.length === 0 or Summary is active. */
export const multiSummaryMinHeight = 120

export interface EntryNotice {
  readonly kind: 'rolledBack' | 'staleCombined' | 'partialCombine' | 'combineWarning'
  readonly tone: 'warn' | 'info'
  readonly text: string
}

/** Notice strips shown directly above a grid (Rolled-back preview, Stale Combined, Partial-merge / Schema-drift). */
export function entryNotices(tab: Partial<Pick<TabResults, 'multi' | 'sets' | 'staleCombined' | 'combineWarnings' | 'combinedCounts'>>, entry: ResultSetEntry): EntryNotice[] {
  const notices: EntryNotice[] = []
  if (entry.descriptor.rolledBackPreview || entry.handle?.getSnapshot().rolledBackPreview) {
    notices.push({ kind: 'rolledBack', tone: 'warn', text: 'Rolled back — preview only (not committed).' })
  }
  if (entry.descriptor.kind === 'combined') {
    const stale = !!tab.staleCombined?.has(entry.key)
    if (stale) {
      notices.push({ kind: 'staleCombined', tone: 'warn', text: 'Source server results changed. Rebuild Combined from the current in-memory servers or close this view.' })
    }
    if (hasMultiSummary(tab)) {
      const warnings = tab.combineWarnings && tab.combineWarnings.size > 0 ? tab.combineWarnings.get(entry.key) : tab.multi!.combineWarnings
      if (warnings && warnings.length > 0) {
        notices.push({ kind: 'combineWarning', tone: 'info', text: warnings.join(' ') })
      }
      if (!stale && !warnings?.some(warning => warning.startsWith('Skipped ') && !warning.startsWith('Skipped Combined view'))) {
        const slot = entry.descriptor.statementSlot ?? 0
        const k = tab.combinedCounts?.get(entry.key) ?? combinedTargetCount(tab, slot), total = tab.multi!.targets.length
        if (k < total) {
          notices.push({ kind: 'partialCombine', tone: 'info', text: `Combined from ${formatCount(k)} of ${formatCount(total)} servers — remaining servers returned no in-memory rows for this statement.` })
        }
      }
    }
  }
  return notices
}

/** How many notices each comparison shows under its toolbar, for the heights that count them (`useComparisonNotices`). */
export interface ComparisonNoticeCounts { readonly comparisonNotices?: ReadonlyMap<EntryKey, number> }

/** Exact total height (px) of notice strips rendered above `entry`'s grid, a comparison's own included (0 for ordinary
 *  single-server grids). */
export function entryNoticesHeight(tab: Partial<Pick<TabResults, 'multi' | 'sets' | 'staleCombined' | 'combineWarnings' | 'combinedCounts'>> & ComparisonNoticeCounts, entry: ResultSetEntry | undefined): number {
  return entry ? entryNotices(tab, entry).length * multiNoticeHeight + (tab.comparisonNotices?.get(entry.key) ?? 0) * g.comparisonNoticeHeight : 0
}

/** What a stacked set shows besides its caption, rows and summary bar, for its least height: its notice strips and, for a
 *  comparison, its toolbar and the line under its grid, which it always has. */
const entryChromeHeight = (tab: Parameters<typeof entryNoticesHeight>[0], entry: ResultSetEntry): number =>
  entryNoticesHeight(tab, entry) + (entry.descriptor.kind === 'diff' ? g.comparisonBarHeight + g.stripHeight : 0)

/** The notices each comparison among `sets` shows now. The same map is returned until a count changes. */
export function useComparisonNotices(sets: readonly ResultSetEntry[]): ReadonlyMap<EntryKey, number> {
  const { compare } = useWorkbench()
  const counts = useSyncExternalStore(compare.subscribe, () => sets.map(entry => compare.noticeCount(entry)).join())
  return useMemo(() => {
    const each = counts.split(',').map(Number)
    return new Map(sets.flatMap((entry, at): [EntryKey, number][] => each[at] ? [[entry.key, each[at]]] : []))
  }, [sets, counts])
}

/** Renders the notice strip(s) below a multi-server result grid, including Rebuild / Close actions for stale Combined views. */
export const EntryNoticeBars = memo(function EntryNoticeBars({ tabId, tab, entry, running, onClose, onRebuiltFocus }: {
  readonly tabId: string
  readonly tab: TabResults
  readonly entry: ResultSetEntry
  readonly running: boolean
  readonly onClose?: (key: EntryKey, event: MouseEvent<HTMLButtonElement>) => void
  readonly onRebuiltFocus?: () => void
}) {
  const { results } = useWorkbench()
  const entryState = useSyncExternalStore(entry.handle.subscribe, () => entry.handle.getSnapshot().state)
  const notices = entryNotices(tab, entry)
  const stale = notices.some(notice => notice.kind === 'staleCombined')
  const actionFocus = useRef(false)
  const ownerDocRef = useRef<Document | null>(null)
  const rebuiltFocusRef = useRef(onRebuiltFocus)
  rebuiltFocusRef.current = onRebuiltFocus
  useLayoutEffect(() => {
    if (stale || !actionFocus.current) return
    actionFocus.current = false
    const doc = ownerDocRef.current ?? globalThis.document
    if (!doc.activeElement || doc.activeElement === doc.body) rebuiltFocusRef.current?.()
  }, [stale])
  if (notices.length === 0) return null
  const rebuilding = !!tab.combining?.has(entry.key)
  const lost = entryState === 'lost' || entryState === 'released'
  const canRebuild = !running && !rebuilding && !lost && results.canRebuildCombined(tabId, entry.key)
  const rebuildTitle = !rebuilding && !canRebuild
    ? (running
      ? 'Unavailable while the query runs.'
      : entryState === 'lost'
        ? 'These results are no longer available because the SQL backend stopped.'
        : 'At least two complete in-memory server result sets are needed to rebuild Combined.')
    : undefined
  return <div className="multi-grid-notices">
    {notices.map(notice => <div key={notice.kind} className={`multi-grid-notice multi-grid-notice-${notice.tone}`} role="status" data-notice-kind={notice.kind}>
      <Icon name={notice.tone === 'warn' ? 'warning' : 'info'} />
      <span className="multi-grid-notice-text">{notice.text}</span>
      {notice.kind === 'staleCombined' && <span className="multi-grid-notice-actions"
        onFocus={event => {
          actionFocus.current = true
          ownerDocRef.current = event.currentTarget.ownerDocument
        }}
        onBlur={event => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) actionFocus.current = false
        }}>
        <button type="button" className="multi-grid-notice-btn" disabled={!rebuilding && !canRebuild} aria-disabled={rebuilding || undefined}
          title={rebuildTitle}
          onClick={() => { if (canRebuild) void results.rebuildCombined(tabId, entry.key) }}>
          <Icon name={rebuilding ? 'loading' : 'refresh'} spin={rebuilding} /><span>{rebuilding ? 'Rebuilding…' : 'Rebuild'}</span>
        </button>
        <button type="button" className="multi-grid-notice-btn" disabled={running || rebuilding}
          title={running ? 'Unavailable while the query runs.' : rebuilding ? 'Wait until Combined finishes rebuilding.' : 'Close this Combined view'}
          onClick={event => onClose ? onClose(entry.key, event) : results.removeEntry(tabId, entry.key)}>
          <Icon name="close" /><span>Close</span>
        </button>
      </span>}
    </div>)}
  </div>
})

/** Counts distinct multi-server statement slots present across a tab's sets. */
function distinctStatementSlots(sets: readonly ResultSetEntry[]): { readonly slot: number; readonly label: string }[] {
  const bySlot = new Map<number, string>()
  for (const entry of sets) {
    if (entry.descriptor.kind !== 'rows' && entry.descriptor.kind !== 'combined') continue
    if (entry.descriptor.targetKey === undefined && entry.descriptor.kind !== 'combined') continue
    const slot = entry.descriptor.statementSlot ?? 0
    if (!bySlot.has(slot) || (entry.descriptor.name && bySlot.get(slot) === `Statement ${slot + 1}`)) {
      bySlot.set(slot, entry.descriptor.name || `Statement ${slot + 1}`)
    }
  }
  return [...bySlot.entries()].sort(([a], [b]) => a - b).map(([slot, label]) => ({ slot, label }))
}

/** Orders multi-server stacked entries: Combined first, then each server in target order (with its Pivot directly under it),
 *  then any other entries, and comparisons last. */
function orderedMultiSets(tab: TabResults, selectedStmt: number | 'all'): readonly ResultSetEntry[] {
  if (!hasMultiSummary(tab)) return tab.sets
  const matchesStmt = (entry: ResultSetEntry) => selectedStmt === 'all' || (entry.descriptor.statementSlot ?? 0) === selectedStmt
  const ordered: ResultSetEntry[] = []
  const added = new Set<EntryKey>()
  const pushGroup = (group: TabResults['groups'][number]) => {
    if (!matchesStmt(group.table.entry)) return
    ordered.push(group.table.entry)
    added.add(group.table.key)
    if (group.pivot) { ordered.push(group.pivot.entry); added.add(group.pivot.key) }
  }
  // 1. Combined sets first
  for (const group of tab.groups) if (group.table.entry.descriptor.kind === 'combined') pushGroup(group)
  // 2. Per-server sets in tab.multi.targets order
  for (const target of tab.multi!.targets) {
    for (const group of tab.groups) {
      if (group.table.entry.descriptor.targetKey === target.targetKey && !added.has(group.table.key)) pushGroup(group)
    }
  }
  // 3. Any remaining groups (e.g. samples)
  for (const group of tab.groups) if (!added.has(group.table.key)) pushGroup(group)
  // 4. Comparisons last
  for (const slot of tab.comparisons) ordered.push(slot.entry)
  return ordered
}

/**
 * Each set's height sized to its rows once it has them all (`contentHeight`), undefined while it streams. A horizontal scroll
 * bar is counted unless the set's grid said its columns fit (`narrow`): a grid not yet shown might need one. A set drawn
 * transposed (`turned`) is sized by the rows it draws, which are its columns, with the strip it shows past the cap.
 * Notice strips above a grid are included in its settled height.
 */
export function settledContent(tab: Pick<TabResults, 'sets' | 'settled'> & Partial<Pick<TabResults, 'sorts' | 'multi' | 'staleCombined' | 'combineWarnings' | 'combinedCounts'>> & ComparisonNoticeCounts, narrow?: ReadonlySet<EntryKey>, turned?: ReadonlySet<EntryKey>, entries: readonly ResultSetEntry[] = tab.sets): (number | undefined)[] {
  return entries.map(entry => {
    const set = tab.settled.get(setKey(entry.descriptor))
    if (!set) return undefined
    const isTurned = !!turned?.has(entry.key)
    // Past the cap a transposed grid shows a strip saying which rows it draws: the rows of the view it shows, so a
    // filter that leaves fewer (Transpose Selected Rows always does) leaves no strip.
    const capped = isTurned && (tab.sorts?.get(entry.key)?.view?.rows ?? set.rows) > wire.transpose.maxRows
    // A derived set's strip describes its inputs and stays even when the completed grid has no rows.
    const comparison = entry.descriptor.kind === 'diff'
    return contentHeight(isTurned ? entry.descriptor.columns.length : set.rows, narrow?.has(entry.key) ? 0 : scrollbarSize(),
      set.strip || capped, comparison, !set.strip || comparison || entry.descriptor.kind === 'pivot')
      + entryNoticesHeight(tab, entry)
  })
}
/** The entries drawn transposed, by the one rule the grid, Copy and Save follow (`transposedView`) over each grid's state. */
export function turnedEntries(sets: readonly ResultSetEntry[], grids: ReadonlyMap<EntryKey, GridViewState>): ReadonlySet<EntryKey> {
  const turned = new Set<EntryKey>()
  if (grids.size > 0) for (const entry of sets) if (transposedView(grids.get(entry.key), entry.descriptor)) turned.add(entry.key)
  return turned
}
// The stack keeps what it knows of an entry by the entry's key, so it stays with the entry when one before it goes. The
// layout (stack.ts) is geometry over the entries as they are drawn, top to bottom, so these two turn the one into the other.
/** The places, in the order drawn, of the entries that are collapsed. */
export function collapsedPlaces(sets: readonly ResultSetEntry[], collapsed: ReadonlySet<EntryKey>): ReadonlySet<number> {
  const places = new Set<number>()
  if (collapsed.size > 0) sets.forEach((entry, place) => { if (collapsed.has(entry.key)) places.add(place) })
  return places
}
/** Each entry's weight in the order drawn, or undefined (equal shares) when none has one. An entry without one (a result
 *  added since the splitter was dragged) takes the mean of the others', so adding it keeps their proportions; a closed
 *  entry's weight went with it, and the rest keep theirs. */
export function weightsOf(sets: readonly ResultSetEntry[], weights: ReadonlyMap<EntryKey, number> | undefined): number[] | undefined {
  if (!weights) return undefined
  let sum = 0, known = 0
  for (const entry of sets) { const weight = weights.get(entry.key); if (weight !== undefined) { sum += weight; known++ } }
  if (known === 0) return undefined
  const mean = sum / known
  return sets.map(entry => weights.get(entry.key) ?? mean)
}
/** The room a run's stack needs before it scrolls (`need`): every set at its floor (including multi-server summary/statement/notice
 *  strips and a comparison's toolbar and lines, so short panes never starve grids). And the least it stays usable in (`least`): one set with its caption, header and
 *  four rows, however few it has (a shorter stack drops a lone set's caption), under an open Summary band, scrolling to the others. */
export function stackRoom(tab: Pick<TabResults, 'sets' | 'settled'> & Partial<Pick<TabResults, 'sorts' | 'multi' | 'staleCombined' | 'combineWarnings' | 'combinedCounts'>> & ComparisonNoticeCounts, collapsed: ReadonlySet<EntryKey>, grids?: ReadonlyMap<EntryKey, GridViewState>, summaryOpen = false): { readonly need: number; readonly least: number } {
  const multi = hasMultiSummary(tab)
  const count = tab.sets.length
  if (count === 0) {
    const summary = multi ? multiSummaryMinHeight : 0
    return { need: summary, least: summary }
  }
  const minHeight = minGridHeight(scrollbarSize()), content = settledContent(tab, undefined, grids && turnedEntries(tab.sets, grids)), places = collapsedPlaces(tab.sets, collapsed)
  const extraMin = tab.sets.map(entry => entryChromeHeight(tab, entry))
  const statements = multi && distinctStatementSlots(tab.sets).length > 1 ? multiStmtBarHeight : 0
  const multiChrome = multi ? multiStackHeaderHeight + statements : 0
  const sizing = { content, collapsed: places, extraMin }
  // A grid may show a strip (cut off, windowed, highlights), which only a comparison's floor counts already.
  const set = statements + setFloors(count, minHeight, { ...sizing, content: undefined })
    .reduce((most, floor, at) => Math.max(most, floor + (tab.sets[at].descriptor.kind === 'diff' ? 0 : g.stripHeight)), 0)
  return {
    need: multiChrome + stackMinimum(count, minHeight, sizing),
    least: multi && summaryOpen ? Math.min(set + multiSummaryBand.most, Math.ceil(set / (1 - multiSummaryBand.share))) : multi ? set + multiStackHeaderHeight : set
  }
}
export const stackNeed = (...args: Parameters<typeof stackRoom>): number => stackRoom(...args).need

/** "Batch 2 of 3", with the repetition of a batch run with GO n; '' for a script of one batch run once. */
export function batchText(batchNumber: number, iteration: number, totalBatches: number): string {
  const batch = totalBatches > 1 ? `Batch ${batchNumber} of ${totalBatches}` : ''
  return iteration > 1 ? batch ? `${batch}, repetition ${iteration}` : `Repetition ${iteration}` : batch
}

/** Per-entry batch total: single-server runs use `tab.totalBatches`; multi-server runs use the entry's own target's `batchesTotal` (0 for Combined). */
export const entryTotalBatches = (tab: Pick<TabResults, 'totalBatches' | 'multi'>, entry: ResultSetEntry): number =>
  !hasMultiSummary(tab) ? tab.totalBatches : entry.descriptor.targetKey ? targetOfEntry(tab, entry)?.batchesTotal ?? 0 : 0

/**
 * A filtered result's filters, each its words and a Remove button, and Clear filters when there are several. Removing the
 * last one (or clearing them) removes the button that has the focus, so the focus goes first to `refocus`'s target: the
 * caption's Collapse button in the stack, the selected view tab in Tabs. A narrow row cuts the last ones off, so the
 * button that keyboard focus reaches scrolls into view, and the row goes back to its first filter when focus leaves it.
 */
export function FilterChips({ tabId, entry, name, sort, refocus }: { tabId: string; entry: ResultSetEntry; name: string; sort?: GridSort; refocus(): void }) {
  const { results } = useWorkbench()
  const filters = sort?.filters
  // As long as the row count, for the room the filters leave it.
  const rows = useSyncExternalStore(entry.handle.subscribe, () => filters?.length ? firstFact(rowsFact(entry.handle.getSnapshot(), sort)).length : 0)
  const groupRef = useRef<HTMLSpanElement>(null)
  const reveal = (button: Element | null | undefined) => {
    const group = groupRef.current
    // A click keeps its button under the pointer.
    if (!group || !button?.matches(':focus-visible')) return
    const from = group.getBoundingClientRect(), box = button.getBoundingClientRect()
    group.scrollLeft = revealLeft(group.scrollLeft, group.clientWidth, box.left - from.left + group.scrollLeft, box.width)
  }
  // Removing a filter leaves the focus on the next one's button, which can be further along.
  useLayoutEffect(() => {
    const active = groupRef.current?.ownerDocument.activeElement
    if (active && groupRef.current?.contains(active)) reveal(active)
  }, [filters])
  if (!sort || sort.filters.length === 0) return null
  const places = sort.filters.length + (sort.filters.length > 1 ? 1 : 0)
  return <span ref={groupRef} className="rs-filters" role="group" aria-label={`Filters of ${name}`} style={{ '--rs-filter-places': places, '--rs-rows-length': rows } as CSSProperties}
    onFocus={event => reveal(event.target)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.scrollLeft = 0 }}>
    {sort.filters.map((item, at) => <span key={at} className="rs-filter" title={item.label}>
      <Icon name="filter" /><span className="rs-filter-text">{item.label}</span>
      <button type="button" className="icon-button rs-filter-remove" aria-label={`Remove Filter ${item.label}`} title="Remove Filter" onClick={() => { if (at === sort.filters.length - 1) refocus(); results.removeFilter(tabId, entry.key, at) }}><Icon name="close" /></button>
    </span>)}
    {sort.filters.length > 1 && <button type="button" className="rs-filters-clear" onClick={() => { refocus(); results.clearFilters(tabId, entry.key) }}>Clear Filters</button>}
  </span>
}

/**
 * A group's Pivot's mark and its one action, beside its name (a Stacked caption, the Tabs view row): "Building again…"
 * and Cancel while it is built again (by Update, or Build Pivot in the builder); else, while it is out of date (its
 * Table's filters changed since it was built), an Out of date chip and Update, which waits while the Table cannot be
 * pivoted (the query running, its sort or filter being built, the backend gone). The action is one button, so the focus
 * stays on it as Update turns into Cancel and back; when it goes (built, and up to date) the focus goes to `refocus`,
 * unless the user had put it somewhere else. The status line is mounted with it, so a screen reader hears it start.
 */
export function PivotMark({ tabId, entry, name, ordinal, source, stale, running, refocus }: { tabId: string; entry: ResultSetEntry; name: string; ordinal: number; source: string; stale: boolean; running: boolean; refocus(): void }) {
  const { commands, results, pivot } = useWorkbench()
  const rebuilding = useSyncExternalStore(pivot.subscribe, () => pivot.building(tabId, ordinal))
  const updatable = useSyncExternalStore(results.subscribe, () => stale && pivot.canPivot(tabId, entry.key))
  const action = rebuilding ? 'cancel' : stale ? 'update' : undefined
  const actionRef = useRef<HTMLButtonElement>(null), actionFocus = useRef(false)
  useLayoutEffect(() => {
    if (action || !actionFocus.current) return
    actionFocus.current = false
    const document = actionRef.current?.ownerDocument ?? globalThis.document
    if (!document.activeElement || document.activeElement === document.body) refocus()
  }, [action])
  const update = (event: MouseEvent<HTMLButtonElement>) => {
    void commands.execute('output.updatePivot', { target: { kind: 'output', tabId, view: 'grid', entry: entry.key, selectedText: '', element: event.currentTarget } }, 'toolbar')
  }
  return <>
    <span className="rs-caption-state" role="status">{rebuilding ? 'Building again…' : ''}</span>
    {action === 'update' && <span className="rs-caption-stale" title={`${source}'s filters changed after this Pivot was built`}><Icon name="warning" />Out of date</span>}
    {action && <button ref={actionRef} type="button" className="rs-caption-action" onFocus={() => { actionFocus.current = true }} onBlur={event => { if (event.relatedTarget) actionFocus.current = false }}
      {...action === 'cancel'
        ? { 'aria-label': `Cancel building ${name} again`, title: `Stop building ${name} again; it keeps its last build`, onClick: () => pivot.cancel(tabId, ordinal) }
        : { 'aria-label': `Update ${name}`, title: `Build ${name} again from ${source} as it is filtered now`, disabled: !updatable || running, onClick: update }}>
      {action === 'cancel' ? 'Cancel' : <><Icon name="refresh" />Update</>}
    </button>}
  </>
}

const firstFact = (text: string): string => text.split(' · ', 1)[0]

/** A result's facts, its rows first, after a named result's `number`. One without room for the whole of it is not drawn: the
 *  last first, and the number before the rows. The tooltip has them all, with those drawn elsewhere in the row (`also`).
 *  Rows change while the set streams; the grid's own label announces its counts. */
export function ResultFacts({ className, number, facts, also = [] }: { className: string; number?: string; facts: readonly string[]; also?: readonly string[] }) {
  const lead = number ? `${number} · ` : '', text = facts.join(' · ')
  return <span className={`result-facts ${className}`} title={[lead + text, ...also].join(' · ')} aria-live="off">
    {lead && <span className="result-number" style={{ '--rs-lead-length': lead.length + firstFact(text).length } as CSSProperties}>{lead}</span>}
    {text.split(' · ').map((fact, index) => <span key={index}>{index ? ` · ${fact}` : fact}</span>)}
  </span>
}

/**
 * A set's caption: Collapse, its name, rows (counting while they stream) and columns, the batch it came from, Save
 * Results As for it and, in a stack that closes results (`onClose`), its close button, which is disabled while the query
 * runs (`running`). A Table's closes its group, so its tooltip says what goes with it (`others`: its Pivot); a Pivot's or
 * a comparison's closes that view alone. It renders for each set in view, so a set's facts show before its grid mounts.
 * Calm Pro: multi-server captions show a small color dot and optional environment pill with zero left-border stripes.
 */
const ResultCaption = memo(function ResultCaption({ tabId, tab, entry, collapsed, totalBatches, sort, running, others, named, pivotOf, pivotSource, stale, onToggle, onClose }: {
  tabId: string; tab: TabResults; entry: ResultSetEntry; collapsed: boolean; totalBatches: number; sort?: GridSort; running: boolean; others: string
  /** The group number of the Pivot this caption heads, and whether it is out of date (its Table's filters changed). */
  pivotOf?: number; stale?: boolean
  /** The name of the Table that Pivot was built from ("Result 2", "Open orders"). */
  pivotSource?: string
  /** It shows a name the query gave (`slotNamed`): only then may its name give way to an ellipsis. */
  named?: boolean
  onToggle(key: EntryKey): void; onClose?(key: EntryKey): void
}) {
  const { commands, results } = useWorkbench()
  const snapshot = useSyncExternalStore(entry.handle.subscribe, entry.handle.getSnapshot)
  const cached = useSyncExternalStore(results.subscribe, () => {
    const current = results.getSnapshot()[tabId] ?? tab
    return current?.summary?.job?.cacheHit === true || targetOfEntry(current, entry)?.job?.cacheHit === true
  })
  const { descriptor } = entry, columns = visibleColumnCount(descriptor), name = entryName(entry), number = entrySecondary(entry)
  const target = targetOfEntry(tab, entry)
  const targetIndex = target && tab.multi ? tab.multi.targets.findIndex(item => item.targetKey === target.targetKey) : -1
  const normalizedEnv = normalizeMultiEnvironment(target?.environment)
  // A named result's buttons are named with its number too, so a screen reader tells two of one name apart.
  const spoken = number ? `${name}, ${number}` : name
  // A named result's number leads its facts, so two results of one name are told apart.
  const facts = [rowsFact(snapshot, sort, cached), `${formatCount(columns)} ${plural(columns, 'column')}`]
  if (descriptor.kind === 'executionPlan') facts.push('execution plan')
  const batch = batchText(descriptor.batchNumber, descriptor.iteration, totalBatches)
  // As a result tab's: what the caption shows is cut or left out for want of room.
  const tip = [number || named ? name : '', number, batch].filter(Boolean).join(' · ')
  const held = snapshot.state !== 'lost' && snapshot.state !== 'released'
  const save = (event: MouseEvent<HTMLButtonElement>) => {
    void commands.execute('output.saveResultsAs', { target: { kind: 'output', tabId, view: 'grid', entry: entry.key, result: entry.handle.key, selectedText: '', element: event.currentTarget } }, 'toolbar')
  }
  // A Remove or Clear button that goes with its filters hands focus to the caption, not the page.
  const toggleRef = useRef<HTMLButtonElement>(null)
  const refocus = useCallback(() => toggleRef.current?.focus(), [])
  return <div className="rs-caption">
    <button ref={toggleRef} type="button" className="rs-caption-toggle" data-caption-entry={entry.key} aria-expanded={!collapsed} data-named={named || undefined}
      title={tip || undefined} aria-label={number ? spoken : undefined} onClick={() => onToggle(entry.key)}>
      <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} />
      {targetIndex >= 0 && <span className="rs-server-dot" data-target-color={targetIndex % 6} aria-hidden="true" />}
      {descriptor.kind === 'combined' && <Icon name="layers" />}
      <span className="rs-caption-name">{name}</span>
    </button>
    {target && <EnvironmentTag environment={normalizedEnv} place="list" about={target.label} />}
    <span className="result-about">
      <ResultFacts className="rs-caption-facts" number={number} facts={facts} also={batch ? [batch] : []} />
      <FilterChips tabId={tabId} entry={entry} name={spoken} sort={sort} refocus={refocus} />
      {batch && <ResultFacts className="rs-caption-batch" facts={[batch]} />}
    </span>
    {pivotOf !== undefined && <PivotMark tabId={tabId} entry={entry} name={name} ordinal={pivotOf} source={pivotSource ?? entryNumber({ number: pivotOf })} stale={!!stale} running={running} refocus={refocus} />}
    {held && <button type="button" className="icon-button rs-caption-save" aria-label={`Save ${spoken} As…`} title={`Save ${spoken} As…`} onClick={save}><Icon name="save-as" /></button>}
    {/* A Table closes its group, its Pivot with it; a comparison made from it stays. There is no undo. */}
    {onClose && <button type="button" className="icon-button rs-caption-close" aria-label={`Close ${spoken}`} title={running ? `Close ${spoken} (unavailable while the query runs)` : `Close ${spoken}${others}`}
      disabled={running} onClick={() => onClose(entry.key)}><Icon name="close" /></button>}
  </div>
})

/**
 * A run's views stacked, one item each, in the order of `tab.sets` (or for multi-server runs: a top MultiRunSummary band
 * — full when sets.length === 0 so pure-DDL/DML runs are never blank, collapsible above grids when sets.length > 0 —
 * optional compact statement selector strip when statements > 1, then Combined, each server's grids in target order,
 * and comparisons last). Each grid sits under its calm caption with zero left-border accent stripes.
 */
/** `incompleteNoted`: the host already says why the result stopped early (Preview Rows' notice), so its grid does not. */
export default function ResultsStack({ tabId, tab, visible = true, revealFocused = false, incompleteNoted = false, onSummaryOpen }: { tabId: string; tab: TabResults; visible?: boolean; revealFocused?: boolean; incompleteNoted?: boolean; onSummaryOpen?: (open: boolean) => void }) {
  const { results, resultsSearch } = useWorkbench()
  const canceling = useCanceling(tabId, tab.queryId)
  const view = results.viewState(tabId)
  const search = useServiceSnapshot(resultsSearch)[tabId]
  const multi = hasMultiSummary(tab)
  const summaryOnly = multi && tab.sets.length === 0
  const statementSlots = useMemo(() => multi ? distinctStatementSlots(tab.sets) : [], [multi, tab.sets])
  const [selectedStmt, setSelectedStmt] = useState<number | 'all'>('all')
  const effectiveStmt = selectedStmt !== 'all' && !statementSlots.some(item => item.slot === selectedStmt) ? 'all' : selectedStmt
  // Compact summary band defaults collapsed once sets exist (pure-DDL/DML renders full MultiRunSummary above).
  const [summaryOpen, setSummaryOpen] = useState(false)
  useLayoutEffect(() => { onSummaryOpen?.(summaryOpen) }, [summaryOpen, onSummaryOpen])
  const sets = useMemo(() => multi ? orderedMultiSets(tab, effectiveStmt) : tab.sets, [multi, tab, effectiveStmt])
  const count = sets.length, closable = !tab.bare
  // What each entry shows of its group, for its grid's attributes and its caption.
  const slots = useMemo(() => {
    const map = new Map<EntryKey, { view: 'table' | 'pivot' | 'comparison' | 'plan'; group?: number; others: string; stale?: boolean; source?: string; named: boolean }>()
    for (const group of tab.groups) {
      // What a Table's close takes with it, for its button's tooltip.
      map.set(group.table.key, { view: group.planSet ? 'plan' : 'table', group: group.ordinal, others: group.pivot ? ' and its Pivot' : '', named: slotNamed(group.table) })
      // A Pivot whose Table's filters changed since it was built is marked on its caption, with Update.
      if (group.pivot) map.set(group.pivot.key, { view: 'pivot', group: group.ordinal, others: '', source: distinctName(group.table.entry, tab.sets), named: slotNamed(group.pivot), ...pivotOutOfDate(tab, group) ? { stale: true } : {} })
    }
    for (const slot of tab.comparisons) map.set(slot.key, { view: 'comparison', others: '', named: slotNamed(slot) })
    return map
  }, [tab.groups, tab.comparisons, tab.sorts, tab.sets])
  const stackRef = useRef<HTMLDivElement>(null)
  const [paneHeight, setPaneHeight] = useState(0)
  const lastViewRef = useRef(view)
  const scrollTopRef = useRef(view.stackScrollTop)
  if (lastViewRef.current !== view) {
    lastViewRef.current = view
    scrollTopRef.current = view.stackScrollTop
  }
  const [, setScrollRange] = useState<readonly [number, number]>(() => [0, -1])
  const [entryWeights, setWeightsState] = useState(view.weights)
  /** How often a splitter was asked for the automatic sizes, which also ends a held layout where none was dragged. */
  const [resets, setResets] = useState(0)
  const [focusedEntry, setFocused] = useState(view.focused)
  const [collapsedEntries, setCollapsedState] = useState(view.collapsed)
  const [mounted, setMounted] = useState<ReadonlySet<EntryKey>>(() => new Set())
  // The sets whose grids said their columns fit, so their content height leaves out the horizontal scroll bar.
  const [narrow, setNarrow] = useState<ReadonlySet<EntryKey>>(() => view.narrow ?? new Set())
  const lastTurned = useRef<ReadonlySet<EntryKey>>(new Set())
  const turned = useMemo(() => {
    const next = turnedEntries(sets, view.grids), last = lastTurned.current
    if (next.size === last.size && [...next].every(key => last.has(key))) return last
    return lastTurned.current = next
  }, [tab, sets, view])
  const minHeight = useMemo(() => minGridHeight(scrollbarSize()), [])
  const settled = tab.settled
  const sorts = tab.sorts
  const comparisonNotices = useComparisonNotices(tab.sets)
  const content = useMemo(() => settledContent({ comparisonNotices, sets: tab.sets, settled, sorts, multi: tab.multi, staleCombined: tab.staleCombined, combineWarnings: tab.combineWarnings, combinedCounts: tab.combinedCounts }, narrow, turned, sets), [tab.sets, settled, sorts, tab.multi, tab.staleCombined, tab.combineWarnings, tab.combinedCounts, comparisonNotices, narrow, turned, sets])
  // By place, for the layout: what the stack keeps by entry key, over the entries as they are drawn.
  const weights = useMemo(() => weightsOf(sets, entryWeights), [sets, entryWeights])
  const collapsed = useMemo(() => collapsedPlaces(sets, collapsedEntries), [sets, collapsedEntries])
  // The grid F6 focuses: the one that last had the focus, else the first.
  const used = [focusedEntry, tab.focused].find(key => key !== undefined && sets.some(entry => entry.key === key)), focused = used ?? sets[0]?.key
  // A lone set fills the stack, however short, so only its grid scrolls.
  const extraMin = useMemo(() => multi || count > 1 ? sets.map(entry => entryChromeHeight({ ...tab, comparisonNotices }, entry)) : undefined, [multi, count, sets, tab, comparisonNotices])
  // Sized anew when the pane, the sets, their shares or a result's own rows change. A comparison that shows something else
  // (its options pressed, a notice dismissed) keeps the rest in place (`heldLayout`), until one of those changes again. A
  // splitter dragged meanwhile moves the heights on screen as they are, and a reset ends it. A stack drawn again (another
  // query was shown, or a hidden output) goes on from the heights it kept (`view.held`) once the pane is as tall as it was.
  const placed = useRef<StackPlacement>(undefined)
  const next = useMemo((): StackPlacement => {
    const layout = stackLayout(paneHeight, count, weights, minHeight, { content, collapsed, ...extraMin ? { extraMin } : {}, ...multi ? { keepFloor: true } : {} })
    const by = [paneHeight, collapsedEntries, multi, ...sets.flatMap((entry, at) => entry.descriptor.kind === 'diff' ? [entry.key] : [entry.key, content[at], extraMin?.[at]])]
    const shows = sets.map(entry => entry.descriptor.kind === 'diff' ? `${setKey(entry.descriptor)} ${comparisonNotices.get(entry.key) ?? 0}` : '')
    const needs = sets.map((entry, at) => entry.descriptor.kind === 'diff' ? `${shows[at]} ${content[at]} ${extraMin?.[at]}` : '')
    const was = [placed.current, view.held].find(last => last?.by.length === by.length && last.by.every((value, at) => value === by[at]))
    if (paneHeight <= 0 || !was) return { pane: paneHeight, by, weights: entryWeights, layout, shows, needs, held: false }
    // A new comparison still settles (its grid says whether its columns fit) as any other result does.
    if (!was.held && shows.every((show, at) => show === was.shows[at])) return { pane: paneHeight, by, weights: entryWeights, layout, shows, needs, held: false }
    // Dragged shares are the heights themselves here: `layout` spreads them over the pane, so a comparison takes from it only
    // what its rows need, and only as they change, or every step of a splitter would make it grow again.
    const heights = weights && entryWeights !== was.weights ? weights : was.layout.heights
    const grown = new Map(needs.flatMap((need, at): [number, number][] => need === was.needs[at] ? [] : [[at, Math.min(layout.heights[at], content[at] ?? Infinity)]]))
    return { pane: paneHeight, by, weights: entryWeights, layout: heldLayout(heights, grown, paneHeight), shows, needs, held: true }
  }, [view, paneHeight, count, weights, entryWeights, resets, minHeight, content, collapsed, collapsedEntries, extraMin, multi, sets, comparisonNotices])
  useLayoutEffect(() => {
    if (next.held) view.held = next
    // Ended by what changed on screen (`measure` ends it with the pane's height).
    else if (placed.current?.held && placed.current.pane === next.pane) view.held = undefined
    placed.current = next
  }, [next, view])
  const layout = next.layout
  const floors = useMemo(() => setFloors(count, minHeight, { content, collapsed, ...extraMin ? { extraMin } : {} }), [count, minHeight, content, collapsed, extraMin])
  const bare = !multi && count === 1 && !collapsed.has(0) && paneHeight > 0 && paneHeight < minHeight
  const effectiveScrollTop = paneHeight > 0 ? Math.min(scrollTopRef.current, Math.max(0, layout.total - paneHeight)) : scrollTopRef.current
  const currentRange: readonly [number, number] = paneHeight > 0 ? mountedRange(layout, effectiveScrollTop, paneHeight) : [0, -1]
  const [first, last] = currentRange
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const paneHeightRef = useRef(paneHeight)
  paneHeightRef.current = paneHeight
  const renderedRangeRef = useRef<readonly [number, number]>(currentRange)
  renderedRangeRef.current = currentRange
  const syncScrollRange = useCallback((nextTop: number) => {
    const h = paneHeightRef.current
    if (h <= 0) {
      scrollTopRef.current = Math.max(0, nextTop)
      return
    }
    const clampedTop = Math.min(Math.max(0, nextTop), Math.max(0, layoutRef.current.total - h))
    scrollTopRef.current = clampedTop
    const [nextFirst, nextLast] = mountedRange(layoutRef.current, clampedTop, h)
    const [curFirst, curLast] = renderedRangeRef.current
    if (nextFirst !== curFirst || nextLast !== curLast) {
      renderedRangeRef.current = [nextFirst, nextLast]
      setScrollRange([nextFirst, nextLast])
    }
  }, [])
  /** The stack's height when it was last scrolled to a place of its own (`view.stackScrollTop`). */
  const placedAt = useRef(0)
  /** While a taller stack has moved away from that place, which is kept for when it is shorter again: the row in use then. */
  const kept = useRef<{ readonly row: number | undefined } | undefined>(undefined)
  const rowInUse = useCallback(() => view.focused === undefined ? undefined : view.grids.get(view.focused)?.selection?.active.row, [view])
  const placeHere = useCallback((element: HTMLElement) => {
    view.stackScrollTop = element.scrollTop
    placedAt.current = element.clientHeight
    kept.current = undefined
  }, [view])
  const drag = useRef<{ index: number; pointerId: number; startY: number; heights: readonly number[]; floors: readonly number[]; frame?: () => void; y: number; moved?: boolean } | undefined>(undefined)
  const setWeights = (next: number[] | undefined) => {
    const byEntry = next && new Map(sets.map((entry, place): [EntryKey, number] => [entry.key, next[place]]))
    // A reset, and shares of a pane that is not as tall as the one the heights were kept in.
    if (!next || !placed.current?.held) view.held = undefined
    view.weights = byEntry
    setWeightsState(byEntry)
    if (!next) { placed.current = undefined; setResets(count => count + 1) }
  }

  // Stacked layout displays grids immediately when sets exist: clear virtual Summary focus so Transpose / Save Results As act on the first grid right away.
  const firstEntryKey = sets[0]?.key
  useLayoutEffect(() => {
    if (!multi || firstEntryKey === undefined) return
    if (tab.activeSummary || tab.focused === summaryEntryKey) {
      results.focusEntry(tabId, firstEntryKey)
      setFocused(firstEntryKey)
    }
  }, [multi, firstEntryKey, tab.activeSummary, tab.focused, results, tabId])

  /** The pane's height as last measured, 0 while a stack drawn again takes the height its results were kept for. */
  const measured = useRef(0)
  useLayoutEffect(() => {
    const element = stackRef.current
    if (!visible || !element) return
    const measure = () => {
      const height = element.clientHeight
      // The heights kept end with the pane they were made for. A pane without a height is only hidden.
      if (height > 0) {
        if (height !== measured.current && measured.current === view.held?.pane) view.held = undefined
        measured.current = height
      }
      setPaneHeight(height)
    }
    const observer = observeResize(element, measure)
    // An output mounted again is taller until its Messages section opens: kept heights start in the pane they had, not in
    // one that lasts a frame.
    if (measured.current === 0 && view.held && element.clientHeight > 0) setPaneHeight(view.held.pane)
    else measure()
    return () => observer.dispose()
  }, [summaryOnly, visible, view])
  // The saved scroll position, once the content is tall enough to take it.
  useLayoutEffect(() => {
    const element = stackRef.current
    if (!visible) return
    // A row chosen while the stack was taller stays where it is seen, as another grid used then does (`focus`).
    if (element && paneHeight > 0 && kept.current && kept.current.row !== rowInUse()) placeHere(element)
    if (element && paneHeight > 0 && Math.abs(element.scrollTop - view.stackScrollTop) >= 1) element.scrollTop = view.stackScrollTop
    syncScrollRange(view.stackScrollTop)
  }, [visible, paneHeight, view, syncScrollRange, rowInUse, placeHere])
  // At most 2 grids mount a frame, so scrolling a stack of 1,000 never builds 12 grids at once. The first ones mount
  // before the pane paints, so the first rows are not a frame later.
  useLayoutEffect(() => {
    if (!visible) return
    // The entries in view, top to bottom.
    const wanted: EntryKey[] = []
    for (let index = first; index <= last; index++) { const entry = sets[index]; if (entry) wanted.push(entry.key) }
    const inView = new Set(wanted)
    const missing = wanted.some(key => !mounted.has(key))
    const stale = [...mounted].some(key => !inView.has(key))
    if (!missing && !stale) return
    const mount = (current: ReadonlySet<EntryKey>) => {
      const next = new Set<EntryKey>()
      for (const key of current) if (inView.has(key)) next.add(key)
      let added = 0
      for (const key of wanted) if (added < g.mountsPerFrame && !next.has(key)) { next.add(key); added++ }
      return next
    }
    if (mounted.size === 0) { setMounted(mount); return }
    return nextFrame(() => setMounted(mount))
  }, [visible, first, last, mounted, sets])
  useEffect(() => () => drag.current?.frame?.(), [])
  const drawn = useRef(count)
  useEffect(() => {
    if (count < drawn.current) { drag.current?.frame?.(); drag.current = undefined }
    drawn.current = count
  }, [count])
  const pendingFocus = useRef<{ readonly closed: EntryKey; readonly next: EntryKey } | undefined>(undefined)
  const close = useCallback((key: EntryKey) => {
    const stack = stackRef.current, list = sets
    const rendered = list.find(entry => entry.key === key)
    if (!rendered || results.currentEntry(tabId, key)?.handle !== rendered.handle) return
    const gone = new Set(results.closing(tabId, key).map(entry => entry.key))
    const places = list.flatMap((entry, place) => gone.has(entry.key) ? [place] : [])
    const slot = slots.get(key), table = slot?.group !== undefined && slot.view !== 'table' && slot.view !== 'plan' ? list.find(entry => entry.ordinal === slot.group) : undefined
    const next = table ?? (places.length ? list[places[places.length - 1] + 1] ?? list[places[0] - 1] : undefined)
    const active = stack?.ownerDocument.activeElement
    const own = !active || active === stack?.ownerDocument.body || gone.has(active.closest('.rs-item')?.querySelector('[data-caption-entry]')?.getAttribute('data-caption-entry') ?? '')
    if (own && !next) resultsTab()?.focus({ preventScroll: true })
    const focusedNow = results.getSnapshot()[tabId]?.focused
    if (!results.removeEntry(tabId, key)) return
    const remaining = new Set(list.filter(entry => !gone.has(entry.key)).map(entry => entry.key))
    let moved = focusedNow !== undefined && gone.has(focusedNow) ? results.getSnapshot()[tabId]?.focused : undefined
    if (next && ((multi && focusedNow !== undefined && gone.has(focusedNow)) || (moved !== undefined && !remaining.has(moved)))) {
      results.focusEntry(tabId, next.key)
      setFocused(next.key)
      moved = next.key
    }
    if (!own || !next) return
    pendingFocus.current = { closed: key, next: moved ?? next.key }
  }, [results, tabId, slots, sets, multi])
  const resultsTab = () => stackRef.current?.closest('.output-panel')?.querySelector<HTMLElement>('[role="tab"][data-output-tab="results"]')
  const focusRebuilt = useCallback((key: EntryKey) => {
    const stack = stackRef.current
    if (!stack) return
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(key) : key
    const target = stack.querySelector<HTMLElement>(`[data-result-grid][data-result-entry="${escaped}"]`)
      ?? stack.querySelector<HTMLElement>(`[data-caption-entry="${escaped}"]`)
      ?? resultsTab()
    target?.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    const pending = pendingFocus.current
    if (!pending || sets.some(entry => entry.key === pending.closed)) return
    pendingFocus.current = undefined
    const stack = stackRef.current, active = stack?.ownerDocument.activeElement
    if (active && active !== stack?.ownerDocument.body && !stack?.contains(active)) return
    const caption = stack?.querySelector<HTMLElement>(`[data-caption-entry="${pending.next}"]`)
    const target = caption ?? resultsTab()
    target?.focus({ preventScroll: true })
    // The stack may be shorter now, or the caption's view one above: it scrolls only as far as the whole caption needs.
    const index = caption ? sets.findIndex(entry => entry.key === pending.next) : -1
    if (!stack || index < 0 || paneHeight <= 0) return
    const captionTop = layout.offsets[index], captionBottom = captionTop + g.captionHeight
    if (captionTop < stack.scrollTop || stack.clientHeight < g.captionHeight) stack.scrollTop = captionTop
    else if (captionBottom > stack.scrollTop + stack.clientHeight) stack.scrollTop = captionBottom - stack.clientHeight
    else return
    placeHere(stack)
    syncScrollRange(stack.scrollTop)
  })

  const focus = useCallback((key: EntryKey) => {
    // Another grid used while the stack is taller stays where it is seen, rather than the place kept from before.
    const element = stackRef.current
    if (element && view.focused !== undefined && view.focused !== key) placeHere(element)
    results.focusEntry(tabId, key)
    setFocused(key)
  }, [results, tabId, view, placeHere])
  const captionless = !!tab.bare && count === 1 && !collapsed.has(0) && !tab.sorts.get(sets[0].key)?.filters.length
  const hadCaption = useRef(!captionless), captionFocus = useRef(false)
  const trackFocus = (event: FocusEvent<HTMLDivElement>) => { captionFocus.current = !!(event.target as Element).closest?.('.rs-caption') }
  const trackBlur = (event: FocusEvent<HTMLDivElement>) => { if (event.relatedTarget || !(event.target as Element).closest?.('.rs-caption')) captionFocus.current = false }
  useLayoutEffect(() => {
    const went = hadCaption.current && captionless, was = captionFocus.current
    hadCaption.current = !captionless
    if (went) captionFocus.current = false
    const stack = stackRef.current, active = stack?.ownerDocument.activeElement
    if (went && was && stack && (!active || active === stack.ownerDocument.body)) stack.querySelector<HTMLElement>('[data-pane-focus]')?.focus({ preventScroll: true })
  }, [captionless])
  const hadSummaryOnly = useRef(summaryOnly), summaryFocus = useRef(false)
  useLayoutEffect(() => {
    const went = hadSummaryOnly.current && !summaryOnly, was = summaryFocus.current
    hadSummaryOnly.current = summaryOnly
    if (went) summaryFocus.current = false
    const stack = stackRef.current, active = stack?.ownerDocument.activeElement
    if (went && was && stack && (!active || active === stack.ownerDocument.body)) {
      const target = stack.closest('.rs-multi-root')?.querySelector<HTMLElement>('.rs-multi-summary-toggle')
        ?? stack.querySelector<HTMLElement>('[data-result-grid], [data-pane-focus]')
      target?.focus({ preventScroll: true })
    }
  }, [summaryOnly])
  const wide = useCallback((key: EntryKey, isWide: boolean, sized: boolean) => {
    // A new grid's columns first have the widths of their types. Room made for the scroll bar they would need could stay
    // empty, as a comparison never gives any back (`heldLayout`).
    const current = view.narrow
    if (isWide && !sized || !!current?.has(key) === !isWide) return
    const next = new Set(current)
    if (isWide) next.delete(key)
    else next.add(key)
    view.narrow = next
    setNarrow(next)
  }, [view])
  const toggle = useCallback((key: EntryKey) => {
    const next = new Set(view.collapsed)
    if (!next.delete(key)) next.add(key)
    setCollapsedState(next)
    results.setCollapsed(tabId, next)
  }, [view, results, tabId])
  // A new search starts in the grid on screen, which the stack may have scrolled to without it being used.
  const inView = useRef<() => EntryKey | undefined>(() => undefined)
  inView.current = () => {
    const index = gridInView(layout, scrollTopRef.current, paneHeight, used === undefined ? -1 : sets.findIndex(entry => entry.key === used), collapsed)
    return index === undefined ? undefined : sets[index]?.key
  }
  useEffect(() => {
    if (!visible) return
    const shown = resultsSearch.trackShown(tabId, () => inView.current())
    return () => shown.dispose()
  }, [visible, resultsSearch, tabId])
  const revealSeq = search?.reveal ?? 0, revealEntry = search?.revealEntry
  const stackReveal = useRef<{ readonly key: EntryKey; readonly made?: boolean } | undefined>(undefined)
  useLayoutEffect(() => {
    if (!visible || revealEntry === undefined || !tab.sets.some(entry => entry.key === revealEntry) || !resultsSearch.pendingReveal(tabId, revealEntry)) return
    if (!sets.some(entry => entry.key === revealEntry) && effectiveStmt !== 'all') setSelectedStmt('all')
    if (collapsedEntries.has(revealEntry)) toggle(revealEntry)
    stackReveal.current = { key: revealEntry }
  }, [visible, revealSeq, revealEntry])
  const revealAtMount = useRef(revealFocused)
  useLayoutEffect(() => {
    const key = tab.focused
    if (!revealAtMount.current || key === undefined || !sets.some(entry => entry.key === key)) return
    revealAtMount.current = false
    if (collapsedEntries.has(key)) toggle(key)
    stackReveal.current = { key }
  }, [])
  // A new comparison goes last, often below what the stack shows: it is scrolled to, as Tabs selects it, unless that takes
  // the result with the focus out of view, whose next key would scroll back. A comparison given the focus asks for itself.
  const compared = useRef({ view, comparisons: tab.comparisons })
  useLayoutEffect(() => {
    const known = compared.current
    compared.current = { view, comparisons: tab.comparisons }
    const made = known.view === view ? tab.comparisons.find(slot => !known.comparisons.some(item => item.key === slot.key)) : undefined
    if (made) stackReveal.current = { key: made.key, made: true }
  }, [view, tab.comparisons])
  const [revealTick, setRevealTick] = useState(0)
  type Reveal = ReturnType<typeof stackReveals.takeRequest>
  const revealAsked = useRef<Reveal>(undefined), commandFocus = useRef<Reveal>(undefined)
  useEffect(() => {
    const take = () => {
      const request = stackReveals.takeRequest(tabId)
      if (request) { revealAsked.current = request; setRevealTick(tick => tick + 1) }
    }
    take()
    const requests = stackReveals.subscribe(requested => { if (requested === tabId) take() })
    return () => requests.dispose()
  }, [tabId])
  useLayoutEffect(() => {
    const request = revealAsked.current
    revealAsked.current = undefined
    if (!request || request.current?.() === false || !tab.sets.some(entry => entry.key === request.key)) return
    const { key } = request
    if (!sets.some(entry => entry.key === key) && effectiveStmt !== 'all') setSelectedStmt('all')
    if (collapsedEntries.has(key)) toggle(key)
    setFocused(key)
    stackReveal.current = { key }
    const stack = stackRef.current, active = stack?.ownerDocument.activeElement
    commandFocus.current = stack && active && stack.contains(active) ? request : undefined
  }, [revealTick])
  useLayoutEffect(() => {
    const request = commandFocus.current, stack = stackRef.current
    if (!request || !stack) return
    if (!visible || request.current?.() === false) { commandFocus.current = undefined; return }
    const { key } = request
    const active = stack.ownerDocument.activeElement
    if (!tab.sets.some(entry => entry.key === key) || (active && active !== stack.ownerDocument.body && !stack.contains(active))) { commandFocus.current = undefined; return }
    const grid = stack.querySelector<HTMLElement>(`[data-result-entry="${CSS.escape(key)}"]`)
    if (!grid) return
    commandFocus.current = undefined
    grid.focus({ preventScroll: true })
  })
  useLayoutEffect(() => {
    const element = stackRef.current, asked = stackReveal.current
    if (!visible || asked === undefined) return
    const { key } = asked
    const index = sets.findIndex(entry => entry.key === key)
    if (index < 0) { if (!tab.sets.some(entry => entry.key === key)) stackReveal.current = undefined; return }
    if (!element || index >= layout.offsets.length || collapsed.has(index) || paneHeight <= 0) return
    stackReveal.current = undefined
    const top = revealScrollTop(layout, index, element.scrollTop, element.clientHeight)
    if (top === undefined) return
    if (asked.made) {
      const active = element.ownerDocument.activeElement
      const holder = active && element.contains(active) ? active.closest('.rs-item')?.querySelector('[data-caption-entry]')?.getAttribute('data-caption-entry') : undefined
      const at = holder ? sets.findIndex(entry => entry.key === holder) : -1
      if (at >= 0 && at !== index && layout.offsets[at] < Math.min(top, layout.total - element.clientHeight)) return
    }
    element.scrollTop = top
    view.stackScrollTop = element.scrollTop
    syncScrollRange(element.scrollTop)
  }, [visible, revealSeq, revealEntry, revealTick, layout, collapsed, paneHeight, sets, syncScrollRange])
  const splitterDown = (index: number, event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    event.currentTarget.focus()
    drag.current = { index, pointerId: event.pointerId, startY: event.clientY, heights: layout.heights, floors, y: event.clientY }
  }
  const splitterMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId) return
    state.y = event.clientY
    if (state.y !== state.startY) state.moved = true
    if (!state.moved || state.frame) return
    state.frame = nextFrame(() => {
      state.frame = undefined
      if (drag.current === state) setWeights(dragSplitter(state.heights, state.index, state.y - state.startY, state.floors, collapsed))
    })
  }
  const splitterUp = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId) return
    state.frame?.()
    // A click alone moves nothing, so the second one of a double-click still finds the splitter.
    if (state.moved || event.clientY !== state.startY) setWeights(dragSplitter(state.heights, state.index, event.clientY - state.startY, state.floors, collapsed))
    drag.current = undefined
  }
  const splitterKey = (index: number, event: KeyboardEvent<HTMLDivElement>) => {
    const delta = event.key === 'ArrowUp' ? -g.rowHeight : event.key === 'ArrowDown' ? g.rowHeight : event.key === 'Home' ? -Infinity : event.key === 'End' ? Infinity : undefined
    if (event.key === 'Enter') { event.preventDefault(); setWeights(undefined); return }
    if (delta === undefined || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    setWeights(dragSplitter(layout.heights, index, delta, floors, collapsed))
  }

  // Pure-DDL/DML multi-server run (0 result sets): render full MultiRunSummary so Stacked layout is never blank.
  if (summaryOnly) {
    return <div ref={stackRef} className="rs-stack rs-stack-summary"
      onFocus={() => { summaryFocus.current = true }}
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) summaryFocus.current = false }}>
      <MultiRunSummary tabId={tabId} tab={tab} active />
    </div>
  }

  const budget = tab.summary?.budget ?? tab.multiSummary?.budget
  const items = []
  for (let index = first; index <= last; index++) {
    const entry = sets[index]
    if (!entry) continue
    const shut = collapsed.has(index), slot = slots.get(entry.key), sort = tab.sorts.get(entry.key)
    const plain = bare || captionless
    items.push(<div key={`item-${entry.key}`} className="rs-item" data-collapsed={shut || undefined} style={{ top: layout.offsets[index], height: layout.heights[index] }}>
      {!plain && <ResultCaption tabId={tabId} tab={tab} entry={entry} collapsed={shut} totalBatches={entryTotalBatches(tab, entry)} sort={sort} running={tab.status === 'running'} others={slot?.others ?? ''} named={!!slot?.named} {...slot?.view === 'pivot' && !tab.bare ? { pivotOf: slot.group, pivotSource: slot.source, stale: !!slot.stale } : {}} onToggle={toggle} onClose={closable ? close : undefined} />}
      {!shut && mounted.has(entry.key) && <ResultGrid visible={visible} key={setKey(entry.descriptor)} tabId={tabId} entry={entry} count={tab.numbered} focused={entry.key === focused} budget={budget} sort={sort}
        view={slot?.view} group={slot?.group} bare={tab.bare} incompleteNoted={incompleteNoted} onFocus={focus} onWide={wide} />}
      {!shut && <EntryNoticeBars tabId={tabId} tab={tab} entry={entry} running={tab.status === 'running'} onClose={closable ? close : undefined} onRebuiltFocus={() => focusRebuilt(entry.key)} />}
    </div>)
    if (index < count - 1) {
      const top = layout.offsets[index] + layout.heights[index]
      if (!splitterMoves(count, index, collapsed)) { items.push(<div key={`splitter-${entry.key}`} className="rs-splitter" role="separator" aria-orientation="horizontal" data-inert="" style={{ top }} />); continue }
      const height = Math.round(layout.heights[index])
      items.push(<div key={`splitter-${entry.key}`} className="rs-splitter" role="separator" aria-orientation="horizontal" aria-label={`Resize ${entryTitle(entry)}`}
        aria-valuenow={height} aria-valuemin={Math.round(floors[index])} aria-valuemax={Math.round(Math.max(floors[index], layout.heights[index] + layout.heights[index + 1] - floors[index + 1]))}
        aria-valuetext={`${entryTitle(entry)} height ${height} pixels`} tabIndex={0} style={{ top }}
        onPointerDown={event => splitterDown(index, event)} onPointerMove={splitterMove} onPointerUp={splitterUp} onLostPointerCapture={() => { drag.current = undefined }}
        onDoubleClick={() => setWeights(undefined)} onKeyDown={event => splitterKey(index, event)} />)
    }
  }

  const jumpToTarget = (targetKey: string) => {
    const entry = sets.find(item => item.descriptor.targetKey === targetKey) ?? tab.sets.find(item => item.descriptor.targetKey === targetKey)
    if (!entry) return
    if (effectiveStmt !== 'all' && (entry.descriptor.statementSlot ?? 0) !== effectiveStmt) setSelectedStmt('all')
    if (collapsedEntries.has(entry.key)) toggle(entry.key)
    focus(entry.key)
    stackReveal.current = { key: entry.key }
    setRevealTick(tick => tick + 1)
  }

  const multiOutcome = multi ? multiOutcomeInfo(tab, canceling) : undefined
  const okCount = multi ? successfulTargetCount(tab.multi!.targets) : 0

  const selectStmt = (next: number | 'all') => {
    setSelectedStmt(next)
    if (stackRef.current) stackRef.current.scrollTop = 0
    view.stackScrollTop = 0
    syncScrollRange(0)
    const nextSets = orderedMultiSets(tab, next)
    if (nextSets.length > 0 && !nextSets.some(entry => entry.key === tab.focused)) {
      results.focusEntry(tabId, nextSets[0].key)
      setFocused(nextSets[0].key)
    }
  }

  const stackEl = <div ref={stackRef} className="rs-stack" onFocus={trackFocus} onBlur={trackBlur} onScroll={event => {
    const element = event.currentTarget, { scrollTop: nextTop, clientHeight: height } = element
    // A stack near its end that got taller (the output moved to the right, or drawn before its Messages section opens) is
    // moved up by the browser: the place it had is kept for when it is shorter again.
    const pushed = height > placedAt.current && nextTop < view.stackScrollTop && nextTop >= Math.max(0, layoutRef.current.total - height) - 1
    if (pushed) kept.current ??= { row: rowInUse() }
    else placeHere(element)
    syncScrollRange(nextTop)
  }}>
    <div className="rs-content" style={{ height: layout.total }}>{items}</div>
  </div>

  if (!multi) return stackEl

  return <div className="rs-multi-root">
    {multiOutcome && <div className="rs-multi-summary-band" data-open={summaryOpen || undefined}>
      <button type="button" className="rs-multi-summary-toggle" aria-expanded={summaryOpen} onClick={() => setSummaryOpen(open => !open)}>
        <Icon name={summaryOpen ? 'chevron-down' : 'chevron-right'} />
        <span className="multi-mode-pill" data-mode={tab.multi!.mode}>{multiModeLabel(tab.multi!.mode)}</span>
        <span className="multi-outcome-badge" data-tone={multiOutcome.tone}>
          <Icon name={multiOutcome.icon} spin={multiOutcome.icon === 'loading'} /><strong>{multiOutcome.label}</strong>
        </span>
        <span className="rs-multi-summary-facts">{formatCount(okCount)}/{formatCount(tab.multi!.targets.length)} {plural(tab.multi!.targets.length, 'server')}</span>
      </button>
      {summaryOpen && <MultiRunSummary tabId={tabId} tab={tab} compact onSelectTarget={jumpToTarget} />}
    </div>}
    {statementSlots.length > 1 && <div className="rs-stmt-strip" role="region" aria-label="Filter stacked results by statement">
      {statementSlots.length > 5
        ? <select className="rs-stmt-select" aria-label="Statement" value={String(effectiveStmt)} onChange={event => selectStmt(event.target.value === 'all' ? 'all' : Number(event.target.value))}>
            <option value="all">All statements ({formatCount(statementSlots.length)})</option>
            {statementSlots.map(item => <option key={item.slot} value={String(item.slot)}>{item.label}</option>)}
          </select>
        : <div className="rs-stmt-buttons" role="group" aria-label="Statements">
            <button type="button" className="rs-stmt-btn" aria-pressed={effectiveStmt === 'all'} onClick={() => selectStmt('all')}>All Statements</button>
            {statementSlots.map(item => <button key={item.slot} type="button" className="rs-stmt-btn" aria-pressed={effectiveStmt === item.slot} onClick={() => selectStmt(item.slot)}>{item.label}</button>)}
          </div>}
    </div>}
    {stackEl}
  </div>
}
