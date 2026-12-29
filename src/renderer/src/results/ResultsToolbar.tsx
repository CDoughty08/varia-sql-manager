import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { commandDescriptor, type CommandId } from '../../../shared/commands/catalog'
import type { ViewSortMode } from '../../../shared/contracts'
import { focusOutput } from '../contributions/output-focus'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { useGridSetting, usePanelShown } from './useGridSetting'
import { useCommandEnabled } from '../core/useCommand'
import { observeResize, watchCovered, windows } from '../core/windows'
import { documentProvider } from '../documents'
import { useMenuTarget } from '../menus/useMenuTarget'
import { columnTitle } from '../grid/selection'
import { isDefaultColumnLayout } from '../grid/column-layout'
import { visibleColumnCount } from '../grid/hidden-columns'
import ColumnPickerPopover, { columnPickerRequests, type ColumnPickerRequest } from '../grid/ColumnPickerPopover'
import type { WhitespaceMode } from '../grid/whitespace'
import Icon from '../Icon'
import { useDisabledFocus, useFocusLost } from '../kit/focus-lost'
import { heldReason } from './operations'
import { entryOf, isSummaryActive, selectedEntry, type TabResults } from './ResultsService'
import { searchBoxKeyAction, searchCount, searchCountTitle, type SearchMode } from './search'
import { compactCount, formatCount } from './status'
import { useOutputStarting } from './use-running-look'

/** A tool's name: its command's, as the ⋯ menu, the grid's menu and the palette show it, without the ellipsis. */
const nameOf = (id: CommandId): string => commandDescriptor(id).title.replace(/…$/, '')
const names = {
  preview: nameOf('output.toggleCellPreview'), profile: nameOf('output.toggleColumnProfile'), rowSize: nameOf('output.toggleRowSize'), pivot: nameOf('output.pivot'),
  columns: nameOf('output.columnPicker'), compare: nameOf('output.compare'), tabs: nameOf('output.toggleResultsTabs')
} as const

interface Choice<T> { readonly mode: T; readonly label: string; readonly hint: string; readonly title: string; readonly command?: CommandId }

/** The White space choices, each the command that turns it on (and, when it is already on, off). */
const whitespaceChoices: readonly Choice<WhitespaceMode>[] = [
  { mode: 'none', label: 'Off', hint: 'Default', title: 'Show values as they are' },
  { mode: 'spaces', label: 'Spaces', hint: 'Show spaces & tabs', title: 'Show spaces (·) and tabs (→)', command: 'output.showSpaces' },
  { mode: 'all', label: 'All', hint: 'Also CR, LF, NBSP…', title: 'Also name line breaks (CR, LF) and invisible spaces (NBSP, ZWSP, BOM…)', command: 'output.showAllWhitespace' }
]
/** How sorted grids order text columns (queryResults.grid.sortText), the same way. */
const sortTextChoices: readonly Choice<ViewSortMode>[] = [
  { mode: 'value', label: 'Value', hint: 'Collation order (default)', title: 'Sort text as ORDER BY would, by the column\'s collation' },
  { mode: 'chars', label: 'Chars', hint: 'Character length', title: 'Sort text by its length in characters, spaces included', command: 'output.sortTextByChars' },
  { mode: 'bytes', label: 'Bytes', hint: 'Byte length (DATALENGTH)', title: 'Sort text and binary values by their length in bytes (DATALENGTH)', command: 'output.sortTextByBytes' }
]

/** What the search box searches: cell values (in the backend), column names, or both. */
const searchModes: readonly { readonly mode: SearchMode; readonly label: string; readonly title: string; readonly icon: 'search-cells' | 'search-columns' | 'table'; readonly placeholder: string; readonly ariaLabel: string }[] = [
  { mode: 'values', label: 'Cells', title: 'Cells: search cell values, comparing text by each column collation', icon: 'search-cells', placeholder: 'Search cells', ariaLabel: 'Search results' },
  { mode: 'columns', label: 'Columns', title: 'Columns: search column names only', icon: 'search-columns', placeholder: 'Search column names', ariaLabel: 'Search column names' },
  { mode: 'both', label: 'Both', title: 'Both: search column names and cell values', icon: 'table', placeholder: 'Search cells & columns', ariaLabel: 'Search cells and columns' }
]

/**
 * The search box: its text searches every grid of the run (ResultsSearchService), Enter and Shift+Enter step through the
 * matches, Escape clears it and, in an empty box, returns to the grid. It is its own Tab stop, so Left and Right stay with
 * its text. Its width does not depend on what is typed: the text gives way to the count and the clear button inside it.
 * While a re-run's first result is awaited (`waiting`) it is dimmed and read-only, not disabled, so it keeps the focus.
 */
function ResultsSearchBox({ tabId, disabled = false, waiting = false }: { tabId: string; disabled?: boolean; waiting?: boolean }) {
  const workbench = useWorkbench()
  const { resultsSearch } = workbench
  const search = useServiceSnapshot(resultsSearch)[tabId] ?? resultsSearch.of(tabId)
  const inputRef = useRef<HTMLInputElement>(null)
  const focus = search.focus
  // Find in Results (Ctrl+F in a grid) puts the focus here with the text selected, so typing replaces it; once, even when
  // the box is shown only after it (the Messages view), and not again each time the box is shown.
  useEffect(() => {
    if (!resultsSearch.takeFocus(tabId) || disabled) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [focus, resultsSearch, tabId])
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return
    const action = searchBoxKeyAction(event.nativeEvent, !!search.text)
    if (!action) return
    event.preventDefault()
    if (action === 'next' || action === 'previous') { resultsSearch.step(tabId, action === 'next' ? 1 : -1); return }
    event.stopPropagation()
    if (action === 'clear') { resultsSearch.clear(tabId); return }
    // Escape returns to the same result as F6, even if its grid is outside the mounted stack.
    focusOutput(workbench, tabId)
  }
  // The last count stays, dimmed, until the next one is known, so the box does not flicker at every key.
  const known = useRef('')
  const pending = !!search.text && (waiting || (search.status === 'searching' && search.total === 0))
  if (!pending) known.current = searchCount(search, compactCount)
  const count = pending ? known.current || (waiting ? '' : searchCount(search, compactCount)) : known.current
  const countTitle = pending ? (waiting ? undefined : 'Searching…') : searchCountTitle(search, searchCount(search, formatCount), formatCount)
  const off = disabled || waiting
  const modeSpec = searchModes.find(choice => choice.mode === search.mode) ?? searchModes[0]
  return <div className="search-field results-search" data-mode={search.mode} data-disabled={off || undefined}>
    <Icon name="search" className="results-search-icon" />
    {/* The field is at least as wide as its placeholder, drawn unseen beside the input (data-placeholder), so the whole
        placeholder shows in every font, and wide enough for a text, its count and the clear button; the toolbar folds its
        groups rather than narrow it, until none is left to fold. */}
    <span className="results-search-field" data-placeholder={modeSpec.placeholder}>
      <span className="results-search-entry">
        <input ref={inputRef} type="text" spellCheck={false} maxLength={1024} disabled={disabled} readOnly={waiting} aria-disabled={waiting || undefined} aria-label={modeSpec.ariaLabel} placeholder={modeSpec.placeholder}
          value={search.text} title={waiting ? 'Search once a result arrives' : disabled ? 'Select a result grid to search' : search.approximate ? 'Some long values were searched only as far as they were stored.' : undefined}
          onChange={event => resultsSearch.setText(tabId, event.target.value)} onKeyDown={keyDown} />
        {/* The count follows each keystroke and grid; the live region says only the settled count (TabSearch.announcement). */}
        <span className="results-search-count" data-pending={pending || undefined} title={countTitle}>{count}</span>
        {!off && search.text && <button type="button" className="icon-button search-field-clear" tabIndex={-1} aria-label="Clear search" title="Clear search (Escape)"
        onClick={() => { resultsSearch.clear(tabId); inputRef.current?.focus() }}><Icon name="close" /></button>}
      </span>
    </span>
    <span className="visually-hidden" role="status" aria-live="polite">{search.announcement}</span>
    <button type="button" className="results-search-nav" tabIndex={-1} aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={off || search.total === 0} onClick={() => resultsSearch.step(tabId, -1)}><Icon name="arrow-up" /></button>
    <button type="button" className="results-search-nav" tabIndex={-1} aria-label="Next match" title="Next match (Enter)" disabled={off || search.total === 0} onClick={() => resultsSearch.step(tabId, 1)}><Icon name="arrow-down" /></button>
    <span className="results-search-sep" aria-hidden="true" />
    <div className="results-segments" role="group" aria-label="Search in">
      {/* Icons only, as the Show toggles: the toolbar must still fit the output pane of a 1024 px window. */}
      {searchModes.map(choice => <button key={choice.mode} type="button" className="results-icon-toggle" tabIndex={-1} disabled={off} aria-label={choice.label} aria-pressed={choice.mode === search.mode} title={choice.title}
        onClick={() => { resultsSearch.setMode(tabId, choice.mode); inputRef.current?.focus() }}><Icon name={choice.icon} /></button>)}
    </div>
  </div>
}

/**
 * How the results toolbar gives way in a narrow pane, in order: Export All Results to Excel goes, then Tabs (both are in
 * the ⋯ menu, and Tabs is also in the Window menu), the
 * groups tighten (no icons beside them, the search box's magnifier and Previous and Next go: Enter, Shift+Enter and F3 still
 * step), then Transposed, Headers and Compare, then Sort text by, White space, and the Show group. The search field never
 * narrows past its placeholder until every group has folded, and the run summary keeps its outcome and rows until then, or
 * lends its rows' room to a tool's label (`lentRoom`); only then do they give up width. Headers, which comes and goes at a
 * click on Transposed, moves no tool up to it (`headersFit`). Search, Close Results
 * and ⋯ (which holds every tool) stay. The toolbar measures its own width, not the window's, so a pane docked beside the
 * editor or popped out into a window of its own folds as a narrow window does, whatever the fonts.
 */
export const toolbarFolds = ['export', 'layout', 'tight', 'view', 'sort', 'space', 'show'] as const
const tightFold = toolbarFolds.indexOf('tight') + 1
/** The least folding at which nothing overflows: `overflows` lays the toolbar out folded that far and says whether its
 *  groups still run past its edge. All of it, when even that does not fit. */
export function fitFold(overflows: (fold: number) => boolean, most: number = toolbarFolds.length): number {
  for (let fold = 0; fold < most; fold++) if (!overflows(fold)) return fold
  return most
}
/** The `data-fold` words for folding that far ('export layout tight'), which styles.css hides and tightens by. */
export const foldWords = (fold: number): string => toolbarFolds.slice(0, fold).join(' ')
/** Whether ⋯ is the toolbar's Tab stop: once folding that far hides White space, whose chosen button is the stop. */
export const moreIsTabStop = (fold: number): boolean => fold > toolbarFolds.indexOf('space')

/** Computes the `.results-more` button's roving `tabIndex`: `0` whenever folding hid White space OR no earlier visible,
 *  enabled toolbar button holds `tabIndex = 0` (preventing zero-tab-stop states on Summary / pure-DDL runs). */
export function resolveMoreTabIndex(toolbar: HTMLElement, fold: number): 0 | -1 {
  if (moreIsTabStop(fold)) return 0
  const more = toolbar.querySelector<HTMLButtonElement>('.results-more')
  const view = toolbar.ownerDocument.defaultView
  for (const button of toolbar.querySelectorAll<HTMLButtonElement>('button')) {
    if (button === more || button.disabled || button.tabIndex !== 0 || button.closest('.results-search')) continue
    const style = view?.getComputedStyle(button)
    if (style && (style.display === 'none' || style.visibility === 'hidden')) continue
    return -1
  }
  return 0
}

/** Sums visible widths plus their flex container's column gap for every element matching `selector`. */
function widthWithGap(element: HTMLElement, view: Window | null, selector: string): number {
  let sum = 0
  for (const node of element.querySelectorAll<HTMLElement>(selector)) {
    const width = node.getBoundingClientRect().width
    if (width <= 0) continue
    const gap = node.parentElement ? parseFloat(view?.getComputedStyle(node.parentElement).columnGap ?? '') || 0 : 0
    sum += width + gap
  }
  return sum
}

/** What shows in the output's toolbar only for a while. */
const passing = ':scope > .job-notice, .output-tools > [data-output-progress]'
const unseenWidth = (element: Element, view: Window | null, part: '::before' | '::after'): number => parseFloat(view?.getComputedStyle(element, part).width ?? '') || 0

/**
 * Horizontal space `.results-toolbar` can occupy in `head`. Because `.results-toolbar` has `flex-grow: 0` while
 * `.output-status` / `.output-spacer` has `flex: 1`, widening a folded toolbar sends the new space into those siblings;
 * including their `width - minWidth` slack lets `fit(false)` unfold immediately with 0 `scrollWidth` reads. The run
 * summary's flex basis is what the outcome and its rows need, so groups fold before they go. What comes and goes beside it
 * (Output progress, a copy's notice) takes that room, never the tools': its width counts as the summary's.
 */
export function availableWidth(head: HTMLElement, element: HTMLElement, view: Window | null, headDisplay: string): number {
  let avail = element.clientWidth
  if (headDisplay === 'grid' || headDisplay === 'inline-grid') return avail
  for (const child of head.children) {
    if (child === element) continue
    const style = view?.getComputedStyle(child)
    if (!style || style.display === 'none') continue
    if ((parseFloat(style.flexGrow) || 0) <= 0) continue
    const width = child.getBoundingClientRect().width || child.clientWidth
    // The run summary asks for its room (the text drawn unseen before and after it) even where it already has less, once
    // every group has folded: counted as room, the difference would unfold a group and fold it again.
    const room = style.flexBasis === 'max-content' ? unseenWidth(child, view, '::before') + unseenWidth(child, view, '::after') : 0
    if (room > 0) { avail += width - room + widthWithGap(head, view, passing); continue }
    const minWidth = parseFloat(style.minWidth) || 0
    if (width > minWidth) avail += width - minWidth
  }
  return avail
}

/** The least room a tool's label ever leaves the run summary: under it the summary shows only its icon (styles.css, the
 *  output-summary container). */
export const summaryKeeps = 92
/**
 * The room the run summary lends the tools' labels ('1 pinned', 'Spaces', 'Headers: Id'), so that choosing one folds no
 * tool and moves none before it: that of its rows. The outcome keeps the room of the longest usual one whatever it says now,
 * so a run that ends with errors cuts no word of it and folds nothing. Past that a label folds the toolbar as any other
 * width does.
 */
export function lentRoom(head: HTMLElement, view: Window | null, headDisplay: string): number {
  const status = headDisplay === 'grid' || headDisplay === 'inline-grid' ? null : head.querySelector(':scope > .run-status')
  if (!status) return 0
  const outcome = unseenWidth(status, view, '::before')
  return Math.max(0, outcome + unseenWidth(status, view, '::after') - Math.max(summaryKeeps, outcome))
}
/** Under this width Headers would not show its own name whole: it is left to ⋯ and the grid's menu. */
export const headersLeast = 88
/** The space before it in its group (.results-toolbar .results-segments). */
const headersGap = 2
/**
 * The folding, and Headers' width, once Headers joins a toolbar that without it folds to `fold`. Export and Tabs, which lie
 * after it, make way for it; past that it gets the room there is, or none. It never tightens the groups or folds more of
 * them: that would move or take away Transposed under the pointer that pressed it, and put another tool there.
 * `rooms` is what each folding up to `tight` leaves Headers, its gap taken off.
 */
export function headersFit(fold: number, rooms: readonly number[], width: number): { readonly fold: number; readonly width: number } {
  if (fold >= tightFold) return { fold, width: rooms[0] >= headersLeast ? Math.min(width, rooms[0]) : 0 }
  for (let at = fold; at < rooms.length; at++) if (rooms[at] >= width - 0.5) return { fold: at, width }
  const last = rooms.length - 1
  return rooms[last] >= headersLeast ? { fold: last, width: rooms[last] } : { fold, width: 0 }
}
/** What the shown labels of the tools matching `selector` add to them: a trigger's text beside its icon. */
export function labelWidth(element: HTMLElement, view: Window | null, selector: string): number {
  let sum = 0
  for (const tool of element.querySelectorAll<HTMLElement>(selector)) {
    const width = tool.getBoundingClientRect().width
    if (width <= 0) continue
    const label = tool.querySelector(':scope > span:last-child')
    const style = view?.getComputedStyle(tool)
    if (label) sum += label.getBoundingClientRect().width + (parseFloat(style?.columnGap ?? '') || 0) + Math.max(0, (parseFloat(style?.paddingRight ?? '') || 0) - (parseFloat(style?.paddingLeft ?? '') || 0))
  }
  return sum
}
const labelled = '.results-choice-trigger[data-active]'

/**
 * Folds the toolbar to its width (`fitFold`) whenever its container or toolbar content changes: the pane resized,
 * the status line or a job strip came or went, a font arrived, Headers appeared. Thresholds for normal (before
 * `tight`) and tight regimes are measured once per content change and cached across container resizes, observing
 * only the container (`head` and its direct children) to avoid `ResizeObserver` feedback loops and `aria-pressed` churn.
 */
function useToolbarFold(contentKey: string): (element: HTMLDivElement | null) => void {
  const toolbar = useRef<HTMLDivElement | null>(null)
  const remeasureRef = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    const element = toolbar.current, head = element?.parentElement
    if (!element || !head) return
    const view = head.ownerDocument.defaultView
    let normalNeeds: readonly [number, number, number] | undefined
    let normalOverflowing = false
    let tightNeeds: readonly [number, number, number, number] | undefined
    let tightOverflowing = false
    let tightGain = 0
    // The labels' part of those widths, by fold.
    let normalLabels = 0
    let tightLabels: readonly number[] = []
    // Headers whole, normal and tight, apart from those widths: the toolbar folds as it does without it.
    let normalHeaders = 0
    let tightHeaders = 0
    let lastFold = -1
    let lastHeadDisplay = ''
    let pendingFrame: number | undefined
    let pendingRemeasure = false
    const cancelPending = () => {
      if (pendingFrame === undefined) return
      view?.cancelAnimationFrame(pendingFrame)
      pendingFrame = undefined
      pendingRemeasure = false
    }
    const updateMoreStop = (fold: number) => {
      const more = element.querySelector<HTMLButtonElement>('.results-more')
      if (more) more.tabIndex = resolveMoreTabIndex(element, fold)
    }
    const drawHeaders = (width?: number) => {
      const headers = element.querySelector<HTMLElement>('.results-headers')
      if (!headers) return
      headers.style.display = width === 0 ? 'none' : ''
      headers.style.maxWidth = width ? width + 'px' : ''
    }
    /** Headers' own width, whole, leaving it out of the toolbar for the measures that follow. */
    const measureHeaders = () => {
      const headers = element.querySelector<HTMLElement>('.results-headers')
      if (!headers) return 0
      drawHeaders()
      const width = headers.getBoundingClientRect().width
      drawHeaders(0)
      return width
    }
    const fit = (remeasure = false) => {
      cancelPending()
      const prevFold = lastFold
      const headDisplay = view?.getComputedStyle(head).display ?? ''
      const modeChanged = lastHeadDisplay !== '' && headDisplay !== lastHeadDisplay
      lastHeadDisplay = headDisplay
      const forceMeasure = remeasure || modeChanged
      if (forceMeasure) {
        normalNeeds = undefined
        normalOverflowing = false
        tightNeeds = undefined
        tightOverflowing = false
        tightGain = 0
      }
      const lent = lentRoom(head, view, headDisplay)
      const normalNeed = (index: number) => normalNeeds![index] - Math.min(lent, normalLabels)
      const tightNeed = (index: number) => tightNeeds![index] - Math.min(lent, tightLabels[index])
      let avail = availableWidth(head, element, view, headDisplay)
      let availNormal = lastFold >= tightFold ? avail - tightGain : avail
      if (!normalNeeds || (normalNeeds[0] <= 0 && avail > 0) || (!normalOverflowing && availNormal < normalNeed(0) - 0.5)) {
        if (element.dataset.fold) element.dataset.fold = ''
        normalHeaders = measureHeaders()
        availNormal = availableWidth(head, element, view, headDisplay)
        const need0 = element.scrollWidth
        const need1 = Math.max(0, need0 - widthWithGap(element, view, '.results-export'))
        const need2 = Math.max(0, need1 - widthWithGap(element, view, '.results-layout'))
        normalNeeds = [need0, need1, need2]
        normalLabels = labelWidth(element, view, labelled)
        normalOverflowing = normalNeed(0) > availNormal + 0.5
        avail = availNormal
        lastFold = 0
      }
      let fold = fitFold(index => normalNeed(index) > availNormal + 0.5, tightFold)
      // What Headers could have at each folding up to 'tight', or at that one.
      let rooms = normalNeeds.map(need => availNormal + lent - need - headersGap)
      if (fold === tightFold) {
        let availTight = lastFold >= tightFold ? avail : availNormal + tightGain
        if (!tightNeeds || (!tightOverflowing && availTight < tightNeed(0) - 0.5)) {
          const tightWords = foldWords(tightFold)
          if (element.dataset.fold !== tightWords) element.dataset.fold = tightWords
          tightHeaders = measureHeaders()
          availTight = availableWidth(head, element, view, headDisplay)
          tightGain = Math.max(0, availTight - availNormal)
          const need3 = element.scrollWidth
          const need4 = Math.max(0, need3 - widthWithGap(element, view, '.results-transpose, .results-compare, .results-pin-baseline, .results-columns'))
          const need5 = Math.max(0, need4 - widthWithGap(element, view, '.results-sort'))
          const need6 = Math.max(0, need5 - widthWithGap(element, view, '.results-space'))
          tightNeeds = [need3, need4, need5, need6]
          const space = labelWidth(element, view, `.results-space${labelled}`), sort = labelWidth(element, view, `.results-sort${labelled}`)
          tightLabels = [labelWidth(element, view, labelled), space + sort, space, 0]
          tightOverflowing = tightNeed(0) > availTight + 0.5
          lastFold = tightFold
        }
        fold = fitFold(index => tightNeed(index) > availTight + 0.5, tightNeeds.length) + tightFold
        rooms = [availTight + lent - tightNeeds[0] - headersGap]
      }
      if (element.querySelector('.results-headers')) {
        const whole = fold >= tightFold ? tightHeaders : normalHeaders, placed = headersFit(fold, rooms, whole)
        fold = placed.fold
        drawHeaders(placed.width < whole ? placed.width : undefined)
      }
      const words = foldWords(fold)
      if (element.dataset.fold !== words) element.dataset.fold = words
      if (fold !== prevFold || forceMeasure) updateMoreStop(fold)
      lastFold = fold
    }
    const scheduleFit = (remeasure: boolean) => {
      pendingRemeasure ||= remeasure
      if (pendingFrame !== undefined) return
      if (!view?.requestAnimationFrame) {
        const next = pendingRemeasure
        pendingRemeasure = false
        fit(next)
        return
      }
      pendingFrame = view.requestAnimationFrame(() => {
        const next = pendingRemeasure
        pendingFrame = undefined
        pendingRemeasure = false
        fit(next)
      })
    }
    remeasureRef.current = () => scheduleFit(true)
    fit(true)
    let watched: { dispose(): void } | undefined
    const watch = () => {
      watched?.dispose()
      // Observe only the head and its direct children (including the toolbar container), never foldable children inside it.
      watched = observeResize([head, ...head.children], () => fit(false))
    }
    watch()
    const headObserver = view ? new view.MutationObserver(() => { watch(); scheduleFit(true) }) : undefined
    headObserver?.observe(head, { childList: true })
    // The run summary's room changes with a long outcome or row count, whatever width it already has.
    const roomObserver = view ? new view.MutationObserver(() => scheduleFit(false)) : undefined
    roomObserver?.observe(head, { subtree: true, attributeFilter: ['data-room', 'data-room-rows'] })
    // Ignore high-frequency text ticks (search match counts, polite live-region announcements) and aria-pressed toggles;
    // coalesce structural/width-changing mutations (Headers appearing, choice chips activating) onto one rAF.
    const isIgnoredTarget = (target: Node): boolean => {
      const el = target.nodeType === 1 ? target as Element : target.parentElement
      return !!el?.closest?.('.results-search-count, .visually-hidden, [role="status"]')
    }
    const toolbarObserver = view ? new view.MutationObserver(records => {
      const relevant = records.filter(record => !isIgnoredTarget(record.target))
      if (relevant.length === 0) return
      const disabledOnly = relevant.every(record => record.type === 'attributes' && record.attributeName === 'disabled')
      if (disabledOnly) { updateMoreStop(Math.max(0, lastFold)); return }
      scheduleFit(true)
    }) : undefined
    toolbarObserver?.observe(element, { childList: true, subtree: true, attributeFilter: ['data-active', 'disabled'] })
    const fonts = head.ownerDocument.fonts
    const onFonts = () => scheduleFit(true)
    fonts?.addEventListener?.('loadingdone', onFonts)
    return () => {
      remeasureRef.current = undefined
      cancelPending()
      fonts?.removeEventListener?.('loadingdone', onFonts)
      headObserver?.disconnect()
      roomObserver?.disconnect()
      toolbarObserver?.disconnect()
      watched?.dispose()
    }
  }, [])
  const mountedKey = useRef(contentKey)
  useLayoutEffect(() => {
    if (mountedKey.current === contentKey) return
    mountedKey.current = contentKey
    remeasureRef.current?.()
  }, [contentKey])
  return useCallback((element: HTMLDivElement | null) => { toolbar.current = element }, [])
}

const popoverMargin = 8

/**
 * Progressive-disclosure popover trigger for White space (¶) and Sort text by (📏): stays compact icon-only at default
 * (`Off` / `Value`) and expands into a tinted state chip with its active mode label when non-default. Opens a keyboard-
 * navigable `role="menu"` popover anchored below the button (in the button's own window for popouts), returning focus to
 * the trigger on Escape or selection.
 */
function ToolbarChoiceMenu<T extends string>({ tabId, label, icon, choices, current, defaultMode, first, foldClass, held = false, disabled = false, unavailable, open, onOpenChange, onChoose }: {
  readonly tabId: string
  readonly label: string
  readonly icon: 'whitespace' | 'symbol-ruler'
  readonly choices: readonly Choice<T>[]
  readonly current: T
  readonly defaultMode: T
  readonly first: boolean
  readonly foldClass: string
  readonly held?: boolean
  readonly disabled?: boolean
  /** Why it is disabled ("unavailable on Summary"). */
  readonly unavailable: string
  readonly open: boolean
  onOpenChange(open: boolean): void
  onChoose(mode: T): void
}) {
  const menuId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const focusOnOpen = useRef<'checked' | 'first' | 'last'>('checked')
  const [host, setHost] = useState<HTMLElement | undefined>()
  const [place, setPlace] = useState<CSSProperties | undefined>()
  const [activeIndex, setActiveIndex] = useState(0)

  const currentIndex = Math.max(0, choices.findIndex(choice => choice.mode === current))
  const activeChoice = choices[currentIndex] ?? choices[0]
  const nonDefault = current !== defaultMode

  useLayoutEffect(() => {
    if (!open) { setHost(undefined); setPlace(undefined); return }
    const trigger = triggerRef.current
    if (!trigger) return
    setHost(trigger.ownerDocument.body)
    const initial = focusOnOpen.current === 'first' ? 0 : focusOnOpen.current === 'last' ? choices.length - 1 : currentIndex
    setActiveIndex(initial)
  }, [open])

  const openChangeRef = useRef(onOpenChange)
  openChangeRef.current = onOpenChange

  // Position below the trigger (or above when space below is tighter), clamped to the window.
  useLayoutEffect(() => {
    if (!open || !host) return
    const trigger = triggerRef.current, menu = menuRef.current
    if (!trigger || !menu) return
    const update = () => {
      const view = trigger.ownerDocument.defaultView ?? window
      if (!trigger.isConnected || view.getComputedStyle(trigger).display === 'none') { openChangeRef.current(false); return }
      const rect = trigger.getBoundingClientRect()
      const menuWidth = Math.max(menu.offsetWidth, 172), menuHeight = menu.offsetHeight || menu.scrollHeight
      const maxLeft = Math.max(popoverMargin, view.innerWidth - menuWidth - popoverMargin)
      const left = Math.max(popoverMargin, Math.min(rect.left, maxLeft))
      const below = view.innerHeight - popoverMargin - (rect.bottom + 4)
      const above = rect.top - 4 - popoverMargin
      const next: CSSProperties = below >= menuHeight || below >= above
        ? { left, top: Math.max(popoverMargin, rect.bottom + 4) }
        : { left, bottom: Math.max(popoverMargin, view.innerHeight - (rect.top - 4)) }
      setPlace(prev => prev && prev.left === next.left && prev.top === next.top && prev.bottom === next.bottom ? prev : next)
    }
    update()
    const view = trigger.ownerDocument.defaultView
    view?.addEventListener('resize', update)
    return () => { view?.removeEventListener('resize', update) }
  }, [open, host])

  // Focus the initial menu item once the menu is placed: until then it is hidden, and a hidden item takes no focus.
  const placed = !!place
  useLayoutEffect(() => {
    if (!open || !host || !placed) return
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
    items?.[activeIndex]?.focus({ preventScroll: true })
  }, [open, host, placed, activeIndex])

  // Close on outside press, window blur, or adoption into another window.
  useEffect(() => {
    if (!open || !host) return
    const trigger = triggerRef.current
    if (!trigger) return
    const doc = trigger.ownerDocument, view = doc.defaultView
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && (menuRef.current?.contains(target) || trigger.contains(target))) return
      openChangeRef.current(false)
    }
    const onBlur = () => openChangeRef.current(false)
    const owner = trigger.closest('[data-output-owner]')
    owner?.addEventListener('varia-dismiss-output', onBlur)
    const adoption = windows.onDidAdopt(() => { if (trigger.ownerDocument.body !== host) openChangeRef.current(false) })
    const covered = watchCovered(trigger, onBlur)
    doc.addEventListener('pointerdown', onPointerDown, true)
    view?.addEventListener('blur', onBlur)
    return () => {
      owner?.removeEventListener('varia-dismiss-output', onBlur)
      doc.removeEventListener('pointerdown', onPointerDown, true)
      view?.removeEventListener('blur', onBlur)
      adoption.dispose()
      covered.dispose()
    }
  }, [open, host])

  const closeAndFocusTrigger = () => {
    onOpenChange(false)
    triggerRef.current?.focus({ preventScroll: true })
  }

  const pick = (mode: T) => {
    closeAndFocusTrigger()
    onChoose(mode)
  }

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      focusOnOpen.current = event.key === 'ArrowDown' ? 'first' : 'last'
      onOpenChange(true)
    }
  }

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeAndFocusTrigger()
      return
    }
    // From the button, Tab goes on to the control after it: the menu itself is at the end of the document.
    if (event.key === 'Tab') { closeAndFocusTrigger(); return }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const count = choices.length
    const next = event.key === 'ArrowDown' ? (activeIndex + 1) % count
      : event.key === 'ArrowUp' ? (activeIndex + count - 1) % count
      : event.key === 'Home' ? 0
      : event.key === 'End' ? count - 1 : -1
    if (next >= 0) {
      event.preventDefault()
      event.stopPropagation()
      setActiveIndex(next)
    }
  }

  const effectiveOpen = open && !disabled
  const triggerTitle = disabled
    ? `${label}: ${unavailable}`
    : held
      ? `${label}: ${activeChoice.label} — ${heldReason}`
      : `${label}: ${activeChoice.label} — ${activeChoice.title}`

  return <>
    <button ref={triggerRef} type="button" className={`results-choice-trigger ${foldClass}`} data-active={nonDefault ? 'true' : undefined}
      disabled={disabled} aria-label={`${label}: ${activeChoice.label}`} aria-haspopup="menu" aria-expanded={effectiveOpen} aria-controls={effectiveOpen ? menuId : undefined}
      aria-disabled={held || undefined} tabIndex={first && !disabled ? 0 : -1} title={triggerTitle}
      onKeyDown={onTriggerKeyDown}
      onClick={() => { if (disabled) return; focusOnOpen.current = 'checked'; onOpenChange(!open) }}>
      <Icon name={icon} />{nonDefault && <span>{activeChoice.label}</span>}
    </button>
    {effectiveOpen && host && createPortal(
      <div ref={menuRef} data-output-owner={tabId} id={menuId} className="results-choice-menu" role="menu" aria-label={label} style={place ?? { visibility: 'hidden' }} onKeyDown={onMenuKeyDown}>
        <div className="results-choice-head" aria-hidden="true">{label}</div>
        {choices.map((choice, index) => {
          const checked = choice.mode === current
          return <button key={choice.mode} type="button" role="menuitemradio" className="results-choice-item" aria-checked={checked}
            aria-disabled={held || undefined} tabIndex={index === activeIndex ? 0 : -1}
            title={held ? heldReason : choice.title}
            onMouseEnter={() => setActiveIndex(index)}
            onClick={() => pick(choice.mode)}>
            <span className="results-choice-text">
              <span className="results-choice-name">{choice.label}</span>
              <span className="results-choice-hint">{choice.hint}</span>
            </span>
            <span className="results-choice-check" aria-hidden="true">{checked && <Icon name="check" />}</span>
          </button>
        })}
      </div>,
      host
    )}
  </>
}

function toolEntry(tab: TabResults) {
  const entry = selectedEntry(tab)
  return entry ? { key: entry.key, result: entry.handle.key } : isSummaryActive(tab) ? null : undefined
}

/** The ⋯ at the toolbar's end: More results tools, every tool of the toolbar as a menu (`output.tools`), so whatever a narrow
 *  pane folded away is a click away, Results as Tabs among them. */
function MoreTools({ tabId, queryId }: { tabId: string; queryId?: string }) {
  const { menus, results, compare, documents } = useWorkbench()
  const button = useRef<HTMLButtonElement | null>(null)
  const register = useMenuTarget<HTMLButtonElement>(() => {
    const tab = results.getSnapshot()[tabId]
    if (!queryId || tab?.queryId !== queryId) return null
    const comparison = results.comparing.getSnapshot()[tabId], toggles = compare.toggles.getSnapshot()[tabId]
    // A query on several servers can return BigQuery results whichever engine its editor is on.
    const document = documents.get(tabId)
    const bigQuery = documentProvider(document) === 'bigquery' || !!document?.multiTargets?.some(target => target.provider === 'bigquery')
      || selectedEntry(tab)?.handle.getSnapshot().residence === 'remote'
    return {
      kind: 'resultsTools', tabId, bigQuery, queryId, entry: toolEntry(tab),
      state: {
        resultsGridTransposed: !!results.turned.getSnapshot()[tabId],
        resultsGridComparison: !!comparison, comparisonInputsOpen: !!comparison?.inputsOpen,
        comparisonExactText: !!toggles?.exact, comparisonOneRow: !!toggles?.oneRow,
        comparisonChangesOnly: !!toggles?.changesOnly, comparisonRowHasPartner: !!toggles?.partner
      }
    }
  })
  const ref = useCallback((element: HTMLButtonElement | null) => { button.current = element; register(element) }, [register])
  const menuFor = useServiceSnapshot(menus.menuFor)
  return <button type="button" ref={ref} className="results-icon-toggle results-more" data-panel-tools="" aria-label="More results tools" aria-haspopup="menu" aria-expanded={!!menuFor && menuFor === button.current}
    tabIndex={-1} title="More results tools: every tool of this toolbar, with those a narrow pane folds away"
    // Enter and Space click with no detail: the menu then opens as the keyboard opens menus, its first item active.
    onClick={event => { menus.openForElement(event.currentTarget, { keyboard: event.detail === 0 }) }}><Icon name="ellipsis" /></button>
}

/**
 * The results toolbar, in the Results panel's head beside its views: what it changes applies to every grid in the run. It
 * holds search, progressive-disclosure White space and Sort text by popovers, and the Column Profile, Row Size, Pivot Results,
 * Compare Results, Transposed, Results as Tabs, Close Results and ⋯ tools. The controls follow the ARIA toolbar pattern: one Tab stop, Left and Right
 * (Home, End) move between them; the search box is a Tab stop of its own.
 */
export default function ResultsToolbar({ tabId, onFocusLost }: { tabId: string; onFocusLost?: () => void }) {
  const { commands, results, pivot, compare } = useWorkbench()
  const [openMenu, setOpenMenu] = useState<'space' | 'sort' | null>(null)
  const [columnsOpen, setColumnsOpen] = useState<ColumnPickerRequest | null>(null)
  const columnsBtnRef = useRef<HTMLButtonElement>(null)
  const columnsPickerId = useId()
  // The addressed query can update while another query is active; the command hook also follows global busy state.
  const tab = useServiceSnapshot(results)[tabId]
  // Subscribe to column layout changes so the Columns chip updates live when pinned/hidden/reordered.
  useServiceSnapshot(results.columnLayouts)
  const closeArgs = { tabId, outputQueryId: tab?.queryId }
  const toolArgs = { ...closeArgs, outputEntry: tab && toolEntry(tab) }
  const canClose = useCommandEnabled('output.closeResults', closeArgs)
  const canExportExcel = useCommandEnabled('output.exportAllExcel', closeArgs)
  const canSaveBqTable = useCommandEnabled('bigquery.saveResultsToTable', toolArgs)
  const excelStatus = results.canExportAllExcel(tabId)
  const exportExcelTitle = excelStatus.ok
    ? `Export all in-memory results to Excel (.xlsx)…${excelStatus.windowed > 0 ? ` (${excelStatus.windowed} windowed BigQuery ${excelStatus.windowed === 1 ? 'result' : 'results'} skipped)` : ''}`
    : excelStatus.reason
  const canPivot = useCommandEnabled('output.pivot', toolArgs)
  const canTranspose = useCommandEnabled('output.transpose', toolArgs)
  const pivotOpen = !!useServiceSnapshot(pivot).tabs[tabId]?.open
  const pivotShown = usePanelShown(tabId, 'pivot', pivotOpen)
  const canCompare = useCommandEnabled('output.compare', toolArgs)
  const canPinBaseline = useCommandEnabled('output.pinBaseline', toolArgs)
  const compareOpen = useServiceSelector(compare, state => !!state.pickers[tabId])
  const pinOpen = useServiceSelector(compare, state => state.pinPicker?.tabId === tabId)
  const pinnedCount = useServiceSelector(compare, state => state.baselines.length)
  // The grid the toolbar's commands act on (the one that last had the focus), while it is drawn transposed: the button is
  // pressed, and Headers beside it names the column that heads the drawn columns.
  const turned = useServiceSnapshot(results.turned)[tabId]
  const headerColumn = turned?.headerColumn === undefined ? undefined : entryOf(tab?.sets, turned.entry)?.descriptor.columns[turned.headerColumn]
  const headers = headerColumn ? columnTitle(headerColumn.name) : 'Row number'
  const whitespace = useGridSetting(tabId, 'whitespace'), sortText = useGridSetting(tabId, 'sortText')
  // Only mark the control busy once a sort or filter in this query has been visible long enough.
  const sortHeld = useSyncExternalStore(results.operations.subscribe, () => results.operations.anyBuilding(tabId, true))
  const cellPreview = usePanelShown(tabId, 'preview', useGridSetting(tabId, 'cellPreview')), profile = usePanelShown(tabId, 'profile', useGridSetting(tabId, 'columnProfile')), rowSize = useGridSetting(tabId, 'rowSize')
  const tabs = useGridSetting(tabId, 'layout') === 'tabs'
  // Grid-only controls disable while Summary is active (or on pure-DDL/DML runs with 0 result sets).
  const gridDisabled = !tab || tab.sets.length === 0 || (tabs && isSummaryActive(tab))
  // A re-run keeps the toolbar in place, disabled, until its first result arrives.
  const waiting = !!tab?.heldViews && tab.sets.length === 0
  const starting = useOutputStarting(tabId)
  const unavailable = waiting ? 'available once a result arrives' : 'unavailable on Summary'
  // Saving to a table waits for the run's end, so its button keeps its place, disabled, while the query runs again.
  const couldSaveBqTable = useRef(false)
  if (tab?.status !== 'running') couldSaveBqTable.current = canSaveBqTable
  const activeEntry = !gridDisabled ? selectedEntry(tab) : undefined
  const activeRemote = activeEntry?.handle.getSnapshot().residence === 'remote'
  const activeTotalCols = activeEntry ? visibleColumnCount(activeEntry.descriptor) : 0
  const activeColLayout = activeEntry ? results.columnLayout(tabId, activeEntry.key) : undefined
  const columnsDisabled = gridDisabled || !!turned || !activeEntry || activeTotalCols === 0
  // Its label stays while a transposed grid disables it, so turning a grid moves no tool.
  const columnsModified = !gridDisabled && !!activeColLayout && !isDefaultColumnLayout(activeColLayout, activeTotalCols)
  const activeHiddenCount = columnsModified && activeColLayout ? activeColLayout.hidden.length : 0
  const activePinnedCount = columnsModified && activeColLayout ? activeColLayout.pinned.length : 0
  const activeVisibleCount = Math.max(0, activeTotalCols - activeHiddenCount)
  const columnsBadge = columnsModified
    ? (activeHiddenCount > 0 ? `${activeVisibleCount}/${activeTotalCols}` : activePinnedCount > 0 ? `${activePinnedCount} pinned` : 'Reordered')
    : ''
  const columnsAriaLabel = columnsModified
    ? `${names.columns} (${activeVisibleCount}/${activeTotalCols}${activePinnedCount > 0 ? `, ${activePinnedCount} pinned` : ''})`
    : names.columns
  const pickerEntry = columnsOpen?.tabId === tabId && columnsOpen.current() ? entryOf(tab?.sets, columnsOpen.entry) : undefined
  const pickerValid = !!pickerEntry && !gridDisabled && visibleColumnCount(pickerEntry.descriptor) > 0
  useEffect(() => { if (gridDisabled && openMenu !== null) setOpenMenu(null) }, [gridDisabled, openMenu])
  useEffect(() => { if (columnsOpen !== null && !pickerValid) setColumnsOpen(null) }, [columnsOpen, pickerValid])
  // Open the Columns popover when triggered via Command Palette, header context menu, or More results tools.
  useEffect(() => {
    const consume = () => {
      const req = columnPickerRequests.take(tabId)
      if (!req) return
      setOpenMenu(null)
      setColumnsOpen(req)
    }
    consume()
    const sub = columnPickerRequests.subscribe(id => { if (id === tabId) consume() })
    return () => sub.dispose()
  }, [tabId])
  const pickerEntryKey = pickerValid && pickerEntry ? pickerEntry.key : undefined
  const pickerDescriptor = pickerValid && pickerEntry ? pickerEntry.descriptor : undefined
  const pickerCols = useMemo(
    () => pickerDescriptor ? pickerDescriptor.columns.slice(0, visibleColumnCount(pickerDescriptor)) : undefined,
    [pickerDescriptor]
  )
  const pickerLayout = pickerEntryKey ? results.columnLayout(tabId, pickerEntryKey) : undefined
  const pickerGridState = pickerEntryKey ? results.gridState(tabId, pickerEntryKey) : undefined
  const pickerMetrics = pickerEntryKey ? results.pinMetrics(tabId, pickerEntryKey) : undefined
  // A command may have originated in another window. Always anchor to this toolbar, even when Columns folded.
  const trigger = pickerValid ? columnsBtnRef.current : null
  const pickerAnchor = trigger?.closest('[data-fold~="view"], [data-fold~="show"]')
    ? trigger.closest('.results-toolbar')?.querySelector<HTMLButtonElement>('.results-more') ?? trigger : trigger
  const pickerCurrent = columnsOpen?.current
  const onPickerToggleVisible = useCallback((col: number) => { if (pickerEntryKey && pickerCurrent?.()) results.toggleColumnVisibility(tabId, pickerEntryKey, col) }, [results, tabId, pickerEntryKey, pickerCurrent])
  const onPickerTogglePin = useCallback((col: number) => pickerEntryKey && pickerCurrent?.() ? results.togglePinColumn(tabId, pickerEntryKey, col) : undefined, [results, tabId, pickerEntryKey, pickerCurrent])
  const onPickerMove = useCallback((col: number, dir: -1 | 1) => { if (pickerEntryKey && pickerCurrent?.()) results.moveColumn(tabId, pickerEntryKey, col, dir) }, [results, tabId, pickerEntryKey, pickerCurrent])
  const onPickerJump = useCallback((col: number) => { if (pickerEntryKey && pickerCurrent?.()) results.jumpToColumn(tabId, pickerEntryKey, col) }, [results, tabId, pickerEntryKey, pickerCurrent])
  const onPickerShowAll = useCallback(() => { if (pickerEntryKey && pickerCurrent?.()) results.showAllColumns(tabId, pickerEntryKey) }, [results, tabId, pickerEntryKey, pickerCurrent])
  const onPickerUnpinAll = useCallback(() => { if (pickerEntryKey && pickerCurrent?.()) results.unpinAllColumns(tabId, pickerEntryKey) }, [results, tabId, pickerEntryKey, pickerCurrent])
  const onPickerResetOrder = useCallback(() => { if (pickerEntryKey && pickerCurrent?.()) results.resetColumnOrder(tabId, pickerEntryKey) }, [results, tabId, pickerEntryKey, pickerCurrent])
  const onPickerClose = useCallback((restoreFocus?: boolean) => {
    setColumnsOpen(null)
    if (restoreFocus && pickerCurrent?.()) pickerAnchor?.focus({ preventScroll: true })
  }, [pickerAnchor, pickerCurrent])
  // Off (or Value) runs the command of the choice that is on, which turns it off.
  const choose = <T,>(choices: readonly Choice<T>[], current: T, mode: T) => {
    if (mode === current) return
    const command = choices.find(choice => choice.mode === mode)?.command ?? choices.find(choice => choice.mode === current)?.command
    if (command) void commands.execute(command, closeArgs, 'toolbar')
  }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    // Ignore events bubbled from portaled choice popovers.
    if (!event.currentTarget.contains(event.target as Node)) return
    // Only shown buttons: a narrow window hides some (styles.css).
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter(item => item.getClientRects().length > 0), at = items.indexOf(event.target as HTMLButtonElement)
    if (at < 0) return
    const next = event.key === 'ArrowRight' ? (at + 1) % items.length : event.key === 'ArrowLeft' ? (at + items.length - 1) % items.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : -1
    if (next < 0) return
    event.preventDefault()
    items[next].focus()
  }
  const fold = useToolbarFold(`${whitespace}|${sortText}|${turned ? headers : ''}|${columnsBadge}|${pinnedCount}`)
  const box = useFocusLost<HTMLDivElement>(onFocusLost)
  const mounted = useCallback((element: HTMLDivElement | null) => { box.current = element; fold(element) }, [box, fold])
  // More results tools is never disabled or folded away. The toolbar may be gone by the time the user is back in the window.
  const keepFocus = useDisabledFocus(waiting, () => {
    const more = box.current?.querySelector<HTMLButtonElement>('.results-more')
    if (more) more.focus({ preventScroll: true })
    else onFocusLost?.()
  })
  return <div ref={mounted} className="results-toolbar" role="toolbar" aria-label="Results tools" data-run-starting={starting ? '' : undefined} onKeyDown={keyDown} {...keepFocus}>
    <ResultsSearchBox tabId={tabId} disabled={gridDisabled && !waiting} waiting={waiting} />
    <ToolbarChoiceMenu tabId={tabId} label="White space" icon="whitespace" choices={whitespaceChoices} current={whitespace} defaultMode="none" first foldClass="results-space" disabled={gridDisabled} unavailable={unavailable}
      open={openMenu === 'space'} onOpenChange={next => setOpenMenu(next ? 'space' : null)} onChoose={mode => choose(whitespaceChoices, whitespace, mode)} />
    <ToolbarChoiceMenu tabId={tabId} label="Sort text by" icon="symbol-ruler" choices={sortTextChoices} current={sortText} defaultMode="value" first={false} foldClass="results-sort" held={sortHeld} disabled={gridDisabled} unavailable={unavailable}
      open={openMenu === 'sort'} onOpenChange={next => setOpenMenu(next ? 'sort' : null)} onChoose={mode => choose(sortTextChoices, sortText, mode)} />
    <span className="results-divider results-show" aria-hidden="true" />
    {/* Icons only, so the toolbar folds as little as it can in a narrow pane (the Show group folds last). */}
    <div className="results-segments results-show" role="group" aria-label="Show">
      <button type="button" className="results-icon-toggle" aria-label={names.preview} data-panel-toggle="preview" aria-pressed={cellPreview} tabIndex={-1} disabled={gridDisabled}
        title={gridDisabled ? `${names.preview}: ${unavailable}` : `${names.preview}: inspect full strings, JSON, XML, structs and arrays in a read-only Monaco editor`}
        onClick={() => void commands.execute('output.toggleCellPreview', closeArgs, 'toolbar')}><Icon name="eye" /></button>
      <button type="button" className="results-icon-toggle" aria-label={names.profile} data-panel-toggle="profile" aria-pressed={profile} tabIndex={-1} disabled={gridDisabled}
        title={gridDisabled ? `${names.profile}: ${unavailable}` : `${names.profile}: NULLs, distinct values, lowest and highest, lengths and a histogram for each column`}
        onClick={() => void commands.execute('output.toggleColumnProfile', closeArgs, 'toolbar')}><Icon name="graph" /></button>
      <button type="button" className="results-icon-toggle" aria-label={names.rowSize} aria-pressed={rowSize} tabIndex={-1} disabled={gridDisabled}
        title={gridDisabled ? `${names.rowSize}: ${unavailable}` : `${names.rowSize}: a bar behind each row number; hover it for the exact bytes`}
        onClick={() => void commands.execute('output.toggleRowSize', closeArgs, 'toolbar')}><Icon name="list-flat" /></button>
      <button type="button" className="results-icon-toggle" aria-label={names.pivot} data-panel-toggle="pivot" aria-pressed={pivotShown} tabIndex={-1} disabled={gridDisabled || (!pivotOpen && !canPivot)}
        title={gridDisabled ? `${names.pivot}: ${unavailable}` : `${names.pivot}: group the focused grid's rows by columns and summarize them (count, sum, average, min, max) as a new result`}
        onClick={() => {
          if (pivotShown) pivot.close(tabId)
          else if (pivotOpen && tab) results.panelRequests.emit({ tabId, queryId: tab.queryId, panel: 'pivot' })
          else void commands.execute('output.pivot', toolArgs, 'toolbar')
        }}><Icon name="pivot" /></button>
      <button type="button" ref={columnsBtnRef} className="results-choice-trigger results-columns" data-active={columnsModified ? 'true' : undefined}
        aria-label={columnsAriaLabel} aria-haspopup="dialog" aria-expanded={pickerValid} aria-controls={pickerValid ? columnsPickerId : undefined}
        tabIndex={-1} disabled={columnsDisabled}
        title={columnsDisabled ? (turned ? `${names.columns}: unavailable while transposed` : `${names.columns}: ${unavailable}`) : `${columnsAriaLabel}: pin, hide, reorder or jump to columns`}
        onClick={() => {
          if (columnsDisabled || !activeEntry) return
          if (pickerValid) { setColumnsOpen(null); return }
          setOpenMenu(null)
          void commands.execute('output.columnPicker', toolArgs, 'toolbar')
        }}>
        <Icon name="choose-columns" />{columnsBadge && <span>{columnsBadge}</span>}
      </button>
      <button type="button" className="results-icon-toggle results-compare" aria-label={names.compare} aria-haspopup="dialog" aria-expanded={compareOpen} tabIndex={-1} disabled={!compareOpen && !canCompare}
        title={activeRemote ? `${names.compare}: Load result into memory first (windowed BigQuery result)` : `${names.compare}: compare the focused grid's result with another result, a pinned baseline, or an open result in another tab`}
        onClick={event => { if (compareOpen) compare.close(tabId); else void commands.execute('output.compare', { ...toolArgs, anchor: event.currentTarget }, 'toolbar') }}><Icon name="git-compare" /></button>
      <button type="button" className="results-choice-trigger results-pin-baseline" data-active={pinnedCount > 0 ? 'true' : undefined}
        aria-label={pinnedCount > 0 ? `Pin as Baseline (${pinnedCount} pinned)` : 'Pin as Baseline'} aria-haspopup="dialog" aria-expanded={pinOpen}
        tabIndex={-1} disabled={!pinOpen && !canPinBaseline}
        title={activeRemote ? 'Pin as Baseline: Load result into memory first (windowed BigQuery result)' : `Pin as Baseline…: keep an immutable snapshot for cross-tab comparison${pinnedCount > 0 ? ` (${pinnedCount} pinned)` : ''}`}
        onClick={event => { if (pinOpen) compare.closePinPicker(); else void commands.execute('output.pinBaseline', { ...toolArgs, anchor: event.currentTarget }, 'toolbar') }}>
        <Icon name="pin" />{pinnedCount > 0 && <span>{pinnedCount}</span>}
      </button>
      <button type="button" className="results-icon-toggle results-transpose" aria-label="Transposed" aria-pressed={!!turned} tabIndex={-1} disabled={gridDisabled || !canTranspose}
        title={gridDisabled ? `Transposed: ${unavailable}` : "Transposed: draw the focused grid's columns as rows and its rows as columns. Nothing is copied; the grid follows its sort and filters"}
        onClick={() => void commands.execute('output.transpose', toolArgs, 'toolbar')}><Icon name="transpose" /></button>
      {turned && <button type="button" className="results-transpose results-headers" aria-haspopup="listbox" tabIndex={-1} disabled={gridDisabled || !canTranspose}
        title={gridDisabled ? `Headers: ${unavailable}` : `Using Column as Headers: the drawn columns are headed by ${headerColumn ? `the values of ${headers}` : 'row numbers'}. Choose another column`}
        onClick={event => void commands.execute('output.transposeChooseHeaders', { ...toolArgs, anchor: event.currentTarget }, 'toolbar')}><span>Headers: {headers}</span><Icon name="chevron-down" /></button>}
    </div>
    <span className="results-divider results-show" aria-hidden="true" />
    <div className="results-segments" role="group" aria-label="Results">
      {(canSaveBqTable || tab?.status === 'running' && couldSaveBqTable.current) && <button type="button" className="results-icon-toggle results-export" aria-label="Save Results to BigQuery Table" tabIndex={-1} disabled={!canSaveBqTable}
        title="Save Results to BigQuery Table… (free, no query runs)" onClick={() => void commands.execute('bigquery.saveResultsToTable', toolArgs, 'toolbar')}><Icon name="save-as" /></button>}
      <button type="button" className="results-icon-toggle results-export" aria-label="Export All Results to Excel" tabIndex={-1} disabled={!canExportExcel}
        title={exportExcelTitle} onClick={() => void commands.execute('output.exportAllExcel', closeArgs, 'toolbar')}><Icon name="export" /></button>
      <button type="button" className="results-icon-toggle results-layout" aria-label={names.tabs} aria-pressed={tabs} tabIndex={-1}
        title={`${names.tabs}: show one result at a time, under a row of tabs, with its Table and Pivot as view tabs; off, every result is stacked`}
        onClick={() => void commands.execute('output.toggleResultsTabs', closeArgs, 'toolbar')}><Icon name="window" /></button>
      <button type="button" className="results-icon-toggle" aria-label="Close Results" tabIndex={-1} disabled={!canClose}
        title="Close Results: close all results for this query to free memory; keep Messages" onClick={() => void commands.execute('output.closeResults', closeArgs, 'toolbar')}><Icon name="clear-all" /></button>
      <MoreTools tabId={tabId} queryId={tab?.queryId} />
    </div>
    {pickerEntry && pickerCols && pickerLayout && (
      <ColumnPickerPopover
        id={columnsPickerId}
        tabId={tabId}
        canFocus={columnsOpen?.canFocus}
        columns={pickerCols}
        layout={pickerLayout}
        widths={pickerGridState?.widths}
        viewportWidth={pickerMetrics?.viewportWidth}
        rowHeader={pickerMetrics?.rowHeader}
        anchor={pickerAnchor}
        onToggleVisible={onPickerToggleVisible}
        onTogglePin={onPickerTogglePin}
        onMove={onPickerMove}
        onJump={onPickerJump}
        onShowAll={onPickerShowAll}
        onUnpinAll={onPickerUnpinAll}
        onResetOrder={onPickerResetOrder}
        onClose={onPickerClose}
      />
    )}
  </div>
}
