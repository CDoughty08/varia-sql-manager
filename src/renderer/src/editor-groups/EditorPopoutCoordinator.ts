import type { DockviewApi, DockviewGroupPanel, Position, SerializedDockview } from 'dockview-react'
import { editorGroupLimits, parseWindowGroupId, windowGroupId, type EditorPopoutBounds, type EditorTabRows, type RestoredEditorWindow } from '../../../shared/editor-groups'
import { editorPopoutLimits, minimumCssLength } from '../../../shared/popouts'
import { focusWindowOf } from '../core/focus'
import { windows } from '../core/windows'
import type { Workbench } from '../core/workbench'
import type { CrossWindowDragHost, DockingGuides } from '../docking-guides'
import { documentDrag } from '../popouts/drag'
import type { EditorStatusService } from '../services/editor-status'
import { clampPopoutCoordinate, clampPopoutSize, groupsOf } from './layout-bounds'
import { keepFocus } from './pane-dom'
import { buildPopoutRecord, measureWindowBounds, openEditorPopoutWindow, pageZoomFactor, popoutBounds, popoutBoundsAt } from './popout-window-host'
import type { EditorPopoutRecord, TabDocumentAdapter } from './tab-document-host'

export interface PaneRuntime {
  readonly key: string
  readonly windowId?: string
  readonly api: DockviewApi
  readonly root: HTMLElement
  readonly guides: DockingGuides
  readonly disposables: { dispose(): void }[]
  readonly regions: { refresh(): void; dispose(): void }
  readonly localStatus?: EditorStatusService
  focusInArea: boolean
  sortingPins: boolean
}

export interface FrozenPopoutSnapshot {
  readonly id: string
  readonly layout?: SerializedDockview
  readonly tabRows: ReadonlyMap<string, EditorTabRows>
  readonly documents: readonly string[]
  readonly active?: string
  readonly bounds: EditorPopoutBounds
  closedDuringClose: boolean
}

export interface PopoutCoordinatorHost {
  paneFor(windowId: string | undefined): PaneRuntime | undefined
  allPanes(): Iterable<PaneRuntime>
  unregisterPane(windowId: string | undefined): void
  placeIdsInPane(
    targetPane: PaneRuntime,
    ordered: readonly string[],
    activeId: string | undefined,
    drop?: { readonly group?: DockviewGroupPanel; readonly position?: Position; readonly edge?: boolean; readonly index?: number }
  ): void
  keepPinsFirst(pane: PaneRuntime): void
  reconcile(defaultToMain?: boolean): void
  publish(overrideActiveId?: string): void
  focusLater(doc?: Document): void
  focusShown(windowId: string | undefined): void
  withReconciling<T>(run: () => T): T
  totalGroupCount(): number
  isDisposed(): boolean
  isUnloading(): boolean
}

export type PopoutWorkbench = Pick<Workbench, 'commands' | 'attachWindow'> & Partial<Pick<Workbench, 'workspace'>>

/**
 * Coordinates OS editor popout windows for one workspace's `WorkbenchEditorArea`: opening/restoring `about:blank`
 * child windows tagged with the workspace scope, enforcing the global `editorPopoutLimits.maxWindows` (16) cap via
 * `WindowRegistry.popoutCount('editor')`, scoping cross-window drops to the active workspace, and freezing/restoring
 * layouts across `window.close`.
 */
export class EditorPopoutCoordinator {
  /** Document ID -> owning OS popout window ID (absent means Main Window). */
  readonly owners = new Map<string, string>()
  private popouts: EditorPopoutRecord[] = []
  private readonly popoutListeners = new Set<(records: readonly EditorPopoutRecord[]) => void>()
  private closing = false
  private asking = false
  /** Popouts gone while they held edits, which dock back once those are applied. */
  private readonly docking = new Set<string>()
  private frozenPopouts: FrozenPopoutSnapshot[] = []

  constructor(
    private readonly workbench: PopoutWorkbench,
    private readonly adapter: TabDocumentAdapter,
    private readonly host: PopoutCoordinatorHost
  ) {}

  get records(): readonly EditorPopoutRecord[] { return this.popouts }
  get isClosing(): boolean { return this.closing }
  get frozen(): readonly FrozenPopoutSnapshot[] { return this.frozenPopouts }

  subscribePopouts(listener: (records: readonly EditorPopoutRecord[]) => void): () => void {
    this.popoutListeners.add(listener)
    listener([...this.popouts])
    return () => { this.popoutListeners.delete(listener) }
  }

  emitPopouts(): void {
    const snapshot = [...this.popouts]
    for (const listener of this.popoutListeners) listener(snapshot)
  }

  ownerOf(docId: string): string | undefined { return this.owners.get(docId) }
  popoutById(windowId: string | undefined): EditorPopoutRecord | undefined {
    return windowId ? this.popouts.find(record => record.id === windowId) : undefined
  }
  findByWindow(target: Window): EditorPopoutRecord | undefined {
    return this.popouts.find(record => record.window === target && !record.window.closed)
  }
  isClosedDuringClose(windowId: string): boolean {
    return this.closing && this.frozenPopouts.some(item => item.id === windowId && item.closedDuringClose)
  }

  /**
   * Resolves a window name (`'main'` or `'varia-editor-<uuid>'`) to a drop-target pane in this workspace.
   * Returns `undefined` for `'main'` whenever Main Window is displaying another workspace so hidden workspace
   * layers never accept cross-window drops or show guides.
   */
  paneForWindowName(name: string): PaneRuntime | undefined {
    if (name === 'main') {
      if (this.workbench.workspace && this.workbench.workspace.active !== this.adapter.workspace) return undefined
      return this.host.paneFor(undefined)
    }
    const record = this.popouts.find(item => item.name === name)
    return record ? this.host.paneFor(record.id) : undefined
  }

  allPopoutable(ids: readonly string[]): boolean {
    return ids.length > 0 && ids.every(id => this.adapter.canPopOut(id))
  }

  /**
   * Whether a move of `ids` between windows has to wait for the user's answer about edits it would drop. `retry` makes the
   * move again once they are settled, since tabs, groups and windows may have changed meanwhile.
   */
  private waitsForEdits(ids: readonly string[], retry: () => void): boolean {
    if (this.asking) return true
    const question = this.adapter.confirmMoveToWindow?.(ids)
    if (!question) return false
    this.asking = true
    question.finally(() => { this.asking = false }).then(
      confirmed => { if (confirmed && !this.host.isDisposed() && !this.host.isUnloading()) retry() },
      error => { this.workbench.commands.reportError(error instanceof Error ? error.message : 'The editor could not move.') }
    )
    return true
  }

  /** Closing a popout docks its tabs back, so it waits too. A close the app itself makes no longer asks here. */
  private holdsClose(windowId: string): boolean {
    if (this.closing || this.host.isDisposed() || this.host.isUnloading() || !this.popoutById(windowId)) return false
    return this.waitsForEdits(this.ownedIdsOf(windowId), () => this.moveWindowToMain(windowId))
  }

  private globalPopoutCount(): number {
    return Math.max(windows.popoutCount('editor'), this.popouts.length)
  }

  ownedIdsOf(windowId: string): string[] {
    const pane = this.host.paneFor(windowId)
    let ordered: string[] = []
    if (pane) {
      try { ordered = groupsOf(pane.api.toJSON(), windowId).flatMap(group => group.documents) }
      catch { ordered = [] }
    } else {
      ordered = [...this.popoutById(windowId)?.pendingInit?.documents ?? []]
    }
    for (const [docId, owner] of this.owners) {
      if (owner === windowId && !ordered.includes(docId)) ordered.push(docId)
    }
    return ordered
  }

  clearExternalDragGuides(): void {
    for (const pane of this.host.allPanes()) pane.guides.dragLeave()
  }

  buildCrossWindowHost(windowName: string): CrossWindowDragHost {
    return {
      windowName,
      platform: window.varia?.platform ?? '',
      fetchWindowRects: () => typeof window.varia?.windowRects === 'function'
        ? window.varia.windowRects().then(result => result.ok ? result.value : undefined)
        : Promise.resolve(undefined),
      dragOverWindow: (targetWindowName, ids, clientX, clientY) => {
        const destPane = this.paneForWindowName(targetWindowName)
        if (!destPane) return false
        if (destPane.windowId && !this.allPopoutable(ids)) return false
        return destPane.guides.dragOver(ids, clientX, clientY)
      },
      dragLeaveWindow: targetWindowName => {
        if (targetWindowName) {
          const destPane = targetWindowName === 'main' ? this.host.paneFor(undefined) : this.paneForWindowName(targetWindowName)
          destPane?.guides.dragLeave()
        } else {
          this.clearExternalDragGuides()
        }
      },
      dropOnWindow: (targetWindowName, ids, activeId, clientX, clientY) => {
        const destPane = this.paneForWindowName(targetWindowName)
        if (!destPane) return
        const result = destPane.guides.externalDrop(ids, clientX, clientY)
        if (!result.inRoot) return
        if (destPane.windowId && !this.allPopoutable(ids)) return
        if (result.hit) {
          this.moveIdsToPane(ids, activeId, destPane, {
            group: result.hit.group,
            position: result.hit.position,
            edge: !result.hit.group && destPane.api.groups.length > 0
          })
          return
        }
        this.moveIdsToPane(ids, activeId, destPane, {
          group: result.hoveredGroup ?? destPane.api.activeGroup,
          position: 'center',
          edge: false
        })
      },
      tearOff: (ids, activeId, at) => { this.popOutIds(ids, activeId, at) }
    }
  }

  popOut(id: string, options: { readonly wholeGroup?: boolean; readonly at?: { readonly x: number; readonly y: number } }): void {
    const sourcePane = this.host.paneFor(this.ownerOf(id))
    const sourcePanel = sourcePane?.api.getPanel(id)
    const movingIds = options.wholeGroup && sourcePanel ? sourcePanel.group.panels.map(panel => panel.id) : [id]
    this.popOutIds(movingIds, id, options.at)
  }

  popOutIds(ids: readonly string[], activeId?: string, at?: { readonly x: number; readonly y: number }): void {
    if (this.host.isDisposed() || this.host.isUnloading() || !ids.length || this.globalPopoutCount() >= editorPopoutLimits.maxWindows) return
    const movingIds = [...new Set(ids)]
    if (!this.allPopoutable(movingIds)) return
    const sourceWindowId = this.ownerOf(movingIds[0])
    if (movingIds.some(docId => this.ownerOf(docId) !== sourceWindowId)) return
    const sourcePane = this.host.paneFor(sourceWindowId)
    if (sourceWindowId) {
      const ownedCount = this.adapter.store.getSnapshot().documents.filter(item => this.ownerOf(item.id) === sourceWindowId).length
      if (ownedCount <= movingIds.length) return
    }
    const sourcePanel = sourcePane?.api.getPanel(movingIds[0])
    const addsGroup = !sourcePanel || sourcePanel.group.panels.length > movingIds.length
    if (addsGroup && this.host.totalGroupCount() >= editorGroupLimits.maxTotalGroups) {
      this.workbench.commands.reportWarning(
        this.adapter.groupCapWarning?.('total')
        ?? `The workbench shows at most ${editorGroupLimits.maxTotalGroups} editor groups across all windows.`
      )
      return
    }
    const activeMoving = activeId && movingIds.includes(activeId) ? activeId : movingIds[0]
    const doc = this.adapter.get(activeMoving)
    if (!doc) return
    if (this.waitsForEdits(movingIds, () => this.popOutIds(movingIds, activeId, at))) return
    const scale = pageZoomFactor()
    const windowId = crypto.randomUUID()
    const name = 'varia-editor-' + windowId
    const opened = openEditorPopoutWindow({
      id: windowId,
      name,
      initialTitle: this.adapter.popoutWindowTitle(doc),
      workspace: this.adapter.workspace,
      rootAttributes: this.adapter.popoutRootAttributes?.(windowId),
      openRect: at ? popoutBoundsAt(sourcePane?.root, at) : popoutBounds(sourcePane?.root),
      retryWithNudge: at ? { sourceRoot: sourcePane?.root } : undefined,
      attachWindow: (target, scope, kind) => this.workbench.attachWindow(target, scope, kind)
    })
    if (!opened) {
      this.workbench.commands.reportWarning(
        this.adapter.popoutErrorWarning?.(doc.name)
        ?? `Could not open a new window for ${doc.name}. The document stays in its current window.`
      )
      return
    }
    const { finalRect } = opened
    const dipBounds: EditorPopoutBounds = {
      x: clampPopoutCoordinate(finalRect.x),
      y: clampPopoutCoordinate(finalRect.y),
      width: clampPopoutSize(Math.round(finalRect.width * scale), editorPopoutLimits.minWidth),
      height: clampPopoutSize(Math.round(finalRect.height * scale), editorPopoutLimits.minHeight)
    }
    const record = buildPopoutRecord({
      id: windowId,
      name,
      opened,
      dipBounds,
      pendingInit: { documents: movingIds, active: activeMoving },
      holdsClose: () => this.holdsClose(windowId),
      onClosed: () => this.popoutClosed(windowId)
    })
    this.adapter.onBeforeMoveToWindow?.(movingIds)
    for (const docId of movingIds) this.owners.set(docId, windowId)
    for (const docId of movingIds) this.removeFromSourceWindow(sourceWindowId, docId)
    this.popouts.push(record)
    this.emitPopouts()
    this.host.publish(activeMoving)
    this.adapter.activate(activeMoving)
    this.adapter.onPaneStateChanged?.()
  }

  moveIdsToPane(
    ids: readonly string[],
    activeId: string | undefined,
    targetPane: PaneRuntime,
    drop?: { readonly group?: DockviewGroupPanel; readonly position?: Position; readonly edge?: boolean; readonly index?: number }
  ): void {
    const validIds = [...new Set(ids)].filter(docId => !!this.adapter.get(docId) && this.ownerOf(docId) !== targetPane.windowId)
    if (!validIds.length) return
    if (targetPane.windowId && !this.allPopoutable(validIds)) return
    if (this.waitsForEdits(validIds, () => {
      const pane = this.host.paneFor(targetPane.windowId)
      if (pane) this.moveIdsToPane(validIds, activeId, pane, this.dropStillThere(pane, drop))
    })) return
    const prevOwners = new Map<string, string | undefined>(validIds.map(docId => [docId, this.ownerOf(docId)]))
    const sourceWindowIds = new Set<string | undefined>(prevOwners.values())
    const active = activeId && validIds.includes(activeId) ? activeId : validIds[0]
    this.adapter.onBeforeMoveToWindow?.(validIds)
    for (const docId of validIds) {
      if (targetPane.windowId) this.owners.set(docId, targetPane.windowId)
      else this.owners.delete(docId)
    }
    for (const docId of validIds) this.removeFromSourceWindow(prevOwners.get(docId), docId)
    this.host.withReconciling(() => { this.host.placeIdsInPane(targetPane, validIds, active, drop) })
    for (const sourceWindowId of sourceWindowIds) {
      if (sourceWindowId && sourceWindowId !== targetPane.windowId) this.closePopoutIfEmpty(sourceWindowId, validIds)
    }
    this.host.keepPinsFirst(targetPane)
    this.host.publish(active)
    this.adapter.activate(active)
    this.adapter.onPaneStateChanged?.()
    const switched = !targetPane.windowId && this.ensureMainWorkspace(() => {
      focusWindowOf(targetPane.root)
      this.host.focusLater(targetPane.root.ownerDocument)
      return true
    })
    if (!switched) {
      focusWindowOf(targetPane.root)
      this.host.focusLater(targetPane.root.ownerDocument)
    }
  }

  private ensureMainWorkspace(focus?: () => boolean): boolean {
    if (this.workbench.workspace && this.workbench.workspace.active !== this.adapter.workspace) {
      return this.workbench.workspace.switchTo(this.adapter.workspace, focus ? { focus } : {})
    }
    return false
  }

  private dropStillThere<T extends { readonly group?: DockviewGroupPanel }>(pane: PaneRuntime, drop: T | undefined): T | undefined {
    return drop?.group && !pane.api.groups.includes(drop.group) ? undefined : drop
  }

  moveToMain(id: string, drop?: { readonly group?: string; readonly position?: 'center' | 'left' | 'right' | 'top' | 'bottom'; readonly index?: number }): void {
    const sourceWindowId = this.ownerOf(id)
    const mainPane = this.host.paneFor(undefined)
    if (!sourceWindowId || !mainPane) return
    const targetGroup = drop?.group ? mainPane.api.groups.find(g => g.id === parseWindowGroupId(drop.group!).localId) : undefined
    this.moveIdsToPane([id], id, mainPane, { group: targetGroup, position: drop?.position, index: drop?.index })
  }

  moveToWindow(id: string, targetWindowId: string, drop?: { readonly group?: string; readonly position?: 'center' | 'left' | 'right' | 'top' | 'bottom'; readonly index?: number }): void {
    const targetRecord = this.popoutById(targetWindowId)
    if (!this.adapter.get(id) || !this.adapter.canPopOut(id) || !targetRecord) return
    const sourceWindowId = this.ownerOf(id)
    if (sourceWindowId === targetWindowId) {
      const pane = this.host.paneFor(targetWindowId)
      const panel = pane?.api.getPanel(id)
      const localGroup = drop?.group ? pane?.api.groups.find(g => g.id === parseWindowGroupId(drop.group!).localId) : undefined
      if (pane && panel && localGroup) {
        panel.api.moveTo({ group: localGroup, position: drop?.position ?? 'center', ...drop?.index !== undefined ? { index: drop.index } : {} })
        panel.api.setActive()
        this.host.publish()
        this.host.focusLater(pane.root.ownerDocument)
      }
      return
    }
    const targetPane = this.host.paneFor(targetWindowId)
    if (targetPane) {
      const localGroup = drop?.group ? targetPane.api.groups.find(g => g.id === parseWindowGroupId(drop.group!).localId) : undefined
      this.moveIdsToPane([id], id, targetPane, { group: localGroup, position: drop?.position, index: drop?.index })
      return
    }
    if (this.waitsForEdits([id], () => this.moveToWindow(id, targetWindowId, drop))) return
    this.adapter.onBeforeMoveToWindow?.([id])
    this.owners.set(id, targetWindowId)
    this.removeFromSourceWindow(sourceWindowId, id)
    if (targetRecord.pendingInit) {
      targetRecord.pendingInit = { ...targetRecord.pendingInit, documents: [...targetRecord.pendingInit.documents.filter(item => item !== id), id], active: id }
    }
    if (sourceWindowId) this.closePopoutIfEmpty(sourceWindowId)
    this.host.publish(id)
    this.adapter.activate(id)
    this.adapter.onPaneStateChanged?.()
  }

  removeFromSourceWindow(sourceWindowId: string | undefined, docId: string): void {
    const sourcePane = this.host.paneFor(sourceWindowId)
    if (sourcePane) {
      this.host.withReconciling(() => {
        const panel = sourcePane.api.getPanel(docId)
        if (panel) keepFocus(sourcePane.root, () => sourcePane.api.removePanel(panel))
      })
    }
    const sourceRecord = this.popoutById(sourceWindowId)
    if (sourceRecord?.pendingInit) {
      const remaining = sourceRecord.pendingInit.documents.filter(item => item !== docId)
      sourceRecord.pendingInit = remaining.length
        ? { ...sourceRecord.pendingInit, documents: remaining, active: sourceRecord.pendingInit.active === docId ? remaining[0] : sourceRecord.pendingInit.active }
        : undefined
    }
  }

  closePopoutIfEmpty(windowId: string, movedIds?: readonly string[]): void {
    const stillOwned = this.adapter.store.getSnapshot().documents.some(doc => this.ownerOf(doc.id) === windowId)
    if (!stillOwned) this.closePopoutRecord(windowId, movedIds)
  }

  closePopoutRecord(windowId: string, ownedIds?: readonly string[]): void {
    const record = this.popoutById(windowId)
    if (!record) return
    if (documentDrag.endIf(windowId)) this.clearExternalDragGuides()
    this.adapter.onPopoutRecordClosing?.(record, ownedIds, id => this.ownerOf(id))
    this.host.unregisterPane(windowId)
    this.popouts = this.popouts.filter(item => item !== record)
    record.dispose()
    if (!record.window.closed) {
      try { record.window.close() } catch {}
      if (!record.window.closed) void window.varia?.closePopout?.(record.name).catch(() => {})
    }
    this.emitPopouts()
  }

  moveWindowToPane(
    windowId: string,
    targetPane: PaneRuntime,
    drop?: { readonly group?: DockviewGroupPanel; readonly position?: Position; readonly edge?: boolean; readonly index?: number }
  ): void {
    const record = this.popoutById(windowId)
    if (!record || targetPane.windowId === windowId) return
    if (this.waitsForEdits(this.ownedIdsOf(windowId), () => {
      const target = this.host.paneFor(targetPane.windowId)
      if (target) this.moveWindowToPane(windowId, target, this.dropStillThere(target, drop))
    })) return
    this.dockWindow(record, targetPane, drop)
  }

  private dockWindow(
    record: EditorPopoutRecord,
    targetPane: PaneRuntime,
    drop?: { readonly group?: DockviewGroupPanel; readonly position?: Position; readonly edge?: boolean; readonly index?: number }
  ): void {
    const windowId = record.id
    const pane = this.host.paneFor(windowId)
    const ordered = this.ownedIdsOf(windowId)
    let activeInWindow: string | undefined
    try { activeInWindow = pane?.api.activePanel?.id ?? record.pendingInit?.active ?? ordered[0] }
    catch { activeInWindow = record.pendingInit?.active ?? ordered[0] }
    try { this.adapter.onBeforeMoveToWindow?.(ordered) } catch { /* Closing window may already be torn down. */ }
    for (const docId of [...this.owners.keys()]) {
      if (this.owners.get(docId) !== windowId) continue
      if (targetPane.windowId) this.owners.set(docId, targetPane.windowId)
      else this.owners.delete(docId)
    }
    this.host.withReconciling(() => {
      this.closePopoutRecord(windowId, ordered)
      this.host.placeIdsInPane(targetPane, ordered, activeInWindow, drop)
    })
    this.host.keepPinsFirst(targetPane)
    const nextActive = (activeInWindow && this.adapter.get(activeInWindow) ? activeInWindow : undefined) ?? targetPane.api.activePanel?.id
    this.host.publish(nextActive)
    if (nextActive) this.adapter.activate(nextActive)
    this.adapter.onPaneStateChanged?.()
    const switched = !targetPane.windowId && this.ensureMainWorkspace(() => {
      focusWindowOf(targetPane.root)
      this.host.focusLater(targetPane.root.ownerDocument)
      return true
    })
    if (!switched) {
      focusWindowOf(targetPane.root)
      this.host.focusLater(targetPane.root.ownerDocument)
    }
  }

  moveWindowToMain(windowId: string): void {
    const mainPane = this.host.paneFor(undefined)
    if (mainPane) this.moveWindowToPane(windowId, mainPane)
  }

  moveAllToMain(): void {
    const ids = this.popouts.map(record => record.id)
    // One round of questions for all of them.
    if (this.waitsForEdits(ids.flatMap(id => this.ownedIdsOf(id)), () => this.moveAllToMain())) return
    for (const id of ids) this.moveWindowToMain(id)
  }

  snapshotPopout(record: EditorPopoutRecord): FrozenPopoutSnapshot {
    const bounds = measureWindowBounds(record)
    record.bounds = bounds
    const pane = this.host.paneFor(record.id)
    let layout: SerializedDockview | undefined
    const tabRows = new Map<string, EditorTabRows>()
    if (pane) {
      try {
        layout = pane.api.toJSON()
        for (const group of pane.api.groups) {
          const rows = this.adapter.editorGroups.getTabRows(windowGroupId(record.id, group.id))
          if (rows) tabRows.set(group.id, rows)
        }
      } catch { layout = undefined }
    } else if (record.pendingInit?.layout) {
      layout = record.pendingInit.layout
      for (const group of groupsOf(layout, record.id)) {
        const localId = parseWindowGroupId(group.id).localId
        const rows = this.adapter.editorGroups.getTabRows(group.id)
        if (rows) tabRows.set(localId, rows)
      }
    }
    const documents = this.ownedIdsOf(record.id)
    let active: string | undefined
    try { active = pane?.api.activePanel?.id ?? record.pendingInit?.active ?? documents[0] }
    catch { active = record.pendingInit?.active ?? documents[0] }
    return { id: record.id, layout, tabRows, documents, active, bounds, closedDuringClose: false }
  }

  collectCaptureSnapshots(): FrozenPopoutSnapshot[] {
    const snapshots: FrozenPopoutSnapshot[] = []
    if (this.closing) {
      const seenIds = new Set<string>()
      for (const frozen of this.frozenPopouts) {
        seenIds.add(frozen.id)
        const live = this.popoutById(frozen.id)
        snapshots.push(live ? this.snapshotPopout(live) : frozen)
      }
      for (const live of this.popouts) {
        if (!seenIds.has(live.id)) snapshots.push(this.snapshotPopout(live))
      }
    } else {
      for (const record of this.popouts) snapshots.push(this.snapshotPopout(record))
    }
    return snapshots
  }

  prepareClose(): void {
    this.closing = true
    const alreadyClosed = this.frozenPopouts.filter(item => item.closedDuringClose)
    const live = this.popouts.map(record => this.snapshotPopout(record))
    this.frozenPopouts = [...alreadyClosed, ...live]
  }

  closeCancelled(): void {
    if (!this.closing && !this.frozenPopouts.length) return
    this.closing = false
    const closedSnapshots = this.frozenPopouts.filter(item => item.closedDuringClose)
    this.frozenPopouts = []
    if (!closedSnapshots.length) return
    const mainPane = this.host.paneFor(undefined)
    for (const snapshot of closedSnapshots) {
      const stillOpen = snapshot.documents.filter(docId => !!this.adapter.get(docId) && this.ownerOf(docId) === snapshot.id)
      for (const [docId, owner] of [...this.owners]) {
        if (owner === snapshot.id) this.owners.delete(docId)
      }
      if (mainPane && stillOpen.length) {
        const active = snapshot.active && stillOpen.includes(snapshot.active) ? snapshot.active : stillOpen[0]
        this.host.withReconciling(() => { this.host.placeIdsInPane(mainPane, stillOpen, active) })
      }
    }
    if (mainPane) this.host.keepPinsFirst(mainPane)
    this.host.reconcile()
    this.host.publish()
    this.adapter.onPaneStateChanged?.()
  }

  popoutClosed(windowId: string): void {
    if (this.host.isUnloading() || this.host.isDisposed()) return
    const record = this.popoutById(windowId)
    if (!record) return
    if (this.closing) {
      const index = this.frozenPopouts.findIndex(item => item.id === windowId)
      const existing = index >= 0 ? this.frozenPopouts[index] : undefined
      const fresh = this.snapshotPopout(record)
      const snapshot: FrozenPopoutSnapshot = {
        id: windowId,
        layout: fresh.layout ?? existing?.layout,
        tabRows: fresh.layout ? fresh.tabRows : (existing?.tabRows ?? fresh.tabRows),
        documents: fresh.documents.length ? fresh.documents : (existing?.documents ?? []),
        active: fresh.active ?? existing?.active,
        bounds: fresh.bounds,
        closedDuringClose: true
      }
      if (index >= 0) this.frozenPopouts[index] = snapshot
      else this.frozenPopouts.push(snapshot)
      try { this.adapter.onBeforeMoveToWindow?.(snapshot.documents) } catch {}
      this.closePopoutRecord(windowId, snapshot.documents)
      return
    }
    if (this.docking.has(windowId)) return
    const dock = () => {
      const mainPane = this.host.paneFor(undefined)
      if (mainPane) this.dockWindow(record, mainPane)
    }
    // Chromium does not hold the close of a window the user never pressed or typed in.
    const applied = this.adapter.confirmMoveToWindow?.(this.ownedIdsOf(windowId), true)
    if (!applied) { dock(); return }
    this.docking.add(windowId)
    void applied.catch(() => false).then(() => {
      this.docking.delete(windowId)
      if (!this.host.isUnloading() && !this.host.isDisposed() && this.popoutById(windowId)) dock()
    })
  }

  pollPopouts(): void {
    if (this.host.isDisposed() || this.host.isUnloading()) return
    for (const record of [...this.popouts]) {
      if (record.window.closed) { this.popoutClosed(record.id); continue }
      record.bounds = measureWindowBounds(record)
    }
  }

  openRestoredPopout(win: RestoredEditorWindow, suppressInitialFocus: boolean): boolean {
    if (this.host.isDisposed() || this.host.isUnloading() || !win.documents.length || this.globalPopoutCount() >= editorPopoutLimits.maxWindows) return false
    const activeId = win.active && win.documents.includes(win.active) ? win.active : win.documents[0]
    const doc = this.adapter.get(activeId)
    if (!doc) return false
    const dipBounds: EditorPopoutBounds = {
      x: clampPopoutCoordinate(win.bounds.x),
      y: clampPopoutCoordinate(win.bounds.y),
      width: clampPopoutSize(win.bounds.width, editorPopoutLimits.minWidth),
      height: clampPopoutSize(win.bounds.height, editorPopoutLimits.minHeight)
    }
    const scale = pageZoomFactor()
    const maxWidthCss = Math.max(editorPopoutLimits.minWidth, Math.floor(editorPopoutLimits.maxSize / scale))
    const maxHeightCss = Math.max(editorPopoutLimits.minHeight, Math.floor(editorPopoutLimits.maxSize / scale))
    const openRect = {
      x: dipBounds.x,
      y: dipBounds.y,
      width: Math.min(maxWidthCss, clampPopoutSize(Math.round(dipBounds.width / scale), minimumCssLength(editorPopoutLimits.minWidth, scale))),
      height: Math.min(maxHeightCss, clampPopoutSize(Math.round(dipBounds.height / scale), minimumCssLength(editorPopoutLimits.minHeight, scale)))
    }
    const name = 'varia-editor-' + crypto.randomUUID()
    const opened = openEditorPopoutWindow({
      id: win.id,
      name,
      initialTitle: this.adapter.popoutWindowTitle(doc),
      workspace: this.adapter.workspace,
      rootAttributes: this.adapter.popoutRootAttributes?.(win.id),
      openRect,
      attachWindow: (target, scope, kind) => this.workbench.attachWindow(target, scope, kind)
    })
    if (!opened) return false
    const record = buildPopoutRecord({
      id: win.id,
      name,
      opened,
      dipBounds,
      pendingInit: { documents: win.documents, active: activeId, layout: win.json },
      suppressInitialFocus,
      holdsClose: () => this.holdsClose(win.id),
      onFirstFocus: () => this.host.focusShown(win.id),
      onClosed: () => this.popoutClosed(win.id)
    })
    for (const docId of win.documents) this.owners.set(docId, win.id)
    this.popouts.push(record)
    return true
  }

  resetForRestore(): void {
    this.closing = false
    this.frozenPopouts = []
    for (const record of [...this.popouts]) this.closePopoutRecord(record.id)
    this.owners.clear()
  }

  dispose(): void {
    this.closing = false
    this.frozenPopouts = []
    for (const record of [...this.popouts]) this.closePopoutRecord(record.id)
    this.popoutListeners.clear()
  }
}
