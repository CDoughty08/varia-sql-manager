import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { ResultColumn } from '../../../shared/contracts'
import { Emitter } from '../core/events'
import type { Disposable } from '../core/types'
import { windows } from '../core/windows'
import Icon from '../Icon'
import { buildColumnViewLayout, canPinColumn, MAX_PINNED_COLUMNS, type ColumnLayoutState } from './column-layout'
import { sqlTypeLabel } from './measure'
import { columnTitle } from './selection'

export interface ColumnPickerRequest {
  readonly tabId: string
  readonly entry?: string
  readonly anchor?: HTMLElement
  readonly at: number
}

const requestTtlMs = 2000

class ColumnPickerRequests {
  private readonly pending = new Map<string, ColumnPickerRequest>()
  private readonly emitter = new Emitter<string>()

  request(tabId: string, entry?: string, anchor?: HTMLElement, now = performance.now()): void {
    this.pending.set(tabId, { tabId, ...(entry ? { entry } : {}), ...(anchor ? { anchor } : {}), at: now })
    this.emitter.emit(tabId)
  }

  take(tabId: string, now = performance.now()): ColumnPickerRequest | undefined {
    const req = this.pending.get(tabId)
    this.pending.delete(tabId)
    return req && now - req.at <= requestTtlMs ? req : undefined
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
export default function ColumnPickerPopover({
  columns, layout, widths, viewportWidth, rowHeader = 0, anchor, id,
  onToggleVisible, onTogglePin, onMove, onJump, onShowAll, onUnpinAll, onResetOrder, onClose
}: ColumnPickerPopoverProps) {
  const autoId = useId()
  const popoverId = id ?? autoId
  const popoverRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const rowRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const [host, setHost] = useState<HTMLElement | undefined>()
  const [place, setPlace] = useState<CSSProperties | undefined>()
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState<string | undefined>()
  const [activeIndex, setActiveIndex] = useState(0)

  const totalColumns = columns.length
  const view = useMemo(() => buildColumnViewLayout(totalColumns, layout), [totalColumns, layout])
  const types = useMemo(() => columns.map(sqlTypeLabel), [columns])
  const filtered = useMemo(() => filterPickerColumns(view.pickerOrder, columns, types, query), [view.pickerOrder, columns, types, query])
  const searching = query.trim().length > 0

  const closeRef = useRef(onClose)
  closeRef.current = onClose

  // Mount portal in anchor's document body (supports popped-out Results windows).
  useLayoutEffect(() => {
    const doc = anchor?.ownerDocument ?? document
    setHost(doc.body)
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
    return () => { win?.removeEventListener('resize', update) }
  }, [anchor, host, filtered.length, notice])

  // Auto-focus search input on mount.
  useLayoutEffect(() => {
    if (!host) return
    searchRef.current?.focus({ preventScroll: true })
  }, [host])

  // Keep active index bounded when filter shrinks.
  useEffect(() => {
    if (activeIndex >= filtered.length) setActiveIndex(Math.max(0, filtered.length - 1))
  }, [activeIndex, filtered.length])

  // Close on outside pointerdown, window blur, or adoption into another window.
  useEffect(() => {
    if (!host) return
    const doc = anchor?.ownerDocument ?? document, win = doc.defaultView
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && (popoverRef.current?.contains(target) || anchor?.contains(target))) return
      closeRef.current(false)
    }
    const onBlur = () => closeRef.current(false)
    const adoption = windows.onDidAdopt(() => {
      if ((anchor?.ownerDocument ?? document).body !== host) closeRef.current(false)
    })
    doc.addEventListener('pointerdown', onPointerDown, true)
    win?.addEventListener('blur', onBlur)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      win?.removeEventListener('blur', onBlur)
      adoption.dispose()
    }
  }, [anchor, host])

  const focusRow = (idx: number) => {
    if (idx < 0 || idx >= filtered.length) return
    setActiveIndex(idx)
    rowRefs.current.get(filtered[idx])?.focus({ preventScroll: true })
  }

  const onPopoverKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (query && event.target === searchRef.current) {
        setQuery('')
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
    }
  }

  if (!host) return null

  const pinnedCount = view.pinnedCount
  const unpinnedOrder = view.pickerOrder.slice(pinnedCount)
  const hasCustomOrder = !!layout.order && layout.order.length > 0
  const summary = columnPickerSummary(view.visibleCount, totalColumns, pinnedCount)

  return createPortal(
    <div
      ref={popoverRef}
      id={popoverId}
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
          onChange={event => { setQuery(event.target.value); setActiveIndex(0) }}
          onKeyDown={onSearchKeyDown}
        />
        {query && (
          <button type="button" className="icon-button" aria-label="Clear column filter" title="Clear filter"
            onClick={() => { setQuery(''); searchRef.current?.focus({ preventScroll: true }) }}>
            <Icon name="close" />
          </button>
        )}
      </div>

      <div className="column-picker-actions">
        <button type="button" className="column-picker-action" disabled={view.hiddenCount === 0} onClick={() => { setNotice(undefined); onShowAll() }}>
          Show All
        </button>
        <button type="button" className="column-picker-action" disabled={pinnedCount === 0} onClick={() => { setNotice(undefined); onUnpinAll() }}>
          Unpin All
        </button>
        <button type="button" className="column-picker-action" disabled={!hasCustomOrder} onClick={() => { setNotice(undefined); onResetOrder() }}>
          Reset Order
        </button>
      </div>

      <div className="column-picker-list" role="list" aria-label="Result columns" onKeyDown={onListKeyDown}>
        {filtered.length === 0 ? (
          <div className="column-picker-empty">No matching columns.</div>
        ) : (
          filtered.map((colIndex, idx) => {
            const col = columns[colIndex]
            const name = columnTitle(col.name)
            const type = types[colIndex]
            const isHidden = view.isHidden(colIndex)
            const isPinned = view.isPinned(colIndex)
            const isLastVisible = !isHidden && view.visibleCount <= 1
            const pinCheck = isPinned ? { ok: true as const } : canPinColumn(layout, totalColumns, colIndex, widths, viewportWidth, rowHeader)
            const groupPos = isPinned ? view.pinnedDescriptors.indexOf(colIndex) : unpinnedOrder.indexOf(colIndex)
            const groupLen = isPinned ? pinnedCount : unpinnedOrder.length
            const canMoveUp = !searching && groupPos > 0
            const canMoveDown = !searching && groupPos >= 0 && groupPos < groupLen - 1

            return (
              <div key={colIndex} className={`column-picker-row${isPinned ? ' is-pinned' : ''}${isHidden ? ' is-hidden' : ''}`} role="listitem" data-column={colIndex}>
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
                  onFocus={() => setActiveIndex(idx)}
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
                    onClick={() => { setNotice(undefined); onMove(colIndex, -1) }}
                  >
                    <Icon name="arrow-up" />
                  </button>
                  <button
                    type="button"
                    className="icon-button column-picker-move"
                    aria-label={`Move ${name} down`}
                    title={searching ? 'Clear filter to reorder' : 'Move down'}
                    disabled={!canMoveDown}
                    onClick={() => { setNotice(undefined); onMove(colIndex, 1) }}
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
                      const res = onTogglePin(colIndex)
                      setNotice(res?.blockedReason)
                    }}
                  >
                    <Icon name={isPinned ? 'pinned' : 'pin'} />
                  </button>
                </div>
              </div>
            )
          })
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
}
