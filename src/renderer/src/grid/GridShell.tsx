import { Component, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ErrorInfo, type HTMLAttributes, type KeyboardEvent, type ReactNode, type RefCallback } from 'react'
import { onUnexpectedError } from '../core/errors'
import { observeResize } from '../core/windows'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { ColumnFilterPopover, type ColumnFilterSource, type ColumnFilterTarget } from '../results/ColumnFilterPopover'
import { heldReason } from '../results/operations'
import { gridLimits as g } from './constants'
import { GridView, type GridStatus, type GridViewOptions, type HeaderNotes, type HeaderSortKey } from './GridView'
import { scrollbarSize } from './scrollbar'
import type { WhitespaceMode } from './whitespace'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'

/** What a grid's source gives GridView; the shell adds its elements, the platform, the white space setting, its
 *  status and errors, and the header's sort buttons and funnels. */
export type GridSpec = Omit<GridViewOptions, 'root' | 'scroller' | 'platform' | 'whitespace' | 'onStatus' | 'onError' | 'sort' | 'onSort' | 'filtered' | 'filterable' | 'onFilter'> & {
  /** False for a grid whose table does not sort (a live log): its headers get no sort buttons. */
  readonly sortable?: boolean
}
const instances = new WeakMap<object, number>()
let nextInstance = 0
/** A number for an object, the same for its life: a mount key that changes when a grid's source object is replaced. */
export function instanceKey(value: object): number {
  let key = instances.get(value)
  if (key === undefined) instances.set(value, key = ++nextInstance)
  return key
}

/** The shell's view and funnel, for its source's own effects and commands. */
export interface GridShellApi {
  view(): GridView | undefined
  /** Opens a column's funnel under its header (Filter Column Values…, Alt+Down). */
  openFunnel(column: number): void
}
/** The header's funnels: the source the popover lists and filters, the filtered columns, and the columns that have one. */
export interface GridFunnels {
  readonly source: ColumnFilterSource
  readonly filtered: ReadonlySet<number>
  /** Only these columns' headers have a funnel; every column's without it. */
  readonly filterable?: ReadonlySet<number>
  /** What the sort buttons and funnels add to their tooltips (a windowed BigQuery result's). */
  readonly notes?: HeaderNotes
  columnName(column: number): string | undefined
}

/** Between a lead's links: words of the sentence (old → new), not an icon. */
const toward = ' → '

/** A lead's links, then its detail. A link reads as text with a button's behaviour, so the strip stays one line. */
function StripLeadText({ lead }: { lead: StripLead }) {
  return <>{lead.links.map((link, at) => <Fragment key={at}>{at > 0 && toward}
    {link.run ? <button type="button" className="rg-strip-link" title={link.title} onClick={link.run}>{link.label}</button>
      : <span className="rg-strip-closed" title={link.title}>{link.label}{link.closed ? ' (closed)' : ''}</span>}
  </Fragment>)}{lead.links.length > 0 && ', '}{lead.detail}</>
}

/** A strip's button: its accessible name, icon, tooltip and the keys of the command it runs (`aria-keyshortcuts`). */
/** `waiting`: it was pressed and is not done yet. The button stays, with its focus, and takes no more presses. */
export interface StripAction { readonly label: string; readonly icon?: IconId; readonly title?: string; readonly keys?: string; readonly waiting?: boolean; run(): void }
/** A strip's leading link (a comparison's input): a button while `run` is set, else its words alone (`closed` is said after it). */
export interface StripLink { readonly label: string; readonly title?: string; readonly closed?: boolean; run?(): void }
/** Links drawn first, joined by ` → `, then `detail`; the strip's `text` stays its tooltip. */
export interface StripLead { readonly links: readonly StripLink[]; readonly detail: string }

/** The strip of a windowed BigQuery result that expired: the rows already read stay; the rest need the query run again. */
export const expiredText = 'BigQuery no longer keeps this result (query results expire after about 24 hours). The rows already shown stay; run the query again to read the rest.'

export interface GridShellProps {
  /** The grid element's own attributes (its name, the data-* the menus read, focus handlers). */
  readonly rootProps: HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | number | undefined>
  /** The frame's attributes (a live grid's probe and table). */
  readonly frameProps?: HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | number | undefined>
  /** Registers the grid element for its context menu, besides the shell's own ref. */
  readonly rootRef?: RefCallback<HTMLDivElement>
  /**
   * Builds the grid once per `mountKey`, in a layout effect: `create` makes the GridView over the shell's elements (at
   * once, or later: a live grid's first sample). The cleanup it returns disposes what it built.
   */
  mount(create: (spec: GridSpec) => GridView): () => void
  readonly mountKey: string
  /** The keys the headers show. */
  readonly sort?: readonly HeaderSortKey[]
  /** A header's sort button; without it headers have none. Read when the view is built. */
  readonly onSort?: (column: number, add: boolean) => void
  /** Header funnels and their popover; without them headers have none. Read when the view is built. */
  readonly funnels?: GridFunnels
  /** An operation over the grid's result, once shown: the thin bar along the top of the frame, and (a sort or filter
   *  building the view) the ring on its column's sort button. `held`: that sort or filter holds the header's sort buttons and
   *  funnels off, which then call `onHeld` instead. */
  readonly busy?: GridShellBusy
  readonly onHeld?: () => void
  /** What changes on a built view besides sort and funnels. */
  readonly update?: { readonly resultCount: number; readonly showTypes?: boolean; readonly rowSize?: boolean; readonly headerColumn?: number | null }
  /** The rows are gone (a released or lost result, a stopped live view): an overlay says why, over the strips. */
  readonly gone?: string
  /** The grid is live but currently has no rows (e.g. a local table filtered to 0 rows): an overlay says why without blocking funnels. */
  readonly empty?: string
  /** A note under the rows when nothing failed (a truncation, a highlight, a failed copy), and a button after it that acts on it. */
  /** `quiet`: text that changes often (a load's row count) is no live region, so a screen reader is not read every tick;
   *  its start and end are announced instead. `plain`: a fact about the rows, not a warning. */
  readonly strip?: { readonly text: string; readonly error?: boolean; readonly action?: StripAction; readonly lead?: StripLead; readonly quiet?: boolean; readonly plain?: boolean }
  /** A windowed BigQuery result whose rows BigQuery no longer keeps (a read answered REMOTE_EXPIRED): its strip says so and
   *  offers this (Re-run) in place of Retry, which cannot help; while the re-run runs, `text` says so and the action stops it. */
  /** `shown`: the result is known to have expired without a failed read here (a load or sample said so); `seen` is told
   *  when a read here finds it expired, so the result's other surfaces stop offering what cannot work. */
  readonly expired?: StripAction & { readonly text?: string; readonly shown?: boolean; readonly seen?: () => void }
  /** Drawn above the grid in its frame (a comparison's toolbar), outside the grid's own focus and keys. */
  readonly head?: ReactNode
  /** How tall `head` is, for the room the grid under it has. */
  readonly headHeight?: number
  /** What the render error strip calls the grid's contents. */
  readonly contents?: 'result' | 'rows'
  /** How cells show white space, when not the results setting (a grid whose menu has no White space item). */
  readonly whitespace?: WhitespaceMode
  onApi?(api: GridShellApi | undefined): void
  /** Permanent footer summary bar (ResultGrid / full-panel LocalGrid). */
  readonly summary?: ReactNode
  /** More inside the frame (a live log's "n new rows" button). */
  readonly children?: ReactNode
}

/**
 * The results grid's React shell: its root and scroller, the header's sort buttons and funnels with their popover
 * (ColumnFilterPopover), the strips and the overlay. GridView renders and handles everything inside. Its source decides
 * what it shows: a query's result set (ResultGrid) or a live view's table (LiveGridPane), which differ only in how the view
 * is built and swapped, and in what the funnels and sort ask.
 */
export interface GridShellBusy { readonly shown: boolean; readonly held: boolean; readonly column?: number; readonly percent?: number; readonly label: string }

export default function GridShell({ rootProps, frameProps, rootRef: outerRef, mount, mountKey, sort, onSort, funnels, update, busy, onHeld, gone, empty, strip, expired, head, headHeight = 0, contents = 'result', whitespace: ownWhitespace, onApi, summary, children }: GridShellProps) {
  const { platform, settings } = useWorkbench()
  const setting = useServiceSelector(settings, snapshot => ownWhitespace ?? snapshot.values['queryResults.grid.whitespace'])
  const filterWidth = useServiceSelector(settings, snapshot => funnels ? snapshot.values['queryResults.grid.filterPopupWidth'] : undefined)
  const filterHeight = useServiceSelector(settings, snapshot => funnels ? snapshot.values['queryResults.grid.filterPopupHeight'] : undefined)
  const filterSize = useMemo(() => ({ width: filterWidth ?? 440, height: filterHeight ?? 0 }), [filterWidth, filterHeight])
  // A drag of the popover's grip remembers its size for every grid's popover, in Options.
  const filterResized = useCallback((size: { width: number; height: number }) => {
    const now = settings.getSnapshot().values
    // One save for both, so the popover never shows the new width with the old height while the second lands.
    const patch = {
      ...now['queryResults.grid.filterPopupWidth'] !== size.width ? { 'queryResults.grid.filterPopupWidth': size.width } : {},
      ...now['queryResults.grid.filterPopupHeight'] !== size.height ? { 'queryResults.grid.filterPopupHeight': size.height } : {}
    }
    if (Object.keys(patch).length) void settings.chooseAll(patch)
  }, [settings])
  const whitespace = ownWhitespace ?? setting
  const frameRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null), scrollRef = useRef<HTMLDivElement>(null), viewRef = useRef<GridView | undefined>(undefined)
  const [status, setStatus] = useState<GridStatus>({})
  const [summaryFits, setSummaryFits] = useState(true)
  const hasSummary = Boolean(summary)
  const hasStrip = (!gone && (status.renderError || (status.tileError && status.expired || expired?.shown) && !!expired || !!status.tileError)) || !!strip
  const summaryMinFrame = g.headerHeight + (head ? 2 : 1) * g.rowHeight + g.selectionSummaryHeight + (hasStrip ? g.stripHeight : 0) + (head ? headHeight : 0)
  // Hide the selection summary footer when the frame is squeezed too short to fit header + 1 row (2 under a head, whose bars
  // are there to read the rows by) + scrollbar + footer,
  // preventing GridView's viewport from starving below headerHeight (which leaves zero visible rows/headers).
  useLayoutEffect(() => {
    if (!hasSummary) {
      setSummaryFits(current => current ? current : true)
      return
    }
    const frame = frameRef.current
    if (!frame) return
    const stripEl = hasStrip ? frame.querySelector<HTMLElement>('.rg-strip') : null
    const check = () => {
      const height = frame.clientHeight
      const extraStrip = stripEl ? Math.max(0, stripEl.offsetHeight - g.stripHeight) : 0
      const fits = height === 0 || height >= summaryMinFrame + scrollbarSize() + extraStrip
      if (!fits) {
        const active = frame.ownerDocument.activeElement
        if (active && frame.querySelector('.rg-selection-bar')?.contains(active)) {
          rootRef.current?.focus({ preventScroll: true })
        }
      }
      setSummaryFits(current => current === fits ? current : fits)
    }
    const observer = observeResize(stripEl ? [frame, stripEl] : frame, check)
    check()
    return () => observer.dispose()
  }, [hasSummary, hasStrip, summaryMinFrame, mountKey])
  // The header funnel's popover, while open: its column and where it opens.
  const [funnel, setFunnel] = useState<ColumnFilterTarget | undefined>()
  const latest = useRef({ mount, sort, onSort, funnels, whitespace, onApi, busy, onHeld })
  latest.current = { mount, sort, onSort, funnels, whitespace, onApi, busy, onHeld }
  // A funnel pressed while a sort or filter builds the view opens nothing: the operation shows why.
  const held = () => { if (!latest.current.busy?.held) return false; latest.current.onHeld?.(); return true }
  // Before the shell paints: a source with rows builds its view now, so the grid never paints empty first.
  useLayoutEffect(() => {
    const now = latest.current
    const create = ({ sortable = true, ...spec }: GridSpec): GridView => {
      const view = new GridView({
        ...spec, root: rootRef.current!, scroller: scrollRef.current!, platform, whitespace: latest.current.whitespace,
        onStatus: setStatus, onError: onUnexpectedError, sort: latest.current.sort,
        ...now.onSort && sortable ? { onSort: (column: number, add: boolean) => latest.current.onSort?.(column, add) } : {},
        ...now.funnels ? {
          // A live grid builds its view at its first sample: the funnels as they are by then.
          filtered: latest.current.funnels?.filtered ?? now.funnels.filtered, ...(latest.current.funnels ?? now.funnels).filterable ? { filterable: (latest.current.funnels ?? now.funnels).filterable } : {},
          // A press on the open column's funnel closes its popover, as pressing a menu's button again does.
          onFilter: (column: number, anchor: DOMRect) => { if (!held()) setFunnel(current => current?.column === column ? undefined : { column, anchor }) }
        } : {}
      })
      viewRef.current = view
      return view
    }
    const api: GridShellApi = {
      view: () => viewRef.current,
      openFunnel: column => { const view = viewRef.current; if (view?.canFilter(column) && !held()) setFunnel({ column, anchor: view.filterAnchor(column) }) }
    }
    const dispose = now.mount(create)
    now.onApi?.(api)
    return () => {
      latest.current.onApi?.(undefined)
      dispose()
      viewRef.current = undefined
      setFunnel(undefined)
      setStatus({})
    }
  }, [mountKey, platform])
  // The layout moves under an open funnel's popover (a sash, a group closing, while its query waited at its cost prompt):
  // it follows its column, not the place the column was when it opened.
  const funnelOpen = funnel !== undefined
  useEffect(() => {
    const frame = frameRef.current
    if (!funnelOpen || !frame) return
    const follow = () => setFunnel(current => {
      const view = viewRef.current
      if (!current || !view?.canFilter(current.column)) return current
      const anchor = view.filterAnchor(current.column), was = current.anchor
      return anchor.left === was.left && anchor.top === was.top && anchor.width === was.width && anchor.height === was.height ? current : { ...current, anchor }
    })
    const observer = observeResize(frame, follow)
    return () => observer.dispose()
  }, [funnelOpen])
  // A read here that found the result expired is told once, so its other surfaces stop offering loads that cannot work.
  const expiredSeen = !!(status.tileError && status.expired), seen = expired?.seen
  useEffect(() => { if (expiredSeen) seen?.() }, [expiredSeen, seen])
  const resultCount = update?.resultCount ?? 1, showTypes = update?.showTypes, rowSize = update?.rowSize, headerColumn = update?.headerColumn
  const filtered = funnels?.filtered, filterable = funnels?.filterable, notes = funnels?.notes
  const holding = !!busy?.held && busy.shown
  const ring = busy?.shown && busy.column !== undefined ? busy.column : undefined, ringPercent = ring === undefined ? undefined : busy?.percent
  useEffect(() => {
    viewRef.current?.update({ resultCount, whitespace, sort, ...showTypes !== undefined ? { showTypes } : {}, ...rowSize !== undefined ? { rowSize } : {}, ...filtered ? { filtered } : {}, ...filterable ? { filterable } : funnels ? { filterable: null } : {}, ...headerColumn !== undefined ? { headerColumn } : {},
      notes: notes ?? null, held: holding ? heldReason : null,
      busy: ring === undefined ? null : { column: ring, ...ringPercent === undefined ? {} : { percent: ringPercent } } })
  }, [resultCount, showTypes, whitespace, sort, rowSize, filtered, filterable, headerColumn, notes, mountKey, gone, ring, ringPercent, holding])
  // A popover opened before the sort or filter began closes: its condition would wait anyway.
  const heldNow = !!busy?.held
  // Marked busy and dimmed only once the operation shows: one quicker than the delay holds clicks off without a flash.
  const heldShown = heldNow && !!busy?.shown
  useEffect(() => { if (heldNow) setFunnel(undefined) }, [heldNow])
  // Coordinate held-operation `aria-busy` imperatively so React never clobbers GridView's streaming `aria-busy`.
  const baseBusyRef = useRef<string | null | undefined>(undefined)
  const lastBusyMountKey = useRef(mountKey)
  useLayoutEffect(() => {
    if (lastBusyMountKey.current !== mountKey) {
      lastBusyMountKey.current = mountKey
      baseBusyRef.current = undefined
    }
    const root = rootRef.current
    if (!root) return
    if (!heldShown) {
      if (baseBusyRef.current !== undefined) {
        const restore = baseBusyRef.current
        baseBusyRef.current = undefined
        if (restore === null) root.removeAttribute('aria-busy')
        else root.setAttribute('aria-busy', restore)
      }
      return
    }
    if (baseBusyRef.current === undefined) baseBusyRef.current = root.getAttribute('aria-busy')
    let observer: MutationObserver | undefined
    const apply = () => {
      if (root.getAttribute('aria-busy') === 'true') return
      root.setAttribute('aria-busy', 'true')
      observer?.takeRecords()
    }
    const view = root.ownerDocument.defaultView
    if (view && typeof view.MutationObserver === 'function') {
      observer = new view.MutationObserver(() => {
        const next = root.getAttribute('aria-busy')
        baseBusyRef.current = next
        if (next !== 'true') apply()
      })
      observer.observe(root, { attributes: true, attributeFilter: ['aria-busy'] })
    }
    apply()
    return () => {
      if (observer?.takeRecords().length) baseBusyRef.current = root.getAttribute('aria-busy')
      observer?.disconnect()
    }
  }, [heldShown, mountKey])
  // Closing the popover gives the focus back to the grid, as a menu does, unless a press elsewhere took it.
  const closeFunnel = useCallback((refocus = true) => {
    setFunnel(undefined)
    if (refocus) rootRef.current?.focus({ preventScroll: true })
  }, [])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    rootProps.onKeyDown?.(event)
    if (event.defaultPrevented || (event.target as Element).closest('button')) return
    // Alt+Down, Ctrl+C and the other Query Output keys are the catalogue's (output.*, outputGridFocus), never the shell's.
    if (viewRef.current?.key(event.nativeEvent)) { event.preventDefault(); event.stopPropagation() }
  }
  // A strip's button that goes while it has the keyboard focus (Stop query once the query ends, or a strip that replaced it)
  // gives the focus to the grid, not to the page. Chromium may not blur an element it removes, so each commit looks for the
  // button; the grid's own document, since a popped-out pane's is not the main window's.
  const action = strip?.action, actionRef = useRef<HTMLButtonElement>(null), actionFocused = useRef(false)
  useLayoutEffect(() => {
    if (!actionFocused.current || actionRef.current?.isConnected) return
    actionFocused.current = false
    const owner = rootRef.current?.ownerDocument, active = owner?.activeElement
    if (owner && (!active || active === owner.body)) rootRef.current?.focus()
  })
  const setRoot = useCallback((element: HTMLDivElement | null) => { rootRef.current = element; outerRef?.(element) }, [outerRef])
  const retry = () => viewRef.current?.retry()
  const failed = failedText(contents)
  const columnName = funnel && funnels?.columnName(funnel.column)
  // The grid holds only rows; its strips and the overlay are its siblings, outside the table structure.
  return <div ref={frameRef} {...frameProps} className={'rg-frame' + (frameProps?.className ? ' ' + frameProps.className : '')}>
    {head}
    {busy?.shown && <div className={'rg-op-bar' + (busy.percent === undefined ? ' indeterminate' : '')} aria-hidden="true" title={busy.label}><span style={busy.percent === undefined ? undefined : { width: `${busy.percent}%` }} /></div>}
    <div {...rootProps} ref={setRoot} className={'results-grid rg' + (rootProps.className ? ' ' + rootProps.className : '')} role="grid" tabIndex={0}
      aria-multiselectable="true" aria-readonly="true" data-held={heldShown ? '' : undefined} onKeyDown={keyDown}>
      <div ref={scrollRef} className="rg-scroll" tabIndex={-1} />
    </div>
    {children}
    {(gone ?? empty) && <div className="rg-overlay" role="status" data-empty={gone ? undefined : ''}>{gone ?? empty}</div>}
    {!gone && status.renderError ? <div className="rg-strip error" role="status">{failed} <button onClick={retry}>Retry</button></div>
      : !gone && (status.tileError && status.expired || expired?.shown) && expired ? <div className={'rg-strip has-action' + (expired.text ? ' plain' : ' error')} role="status" title={expired.text ?? expiredText}><span className="rg-strip-text">{expired.text ?? expiredText}</span>
        <button type="button" className="rg-strip-action" title={expired.title} aria-keyshortcuts={expired.keys} aria-disabled={expired.waiting || undefined} onClick={expired.waiting ? undefined : expired.run}>{expired.icon && <Icon name={expired.icon} />}{expired.label}</button></div>
      : !gone && status.tileError ? <div className="rg-strip error" role="status">Some rows could not be loaded: {status.tileError} <button onClick={retry}>Retry</button></div>
        : strip ? <div className={(strip.error ? 'rg-strip error' : strip.plain ? 'rg-strip plain' : 'rg-strip') + (action ? ' has-action' : '')} role={strip.quiet ? undefined : 'status'} title={strip.text}>
          {action ? <><span className="rg-strip-text">{strip.text}</span>
            <button ref={actionRef} type="button" className="rg-strip-action" title={action.title} aria-keyshortcuts={action.keys} aria-disabled={action.waiting || undefined} onClick={action.waiting ? undefined : action.run}
              onFocus={() => { actionFocused.current = true }} onBlur={event => { if (event.relatedTarget || event.currentTarget.isConnected) actionFocused.current = false }}>
              {action.icon && <Icon name={action.icon} spin={action.waiting} />}{action.label}
            </button></> : strip.lead ? <StripLeadText lead={strip.lead} /> : strip.text}
        </div> : null}
    {summaryFits && summary}
    {funnel && !gone && funnels && columnName !== undefined && rootRef.current && <ColumnFilterPopover key={funnel.column} source={funnels.source} target={funnel}
      columnName={columnName || '(No column name)'} filtered={funnels.filtered.has(funnel.column)} grid={rootRef.current} size={filterSize} onResized={filterResized} onClose={closeFunnel} />}
  </div>
}

/**
 * A grid that failed to render shows the render-error strip in its frame; Retry renders it again. It wraps the whole grid,
 * its source and the shell (ResultGrid, LiveGridPane), so a throw in either stays in the grid and Retry runs every effect.
 */
export class GridErrorBoundary extends Component<{ children: ReactNode; frameProps?: HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | number | undefined>; contents?: GridShellProps['contents'] }, { failed: boolean; attempt: number }> {
  state = { failed: false, attempt: 0 }
  static getDerivedStateFromError(): Partial<{ failed: boolean }> { return { failed: true } }
  componentDidCatch(error: Error, info: ErrorInfo): void { onUnexpectedError(Object.assign(error, { componentStack: info.componentStack })) }
  render(): ReactNode {
    if (this.state.failed) {
      return <div {...this.props.frameProps} className={'rg-frame failed' + (this.props.frameProps?.className ? ' ' + this.props.frameProps.className : '')}>
        <div className="rg-strip error" role="status">{failedText(this.props.contents)} <button onClick={() => this.setState(state => ({ failed: false, attempt: state.attempt + 1 }))}>Retry</button></div>
      </div>
    }
    return <ErrorBoundaryKey key={this.state.attempt}>{this.props.children}</ErrorBoundaryKey>
  }
}
const failedText = (contents: GridShellProps['contents']) => contents === 'rows' ? 'These rows could not be displayed.' : 'This result could not be displayed.'
function ErrorBoundaryKey({ children }: { children: ReactNode }) { return <>{children}</> }
