import type { DockviewApi, DockviewGroupPanel, IDockviewPanel, Position } from 'dockview-react'
import { editorGroupLimits, parseWindowGroupId, restoreEditorLayout, windowGroupId, type EditorGroupsLayout, type EditorTabRows } from '../../../shared/editor-groups'
import { focusNowhere, focusWindowOf, isElement } from '../core/focus'
import { nextFrame } from '../core/frame'
import { focusWhenDrawn } from '../core/modal'
import { observeResize, windows } from '../core/windows'
import type { Workbench } from '../core/workbench'
import { DockingGuides } from '../docking-guides'
import type { EditorGroupHost, EditorGroupInfo, EditorMove } from '../services/editor-groups'
import type { EditorStatusService } from '../services/editor-status'
import { captureMultiWindowLayout, hydratePendingPopoutPane, pendingPopoutGroups, placeDocumentsInPane } from './editor-layout-serialization'
import { EditorPopoutCoordinator, type PaneRuntime, type PopoutWorkbench } from './EditorPopoutCoordinator'
import { groupColumns, groupMinimumWidth, groupsOf } from './layout-bounds'
import { addOptions, bindPopoutWindowDrag, chooseFocusedTabs, followFocus, keepFocus, nameGroupRegions, paneKey, panelOptions } from './pane-dom'
import type { EditorPopoutRecord, EditorPopoutWindowActions, TabDocumentAdapter, TabDocumentItem } from './tab-document-host'

export type EditorAreaWorkbench = PopoutWorkbench & Pick<Workbench, 'gestures'>

const modifierKeys = new Set(['Alt', 'AltGraph', 'Control', 'Meta', 'Shift'])

/**
 * Coordinates the Main Window editor area and every open OS editor popout window for one workspace's `TabDocumentAdapter`
 * and `EditorGroupService`: document-to-window ownership, deterministic new-document routing, asynchronous popout mount
 * handshakes, pin ordering, group caps, and Hot Exit layout capture/restore.
 */
export class EditorAreaController implements EditorGroupHost, EditorPopoutWindowActions {
  private readonly panes = new Map<string, PaneRuntime>()
  readonly popoutCoordinator: EditorPopoutCoordinator
  private readonly storeDisposables: { dispose(): void }[] = []
  private reconciling = false
  private restoringLayout = false
  private unloading = false
  private disposed = false

  constructor(
    private readonly workbench: EditorAreaWorkbench,
    readonly adapter: TabDocumentAdapter
  ) {
    this.popoutCoordinator = new EditorPopoutCoordinator(workbench, adapter, {
      paneFor: windowId => this.paneFor(windowId),
      allPanes: () => this.panes.values(),
      unregisterPane: windowId => this.unregisterPane(windowId),
      placeIdsInPane: (targetPane, ordered, activeId, drop) => this.placeIdsInPane(targetPane, ordered, activeId, drop),
      keepPinsFirst: pane => this.keepPinsFirst(pane),
      reconcile: defaultToMain => this.reconcile(defaultToMain),
      publish: overrideActiveId => this.publish(overrideActiveId),
      focusLater: doc => this.focusLater(doc),
      focusShown: windowId => this.focusShown(windowId),
      withReconciling: run => {
        const prev = this.reconciling
        this.reconciling = true
        try { return run() } finally { this.reconciling = prev }
      },
      totalGroupCount: () => this.totalGroupCount(),
      isDisposed: () => this.disposed,
      isUnloading: () => this.unloading
    })
  }

  /** Subscribes to the adapter's document store (re-entrant for React StrictMode remounts). */
  attachLifecycle(): void {
    this.disposed = false
    this.unloading = false
    if (this.storeDisposables.length) return
    this.storeDisposables.push({ dispose: this.adapter.store.subscribe(() => this.reconcile()) })
  }

  subscribePopouts(listener: (records: readonly EditorPopoutRecord[]) => void): () => void {
    return this.popoutCoordinator.subscribePopouts(listener)
  }
  setUnloading(): void { this.unloading = true }
  paneFor(windowId: string | undefined): PaneRuntime | undefined { return this.panes.get(paneKey(windowId)) }
  hasPane(windowId: string | undefined): boolean { return this.panes.has(paneKey(windowId)) }
  isFocusInArea(windowId: string | undefined): boolean { return this.paneFor(windowId)?.focusInArea ?? false }
  clearExternalDragGuides(): void { this.popoutCoordinator.clearExternalDragGuides() }
  moveWindowToMain(windowId: string): void { this.popoutCoordinator.moveWindowToMain(windowId) }
  moveAllToMain(): void { this.popoutCoordinator.moveAllToMain() }
  pollPopouts(): void { this.popoutCoordinator.pollPopouts() }

  private totalGroupCount(): number {
    let total = 0
    for (const pane of this.panes.values()) total += pane.api.groups.length
    for (const record of this.popoutCoordinator.records) {
      if (!this.panes.has(record.id)) {
        total += record.pendingInit?.layout ? Math.max(1, groupsOf(record.pendingInit.layout, record.id).length) : 1
      }
    }
    return total
  }

  /** Activates `windowId`'s clicked/focused group (or its active panel) in the adapter. */
  activateWindow(windowId: string | undefined, target?: EventTarget | null, options?: { readonly reveal?: boolean }): void {
    if (this.disposed || this.reconciling) return
    const pane = this.paneFor(windowId)
    if (pane && isElement(target)) {
      const group = pane.api.groups.find(item => item.element.contains(target))
      if (group && group !== pane.api.activeGroup && group.activePanel) group.api.setActive()
    }
    const activePanelId = pane?.api.activePanel?.id ?? this.popoutCoordinator.popoutById(windowId)?.pendingInit?.active
    if (!activePanelId) return
    const changed = this.adapter.store.getSnapshot().activeId !== activePanelId
    if (changed) {
      this.publish(activePanelId)
      this.adapter.activate(activePanelId, options)
    }
    this.adapter.onPaneStateChanged?.()
    if (changed) this.publish()
  }

  /** The document currently shown in the main window for this workspace, or undefined when unavailable or blocked by a modal. */
  mainShownDocument(): string | undefined {
    if (this.disposed || this.reconciling) return undefined
    const pane = this.paneFor(undefined)
    if (!pane) return undefined
    if (this.workbench.workspace && this.workbench.workspace.active !== this.adapter.workspace) return undefined
    const page = pane.root.ownerDocument
    if (page.querySelector('[aria-modal="true"]')) return undefined
    return pane.api.activePanel?.id || undefined
  }

  /** Synchronizes the active document to what the main window shows when a menu command runs while main is active (e.g. macOS Cmd+` or Window menu commands). */
  activateMainWindow(options?: { readonly force?: boolean }): void {
    const shown = this.mainShownDocument()
    if (!shown || this.adapter.store.getSnapshot().activeId === shown) return
    const pane = this.paneFor(undefined)
    const page = pane?.root.ownerDocument
    const view = page?.defaultView
    if (!pane || !page || !view || windows.active() !== view) return
    if (!options?.force) {
      const focusTarget = isElement(page.activeElement) ? page.activeElement : pane.root
      if (this.adapter.keepsActiveDocument?.(focusTarget)) return
    }
    this.activateWindow(undefined, undefined, { reveal: false })
  }

  /** Gives the keyboard to what this window shows, which need not be the active document: the user may have left that one in another window. */
  focusShown(windowId: string | undefined): void {
    this.activateWindow(windowId)
    this.adapter.focusDocument(this.adapter.store.getSnapshot().activeId)
  }

  registerPane(windowId: string | undefined, api: DockviewApi, root: HTMLElement, localStatus?: EditorStatusService): void {
    if (this.disposed || (windowId && !this.popoutCoordinator.popoutById(windowId))) return
    const key = paneKey(windowId)
    this.unregisterPane(windowId)
    const { editorGroups } = this.adapter
    const onStripDoubleClick = this.adapter.onStripDoubleClick
      ? (event: MouseEvent) => {
          const target = event.target
          if (!isElement(target) || !target.closest('.dv-tabs-and-actions-container') || target.closest('.dv-tab, button, a, input, [role="menu"], [role="listbox"]') || !this.workbench.gestures.matches('documentTabs.newQuery', event)) return
          const group = api.groups.find(group => group.element.contains(target))
          if (!group) return
          group.api.setActive()
          this.adapter.onStripDoubleClick!(windowGroupId(windowId, group.id))
        }
      : undefined
    if (onStripDoubleClick) root.addEventListener('dblclick', onStripDoubleClick)
    const view = root.ownerDocument.defaultView
    const onWindowFocus = () => {
      if (this.disposed || this.reconciling) return
      if (windowId) {
        const record = this.popoutCoordinator.popoutById(windowId)
        if (record?.suppressInitialFocus) return
        this.activateWindow(windowId)
      }
    }
    if (windowId) view?.addEventListener('focus', onWindowFocus)
    const windowName = windowId ? this.popoutCoordinator.popoutById(windowId)?.name ?? '' : 'main'
    const crossWindow = this.popoutCoordinator.buildCrossWindowHost(windowName)
    const guides = new DockingGuides(
      api,
      root,
      error => this.workbench.commands.reportError(error instanceof Error ? error.message : 'The editor could not move.'),
      () => false,
      unmoved => {
        if (!unmoved || api.activePanel?.id !== unmoved || this.paneFor(windowId)?.api !== api) return
        const active = root.ownerDocument.activeElement
        if (active && root.contains(active) && active.matches('.dv-tab[data-document-tab]')
          && active.querySelector('[data-tab-id]')?.getAttribute('data-tab-id') === unmoved) this.focusLater(root.ownerDocument)
      },
      crossWindow,
      this.adapter.workspace
    )
    api.updateOptions({ dropPositionResolver: guides })
    const regions = nameGroupRegions(root)
    const pane: PaneRuntime = { key, windowId, api, root, guides, disposables: [], regions, localStatus, focusInArea: true, sortingPins: false }
    const windowDrag = bindPopoutWindowDrag({
      root,
      windowId,
      workspace: this.adapter.workspace,
      guides,
      isMainWorkspaceActive: () => !this.workbench.workspace || this.workbench.workspace.active === this.adapter.workspace,
      hasPopout: id => !!this.popoutCoordinator.popoutById(id),
      ownedIdsOf: id => this.popoutCoordinator.ownedIdsOf(id),
      clearOtherGuides: () => { for (const other of this.panes.values()) if (other !== pane) other.guides.dragLeave() },
      clearAllGuides: () => this.clearExternalDragGuides(),
      onDrop: (draggedWinId, drop) => this.popoutCoordinator.moveWindowToPane(draggedWinId, pane, drop),
      hasGroups: () => pane.api.groups.length > 0,
      activeGroup: () => pane.api.activeGroup
    })
    const refreshVisibility = () => { if (!this.reconciling && this.panes.get(key) === pane) this.publish() }
    if (windowId) {
      const page = root.ownerDocument
      page.addEventListener('visibilitychange', refreshVisibility)
      pane.disposables.push({ dispose: () => page.removeEventListener('visibilitychange', refreshVisibility) })
    }
    if (view) {
      const hasBlockingModal = (page: Document) => !!page.querySelector('[aria-modal="true"]')
        || (typeof document !== 'undefined' && page !== document && !!document.querySelector('[aria-modal="true"]'))
      // User input, not focus: code focusing an element (such as a dialog opening in main) is not the user moving back.
      // Subscribing through WindowRegistry runs in capture phase before KeybindingService and MenuService, so the very
      // first shortcut (Ctrl+S, F5, F6) or menubar press acts on the document this window shows.
      const onWindowInput = (event?: Event) => {
        if (this.disposed || this.reconciling || this.panes.get(key) !== pane) return
        if (!windowId && this.workbench.workspace && this.workbench.workspace.active !== this.adapter.workspace) return
        const page = root.ownerDocument
        if (hasBlockingModal(page)) return
        if (!windowId && event?.type === 'keydown' && modifierKeys.has((event as KeyboardEvent).key)) return
        const target = event?.target
        if (isElement(target)) {
          if (target.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) return
          if (!windowId && this.adapter.keepsActiveDocument?.(target, event)) return
          // Switching away from this workspace in the switcher (primary click on the other tab, or unmodified
          // navigation/activation keys) leaves it rather than returning to its document; shortcuts pressed there still activate.
          if (!windowId && target.closest('.workspace-switcher')) {
            const onOtherTab = !!target.closest('[role="tab"]') && !target.closest(`#workspace-tab-${this.adapter.workspace}`)
            if (event?.type === 'pointerdown') {
              if ((event as PointerEvent).button === 0 && onOtherTab) return
            } else if (event?.type === 'keydown') {
              const keyEvent = event as KeyboardEvent
              const unmodified = !keyEvent.ctrlKey && !keyEvent.altKey && !keyEvent.metaKey
              const keyPressed = keyEvent.key
              const leaving = unmodified && (
                keyPressed === 'ArrowLeft' || keyPressed === 'ArrowRight'
                || (keyPressed === 'Home' && this.adapter.workspace !== 'sql')
                || (keyPressed === 'End' && this.adapter.workspace !== 'ssis')
                || (onOtherTab && (keyPressed === 'Enter' || keyPressed === ' '))
              )
              if (leaving) return
            }
          }
        }
        const shown = pane.api.activePanel?.id
        if (!shown || this.adapter.store.getSnapshot().activeId === shown) return
        const insideEditor = isElement(target) && root.contains(target)
        const groupTarget = event?.type === 'pointerdown'
          && (event as PointerEvent).button === 0
          && insideEditor
          && !target.closest('.tab-close, .tab-pin, .tab-rename')
          ? target
          : undefined
        // Input outside the editor area (Object Explorer, toolbar, menubar) synchronizes ownership passively so an
        // outer maximized/tabbed Object Explorer panel is never un-maximized or hidden under the user's pointer.
        this.activateWindow(windowId, groupTarget, !windowId && !insideEditor ? { reveal: false } : undefined)
      }
      if (windows.has(view)) {
        pane.disposables.push(windows.onDidInput((target, event) => { if (target === view) onWindowInput(event) }))
      } else {
        const events = ['pointerdown', 'keydown'] as const
        for (const type of events) view.addEventListener(type, onWindowInput, true)
        pane.disposables.push({ dispose: () => { for (const type of events) view.removeEventListener(type, onWindowInput, true) } })
      }
      // Entering this workspace in the main window (e.g. clicking SQL Workbench after SSIS Studio) immediately makes
      // main's shown document active so focus restoration, native menus and toolbar state agree without a second input.
      if (!windowId && typeof this.workbench.workspace?.subscribe === 'function') {
        let lastWorkspace = this.workbench.workspace.active
        const unsubscribeWorkspace = this.workbench.workspace.subscribe(() => {
          const next = this.workbench.workspace!.active
          const entered = next === this.adapter.workspace && lastWorkspace !== next
          lastWorkspace = next
          if (!entered || this.disposed || this.reconciling || this.panes.get(key) !== pane) return
          if (hasBlockingModal(root.ownerDocument) || windows.active() !== view) return
          const shown = pane.api.activePanel?.id
          if (shown && this.adapter.store.getSnapshot().activeId !== shown) this.activateWindow(undefined, undefined, { reveal: false })
        })
        pane.disposables.push({ dispose: unsubscribeWorkspace })
      }
    }
    const adapterMount = this.adapter.onPaneMounted?.({ key, windowId, api, root, localStatus })
    pane.disposables.push(
      guides,
      regions,
      windowDrag,
      ...onStripDoubleClick ? [{ dispose: () => root.removeEventListener('dblclick', onStripDoubleClick) }] : [],
      { dispose: () => { if (windowId) view?.removeEventListener('focus', onWindowFocus) } },
      ...adapterMount ? [adapterMount] : [],
      observeResize(root, () => this.fitGroups(pane)),
      api.onDidMaximizedGroupChange(() => { this.fitGroups(pane); refreshVisibility() }),
      api.onDidActivePanelChange(event => {
        if (!this.reconciling && event.panel && this.adapter.store.getSnapshot().activeId !== event.panel.id) {
          this.publish(event.panel.id)
          this.adapter.activate(event.panel.id)
        }
        this.adapter.onPaneStateChanged?.()
        if (!this.reconciling) this.publish()
      }),
      api.onDidLayoutChange(() => { if (this.reconciling) return; this.fitGroups(pane); this.keepPinsFirst(pane); this.publish() }),
      api.onDidRemoveGroup(group => {
        this.adapter.onGroupRemoved?.(windowId, group.id)
        if (!this.restoringLayout) editorGroups.forgetTabRows(windowGroupId(windowId, group.id))
      }),
      api.onDidAddGroup(group => {
        if (api.groups.length > editorGroupLimits.groups || this.totalGroupCount() > editorGroupLimits.maxTotalGroups) {
          queueMicrotask(() => this.mergeInto(pane, group))
        }
      }),
      followFocus(root, inside => {
        pane.focusInArea = inside
        if (inside) for (const other of this.panes.values()) if (other !== pane) other.focusInArea = false
        if (!inside) this.adapter.dropPendingFocus?.()
      }),
      chooseFocusedTabs(root, id => { if (this.adapter.store.getSnapshot().activeId !== id) api.getPanel(id)?.api.setActive() })
    )
    this.panes.set(key, pane)
    if (!windowId) pane.disposables.push(editorGroups.attach(this))
    const record = this.popoutCoordinator.popoutById(windowId)
    if (windowId && record?.pendingInit) {
      const init = record.pendingInit
      record.pendingInit = undefined
      this.reconciling = true
      try {
        hydratePendingPopoutPane({
          api,
          windowId,
          init,
          documents: this.adapter.store.getSnapshot().documents,
          ownerOf: id => this.popoutCoordinator.ownerOf(id),
          addPanel: (id, name, inactive) => { this.addToPane(pane, id, name, inactive) },
          guard: panel => this.guard(panel),
          setRestoring: value => { this.restoringLayout = value }
        })
      } finally { this.restoringLayout = false; this.reconciling = false }
      this.adapter.onRestorePrunePane?.(windowId, api)
      this.keepPinsFirst(pane)
    }
    this.reconcile()
    this.publish()
    this.adapter.onPaneStateChanged?.()
    if (windowId) {
      const activeId = this.adapter.store.getSnapshot().activeId
      if (activeId && this.popoutCoordinator.ownerOf(activeId) === windowId) {
        focusWindowOf(root)
        this.focusLater(root.ownerDocument)
      }
    }
  }

  unregisterPane(windowId: string | undefined): void {
    const key = paneKey(windowId)
    const pane = this.panes.get(key)
    if (!pane) return
    this.panes.delete(key)
    pane.disposables.forEach(item => item.dispose())
    pane.disposables.length = 0
    this.adapter.onPaneUnmounted?.(windowId)
  }

  private routeNewDocument(doc: TabDocumentItem): { readonly windowId?: string; readonly localGroupId?: string } {
    const allowPopout = this.adapter.canOpenInPopout ? this.adapter.canOpenInPopout(doc.id) : doc.canPopOut
    const target = this.adapter.editorGroups.pendingTargetGroup()
    if (target) {
      const { windowId, localId } = parseWindowGroupId(target)
      if (!windowId || (allowPopout && this.popoutCoordinator.popoutById(windowId))) return { windowId, localGroupId: localId }
    }
    if (!allowPopout) return {}
    const activeWin = windows.active()
    const popout = activeWin ? this.popoutCoordinator.findByWindow(activeWin) : undefined
    return popout ? { windowId: popout.id } : {}
  }

  private reconcile(defaultToMain = false): void {
    if (this.disposed || this.reconciling) return
    const mainPane = this.paneFor(undefined)
    if (!mainPane) return
    const { documents: list, activeId } = this.adapter.store.getSnapshot()
    const open = new Set(list.map(document => document.id))
    const focused = this.focusedDocument()
    const tabFocusLeaves = !!focused && !open.has(focused)
    // The window the user closes in, when the keyboard goes with the tab or the document.
    const leaving = [...this.panes.values()].find(pane => pane.api.panels.some(panel => !open.has(panel.id) && (panel.id === focused || panel.group.activePanel === panel && this.losesFocus(panel))))
    let mainOnlyOpenedFromPopout = false

    for (const [docId, winId] of [...this.popoutCoordinator.owners]) {
      if (!open.has(docId) || (!this.popoutCoordinator.popoutById(winId) && !this.popoutCoordinator.isClosedDuringClose(winId))) {
        this.popoutCoordinator.owners.delete(docId)
      }
    }
    const pendingGroupByDoc = new Map<string, string>()
    for (const doc of list) {
      if (this.popoutCoordinator.owners.get(doc.id) || mainPane.api.getPanel(doc.id)) continue
      const route = defaultToMain ? {} : this.routeNewDocument(doc)
      if (route.windowId) {
        this.popoutCoordinator.owners.set(doc.id, route.windowId)
        const rec = this.popoutCoordinator.popoutById(route.windowId)
        if (rec?.pendingInit && !rec.pendingInit.documents.includes(doc.id)) {
          rec.pendingInit = { ...rec.pendingInit, documents: [...rec.pendingInit.documents, doc.id], active: doc.id === activeId ? doc.id : rec.pendingInit.active }
        }
      } else {
        const allowPopout = this.adapter.canOpenInPopout ? this.adapter.canOpenInPopout(doc.id) : doc.canPopOut
        const activeWin = windows.active()
        if (!allowPopout && activeWin && activeWin !== window && windows.workspaceOf(activeWin) === this.adapter.workspace) mainOnlyOpenedFromPopout = true
      }
      if (route.localGroupId) pendingGroupByDoc.set(doc.id, route.localGroupId)
    }

    this.reconciling = true
    try {
      for (const pane of this.panes.values()) {
        const gone = pane.api.panels.filter(panel => !open.has(panel.id) || this.popoutCoordinator.ownerOf(panel.id) !== pane.windowId)
        if (gone.length) keepFocus(pane.root, () => { for (const panel of gone) pane.api.removePanel(panel) })
        for (const doc of list) {
          if (this.popoutCoordinator.ownerOf(doc.id) !== pane.windowId) continue
          const panel = pane.api.getPanel(doc.id)
          if (!panel) this.addToPane(pane, doc.id, doc.name, doc.id !== activeId, pendingGroupByDoc.get(doc.id))
          else if (panel.title !== doc.name) panel.api.setTitle(doc.name)
        }
      }
    } finally { this.reconciling = false }

    const emptyPopouts: string[] = []
    for (const record of [...this.popoutCoordinator.records]) {
      if (record.pendingInit) {
        const remaining = record.pendingInit.documents.filter(id => open.has(id) && this.popoutCoordinator.ownerOf(id) === record.id)
        record.pendingInit = remaining.length
          ? { ...record.pendingInit, documents: remaining, active: record.pendingInit.active && remaining.includes(record.pendingInit.active) ? record.pendingInit.active : remaining[0] }
          : undefined
      }
      if (!list.some(doc => this.popoutCoordinator.ownerOf(doc.id) === record.id)) emptyPopouts.push(record.id)
    }
    for (const winId of emptyPopouts) this.popoutCoordinator.closePopoutRecord(winId)

    for (const pane of this.panes.values()) this.keepPinsFirst(pane)

    if (activeId) {
      const ownerPane = this.paneFor(this.popoutCoordinator.ownerOf(activeId))
      if (ownerPane && ownerPane.api.activePanel?.id !== activeId) {
        this.reconciling = true
        try { ownerPane.api.getPanel(activeId)?.api.setActive() } finally { this.reconciling = false }
      }
      // The keyboard stays in that window: the active document can be in another one, left behind it.
      const stay = leaving && leaving !== ownerPane && !emptyPopouts.includes(leaving.windowId ?? '') ? leaving : undefined
      const pane = stay ?? (leaving || emptyPopouts.length ? ownerPane : undefined)
      if (stay) this.activateWindow(stay.windowId)
      const shown = pane?.api.activePanel?.id
      if (pane && !shown) this.focusEmpty(pane)
      else if (pane && shown) {
        focusWindowOf(pane.root)
        if (tabFocusLeaves) pane.root.querySelector(`[data-tab-id="${CSS.escape(shown)}"]`)?.closest<HTMLElement>('.dv-tab')?.focus()
        else this.focusLater(pane.root.ownerDocument)
      }
    } else if (!open.size && (leaving || emptyPopouts.length > 0)) {
      focusWindowOf(mainPane.root)
      this.focusEmpty(mainPane)
    }
    if (mainOnlyOpenedFromPopout) focusWindowOf(mainPane.root)
    this.adapter.onPaneStateChanged?.()
    this.publish()
  }

  /** Whether closing `panel` leaves the keyboard nowhere: it is in the panel's document (not in the tab strip), or already nowhere in that window (`focusNowhere`). */
  private losesFocus(panel: IDockviewPanel): boolean {
    const { element } = panel.group, active = windows.activeElement()
    return !!active && (focusNowhere(active, element) || element.contains(active) && !active.closest('.dv-tabs-and-actions-container'))
  }

  /**
   * Keeps each group wide enough for a tab's name beside the strip's buttons, as far as the pane has the room for as many
   * groups as it shows side by side. Dockview follows the pane's width a frame late: a narrower pane lowers the minimum
   * before that layout, which then keeps the groups' proportions, and a wider one raises it after.
   */
  private fitGroups(pane: PaneRuntime): void {
    const { api } = pane, width = Math.min(api.width, pane.root.clientWidth)
    if (this.disposed || width <= 0 || api.hasMaximizedGroup()) return
    const minimumWidth = groupMinimumWidth(width, api.groups.length > 1 ? groupColumns(api.toJSON()) : 1)
    for (const group of api.groups) if (group.minimumWidth !== minimumWidth) group.api.setConstraints({ minimumWidth })
  }

  private addToPane(pane: PaneRuntime, id: string, title: string, inactive: boolean, preferredGroupId?: string): IDockviewPanel {
    const group = (preferredGroupId ? pane.api.groups.find(item => item.id === preferredGroupId) : undefined)
      ?? pane.api.activeGroup
      ?? pane.api.groups[0]
    const panel = pane.api.addPanel({ ...addOptions(id, title), ...group ? { position: { referenceGroup: group } } : {}, inactive })
    this.guard(panel)
    return panel
  }

  private placeIdsInPane(
    targetPane: PaneRuntime,
    ordered: readonly string[],
    activeId: string | undefined,
    drop?: { readonly group?: DockviewGroupPanel; readonly position?: Position; readonly edge?: boolean; readonly index?: number }
  ): void {
    placeDocumentsInPane({
      targetPane,
      ordered,
      activeId,
      drop,
      getDocument: id => this.adapter.get(id),
      totalGroupCount: () => this.totalGroupCount(),
      reportWarning: message => this.workbench.commands.reportWarning(message),
      groupCapWarning: this.adapter.groupCapWarning,
      guard: panel => this.guard(panel)
    })
  }

  private keepPinsFirst(pane: PaneRuntime): void {
    if (this.disposed || pane.sortingPins) return
    const pinned = (panel: IDockviewPanel) => !!this.adapter.get(panel.id)?.pinned
    const reconciling = this.reconciling
    pane.sortingPins = this.reconciling = true
    try {
      for (const group of pane.api.groups) {
        const order = [...group.panels.filter(pinned), ...group.panels.filter(panel => !pinned(panel))]
        if (order.every((panel, index) => group.panels[index] === panel)) continue
        const shown = group.activePanel
        order.forEach((panel, index) => { if (group.panels[index] !== panel) panel.api.moveTo({ group, position: 'center', index, skipSetActive: true }) })
        if (shown && group.activePanel !== shown) group.model.openPanel(shown, { skipSetGroupActive: true })
      }
    } finally { pane.sortingPins = false; this.reconciling = reconciling }
  }

  private guard(panel: IDockviewPanel): void {
    const id = panel.id
    Object.defineProperty(panel.api, 'close', { configurable: true, value: () => { this.adapter.close(id, 'keybinding') } })
  }

  private publish(overrideActiveId?: string): void {
    if (this.disposed) return
    const mainPane = this.paneFor(undefined)
    if (!mainPane) return
    const groups: EditorGroupInfo[] = []
    const refreshPane = (pane: PaneRuntime) => {
      pane.regions.refresh()
      for (const strip of pane.root.querySelectorAll('.dv-tabs-container:not([aria-label])')) strip.setAttribute('aria-label', this.adapter.tablistLabel)
      const page = pane.root.ownerDocument
      const childHidden = pane.windowId && (page.visibilityState !== 'visible' || !page.defaultView || page.defaultView.closed)
      const maximized = pane.api.hasMaximizedGroup()
      return groupsOf(pane.api.toJSON(), pane.windowId).map(group => {
        const dock = group.active ? pane.api.getPanel(group.active)?.group.api : undefined
        return childHidden || !dock?.isVisible || (maximized && !dock.isMaximized()) ? { ...group, hidden: true } : group
      })
    }
    groups.push(...refreshPane(mainPane))
    for (const record of this.popoutCoordinator.records) {
      const pane = this.paneFor(record.id)
      if (pane) groups.push(...refreshPane(pane))
      else groups.push(...pendingPopoutGroups(record).map(group => ({ ...group, hidden: true })))
    }
    const activeDocId = overrideActiveId ?? this.adapter.store.getSnapshot().activeId
    const activeGroup = (activeDocId ? groups.find(group => group.documents.includes(activeDocId))?.id : undefined)
      ?? (mainPane.api.activeGroup ? windowGroupId(undefined, mainPane.api.activeGroup.id) : groups[0]?.id ?? '')
    this.adapter.editorGroups.update({ groups, activeGroup })
    this.adapter.reorder(groups.flatMap(group => group.documents))
  }

  private mergeInto(pane: PaneRuntime, group: DockviewGroupPanel): void {
    if (this.disposed || this.paneFor(pane.windowId) !== pane) return
    if (pane.api.groups.length <= editorGroupLimits.groups && this.totalGroupCount() <= editorGroupLimits.maxTotalGroups) return
    const target = pane.api.groups.find(item => item !== group && item.api.location.type === 'grid')
    if (!target || !pane.api.groups.includes(group)) return
    const exceededTotal = this.totalGroupCount() > editorGroupLimits.maxTotalGroups && pane.api.groups.length <= editorGroupLimits.groups
    for (const panel of [...group.panels]) panel.api.moveTo({ group: target, position: 'center' })
    const scope = exceededTotal ? 'total' : 'window'
    this.workbench.commands.reportWarning(
      this.adapter.groupCapWarning?.(scope)
      ?? (exceededTotal
        ? `The workbench shows at most ${editorGroupLimits.maxTotalGroups} editor groups across all windows.`
        : `The editor shows at most ${editorGroupLimits.groups} editor groups per window.`)
    )
  }

  private activePane(): PaneRuntime | undefined {
    const activeId = this.adapter.store.getSnapshot().activeId
    return (activeId ? this.paneFor(this.popoutCoordinator.ownerOf(activeId)) : undefined) ?? this.paneFor(undefined)
  }

  private focusLater(doc: Document = document): void {
    const target = doc.activeElement
    focusWhenDrawn(nextFrame, () => {
      if (this.disposed || doc.defaultView?.closed) return
      if (doc.querySelector?.('[aria-modal="true"]')) return
      const active = doc.activeElement
      const activeId = this.adapter.store.getSnapshot().activeId
      if (activeId && (!active || active === doc.body || active === target)) this.adapter.focusDocument(activeId)
    }, { preserveUserInput: true })
  }

  /** The last document closed under the keyboard: it goes to what the empty area offers first (New query, or what an area of its own marks `data-empty-focus`), not nowhere. */
  private focusEmpty({ root }: PaneRuntime): void {
    const page = root.ownerDocument
    focusWhenDrawn(nextFrame, () => {
      if (this.disposed || !focusNowhere(page.activeElement, root) || page.querySelector('[aria-modal="true"]')) return
      root.querySelector<HTMLElement>('.empty-state-actions button:not(:disabled), [data-empty-focus]:not(:disabled)')?.focus()
    }, { preserveUserInput: true })
  }

  move(id: string, to: EditorMove): void {
    if ('popOut' in to) { this.popoutCoordinator.popOut(id, to); return }
    if ('moveToMain' in to) { this.popoutCoordinator.moveToMain(id, to); return }
    if ('moveToWindow' in to) { this.popoutCoordinator.moveToWindow(id, to.moveToWindow, to); return }
    if ('group' in to) {
      const target = parseWindowGroupId(to.group)
      const currentWindowId = this.popoutCoordinator.ownerOf(id)
      if (target.windowId !== currentWindowId) {
        if (target.windowId) this.popoutCoordinator.moveToWindow(id, target.windowId, { group: to.group, index: to.index })
        else this.popoutCoordinator.moveToMain(id, { group: to.group, index: to.index })
        return
      }
      const pane = this.paneFor(currentWindowId)
      const panel = pane?.api.getPanel(id), group = pane?.api.groups.find(item => item.id === target.localId)
      if (!pane || !panel || !group) return
      panel.api.moveTo({ group, position: 'center', ...to.index !== undefined ? { index: to.index } : {} })
      pane.api.getPanel(id)?.api.setActive()
      this.publish()
      this.focusLater(pane.root.ownerDocument)
      return
    }
    const beside = parseWindowGroupId(to.beside)
    const pane = this.paneFor(beside.windowId)
    const panel = pane?.api.getPanel(id), group = pane?.api.groups.find(item => item.id === beside.localId)
    if (!pane || !panel || !group) return
    panel.api.moveTo({ group, position: to.split === 'down' ? 'bottom' : to.split === 'up' ? 'top' : to.split })
    pane.api.getPanel(id)?.api.setActive()
    this.publish()
    this.focusLater(pane.root.ownerDocument)
  }

  /** An explicit output reveal needs the document's window before React mounts its query split.
   *  Reconciliation and session restore alone never uncover a group or raise a window here. */
  revealDocument(id: string): boolean {
    if (this.disposed || this.adapter.store.getSnapshot().activeId !== id) return false
    const owner = this.popoutCoordinator.ownerOf(id)
    const pane = this.paneFor(owner), record = this.popoutCoordinator.popoutById(owner)
    if ((!pane && !record) || record?.window.closed) return false
    const panel = pane?.api.getPanel(id)
    if (pane && panel) {
      if (pane.api.hasMaximizedGroup() && !panel.group.api.isMaximized()) pane.api.exitMaximizedGroup()
      if (!panel.group.api.isVisible) panel.group.api.setVisible(true)
      if (pane.api.activePanel !== panel) panel.api.setActive()
    }
    if (record) {
      record.refocusMainOnInitialFocus = false
      // DOM focus can remain in a background editor while native keystrokes still go to Main.
      if (record.window.document.visibilityState === 'hidden' || windows.active() !== record.window || !record.window.document.hasFocus())
        void window.varia?.raisePopout?.(record.name, { activateEditor: true }).catch(() => {})
    }
    focusWindowOf(pane?.root ?? record?.root)
    return true
  }

  focusGroup(groupId: string): void {
    const parsed = parseWindowGroupId(groupId)
    const pane = this.paneFor(parsed.windowId)
    const group = pane?.api.groups.find(item => item.id === parsed.localId)
    if (!pane || !group) return
    focusWindowOf(pane.root)
    group.api.setActive()
    const shown = group.activePanel
    if (shown) {
      shown.api.setActive()
      if (this.adapter.store.getSnapshot().activeId !== shown.id) this.adapter.activate(shown.id)
      this.focusLater(pane.root.ownerDocument)
    }
  }

  join(windowId?: string | null): void {
    const pane = windowId !== undefined ? this.paneFor(windowId ?? undefined) : this.activePane()
    if (!pane) return
    const groups = groupsOf(pane.api.toJSON(), pane.windowId)
    const first = pane.api.groups.find(item => item.id === parseWindowGroupId(groups[0]?.id ?? '').localId)
    if (!first || groups.length < 2) return
    const active = pane.api.activePanel?.id
    this.reconciling = true
    try {
      for (const info of groups.slice(1)) for (const id of info.documents) pane.api.getPanel(id)?.api.moveTo({ group: first, position: 'center' })
      if (active) pane.api.getPanel(active)?.api.setActive()
    } finally { this.reconciling = false }
    this.keepPinsFirst(pane)
    this.publish()
    this.focusLater(pane.root.ownerDocument)
  }

  focusedDocument(): string | undefined {
    const tab = windows.activeElement()?.closest('.dv-tab')
    if (!tab) return undefined
    for (const pane of this.panes.values()) {
      if (pane.root.contains(tab)) return tab.querySelector('[data-tab-id]')?.getAttribute('data-tab-id') ?? undefined
    }
    return undefined
  }

  focusTab(id: string): void {
    const pane = this.paneFor(this.popoutCoordinator.ownerOf(id))
    if (!pane) return
    focusWindowOf(pane.root)
    pane.root.querySelector<HTMLElement>(`.dv-tab[data-tab-panel-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
  }

  capture(place: (id: string) => number | undefined): EditorGroupsLayout | undefined {
    const mainPane = this.paneFor(undefined)
    if (!mainPane) return undefined
    return captureMultiWindowLayout({
      mainApi: mainPane.api,
      snapshots: this.popoutCoordinator.collectCaptureSnapshots(),
      activeId: this.adapter.store.getSnapshot().activeId,
      getTabRows: groupKey => this.adapter.editorGroups.getTabRows(groupKey),
      place
    })
  }

  restore(layout: EditorGroupsLayout, id: (place: number) => string | undefined): void {
    const mainPane = this.paneFor(undefined)
    if (!mainPane) return
    const names = new Map(this.adapter.store.getSnapshot().documents.map(document => [document.id, document.name]))
    const rows = new Map<string, EditorTabRows>()
    const restored = restoreEditorLayout(
      layout,
      place => { const value = id(place); return value && names.has(value) ? value : undefined },
      panelId => panelOptions(panelId, names.get(panelId) ?? ''),
      (windowId, group, value) => rows.set(windowGroupId(windowId, group), value)
    )
    if (!restored) return
    this.popoutCoordinator.resetForRestore()
    this.adapter.editorGroups.restoreTabRows(rows)
    for (const win of restored.windows) this.adapter.onBeforeMoveToWindow?.(win.documents)
    this.reconciling = true
    this.restoringLayout = true
    try {
      if (restored.main) {
        mainPane.api.fromJSON(restored.main, { reuseExistingPanels: true })
        for (const panel of mainPane.api.panels) this.guard(panel)
      } else {
        mainPane.api.clear()
      }
    } catch (error) {
      this.workbench.commands.reportWarning('The editor groups could not be restored: ' + (error instanceof Error ? error.message : 'the layout was refused.'))
    } finally { this.restoringLayout = false; this.reconciling = false }
    this.adapter.onRestorePrunePane?.(undefined, mainPane.api)

    const dockedToMain: { readonly windowId: string; readonly documents: readonly string[]; readonly active?: string }[] = []
    for (const win of restored.windows) {
      if (!this.popoutCoordinator.allPopoutable(win.documents) || !this.popoutCoordinator.openRestoredPopout(win, win.id !== restored.activeWindowId)) {
        dockedToMain.push({ windowId: win.id, documents: win.documents, active: win.active })
      }
    }
    for (const fallback of dockedToMain) {
      for (const key of rows.keys()) {
        if (parseWindowGroupId(key).windowId === fallback.windowId) this.adapter.editorGroups.forgetTabRows(key)
      }
    }
    if (dockedToMain.length) {
      this.reconciling = true
      try {
        for (const fallback of dockedToMain) this.placeIdsInPane(mainPane, fallback.documents, fallback.active)
      } finally { this.reconciling = false }
      this.keepPinsFirst(mainPane)
    }
    const activeInMain = !restored.activeWindowId || !this.popoutCoordinator.popoutById(restored.activeWindowId)
    if (activeInMain) {
      for (const record of this.popoutCoordinator.records) if (record.suppressInitialFocus) record.refocusMainOnInitialFocus = true
    }
    this.popoutCoordinator.emitPopouts()
    this.reconcile(true)
    this.publish(restored.activeDocumentId)
    this.adapter.onPaneStateChanged?.()
    if (activeInMain && this.popoutCoordinator.records.length > 0) {
      try { window.focus() } catch {}
    }
  }

  prepareClose(): void { this.popoutCoordinator.prepareClose() }
  closeCancelled(): void { this.popoutCoordinator.closeCancelled() }

  dispose(): void {
    this.disposed = true
    this.unloading = true
    this.popoutCoordinator.dispose()
    for (const key of [...this.panes.keys()]) this.unregisterPane(key === 'main' ? undefined : key)
    this.storeDisposables.forEach(item => item.dispose())
    this.storeDisposables.length = 0
  }
}
