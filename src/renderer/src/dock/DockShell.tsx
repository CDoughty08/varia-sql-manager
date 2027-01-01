import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ForwardedRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { DockviewReact, type DockviewApi, type DockviewGroupPanel, type DockviewReadyEvent, type Position } from 'dockview-react'
import type { ApiResult } from '../../../shared/contracts'
import type { GenericLayoutLoad, GenericLayoutState, GenericWorkspaceLayout } from '../../../shared/dock-layout-schema'
import type { DockSide } from '../contributions/shell'
import { focusNowhere, focusToReturn, focusWindowOf, returnFocusTo } from '../core/focus'
import { nextFrame } from '../core/frame'
import { focusHeld } from '../core/modal'
import { firstFocus } from '../core/start-focus'
import type { Disposable } from '../core/types'
import { observeResize, windows } from '../core/windows'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { DockingGuides } from '../docking-guides'
import { paneDrag } from '../popouts/drag'
import PopoutFrame, { type PopoutCommands } from '../popouts/PopoutFrame'
import type { PaneLocation } from '../services/panes'
import { computeReturnLocation, dockComponents, dockThemes, EmptyWorkspace, PaneContext, paneHost, PaneShellContext, PaneTab, RestoredContext, type DockShellProps, type PanelPlacementDefaults, type PaneHosts, type PaneShellContextValue, type ReturnLocation, type WorkspaceShellHandle } from './dock-chrome'
import { dockAxis, dockLanding, dockLayout, fitDock, holdDockSizes, holdReturnSizes, holdSavedWidths, keepDockSizes, sizeNow, widthToKeep, type DockSizes, type WantedSize } from './dock-sizes'
import { DockPopoutManager, type DockPopoutRecord } from './DockPopoutManager'
import LayoutManagerDialog from './LayoutManagerDialog'

export type { DockShellProps, PanelPlacementDefaults, ReturnLocation, WorkspaceShellHandle }

const focusableSelector = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
/** A pane's own place for the keyboard: its tree, else its first control, before the buttons and menu of its header, else the panel as a whole
 *  (one that is empty has no control). */
function firstFocusable(host: HTMLElement): HTMLElement | undefined {
  const tree = host.querySelector<HTMLElement>('[role="tree"][tabindex="0"], [role="treeitem"][tabindex="0"]')
  if (tree) return tree
  const all = [...host.querySelectorAll<HTMLElement>(focusableSelector)].filter(element => element.checkVisibility?.() !== false)
  return all.find(element => !element.closest('[role="toolbar"], header, .pane-menu')) ?? all[0] ?? host.querySelector<HTMLElement>('section[tabindex="-1"]') ?? undefined
}
/** How many frames a focus waits for its panel: React draws one just added, or moved into a window, a frame or two after the call. */
const focusFrames = 5

function unwrap<T>(result: ApiResult<T>): T { if (!result.ok) throw new Error(result.error); return result.value }
const errorText = (error: unknown) => error instanceof Error ? error.message : 'The layout operation failed.'

function DockShellInner<
  TPaneId extends string,
  TPopoutPaneId extends TPaneId,
  TLayout extends GenericWorkspaceLayout<TPopoutPaneId>,
  TState extends GenericLayoutState<TLayout>
>(props: DockShellProps<TPaneId, TPopoutPaneId, TLayout, TState>, ref: ForwardedRef<WorkspaceShellHandle<TPaneId>>) {
  const { workspace, rootClass, dockClassName = 'dock-workbench', paneIds, paneTitles, hidden = false, panes } = props
  const workbench = useWorkbench()
  const { theme, shellOptions } = workbench
  const propsRef = useRef(props)
  propsRef.current = props
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden
  const themeType = useServiceSelector(theme, snapshot => snapshot.active.type)
  const panelTabs = useServiceSelector(shellOptions, snapshot => snapshot.panelTabs)
  const panelTabsRef = useRef(panelTabs)
  panelTabsRef.current = panelTabs
  const [popouts, setPopouts] = useState<readonly DockPopoutRecord<TPopoutPaneId>[]>([])
  const [state, setState] = useState<TState>(props.emptyState)
  const stateRef = useRef(state)
  const apiRef = useRef<DockviewApi | null>(null)
  const subscription = useRef<{ dispose(): void } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const restoring = useRef(false)
  const closing = useRef(false)
  const ready = useRef(false)
  const [restored, setRestored] = useState(false)
  const pendingReveals = useRef(new Map<TPaneId, { focus?: boolean; raise?: boolean; raiseInactive?: boolean }>())
  const persistBlocked = useRef(false)
  const lastPersisted = useRef('')
  const panelsChanged = useRef(false)
  const returnSizes = useRef<(ReturnType<typeof holdReturnSizes> & { minimized: boolean }) | null>(null)
  const saving = useRef(0)
  const layoutErrorKey = workspace === 'sql' ? 'global:layout' : `global:layout:${workspace}`
  const reportLayoutError = (text: string) => {
    workbench.notifications?.notify({ key: layoutErrorKey, severity: 'error', priority: 'high', autoHide: false, message: text })
  }
  const clearLayoutError = () => {
    workbench.notifications?.dismissByKey(layoutErrorKey, { silent: true })
  }
  const [managerMode, setManagerMode] = useState<'save' | 'load' | null>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const parking = useRef<HTMLDivElement>(null)
  const [paneHosts] = useState<PaneHosts>(() => ({ parking, hosts: Object.fromEntries(paneIds.map(id => [id, paneHost(id, workspace)])) }))
  const guides = useRef<DockingGuides | null>(null)
  const returnLocations = useRef<Partial<Record<TPaneId, ReturnLocation<TPaneId>>>>({})
  const dockSizes = useRef<Partial<Record<TPaneId, DockSizes>>>({})
  const closingPanes = useRef(new Set<TPaneId>())
  const applyInFlight = useRef(false)
  const focusTurns = useRef({ dock: 0, window: 0 })
  const mainReturn = useRef<Disposable | undefined>(undefined)

  useLayoutEffect(() => {
    for (const host of Object.values(paneHosts.hosts)) if (!host.parentElement) parking.current?.append(host)
  }, [paneHosts])

  /** Before the pane `id` (with the rest of its group, `ids`) closes, moves or pops out. The others are remembered too: the
   *  one left alone by it has no side to remember by the time it closes itself. */
  function rememberDock(id: TPaneId, ids: readonly TPaneId[] = [id]) {
    rememberPlace(id, ids)
    for (const { id: other } of apiRef.current?.panels ?? []) if (!ids.includes(other as TPaneId)) rememberPlace(other as TPaneId)
  }

  function rememberPlace(id: TPaneId, ids: readonly TPaneId[] = [id]) {
    const api = apiRef.current, saved = computeReturnLocation(api, root.current, id, ids)
    // A pane alone in the dock fills it: the side and size it had beside another one are still the ones to return to.
    if (!api || !saved?.reference) return
    returnLocations.current[id] = saved
    const axis = dockAxis(saved.position)
    if (!axis || api.hasMaximizedGroup()) return
    const size = axis === 'width' ? widthToKeep(api, api.getPanel(id)!.group) : { size: saved.height, total: api.height }
    for (const pane of ids) dockSizes.current[pane] = { ...dockSizes.current[pane], [axis]: size }
  }

  /** The size a pane docked here takes: the one it last had there, or its default. */
  function dockSize(api: DockviewApi, id: TPaneId, axis: 'width' | 'height', defaults: PanelPlacementDefaults): number | undefined {
    const saved = dockSizes.current[id]?.[axis]
    return saved ? sizeNow(saved, api[axis]) : axis === 'width' ? defaults.initialWidth : defaults.initialHeight
  }

  /** What a pane docked on this side asks for: its size along that axis, and the rest as Dockview gives it. On no side, nothing. */
  function sizeOn(api: DockviewApi, id: TPaneId, side: string | undefined, defaults = propsRef.current.panelDefaults(id, api)): WantedSize | undefined {
    const along = dockAxis(side)
    return along && (axis => axis === along ? dockSize(api, id, axis, defaults) : undefined)
  }

  /** Closes panes that go into a window of their own. The others have their sizes before it opens: should it be refused, the panes dock again among them. */
  function undock(ids: readonly TPaneId[]) {
    const api = apiRef.current
    if (api) keepDockSizes(api, ids, () => { for (const id of ids) { rememberDock(id); api.getPanel(id)?.api.close() } })
    // Before their window opens and takes the front: the keyboard has a place here for when the user comes back.
    focusRemaining(ids)
  }

  const popOut = (ids: readonly string[], at?: { x: number; y: number }) => {
    const opened = popoutManager.popOut(apiRef.current, ready.current, ids, at)
    const record = ids.map(id => popoutManager.recordOf(id)).find(found => found)
    if (opened && record) focusPane(record.active)
    return opened
  }

  const [popoutManager] = useState(() => new DockPopoutManager<TPaneId, TPopoutPaneId>({
    workspace,
    paneTitles,
    canPopOut: (id): id is TPopoutPaneId => propsRef.current.canPopOut(id),
    windowTitle: pane => (propsRef.current.paneTitles[pane] ?? pane) + ' - Varia SQL Manager',
    hosts: paneHosts.hosts as Record<TPaneId, HTMLElement>,
    parking: () => parking.current,
    attachWindow: (target, scope, kind) => workbench.attachWindow(target, scope, kind),
    undock: ids => undock(ids),
    reveal: id => reveal(id),
    onWindowClosed: active => focusReturned(active),
    onWindowRestored: (id, target) => {
      const first = firstFocus(target, () => { const record = popoutManager.records.find(item => item.id === id); if (record) enterPane(record.active) })
      first.begin()
      return first
    },
    onRecordsChanged: records => setPopouts(records),
    onChanged: source => changed(source),
    onVisibilityChanged: () => { if (apiRef.current && ready.current) publishVisibility(apiRef.current) },
    onError: msg => reportLayoutError(msg)
  }))

  function location(id: TPaneId): PaneLocation {
    if (popoutManager.recordOf(id)) return 'window'
    return apiRef.current?.getPanel(id) ? 'grid' : 'closed'
  }

  function showing(api: DockviewApi, id: TPaneId, behindWorkspace = false): boolean {
    const record = popoutManager.recordOf(id)
    if (record) return record.active === id
    if (hiddenRef.current && !behindWorkspace) return false
    const panel = api.getPanel(id)
    return !!panel && panel.group.activePanel?.id === id && panel.group.api.isVisible && (!api.hasMaximizedGroup() || panel.group.api.isMaximized())
  }

  /** Whether a tab with the panel's name and its Close shows above it; a window of its own always draws one. */
  function hasOuterTab(api: DockviewApi, id: TPaneId): boolean {
    if (popoutManager.recordOf(id)) return true
    const panel = api.getPanel(id)
    return Boolean(panel && panel.api.location.type === 'grid' && !panel.group.header.hidden)
  }

  function publishVisibility(api: DockviewApi) {
    propsRef.current.onPublishVisibility(api, {
      showing: id => showing(api, id),
      selected: id => showing(api, id, true),
      location,
      hasOuterTab: id => hasOuterTab(api, id),
      recordOf: id => popoutManager.recordOf(id)
    })
  }

  async function confirmClosePanes(ids: readonly TPaneId[]): Promise<boolean> {
    const guard = propsRef.current.beforeClose
    if (!guard || ids.length === 0) return true
    const unique = [...new Set(ids)]
    if (unique.some(id => closingPanes.current.has(id))) return false
    for (const id of unique) closingPanes.current.add(id)
    try {
      for (const id of unique) {
        if (!await guard(id)) return false
      }
      return true
    } finally {
      for (const id of unique) closingPanes.current.delete(id)
    }
  }

  function performClose(id: TPaneId) {
    const record = popoutManager.recordOf(id)
    if (record) {
      popoutManager.removeFromWindow(id)
      if (popoutManager.records.some(item => item.id === record.id)) focusLeft(record.id)
      else focusRemaining([id])
      return
    }
    rememberDock(id)
    const api = apiRef.current
    if (api) keepDockSizes(api, [id], () => api.getPanel(id)?.api.close())
    focusRemaining([id])
  }

  function close(id: TPaneId) {
    if (!propsRef.current.beforeClose) { performClose(id); return }
    void confirmClosePanes([id]).then(ok => { if (ok) performClose(id) }).catch(err => reportLayoutError(errorText(err)))
  }

  function ensureMainWorkspace(focus?: () => boolean): boolean {
    if (workbench.workspace && workbench.workspace.active !== workspace) {
      const deferFocus = hiddenRef.current ? focus : undefined
      return workbench.workspace.switchTo(workspace, deferFocus ? { focus: deferFocus } : {}) && !!deferFocus
    }
    return false
  }

  function moveToMainWindow(id: TPaneId, drop?: { group?: DockviewGroupPanel; position: Position }) {
    const record = popoutManager.recordOf(id)
    if (!record) return
    popoutManager.removeFromWindow(id)
    focusLeft(record.id)
    reveal(id, { focus: true })
    const api = apiRef.current, panel = api?.getPanel(id)
    if (!drop || (!drop.group && drop.position === 'center') || !api || !panel) return
    try {
      keepDockSizes(api, [id], () => {
        if (drop.group) { if (drop.group !== panel.group || drop.position !== 'center') panel.api.moveTo({ group: drop.group, position: drop.position }); return }
        const group = api.addGroup({ direction: drop.position === 'top' ? 'above' : drop.position === 'bottom' ? 'below' : drop.position === 'center' ? 'right' : drop.position })
        panel.api.moveTo({ group, position: 'center' })
      }, sizeOn(api, id, drop.position))
    } catch (err) { reportLayoutError(errorText(err)) }
  }

  function dockAt(id: TPaneId, side: DockSide) {
    const fromWindow = !!popoutManager.recordOf(id)
    const switched = fromWindow
      ? false
      : ensureMainWorkspace(() => { focusWindowOf(root.current); focusPane(id); return true })
    if (fromWindow) moveToMainWindow(id)
    const api = apiRef.current, panel = api?.getPanel(id)
    if (!api || !panel) return
    const reference = propsRef.current.dockReference(id, api.panels.map(item => ({ id: item.id, location: item.api.location.type, panel: item })))?.panel
    rememberDock(id)
    keepDockSizes(api, [id], () => {
      if (reference) { panel.api.moveTo({ group: reference.group, position: side }); return }
      const group = api.addGroup({ direction: side === 'top' ? 'above' : side === 'bottom' ? 'below' : side })
      panel.api.moveTo({ group, position: 'center' })
    }, sizeOn(api, id, side))
    changed('panels')
    if (!switched) focusMoved(id, fromWindow)
  }

  function tabWith(id: TPaneId, other: TPaneId) {
    if (popoutManager.recordOf(other)) return
    const fromWindow = !!popoutManager.recordOf(id)
    const switched = fromWindow
      ? false
      : ensureMainWorkspace(() => { focusWindowOf(root.current); focusPane(id); return true })
    if (fromWindow) moveToMainWindow(id)
    const panel = apiRef.current?.getPanel(id), target = apiRef.current?.getPanel(other)
    if (!panel || !target || id === other) return
    rememberDock(id)
    keepDockSizes(apiRef.current!, [id], () => panel.api.moveTo({ group: target.group, position: 'center' }))
    changed('panels')
    if (!switched) focusMoved(id, fromWindow)
  }

  /** Shows or hides each group's tabs. A panel whose tab shows is marked on its own host, as Dockview draws panels outside their
   *  groups: its header then leaves its name to the tab. */
  function syncHeaders(api: DockviewApi) {
    const tabbed = new Set<string>()
    for (const group of api.groups) {
      const hiddenHeader = propsRef.current.hidesHeader({ location: group.api.location.type, panels: group.panels.map(panel => panel.id) }, panelTabsRef.current)
      if (group.header.hidden !== hiddenHeader) { group.header.hidden = hiddenHeader; group.relayout() }
      if (!hiddenHeader) for (const panel of group.panels) tabbed.add(panel.id)
    }
    for (const id of paneIds) paneHosts.hosts[id].toggleAttribute('data-pane-tabbed', tabbed.has(id))
  }

  /** Runs `attempt` at once and on the next frames until it says twice running that focus is in place: a panel that moves to
   *  its new place after the first try loses it again. The user's next press, or a newer request, ends it. */
  function focusOnceDrawn(place: 'dock' | 'window', attempt: () => boolean) {
    const turn = ++focusTurns.current[place], input = windows.inputRevision
    const again = (left: number, before: boolean) => {
      if (left) nextFrame(() => {
        if (turn !== focusTurns.current[place] || input !== windows.inputRevision) return
        const now = !focusHeld() && attempt()
        if (!now || !before) again(left - 1, now)
      })
    }
    again(focusFrames, attempt())
  }

  /** Asks the document the main window shows to take the focus; false when it shows none. */
  function focusDocument(): boolean {
    const groups = workspace === 'ssis' ? workbench.ssisEditorGroups : workbench.editorGroups
    if (groups.focusMain()) return true
    const active = workspace === 'sql' ? workbench.documents.active : undefined
    if (!active || groups.isPoppedOut(active.id)) return false
    workbench.documents.focusActive()
    return true
  }

  const hasFocus = (id: TPaneId) => !!paneHosts.hosts[id]?.contains(paneHosts.hosts[id].ownerDocument.activeElement)
  /** The docked panel that has the keyboard. */
  const dockHolder = () => paneIds.find(id => paneHosts.hosts[id].ownerDocument === root.current?.ownerDocument && hasFocus(id))
  /** One try at focus in the pane: false while it is not drawn yet. */
  function enterPane(id: TPaneId): boolean {
    const host = paneHosts.hosts[id]
    if (!host || id === 'editor' && focusDocument() || hasFocus(id)) return !host || hasFocus(id)
    const target = host.querySelector<HTMLElement>('[data-pane-focus="selected"]') ?? host.querySelector<HTMLElement>('[data-pane-focus]') ?? firstFocusable(host)
    target?.focus()
    return hasFocus(id)
  }

  function focusPane(id: TPaneId) {
    let asked = false, entered = false
    focusOnceDrawn(popoutManager.recordOf(id) ? 'window' : 'dock', () => {
      const host = paneHosts.hosts[id]
      // Once in, it only comes back from nowhere: a page can hand the focus on itself.
      if (asked && host && (hasFocus(id) || entered && !focusNowhere(host.ownerDocument.activeElement, host))) return true
      asked = true
      entered = enterPane(id) || entered
      return entered && hasFocus(id)
    })
  }

  const focusLost = () => !!root.current && !hiddenRef.current && focusNowhere(root.current.ownerDocument.activeElement, root.current)
  /** Focusing a document makes it the active one and brings its window forward: not from under the user in another window. */
  const inOtherWindow = () => windows.active() !== windows.main

  /** Focus into a pane that docked again, moved or came into view, when that leaves focus nowhere in the main window. What had
   *  it (the empty workspace's button, a panel now behind a tab) can lose it a frame or two later, so all of them are watched. */
  function focusReturned(id: TPaneId) {
    focusOnceDrawn('dock', () => {
      if (focusLost() && (id !== 'editor' || !inOtherWindow())) enterPane(id)
      return false
    })
  }

  /** Focus in a window one of its panels left, when that leaves it nowhere there: the panel's tab, which has it after a press on
   *  its X or a choice in its menu, goes a frame later. */
  function focusLeft(windowId: string) {
    focusOnceDrawn('window', () => {
      const left = popoutManager.records.find(item => item.id === windowId)
      if (!left || left.window.closed) return true
      if (focusNowhere(left.window.document.activeElement, left.root)) enterPane(left.active)
      return false
    })
  }

  /** A pane docked out of its own window had the keyboard there, whatever has it in the main window. */
  function focusMoved(id: TPaneId, fromWindow: boolean) {
    if (fromWindow && !hiddenRef.current) focusPane(id)
    else focusReturned(id)
  }

  /** Focus left nowhere here while another window is in use gets its place once the user comes back without a press. */
  function focusOnReturn() {
    mainReturn.current?.dispose()
    const first = firstFocus(windows.main, () => focusRemaining([]))
    first.wait()
    mainReturn.current = first
  }

  /** Focus that went with the panes `gone` moves to one still shown, the editor first, else to the empty workspace's button.
   *  Focus elsewhere stays. */
  function focusRemaining(gone: readonly TPaneId[]) {
    focusOnceDrawn('dock', () => {
      const api = apiRef.current, area = root.current
      if (!api || !area || hiddenRef.current) return true
      const active = area.ownerDocument.activeElement
      return !focusLost() && !gone.some(id => paneHosts.hosts[id]?.contains(active)) || enterShown(api, area)
    })
  }

  /** One try at focus in a panel that shows: `first` if it does, else the editor, else any, else the empty workspace's button. */
  function enterShown(api: DockviewApi, area: HTMLElement, first?: TPaneId): boolean {
    const shown = api.panels.map(panel => panel.id as TPaneId).filter(id => showing(api, id))
    const next = shown.find(id => id === first) ?? shown.find(id => id === 'editor') ?? shown[0]
    if (!next) { area.querySelector<HTMLElement>('.dock-empty button')?.focus(); return !focusLost() }
    if (next === 'editor' && inOtherWindow()) { focusOnReturn(); return true }
    return enterPane(next)
  }

  /** Focus once a whole layout replaced the last one: back in the panel `held` that had it, else as `focusRemaining` has it.
   *  All the frames are watched, as in `focusReturned`: each panel moved, and the empty workspace's button goes later. */
  function focusRelaid(held: TPaneId | undefined) {
    focusOnceDrawn('dock', () => {
      const api = apiRef.current, area = root.current
      if (api && area && focusLost()) enterShown(api, area, held)
      return false
    })
  }

  /** `front` came forward without being asked to take the keyboard. When that covered the panel `held` that had it, the editor
   *  gets it, or `front` where the editor does not show: Chromium takes it from what is no longer drawn. */
  function focusCovered(held: TPaneId | undefined, front: TPaneId) {
    const api = apiRef.current
    if (!held || !api || showing(api, held)) return
    focusRelaid(paneIds.some(id => id === 'editor' && showing(api, id)) ? undefined : front)
  }

  /** After the layout dialog: back to what had focus before it, or to a panel that shows when the layout chosen there closed or covered that. */
  function focusAfterManager() {
    const target = previousFocus.current, area = root.current
    const there = target?.isConnected && !target.ownerDocument.defaultView?.closed && !parking.current?.contains(target) && target.checkVisibility?.({ visibilityProperty: true }) !== false
    if (there && !(area && focusNowhere(target, area))) returnFocusTo(target)
    else focusRemaining([])
  }

  function reveal(id: TPaneId, options?: { focus?: boolean; raise?: boolean; raiseInactive?: boolean }) {
    const api = apiRef.current
    const record = popoutManager.recordOf(id)
    if (record) {
      const covers = record.active !== id && hasFocus(record.active)
      popoutManager.selectInWindow(record.id, id as TPopoutPaneId)
      if (options?.focus || options?.raise) record.window.focus()
      else if (options?.raiseInactive) void window.varia.raisePopout(record.name).catch(() => {})
      if (options?.focus || covers) focusPane(id)
      return
    }
    const switchFocus = options?.focus
      ? () => { focusWindowOf(root.current); focusPane(id); return true }
      : options?.raise
        ? () => { focusWindowOf(root.current); focusReturned(id); return true }
        : undefined
    if (!api || !ready.current) {
      if (switchFocus) ensureMainWorkspace(switchFocus)
      const prev = pendingReveals.current.get(id)
      pendingReveals.current.set(id, {
        ...(prev?.focus || options?.focus ? { focus: true } : {}),
        ...(prev?.raise || options?.raise ? { raise: true } : {}),
        ...(prev?.raiseInactive || options?.raiseInactive ? { raiseInactive: true } : {})
      })
      return
    }
    const switched = switchFocus ? ensureMainWorkspace(switchFocus) : false
    const held = dockHolder()
    arrangePanels(() => revealPanel(api, id))
    publishVisibility(api)
    if (switched) return
    if (options?.focus || options?.raise) focusWindowOf(root.current)
    if (options?.focus) focusPane(id)
    else if (options?.raise) focusReturned(id)
    else focusCovered(held, id)
  }

  // A return can be followed by a drop into a specific group or side. Keep the final measured
  // placement in case the host is minimized before the debounced save or quit.
  function arrangePanels(change: () => void) {
    const api = apiRef.current
    if (!api) return
    withDockRoom(api, () => {
      change()
      if (panelsChanged.current) returnSizes.current = { ...holdReturnSizes(api), minimized: false }
    })
  }

  function hasDockRoom(api: DockviewApi) {
    return api.width > 0 && api.height > 0 && api.width >= api.minimumWidth && api.height >= api.minimumHeight &&
      api.groups.every(group => api.width >= (group.activePanel?.minimumWidth ?? 0))
  }

  // A save can finish between returning two tabs. Keep the split until the real host has room again.
  function restoreReturnSizes(api: DockviewApi) {
    if (!returnSizes.current?.minimized) return
    if (!hasDockRoom(api)) {
      if (returnSizes.current.resized(!hiddenRef.current)) panelsChanged.current = true
      return
    }
    const { restore } = returnSizes.current
    returnSizes.current = null
    restore()
  }

  // Dockview can clamp an unmeasured host to a size smaller than its panels' minimums. Use the last
  // saved space for a hidden return, including its split sizes, without changing the actual host bounds.
  function withDockRoom<T>(api: DockviewApi, run: () => T): T {
    const { width, height } = api
    if (hasDockRoom(api) || (width > 0 && height > 0 && !hiddenRef.current && !returnSizes.current)) {
      restoreReturnSizes(api)
      return run()
    }
    const saved = stateRef.current.current?.grid
    const room = saved && saved.width > 0 && saved.height > 0 ? saved : propsRef.current.defaultLayout(width, height).grid
    const sizes = returnSizes.current
    returnSizes.current = null
    try {
      api.layout(room.width, room.height)
      fitDock(api)
      sizes?.restore()
      return run()
    } finally {
      const sizes = holdReturnSizes(api)
      api.layout(width, height)
      fitDock(api)
      sizes.resized(false)
      returnSizes.current = { ...sizes, minimized: true }
    }
  }

  function revealPanel(api: DockviewApi, id: TPaneId) {
    let panel = api.getPanel(id)
    if (!panel) {
      const previous = returnLocations.current[id]
      const defaults = propsRef.current.panelDefaults(id, api, previous)
      const side = previous?.position ?? defaults.position?.direction as string | undefined
      keepDockSizes(api, [id], () => {
        panel = api.addPanel({
          id,
          title: propsRef.current.paneTitles[id],
          component: 'workbench',
          renderer: 'always',
          minimumWidth: defaults.minimumWidth,
          minimumHeight: defaults.minimumHeight,
          initialWidth: defaults.initialWidth,
          initialHeight: defaults.initialHeight,
          position: defaults.position
        })
        if (previous?.edge) panel.group.api.moveTo({ position: previous.position })
      }, sizeOn(api, id, side, defaults))
      panel = api.getPanel(id)!
      defaults.afterAdd?.(panel)
    }
    if (!panel.group.api.isVisible) panel.group.api.setVisible(true)
    if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
    if (!panel.api.isActive) panel.api.setActive()
  }

  function uncover(id: TPaneId) {
    const panel = apiRef.current?.getPanel(id), held = dockHolder()
    if (!panel) return
    panel.group.model.openPanel(panel, { skipSetGroupActive: true })
    focusCovered(held, id)
  }

  function cancelTimer() { if (timer.current) clearTimeout(timer.current); timer.current = null }
  function snapshot(): TLayout {
    const popped = popoutManager.snapshot()
    return propsRef.current.withoutHeaderState(propsRef.current.parseLayout({ ...dockLayout(apiRef.current!), ...popped.length ? { windows: popped } : {} }))
  }
  function update(next: TState) { stateRef.current = next; setState(next) }
  async function persist(next = stateRef.current) {
    cancelTimer()
    if (!ready.current || persistBlocked.current) throw new Error('Window layouts cannot be saved this session. Restart Varia to retry.')
    next = propsRef.current.prepareLayoutState?.(next) ?? next
    const text = JSON.stringify(next)
    // Main serializes writes. A pending detach can still replace the last completed layout after a return.
    if (!saving.current && text === lastPersisted.current) return
    saving.current++
    try {
      unwrap(await propsRef.current.saveLayouts(next))
      lastPersisted.current = text
      clearLayoutError()
    } finally { saving.current-- }
  }
  async function flush() {
    if (!ready.current || persistBlocked.current) return
    const api = apiRef.current
    if (!api) return
    // Quit can precede Dockview's buffered event for a divider drag.
    if (!hiddenRef.current && returnSizes.current?.minimized) fitDock(api)
    restoreReturnSizes(api)
    const previous = stateRef.current.current
    // A hidden workspace keeps its saved grid through resizes and changes inside a popout. Once a panel
    // crosses the boundary, save both sides together, even if we are quitting before it becomes visible.
    let current: TLayout
    // A temporary measurement also emits a resize. While still minimized, that event must not start
    // another measurement on every autosave.
    if (!panelsChanged.current && (hiddenRef.current || (returnSizes.current?.minimized && !hasDockRoom(api)))) {
      if (!previous) return
      current = propsRef.current.mergeHiddenPopoutLayout(previous, popoutManager.snapshot())
    } else {
      if (!panelsChanged.current && (api.width <= 0 || api.height <= 0)) return
      current = withDockRoom(api, snapshot)
    }
    panelsChanged.current = false
    if (!returnSizes.current?.minimized) returnSizes.current = null
    const next = { ...stateRef.current, current }
    stateRef.current = next
    await persist(next)
  }
  function changed(source: 'grid' | 'popout' | 'panels' = 'grid') {
    if (restoring.current || !ready.current || persistBlocked.current) return
    if (source === 'panels') {
      panelsChanged.current = true
      returnSizes.current = null
    }
    if (closing.current || (source === 'grid' && hiddenRef.current)) return
    cancelTimer()
    timer.current = setTimeout(() => {
      void flush().catch(err => reportLayoutError('Could not remember window layout: ' + errorText(err)))
    }, 250)
  }

  function applyImmediate(validated: TLayout, action?: 'reset' | 'selected') {
    const api = apiRef.current!
    const previous = snapshot()
    const width = api.width, height = api.height
    const held = ready.current ? dockHolder() : undefined
    restoring.current = true
    try {
      api.fromJSON(validated, { reuseExistingPanels: true })
      syncHeaders(api)
      if (width > 0 && height > 0) api.layout(width, height)
      holdSavedWidths(api, validated)
      fitDock(api)
    } catch (err) {
      api.fromJSON(previous, { reuseExistingPanels: true })
      syncHeaders(api)
      if (width > 0 && height > 0) api.layout(width, height)
      holdSavedWidths(api, previous)
      fitDock(api)
      if (ready.current) focusRelaid(held)
      throw err
    } finally { restoring.current = false }
    popoutManager.syncWindows(validated.windows ?? [])
    // A closed pane revealed after reset must use the default side and size too.
    if (action === 'reset') {
      returnLocations.current = {}
      dockSizes.current = {}
    }
    if (ready.current) { publishVisibility(api); focusRelaid(held) }
    if (action) propsRef.current.onLayoutApplied?.(action)
    changed('panels')
  }

  async function applyAsync(layout: TLayout, action: 'reset' | 'selected'): Promise<boolean> {
    const api = apiRef.current
    if (!api) return false
    const validated = propsRef.current.parseLayout(layout)
    if (!ready.current || !propsRef.current.beforeClose) {
      applyImmediate(validated, action)
      return true
    }
    if (applyInFlight.current) return false
    const targetOpen = new Set<string>([
      ...Object.keys(validated.panels),
      ...(validated.windows ?? []).flatMap(item => item.panes)
    ])
    const openNotInTarget = (confirmed: ReadonlySet<TPaneId>) => [
      ...api.panels.map(panel => panel.id as TPaneId),
      ...popoutManager.records.flatMap(record => record.panes as readonly TPaneId[])
    ].filter(id => !targetOpen.has(id) && !confirmed.has(id))
    const initialDropped = openNotInTarget(new Set())
    if (initialDropped.length === 0) {
      applyImmediate(validated, action)
      return true
    }
    applyInFlight.current = true
    try {
      const confirmed = new Set<TPaneId>()
      let pending = initialDropped
      while (pending.length > 0) {
        if (!await confirmClosePanes(pending)) return false
        if (apiRef.current !== api || !ready.current) return false
        for (const id of pending) confirmed.add(id)
        pending = openNotInTarget(confirmed)
      }
      applyImmediate(validated, action)
      return true
    } finally {
      applyInFlight.current = false
    }
  }

  function manage(mode: 'save' | 'load' = 'load') {
    previousFocus.current = focusToReturn()
    setManagerMode(mode)
  }

  function reset() {
    const api = apiRef.current
    if (!api || !ready.current) return
    const next = propsRef.current.defaultLayout(api.width, api.height)
    if (!propsRef.current.beforeClose) {
      try { applyImmediate(next, 'reset') } catch (err) { reportLayoutError(errorText(err)) }
      return
    }
    void applyAsync(next, 'reset').catch(err => reportLayoutError(errorText(err)))
  }

  useImperativeHandle(ref, () => ({
    manage,
    reset,
    reveal,
    uncover,
    close,
    forceClose: performClose,
    location,
    moveToWindow: id => { popOut([id]) },
    moveToMainWindow: id => moveToMainWindow(id),
    dockAt: (id, side) => arrangePanels(() => dockAt(id, side)),
    tabWith: (id, other) => arrangePanels(() => tabWith(id, other)),
    flush: async closingNow => {
      if (closingNow) { cancelTimer(); closing.current = true; popoutManager.beginClose() }
      await flush()
    },
    closeCancelled: () => { closing.current = false; popoutManager.closeCancelled() },
    getApi: () => apiRef.current
  }))

  useEffect(() => {
    const host = root.current
    return () => {
      // Dockview keeps its instance through Strict Mode's effect replay and calls onReady only once.
      // A real unmount removes the host before this passive cleanup runs.
      if (host?.isConnected) return
      cancelTimer()
      mainReturn.current?.dispose()
      subscription.current?.dispose()
      guides.current?.dispose()
      ready.current = false
      apiRef.current = null
    }
  }, [])

  useEffect(() => {
    popoutManager.setUnloading(false)
    const unload = () => { popoutManager.setUnloading(true) }
    window.addEventListener('pagehide', unload)
    return () => {
      window.removeEventListener('pagehide', unload)
      popoutManager.disposeAll()
    }
  }, [popoutManager])

  const anyPopout = popouts.length > 0
  useEffect(() => {
    if (!anyPopout) return
    const poll = setInterval(() => popoutManager.pollMoves(stateRef.current.current?.windows), 1000)
    return () => { clearInterval(poll) }
  }, [anyPopout, popoutManager])

  useEffect(() => {
    if (apiRef.current) {
      syncHeaders(apiRef.current)
      if (ready.current) publishVisibility(apiRef.current)
    }
  }, [panelTabs])
  useEffect(() => { if (apiRef.current && ready.current) publishVisibility(apiRef.current) }, [hidden])
  useEffect(() => {
    if (!managerMode) return
    return () => focusAfterManager()
  }, [managerMode])

  function onReady(event: DockviewReadyEvent) {
    const api = event.api
    apiRef.current = api
    ready.current = false
    subscription.current?.dispose()
    guides.current?.dispose()
    void (async () => {
      let loaded: GenericLayoutLoad<TState> = { state: propsRef.current.emptyState() }
      try { loaded = unwrap(await propsRef.current.loadLayouts()) }
      catch (err) {
        persistBlocked.current = true
        reportLayoutError('Could not load workspace preferences: ' + errorText(err) + ' Layout changes will not be remembered in this session.')
      }
      if (apiRef.current !== api) return
      if (loaded.readOnly) persistBlocked.current = true
      update(loaded.state)
      if (!persistBlocked.current) lastPersisted.current = JSON.stringify(loaded.state)
      if (loaded.state.current) {
        try { applyImmediate(propsRef.current.parseLayout(loaded.state.current)) }
        catch (err) {
          reportLayoutError('Could not restore the saved window layout: ' + errorText(err))
          applyImmediate(propsRef.current.defaultLayout(api.width, api.height))
        }
      } else {
        applyImmediate(propsRef.current.defaultLayout(api.width, api.height))
      }
      if (loaded.warning) workbench.notifications?.notify({ key: layoutErrorKey + '-load', severity: 'warning', priority: 'high', autoHide: false, message: loaded.warning })
      ready.current = true
      const layout = api.onDidLayoutChange(() => {
        fitDock(api)
        if (!restoring.current) restoreReturnSizes(api)
        if (hiddenRef.current) {
          if (!restoring.current) publishVisibility(api)
          return
        }
        propsRef.current.onLayoutChange?.(api)
        syncHeaders(api); changed(); publishVisibility(api)
      })
      // Dockview moves and tab selections can happen without adding or removing a panel. Keep them
      // distinct from resize notifications even if we quit before the buffered layout event.
      const interaction = () => {
        if (returnSizes.current?.minimized && !restoring.current && !hiddenRef.current) panelsChanged.current = true
      }
      const maximized = api.onDidMaximizedGroupChange(() => { interaction(); publishVisibility(api) })
      const syncPanel = () => { syncHeaders(api); changed('panels'); if (!restoring.current) publishVisibility(api) }
      const panelEvents = [
        api.onDidAddPanel(syncPanel), api.onDidRemovePanel(syncPanel), api.onDidAddGroup(() => syncHeaders(api)),
        api.onDidMovePanel(interaction), api.onDidActivePanelChange(interaction)
      ]
      const shellRoot = root.current!
      const narrowed = observeResize(shellRoot, () => {
        fitDock(api, shellRoot.clientWidth, shellRoot.clientHeight)
        restoreReturnSizes(api)
      })
      guides.current = new DockingGuides(
        api,
        shellRoot,
        err => reportLayoutError(errorText(err)),
        popOut,
        () => shellRoot.classList.remove('dock-dragging'),
        undefined,
        undefined,
        {
          landing: (ids, side, target) => {
            const id = ids[0] as TPaneId, defaults = propsRef.current.panelDefaults(id, api)
            return dockLanding(api, ids, side, sizeOn(api, id, side, defaults), { width: defaults.minimumWidth, height: defaults.minimumHeight }, target)
          },
          hold: (ids, side) => {
            const id = ids[0] as TPaneId, settle = holdDockSizes(api, ids)
            return () => settle(sizeOn(api, id, side))
          }
        }
      )
      api.updateOptions({ dropPositionResolver: guides.current })
      const dragging = (ids: readonly string[]) => { shellRoot.classList.add('dock-dragging'); rememberDock(ids[0] as TPaneId, ids as readonly TPaneId[]) }
      const passThrough = [api.onWillDragPanel(({ panel }) => dragging([panel.id])), api.onWillDragGroup(({ group }) => dragging(group.panels.map(panel => panel.id)))]
      const carried = (ev: DragEvent) => {
        if (hiddenRef.current) return undefined
        const pane = paneDrag.carried(ev.dataTransfer, workspace) as TPaneId | undefined
        return pane && popoutManager.recordOf(pane) ? pane : undefined
      }
      const over = (ev: DragEvent) => {
        const pane = carried(ev)
        if (!pane) return
        ev.preventDefault(); ev.stopPropagation()
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move'
        guides.current?.dragOver([pane], ev.clientX, ev.clientY)
      }
      const leave = (ev: DragEvent) => {
        const box = shellRoot.getBoundingClientRect()
        if (ev.clientX <= box.left || ev.clientY <= box.top || ev.clientX >= box.right || ev.clientY >= box.bottom) guides.current?.dragLeave()
      }
      const drop = (ev: DragEvent) => {
        const pane = carried(ev)
        if (!pane) return
        ev.preventDefault(); ev.stopPropagation()
        paneDrag.end()
        const target = guides.current?.dragDrop(ev.clientX, ev.clientY)
        arrangePanels(() => moveToMainWindow(pane, target))
        window.focus()
      }
      shellRoot.addEventListener('dragover', over, true)
      shellRoot.addEventListener('dragleave', leave, true)
      shellRoot.addEventListener('drop', drop, true)
      subscription.current = {
        dispose: () => {
          layout.dispose(); maximized.dispose(); narrowed.dispose()
          panelEvents.forEach(item => item.dispose())
          passThrough.forEach(item => item.dispose())
          shellRoot.removeEventListener('dragover', over, true)
          shellRoot.removeEventListener('dragleave', leave, true)
          shellRoot.removeEventListener('drop', drop, true)
        }
      }
      syncHeaders(api)
      publishVisibility(api)
      setRestored(true)
      const pending = [...pendingReveals.current]
      pendingReveals.current.clear()
      for (const [id, options] of pending) reveal(id, options)
    })()
  }

  const shellContext = useMemo<PaneShellContextValue>(() => ({
    workspace,
    paneTitles,
    emptyActionPanes: props.emptyActionPanes,
    close: id => close(id as TPaneId),
    reveal: id => reveal(id as TPaneId, { focus: true })
  }), [workspace, paneTitles, props.emptyActionPanes])

  const popoutCommands = useMemo<PopoutCommands<TPopoutPaneId>>(() => ({
    select: (windowId, pane) => popoutManager.selectInWindow(windowId, pane),
    moveToMain: id => moveToMainWindow(id),
    close: id => close(id),
    dragEnded: () => guides.current?.dragLeave()
  }), [popoutManager])

  return <>
    <PaneContext.Provider value={paneHosts}><PaneShellContext.Provider value={shellContext}><RestoredContext.Provider value={restored}>
      <div hidden ref={parking} />
      {paneIds.map(id => createPortal(panes[id], paneHosts.hosts[id], id))}
      <div className={rootClass} ref={root}><DockviewReact className={dockClassName} theme={dockThemes[themeType]} components={dockComponents} defaultTabComponent={PaneTab} watermarkComponent={EmptyWorkspace}
        defaultRenderer="always" disableFloatingGroups dndStrategy="pointer" proportionalLayout={false} onReady={onReady} /></div>
      {popouts.map(record => createPortal(
        <PopoutFrame view={record} hosts={paneHosts.hosts} parking={parking.current} commands={popoutCommands} workspace={workspace} paneTitles={paneTitles} />,
        record.root,
        record.id
      ))}
    </RestoredContext.Provider></PaneShellContext.Provider></PaneContext.Provider>
    {restored && managerMode && <LayoutManagerDialog
      readOnly={persistBlocked.current}
      title={props.layoutManagerTitle}
      placeholder={props.layoutManagerPlaceholder}
      saved={state.saved}
      initialMode={managerMode}
      onClose={() => setManagerMode(null)}
      onSave={async trimmed => {
        const existing = stateRef.current.saved.find(saved => saved.name.toLowerCase() === trimmed.toLowerCase())
        if (!existing && stateRef.current.saved.length >= 20) throw new Error('Delete a saved layout first (maximum 20).')
        const saved = { id: existing?.id ?? crypto.randomUUID(), name: trimmed, layout: snapshot() }
        const next = { ...stateRef.current, current: saved.layout, saved: [...stateRef.current.saved.filter(item => item.id !== saved.id), saved] }
        update(next); await persist(next)
        return saved.id
      }}
      onLoad={async id => {
        const target = stateRef.current.saved.find(saved => saved.id === id)
        if (!target) return false
        const applied = await applyAsync(target.layout, 'selected')
        if (applied) await flush()
        return applied
      }}
      onDelete={async id => {
        const removed = stateRef.current.saved.find(saved => saved.id === id)
        const next = { ...stateRef.current, current: snapshot(), saved: stateRef.current.saved.filter(saved => saved.id !== id) }
        update(next); await persist(next)
        return removed
      }}
      onRestore={async (entry, index) => {
        const remaining = stateRef.current.saved.filter(saved => saved.id !== entry.id)
        if (remaining.length >= 20) throw new Error('Delete a saved layout first (maximum 20).')
        const next = { ...stateRef.current, current: snapshot(), saved: remaining.toSpliced(index, 0, entry) }
        update(next); await persist(next)
      }}
      onImport={async () => {
        const imported = unwrap(await propsRef.current.importLayout())
        if (!imported) return false
        const applied = await applyAsync(imported, 'selected')
        if (applied) await flush()
        return applied
      }}
      onExport={async () => unwrap(await propsRef.current.exportLayout(snapshot()))}
      onReset={async () => {
        const api = apiRef.current
        if (!api || !ready.current) return false
        const applied = await applyAsync(propsRef.current.defaultLayout(api.width, api.height), 'reset')
        if (applied) await flush()
        return applied
      }}
    />}
  </>
}

const DockShell = forwardRef(DockShellInner) as <
  TPaneId extends string,
  TPopoutPaneId extends TPaneId,
  TLayout extends GenericWorkspaceLayout<TPopoutPaneId>,
  TState extends GenericLayoutState<TLayout>
>(
  props: DockShellProps<TPaneId, TPopoutPaneId, TLayout, TState> & { ref?: ForwardedRef<WorkspaceShellHandle<TPaneId>> }
) => ReactNode

export default DockShell
