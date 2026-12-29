// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, createRef, StrictMode, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { DockviewGroupPanel } from 'dockview-react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { guardChildWindowModals, type Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { guardModals } from '../src/renderer/src/core/modal-guard'
import { SnapshotStore } from '../src/renderer/src/core/store'
import CrossEngineEditor from '../src/renderer/src/CrossEngineEditor'
import EditorStatus from '../src/renderer/src/EditorStatus'
import RecoveryDialog from '../src/renderer/src/RecoveryDialog'
import { DocumentHeader } from '../src/renderer/src/kit/DocumentFrame'
import ResizableSplit from '../src/renderer/src/kit/ResizableSplit'
import TimeField from '../src/renderer/src/kit/TimeField'
import TabShelves from '../src/renderer/src/editor-groups/TabShelves'
import DialogWindow, { useDialogWindow } from '../src/renderer/src/popouts/DialogWindow'
import { LiveChart } from '../src/renderer/src/live/LiveChart'
import { RunHistoryChart } from '../src/renderer/src/ssis/RunHistory'
import SessionDetails from '../src/renderer/src/activity/SessionDetails'
import type { ChartSource } from '../src/renderer/src/live/ChartView'
import type { DetailsPanel } from '../src/renderer/src/activity/ActivityMonitorService'
import type { RunHistory } from '../src/renderer/src/ssis/run-page'
import { connectionInfo, connectionOptions, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

class MutableStore<T> extends SnapshotStore<T> {
  emit(next: T) { this.publish(next) }
}

function mountIn(element: ReactElement, host: HTMLElement = document.body) {
  const container = host.ownerDocument.createElement('div')
  host.append(container)
  const root = createRoot(container)
  act(() => { root.render(element) })
  cleanups.push(() => { act(() => root.unmount()); container.remove() })
  return {
    host: container,
    rerender: (next: ReactElement) => { act(() => { root.render(next) }) },
    unmount: () => { act(() => root.unmount()); container.remove() }
  }
}

function makeFakeChildWindow() {
  const childDoc = document.implementation.createHTMLDocument('Popout')
  const listeners = new Map<string, Set<EventListener>>()
  const resizeObservers: { observed: Element[]; disconnected: boolean; trigger: () => void }[] = []
  class ChildResizeObserver {
    observed: Element[] = []
    disconnected = false
    constructor(private readonly cb: ResizeObserverCallback) {
      resizeObservers.push(this as unknown as { observed: Element[]; disconnected: boolean; trigger: () => void })
    }
    observe(el: Element) { this.observed.push(el) }
    unobserve() {}
    disconnect() { this.disconnected = true }
    trigger() { this.cb([], this as unknown as ResizeObserver) }
  }
  const childWin: Record<string, unknown> = {
    document: childDoc,
    closed: false,
    innerWidth: 900,
    innerHeight: 650,
    outerWidth: 900,
    outerHeight: 650,
    screenX: 100,
    screenY: 100,
    screen: { availWidth: 1920, availHeight: 1080 },
    ResizeObserver: ChildResizeObserver,
    MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement,
    HTMLIFrameElement: window.HTMLIFrameElement,
    Element: window.Element,
    Node: window.Node,
    Document: window.Document,
    ShadowRoot: window.ShadowRoot ?? class ShadowRoot {},
    Window: window.Window,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    matchMedia: (q: string) => window.matchMedia(q),
    getComputedStyle: (el: Element) => window.getComputedStyle(el),
    requestAnimationFrame: (cb: FrameRequestCallback) => { const id = window.setTimeout(() => cb(performance.now()), 0); return id },
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    focus: vi.fn(),
    close: vi.fn(() => { childWin.closed = true }),
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn)
    },
    dispatch: (type: string) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(new Event(type))
    }
  }
  Object.defineProperty(childDoc, 'defaultView', { value: childWin, configurable: true })
  return { childDoc, childWin: childWin as unknown as Window & { dispatch(type: string): void; outerWidth: number; outerHeight: number }, resizeObservers }
}

describe('H21: popout ResizeObserver and ownerDocument fixes', () => {
  it('LiveChart initializes roomHeight synchronously and observes with child window ResizeObserver so View as table renders in popouts', () => {
    const fx = workbenchFixture()
    const resolved = resolveBuiltin('dark')
    const theme = { subscribe: () => () => {}, getSnapshot: () => ({ active: resolved }) }
    const workbench = { ...fx, theme, live: { page: { hidden: () => false, subscribe: () => () => {} } } } as unknown as Workbench

    const mainRoSpy = vi.fn()
    const origRO = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      constructor() { mainRoSpy() }
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver
    cleanups.push(() => { globalThis.ResizeObserver = origRO })

    const { childDoc, resizeObservers } = makeFakeChildWindow()
    const handle = {
      id: 'h1',
      ring: () => undefined,
      getSnapshot: () => ({ status: 'live', probes: {} }),
      subscribe: () => () => {},
      onTick: () => ({ dispose: () => {} }),
      onRings: () => ({ dispose: () => {} })
    } as unknown as ChartSource

    const view = mountIn(
      createElement(WorkbenchProvider, {
        workbench,
        children: createElement(LiveChart, {
          handle,
          probe: 'cpu' as never,
          title: 'CPU',
          series: [{ index: 0, label: 'CPU', color: 'charts.blue', format: 'percent' } as never],
          scale: { kind: 'fixed', min: 0, max: 100 } as never,
          window: { seconds: 60 } as never,
          tableShown: true
        })
      }),
      childDoc.body
    )

    const room = view.host.querySelector<HTMLElement>('.live-chart-table-room')
    expect(room).not.toBeNull()
    // LocalGrid mounts immediately because roomHeight was initialized synchronously (not stuck undefined waiting on wrong-window RO).
    expect(view.host.querySelector('.rg-frame, .rg-empty, [role="grid"], .local-grid')).not.toBeNull()
    // observeResize used the child window's ResizeObserver on the room element, never main window's ResizeObserver.
    expect(resizeObservers.some(ro => ro.observed.includes(room!))).toBe(true)
    expect(mainRoSpy).not.toHaveBeenCalled()
  })

  it('DocumentHeader watches its path with the child window ResizeObserver, so what follows the path keeps its place in popouts', () => {
    const { childDoc, resizeObservers } = makeFakeChildWindow()
    const view = mountIn(createElement(DocumentHeader, { id: 'd', title: 'Job', crumbs: [{ label: 'server-a' }] }), childDoc.body)
    const path = view.host.querySelector<HTMLElement>('.document-crumbs')!
    expect(resizeObservers.some(observer => observer.observed.includes(path))).toBe(true)
  })

  it('RunHistoryChart uses observeResize and ownerDocument.activeElement in popouts', () => {
    const { childDoc, resizeObservers } = makeFakeChildWindow()
    const page = childDoc.createElement('div')
    page.className = 'ssis-page'
    childDoc.body.append(page)

    const history: RunHistory = {
      bars: [
        { id: 101, status: 7, outcome: 'succeeded', seconds: 10, height: 0.5, label: 'Run 101', current: false, warnings: 0, errors: 0 },
        { id: 102, status: 7, outcome: 'succeeded', seconds: 20, height: 1, label: 'Run 102', current: true, warnings: 0, errors: 0 }
      ],
      top: 20,
      median: 15,
      axis: [{ index: 0, text: 'Today' }],
      finished: 2,
      succeeded: 2,
      failed: 0,
      rate: 1,
      streak: 2
    }

    const view = mountIn(createElement(RunHistoryChart, { history, height: 120, label: 'Runs', onOpen: vi.fn() }), page)
    const plot = view.host.querySelector<HTMLElement>('.ssis-history-plot')!
    expect(resizeObservers.some(ro => ro.observed.includes(plot))).toBe(true)

    // Focus a bar inside childDoc, show its tooltip card, and scroll `.ssis-page`: ownerDocument.activeElement keeps the card open.
    const bar = view.host.querySelector<HTMLButtonElement>('.ssis-history-bar')!
    Object.defineProperty(childDoc, 'activeElement', { value: bar, configurable: true })
    act(() => { bar.dispatchEvent(new FocusEvent('focusin', { bubbles: true })) })
    expect(view.host.querySelector('.ssis-history-card')).not.toBeNull()
    act(() => { page.dispatchEvent(new Event('scroll')) })
    expect(view.host.querySelector('.ssis-history-card')).not.toBeNull()

    // When childDoc focus leaves the plot, scrolling closes the card.
    Object.defineProperty(childDoc, 'activeElement', { value: childDoc.body, configurable: true })
    act(() => { page.dispatchEvent(new Event('scroll')) })
    expect(view.host.querySelector('.ssis-history-card')).toBeNull()
  })

  it('SessionDetails checks ownerDocument.activeElement/body when refocusing after lock load in a popout', () => {
    const fx = workbenchFixture()
    const workbench = { ...fx, activity: { closeDetails: vi.fn(), refreshDetails: vi.fn(), loadLocks: vi.fn(), openJob: vi.fn(), offlineReason: () => undefined } } as unknown as Workbench
    const { childDoc } = makeFakeChildWindow()
    const baseDetails: DetailsPanel = {
      session: { sessionId: 55, loginTime: '2026-01-01T00:00:00Z', login: 'sa' },
      status: 'loading',
      locks: 'idle',
      read: 1
    } as unknown as DetailsPanel

    const view = mountIn(
      createElement(WorkbenchProvider, { workbench, children: createElement(SessionDetails, { monitorId: 'm1', details: baseDetails }) }),
      childDoc.body
    )
    const aside = view.host.querySelector<HTMLElement>('.activity-details')!
    const focusSpy = vi.spyOn(aside, 'focus')
    Object.defineProperty(childDoc, 'activeElement', { value: childDoc.body, configurable: true })
    view.rerender(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(SessionDetails, { monitorId: 'm1', details: { ...baseDetails, status: 'ready', locks: 'loaded' } })
    }))
    expect(focusSpy).toHaveBeenCalled()
  })
})

describe('H23 & H24: modal guard in child OS windows and ancestor-sibling inert walk', () => {
  it('syncInert walks ancestor siblings for inline modals nested inside .app while preserving .menu-layer and sibling .time-picker', () => {
    const app = document.createElement('div')
    app.className = 'app'
    const header = document.createElement('header')
    const layer = document.createElement('div')
    layer.className = 'workspace-layer'
    const bench = document.createElement('div')
    bench.className = 'workbench'
    const backdrop = document.createElement('div')
    backdrop.className = 'modal-backdrop'
    const modal = document.createElement('section')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    const timePicker = document.createElement('div')
    timePicker.className = 'time-picker'
    backdrop.append(modal, timePicker)
    layer.append(bench, backdrop)
    const menuLayer = document.createElement('div')
    menuLayer.className = 'menu-layer'
    const footer = document.createElement('footer')
    app.append(header, layer, menuLayer, footer)
    document.body.append(app)

    const guard = guardModals(document)
    cleanups.push(() => guard.dispose())

    expect(header.inert).toBe(true)
    expect(bench.inert).toBe(true)
    expect(footer.inert).toBe(true)
    expect(layer.inert).toBe(false)
    expect(modal.inert).toBe(false)
    expect(timePicker.inert).toBe(false)
    expect(menuLayer.inert).toBe(false)

    guard.dispose()
    expect(header.inert).toBe(false)
    expect(bench.inert).toBe(false)
    expect(footer.inert).toBe(false)
  })

  it('workbench.attachWindow attaches guardModals to child OS windows (popouts and dialog windows) and disposes cleanly', async () => {
    const workbenchSrc = readFileSync('src/renderer/src/core/workbench.ts', 'utf8')
    expect(workbenchSrc).toMatch(/attachWindow: \(?target[^)]*\)? => \{\n\s+const attached = \[[^\]]*guardChildWindowModals\(target\)/)

    // 1. Popout window (QueryPopoutWindow): portaled modal in child body inerts popout root.
    const { childDoc, childWin } = makeFakeChildWindow()
    const popoutRoot = childDoc.createElement('div')
    popoutRoot.className = 'query-popout-root'
    popoutRoot.append(childDoc.createElement('button'))
    childDoc.body.append(popoutRoot)

    const attached = guardChildWindowModals(childWin)
    cleanups.push(() => attached.dispose())

    const backdrop = childDoc.createElement('div')
    backdrop.className = 'modal-backdrop'
    const modal = childDoc.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    backdrop.append(modal)
    childDoc.body.append(backdrop)
    await Promise.resolve()

    expect(popoutRoot.inert).toBe(true)
    expect(modal.inert).toBe(false)

    attached.dispose()
    expect(popoutRoot.inert).toBe(false)

    // 2. DialogWindow with inline sub-modal (ConflictSheet) inside .dialog-window-root: inerts outer dialog siblings.
    const { childDoc: dlgDoc, childWin: dlgWin } = makeFakeChildWindow()
    const dlgRoot = dlgDoc.createElement('div')
    dlgRoot.className = 'dialog-window-root'
    const outerForm = dlgDoc.createElement('form')
    outerForm.setAttribute('role', 'dialog')
    outerForm.setAttribute('aria-modal', 'true')
    const outerBody = dlgDoc.createElement('div')
    outerForm.append(outerBody)
    dlgRoot.append(outerForm)
    dlgDoc.body.append(dlgRoot)

    const attachedDlg = guardChildWindowModals(dlgWin)
    cleanups.push(() => attachedDlg.dispose())
    expect(outerBody.inert).toBe(false)

    const scrim = dlgDoc.createElement('div')
    scrim.className = 'shortcuts-scrim'
    const sheet = dlgDoc.createElement('div')
    sheet.setAttribute('role', 'dialog')
    sheet.setAttribute('aria-modal', 'true')
    scrim.append(sheet)
    outerForm.append(scrim)
    await Promise.resolve()

    expect(outerBody.inert).toBe(true)
    expect(sheet.inert).toBe(false)
    attachedDlg.dispose()
    expect(outerBody.inert).toBe(false)
  })

  it('H23: guardChildWindowModals keeps body-portaled Monaco .editor-overflow-widgets and .time-picker interactive for their owner modal, and inerts/blocks them behind a nested SubDialog', async () => {
    const { childDoc, childWin } = makeFakeChildWindow()
    const dlgRoot = childDoc.createElement('div')
    dlgRoot.className = 'dialog-window-root'
    const editorDialog = childDoc.createElement('div')
    editorDialog.setAttribute('role', 'dialog')
    editorDialog.setAttribute('aria-modal', 'true')
    editorDialog.tabIndex = -1
    const monacoNode = childDoc.createElement('div')
    monacoNode.className = 'monaco-editor'
    const timeField = childDoc.createElement('span')
    timeField.className = 'time-field'
    editorDialog.append(monacoNode, timeField)
    dlgRoot.append(editorDialog)

    const overflowWidgets = childDoc.createElement('div')
    overflowWidgets.className = 'monaco-editor editor-overflow-widgets ssis-modal-overflow-widgets'
    const suggestItem = childDoc.createElement('button')
    suggestItem.type = 'button'
    overflowWidgets.append(suggestItem)

    const timePicker = childDoc.createElement('div')
    timePicker.className = 'time-picker'
    const timeOption = childDoc.createElement('button')
    timeOption.type = 'button'
    timePicker.append(timeOption)

    childDoc.body.append(dlgRoot, overflowWidgets, timePicker)

    const attached = guardChildWindowModals(childWin)
    cleanups.push(() => attached.dispose())

    // Active modal hosts `.monaco-editor` and `.time-field` -> both body portals stay interactive.
    expect(overflowWidgets.inert).toBe(false)
    expect(timePicker.inert).toBe(false)

    const allowedPointer = new Event('pointerdown', { bubbles: true, cancelable: true })
    suggestItem.dispatchEvent(allowedPointer)
    expect(allowedPointer.defaultPrevented).toBe(false)

    const allowedTimePointer = new Event('pointerdown', { bubbles: true, cancelable: true })
    timeOption.dispatchEvent(allowedTimePointer)
    expect(allowedTimePointer.defaultPrevented).toBe(false)

    const editorFocusSpy = vi.spyOn(editorDialog, 'focus')
    suggestItem.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    timeOption.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    expect(editorFocusSpy).not.toHaveBeenCalled()

    // Open a nested SubDialog (without Monaco or TimeField) on top -> overflow widgets, time picker, and outer dialog become inert and blocked.
    const subBackdrop = childDoc.createElement('div')
    subBackdrop.className = 'modal-backdrop'
    const subDialog = childDoc.createElement('div')
    subDialog.setAttribute('role', 'dialog')
    subDialog.setAttribute('aria-modal', 'true')
    subDialog.tabIndex = -1
    const subOk = childDoc.createElement('button')
    subOk.type = 'button'
    subDialog.append(subOk)
    subBackdrop.append(subDialog)
    childDoc.body.append(subBackdrop)
    await Promise.resolve()

    expect(overflowWidgets.inert).toBe(true)
    expect(timePicker.inert).toBe(true)
    expect(dlgRoot.inert).toBe(true)
    expect(subBackdrop.inert).toBe(false)

    const blockedPointer = new Event('pointerdown', { bubbles: true, cancelable: true })
    suggestItem.dispatchEvent(blockedPointer)
    expect(blockedPointer.defaultPrevented).toBe(true)

    const subFocusSpy = vi.spyOn(subDialog, 'focus')
    suggestItem.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    expect(subFocusSpy).toHaveBeenCalled()

    // Closing the nested SubDialog restores interactivity for the underlying Monaco/TimeField modal.
    subBackdrop.remove()
    await Promise.resolve()
    expect(overflowWidgets.inert).toBe(false)
    expect(timePicker.inert).toBe(false)
    expect(dlgRoot.inert).toBe(false)
  })
})

describe('M15, M16, M23, M26: layout flash, stable CrossEngine slot, SQL Agent CSS tokens, and shell edge cases', () => {
  it('M15: ResizableSplit measures clientWidth synchronously in useLayoutEffect before paint', () => {
    const origWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 500 })
    cleanups.push(() => { if (origWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origWidth) })

    const reported: (number | undefined)[] = []
    const view = mountIn(createElement(ResizableSplit, {
      id: 'm15-test',
      side: 'right',
      defaultWidth: 260,
      minWidth: 200,
      maxWidth: 400,
      minOtherWidth: 300,
      narrowStackWidth: 600,
      label: 'Test rail',
      onContainerWidthChange: w => reported.push(w),
      rail: createElement('div', null, 'rail'),
      children: createElement('div', null, 'main')
    }))
    expect(reported).toContain(500)
    expect(view.host.querySelector('.varia-split')?.hasAttribute('data-stacked')).toBe(true)
  })

  it('M16: CrossEngineEditor clears primarySlotRef while hidden to prevent premature 0x0 mounts, reuses the exact slot on show and Split/File toggles, and keeps guard/parse strips above the editor slot', () => {
    vi.useFakeTimers()
    cleanups.push(() => vi.useRealTimers())

    const fx = workbenchFixture({ platform: 'win32' })
    const themeSnap = { active: { type: 'dark' } }
    const theme = { subscribe: () => () => {}, getSnapshot: () => themeSnap, accent: () => undefined }
    const registry = new SnapshotStore([] as never[])
    const workbench = { ...fx, theme, targets: registry } as unknown as Workbench
    fx.connections.add(connectionInfo('sql-1'), connectionOptions)
    const tab = fx.documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1',
      bigQuerySql: 'SELECT 2',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })

    const primarySlot = createRef<HTMLDivElement>()
    const view = mountIn(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot })
    }))
    const initialSlot = primarySlot.current!
    expect(initialSlot).not.toBeNull()
    const fakeMonacoHost = document.createElement('div')
    fakeMonacoHost.className = 'editor-host'
    initialSlot.append(fakeMonacoHost)

    // Hide CrossEngineEditor -> primarySlotRef clears to null (no premature 0x0 hidden mount on Dockview visibility event)
    // while the persistent DOM node stays parked with its child intact.
    view.rerender(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(CrossEngineEditor, { tabId: tab.id, visible: false, primarySlotRef: primarySlot })
    }))
    expect(primarySlot.current).toBeNull()
    expect(initialSlot.isConnected).toBe(true)
    expect(initialSlot.contains(fakeMonacoHost)).toBe(true)

    // Show again -> primarySlotRef points to the exact same persistent slot inside the visible Transact-SQL host.
    view.rerender(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot })
    }))
    expect(primarySlot.current).toBe(initialSlot)
    expect(initialSlot.contains(fakeMonacoHost)).toBe(true)
    expect(view.host.querySelector('[data-cross-dialect="sqlserver"] > .cross-engine-editor-host')?.contains(initialSlot)).toBe(true)

    // Trigger a read-only violation in Split mode after clean mount -> guard strip follows the editor slot in DOM order.
    const primaryModel = fx.documents.getModel(tab.id)! as unknown as { edit(text: string): void }
    act(() => {
      primaryModel.edit('DROP TABLE x')
      vi.advanceTimersByTime(200)
    })
    const splitGuard = view.host.querySelector<HTMLElement>('[data-cross-dialect="sqlserver"] .cross-engine-guard-strip')
    expect(splitGuard).not.toBeNull()
    expect(Boolean(splitGuard!.compareDocumentPosition(initialSlot) & Node.DOCUMENT_POSITION_PRECEDING)).toBe(true)

    // Switch Split -> File cleanly: slot node never recreates or drops its Monaco child.
    act(() => {
      primaryModel.edit('SELECT 1')
      vi.advanceTimersByTime(200)
      fx.documents.setCrossView(tab.id, 'file')
    })
    expect(primarySlot.current).toBe(initialSlot)
    expect(initialSlot.contains(fakeMonacoHost)).toBe(true)
    expect(view.host.querySelector('.cross-engine-file-wrap > .cross-engine-editor-host')?.contains(initialSlot)).toBe(true)

    // Trigger a read-only violation in File mode -> guard strip follows the editor slot in DOM order.
    const fileModel = fx.documents.getModel(tab.id)! as unknown as { edit(text: string): void }
    act(() => {
      fileModel.edit('-- #Dialect="sqlserver"\nDROP TABLE x\n-- #Dialect="bigquery"\nSELECT 1')
      vi.advanceTimersByTime(200)
    })
    const fileGuard = view.host.querySelector<HTMLElement>('.cross-engine-file-wrap .cross-engine-guard-strip')
    expect(fileGuard).not.toBeNull()
    expect(Boolean(fileGuard!.compareDocumentPosition(initialSlot) & Node.DOCUMENT_POSITION_PRECEDING)).toBe(true)

    // Trigger a -- #Dialect parse error in File mode -> warning strip follows the editor slot in DOM order.
    act(() => {
      fileModel.edit('-- #Dialect="sqlserver"\nSELECT 1\n-- #Dialect="sqlserver"\nSELECT 2')
      vi.advanceTimersByTime(200)
    })
    const fileWarning = view.host.querySelector<HTMLElement>('.cross-engine-file-wrap .cross-engine-info-strip.is-warning')
    expect(fileWarning).not.toBeNull()
    expect(Boolean(fileWarning!.compareDocumentPosition(initialSlot) & Node.DOCUMENT_POSITION_PRECEDING)).toBe(true)
  })

  it('M23: SQL Agent CSS rules use defined theme tokens in both Dark and Light themes', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).not.toContain('--varia-testing-iconPassed')
    expect(css).not.toContain('--varia-inputValidation-warningBackground')
    expect(css).toContain('.agent-step-ok { color: var(--varia-successForeground); }')
    expect(css).toContain('.agent-step-ssis tr[data-missing] { background: var(--varia-banner-warningBackground); }')
    for (const type of ['dark', 'light'] as const) {
      const theme = resolveBuiltin(type)
      expect(theme.colors['successForeground']).toMatch(/^#[0-9a-f]{6,8}$/i)
      expect(theme.colors['banner.warningBackground']).toMatch(/^#[0-9a-f]{6,8}$/i)
    }
  })

  it('M26: TabShelves keeps overflow popover open across background shelf refreshes and closes when overflow disappears', () => {
    const fx = workbenchFixture({ platform: 'win32' })
    const theme = { subscribe: () => () => {}, getSnapshot: () => ({ active: { type: 'dark' } }) }
    const tabRename = new MutableStore({ id: '' })
    const gestures = { matches: () => false, phrase: () => 'Ctrl+Wheel' }
    const editorGroups = Object.assign(new SnapshotStore({ groups: [] }), {
      getTabRows: () => ({ pinned: 1, unpinned: 2 }),
      setTabRows: () => {},
      registerTabRows: () => ({ dispose: () => {} })
    })
    const workbench = { ...fx, theme, tabRename, gestures, editorGroups } as unknown as Workbench

    // Create 6 tabs so unpinned 2-row shelf at width 400 (columns = 2, capacity = 3) overflows 3 tabs.
    const created = Array.from({ length: 6 }, (_, i) => fx.documents.create(`Tab${i + 1}.sql`, '', 'master'))
    const header = document.createElement('div')
    header.className = 'dv-tabs-and-actions-container'
    const tabsList = document.createElement('div')
    Object.defineProperty(tabsList, 'clientWidth', { configurable: true, get: () => 400 })
    header.append(tabsList)
    const groupEl = document.createElement('div')
    Object.defineProperty(groupEl, 'clientHeight', { configurable: true, get: () => 600 })
    groupEl.append(header)
    document.body.append(groupEl)

    const panels = created.map(doc => ({ id: doc.id, api: { setActive: vi.fn() } }))
    const group = {
      id: 'g1',
      element: groupEl,
      panels,
      activePanel: panels[0],
      model: { tabsListElement: tabsList },
      api: { onDidActivePanelChange: () => ({ dispose: () => {} }) },
      relayout: vi.fn()
    } as unknown as DockviewGroupPanel

    mountIn(createElement(WorkbenchProvider, { workbench, children: createElement(TabShelves, { group }) }))
    const overflow = tabsList.querySelector<HTMLElement>('.query-shelf-overflow')!
    expect(overflow).not.toBeNull()
    const hideSpy = vi.fn()
    overflow.hidePopover = hideSpy

    // Background shelf update (tab renamed while overflow still has hidden tabs) must NOT dismiss popover.
    act(() => { fx.documents.update(created[5].id, { name: 'RenamedTab6.sql' }) })
    act(() => { tabRename.emit({ id: '' }) })
    expect(hideSpy).not.toHaveBeenCalled()

    // Reducing panels so overflow disappears MUST dismiss popover.
    panels.splice(2)
    act(() => { tabRename.emit({ id: 'x' }) })
    expect(hideSpy).toHaveBeenCalledTimes(1)
  })

  it('M26: RecoveryDialog blocks Escape, × and Later while discard() is busy', async () => {
    const fx = workbenchFixture({ platform: 'win32' })
    let resolveDiscard!: () => void
    const discard = vi.fn(() => new Promise<void>(resolve => { resolveDiscard = resolve }))
    const closeDialog = vi.fn()
    const recovery = Object.assign(
      new SnapshotStore({ open: true, entries: [{ id: 'r1', name: 'Unsaved.sql', savedAt: new Date().toISOString() }] }),
      { discard, closeDialog, recover: vi.fn() }
    )
    const workbench = { ...fx, recovery } as unknown as Workbench

    const view = mountIn(createElement(WorkbenchProvider, { workbench, children: createElement(RecoveryDialog) }))
    const discardSelected = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Discard Selected')!
    act(() => { discardSelected.click() })
    // The filled choice, and the one Enter takes, keeps the queries.
    expect([document.activeElement?.textContent, view.host.querySelector('.primary')?.textContent]).toEqual(['Cancel', 'Cancel'])
    expect(view.host.querySelector('.danger')?.textContent).toBe('Discard')
    const confirmDiscard = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Discard')!
    act(() => { confirmDiscard.click() })

    expect(discard).toHaveBeenCalledTimes(1)
    const closeBtn = view.host.querySelector<HTMLButtonElement>('button[aria-label="Close Recover Unsaved Documents"]')!
    const button = (label: string) => [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === label)!
    expect([closeBtn, button('Cancel'), button('Discard')].map(item => item.disabled)).toEqual([true, true, true])
    expect(view.host.querySelector('#recovery-title')?.textContent).toBe('Recover Unsaved Documents')
    expect(view.host.querySelector('#recovery-text')?.textContent).toContain('before these documents were saved')

    // Pressing Escape while busy must neither dismiss confirming nor call closeDialog.
    const dialog = view.host.querySelector<HTMLElement>('[role="dialog"]')!
    act(() => { dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(closeDialog).not.toHaveBeenCalled()
    expect(button('Discard')).toBeDefined()

    await act(async () => { resolveDiscard() })
    expect(closeBtn.disabled).toBe(false)
    expect(button('Later').disabled).toBe(false)
  })

  it('shows a partly selected list of queries to recover as a mixed Select all, which selects the rest', () => {
    const recovery = Object.assign(
      new SnapshotStore({ open: true, entries: ['One.sql', 'Two.sql', 'Three.sql'].map(name => ({ id: name, name, savedAt: new Date().toISOString() })) }),
      { discard: vi.fn(), closeDialog: vi.fn(), recover: vi.fn() }
    )
    const workbench = { ...workbenchFixture({ platform: 'win32' }), recovery } as unknown as Workbench
    const view = mountIn(createElement(WorkbenchProvider, { workbench, children: createElement(RecoveryDialog) }))
    const all = view.host.querySelector<HTMLInputElement>('[aria-label="Select all documents"]')!, rows = [...view.host.querySelectorAll<HTMLInputElement>('tbody input')]
    const state = () => [all.checked, all.indeterminate]
    expect(state()).toEqual([true, false])
    act(() => { rows[0]!.click() })
    expect(state()).toEqual([false, true])
    act(() => { rows[1]!.click(); rows[2]!.click() })
    expect(state()).toEqual([false, false])
    act(() => { rows[2]!.click() })
    expect(state()).toEqual([false, true])
    act(() => { all.click() })
    expect([state(), rows.map(row => row.checked)]).toEqual([[true, false], [true, true, true]])
  })

  it('returns focus to Discard Selected when the Recovery confirmation closes, and leaves it on a check box that closed it', async () => {
    const recovery = Object.assign(
      new SnapshotStore({ open: true, entries: [{ id: 'r1', name: 'One.sql', savedAt: new Date().toISOString() }, { id: 'r2', name: 'Two.sql', savedAt: new Date().toISOString() }] }),
      // While it runs, the dialog holds the focus its disabled buttons lost.
      { discard: vi.fn(async () => { view.host.querySelector<HTMLElement>('[role="dialog"]')!.focus() }), closeDialog: vi.fn(), recover: vi.fn() }
    )
    const workbench = { ...workbenchFixture({ platform: 'win32' }), recovery } as unknown as Workbench
    const view = mountIn(createElement(WorkbenchProvider, { workbench, children: createElement(RecoveryDialog) }))
    const button = (name: string) => [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === name)!
    const ask = () => { act(() => { button('Discard Selected').focus(); button('Discard Selected').click() }); expect(document.activeElement).toBe(button('Cancel')) }

    ask()
    act(() => { button('Cancel').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(view.host.querySelector('.is-confirming')).toBeNull()
    expect(document.activeElement).toBe(button('Discard Selected'))
    ask()
    act(() => { button('Cancel').click() })
    expect(document.activeElement).toBe(button('Discard Selected'))
    ask()
    await act(async () => { button('Discard').click() })
    expect(document.activeElement).toBe(button('Discard Selected'))
    ask()
    const box = view.host.querySelector<HTMLInputElement>('tbody input')!
    act(() => { box.focus(); box.click() })
    expect(view.host.querySelector('.is-confirming')).toBeNull()
    expect(document.activeElement).toBe(box)
  })

  it('M26: TimeField removes outside pointerup/pointercancel listeners on unmount', () => {
    const addSpy = vi.spyOn(document, 'addEventListener')
    const removeSpy = vi.spyOn(document, 'removeEventListener')
    const view = mountIn(createElement(TimeField, { value: 3600, onChange: vi.fn(), label: 'Start time' }))

    // Open picker
    const pickBtn = view.host.querySelector<HTMLButtonElement>('.time-field-pick')!
    act(() => { pickBtn.click() })
    expect(document.body.querySelector('.time-picker')).not.toBeNull()

    // Outside pointerdown arms pointerup & pointercancel listeners on document.
    act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    const addedUp = addSpy.mock.calls.filter(([t]) => t === 'pointerup').length
    const addedCancel = addSpy.mock.calls.filter(([t]) => t === 'pointercancel').length
    expect(addedUp).toBeGreaterThanOrEqual(1)
    expect(addedCancel).toBeGreaterThanOrEqual(1)

    // Unmount before pointerup fires -> both listeners must be cleaned up.
    view.unmount()
    const removedUp = removeSpy.mock.calls.filter(([t]) => t === 'pointerup').length
    const removedCancel = removeSpy.mock.calls.filter(([t]) => t === 'pointercancel').length
    expect(removedUp).toBeGreaterThanOrEqual(addedUp)
    expect(removedCancel).toBeGreaterThanOrEqual(addedCancel)
  })

  it('M26: DialogWindow syncs maximized React state on OS-driven maximize and restore', async () => {
    const { childWin } = makeFakeChildWindow()
    vi.spyOn(window, 'open').mockReturnValue(childWin as unknown as Window)
    const workbench = {
      platform: 'win32' as const,
      dialogWindows: true,
      attachWindow: () => ({ dispose: () => {} })
    } as unknown as Workbench

    let observedMaximized: boolean | undefined
    function Probe() {
      const state = useDialogWindow()
      observedMaximized = state.maximized
      return createElement('div', { 'data-maximized': String(state.maximized) }, state.maximized ? 'max' : 'normal')
    }

    mountIn(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(DialogWindow, { kind: 'ssisEditor', onClose: vi.fn(), children: createElement(Probe) })
    }))
    await act(async () => { await Promise.resolve() })
    expect(observedMaximized).toBe(false)

    // OS maximizes the child window (Win+Up / Snap) -> resize event syncs maximized=true.
    childWin.outerWidth = 1920
    childWin.outerHeight = 1080
    act(() => { childWin.dispatch('resize') })
    expect(observedMaximized).toBe(true)

    // OS restores the child window (Win+Down / drag off top) -> resize event syncs maximized=false.
    childWin.outerWidth = 900
    childWin.outerHeight = 650
    act(() => { childWin.dispatch('resize') })
    expect(observedMaximized).toBe(false)
  })

  it('M26: EditorStatus toggles SQL status popover cleanly without impure setState inside updater (StrictMode)', () => {
    const fx = workbenchFixture({ platform: 'win32' })
    fx.documents.create('Query1.sql', 'SELECT 1', 'master')
    const editorStatus = new SnapshotStore({ line: 1, column: 1, character: 1, eol: 'lf' as const })
    const inputMode = new SnapshotStore({ mode: 'insert' as const })
    const sqlLanguage = Object.assign(new SnapshotStore(0), { availability: () => ({ label: 'IntelliSense ready', detail: 'Ready' }) })
    const sqlDiagnostics = Object.assign(new SnapshotStore(0), { status: () => undefined })
    const bigQueryCost = Object.assign(new SnapshotStore(new Map()), { status: () => undefined })
    const indexCompletion = Object.assign(new SnapshotStore(0), { availability: () => undefined })
    const workbench = { ...fx, editorStatus, inputMode, sqlLanguage, sqlDiagnostics, bigQueryCost, indexCompletion } as unknown as Workbench

    const errorSpy = vi.spyOn(console, 'error')
    const view = mountIn(
      createElement(StrictMode, {
        children: createElement(WorkbenchProvider, { workbench, children: createElement(EditorStatus) })
      })
    )
    const trigger = view.host.querySelector<HTMLButtonElement>('.editor-status-sql')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    act(() => { trigger.click() })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    act(() => { trigger.click() })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    const updaterWarnings = errorSpy.mock.calls.filter(args => String(args[0]).includes('Cannot update a component'))
    expect(updaterWarnings).toEqual([])
  })
})
