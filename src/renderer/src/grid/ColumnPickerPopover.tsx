import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { ResultColumn } from '../../../shared/contracts'
import { Emitter } from '../core/events'
import type { Disposable } from '../core/types'
import { observeResize, windows } from '../core/windows'
import Icon from '../Icon'
import { buildColumnViewLayout, MAX_PINNED_COLUMNS, normalizeColumnLayout, pinnedWidthCap, type ColumnLayoutState, type PinCheck } from './column-layout'
import { gridLimits as g } from './constants'
import { sqlTypeLabel } from './measure'
import { columnTitle } from './selection'
import { waitingQueryOf } from '../core/focus'

export interface ColumnPickerRequest {
  readonly tabId: string
  readonly entry: string
  /** Result handle, query run and orientation must still match, including for clicks before React redraws. */
  readonly current: () => boolean
  /** New input or navigation cancels the initial focus. The picker’s own keystrokes must not cancel clicks. */
  readonly canFocus: () => boolean
}

const requestTtlMs = 2000

class ColumnPickerRequests {
  // Like deferred focus, only the last request can win. A toolbar may never mount if its tab closes.
  private pending?: ColumnPickerRequest
  private expiry?: ReturnType<typeof setTimeout>
  private readonly emitter = new Emitter<string>()

  request(request: ColumnPickerRequest): void {
    clearTimeout(this.expiry)
    this.pending = request
    this.expiry = setTimeout(() => { this.pending = undefined }, requestTtlMs)
    this.emitter.emit(request.tabId)
  }

  take(tabId: string): ColumnPickerRequest | undefined {
    const req = this.pending
    if (req?.tabId !== tabId) return undefined
    clearTimeout(this.expiry)
    this.pending = undefined
    return req.current() && req.canFocus() ? req : undefined
  }

  subscribe(listener: (tabId: string) => void): Disposable {
    return this.emitter.subscribe(listener)
  }
}

/** Coordinates `output.columnPicker` command invocations (palette, context menu, More menu) with ResultsToolbar's popover. */
export const columnPickerRequests = new ColumnPickerRequests()

export interface ColumnPickerPopoverProps {
  /** Base data columns of the active result set (protocol hidden suffix columns already excluded via `visibleColumnCount`). */
  readonly columns: readonly ResultColumn[]
  /** Current user column layout state (pinned, hidden, reordered). */
  readonly layout: ColumnLayoutState
  /** Current column widths (base descriptor indexed) and viewport width for 60%-width pin cap enforcement. */
  readonly widths?: ArrayLike<number>
  readonly viewportWidth?: number
  readonly rowHeader?: number
  /** Trigger element to anchor below (and restore focus to on Escape). */
  readonly anchor: HTMLElement | null
  readonly id?: string
  readonly tabId?: string
  canFocus?(): boolean
  onToggleVisible(column: number): void
  onTogglePin(column: number): { readonly blockedReason?: string } | void
  onMove(column: number, direction: -1 | 1): void
  onJump(column: number): void
  onShowAll(): void
  onUnpinAll(): void
  onResetOrder(): void
  onClose(restoreFocus?: boolean): void
}

const popoverMargin = 8
/** Fixed row height (in px) matching `.column-picker-row` (`calc(var(--varia-row) + 2px)` = 24px). */
export const PICKER_ROW_HEIGHT = 24
const PICKER_VIEWPORT_HEIGHT = 280
const PICKER_OVERSCAN = 6

/** Formats the picker header summary badge (e.g. "12 / 48 visible · 2 pinned"). */
export function columnPickerSummary(visibleCount: number, totalCount: number, pinnedCount: number): string {
  const parts: string[] = [[`${visibleCount} / ${totalCount}`, 'visible'].join(' ')]
  if (pinnedCount > 0) parts.push(`${pinnedCount} pinned`)
  return parts.join(' · ')
}

/** Filters base column indices in picker order by case-insensitive substring match on column name or SQL data type. */
export function filterPickerColumns(
  pickerOrder: readonly number[],
  columns: readonly ResultColumn[],
  types: readonly string[],
  query: string
): readonly number[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return pickerOrder
  return pickerOrder.filter(index => {
    const col = columns[index]
    if (!col) return false
    const haystack = `${columnTitle(col.name)} ${types[index] ?? col.dataType}`.toLowerCase()
    return words.every(word => haystack.includes(word))
  })
}

/**
 * Floating `.state-chip-popover` for managing result grid columns: live search by name & SQL type,
 * visibility checkboxes (protecting the last visible column), pin/unpin toggles (enforcing the 8-col / 60%-width cap),
 * move up/down reordering, click-to-jump scrolling, and Show All / Unpin All / Reset Order quick actions.
 */
const ColumnPickerPopover = memo(function ColumnPickerPopover({
  columns, layout, widths, viewportWidth, rowHeader = 0, anchor, id, tabId, canFocus,
  onToggleVisible, onTogglePin, onMove, onJump, onShowAll, onUnpinAll, onResetOrder, onClose
}: ColumnPickerPopoverProps) {
  const autoId = useId()
  const popoverId = id ?? autoId
  const popoverRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const pendingFocusRef = useRef<number | undefined>(undefined)
  const pendingFocusIndexRef = useRef<number | undefined>(undefined)
  const [host, setHost] = useState<HTMLElement | undefined>()
  const [place, setPlace] = useState<CSSProperties | undefined>()
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState<string | undefined>()
  const [activeIndex, setActiveIndex] = useState(0)
  const [scrollTop, setScrollTop] = useState(0)
  const [rowHeight, setRowHeight] = useState(PICKER_ROW_HEIGHT)

  const totalColumns = columns.length
  const normalized = useMemo(() => normalizeColumnLayout(totalColumns, layout), [totalColumns, layout])
  const view = useMemo(() => buildColumnViewLayout(totalColumns, normalized), [totalColumns, normalized])
  const types = useMemo(() => columns.map(sqlTypeLabel), [columns])
  const filtered = useMemo(() => filterPickerColumns(view.pickerOrder, columns, types, query), [view.pickerOrder, columns, types, query])
  const searching = query.trim().length > 0

  // Precompute pinned budget and group position maps once per layout change so every visible row renders in O(1).
  const pinBudget = useMemo(() => {
    if (view.pinnedCount >= MAX_PINNED_COLUMNS) {
      return { full: true as const, message: `At most ${MAX_PINNED_COLUMNS} columns can be pinned at once.`, used: 0, cap: 0 }
    }
    if (!widths || viewportWidth === undefined || viewportWidth <= 0) {
      return { full: false as const, message: '', used: 0, cap: Number.POSITIVE_INFINITY }
    }
    const cap = pinnedWidthCap(viewportWidth, rowHeader)
    let used = 0
    for (const col of view.pinnedDescriptors) {
      used += Number.isFinite(widths[col]) ? widths[col] : g.columnMinWidth
    }
    return { full: false as const, message: '', used, cap }
  }, [view, widths, viewportWidth, rowHeader])

  const { pinnedPos, unpinnedPos, unpinnedCount } = useMemo(() => {
    const pMap = new Map<number, number>()
    for (let i = 0; i < view.pinnedDescriptors.length; i++) pMap.set(view.pinnedDescriptors[i], i)
    const uMap = new Map<number, number>()
    let u = 0
    for (let i = view.pinnedCount; i < view.pickerOrder.length; i++) uMap.set(view.pickerOrder[i], u++)
    return { pinnedPos: pMap, unpinnedPos: uMap, unpinnedCount: u }
  }, [view])

  const totalHeight = filtered.length * rowHeight
  const maxScroll = Math.max(0, totalHeight - PICKER_VIEWPORT_HEIGHT)
  const clampedScroll = Math.min(scrollTop, maxScroll)
  const visibleRows = Math.ceil(PICKER_VIEWPORT_HEIGHT / rowHeight)
  const startIndex = Math.max(0, Math.floor(clampedScroll / rowHeight) - PICKER_OVERSCAN)
  const endIndex = Math.min(filtered.length, startIndex + visibleRows + PICKER_OVERSCAN * 2)
  const topPad = startIndex * rowHeight
  const bottomPad = (filtered.length - endIndex) * rowHeight

  const closeRef = useRef(onClose)
  closeRef.current = onClose

  // Mount in the owning query’s window and sync row height to `--varia-row`.
  useLayoutEffect(() => {
    const doc = anchor?.ownerDocument ?? document
    setHost(doc.body)
    const win = doc.defaultView ?? window
    const raw = Number.parseFloat(win.getComputedStyle(doc.documentElement).getPropertyValue('--varia-row'))
    const next = Number.isFinite(raw) && raw > 0 ? Math.round(raw) + 2 : PICKER_ROW_HEIGHT
    setRowHeight(prev => (prev === next ? prev : next))
  }, [anchor])

  // Position below the anchor (or above if space below is tighter), clamped inside the window viewport.
  useLayoutEffect(() => {
    if (!host) return
    const popover = popoverRef.current
    if (!popover) return
    const update = () => {
      const doc = anchor?.ownerDocument ?? document
      const win = doc.defaultView ?? window
      const width = Math.max(popover.offsetWidth, 340)
      const height = popover.offsetHeight || popover.scrollHeight || 320
      if (!anchor || !anchor.isConnected || win.getComputedStyle(anchor).display === 'none') {
        const left = Math.max(popoverMargin, Math.round((win.innerWidth - width) / 2))
        const top = Math.max(popoverMargin, Math.round(win.innerHeight * 0.15))
        setPlace({ left, top })
        return
      }
      const rect = anchor.getBoundingClientRect()
      const maxLeft = Math.max(popoverMargin, win.innerWidth - width - popoverMargin)
      const left = Math.max(popoverMargin, Math.min(rect.right - width, maxLeft))
      const below = win.innerHeight - popoverMargin - (rect.bottom + 4)
      const above = rect.top - 4 - popoverMargin
      const next: CSSProperties = below >= height || below >= above
        ? { left, top: Math.max(popoverMargin, rect.bottom + 4) }
        : { left, bottom: Math.max(popoverMargin, win.innerHeight - (rect.top - 4)) }
      setPlace(prev => prev && prev.left === next.left && prev.top === next.top && prev.bottom === next.bottom ? prev : next)
    }
    update()
    const win = (anchor?.ownerDocument ?? document).defaultView
    win?.addEventListener('resize', update)
    // The layout moves under it (a sash, a group closing, while its query waited at its cost prompt): it follows its button.
    const owner = anchor?.closest('[data-output-owner]')
    const moved = owner ? observeResize(owner, update) : undefined
    return () => { win?.removeEventListener('resize', update); moved?.dispose() }
  }, [anchor, host, filtered.length, notice])

  // The initial render is hidden until positioned. Do not move focus again when filtering or resizing.
  const focused = useRef(false)
  useLayoutEffect(() => {
    if (!place || focused.current) return
    focused.current = true
    if (canFocus && !canFocus()) { closeRef.current(false); return }
    searchRef.current?.focus({ preventScroll: true })
  }, [place, canFocus])

  // Keep active index bounded when filter shrinks.
  useEffect(() => {
    if (activeIndex >= filtered.length) setActiveIndex(Math.max(0, filtered.length - 1))
  }, [activeIndex, filtered.length])

  const updateQuery = (next: string) => {
    pendingFocusRef.current = undefined
    pendingFocusIndexRef.current = undefined
    setQuery(next)
    setActiveIndex(0)
    setScrollTop(0)
    if (listRef.current) listRef.current.scrollTop = 0
  }

  // Close on outside pointerdown, window blur, or adoption into another window.
  useEffect(() => {
    if (!host) return
    const doc = anchor?.ownerDocument ?? document, win = doc.defaultView
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && (popoverRef.current?.contains(target) || anchor?.contains(target))) return
      // Set aside while its query's BigQuery cost prompt asks: it comes back as it was once answered.
      if (waitingQueryOf(anchor)) return
      closeRef.current(false)
    }
    const onDismiss = () => closeRef.current(false)
    const onBlur = () => { if (!waitingQueryOf(anchor)) closeRef.current(false) }
    const owner = anchor?.closest('[data-output-owner]')
    owner?.addEventListener('varia-dismiss-output', onDismiss)
    const adoption = windows.onDidAdopt(() => {
      if ((anchor?.ownerDocument ?? document).body !== host) closeRef.current(false)
    })
    doc.addEventListener('pointerdown', onPointerDown, true)
    win?.addEventListener('blur', onBlur)
    return () => {
      owner?.removeEventListener('varia-dismiss-output', onDismiss)
      doc.removeEventListener('pointerdown', onPointerDown, true)
      win?.removeEventListener('blur', onBlur)
      adoption.dispose()
    }
  }, [anchor, host])

  // Restore focus after keyboard scrolling, reordering, or pinning unmounts or disables a virtualized row control.
  useLayoutEffect(() => {
    const pending = pendingFocusRef.current
    if (pending !== undefined) {
      const node = rowRefs.current.get(pending)
      if (node) {
        pendingFocusRef.current = undefined
        node.focus({ preventScroll: true })
        return
      }
    }
    const pendingIdx = pendingFocusIndexRef.current
    if (pendingIdx !== undefined) {
      pendingFocusIndexRef.current = undefined
      const doc = anchor?.ownerDocument ?? document
      const activeEl = doc.activeElement
      const lostFocus = !popoverRef.current?.contains(activeEl) || activeEl?.matches('button:disabled')
      if (lostFocus) {
        const clamped = Math.max(0, Math.min(filtered.length - 1, pendingIdx))
        const replacement = filtered.length > 0 ? rowRefs.current.get(filtered[clamped]) : undefined
        if (replacement) {
          setActiveIndex(clamped)
          replacement.focus({ preventScroll: true })
        } else {
          searchRef.current?.focus({ preventScroll: true })
        }
      }
    }
  }, [anchor, startIndex, endIndex, filtered, view])

  const ensureRowInView = (idx: number) => {
    const list = listRef.current
    if (!list) return
    const rowTop = idx * rowHeight
    const rowBottom = rowTop + rowHeight
    const viewH = list.clientHeight || PICKER_VIEWPORT_HEIGHT
    let nextScroll = list.scrollTop
    if (rowTop < nextScroll) nextScroll = rowTop
    else if (rowBottom > nextScroll + viewH) nextScroll = rowBottom - viewH
    if (nextScroll !== list.scrollTop) list.scrollTop = nextScroll
    if (nextScroll !== scrollTop) setScrollTop(nextScroll)
  }

  const focusRow = (idx: number) => {
    if (idx < 0 || idx >= filtered.length) return
    setActiveIndex(idx)
    const colIndex = filtered[idx]
    ensureRowInView(idx)
    const existing = rowRefs.current.get(colIndex)
    if (existing) {
      pendingFocusRef.current = undefined
      existing.focus({ preventScroll: true })
    } else {
      pendingFocusRef.current = colIndex
    }
  }

  const onPopoverKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (query && event.target === searchRef.current) {
        updateQuery('')
        setNotice(undefined)
        return
      }
      onClose(true)
    }
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'ArrowDown' && filtered.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      focusRow(0)
    } else if (event.key === 'Enter' && filtered.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      const col = filtered[Math.min(activeIndex, filtered.length - 1)]
      onJump(col)
      onClose(false)
    }
  }

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (filtered.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      focusRow((activeIndex + 1) % filtered.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      if (activeIndex === 0) searchRef.current?.focus({ preventScroll: true })
      else focusRow(activeIndex - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      event.stopPropagation()
      focusRow(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      focusRow(filtered.length - 1)
    } else if (event.key === 'PageDown') {
      event.preventDefault()
      event.stopPropagation()
      focusRow(Math.min(filtered.length - 1, activeIndex + Math.max(1, visibleRows)))
    } else if (event.key === 'PageUp') {
      event.preventDefault()
      event.stopPropagation()
      focusRow(Math.max(0, activeIndex - Math.max(1, visibleRows)))
    }
  }

  if (!host) return null

  const pinnedCount = view.pinnedCount
  const hasCustomOrder = !!normalized.order && normalized.order.length > 0
  const summary = columnPickerSummary(view.visibleCount, totalColumns, pinnedCount)

  const renderedRows = []
  for (let idx = startIndex; idx < endIndex; idx++) {
    const colIndex = filtered[idx]
    const col = columns[colIndex]
    if (!col) continue
    const name = columnTitle(col.name)
    const type = types[colIndex]
    const isHidden = view.isHidden(colIndex)
    const isPinned = view.isPinned(colIndex)
    const isLastVisible = !isHidden && view.visibleCount <= 1
    let pinCheck: PinCheck
    if (isPinned) {
      pinCheck = { ok: true }
    } else if (pinBudget.full) {
      pinCheck = { ok: false, reason: 'max-count', message: pinBudget.message }
    } else if (widths && Number.isFinite(pinBudget.cap)) {
      const candidate = Number.isFinite(widths[colIndex]) ? widths[colIndex] : g.columnMinWidth
      pinCheck = pinBudget.used + candidate > pinBudget.cap
        ? { ok: false, reason: 'max-width', message: 'Pinned columns cannot exceed 60% of the grid width.' }
        : { ok: true }
    } else {
      pinCheck = { ok: true }
    }
    const groupPos = isPinned ? (pinnedPos.get(colIndex) ?? -1) : (unpinnedPos.get(colIndex) ?? -1)
    const groupLen = isPinned ? pinnedCount : unpinnedCount
    const canMoveUp = !searching && groupPos > 0
    const canMoveDown = !searching && groupPos >= 0 && groupPos < groupLen - 1

    renderedRows.push(
      <div
        key={colIndex}
        className={`column-picker-row${isPinned ? ' is-pinned' : ''}${isHidden ? ' is-hidden' : ''}`}
        role="listitem"
        aria-setsize={filtered.length}
        aria-posinset={idx + 1}
        data-column={colIndex}
        style={{ height: rowHeight }}
        onFocus={() => setActiveIndex(idx)}
      >
        <input
          type="checkbox"
          className="column-picker-check"
          checked={!isHidden}
          disabled={isLastVisible}
          aria-label={`Show ${name}`}
          title={isLastVisible ? 'At least one column must remain visible.' : isHidden ? `Show ${name}` : `Hide ${name}`}
          onChange={() => { setNotice(undefined); onToggleVisible(colIndex) }}
        />
        <button
          ref={node => { if (node) rowRefs.current.set(colIndex, node); else rowRefs.current.delete(colIndex) }}
          type="button"
          className="column-picker-jump"
          title={isHidden ? `Show and jump to ${name}` : `Jump to ${name}`}
          onClick={() => { onJump(colIndex); onClose(false) }}
        >
          <span className="column-picker-name">{name}</span>
          <span className="column-picker-type">{type}</span>
        </button>
        <div className="column-picker-controls">
          <button
            type="button"
            className="icon-button column-picker-move"
            aria-label={`Move ${name} up`}
            title={searching ? 'Clear filter to reorder' : 'Move up'}
            disabled={!canMoveUp}
            onClick={() => {
              setNotice(undefined)
              const targetIdx = Math.max(0, idx - 1)
              ensureRowInView(targetIdx)
              setActiveIndex(targetIdx)
              pendingFocusIndexRef.current = targetIdx
              onMove(colIndex, -1)
            }}
          >
            <Icon name="arrow-up" />
          </button>
          <button
            type="button"
            className="icon-button column-picker-move"
            aria-label={`Move ${name} down`}
            title={searching ? 'Clear filter to reorder' : 'Move down'}
            disabled={!canMoveDown}
            onClick={() => {
              setNotice(undefined)
              const targetIdx = Math.min(filtered.length - 1, idx + 1)
              ensureRowInView(targetIdx)
              setActiveIndex(targetIdx)
              pendingFocusIndexRef.current = targetIdx
              onMove(colIndex, 1)
            }}
          >
            <Icon name="arrow-down" />
          </button>
          <button
            type="button"
            className={`icon-button column-picker-pin${isPinned ? ' active' : ''}`}
            aria-label={isPinned ? `Unpin ${name}` : `Pin ${name}`}
            aria-pressed={isPinned}
            disabled={!isPinned && !pinCheck.ok}
            title={isPinned ? `Unpin ${name}` : pinCheck.ok ? `Pin ${name} to left` : pinCheck.message}
            onClick={() => {
              pendingFocusIndexRef.current = idx
              const res = onTogglePin(colIndex)
              if (res?.blockedReason) pendingFocusIndexRef.current = undefined
              setNotice(res?.blockedReason)
            }}
          >
            <Icon name={isPinned ? 'pinned' : 'pin'} />
          </button>
        </div>
      </div>
    )
  }

  return createPortal(
    <div
      ref={popoverRef}
      data-output-owner={tabId}
      id={popoverId}
      tabIndex={-1}
      className="state-chip-popover column-picker-popover"
      role="dialog"
      aria-label="Columns"
      style={place ?? { visibility: 'hidden' }}
      onKeyDown={onPopoverKeyDown}
    >
      <div className="column-picker-head">
        <span className="column-picker-title">Columns</span>
        <span className="column-picker-count">{summary}</span>
        <button type="button" className="icon-button column-picker-close" aria-label="Close columns picker" title="Close (Escape)" onClick={() => onClose(true)}>
          <Icon name="close" />
        </button>
      </div>

      <div className="column-picker-search">
        <Icon name="search" />
        <input
          ref={searchRef}
          type="text"
          spellCheck={false}
          maxLength={256}
          aria-label="Filter columns by name or type"
          placeholder="Filter columns by name or type…"
          value={query}
          onChange={event => updateQuery(event.target.value)}
          onKeyDown={onSearchKeyDown}
        />
        {query && (
          <button type="button" className="icon-button" aria-label="Clear column filter" title="Clear filter"
            onClick={() => { updateQuery(''); searchRef.current?.focus({ preventScroll: true }) }}>
            <Icon name="close" />
          </button>
        )}
      </div>

      <div className="column-picker-actions">
        <button type="button" className="column-picker-action" disabled={view.hiddenCount === 0} onClick={() => { setNotice(undefined); onShowAll(); searchRef.current?.focus({ preventScroll: true }) }}>
          Show All
        </button>
        <button type="button" className="column-picker-action" disabled={pinnedCount === 0} onClick={() => { setNotice(undefined); onUnpinAll(); searchRef.current?.focus({ preventScroll: true }) }}>
          Unpin All
        </button>
        <button type="button" className="column-picker-action" disabled={!hasCustomOrder} onClick={() => { setNotice(undefined); onResetOrder(); searchRef.current?.focus({ preventScroll: true }) }}>
          Reset Order
        </button>
      </div>

      <div
        ref={listRef}
        className="column-picker-list"
        role="list"
        aria-label="Result columns"
        onScroll={event => setScrollTop(event.currentTarget.scrollTop)}
        onKeyDown={onListKeyDown}
      >
        {filtered.length === 0 ? (
          <div className="column-picker-empty">No matching columns.</div>
        ) : (
          <>
            {topPad > 0 && <div aria-hidden="true" style={{ height: topPad, flex: 'none' }} />}
            {renderedRows}
            {bottomPad > 0 && <div aria-hidden="true" style={{ height: bottomPad, flex: 'none' }} />}
          </>
        )}
      </div>

      {(notice || pinnedCount >= MAX_PINNED_COLUMNS) && (
        <div className="column-picker-note" role="status">
          {notice ?? `Pinned limit reached (${MAX_PINNED_COLUMNS} of ${MAX_PINNED_COLUMNS} columns).`}
        </div>
      )}
    </div>,
    host
  )
})

export default ColumnPickerPopover
