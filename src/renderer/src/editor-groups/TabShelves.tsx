import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { OVERFLOW_WRAP_TABS_CLASS, type DockviewGroupPanel } from 'dockview-react'
import { windowGroupId, type EditorTabRows } from '../../../shared/editor-groups'
import { environmentTag } from '../../../shared/environments'
import type { IconId } from '../../../shared/icons'
import { defaultDensity, densities } from '../../../shared/theme/metrics'
import type { WorkspaceId } from '../../../shared/workspace'
import { focusGivenBack, isElement } from '../core/focus'
import { observeResize, watchCovered, windowOf } from '../core/windows'
import { useWorkbench } from '../core/WorkbenchContext'
import type { Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import type { QueryTab } from '../documents'
import EnvironmentTag from '../EnvironmentTag'
import Icon from '../Icon'
import type { EditorGroupService } from '../services/editor-groups'
import { afterPointer } from './pointer'
import type { ExternalStore, TabDialect, TabDocumentItem, TabDocumentSnapshot, TabMarks, TabRenameHost } from './tab-document-host'

const tabWidth = 196, maxTabWidth = 252
/** A tab with less than this of its right end in view has its Close out of it. */
const closeWidth = 24
/** The place for the count of tabs out of view, and the group width under which a lone tab, never out of view, takes it for its name. */
const countWidth = 40, roomyGroup = 280
const wheelGestureMs = 220
/** Whether `slot` itself went to another place among the tabs both orders have, so not when others closed, opened or moved past it. */
function movedItself(slot: string, before: readonly string[], now: readonly string[]): boolean {
  const old = before.filter(value => now.includes(value)), kept = now.filter(value => before.includes(value)), rest = (order: string[]) => order.filter(value => value !== slot).join('\n')
  return old.indexOf(slot) !== kept.indexOf(slot) && rest(old) === rest(kept)
}
const feedbackMs = 1400

export interface ShelfFeedback {
  readonly pinned: boolean
  readonly message: string
  readonly top: number
}

/** Minimal tab fields `TabShelves` needs to position shelves and render overflow popovers. */
export interface ShelfTabItem {
  readonly id: string
  readonly name: string
  readonly pinned?: boolean
  readonly tooltip?: string
  readonly overflowTooltip?: string
  readonly overflowKey?: string
  readonly overflowBadge?: string
  readonly icon?: IconId
  readonly iconLabel?: string
  readonly dialect?: TabDialect
  readonly readOnly?: boolean
  readonly busy?: boolean
  readonly dirty?: boolean
}

export interface ShelfState<TTab extends ShelfTabItem = ShelfTabItem> {
  readonly pinned: boolean
  readonly top: number
  readonly height: number
  readonly rows: number
  readonly limit: number
  readonly scrollTop: number
  readonly viewportHeight: number
  readonly cellWidth: number
  readonly overflowLeft: number
  readonly overflowTop: number
  readonly hidden: readonly TTab[]
}

/** Workspace-agnostic host contract injected into `TabShelfLayout` and `TabShelves`. */
export interface TabShelfAdapter<TTab extends ShelfTabItem = TabDocumentItem> {
  readonly workspace: WorkspaceId
  readonly overflowNoun: string
  readonly editorGroups: Pick<EditorGroupService, 'getTabRows' | 'setTabRows' | 'subscribe' | 'registerTabRows'>
  readonly store: Pick<ExternalStore<TabDocumentSnapshot>, 'subscribe'>
  readonly tabRename?: Pick<TabRenameHost, 'getSnapshot' | 'subscribe'>
  readonly useTabMarks?: (id: string) => TabMarks
  get(id: string): TTab | undefined
}

/** Computes SQL-specific overflow tooltip, change-detection key, and badge from a `QueryTab`. */
export function sqlOverflowInfo(tab: QueryTab): { readonly overflowTooltip: string; readonly overflowKey: string; readonly overflowBadge?: string } {
  const enabledTargets = tab.multiMode === 'same' ? (tab.multiTargets ?? []).filter(target => target.enabled).length : 0
  const multiHint = tab.multiMode === 'cross'
    ? 'Cross-Engine SELECT'
    : tab.multiMode === 'same'
      ? `${enabledTargets} ${enabledTargets === 1 ? 'target' : 'targets'}`
      : undefined
  const overflowTooltip = [tab.file?.path ?? tab.name, multiHint].filter(Boolean).join(' · ')
  const overflowKey = `${tab.name}\0${tab.multiMode ?? ''}\0${enabledTargets}\0${tab.file?.path ?? ''}`
  return { overflowTooltip, overflowKey, ...(tab.multiMode ? { overflowBadge: tab.multiMode } : {}) }
}

/** Default SQL Workbench shelf adapter used when callers omit an explicit `TabShelfAdapter`. */
function defaultSqlShelfAdapter(workbench: Workbench): TabShelfAdapter<QueryTab & ShelfTabItem> {
  return {
    workspace: 'sql',
    overflowNoun: 'query',
    editorGroups: workbench.editorGroups,
    store: { subscribe: listener => workbench.documents.subscribe(listener) },
    tabRename: workbench.tabRename,
    get: id => {
      const tab = workbench.documents.get(id)
      return tab ? { ...tab, ...sqlOverflowInfo(tab) } : undefined
    }
  }
}

/**
 * Two shelves over the group's original native tab elements. Keeping their parent and Dockview's wrapped-tab hit
 * testing preserves roving focus, dragging between rows and groups, and splitting.
 */
export class TabShelfLayout<TTab extends ShelfTabItem = ShelfTabItem> {
  readonly list: HTMLElement
  private readonly header: HTMLElement
  private readonly adapter: TabShelfAdapter<TTab>
  private rows: EditorTabRows
  private readonly offsets = { pinned: 0, unpinned: 0 }
  private scrollTop = 0
  private contentHeight = 0
  private viewportHeight = 0
  private verticalReveal?: { key: string; rest: string; active?: string; focused?: string; focusedIndex: number }
  private feedbackTimer?: ReturnType<typeof setTimeout>
  private readonly reveal = new Map<boolean, string>()
  private membership = ''
  private shelves: ShelfState<TTab>[] = []
  private signature = ''
  private frame = 0
  private frameView?: Window
  private disposed = false
  private readonly visible = new Map<boolean, readonly string[]>()
  private frozen?: ReadonlyMap<boolean, readonly string[]>
  private pointerInside = false
  private lastWidth = 0
  /** The tabs in order, each as its row and id (`slotOf`): a tab that is pinned or unpinned leaves one row and is new in the other. */
  private lastOrder: readonly string[] = []
  /** The strip before the closes of this frame: Dockview moves a tab by taking it out and putting it in again, which undoes them. */
  private beforeClose?: { readonly order: readonly string[]; readonly held?: number; readonly offsets: { pinned: number; unpinned: number }; readonly reveal: ReadonlyMap<boolean, string>; readonly revealDue: boolean }
  /** Where each tab's row was in the stack at the last layout. */
  private tops: ReadonlyMap<string, number> = new Map()
  private lastCellWidth = 0
  /** The tabs' width while a close under the pointer holds it and the scroll position. */
  private heldCellWidth?: number
  /** From such a close until the next frame, in which another tab becomes the active one. */
  private settling = false
  /** That tab was not brought into view, so that nothing moved; it is once the hold ends. */
  private revealDue = false
  /** Set while the keyboard comes to a tab: given back by a menu or dialog, or new there by a key, a press, a script or a screen reader. */
  private arrival?: 'new' | 'returned'
  /** What had the keyboard when the user went to another window: it is still the active element, and gets `focusin` again on the way back. */
  private leftWindowWith?: EventTarget
  private readonly pointer: ReturnType<typeof afterPointer>
  private gesture?: { pinned: boolean; x: number; y: number; last: number; total: number; control?: number }
  private readonly disposables: { dispose(): void }[] = []

  private readonly groupKey: string
  constructor(
    private readonly group: DockviewGroupPanel,
    private readonly workbench: Workbench,
    private readonly changed: (shelves: ShelfState<TTab>[], outside: readonly TTab[]) => void,
    private readonly feedback: (feedback: ShelfFeedback | undefined) => void = () => {},
    groupKey = group.id,
    adapter?: TabShelfAdapter<TTab>
  ) {
    this.groupKey = groupKey
    this.adapter = adapter ?? (defaultSqlShelfAdapter(workbench) as unknown as TabShelfAdapter<TTab>)
    this.rows = { ...this.adapter.editorGroups.getTabRows(groupKey) }
    this.list = group.model.tabsListElement
    this.header = this.list.closest<HTMLElement>('.dv-tabs-and-actions-container')!
    this.list.classList.add('query-shelves', OVERFLOW_WRAP_TABS_CLASS)
    this.header.classList.add('query-shelves-header')
    const view = windowOf(this.list)
    this.pointer = afterPointer(view)
    const resize = observeResize([this.list, group.element], () => this.schedule())
    // A new tab's React content can arrive after the group's panel list changes; ignore inner dirty-dot/spinner mutations.
    const Observer = view.MutationObserver ?? MutationObserver
    const affectsTabSlots = (records: readonly MutationRecord[]): boolean => {
      for (const record of records) {
        if (record.target === this.list) return true
        for (const node of record.addedNodes) {
          if (isElement(node) && (node.hasAttribute('data-tab-id') || node.querySelector('[data-tab-id]'))) return true
        }
        for (const node of record.removedNodes) {
          if (isElement(node) && (node.hasAttribute('data-tab-id') || node.querySelector('[data-tab-id]'))) return true
        }
      }
      return false
    }
    const mutations = new Observer(records => { if (affectsTabSlots(records)) this.schedule() })
    mutations.observe(this.list, { childList: true, subtree: true })
    group.element.addEventListener('wheel', this.wheel, { passive: false, capture: true })
    this.list.addEventListener('pointerdown', this.pressed, true)
    this.list.addEventListener('pointerdown', this.freeze, true)
    this.list.addEventListener('pointerenter', this.pointerEntered)
    this.list.addEventListener('pointerleave', this.pointerLeft)
    this.list.addEventListener('scroll', this.resetScroll)
    this.list.addEventListener('focusin', this.focusArrived)
    this.list.addEventListener('focusout', this.focusLeft)
    this.disposables.push(
      group.api.onDidActivePanelChange(() => this.refresh()),
      { dispose: this.adapter.store.subscribe(() => this.schedule()) },
      ...this.adapter.tabRename ? [{ dispose: this.adapter.tabRename.subscribe(() => this.refresh()) }] : [],
      { dispose: workbench.theme.subscribe(() => this.schedule()) },
      { dispose: this.adapter.editorGroups.subscribe(() => {
        const rows = this.adapter.editorGroups.getTabRows(groupKey)
        if (rows.pinned === this.rows.pinned && rows.unpinned === this.rows.unpinned) return
        this.rows = { ...rows }
        this.refresh()
      }) },
      this.adapter.editorGroups.registerTabRows(groupKey, (pinned, delta) => {
        const shelf = this.shelves.find(value => value.pinned === pinned)
        if (shelf) this.setRows(pinned, shelf.rows + delta)
      }, (pinned, delta) => {
        const shelf = this.shelves.find(value => value.pinned === pinned)
        return !!shelf && (delta > 0 ? shelf.rows < shelf.limit : shelf.rows > 1)
      }),
      resize,
      { dispose: () => { mutations.disconnect() } }
    )
    this.refresh()
  }

  private schedule(): void {
    if (!this.frame && !this.disposed) {
      const view = windowOf(this.list)
      this.frameView = view
      this.frame = view.requestAnimationFrame(() => { this.frame = 0; this.frameView = undefined; this.refresh(); this.settling = false; this.beforeClose = undefined })
    }
  }

  private resetScroll = () => { this.list.scrollLeft = 0; this.list.scrollTop = 0 }

  private pointerEntered = (): void => { this.pointerInside = true }

  private pointerLeft = (): void => {
    this.pointerInside = false
    if (this.heldCellWidth !== undefined) {
      this.release()
      this.refresh()
    }
  }

  /** The hold starts with the press that closes a tab: until the tab is gone the keyboard moves and its session ends. */
  private pressed = (event: PointerEvent): void => {
    const target = event.target
    if (!this.pointerInside || !this.lastCellWidth || !isElement(target) || target.closest('.tab-rename')) return
    if (event.button === 0 ? target.closest('.tab-close') : event.button === 1 && target.closest('.dv-tab')) this.heldCellWidth ??= this.lastCellWidth
  }

  private focusLeft = (event: FocusEvent): void => {
    this.leftWindowWith = event.target && event.target === this.list.ownerDocument.activeElement ? event.target : undefined
  }

  private focusArrived = (event: FocusEvent): void => {
    const back = event.target === this.leftWindowWith && !event.relatedTarget
    this.leftWindowWith = undefined
    if (isElement(event.target) && event.target.closest('.dv-tab')) this.arrival = back || focusGivenBack(event) ? 'returned' : 'new'
    this.refresh()
    this.arrival = undefined
  }

  private release(): void {
    this.heldCellWidth = undefined
    if (this.revealDue) { this.reveal.clear(); this.verticalReveal = undefined }
    this.revealDue = this.settling = false
    this.beforeClose = undefined
  }

  private freeze = (event: PointerEvent): void => {
    const target = event.target
    if (this.frozen || event.button !== 0 || !isElement(target) || target.closest('.tab-pin, .tab-close, .tab-rename') || !target.closest('.dv-tab')) return
    const id = target.closest('.dv-tab')?.querySelector<HTMLElement>('[data-tab-id]')?.dataset.tabId
    // Dockview activates a tab on pointerdown, before its drag starts. Keep the other visible targets in place.
    const frozen = this.frozen = new Map(this.visible)
    // Use the shared release helper so native drop handlers finish before the next layout, including cross-group moves.
    this.pointer.then(() => {
      if (this.frozen !== frozen) return
      this.frozen = undefined
      // A click on the already-active tab must also reveal actions clipped by manual scrolling.
      const tab = id && this.group.panels.some(panel => panel.id === id) && this.adapter.get(id)
      if (tab) this.reveal.delete(!!tab.pinned)
      this.verticalReveal = undefined
      this.refresh()
    })
  }

  readonly refresh = (): void => {
    if (this.disposed) return
    this.fitCount()
    // Batch all geometric reads up front before any DOM style writes to avoid forced synchronous layouts.
    const width = this.list.clientWidth
    if (!width) return
    const view = windowOf(this.list)
    const rowHeight = parseFloat(view.getComputedStyle(this.list).getPropertyValue('--varia-documentTab')) || densities[defaultDensity].documentTab
    const groupHeight = this.group.element.clientHeight
    const headerTop = this.header.offsetTop
    const divided = this.dividers()
    const tabs = this.group.panels.map(panel => this.adapter.get(panel.id)).filter((tab): tab is TTab => tab !== undefined)
    const pinned = tabs.filter(tab => tab.pinned), unpinned = tabs.filter(tab => !tab.pinned)
    const membership = JSON.stringify([pinned.map(tab => tab.id), unpinned.map(tab => tab.id)])
    if (membership !== this.membership) { this.membership = membership; this.gesture = undefined }
    const columns = Math.max(1, Math.floor(width / tabWidth))
    const maxSection = Math.max(pinned.length, unpinned.length)
    // Tabs that all fit in one row share the strip, up to maxTabWidth each; when they overflow, whole tabs fill it. The cost: in a
    // strip whose columns are wider than maxTabWidth, opening the tab that no longer fits makes the others wider.
    const fits = maxSection <= columns
    const naturalCellWidth = Math.max(1, fits ? Math.min(maxTabWidth, Math.floor(width / Math.max(1, maxSection))) : Math.floor(width / columns))
    // After a close under the pointer, widths and scroll position stay until it leaves the strip or the strip is resized, also when
    // the rest would fit: the tab to the right, and its Close, comes under the pointer. The strip itself widens when a narrow
    // group's lone tab takes the count's place.
    const slotOf = (tab: TTab) => (tab.pinned ? 'p' : 'u') + tab.id, idOf = (slot: string) => slot.slice(1)
    const order = tabs.map(slotOf), closing = this.pointerInside && order.length < this.lastOrder.length && width >= this.lastWidth
    if (closing) {
      this.beforeClose ??= { order: this.lastOrder, held: this.heldCellWidth, offsets: { ...this.offsets }, reveal: new Map(this.reveal), revealDue: this.revealDue }
      this.heldCellWidth = this.lastCellWidth
      this.settling = true
      this.schedule()
    } else if (width !== this.lastWidth) this.release()
    // What brings a tab into view, whoever has the keyboard and wherever the pointer is: another active, focused or renamed tab, and
    // the active tab's own move to another place in its row. The keyboard that leaves the strip or that a menu or dialog gives back
    // leaves the strip where it is, and so do other tabs that close, are pinned or change places, except that a tab in view stays in view.
    const last = this.beforeClose?.order ?? this.lastOrder, active = tabs.find(tab => tab.id === this.group.activePanel?.id)
    const known = new Set(this.lastOrder.map(idOf)), had = new Set(last.map(idOf))
    const putBack = !!this.beforeClose && tabs.some(tab => had.has(tab.id) && !known.has(tab.id))
    if (putBack) {
      // A moved tab that Dockview took out for the move, not a closed one.
      const { held, offsets, reveal, revealDue } = this.beforeClose!
      this.heldCellWidth = held
      Object.assign(this.offsets, offsets)
      this.reveal.clear()
      for (const [pinned, value] of reveal) this.reveal.set(pinned, value)
      this.revealDue = revealDue
      this.settling = false
      this.beforeClose = undefined
    }
    if (active && movedItself(slotOf(active), last, order)) { this.reveal.clear(); this.verticalReveal = undefined }
    const wasWidth = this.lastWidth, wasCell = this.lastCellWidth
    const cellWidth = fits && this.heldCellWidth !== undefined && this.heldCellWidth * maxSection <= width ? this.heldCellWidth : naturalCellWidth
    this.lastWidth = width
    this.lastOrder = order
    this.lastCellWidth = cellWidth
    const sections = [pinned, unpinned]
    const allocated = sections.map((section, index) => Math.min(section.length ? this.rows[index ? 'unpinned' : 'pinned'] : 0, Math.ceil(section.length / columns)))
    this.contentHeight = Math.max(rowHeight, allocated.reduce((sum, rows) => sum + rows, 0) * rowHeight)
    this.viewportHeight = Math.min(this.contentHeight, Math.max(rowHeight, groupHeight - headerTop))
    const focused = this.list.ownerDocument.activeElement?.closest('.dv-tab')?.querySelector<HTMLElement>('[data-tab-id]')?.dataset.tabId
    const renamingId = this.adapter.tabRename?.getSnapshot().id ?? ''
    const priorities = [renamingId, this.group.activePanel?.id, focused]
    const nodes = new Map(Array.from(this.list.querySelectorAll<HTMLElement>(':scope > .dv-tab')).map(node => [node.querySelector<HTMLElement>('[data-tab-id]')?.dataset.tabId, node]))
    const positions = new Map<string, number>()
    const planned: { id: string; node: HTMLElement; key: string; overflow: boolean; foot: boolean; left: number }[] = []
    let top = 0
    const shelves: ShelfState<TTab>[] = []
    for (const [sectionIndex, section] of sections.entries()) {
      if (!section.length) continue
      const isPinned = !!section[0].pinned, key = isPinned ? 'pinned' : 'unpinned'
      const rows = allocated[sectionIndex]
      const limit = Math.ceil(section.length / columns)
      const slots = columns * rows
      const capacity = rows === 1 ? section.length : section.length > slots ? slots - 1 : slots
      const frozen = this.frozen?.get(isPinned)
      const visible = rows === 1 ? [...section] : frozen ? frozen.map(id => section.find(tab => tab.id === id)).filter((tab): tab is TTab => tab !== undefined).slice(0, capacity) : section.slice(0, capacity)
      const priority = this.frozen || rows === 1 ? [] : [...new Set(priorities.map(id => section.find(tab => tab.id === id)).filter((tab): tab is TTab => tab !== undefined))].slice(0, capacity)
      for (const tab of priority) {
        if (visible.includes(tab)) continue
        const replace = visible.findLastIndex(candidate => !priority.includes(candidate))
        if (replace >= 0) visible[replace] = tab
      }
      const shown = new Set(visible), hidden = section.filter(tab => !shown.has(tab))
      const focusedIndex = section.findIndex(tab => tab.id === focused)
      const activeIndex = section.findIndex(tab => tab.id === priorities[1])
      const localPriorities = priorities.map(id => id !== undefined && section.some(tab => tab.id === id) ? id : null)
      const reveal = JSON.stringify([...localPriorities, width, rows, activeIndex, focusedIndex])
      const end = Math.max(0, section.length * cellWidth - width)
      const wasOffset = this.offsets[key]
      let offset = rows > 1 ? 0 : closing ? this.offsetAfterClose(this.offsets[key], this.visible.get(isPinned) ?? [], section, cellWidth, end) : this.heldCellWidth !== undefined ? this.offsets[key] : Math.min(this.offsets[key], end)
      const previous = JSON.parse(this.reveal.get(isPinned) ?? '[]') as (string | number | null)[]
      // The keyboard that comes to a tab brings it into view, also one that had it before and was scrolled away since.
      const arrived = this.arrival === 'new' && localPriorities[2] !== null
      // What a close changed by itself moves nothing yet; a tab chosen, focused or renamed since then does.
      const still = this.settling || this.heldCellWidth !== undefined && !arrived && !localPriorities.some((id, index) => id !== null && id !== previous[index])
      // Nor does the keyboard that only leaves a tab, or gets back to one: the strip stays where the user scrolled it.
      // Nor do other tabs that change the places, unless the active or focused tab was in view: that one stays so.
      const sameFocus = localPriorities[2] === previous[2], wasIn = (index: unknown) => rows > 1 || Number(index) * wasCell >= wasOffset - 1 && (Number(index) + 1) * wasCell <= wasOffset + wasWidth + 1
      const same = previous.length > 0 && (localPriorities[2] === null || sameFocus || this.arrival === 'returned') && JSON.stringify(previous.with(2, localPriorities[2]).with(5, activeIndex).with(6, focusedIndex)) === reveal
      const kept = !same ? null : sameFocus && previous[6] !== focusedIndex && wasIn(previous[6]) ? localPriorities[2] : previous[5] !== activeIndex && wasIn(previous[5]) ? localPriorities[1] : null
      const quiet = same && kept === null
      if (still) this.revealDue ||= !quiet && reveal !== this.reveal.get(isPinned)
      else if (rows === 1 && !this.frozen && (arrived || !quiet && reveal !== this.reveal.get(isPinned))) {
        const selected = arrived ? localPriorities[2] : kept ?? (previous[1] !== localPriorities[1] ? localPriorities[1] : previous[2] !== localPriorities[2] || previous[6] !== focusedIndex ? localPriorities[2] : localPriorities[1])
        const target = section.find(tab => tab.id === priorities[0]) ?? section.find(tab => tab.id === selected) ?? section.find(tab => tab.id === this.group.activePanel?.id) ?? section.find(tab => tab.id === focused)
        const index = target ? section.indexOf(target) : -1
        if (index >= 0) offset = Math.max(index * cellWidth + cellWidth - width, Math.min(offset, index * cellWidth))
      }
      if (!this.frozen) this.reveal.set(isPinned, reveal)
      this.offsets[key] = offset
      this.visible.set(isPinned, visible.map(tab => tab.id))
      for (const [index, tab] of section.entries()) {
        const node = nodes.get(tab.id)
        if (!node) continue
        const slot = visible.indexOf(tab), overflow = slot < 0
        const left = overflow ? width + (index + 1) * cellWidth : rows === 1 ? index * cellWidth - offset : (slot % columns) * cellWidth
        if (!overflow) positions.set(tab.id, top + (rows === 1 ? 0 : Math.floor(slot / columns) * rowHeight))
        planned.push({ id: tab.id, node, key, overflow, foot: !overflow && (rows === 1 || Math.floor(slot / columns) === rows - 1), left })
      }
      shelves.push({ pinned: isPinned, top, height: rows * rowHeight, rows, limit, scrollTop: 0, viewportHeight: this.viewportHeight, cellWidth, overflowLeft: ((slots - 1) % columns) * cellWidth, overflowTop: (rows - 1) * rowHeight, hidden })
      top += rows * rowHeight
    }
    const focusedIndex = tabs.findIndex(tab => tab.id === focused)
    const was = this.verticalReveal, rest = JSON.stringify([priorities.slice(0, 2), !!active?.pinned, width, this.viewportHeight, this.rows]), verticalKey = JSON.stringify([rest, allocated, tabs.findIndex(tab => tab.id === priorities[1]), focused, focusedIndex])
    const arrived = this.arrival === 'new' && focused !== undefined
    const same = was?.rest === rest && (focused === undefined || focused === was.focused || this.arrival === 'returned')
    const kept = same && !this.settling ? [focused === was.focused ? focused : undefined, priorities[1]].find(id => {
      const top = id === undefined ? undefined : this.tops.get(id)
      return top !== undefined && top !== positions.get(id!) && top >= this.scrollTop - 1 && top + rowHeight <= this.scrollTop + this.viewportHeight + 1
    }) : undefined
    const quiet = this.settling || !arrived && same && kept === undefined
    if (!this.frozen) this.tops = positions
    this.scrollTop = Math.min(this.scrollTop, Math.max(0, this.contentHeight - this.viewportHeight))
    if (quiet && this.verticalReveal) this.verticalReveal = { key: verticalKey, rest, active: priorities[1], focused, focusedIndex }
    else if (!this.frozen && (arrived || kept !== undefined || verticalKey !== this.verticalReveal?.key)) {
      const selected = arrived ? focused : kept !== undefined ? kept : this.verticalReveal?.active !== priorities[1] ? priorities[1] : this.verticalReveal?.focused !== focused || this.verticalReveal?.focusedIndex !== focusedIndex ? focused : priorities[1]
      const id = [priorities[0], selected, priorities[1]].find(id => id !== undefined && positions.has(id))
      const position = id === undefined ? undefined : positions.get(id)
      if (position !== undefined) this.scrollTop = Math.max(position + rowHeight - this.viewportHeight, Math.min(this.scrollTop, position))
      this.verticalReveal = { key: verticalKey, rest, active: priorities[1], focused, focusedIndex }
    }
    // Single write pass: apply all tab styles and shelf heights with zero interleaved layout reads.
    const overflowTop = Math.max(groupHeight, this.contentHeight) + rowHeight
    const outside = this.outside(shelves, tabs, positions, new Map(planned.map(item => [item.id, item.left])), width, rowHeight)
    for (const item of planned) {
      item.node.dataset.tabShelf = item.key
      item.node.toggleAttribute('data-tab-overflow', item.overflow)
      item.node.toggleAttribute('data-shelf-foot', item.foot)
      ringInset(item.node, 'left', item.overflow || item.left < 0 ? 0 : divided.left - item.left)
      item.node.style.left = `${item.left}px`
      item.node.style.width = `${cellWidth}px`
      item.node.style.height = `${rowHeight}px`
    }
    for (const [id, node] of nodes) {
      const position = id === undefined ? undefined : positions.get(id)
      const top = position === undefined ? -1 : position - this.scrollTop
      ringInset(node, 'top', top < 0 ? 0 : divided.top - top)
      node.style.top = `${position === undefined ? overflowTop : position - this.scrollTop}px`
    }
    const heightChanged = this.header.style.height !== `${this.viewportHeight}px`
    this.list.style.height = `${this.viewportHeight}px`
    this.header.style.height = `${this.viewportHeight}px`
    this.list.style.setProperty('--tab-stack-scroll-top', `${this.scrollTop}px`)
    // At the foot of the strip the header has its own.
    const line = shelves.length > 1 ? shelves[1].top - this.scrollTop - 1 : -1
    this.header.toggleAttribute('data-shelf-line', line >= 0 && line < this.viewportHeight - 1)
    this.header.style.setProperty('--tab-shelf-line', `${line}px`)
    this.resetScroll()
    this.shelves = shelves.map(shelf => ({ ...shelf, scrollTop: this.scrollTop }))
    const listed = (items: readonly TTab[]) => items.map(tab => [tab.id, tab.name, tab.overflowKey ?? tab.overflowTooltip ?? tab.tooltip ?? '', tab.icon, tab.readOnly, tab.busy, tab.dirty])
    const signature = JSON.stringify([width, this.viewportHeight, this.scrollTop, shelves.map(shelf => [
      shelf.pinned, shelf.top, shelf.height, shelf.rows, shelf.limit, shelf.cellWidth, listed(shelf.hidden)
    ]), listed(outside)])
    if (signature !== this.signature) {
      this.signature = signature
      if (heightChanged) this.group.relayout()
      this.changed(this.shelves, outside)
    }
  }

  /** The scroll position that keeps a row's other tabs in place as some close: nothing moves for one out of view on the left, and
   *  when the last goes, the one before it takes its place instead of leaving it empty. `end` is the furthest a full row scrolls. */
  private offsetAfterClose(offset: number, before: readonly string[], section: readonly TTab[], cellWidth: number, end: number): number {
    const left = new Set(section.map(tab => tab.id))
    const passed = before.filter((id, index) => !left.has(id) && (index + 1) * cellWidth - offset < closeWidth).length
    const kept = offset - passed * cellWidth, last = before.length - 1 - before.findLastIndex(id => left.has(id))
    return Math.max(0, kept > end ? kept - last * cellWidth : kept)
  }

  /** Before the strip is measured: it gets what the count leaves. The width follows the group's, so a divider moves it evenly. */
  private fitCount(): void {
    const width = this.group.element.clientWidth, alone = this.group.panels.length < 2
    const count = `${width && alone ? Math.max(0, Math.min(countWidth, countWidth + width - roomyGroup)) : countWidth}px`
    if (this.header.style.getPropertyValue('--tab-count-width') !== count) this.header.style.setProperty('--tab-count-width', count)
  }

  /** How much of the strip's left and top edge a divider covers, one of the editor groups or of the panels around them. */
  private dividers(): { readonly left: number; readonly top: number } {
    let shell: Element | undefined
    for (let node = this.group.element.closest('.dv-shell'); node; node = node.parentElement?.closest('.dv-shell') ?? null) shell = node
    const strip = this.header.getBoundingClientRect(), sashes = shell ? Array.from(shell.querySelectorAll('.dv-sash'), sash => sash.getBoundingClientRect()) : []
    const at = (x: number, y: number) => sashes.find(sash => x > sash.left && x < sash.right && y > sash.top && y < sash.bottom)
    const left = at(strip.left + 1, strip.top + strip.height / 2), top = at(strip.left + strip.width / 2, strip.top + 1)
    return { left: left ? left.right - strip.left : 0, top: top ? top.bottom - strip.top : 0 }
  }

  /** The tabs scrolled out of the strip, in its order: more than half of each is out of view. A shelf's own "… N more" has the rest. */
  private outside(shelves: readonly ShelfState<TTab>[], tabs: readonly TTab[], tops: ReadonlyMap<string, number>, lefts: ReadonlyMap<string, number>, width: number, rowHeight: number): TTab[] {
    const rowShown = (top: number) => { const middle = top - this.scrollTop + rowHeight / 2; return middle > 0 && middle < this.viewportHeight }
    const beyond = new Set(shelves.flatMap(shelf => shelf.hidden.length && !rowShown(shelf.top + shelf.overflowTop) ? shelf.hidden : []))
    const cellWidth = shelves[0]?.cellWidth ?? 0
    return shelves.flatMap(shelf => tabs.filter(tab => !!tab.pinned === shelf.pinned)).filter(tab => {
      const top = tops.get(tab.id), left = lefts.get(tab.id)
      if (top === undefined || left === undefined) return beyond.has(tab)
      const middle = left + cellWidth / 2
      return middle < 0 || middle > width || !rowShown(top)
    })
  }

  setRows(pinned: boolean, rows: number): void {
    const shelf = this.shelves.find(value => value.pinned === pinned)
    if (!shelf) return
    const next = Math.max(1, Math.min(rows, shelf.limit))
    if (next !== shelf.rows) {
      this.rows = { ...this.rows, [pinned ? 'pinned' : 'unpinned']: next }
      this.adapter.editorGroups.setTabRows(this.groupKey, this.rows)
      this.refresh()
    }
    const message = next === shelf.rows ? rows < 1 ? 'Minimum stack height · 1 row' : shelf.limit === 1 ? 'All tabs fit in one row' : `All tabs fit · ${shelf.limit} rows` : `${next} ${next === 1 ? 'row' : 'rows'}`
    this.showFeedback(pinned, message)
  }

  private showFeedback(pinned: boolean, message: string): void {
    const shelf = this.shelves.find(value => value.pinned === pinned)
    if (!shelf) return
    const rowHeight = shelf.height / shelf.rows
    const top = Math.max(0, Math.min(this.group.element.clientHeight - rowHeight, this.list.getBoundingClientRect().top - this.group.element.getBoundingClientRect().top + shelf.top + shelf.height - this.scrollTop + 4))
    clearTimeout(this.feedbackTimer)
    this.feedback({ pinned, message, top })
    this.feedbackTimer = setTimeout(() => { this.feedbackTimer = undefined; this.feedback(undefined) }, feedbackMs)
  }

  private wheel = (event: WheelEvent): void => {
    if (isElement(event.target) && event.target.closest('.query-shelf-overflow')) { this.gesture = undefined; return }
    const rect = this.list.getBoundingClientRect(), y = event.clientY - rect.top
    const pointed = event.clientX >= rect.left && event.clientX < rect.right && y >= 0 && y < rect.height && this.shelves.find(value => y + this.scrollTop >= value.top && y + this.scrollTop < value.top + value.height)
    if (!this.workbench.gestures.matches('documentTabs.rows', event)) {
      this.gesture = undefined
      if (!this.workbench.gestures.matches('documentTabs.scroll', event) || !pointed) return
      const horizontal = pointed.rows === 1 && Math.abs(event.deltaX) > Math.abs(event.deltaY)
      if (event.deltaY && this.contentHeight > this.viewportHeight && !horizontal) {
        event.preventDefault()
        const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewportHeight : 1)
        this.scrollTop = Math.max(0, Math.min(this.contentHeight - this.viewportHeight, this.scrollTop + delta))
        this.refresh()
        return
      }
      if (pointed.rows !== 1) return
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      if (!delta) return
      const key = pointed.pinned ? 'pinned' : 'unpinned'
      const count = this.visible.get(pointed.pinned)?.length ?? 0
      const maximum = Math.max(0, count * pointed.cellWidth - this.list.clientWidth)
      // A held strip can be scrolled further than its tabs need: it still scrolls back to those out of view on the left.
      const furthest = Math.max(maximum, this.offsets[key])
      if (!furthest) return
      event.preventDefault()
      this.revealDue = false
      this.offsets[key] = Math.max(0, Math.min(furthest, this.offsets[key] + delta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.list.clientWidth : 1)))
      this.refresh()
      return
    }
    if (!event.deltaY) return
    const now = performance.now(), control = this.workbench.keybindings.controlWheelGesture
    let gesture = this.gesture
    if (!gesture || gesture.x !== event.clientX || gesture.y !== event.clientY || gesture.control !== control || (control === undefined && now - gesture.last > wheelGestureMs)) {
      this.gesture = undefined
      const shelf = pointed
      if (!shelf) return
      gesture = this.gesture = { pinned: shelf.pinned, x: event.clientX, y: event.clientY, last: now, total: 0, control }
    }
    const original = this.shelves.find(value => value.pinned === gesture.pinned)
    if (!original) { this.gesture = undefined; return }
    event.preventDefault()
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1)
    if (now - gesture.last > wheelGestureMs || Math.sign(delta) !== Math.sign(gesture.total)) gesture.total = 0
    gesture.last = now
    gesture.total += delta
    if (Math.abs(gesture.total) < 32) return
    this.setRows(gesture.pinned, original.rows + Math.sign(gesture.total))
    gesture.total = 0
  }

  dispose(): void {
    this.disposed = true
    if (this.frame && this.frameView && !this.frameView.closed) this.frameView.cancelAnimationFrame(this.frame)
    this.frame = 0
    this.frameView = undefined
    clearTimeout(this.feedbackTimer)
    this.disposables.forEach(value => value.dispose())
    this.group.element.removeEventListener('wheel', this.wheel, true)
    this.list.removeEventListener('pointerdown', this.pressed, true)
    this.list.removeEventListener('pointerdown', this.freeze, true)
    this.list.removeEventListener('pointerenter', this.pointerEntered)
    this.list.removeEventListener('pointerleave', this.pointerLeft)
    this.pointer.dispose()
    this.list.removeEventListener('scroll', this.resetScroll)
    this.list.removeEventListener('focusin', this.focusArrived)
    this.list.removeEventListener('focusout', this.focusLeft)
  }
}

/** What had the keyboard when a strip stopped showing it: a row of a list, or the button of one. */
interface LostFocus { readonly list: HTMLElement | null; readonly index: number }
type WatchFocus = (node: HTMLButtonElement | null) => () => void

function focusTab(group: DockviewGroupPanel, id: string | undefined): void {
  if (id !== undefined) group.model.tabsListElement.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(id)}"]`)?.closest<HTMLElement>('.dv-tab')?.focus({ preventScroll: true })
}

/** Each shelf's final cell offers the tabs that do not fit its stacked rows. */
export default function TabShelves({ group, windowId, adapter }: {
  readonly group: DockviewGroupPanel
  readonly windowId?: string
  readonly adapter?: TabShelfAdapter<ShelfTabItem>
}) {
  const workbench = useWorkbench()
  const resolvedAdapter = useMemo<TabShelfAdapter<ShelfTabItem>>(
    () => adapter ?? defaultSqlShelfAdapter(workbench),
    [adapter, workbench]
  )
  const groupKey = windowGroupId(windowId, group.id)
  const layout = useRef<TabShelfLayout<ShelfTabItem> | null>(null)
  const [shelves, setShelves] = useState<ShelfState<ShelfTabItem>[]>([])
  const [outside, setOutside] = useState<readonly ShelfTabItem[]>([])
  const [feedback, setFeedback] = useState<ShelfFeedback>()
  useLayoutEffect(() => {
    const changed = (next: ShelfState<ShelfTabItem>[], hidden: readonly ShelfTabItem[]) => { setShelves(next); setOutside(hidden) }
    const current = new TabShelfLayout<ShelfTabItem>(group, workbench, changed, setFeedback, groupKey, resolvedAdapter)
    layout.current = current
    return () => { current.dispose(); layout.current = null }
  }, [group, groupKey, resolvedAdapter, workbench])
  const refreshLayout = useCallback(() => { layout.current?.refresh() }, [])
  const lost = useRef<LostFocus | undefined>(undefined)
  // React detaches a ref while its element, going away, still has the keyboard.
  const watchFocus = useCallback<WatchFocus>(node => () => {
    if (!node || node.ownerDocument.activeElement !== node) return
    const list = node.closest<HTMLElement>('.query-shelf-overflow')
    lost.current = { list, index: list ? [...list.querySelectorAll('button')].indexOf(node) : -1 }
  }, [])
  useLayoutEffect(() => {
    const from = lost.current
    if (!from) return
    lost.current = undefined
    const rows = from.list?.isConnected && from.list.matches(':popover-open') ? from.list.querySelectorAll('button') : []
    if (rows.length) rows[Math.min(from.index, rows.length - 1)]!.focus()
    else focusTab(group, group.activePanel?.id)
  })
  const list = group.model.tabsListElement
  return <>{createPortal(shelves.map(shelf => <ShelfControls key={String(shelf.pinned)} group={group} shelf={shelf} workspace={resolvedAdapter.workspace} overflowNoun={resolvedAdapter.overflowNoun} useTabMarks={resolvedAdapter.useTabMarks} watchFocus={watchFocus} onRefresh={refreshLayout} />), list)}
    {createPortal(<div className="query-shelf-feedback" role="status" aria-label="Tab stack height" aria-live="polite" aria-atomic="true" hidden={!feedback} style={{ top: feedback?.top ?? 0 }}>{feedback?.message}</div>, group.element)}
    <TabStripMore group={group} tabs={outside} workspace={resolvedAdapter.workspace} useTabMarks={resolvedAdapter.useTabMarks} watchFocus={watchFocus} onRefresh={refreshLayout} />
  </>
}

/** How many tabs are scrolled out of the strip, opening a list of them. */
function TabStripMore({ group, tabs, workspace, useTabMarks, watchFocus, onRefresh }: {
  readonly group: DockviewGroupPanel
  readonly tabs: readonly ShelfTabItem[]
  readonly workspace: WorkspaceId
  readonly useTabMarks?: (id: string) => TabMarks
  readonly watchFocus: WatchFocus
  readonly onRefresh: () => void
}) {
  const { gestures } = useWorkbench()
  const id = `tab-outside-${workspace}-${group.id}`, label = `Show ${tabs.length} ${tabs.length === 1 ? 'tab' : 'tabs'} out of view`
  return <div className="tab-strip-more">
    {tabs.length > 0 && <button type="button" className="tab-strip-count" ref={watchFocus} aria-label={label} title={`${label}\n${gestures.phrase('documentTabs.rows')} to change stack height`} popoverTarget={id} onKeyDown={openerKeyDown}>
      {tabs.length > 99 ? '99+' : tabs.length}<Icon name="chevron-down" />
    </button>}
    <OverflowList group={group} id={id} label="Tabs out of view" tabs={tabs} useTabMarks={useTabMarks} watchFocus={watchFocus} onRefresh={onRefresh} />
  </div>
}

/** The styles' own inset is none. */
function ringInset(tab: HTMLElement, side: 'left' | 'top', inset: number): void {
  if (inset > 0) tab.style.setProperty(`--tab-ring-${side}`, `${inset}px`)
  else tab.style.removeProperty(`--tab-ring-${side}`)
}

const plainKey = (event: KeyboardEvent) => !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey

/** Down goes from a list's button to its first tab and Up to its last, opening the list if need be, as on a menu button. */
function openerKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
  if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || !plainKey(event)) return
  const list = event.currentTarget.popoverTargetElement as HTMLElement | null
  if (!list) return
  event.preventDefault()
  // The button's own click opens the list, so it is placed beside the button and Escape comes back to it.
  if (!list.matches(':popover-open')) event.currentTarget.click()
  const rows = list.querySelectorAll('button')
  rows[event.key === 'ArrowDown' ? 0 : rows.length - 1]?.focus()
}

/** The arrows go around the list, and Home and End to its ends, as in a menu. */
function listKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  if (!plainKey(event)) return
  const rows = [...event.currentTarget.querySelectorAll('button')], at = rows.findIndex(row => row === event.target), last = rows.length - 1
  const to = event.key === 'ArrowDown' ? at < last ? at + 1 : 0 : event.key === 'ArrowUp' ? at > 0 ? at - 1 : last : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined
  if (to === undefined) return
  event.preventDefault()
  rows[to]?.focus()
}

const noMarks = (): TabMarks => ({})

/** One tab in an overflow list, with the marks it would show in the strip. Its name is the tab's; the marks are its description. */
function OverflowRow({ tab, useTabMarks = noMarks, watchFocus, choose }: { readonly tab: ShelfTabItem; readonly useTabMarks?: (id: string) => TabMarks; readonly watchFocus: WatchFocus; readonly choose: () => void }) {
  const { environment, environmentAbout, run = tab.busy ? 'Running' : undefined, waiting } = useTabMarks(tab.id)
  const environmentText = environmentTag(environment)?.description
  const description = [tab.iconLabel, environmentText && (environmentAbout ? `${environmentAbout}: ${environmentText}` : environmentText), tab.readOnly && 'Read-only', run, tab.dirty && 'Unsaved changes'].filter(Boolean).join('. ')
  return <button type="button" ref={watchFocus} aria-label={tab.name} aria-description={description || undefined} data-dialect={tab.dialect} data-multi-server={tab.overflowBadge || undefined}
    title={tab.overflowTooltip ?? tab.tooltip ?? tab.name} onClick={choose}>
    {tab.icon && <Icon name={tab.icon} className="tab-icon" />}
    <span className="tab-name">{tab.name}</span>
    {tab.readOnly && <Icon name="lock" className="tab-readonly" />}
    {run && <Icon name={waiting ? 'warning' : 'loading'} spin={!waiting} className={waiting ? 'tab-running tab-prompt-waiting' : 'tab-running'} />}
    <EnvironmentTag environment={environment} place="list" about={environmentAbout} />
    <span className="query-shelf-overflow-dirty">{tab.dirty && <span className="dirty-dot" />}</span>
  </button>
}

/** The tabs a strip does not show, as a popover its button opens; choosing one shows it. */
function OverflowList({ group, id, label, tabs, useTabMarks, watchFocus, onRefresh }: {
  readonly group: DockviewGroupPanel
  readonly id: string
  readonly label: string
  readonly tabs: readonly ShelfTabItem[]
  readonly useTabMarks?: (id: string) => TabMarks
  readonly watchFocus: WatchFocus
  readonly onRefresh: () => void
}) {
  const overflow = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const popup = overflow.current!
    // Dockview's native tab-list listener cancels wheel events before React's delegated handlers can stop them.
    const stop = (event: WheelEvent) => event.stopPropagation()
    popup.addEventListener('wheel', stop, { passive: true })
    // From each opening: the panel around it may have moved to another window since the last.
    let covered: Disposable | undefined
    const toggled = (event: Event) => {
      covered?.dispose()
      covered = (event as ToggleEvent).newState === 'open' ? watchCovered(popup, () => popup.hidePopover?.()) : undefined
    }
    popup.addEventListener('beforetoggle', toggled)
    return () => {
      popup.removeEventListener('wheel', stop)
      popup.removeEventListener('beforetoggle', toggled)
      covered?.dispose()
      popup.hidePopover?.()
    }
  }, [])
  // Keep an open list open across background shelf refreshes; only dismiss when overflow vanishes.
  const hasOverflow = tabs.length > 0
  useLayoutEffect(() => {
    if (!hasOverflow) overflow.current?.hidePopover?.()
  }, [hasOverflow])
  return <div className="query-shelf-overflow" id={id} popover="auto" ref={overflow} role="group" aria-label={label} onKeyDown={listKeyDown}>
    {tabs.map(tab => <OverflowRow key={tab.id} tab={tab} useTabMarks={useTabMarks} watchFocus={watchFocus} choose={() => {
      overflow.current?.hidePopover?.()
      group.panels.find(panel => panel.id === tab.id)?.api.setActive()
      onRefresh()
      focusTab(group, tab.id)
    }} />)}
  </div>
}

function ShelfControls({ group, shelf, workspace, overflowNoun, useTabMarks, watchFocus, onRefresh }: {
  readonly group: DockviewGroupPanel
  readonly shelf: ShelfState<ShelfTabItem>
  readonly workspace: WorkspaceId
  readonly overflowNoun: string
  readonly useTabMarks?: (id: string) => TabMarks
  readonly watchFocus: WatchFocus
  readonly onRefresh: () => void
}) {
  const { gestures } = useWorkbench()
  const name = shelf.pinned ? 'pinned' : overflowNoun, id = `tab-overflow-${workspace}-${group.id}-${name}`
  const label = `Show ${shelf.hidden.length} more ${name} ${shelf.hidden.length === 1 ? 'tab' : 'tabs'}`
  return <div className="query-shelf" data-shelf-controls={shelf.pinned ? 'pinned' : 'unpinned'} data-rows={shelf.rows} style={{ top: `calc(${shelf.top}px - var(--tab-stack-scroll-top, 0px))`, height: shelf.height } as CSSProperties}>
    {shelf.hidden.length > 0 && <button type="button" ref={watchFocus} className="query-shelf-more" aria-label={label} title={`${label}\n${gestures.phrase('documentTabs.rows')} to change stack height`} popoverTarget={id}
      style={{ left: shelf.overflowLeft, top: shelf.overflowTop, width: shelf.cellWidth }} onPointerDown={event => event.stopPropagation()} onKeyDown={openerKeyDown}>… {shelf.hidden.length} more</button>}
    <OverflowList group={group} id={id} label={`More ${name} tabs`} tabs={shelf.hidden} useTabMarks={useTabMarks} watchFocus={watchFocus} onRefresh={onRefresh} />
  </div>
}
