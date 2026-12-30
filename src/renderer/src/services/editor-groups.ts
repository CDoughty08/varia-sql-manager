import type { EditorGroupNode, EditorGroupsLayout, EditorTabRows } from '../../../shared/editor-groups'
import { editorGroupLimits, remapEditorGroups } from '../../../shared/editor-groups'
import { isTextDocument, type QueryTab } from '../documents'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

/** Minimal document metadata `EditorGroupService` reads from any workspace's document store. */
export interface EditorGroupDocument {
  readonly id: string
  readonly pinned?: boolean
}

/** Narrow document-store contract `EditorGroupService` requires (implemented by SQL `DocumentService` and SSIS `SsisDocumentService`). */
export interface EditorGroupDocuments {
  getSnapshot(): { readonly documents: readonly EditorGroupDocument[]; readonly activeId: string }
  get(id: string): EditorGroupDocument | undefined
  move(id: string, to: number): void
  canPopOut?(id: string): boolean
}

export interface EditorGroupServiceOptions {
  /** Override for whether `id` can move into an OS popout window (defaults to `documents.canPopOut` or SQL `isTextDocument`). */
  readonly canPopOut?: (id: string) => boolean
  /** Global count of open OS editor popout windows across all workspaces, used to enforce the shared 16-window cap. */
  readonly globalEditorWindowCount?: () => number
}

export const emptyEditorGroupDocuments: EditorGroupDocuments = {
  getSnapshot: () => ({ documents: [], activeId: '' }),
  get: () => undefined,
  move: () => {},
  canPopOut: () => false
}

/** An editor group retains its selected tab while pending, covered by maximization or in a hidden child window. */
export interface EditorGroupInfo {
  readonly id: string
  readonly documents: readonly string[]
  readonly active?: string
  readonly windowId?: string
  readonly activeInWindow?: boolean
  readonly hidden?: boolean
}
/** The editor groups in order across Main and OS query windows, and the active one; '' while there is none. */
export interface EditorGroupSnapshot { readonly groups: readonly EditorGroupInfo[]; readonly activeGroup: string }
export type SplitDirection = 'right' | 'down'
/** Where a document goes: into a group (at a tab's place), into a new group beside one, or across OS query windows. */
export type EditorMove =
  | { readonly group: string; readonly index?: number }
  | { readonly split: SplitDirection | 'left' | 'up'; readonly beside: string }
  | { readonly popOut: true; readonly wholeGroup?: boolean; readonly at?: { readonly x: number; readonly y: number } }
  | { readonly moveToWindow: string; readonly group?: string; readonly position?: 'center' | 'left' | 'right' | 'top' | 'bottom'; readonly index?: number }
  | { readonly moveToMain: true; readonly group?: string; readonly position?: 'center' | 'left' | 'right' | 'top' | 'bottom'; readonly index?: number }

/** What the editor area (Main + OS query windows) does for the service; it publishes its groups with `update`. */
export interface EditorGroupHost {
  move(id: string, to: EditorMove): void
  /** Makes a group active and moves focus into what it shows, foregrounding its OS window when needed. */
  focusGroup(group: string): void
  /** Uncovers the activated document and raises its OS window without choosing a keyboard focus target. */
  revealDocument?(id: string): boolean
  /** Every document in `windowId` (`null` for Main, or active window when omitted) into its first group, in order. */
  join(windowId?: string | null): void
  /** Docks every OS query popout window back into the main window. */
  moveAllToMain?(): void
  /** The groups as hot exit keeps them, each document by `place(id)`. */
  capture(place: (id: string) => number | undefined): EditorGroupsLayout | undefined
  /** Arranges the open documents as `layout` says, each place's document by `id(place)`. */
  restore(layout: EditorGroupsLayout, id: (place: number) => string | undefined): void
  /** Freezes open OS query popout snapshots before quit closes windows in arbitrary order. */
  prepareClose?(): void
  /** Quit aborted after `prepareClose()`: restores any OS query popouts that closed meanwhile into Main Window. */
  closeCancelled?(): void
  /** The document whose tab has focus across any window, if one does. */
  focusedDocument(): string | undefined
  /** Moves keyboard focus to a document's native tab after it is activated, foregrounding its OS window when needed. */
  focusTab(id: string): void
  /** The document currently shown in the main window for this workspace, if available. */
  mainShownDocument?(): string | undefined
  /** Gives the keyboard to the document `windowId` shows (the main window when undefined). */
  focusShown?(windowId: string | undefined): void
  /** Synchronizes the active document to what the main window shows when a menu command runs while main is active. */
  activateMainWindow?(options?: { readonly force?: boolean }): void
}

/** The document the main window shows: the active one, or while that is in a query window the one its own active group shows ('' when it has none). */
export function mainWindowDocument(snapshot: EditorGroupSnapshot, activeId: string): string {
  if (!snapshot.groups.some(group => !!group.windowId)) return activeId
  const own = snapshot.groups.filter(group => !group.windowId)
  const current = own.find(group => group.id === snapshot.activeGroup) ?? own.find(group => group.activeInWindow) ?? own[0]
  return current?.active ?? current?.documents[0] ?? ''
}
/** The group holding document `id`. */
export const groupOf = (snapshot: EditorGroupSnapshot, id: string): EditorGroupInfo | undefined => snapshot.groups.find(group => group.documents.includes(id))
/** The group `delta` places from `group` in group order, or undefined past either end. */
export function neighbour(snapshot: EditorGroupSnapshot, group: string, delta: 1 | -1): EditorGroupInfo | undefined {
  const index = snapshot.groups.findIndex(item => item.id === group)
  return index < 0 ? undefined : snapshot.groups[index + delta]
}

/**
 * The editor groups (docs/editor-groups.md): which documents each holds, and the moves between them that commands make.
 * The editor area's Dockview is the arrangement's source of truth; it publishes the groups here as they change, and does
 * the moves asked here. Without an editor area (tests), the documents form one group in DocumentService's order.
 */
export class EditorGroupService extends SnapshotStore<EditorGroupSnapshot> implements Disposable {
  private host?: EditorGroupHost
  private readonly tabRows = new Map<string, { adjust(pinned: boolean, delta: 1 | -1): void; canAdjust?(pinned: boolean, delta: 1 | -1): boolean }>()
  private readonly savedTabRows = new Map<string, EditorTabRows>()
  /** A layout to restore once the editor area is there, with how to name each place's document. */
  private pending?: { layout: EditorGroupsLayout; id: (place: number) => string | undefined }
  /** Scoped destination group while `file.new { editorGroup }` synchronously creates a new document. */
  private nextGroup?: string
  constructor(
    private readonly documents: EditorGroupDocuments,
    private readonly options?: EditorGroupServiceOptions
  ) { super({ groups: [], activeGroup: '' }) }

  private canDocumentPopOut(id: string): boolean {
    const document = this.documents.get(id)
    if (!document) return false
    if (this.options?.canPopOut) return this.options.canPopOut(id)
    if (this.documents.canPopOut) return this.documents.canPopOut(id)
    return isTextDocument(document as QueryTab)
  }

  /** Total open OS editor popout windows across all workspaces (or this service alone when no global counter is bound). */
  globalWindowCount(): number {
    return Math.max(this.windowCount(), this.options?.globalEditorWindowCount?.() ?? 0)
  }

  /** Runs `run` with `groupId` marked as the destination group for any document opened synchronously inside it. */
  withTargetGroup<T>(groupId: string, run: () => T): T {
    const previous = this.nextGroup
    this.nextGroup = groupId
    try { return run() } finally { this.nextGroup = previous }
  }
  /** The explicit target group requested for a synchronously opening document, if any. */
  pendingTargetGroup(): string | undefined { return this.nextGroup }

  /** The editor area: it does the moves from now on, and a restore waiting for it happens now. */
  attach(host: EditorGroupHost): Disposable {
    this.host = host
    const pending = this.pending
    this.pending = undefined
    if (pending) host.restore(pending.layout, pending.id)
    return { dispose: () => { if (this.host === host) { this.host = undefined; this.publish({ groups: [], activeGroup: '' }) } } }
  }
  /** The editor area's groups, as they are now. */
  update(snapshot: EditorGroupSnapshot): void {
    const current = this.getSnapshot()
    if (current.activeGroup === snapshot.activeGroup && current.groups.length === snapshot.groups.length && current.groups.every((group, index) => sameGroup(group, snapshot.groups[index]))) return
    this.publish(snapshot)
  }
  /** The groups as commands see them: the editor area's, or one group of every document when there is none. */
  private view(): EditorGroupSnapshot {
    const snapshot = this.getSnapshot()
    if (snapshot.groups.length || this.host) return snapshot
    const { documents, activeId } = this.documents.getSnapshot()
    return documents.length ? { groups: [{ id: 'g1', documents: documents.map(document => document.id), active: activeId || undefined }], activeGroup: 'g1' } : snapshot
  }
  groupOf(id: string): EditorGroupInfo | undefined { return groupOf(this.view(), id) }
  revealDocument(id: string): boolean { return this.host?.revealDocument?.(id) ?? false }
  /** The document currently shown in the main window for this workspace, if available. */
  mainShownDocument(): string | undefined { return this.host?.mainShownDocument?.() }
  /** Gives the keyboard to the document the main window shows, never to one in another window; false when it shows none. */
  focusMain(): boolean {
    if (!this.host?.focusShown || !this.mainShownDocument()) return false
    this.host.focusShown(undefined)
    return true
  }
  /** Synchronizes the active document to what the main window shows when main owns OS focus without prior renderer input (e.g. macOS Cmd+` or Window menu commands). */
  activateMainWindow(options?: { readonly force?: boolean }): void { this.host?.activateMainWindow?.(options) }
  /** The OS query popout window ID holding document `id`, or undefined when it is in the main window. */
  windowOf(id: string): string | undefined { return this.groupOf(id)?.windowId }
  /** Whether document `id` currently lives in an OS query popout window. */
  isPoppedOut(id: string): boolean { return !!this.windowOf(id) }
  /** Number of distinct open OS query popout windows. */
  windowCount(): number { return new Set(this.view().groups.map(group => group.windowId).filter((id): id is string => !!id)).size }
  /** All editor groups belonging to `windowId` (`undefined` for the main window). */
  groupsInWindow(windowId: string | undefined): readonly EditorGroupInfo[] {
    const target = windowId || undefined
    return this.view().groups.filter(group => (group.windowId || undefined) === target)
  }
  get count(): number { return this.view().groups.length }

  /** The group's tab layout supplies the keyboard equivalent of Control+wheel. */
  registerTabRows(group: string, adjust: (pinned: boolean, delta: 1 | -1) => void, canAdjust?: (pinned: boolean, delta: 1 | -1) => boolean): Disposable {
    const control = { adjust, canAdjust }
    this.tabRows.set(group, control)
    return { dispose: () => { if (this.tabRows.get(group) === control) this.tabRows.delete(group) } }
  }
  canChangeTabRows(id: string, delta?: 1 | -1): boolean {
    const group = this.groupOf(id), document = this.documents.get(id), control = group && this.tabRows.get(group.id)
    return !!document && !!control && (delta === undefined || !control.canAdjust || control.canAdjust(!!document.pinned, delta))
  }
  /** Changes only the shelf holding the requested document, in its own editor group. */
  changeTabRows(id: string, delta: 1 | -1): void {
    const group = this.groupOf(id), document = this.documents.get(id)
    if (group && document) this.tabRows.get(group.id)?.adjust(!!document.pinned, delta)
  }

  getTabRows(group: string): EditorTabRows { return this.savedTabRows.get(group) ?? { pinned: 1, unpinned: 1 } }
  /** Keeps the requested heights, including when fewer rows currently fit the tabs. */
  setTabRows(group: string, rows: EditorTabRows): void {
    const next = normalizedTabRows(rows), previous = this.getTabRows(group)
    if (previous.pinned === next.pinned && previous.unpinned === next.unpinned) return
    if (next.pinned === 1 && next.unpinned === 1) this.savedTabRows.delete(group)
    else this.savedTabRows.set(group, next)
    this.publish({ ...this.getSnapshot() })
  }
  /** Restored group ids may replace existing ones; replace their preferences before the layout mounts them. */
  restoreTabRows(groups: ReadonlyMap<string, EditorTabRows>): void {
    this.savedTabRows.clear()
    for (const [group, rows] of groups) {
      const next = normalizedTabRows(rows)
      if (next.pinned !== 1 || next.unpinned !== 1) this.savedTabRows.set(group, next)
    }
    this.publish({ ...this.getSnapshot() })
  }
  forgetTabRows(group: string): void { this.savedTabRows.delete(group) }

  /** Whether the document can move `delta` tabs along its group's strip. */
  canMoveInGroup(id: string, delta: 1 | -1): boolean {
    const group = this.groupOf(id), index = group?.documents.indexOf(id) ?? -1, target = group?.documents[index + delta]
    // Pinned tabs come first in each group: a move stays on its own side of the pins.
    return !!group && index >= 0 && !!target && !!this.documents.get(target)?.pinned === !!this.documents.get(id)?.pinned
  }
  /** Move Left and Move Right: along the document's own group's strip. */
  moveInGroup(id: string, delta: 1 | -1): void {
    if (!this.canMoveInGroup(id, delta)) return
    const group = this.groupOf(id)!, index = group.documents.indexOf(id) + delta
    if (this.host) { this.host.move(id, { group: group.id, index }); return }
    const order = this.documents.getSnapshot().documents.map(document => document.id)
    this.documents.move(id, order.indexOf(group.documents[index]))
  }
  /** Whether Split Editor can move the document into a new group: its group keeps another tab, and its window's cap allows one more. */
  canSplit(id: string): boolean {
    const group = this.groupOf(id)
    return !!this.host && !!group && group.documents.length > 1
      && this.groupsInWindow(group.windowId).length < editorGroupLimits.groups
      && this.count < editorGroupLimits.maxTotalGroups
  }
  /** Split Editor Right and Down: the document moves into a new group beside its own (one view per document). */
  split(id: string, direction: SplitDirection): void {
    const group = this.groupOf(id)
    if (this.canSplit(id) && group) this.host!.move(id, { split: direction, beside: group.id })
  }
  /** Whether Move Editor into New Window can pop `id` out: popout-capable document under the global 16-window and 64-total-group caps, in Main or in a multi-tab popout. */
  canPopOut(id: string, options?: { readonly wholeGroup?: boolean }): boolean {
    const group = this.groupOf(id)
    if (!this.host || !group || !this.canDocumentPopOut(id) || this.globalWindowCount() >= editorGroupLimits.windows) return false
    if (options?.wholeGroup && !group.documents.every(docId => this.canDocumentPopOut(docId))) return false
    const addsGroup = !options?.wholeGroup && group.documents.length > 1
    if (addsGroup && this.count >= editorGroupLimits.maxTotalGroups) return false
    if (!group.windowId) return true
    const windowDocs = this.groupsInWindow(group.windowId).reduce((sum, item) => sum + item.documents.length, 0)
    return windowDocs > (options?.wholeGroup ? group.documents.length : 1)
  }
  /** Moves `id` (or its whole split group when `wholeGroup` is true) into a new OS query popout window. */
  popOut(id: string, options?: { readonly wholeGroup?: boolean; readonly at?: { readonly x: number; readonly y: number } }): void {
    if (!this.canPopOut(id, options)) return
    this.host!.move(id, { popOut: true, ...options })
  }
  /** Moves a popped-out document back into the main window. */
  moveToMainWindow(id: string, drop?: { readonly group?: string; readonly position?: 'center' | 'left' | 'right' | 'top' | 'bottom'; readonly index?: number }): void {
    if (!this.host || !this.isPoppedOut(id)) return
    const splitDrop = drop?.position && drop.position !== 'center'
    const normalized = splitDrop && (this.groupsInWindow(undefined).length >= editorGroupLimits.groups || this.count >= editorGroupLimits.maxTotalGroups)
      ? { ...drop, position: 'center' as const } : drop
    this.host.move(id, { moveToMain: true, ...normalized })
  }
  /** Moves a popout-capable document into an existing OS editor popout window. */
  moveToWindow(id: string, targetWindowId: string, drop?: { readonly group?: string; readonly position?: 'center' | 'left' | 'right' | 'top' | 'bottom'; readonly index?: number }): void {
    if (!this.host || !targetWindowId || !this.canDocumentPopOut(id)) return
    const splitDrop = drop?.position && drop.position !== 'center'
    const normalized = splitDrop && (this.groupsInWindow(targetWindowId).length >= editorGroupLimits.groups || this.count >= editorGroupLimits.maxTotalGroups)
      ? { ...drop, position: 'center' as const } : drop
    this.host.move(id, { moveToWindow: targetWindowId, ...normalized })
  }
  /** Docks every OS query popout window back into the main window. */
  moveAllToMainWindow(): void { this.host?.moveAllToMain?.() }
  /** Candidate groups `id` may move across with Move to Next/Previous Group: non-popoutable documents stay in Main Window. */
  private moveGroupsFor(id: string, view: EditorGroupSnapshot): EditorGroupSnapshot {
    const document = this.documents.get(id)
    if (document && !this.canDocumentPopOut(id)) {
      const mainGroups = view.groups.filter(group => !group.windowId)
      return { groups: mainGroups, activeGroup: view.activeGroup }
    }
    return view
  }
  /** Whether Move Editor into Next (or Previous) Group can move the document: a group is there, or one can open after it. */
  canMoveToGroup(id: string, delta: 1 | -1): boolean {
    const view = this.moveGroupsFor(id, this.view()), group = groupOf(view, id)
    if (!this.host || !group) return false
    return !!neighbour(view, group.id, delta) || (delta === 1 && this.canSplit(id))
  }
  /** Moves the document into the next or previous group, as its last tab, where it shows; past the last group, into a new one on the right. */
  moveToGroup(id: string, delta: 1 | -1): void {
    if (!this.canMoveToGroup(id, delta)) return
    const view = this.moveGroupsFor(id, this.view()), group = groupOf(view, id)!, target = neighbour(view, group.id, delta)
    if (target) this.host!.move(id, { group: target.id })
    else this.split(id, 'right')
  }
  /** Focus Next and Previous Editor Group, wrapping around across splits and OS query windows. */
  focusGroup(delta: 1 | -1): void {
    const view = this.view(), index = view.groups.findIndex(group => group.id === view.activeGroup)
    if (!this.host || view.groups.length < 2) return
    const next = view.groups[((index < 0 ? 0 : index) + delta + view.groups.length) % view.groups.length]
    this.host.focusGroup(next.id)
  }
  /**
   * The document whose tab has focus. It is not always the active one (a closing menu gives focus back to the tab it was
   * opened on without choosing it), so a key pressed on a tab acts on this one.
   */
  focusedDocument(): string | undefined { return this.host?.focusedDocument() }
  /** Gives the keyboard to what the window of document `id` shows, that document if it was just activated, and brings the window forward. */
  focusDocument(id: string): void { if (this.documents.get(id)) this.host?.focusShown?.(this.windowOf(id)) }
  /** Query cycling that began in a tab keeps focus in the selected tab's strip. */
  focusTab(id: string): void { if (this.documents.get(id)) this.host?.focusTab(id) }
  /**
   * The document that shows when `closing`, the active one, closes: the next tab in its own group (the one before at the
   * strip's end), else the active tab of the nearest sibling split group in the same window so closing a split in a
   * popout never jumps focus out to another OS window; undefined when it is its window's last document.
   */
  successor(closing: string): string | undefined {
    const group = this.groupOf(closing)
    const documents = group?.documents ?? [], index = documents.indexOf(closing)
    if (!this.host || !group || index < 0) return undefined
    if (documents.length >= 2) return documents[index + 1] ?? documents[index - 1]
    if (!group.windowId && this.windowCount() === 0) return undefined
    const siblings = this.groupsInWindow(group.windowId)
    const groupIndex = siblings.findIndex(item => item.id === group.id)
    const sibling = siblings[groupIndex + 1] ?? siblings[groupIndex - 1]
    return sibling && sibling.id !== group.id ? (sibling.active ?? sibling.documents[0]) : undefined
  }
  private activeWindowForJoin(tabId?: string): { readonly windowId?: string } | undefined {
    if (!this.host) return undefined
    const view = this.view()
    const active = tabId ? groupOf(view, tabId) : (view.groups.find(group => group.id === view.activeGroup) ?? view.groups[0])
    if (!active || this.groupsInWindow(active.windowId).length <= 1) return undefined
    return { windowId: active.windowId }
  }
  /** Whether Join All Editor Groups can join splits in the active window (or the window holding `tabId`). */
  canJoin(tabId?: string): boolean { return this.activeWindowForJoin(tabId) !== undefined }
  /** Join All Editor Groups (scoped to the active window, or the window holding `tabId`). */
  join(tabId?: string): void {
    const target = this.activeWindowForJoin(tabId)
    if (target) this.host!.join(target.windowId ?? null)
  }

  /** The groups as hot exit keeps them; an ordinary single docked group needs only the documents' order. */
  capture(place: (id: string) => number | undefined): EditorGroupsLayout | undefined {
    // A quick restart can precede the first attachment of the editor area.
    const pending = this.pending
    const layout = pending ? remapEditorGroups(pending.layout, index => {
      const id = pending.id(index)
      return id === undefined ? undefined : place(id)
    }) : this.host?.capture(place)
    if (!layout) return undefined
    if (layout.windows?.length) return layout
    let groups = 0, hasRows = false
    const visit = (node: EditorGroupNode) => {
      if (node.type === 'branch') { node.children.forEach(visit); return }
      groups++
      if (node.tabRows && (node.tabRows.pinned !== 1 || node.tabRows.unpinned !== 1)) hasRows = true
    }
    visit(layout.root)
    return groups > 1 || hasRows ? layout : undefined
  }
  /** Arranges the reopened documents as hot exit kept them, now or once the editor area is there. */
  restore(layout: EditorGroupsLayout, id: (place: number) => string | undefined): void {
    if (this.host) this.host.restore(layout, id)
    else this.pending = { layout, id }
  }
  /** Freezes open OS query popouts at the start of quit so child window closure never alters `session.json`. */
  prepareClose(): void { this.host?.prepareClose?.() }
  /** Aborted quit: docks any OS query popout tabs whose window closed during the close attempt back into Main Window. */
  closeCancelled(): void { this.host?.closeCancelled?.() }
  dispose(): void { this.host = undefined; this.pending = undefined; this.tabRows.clear(); this.savedTabRows.clear(); this.clearListeners() }
}

function sameGroup(a: EditorGroupInfo, b: EditorGroupInfo): boolean {
  return a.id === b.id && a.active === b.active && a.windowId === b.windowId && a.activeInWindow === b.activeInWindow && a.hidden === b.hidden && a.documents.length === b.documents.length && a.documents.every((id, index) => id === b.documents[index])
}

function normalizedTabRows(rows: EditorTabRows): EditorTabRows {
  const normalize = (value: number) => Number.isSafeInteger(value) && value > 0 ? value : 1
  return { pinned: normalize(rows.pinned), unpinned: normalize(rows.unpinned) }
}
