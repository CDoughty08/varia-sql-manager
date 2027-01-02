import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { focusGuard, focusOutput } from '../contributions/output-focus'
import { focusWindowOf, waitingQueryOf } from '../core/focus'
import { SnapshotStore } from '../core/store'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import SearchField from '../kit/SearchField'
import { observeResize, watchCovered, windows } from '../core/windows'
import { trapFocus } from '../trap-focus'
import type { UnpairedColumn } from './compare-pairing'
import { isCrossEnginePair, maxPinnedBaselines, type CompareAnchor, type ComparePicker, type CompareSide, type PinBaselinePicker } from './CompareService'
import { comparedNames, comparisonName, distinctName, entryName, entryOf, entrySecondary, numberedName, targetOfEntry, type ResultSetEntry, type TabResults } from './ResultsService'
import { formatBytes, formatCount, resultRows } from './status'

const nameOf = (column: UnpairedColumn) => column.name || '(No column name)'
const width = 380
/** The pairing rule, said where a column was left out (the ⓘ beside "Not compared"). */
export const pairingRule = 'Columns pair by name, ignoring case, and by both holding text or both binary data; a repeated name pairs in order. There is no manual mapping.'

interface Box { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }
export interface PopoverPlace { readonly left: number; readonly top?: number; readonly bottom?: number; readonly maxHeight: number }
const margin = 8

/** What the popover is drawn beside: the toolbar's button while it shows, else the Table's grid, else the results;
 *  with the results' own box (`area`), which a grid scrolled partly out of view is cut to. */
function anchorOf(home: HTMLElement, anchor: CompareAnchor, tabId: string, key: string, toolbarSelector = '.results-compare'): { readonly rect: Box; readonly area?: Box; readonly button?: HTMLElement } {
  const pane = home.closest<HTMLElement>('[data-output-owner]') ?? home.parentElement ?? home
  const button = anchor === 'toolbar' ? pane.querySelector<HTMLElement>(toolbarSelector) : null
  const rect = button?.getBoundingClientRect()
  if (button && rect && rect.width > 0) return { rect, button }
  const area = (home.parentElement ?? pane).getBoundingClientRect()
  const grid = pane.querySelector<HTMLElement>(`[data-result-grid][data-tab-id="${CSS.escape(tabId)}"][data-result-entry="${CSS.escape(key)}"]`)
  return { rect: grid?.getBoundingClientRect() ?? area, area }
}

/**
 * Where the popover goes in a window of `width` × `height`: under the toolbar's button (`trigger`), else at the top right
 * of the grid's part in view (the grid cut to `area`, or the area when the grid is out of view); above the anchor when
 * there is more room there than below and the card (`wanted` tall) does not fit below. Always inside the window: it slides
 * up rather than run off the bottom, and scrolls inside when even the window is too short.
 */
export function placePopover(o: { readonly anchor: Box; readonly area?: Box; readonly trigger: boolean; readonly width: number; readonly height: number; readonly cardWidth: number; readonly wanted: number }): PopoverPlace {
  let a = o.anchor
  if (!o.trigger && o.area) {
    const cut = { left: Math.max(a.left, o.area.left), top: Math.max(a.top, o.area.top), right: Math.min(a.right, o.area.right), bottom: Math.min(a.bottom, o.area.bottom) }
    a = cut.right > cut.left && cut.bottom > cut.top ? cut : o.area
  }
  const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high))
  const left = clamp((o.trigger ? a.right : a.right - 12) - o.cardWidth, margin, Math.max(margin, o.width - o.cardWidth - margin))
  const floor = o.height - margin, need = Math.min(o.wanted, o.height - 2 * margin)
  const top = clamp(o.trigger ? a.bottom + 4 : a.top + 4, margin, floor)
  const edge = clamp(o.trigger ? a.top - 4 : a.bottom - 4, margin, floor)
  const below = floor - top, above = edge - margin
  if (below >= need || below >= above) {
    const slid = Math.max(margin, Math.min(top, floor - need))
    return { left, top: slid, maxHeight: floor - slid }
  }
  return { left, bottom: o.height - edge, maxHeight: above }
}

/** The card's height with all its content shown: its height less the body's visible part plus all of the body's content,
 *  as the body scrolls (and the card is capped) once placed. */
function naturalHeight(form: HTMLElement): number {
  const body = form.querySelector<HTMLElement>('.compare-body')
  return body ? form.offsetHeight - body.clientHeight + body.scrollHeight : form.scrollHeight
}

/** Why a column is not compared, naming each result: only one has it, its name repeats in its own result (the other's
 *  column of that name already paired, whatever the types), or the other's holds another kind of value (text and binary). */
function unpairedWhy(column: UnpairedColumn, own: CompareSide, other: CompareSide, sets: readonly ResultSetEntry[]): string {
  // Each result by its name, with its number when another result of the run shares it, so the sentence says which one.
  const [ownName, otherName] = own.kind === 'sameTab' && other.kind === 'sameTab'
    ? comparedNames(own.entry, other.entry, sets)
    : [own.name, other.name]
  if (column.otherType === undefined) return `only in ${ownName}`
  if (column.repeat) return `a second column of this name in ${ownName}`
  return `${column.dataType} in ${ownName}, ${column.otherType} in ${otherName}`
}

/** Fallback store for isolated tests that mount ComparePopover without a resultMemory service. */
const emptyResultMemory = new SnapshotStore<undefined>(undefined)

/** Both cards follow their anchor as the owning window resizes or a results stack scrolls. */
function usePopoverMeasure(home: RefObject<HTMLElement | null>, host: HTMLElement | undefined, measure: () => void) {
  const latest = useRef(measure)
  useLayoutEffect(() => { latest.current = measure; measure() })
  useLayoutEffect(() => {
    if (!host) return
    const doc = host.ownerDocument, view = doc.defaultView
    const again = () => latest.current()
    // Resizing a group can fold or restore the toolbar buttons after the window resize event.
    const pane = home.current?.closest('[data-output-owner]')
    const watch = pane && observeResize([pane, ...pane.querySelectorAll('.results-pin-baseline, .results-compare')], again)
    view?.addEventListener('resize', again)
    doc.addEventListener('scroll', again, true)
    return () => { watch?.dispose(); view?.removeEventListener('resize', again); doc.removeEventListener('scroll', again, true) }
  }, [home, host])
}

/** Floating zero-shift `.state-chip-popover` for pinning a result Table as a Baseline with an editable label. */
function PinBaselinePopover({ tabId, tab, picker }: { tabId: string; tab: TabResults; picker: PinBaselinePicker }) {
  const workbench = useWorkbench()
  const { compare } = workbench
  const state = useServiceSnapshot(compare)
  const home = useRef<HTMLSpanElement>(null), card = useRef<HTMLFormElement>(null), input = useRef<HTMLInputElement>(null)
  const [host, setHost] = useState<HTMLElement | undefined>()
  const [place, setPlace] = useState<CSSProperties | undefined>()
  const [label, setLabel] = useState(picker.defaultLabel)
  const [pinning, setPinning] = useState(false)
  const [error, setError] = useState<string | undefined>()
  useLayoutEffect(() => { setHost(home.current?.ownerDocument.body) }, [])
  const entry = entryOf(tab.sets, picker.entryKey)
  usePopoverMeasure(home, host, () => {
    const element = home.current, form = card.current
    if (!element || !host) return
    const view = element.ownerDocument.defaultView ?? window
    const { rect, area, button: trigger } = anchorOf(element, picker.anchor, tabId, picker.entryKey, '.results-pin-baseline')
    const next: CSSProperties = { ...placePopover({ anchor: rect, ...area ? { area } : {}, trigger: !!trigger, width: view.innerWidth, height: view.innerHeight, cardWidth: Math.min(340, view.innerWidth - 2 * margin), wanted: form ? form.scrollHeight : 180 }) }
    setPlace(current => current && JSON.stringify(current) === JSON.stringify(next) ? current : next)
  })
  useLayoutEffect(() => {
    if (!place) return
    focusWindowOf(input.current)
    input.current?.focus({ preventScroll: true })
    input.current?.select()
  }, [!!place])
  useEffect(() => {
    const element = home.current
    if (!element) return
    const doc = element.ownerDocument, view = doc.defaultView
    const press = (event: PointerEvent) => {
      const at = event.target as Element | null
      if (card.current?.contains(at)) return
      if (at?.closest('.results-pin-baseline') && element.closest('[data-output-owner]')?.contains(at)) return
      // Set aside while its query's BigQuery cost prompt asks: a press anywhere (answering it, or other work meanwhile) keeps
      // it, to come back as it was (QueryCostPrompt).
      if (waitingQueryOf(element) || at?.closest('.document-prompt-layer')?.parentElement?.contains(element)) return
      compare.closePinPicker(picker)
    }
    const blur = () => { if (!waitingQueryOf(element)) compare.closePinPicker(picker) }
    doc.addEventListener('pointerdown', press, true)
    view?.addEventListener('blur', blur)
    return () => { doc.removeEventListener('pointerdown', press, true); view?.removeEventListener('blur', blur) }
  }, [compare, picker])
  useEffect(() => {
    if (!host) return
    const adoption = windows.onDidAdopt(() => { if (home.current?.ownerDocument.body !== host) compare.closePinPicker(picker) })
    const covered = watchCovered(home.current, () => compare.closePinPicker(picker))
    return () => { adoption.dispose(); covered.dispose() }
  }, [compare, host, picker])

  const leave = (event: FocusEvent<HTMLFormElement>) => {
    const to = event.relatedTarget as Element | null
    // Nor its query's cost prompt taking the focus as it sets this aside.
    // Another dialog (the palette) gives focus back; another query's cost prompt, which stays, does not.
    if (!to || event.currentTarget.contains(to) || to.closest('[role="dialog"]') && !to.closest('.document-prompt-layer') || waitingQueryOf(home.current)) return
    if (to.closest('.results-pin-baseline') && home.current?.closest('[data-output-owner]')?.contains(to)) return
    compare.closePinPicker(picker)
  }

  const restoreAnchorFocus = (owner: Document | undefined, trigger: HTMLElement | undefined) => {
    if (trigger?.isConnected && !(trigger as HTMLButtonElement).disabled && compare.canPinBaseline(tabId, picker.entryKey).ok) {
      trigger.focus()
      if (owner?.activeElement === trigger) return
    }
    if (workbench.output) focusOutput(workbench, tabId, { entry: picker.entryKey })
  }

  const dismiss = () => {
    if (compare.getSnapshot().pinPicker !== picker) return
    const element = home.current
    const trigger = element && workbench.output.onScreen(tabId, 'results')
      ? anchorOf(element, picker.anchor, tabId, picker.entryKey, '.results-pin-baseline').button : undefined
    compare.closePinPicker(picker)
    restoreAnchorFocus(element?.ownerDocument, trigger)
  }

  const submit = async () => {
    if (pinning) return
    const trimmed = label.trim()
    if (!trimmed) { setError('Enter a name for this baseline.'); return }
    setPinning(true)
    setError(undefined)
    const outcome = await compare.pinBaseline(tabId, picker.entryKey, trimmed)
    if (compare.getSnapshot().pinPicker !== picker || !home.current?.isConnected || home.current.ownerDocument.body !== host) {
      if (!('error' in outcome)) return
      const message = `Could not pin baseline “${trimmed}”. ${outcome.error}`
      workbench.notifications.notify({ severity: 'error', message, whole: true })
      return
    }
    if ('error' in outcome) {
      setPinning(false)
      setError(outcome.error)
      return
    }
    // Tabbing within this form or returning to it from the palette still leaves us responsible for focus.
    const owner = home.current.ownerDocument, at = owner.activeElement
    if (at?.isConnected && at !== owner.body && !card.current?.contains(at)) compare.closePinPicker(picker)
    else dismiss()
  }

  const snap = entry?.handle.getSnapshot()
  const rowCount = snap ? resultRows(snap) : 0
  return <>
    <span ref={home} hidden />
    {host && createPortal(<form ref={card} data-output-owner={tabId} className="state-chip-popover pin-baseline-popover" role="dialog" aria-label="Pin as Baseline" aria-busy={pinning || undefined}
      style={place ?? { visibility: 'hidden' }}
      onKeyDown={event => { trapFocus(event); if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss() } }}
      onBlur={leave}
      onSubmit={event => { event.preventDefault(); void submit() }}>
      <div className="compare-head">
        <h2>Pin as Baseline</h2>
        <button type="button" className="icon-button" aria-label="Close Pin as Baseline" title="Close (Escape)" onClick={dismiss}><Icon name="close" /></button>
      </div>
      <div className="pin-baseline-body">
        <label className="pin-baseline-field">
          <span>Baseline Name</span>
          <input ref={input} type="text" className="pin-baseline-input" maxLength={128} value={label} readOnly={pinning} placeholder="Baseline name…"
            spellCheck={false} autoComplete="off" onChange={event => { setLabel(event.target.value); if (error) setError(undefined) }} />
        </label>
        <p className="pin-baseline-meta">
          {formatCount(rowCount)} {rowCount === 1 ? 'row' : 'rows'}{snap && snap.bytesStored > 0 ? ` · ${formatBytes(snap.bytesStored)}` : ''} · {state.baselines.length} of {maxPinnedBaselines} pinned
        </p>
        <p className="pin-baseline-hint">Keeps an immutable snapshot in baseline memory so you can compare it from any query tab even after re-running.</p>
        <p className={error ? 'compare-note error' : 'visually-hidden'} role="status">{error ?? ''}</p>
      </div>
      <div className="compare-foot">
        <span className="compare-gap" />
        <button type="submit" className="primary" disabled={!label.trim()} aria-disabled={pinning || undefined}>
          {pinning ? <><Icon name="loading" spin /> Pinning…</> : <><Icon name="pin" /> Pin Baseline</>}
        </button>
        <button type="button" onClick={dismiss}>Cancel</button>
      </div>
    </form>, host)}
  </>
}

/** Popovers drawn per tab: one that goes while its picker is open (its pane hidden, another tab shown) closes the picker,
 *  unless another takes its place at once (StrictMode's replay, a re-render under a new key). */
const drawn = new Map<string, number>()

/**
 * The Compare popover: opened on a group's Table (Compare Results…, or the toolbar's button), which is the new
 * side (+); the Table picked is the old side (−), and Swap turns them round. It is drawn beside what opened it, in that
 * window (the main one or a popout's): under the toolbar's Compare button, else at the top right of the Table's grid.
 *
 * It says only what applies: the list of targets when there is a choice, the columns left out when any are, and that the
 * inputs' filters and sorts are not applied only while one is sorted or filtered. Enter compares, Escape and Close close it
 * and give the focus back to what opened it, and a press outside closes it. Once the comparison is shown it closes and the
 * comparison takes the focus; while the comparison runs it stays, offering Cancel, and says a failure.
 */
export default function ComparePopover({ tabId, tab }: { tabId: string; tab: TabResults }) {
  const { compare } = useWorkbench()
  const { pickers, pinPicker } = useServiceSnapshot(compare)
  const picker = pickers[tabId]
  // Gone while its picker is open (its pane hidden, another document shown): the picker closes too, so it does not come
  // back, taking the focus, when the view does.
  useEffect(() => {
    drawn.set(tabId, (drawn.get(tabId) ?? 0) + 1)
    return () => {
      const left = (drawn.get(tabId) ?? 1) - 1
      if (left > 0) drawn.set(tabId, left)
      else drawn.delete(tabId)
      queueMicrotask(() => {
        if (!drawn.has(tabId)) {
          compare.close(tabId)
          if (compare.getSnapshot().pinPicker?.tabId === tabId) compare.closePinPicker()
        }
      })
    }
  }, [compare, tabId])

  if (picker) return <CompareResultsPopover key={picker.id} tabId={tabId} tab={tab} picker={picker} />
  return pinPicker?.tabId === tabId ? <PinBaselinePopover key={pinPicker.id} tabId={tabId} tab={tab} picker={pinPicker} /> : null
}

function CompareResultsPopover({ tabId, tab, picker }: { tabId: string; tab: TabResults; picker: ComparePicker }) {
  const workbench = useWorkbench()
  const { compare, results, resultMemory } = workbench
  const allTabs = useServiceSnapshot(results)
  useServiceSnapshot(resultMemory ?? emptyResultMemory)
  const ids = useId()
  const home = useRef<HTMLSpanElement>(null), card = useRef<HTMLFormElement>(null), button = useRef<HTMLButtonElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const [place, setPlace] = useState<CSSProperties | undefined>()
  const [filter, setFilter] = useState('')
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [loadingRemote, setLoadingRemote] = useState<string | null>(null)
  const [statusError, setStatusError] = useState<string | undefined>()
  const renameCommittedRef = useRef(false)
  const baselineRenameButtonsRef = useRef(new Map<number, HTMLButtonElement>())
  // The window it opens in: the one its results are drawn in (the main window, or a popout's).
  const [host, setHost] = useState<HTMLElement | undefined>()
  useLayoutEffect(() => { setHost(home.current?.ownerDocument.body) }, [])
  const active = entryOf(tab.sets, picker.active)
  // With its number when another result of the run has its name, so the heading says which of them is compared.
  const name = active ? distinctName(active, tab.sets) : ''
  const targets = active ? compare.targetsOf(tabId, active.key) : []
  const baselineTargets = active ? compare.baselineTargetsOf(tabId, active.key) : []
  const otherTabTargets = active ? compare.otherTabTargetsOf(tabId, active.key) : []
  const remoteOtherTabs = active ? compare.remoteOtherTabTargetsOf(tabId, active.key) : []
  const totalTargets = targets.length + baselineTargets.length + otherTabTargets.length
  const queryText = filter.trim().toLowerCase()
  const showSearch = totalTargets + remoteOtherTabs.length > 8
  const shownTargets = showSearch && queryText
    ? targets.filter(target => {
      const tMeta = targetOfEntry(tab, target.entry)
      const haystack = [entryName(target.entry), entrySecondary(target.entry) ?? '', tMeta?.label ?? '', tMeta?.environment ?? '', tMeta?.database ?? ''].join(' ').toLowerCase()
      return haystack.includes(queryText)
    })
    : targets
  const shownBaselines = showSearch && queryText
    ? baselineTargets.filter(target => target.baseline.label.toLowerCase().includes(queryText))
    : baselineTargets
  const shownOtherTabs = showSearch && queryText
    ? otherTabTargets.filter(target => `${target.tabName} ${entryName(target.entry)}`.toLowerCase().includes(queryText))
    : otherTabTargets
  const shownRemoteOtherTabs = showSearch && queryText
    ? remoteOtherTabs.filter(target => `${target.tabName} ${entryName(target.entry)}`.toLowerCase().includes(queryText))
    : remoteOtherTabs
  const shownCount = shownTargets.length + shownBaselines.length + shownOtherTabs.length + shownRemoteOtherTabs.length
  const sides = compare.sidesOf(tabId)
  const running = !!sides && compare.isRunning(tabId, sides.oldSide.id, sides.newSide.id)
  const shown = sides ? compare.existing(tabId, sides.oldSide.id, sides.newSide.id) : undefined
  // Show It on the run's comparison of the pair applies Exact text (D13): Update when that would change it.
  const update = !!shown && compare.stateOf(tabId, shown)?.exact !== picker.exact
  const crossEngine = !!sides && (sides.crossEngine ?? (sides.oldSide.kind === 'sameTab' && sides.newSide.kind === 'sameTab' && isCrossEnginePair(tab, sides.old, sides.neu)))
  const localCollation = !picker.exact && sides?.pairing.pairs.some(([old]) => {
    const collation = sides.oldSide.entry.descriptor.columns[old]?.collation
    return collation && !(collation.options & (16384 | 32768)) // BinarySort2 and BinarySort
  })
  const canPinActive = !!active && compare.canPinBaseline(tabId, active.key).ok

  // Placed under its anchor when it fits, else above it; clamped to the window, scrolling inside when short. Measured
  // after every render (any of its content can change its height; an unchanged place is not set again) and on resize and
  // scroll.
  usePopoverMeasure(home, host, () => {
    const element = home.current, form = card.current
    if (!element || !host) return
    const view = element.ownerDocument.defaultView ?? window
    const { rect, area, button: trigger } = anchorOf(element, picker.anchor, tabId, picker.active)
    const next: CSSProperties = { ...placePopover({ anchor: rect, ...area ? { area } : {}, trigger: !!trigger, width: view.innerWidth, height: view.innerHeight, cardWidth: Math.min(width, view.innerWidth - 2 * margin), wanted: form ? naturalHeight(form) : 0 }) }
    setPlace(current => current && JSON.stringify(current) === JSON.stringify(next) ? current : next)
  })

  // The focus goes in once it is placed, and again when it opens on another Table: to the picked target when there is a
  // list, else to Compare. When the only peers are windowed, focus Load or Close.
  const placed = !!place
  useLayoutEffect(() => {
    if (!placed) return
    const form = card.current
    const into = form?.querySelector<HTMLInputElement>('input[type="radio"]:checked') ?? form?.querySelector<HTMLInputElement>('input[type="radio"]')
      ?? (button.current?.disabled ? form?.querySelector<HTMLButtonElement>('.compare-load-remote:not(:disabled)') ?? closeButton.current : button.current)
    // Opened from another window (the palette in the main window over a popped-out query): that window comes forward,
    // else the keys would stay where they were and the popover could not be reached or dismissed by keyboard.
    const doc = form?.ownerDocument
    if (doc && !doc.hasFocus()) doc.defaultView?.focus()
    into?.focus({ preventScroll: true })
  }, [placed])

  // Its pane moving to another window (popping out, docking back) closes it: its listeners and anchor are in the old one.
  useEffect(() => {
    if (!host) return
    const adoption = windows.onDidAdopt(() => { if (home.current?.ownerDocument.body !== host) compare.close(tabId) })
    const covered = watchCovered(home.current, () => compare.close(tabId))
    return () => { adoption.dispose(); covered.dispose() }
  }, [compare, tabId, host])

  // A press outside closes it, leaving the focus where the press put it, as does the window losing the focus; the
  // toolbar's Compare closes it itself.
  useEffect(() => {
    const element = home.current
    if (!element) return
    const doc = element.ownerDocument
    const press = (event: PointerEvent) => {
      const at = event.target as Element | null
      if (card.current?.contains(at)) return
      // The toolbar's Compare is a toggle: its own press closes the popover.
      if (at?.closest('.results-compare') && element.closest('[data-output-owner]')?.contains(at)) return
      // Set aside while its query's BigQuery cost prompt asks: a press anywhere (answering it, or other work meanwhile) keeps
      // it, to come back as it was (QueryCostPrompt).
      if (waitingQueryOf(element) || at?.closest('.document-prompt-layer')?.parentElement?.contains(element)) return
      compare.close(tabId)
    }
    // A press in another window (the main one, or a popout) reaches this window only as its losing the focus.
    const view = doc.defaultView
    const blur = () => { if (!waitingQueryOf(element)) compare.close(tabId) }
    doc.addEventListener('pointerdown', press, true)
    view?.addEventListener('blur', blur)
    return () => { doc.removeEventListener('pointerdown', press, true); view?.removeEventListener('blur', blur) }
  }, [compare, tabId])

  /** The focus moving out by key (F6, F8, a shortcut to another view) closes it, as a press outside does. Not a move into
   *  another dialog (the command palette, a modal), which gives the focus back; not the toolbar's Compare, a toggle that
   *  closes it itself; and not the window losing the focus (no `relatedTarget`), handled above. */
  const leave = (event: FocusEvent<HTMLFormElement>) => {
    const to = event.relatedTarget as Element | null
    // Nor its query's cost prompt taking the focus as it sets this aside.
    // Another dialog (the palette) gives focus back; another query's cost prompt, which stays, does not.
    if (!to || event.currentTarget.contains(to) || to.closest('[role="dialog"]') && !to.closest('.document-prompt-layer') || waitingQueryOf(home.current)) return
    if (to.closest('.results-compare') && home.current?.closest('[data-output-owner]')?.contains(to)) return
    compare.close(tabId)
  }

  /** Escape, Close and the head's close button: the focus goes back to what opened it (or Summary / active grid / selected result tab when opened from Summary or Combined). */
  const dismiss = () => {
    const element = home.current
    const trigger = element ? anchorOf(element, picker.anchor, tabId, picker.active).button : undefined
    const pane = element?.closest<HTMLElement>('[data-output-owner]') ?? element?.parentElement
    compare.close(tabId)
    if (trigger) { trigger.focus(); return }
    const summary = pane?.querySelector<HTMLElement>('[data-multi-summary][data-pane-focus="selected"]')
    if (summary) summary.focus({ preventScroll: true })
    else focusOutput(workbench, tabId, { entry: picker.active })
  }
  // Compare (or Show It) shows the comparison and closes the popover: the keyboard focus goes to the comparison's grid,
  // unless the user has put it somewhere other than this popover since.
  const start = async (context?: number) => {
    if (running || !sides) return
    const owner = card.current?.ownerDocument, form = card.current, current = focusGuard(workbench, tabId)
    // Asked once the comparison is there: with the focus in another dialog (the palette), the popover stays for it to come
    // back. Any Compare popover of the document counts (closed and opened again on the pair, it is a new one), and so does
    // a focus lost to the page (a press on the popover's text), which nothing else holds.
    const holdsFocus = () => { const at = owner?.activeElement; return !at || at === owner.body || !at.isConnected || at.closest('.compare-popover')?.getAttribute('data-output-owner') === tabId }
    const focused = await compare.run(tabId, { holdsFocus, ...context === undefined ? {} : { context } })
    const at = owner?.activeElement
    const lost = !at || at === owner.body || !at.isConnected || !!form?.contains(at)
    if (focused !== undefined && lost && current() && workbench.output.onScreen(tabId, 'results') && results.getSnapshot()[tabId]?.focused === focused)
      focusOutput(workbench, tabId, { entry: focused })
  }
  const commitBaselineRename = async (resultId: number, restoreFocus = false) => {
    if (renameCommittedRef.current) return
    renameCommittedRef.current = true
    const trimmed = renameDraft.trim()
    setRenamingId(null)
    if (restoreFocus) {
      queueMicrotask(() => baselineRenameButtonsRef.current.get(resultId)?.focus({ preventScroll: true }))
    }
    if (trimmed) {
      const outcome = await compare.renameBaseline(resultId, trimmed)
      if ('error' in outcome) setStatusError(outcome.error)
      else setStatusError(undefined)
    }
  }
  const keyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (renamingId !== null) {
        const canceledId = renamingId
        renameCommittedRef.current = true
        setRenamingId(null)
        queueMicrotask(() => baselineRenameButtonsRef.current.get(canceledId)?.focus({ preventScroll: true }))
        return
      }
      dismiss()
    }
    // Never let Enter in the quick search box trigger native HTML form submission; move focus to the checked target if visible, else the first visible target.
    else if (event.key === 'Enter' && (event.target as Element).matches('.compare-search input')) {
      event.preventDefault()
      const targetRadio = card.current?.querySelector<HTMLInputElement>('.compare-targets input[type="radio"]:checked')
        ?? card.current?.querySelector<HTMLInputElement>('.compare-targets input[type="radio"]')
      targetRadio?.focus({ preventScroll: true })
    }
    // Enter on an inline baseline rename input commits the rename rather than submitting Compare.
    else if (event.key === 'Enter' && (event.target as Element).matches('.compare-baseline-rename')) {
      event.preventDefault()
      if (renamingId !== null) void commitBaselineRename(renamingId, true)
    }
    // Enter on an unchecked visible target selects it instead of submitting a hidden previously-checked target.
    else if (event.key === 'Enter' && (event.target as Element).matches('.compare-targets input[type="radio"]:not(:checked)')) {
      event.preventDefault()
      const radio = event.target as HTMLInputElement
      radio.click()
    }
    // Enter on a checked target or on Exact text compares, as it would in a form with one button. The focus moves to Compare first,
    // where a failure is said and from where Escape returns it.
    else if (event.key === 'Enter' && (event.target as Element).matches('input:not(.compare-search input, .compare-baseline-rename)')) { event.preventDefault(); button.current?.focus(); void start() }
  }

  const list = totalTargets > 1 || baselineTargets.length > 0 || otherTabTargets.length > 0 || remoteOtherTabs.length > 0 || (totalTargets === 1 && !sides)
  const hasMultipleGroups = [targets.length > 0, baselineTargets.length > 0, otherTabTargets.length > 0 || remoteOtherTabs.length > 0].filter(Boolean).length > 1
  const reordered = (side: CompareSide) => {
    if (side.kind === 'baseline') return false
    const sort = results.sortOf(side.tabId ?? tabId, side.entry.key)
    return !!sort && (sort.keys.length > 0 || sort.filters.length > 0)
  }
  const filtered = sides ? [sides.oldSide, sides.newSide].filter(reordered) : []
  const left = sides ? [...sides.pairing.oldOnly.map(column => [column, sides.oldSide, sides.newSide] as const), ...sides.pairing.newOnly.map(column => [column, sides.newSide, sides.oldSide] as const)] : []
  const rows = (entry: ResultSetEntry) => { const stored = resultRows(entry.handle.getSnapshot()); return `${formatCount(stored)} ${stored === 1 ? 'row' : 'rows'}` }
  const sideLabel = (item: CompareSide) => item.kind === 'sameTab' ? numberedName(item.entry) : item.name
  const side = (item: CompareSide, old: boolean) => <div className="compare-side" role="group" aria-label={old ? 'Old side' : 'New side'}
    title={old ? 'Old side: its rows that differ show as removed (−)' : 'New side: its rows that differ show as added (+)'}>
    <span className={old ? 'compare-sign removed' : 'compare-sign added'} aria-hidden="true">{old ? '−' : '+'}</span>
    <b {...item.kind === 'sameTab' ? (entrySecondary(item.entry) ? { title: numberedName(item.entry) } : {}) : { title: sideLabel(item) }}>{sideLabel(item)}</b>{!list && <small>{rows(item.entry)}</small>}
  </div>
  // A pair compared before in this tab matches rows as it last did (its remembered match).
  const matching = sides ? compare.pickerMatch(tabId) : undefined
  const title = sides
    ? comparisonName(...(sides.oldSide.kind === 'sameTab' && sides.newSide.kind === 'sameTab' ? comparedNames(sides.old, sides.neu, tab.sets) : [sides.oldSide.name, sides.newSide.name] as const), picker.exact)
    : ''

  return <>
    <span ref={home} hidden />
    {host && createPortal(<form ref={card} data-output-owner={tabId} className="compare-popover" role="dialog" aria-label="Compare" aria-busy={running || undefined} style={place ?? { visibility: 'hidden' }}
      onKeyDown={keyDown} onBlur={leave} onSubmit={event => { event.preventDefault(); void start() }}>
      <div className="compare-head">
        <h2 {...active && entrySecondary(active) ? { title: `Compare ${name}` } : {}}>Compare {name}{(totalTargets > 0 || remoteOtherTabs.length > 0) && <span> with</span>}</h2>
        <span className="compare-head-actions">
          {canPinActive && active && <button type="button" className="icon-button" aria-label="Pin as Baseline" title="Pin as Baseline… (keep snapshot for cross-tab comparison)"
            onClick={() => compare.openPinPicker(tabId, active.key, picker.anchor)}><Icon name="pin" /></button>}
          <button ref={closeButton} type="button" className="icon-button" aria-label="Close Compare" title="Close (Escape)" onClick={dismiss}><Icon name="close" /></button>
        </span>
      </div>
      <div className="compare-body">
        {totalTargets === 0 && remoteOtherTabs.length === 0 && <p className="compare-note">No other result of this run shares a column with {name}.</p>}
        {list && showSearch && <SearchField className="compare-search" value={filter} placeholder="Filter results" label="Filter Results to Compare"
          spellCheck={false} autoComplete="off" onChange={setFilter} />}
        {list && <fieldset className="compare-targets">
          <legend className="visually-hidden">Compare {name} with</legend>
          {shownCount === 0 ? <p className="compare-note">No matching results.</p> : <>
            {shownTargets.length > 0 && <div className="compare-group">
              {hasMultipleGroups && <div className="compare-group-head">This tab</div>}
              {shownTargets.map(target => {
                // Columns of either result left out: "2 of 3 columns" counts both results' columns, a pair once.
                const paired = target.pairing.pairs.length, all = paired + target.pairing.oldOnly.length + target.pairing.newOnly.length
                // A named result's number follows its name, so two results of one name are told apart.
                const number = entrySecondary(target.entry)
                return <label key={target.entry.key} className={picker.target === target.entry.key ? 'compare-target picked' : 'compare-target'}>
                  <input type="radio" name={ids + 'target'} checked={picker.target === target.entry.key} onChange={() => compare.pick(tabId, target.entry.key)} />
                  <span className="compare-target-body">
                    <span className="compare-target-line"><span className="compare-target-name" {...number ? { title: `${entryName(target.entry)} · ${number}` } : {}}>{entryName(target.entry)}</span><small>{rows(target.entry)}</small></span>
                    {(number || paired < all) && <span className="compare-target-meta">
                      {number && <small className="compare-target-number">{number}</small>}
                      {paired < all && <span className="compare-chip" title={`${formatCount(paired)} of ${formatCount(all)} columns pair; the rest are not compared`}>{formatCount(paired)} of {formatCount(all)} columns</span>}
                    </span>}
                  </span>
                </label>
              })}
            </div>}
            {shownBaselines.length > 0 && <div className="compare-group">
              <div className="compare-group-head"><Icon name="pin" /><span>Pinned baselines ({baselineTargets.length})</span></div>
              {shownBaselines.map(target => {
                const { baseline } = target
                const paired = target.pairing.pairs.length, all = paired + target.pairing.oldOnly.length + target.pairing.newOnly.length
                const isRenaming = renamingId === baseline.resultId
                return <div key={target.id} className={picker.target === target.id ? 'compare-target compare-target-baseline picked' : 'compare-target compare-target-baseline'}>
                  {isRenaming ? <div className="compare-target-radio">
                    <input type="radio" name={ids + 'target'} checked={picker.target === target.id} onChange={() => compare.pick(tabId, target.id)} />
                    <span className="compare-target-body">
                      <input type="text" className="compare-baseline-rename" value={renameDraft} maxLength={128} aria-label={`Rename Baseline ${baseline.label}`} autoFocus
                        onClick={event => event.stopPropagation()}
                        onChange={event => setRenameDraft(event.target.value)}
                        onBlur={() => { void commitBaselineRename(baseline.resultId, false) }} />
                    </span>
                  </div> : <label className="compare-target-radio">
                    <input type="radio" name={ids + 'target'} checked={picker.target === target.id} onChange={() => compare.pick(tabId, target.id)} />
                    <span className="compare-target-body">
                      <span className="compare-target-line"><span className="compare-target-name" title={baseline.label}>{baseline.label}</span><small>{formatCount(baseline.rows)} {baseline.rows === 1 ? 'row' : 'rows'}</small></span>
                      {paired < all && <span className="compare-target-meta"><span className="compare-chip" title={`${formatCount(paired)} of ${formatCount(all)} columns pair; the rest are not compared`}>{formatCount(paired)} of {formatCount(all)} columns</span></span>}
                    </span>
                  </label>}
                  <span className="compare-target-actions">
                    <button type="button" ref={node => { if (node) baselineRenameButtonsRef.current.set(baseline.resultId, node); else baselineRenameButtonsRef.current.delete(baseline.resultId) }}
                      className="icon-button" aria-label={`Rename Baseline ${baseline.label}`} title="Rename Baseline"
                      onClick={event => { event.stopPropagation(); renameCommittedRef.current = false; setStatusError(undefined); setRenamingId(baseline.resultId); setRenameDraft(baseline.label) }}><Icon name="edit" /></button>
                    <button type="button" className="icon-button" aria-label={`Unpin Baseline ${baseline.label}`} title="Unpin Baseline"
                      onClick={event => {
                        event.stopPropagation()
                        setStatusError(undefined)
                        void (typeof compare.unpinBaselineResult === 'function'
                          ? compare.unpinBaselineResult(baseline.resultId).then(outcome => {
                              if ('error' in outcome) setStatusError(outcome.error)
                            })
                          : compare.unpinBaseline(baseline.resultId).then(ok => {
                              if (!ok) setStatusError('Could not unpin baseline.')
                            }))
                      }}><Icon name="close" /></button>
                  </span>
                </div>
              })}
            </div>}
            {(shownOtherTabs.length > 0 || shownRemoteOtherTabs.length > 0) && <div className="compare-group">
              <div className="compare-group-head">Open results from other tabs</div>
              {shownOtherTabs.map(target => {
                const paired = target.pairing.pairs.length, all = paired + target.pairing.oldOnly.length + target.pairing.newOnly.length
                const cleanTab = target.tabName.replace(/\.sql$/i, '')
                return <label key={target.id} className={picker.target === target.id ? 'compare-target picked' : 'compare-target'}>
                  <input type="radio" name={ids + 'target'} checked={picker.target === target.id} onChange={() => compare.pick(tabId, target.id)} />
                  <span className="compare-target-body">
                    <span className="compare-target-line"><span className="compare-target-name" title={`${cleanTab} · ${entryName(target.entry)}`}>{cleanTab} · {entryName(target.entry)}</span><small>{rows(target.entry)}</small></span>
                    {paired < all && <span className="compare-target-meta"><span className="compare-chip" title={`${formatCount(paired)} of ${formatCount(all)} columns pair; the rest are not compared`}>{formatCount(paired)} of {formatCount(all)} columns</span></span>}
                  </span>
                </label>
              })}
              {shownRemoteOtherTabs.map(target => {
                const cleanTab = target.tabName.replace(/\.sql$/i, '')
                const busy = loadingRemote === target.id || !!allTabs[target.tabId]?.loads?.has(target.entry.key)
                const expired = typeof results.isExpired === 'function' && results.isExpired(target.tabId, target.entry.key)
                const needsRoom = !expired && typeof results.loadNeedsRoom === 'function' && results.loadNeedsRoom(target.tabId, target.entry.key)
                return <div key={target.id} className="compare-target compare-target-remote">
                  <span className="compare-target-body">
                    <span className="compare-target-name" title={`${cleanTab} · ${entryName(target.entry)}`}>{cleanTab} · {entryName(target.entry)}</span>
                    <span className="compare-target-meta">
                      <span className="compare-chip">{expired ? 'Expired in BigQuery' : needsRoom ? 'Exceeds free memory' : 'Windowed BigQuery'}</span>
                      <button type="button" className="compare-load-remote" disabled={busy || expired || needsRoom}
                        title={expired ? 'BigQuery no longer keeps this result. Re-run its query in that tab.' : needsRoom ? 'Projected size exceeds free result memory. Close other results first.' : undefined}
                        onClick={event => {
                          if (typeof results.loadIntoMemory !== 'function' || expired || needsRoom) return
                          if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) closeButton.current?.focus({ preventScroll: true })
                          setStatusError(undefined)
                          setLoadingRemote(target.id)
                          void results.loadIntoMemory(target.tabId, target.entry.key, { returnFailure: true }).then(refused => {
                            if (typeof refused === 'string' && refused) setStatusError(refused)
                          }).finally(() => setLoadingRemote(current => current === target.id ? null : current))
                        }}>
                        {expired ? 'Expired in BigQuery' : needsRoom ? 'Not enough free memory' : busy ? 'Loading…' : 'Load result into memory first'}
                      </button>
                    </span>
                  </span>
                </div>
              })}
            </div>}
          </>}
        </fieldset>}
        {sides && <div className="compare-sides">
          {side(sides.oldSide, true)}
          <button type="button" className="icon-button" aria-label="Swap Old and New" title="Swap Old and New" onClick={() => compare.swap(tabId)}><Icon name="arrow-swap" /></button>
          {side(sides.newSide, false)}
        </div>}
        {crossEngine && <p className="compare-note compare-cross-collation">
          <Icon name="info" />
          <span>{picker.exact
            ? 'Cross-engine comparison defaults to Exact text so SQL Server and BigQuery compare symmetrically.'
            : 'Collation comparison follows the left (−) engine; enable Exact text for symmetric SQL Server and BigQuery comparison.'}</span>
        </p>}
        {localCollation && <p className="compare-note compare-local-collation">
          <Icon name="info" />
          <span>{workbench.platform === 'win32' ? 'Windows NLS' : 'ICU'} can treat different text as equal when SQL Server would count a change, or vice versa. Choose Exact text to compare every character, including trailing spaces.</span>
        </p>}
        {sides && matching && <p className="compare-note compare-matching">Match rows by: {matching.text}{matching.remembered && <span className="compare-remembered"> (remembered)</span>}</p>}
        {left.length > 0 && <section className="compare-unpaired" aria-labelledby={ids + 'unpaired'}>
          <h3 id={ids + 'unpaired'}>Not compared <span className="compare-info" title={pairingRule} aria-label={pairingRule} role="img"><Icon name="info" /></span></h3>
          <ul>{left.map(([column, own, other]) => <li key={own.id + ':' + column.index}>
            <code>{nameOf(column)}</code>
            <span>{unpairedWhy(column, own, other, tab.sets)}</span>
          </li>)}</ul>
        </section>}
        {filtered.length > 0 && <p className="compare-note warning"><Icon name="filter" /><span>{filtered.map(item => item.kind === 'sameTab' ? distinctName(item.entry, tab.sets) : item.name).join(' and ')} {filtered.length > 1 ? 'are' : 'is'} sorted or filtered here. The comparison uses all the stored rows, in their own order.</span></p>}
        {/* Mounted, and in the accessibility tree, while the popover is, so a failure written into it is read out. */}
        <p className={(statusError ?? picker.error) ? 'compare-note error' : picker.cancelled ? 'compare-note' : 'visually-hidden'} role="status">{statusError ?? picker.error ?? (picker.cancelled ? 'Comparison canceled.' : '')}</p>
        {/* All rows did not fit: the same comparison with Changes only, from here. */}
        {picker.refusedRows && sides && <button type="button" className="compare-refused-action" onClick={() => void start(0)}>Show changes only</button>}
      </div>
      <div className="compare-foot">
        <label className="compare-exact" title="Case and trailing spaces count"><input type="checkbox" checked={picker.exact} onChange={event => compare.setExact(tabId, event.target.checked)} /> Exact text</label>
        <span className="compare-gap" />
        {/* Only aria-disabled while its comparison runs, so the keyboard focus stays on it and a failure is met there. */}
        <button ref={button} type="submit" className="primary" disabled={!sides} aria-disabled={running || undefined}
          title={sides ? update ? `Updates “${shown ? entryName(shown) : title}” to compare text ${picker.exact ? 'exactly' : 'by collation'}` : `${shown ? 'Shows' : 'Opens'} “${title}”, a copy that stays when its inputs close` : undefined}>
          {running ? <><Icon name="loading" spin /> Comparing…</> : update ? 'Update' : shown ? 'Show It' : 'Compare'}
        </button>
        {running && sides
          ? <button type="button" onClick={() => compare.cancel(tabId, sides.oldSide.id, sides.newSide.id)}>Cancel</button>
          : <button type="button" onClick={dismiss}>Close</button>}
      </div>
    </form>, host)}
  </>
}
