// @vitest-environment happy-dom
// Regression checks for Wave 4 (PR W4-C1): H34 (App/DockWorkspace store isolation), H41 (watchModals direct-root observation),
// H42 (CrossEngineEditor secondary editor unmount, narrowed selectors & sync layout), M29 (ContextKeyService key diffing),
// M31 (QueryBar settle deps), M32 (GoogleSQL incremental/version-cached scan), M34 (MenuLayer/SplitSash/ObjectInspectorFrame),
// and M47 (QueryStatusBar targetKey-first multi-target matching).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, Profiler, type RefObject } from 'react'
import { createRoot } from 'react-dom/client'
import type * as Monaco from 'monaco-editor'
import { ContextKeyService } from '../src/renderer/src/core/contextkeys'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { useCommandEnabled, useCommandsToggled } from '../src/renderer/src/core/useCommand'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { guardModals } from '../src/renderer/src/core/modal-guard'
import { watchModals } from '../src/renderer/src/core/windows'
import App from '../src/renderer/src/App'
import CrossEngineEditor from '../src/renderer/src/CrossEngineEditor'
import DockWorkspace, { type WorkspaceHandle } from '../src/renderer/src/DockWorkspace'
import ObjectInspectorFrame from '../src/renderer/src/kit/ObjectInspectorFrame'
import { SplitSash } from '../src/renderer/src/kit/ResizableSplit'
import { extractBigQueryRefreshScopes, IndexCompletionService } from '../src/renderer/src/languages/IndexCompletionService'
import MenuLayer from '../src/renderer/src/menus/MenuLayer'
import QueryBar from '../src/renderer/src/QueryBar'
import QueryStatusBar from '../src/renderer/src/QueryStatusBar'
import { EditorStatusService, type EditorSelection } from '../src/renderer/src/services/editor-status'
import { documentUri } from '../src/renderer/src/services/documents'
import * as lexerMod from '../src/shared/googlesql/lexer'
import {
  readGoogleSqlCompletion, readGoogleSqlHover, readGoogleSqlStatementSources,
  scanGoogleSqlDocument, updateGoogleSqlDocumentScan
} from '../src/shared/googlesql/scope'
import { TestModel } from './fixtures/documents'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function mountIn(element: React.ReactElement) {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const unmount = () => { act(() => root.unmount()); host.remove() }
  cleanups.push(unmount)
  act(() => { root.render(element) })
  return {
    host,
    rerender: (next: React.ReactElement) => act(() => { root.render(next) }),
    unmount
  }
}

function withThemeStore(f: ReturnType<typeof workbenchFixture>, allowDuplicateCommands = false) {
  if (allowDuplicateCommands) {
    const origRegister = f.commands.register.bind(f.commands)
    f.commands.register = ((id, handler) => {
      try { return origRegister(id, handler) } catch { return { dispose: () => {} } }
    }) as typeof f.commands.register
  }
  const listeners = new Set<() => void>()
  const emptyCost = new Map()
  const emptyStore = (value: unknown) => ({ subscribe: () => () => {}, getSnapshot: () => value })
  Object.assign(f.theme, {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => f.theme.state,
    accent: (color: string | undefined) => color
  })
  f.bigQueryCost.getSnapshot = () => emptyCost
  const defaults: Record<string, unknown> = {
    editorStatus: new EditorStatusService(),
    inputMode: emptyStore({ mode: 'insert' }),
    searchDetails: emptyStore({ hidden: true, size: 0.45 }),
    serverDrop: Object.assign(emptyStore({ drag: undefined, hover: undefined, landing: undefined }), { finishLanding: () => {} }),
    attachLayoutHost: () => ({ dispose: () => {} }),
    retainedPlans: emptyStore([]),
    queryPlans: emptyStore({}),
    resultMemory: emptyStore({ current: undefined, history: [], detail: undefined, open: false }),
    indexMemory: emptyStore({ current: undefined, history: [], detail: undefined, open: false }),
    sampleDialog: emptyStore({ request: undefined }),
    costPrompts: emptyStore({ pending: undefined, pendingMulti: undefined }),
    peek: Object.assign(emptyStore({ open: undefined }), { close: () => {}, armed: emptyStore(false), pointer: () => {} }),
    editorPeek: Object.assign(emptyStore({ open: undefined }), { close: () => {}, cardIn: () => false }),
    explorerStatus: emptyStore({ servers: new Map() }),
    agentTree: Object.assign(emptyStore({}), { statusFor: () => undefined }),
    ssisExplorer: Object.assign(emptyStore({}), { statusFor: () => undefined }),
    tabRename: emptyStore({ id: undefined }),
    sqlDiagnostics: emptyStore({ tabs: {} }),
    agentJobs: emptyStore({ jobs: [], running: [] }),
    ssisWatched: emptyStore([]),
    ssisOperations: emptyStore({ running: [] }),
    dependencies: emptyStore({ open: false }),
    dialogs: emptyStore({ open: false }),
    serverFiles: emptyStore({ open: false }),
    ssisCatalog: emptyStore({ open: false }),
    disconnectPrompts: emptyStore({ pending: undefined }),
    queryHints: { runReview: emptyStore(undefined), bindEditor: () => ({ setVisible() {}, dispose() {} }) },
    multiExecutePrompts: emptyStore({ pending: undefined }),
    updates: emptyStore({ phase: 'idle' }),
    scripting: emptyStore({ jobs: [] }),
    objectSearch: emptyStore({ indexes: new Map(), searches: new Map() })
  }
  for (const [k, v] of Object.entries(defaults)) {
    if ((f as Record<string, unknown>)[k] === undefined) (f as Record<string, unknown>)[k] = v
  }
  Object.assign(f.indexCompletion, emptyStore({ errors: new Map(), indexErrors: new Map(), indexes: new Map(), refreshing: new Set() }))
  Object.assign(f.sqlLanguage, emptyStore({ status: 'idle', errors: new Map() }))
  const editorApi = f.monaco.editor as unknown as { create?: (container: HTMLElement) => ReturnType<typeof makeFakeEditor> }
  if (!editorApi.create) {
    let editorSeq = 0
    editorApi.create = container => makeFakeEditor(container, ++editorSeq)
  }
  return f
}

function makeFakeEditor(container: HTMLElement, id: number) {
  let model: unknown = null
  const dom = container.ownerDocument.createElement('div')
  dom.className = 'monaco-editor'
  container.append(dom)
  const focusListeners = new Set<() => void>()
  const modelListeners = new Set<() => void>()
  return {
    getId: () => `fake-editor-${id}`,
    getDomNode: () => dom,
    getContainerDomNode: () => container,
    getModel: () => model,
    setModel: vi.fn((next: unknown) => { model = next; modelListeners.forEach(fn => fn()) }),
    onDidChangeModel: vi.fn((fn: () => void) => { modelListeners.add(fn); return { dispose: () => { modelListeners.delete(fn) } } }),
    onDidChangeModelContent: vi.fn(() => ({ dispose: () => {} })),
    onDidChangeModelOptions: vi.fn(() => ({ dispose: () => {} })),
    onDidPaste: vi.fn(() => ({ dispose: vi.fn() })),
    onDidFocusEditorWidget: vi.fn((fn: () => void) => { focusListeners.add(fn); return { dispose: () => { focusListeners.delete(fn) } } }),
    onDidBlurEditorWidget: vi.fn(() => ({ dispose: () => {} })),
    onDidChangeCursorPosition: vi.fn(() => ({ dispose: () => {} })),
    onDidChangeModelDecorations: vi.fn(() => ({ dispose: () => {} })),
    getLineDecorations: vi.fn(() => []),
    onDidChangeCursorSelection: vi.fn(() => ({ dispose: () => {} })),
    getPosition: vi.fn(() => null),
    getSelection: vi.fn(() => null),
    onMouseUp: vi.fn(() => ({ dispose: () => {} })),
    onMouseMove: vi.fn(() => ({ dispose: () => {} })),
    onMouseLeave: vi.fn(() => ({ dispose: () => {} })),
    onKeyDown: vi.fn(() => ({ dispose: () => {} })),
    onKeyUp: vi.fn(() => ({ dispose: () => {} })),
    getContribution: vi.fn(() => undefined),
    saveViewState: vi.fn(() => null),
    restoreViewState: vi.fn(),
    updateOptions: vi.fn(),
    createContextKey: vi.fn(() => ({ set: vi.fn(), reset: vi.fn(), get: vi.fn() })),
    addAction: vi.fn(() => ({ dispose: () => {} })),
    addCommand: vi.fn(() => null),
    hasTextFocus: vi.fn(() => false),
    focus: vi.fn(),
    setPosition: vi.fn(),
    revealLineInCenter: vi.fn(),
    layout: vi.fn(),
    dispose: vi.fn(() => { dom.remove() })
  }
}

describe('H34: App & DockWorkspace isolate unrelated store emissions and resize flushes', () => {
  it('isolates App root from toast, background-query, recovery, SSIS, and unrelated setting emissions', async () => {
    const f = withThemeStore(workbenchFixture(), true)
    cleanups.push(f.dispose)
    ;(window as unknown as { varia: unknown }).varia = f.api
    f.connections.add(connectionInfo('server-a'), connectionOptions)
    const activeTab = f.documents.create('Active.sql', 'SELECT 1', 'master', 'server-a')
    const bgTab = f.documents.create('Background.sql', 'SELECT 2', 'master', 'server-a')
    f.documents.activate(activeTab.id)

    let appRenders = 0
    function TrackedApp() {
      appRenders++
      return App()
    }
    const mounted = mountIn(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(TrackedApp)
    }))
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
    const baseline = appRenders

    // Emit unrelated store updates across notifications, settings, background documents, and command/file errors.
    await act(async () => {
      for (let i = 0; i < 10; i++) f.notifications.notify({ severity: 'info', message: `Toast ${i}` })
      await f.settings.update({ 'queryResults.grid.filterPopupWidth': 420 })
      f.documents.update(bgTab.id, { database: 'tempdb' })
      f.commands.reportWarning('Transient command notice')
      f.commands.clearError()
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
    // Child slices (Toasts / DocumentTab / GlobalErrorBanners) updated without re-rendering App root.
    expect(mounted.host.textContent).toContain('Toast 9')
    expect(appRenders).toBe(baseline)

    // The status bar's bell goes quiet with the last toast: the focus it had is the active document's.
    const focusActive = vi.spyOn(f.documents, 'focusActive').mockImplementation(() => {})
    act(() => { mounted.host.querySelector<HTMLButtonElement>('.notification-bell')!.focus() })
    await act(async () => { while (f.notifications.getSnapshot().visible.length) f.notifications.dismiss(f.notifications.getSnapshot().visible[0]!.id) })
    expect(mounted.host.querySelector('.notification-bell')?.getAttribute('aria-disabled')).toBe('true')
    expect(focusActive).toHaveBeenCalledOnce()

    // The status bar takes the running color only once a query has run long enough to see it.
    const bar = () => mounted.host.querySelector('.status-bar')?.getAttribute('data-state')
    const query = vi.spyOn(f.queries, 'getSnapshot'), idle = bar(), activeId = f.documents.getSnapshot().activeId
    for (const [startedAt, state] of [[Date.now() + 60_000, idle], [1, 'executing']] as const) {
      query.mockReturnValue({ [activeId]: { running: { queryId: 'run', connectionId: 'c1', startedAt } } })
      await act(async () => { f.documents.rename(activeId, `Run ${startedAt}.sql`) })
      expect(bar()).toBe(state)
    }
    query.mockRestore()

    // SSIS Studio's status bar shows the backend's trouble too, and nothing of the query behind it.
    Object.assign(f.api, { health: vi.fn(async () => ({ ok: false, error: 'Not asked here.' })) })
    await act(async () => { f.workspace.switchTo('ssis') })
    const shown: (string | null | undefined)[] = []
    for (const state of [readyBackend(1), { status: 'unresponsive', generation: 1, silentMs: 15_000 }, { status: 'failed', reason: 'crashLoop', message: 'm', details: 'd' }] as const) {
      await act(async () => { f.api.push(state) })
      shown.push(bar())
    }
    expect(shown).toEqual(['ready', 'warning', 'error'])
  })

  it('skips re-rendering DockWorkspace on theme/shell unrelated emissions and on memoized identical pane slots', async () => {
    const f = withThemeStore(workbenchFixture())
    cleanups.push(f.dispose)
    ;(window as unknown as { varia: unknown }).varia = f.api
    const handleRef: RefObject<WorkspaceHandle | null> = { current: null }
    let dockRenders = 0
    let explorerRenders = 0
    function ExplorerProbe() {
      explorerRenders++
      return createElement('div', null, 'Explorer')
    }
    const explorer = createElement(ExplorerProbe)
    const editor = createElement('div', null, 'Editor')
    const view = mountIn(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(Profiler, {
        id: 'dock',
        onRender: () => { dockRenders++ },
        children: createElement(DockWorkspace, { ref: handleRef, hidden: false, explorer, editor })
      })
    }))
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
    const explorerAfterReady = explorerRenders

    // DockWorkspace is memoized (React.memo), so re-rendering a parent with identical memoized pane slots skips child panes.
    expect((DockWorkspace as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'))
    view.rerender(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(Profiler, {
        id: 'dock',
        onRender: () => { dockRenders++ },
        children: createElement(DockWorkspace, { ref: handleRef, hidden: false, explorer, editor })
      })
    }))
    expect(explorerRenders).toBe(explorerAfterReady)

    // Unrelated notification / settings emissions do not re-render DockWorkspace.
    const dockBeforeNoise = dockRenders
    await act(async () => {
      f.notifications.notify({ severity: 'info', message: 'Toast 1' })
      f.notifications.notify({ severity: 'info', message: 'Toast 2' })
      await f.settings.update({ 'queryResults.grid.filterPopupWidth': 410 })
    })
    expect(dockRenders).toBe(dockBeforeNoise)

    // Calling flush() with Layout Manager closed never triggers a DockWorkspace React re-render.
    await act(async () => { await handleRef.current?.flush(false) })
    expect(dockRenders).toBe(dockBeforeNoise)

    // Switching workspaces changes visibility even though the dock's selected panel stays the same.
    const tab = f.documents.create('Test.sql', '', 'master')
    f.output.show(tab.id)
    const release = f.output.mount(tab.id, document)
    cleanups.push(release)
    expect(f.output.onScreen(tab.id)).toBe(true)
    const changes: boolean[] = []
    const stop = f.output.subscribe(() => changes.push(f.output.onScreen(tab.id)))
    try {
      act(() => { f.workspace.switchTo('ssis') })
      act(() => { f.workspace.switchTo('sql') })
      expect(changes).toEqual([false, true])
      expect(dockRenders).toBe(dockBeforeNoise)
    } finally { stop() }
  })
})

describe('M29: ContextKeyService subscribeKeys & useCommand diffing', () => {
  it('skips command hook notifications on unrelated store emissions and notifies immediately on real key changes', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.connections.add(connectionInfo('server-a'), connectionOptions)
    f.documents.create('Q1.sql', 'SELECT 1', 'master', 'server-a')
    f.documents.create('Q2.sql', 'SELECT 2', 'master', 'server-a')

    let keyEvents = 0
    const unsub = f.context.subscribeKeys(() => { keyEvents++ })
    cleanups.push(unsub)

    let renders = 0
    let lastToggled = false
    function Probe() {
      renders++
      useCommandEnabled('connection.connect')
      const [wrap] = useCommandsToggled([{ id: 'editor.toggleWordWrap' }])
      lastToggled = wrap
      return createElement('span', null, String(wrap))
    }
    mountIn(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(Probe) }))
    const rendersAfterMount = renders
    keyEvents = 0

    // First toast flips hasNotifications false -> true (1 key change).
    act(() => { f.notifications.notify({ severity: 'info', message: 'First toast' }) })
    const afterFirstToastEvents = keyEvents
    const afterFirstToastRenders = renders
    expect(afterFirstToastEvents).toBe(1)

    // Next 20 toasts + background-tab updates emit stores without changing any ContextKey -> 0 keyEvents, 0 renders.
    act(() => {
      for (let i = 0; i < 20; i++) {
        f.notifications.notify({ severity: 'info', message: `Extra toast ${i}` })
      }
      f.documents.update(f.documents.getSnapshot().documents[0].id, { database: 'tempdb' })
    })
    expect(keyEvents).toBe(afterFirstToastEvents)
    expect(renders).toBe(afterFirstToastRenders)

    // Flipping an actual ContextKey (editorWordWrap) fires subscribeKeys once and updates the hook.
    act(() => { f.editorOptions.toggleWordWrap() })
    expect(keyEvents).toBe(afterFirstToastEvents + 1)
    expect(renders).toBeGreaterThan(rendersAfterMount)
    expect(lastToggled).toBe(true)
  })

  it('reuses stable ContextKeys object reference from getState() when store snapshots change without changing any key', () => {
    class Box<T> extends SnapshotStore<T> { set(value: T) { this.publish(value) } }
    const documents = new Box<any>({ documents: [], activeId: '', busy: false })
    const queries = new Box<any>({})
    const connections = new Box<any>([])
    const backend = new Box<any>({ state: { status: 'ready', generation: 1, runtime: 'net' } })
    const editorOptions = new Box<any>({ wordWrap: false, whitespace: false, lineNumbers: true })
    const notifications = new Box<any>({ visible: [{ id: '1' }], history: [] })
    const ctx = new ContextKeyService({ platform: 'win32', documents, queries, connections, backend, editorOptions, notifications })
    cleanups.push(() => ctx.dispose())
    const first = ctx.getState()
    notifications.set({ visible: [{ id: '1' }, { id: '2' }], history: [] })
    expect(ctx.getState()).toBe(first)
  })

  it('refreshes lastKeys across a 0-listener gap so A -> B -> A transitions still notify on re-subscribe', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)

    let firstCount = 0
    const unsub1 = f.context.subscribeKeys(() => { firstCount++ })
    // Baseline A: editorWordWrap = false
    expect(f.context.getState().editorWordWrap).toBe(false)
    unsub1()

    // While 0 keyListeners are registered, transition A -> B (editorWordWrap = true).
    f.editorOptions.toggleWordWrap()
    expect(f.context.getState().editorWordWrap).toBe(true)
    expect(firstCount).toBe(0)

    // Re-subscribe at state B, then transition B -> A (editorWordWrap = false); must notify!
    let secondCount = 0
    const unsub2 = f.context.subscribeKeys(() => { secondCount++ })
    cleanups.push(unsub2)
    f.editorOptions.toggleWordWrap()
    expect(f.context.getState().editorWordWrap).toBe(false)
    expect(secondCount).toBe(1)
  })

  it('keeps targeted command hooks (args !== undefined) reactive when background tab or connection state changes', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const activeConn = connectionInfo('server-active')
    const otherLostConn = connectionInfo('server-already-lost')
    const bgConn = connectionInfo('server-bg')
    f.connections.add(activeConn, connectionOptions)
    f.connections.add(otherLostConn, connectionOptions)
    f.connections.add(bgConn, connectionOptions)
    // Mark one unrelated connection lost up front so `hasLostConnection` is already true in ContextKeys.
    f.connections.disconnected(otherLostConn.id)
    const activeTab = f.documents.create('Active.sql', 'SELECT 1', 'master', activeConn.id)
    f.documents.activate(activeTab.id)

    const serverNode = { id: 1, kind: 'server' as const, connectionId: bgConn.id, lost: false, provider: 'sqlserver' as const }
    let canDisconnectBg = false
    function BgDisconnectProbe() {
      canDisconnectBg = useCommandEnabled('connection.disconnect', { target: { kind: 'explorer', node: serverNode as never } as never })
      return createElement('span', null, String(canDisconnectBg))
    }
    const mounted = mountIn(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(BgDisconnectProbe)
    }))
    expect(canDisconnectBg).toBe(true)
    expect(mounted.host.textContent).toBe('true')

    // Losing the background connection does not change active-tab ContextKeys, yet the targeted hook must update.
    const keysBefore = f.context.getState()
    act(() => { f.connections.disconnected(bgConn.id) })
    expect(f.context.getState()).toBe(keysBefore)
    expect(canDisconnectBg).toBe(false)
    expect(mounted.host.textContent).toBe('false')
  })
})

describe('H41: watchModals direct-root observation avoids DOM churn sweeps', () => {
  it('runs zero document.querySelector sweeps during results-grid DOM churn while still catching direct-root modals', async () => {
    const app = document.createElement('div')
    app.className = 'app'
    const sqlLayer = document.createElement('div')
    sqlLayer.className = 'workspace-layer'
    const grid = document.createElement('div')
    grid.className = 'results-grid rg'
    sqlLayer.append(grid)
    app.append(sqlLayer)
    document.body.append(app)

    const qsSpy = vi.spyOn(document, 'querySelector')
    let opened = 0
    const watch = watchModals(document, () => { opened++ }, { directRoots: [document.body, app, sqlLayer], subtreeRoots: [] })
    cleanups.push(() => watch.dispose())
    qsSpy.mockClear()

    // Heavy grid scroll DOM churn inside .results-grid -> 0 querySelector sweeps.
    for (let i = 0; i < 40; i++) {
      const row = document.createElement('div')
      row.className = 'rg-row'
      grid.append(row)
      await Promise.resolve()
      row.remove()
      await Promise.resolve()
    }
    expect(qsSpy).toHaveBeenCalledTimes(0)
    expect(opened).toBe(0)

    // Mounting a modal under .app fires opened() immediately.
    const backdrop1 = document.createElement('div')
    backdrop1.className = 'modal-backdrop'
    const dialog1 = document.createElement('div')
    dialog1.setAttribute('aria-modal', 'true')
    backdrop1.append(dialog1)
    app.append(backdrop1)
    await vi.waitFor(() => expect(opened).toBe(1))
    backdrop1.remove()
    await Promise.resolve()

    // Mounting a modal portaled to document.body also fires opened().
    const backdrop2 = document.createElement('div')
    backdrop2.className = 'modal-backdrop'
    const dialog2 = document.createElement('div')
    dialog2.setAttribute('aria-modal', 'true')
    backdrop2.append(dialog2)
    document.body.append(backdrop2)
    await vi.waitFor(() => expect(opened).toBe(2))
    backdrop2.remove()
  })

  it('guardModals with directRoots runs zero querySelectorAll sweeps during grid churn and still inerts background panes', async () => {
    const app = document.createElement('div')
    app.className = 'app'
    const sqlLayer = document.createElement('div')
    sqlLayer.className = 'workspace-layer'
    const grid = document.createElement('div')
    grid.className = 'results-grid rg'
    sqlLayer.append(grid)
    const ssisLayer = document.createElement('div')
    ssisLayer.className = 'workspace-layer'
    app.append(sqlLayer, ssisLayer)
    document.body.append(app)

    const guard = guardModals(document, { directRoots: [document.body, app, sqlLayer], subtreeRoots: [] })
    cleanups.push(() => guard.dispose())
    const qsaSpy = vi.spyOn(document, 'querySelectorAll')
    qsaSpy.mockClear()

    // Heavy grid scroll DOM churn inside sqlLayer -> 0 querySelectorAll sweeps.
    for (let i = 0; i < 40; i++) {
      const row = document.createElement('div')
      row.className = 'rg-row'
      grid.append(row)
      await Promise.resolve()
      row.remove()
      await Promise.resolve()
    }
    expect(qsaSpy).toHaveBeenCalledTimes(0)
    expect(sqlLayer.hasAttribute('inert')).toBe(false)

    // Mounting a modal under .app inerts sqlLayer and ssisLayer; setRoots preserves inert state without resetting.
    const backdrop = document.createElement('div')
    backdrop.className = 'modal-backdrop'
    const dialog = document.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    backdrop.append(dialog)
    app.append(backdrop)
    await vi.waitFor(() => expect(sqlLayer.hasAttribute('inert')).toBe(true))
    expect(ssisLayer.hasAttribute('inert')).toBe(true)

    guard.setRoots({ directRoots: [document.body, app, sqlLayer], subtreeRoots: [ssisLayer] })
    expect(sqlLayer.hasAttribute('inert')).toBe(true)

    backdrop.remove()
    await vi.waitFor(() => expect(sqlLayer.hasAttribute('inert')).toBe(false))
    expect(ssisLayer.hasAttribute('inert')).toBe(false)

    // Nested modal inside ssisLayer is caught once ssisLayer is in subtreeRoots.
    const nestedHost = document.createElement('div')
    const nestedDialog = document.createElement('div')
    nestedDialog.setAttribute('aria-modal', 'true')
    nestedHost.append(nestedDialog)
    ssisLayer.append(nestedHost)
    await vi.waitFor(() => expect(sqlLayer.hasAttribute('inert')).toBe(true))
    nestedHost.remove()
    await vi.waitFor(() => expect(sqlLayer.hasAttribute('inert')).toBe(false))
  })
})

describe('H42: CrossEngineEditor secondary editor lifecycle, narrowed selectors & sync layout', () => {
  it('disposes secondary Monaco editor when hidden, skips unrelated store renders, and calls layout() synchronously', () => {
    const f = withThemeStore(workbenchFixture())
    cleanups.push(f.dispose)
    const created: ReturnType<typeof makeFakeEditor>[] = []
    Object.assign(f.monaco.editor, {
      create: vi.fn((container: HTMLElement) => {
        const inst = makeFakeEditor(container, created.length + 1)
        created.push(inst)
        return inst
      }),
      setModelMarkers: vi.fn()
    })

    const c1 = connectionInfo('sql-1')
    const cUnrelated = connectionInfo('sql-unrelated')
    f.connections.add(c1, connectionOptions)
    const tab = f.documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1;',
      bigQuerySql: 'SELECT 2;',
      targets: [{ connectionId: c1.id, provider: 'sqlserver', database: 'master', enabled: true }]
    })
    const primarySlot = { current: null as HTMLDivElement | null }
    let renders = 0
    const onRender = () => { renders++ }

    const view = mountIn(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(Profiler, {
        id: 'cross',
        onRender,
        children: createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot })
      })
    }))
    expect(created).toHaveLength(1)
    expect(created[0].layout).toHaveBeenCalled()

    // Unrelated connection & background document updates must not re-render CrossEngineEditor.
    const rendersBefore = renders
    act(() => {
      f.connections.add(cUnrelated, connectionOptions)
      f.documents.create('Other.sql', 'SELECT 99', 'master')
    })
    expect(renders).toBe(rendersBefore)

    // Hiding the Cross-Engine tab disposes its secondary Monaco editor (0 live secondary editors on hidden tabs).
    view.rerender(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(Profiler, {
        id: 'cross',
        onRender,
        children: createElement(CrossEngineEditor, { tabId: tab.id, visible: false, primarySlotRef: primarySlot })
      })
    }))
    expect(created[0].dispose).toHaveBeenCalledTimes(1)

    // Showing it again mounts a fresh secondary editor cleanly and lays it out synchronously.
    view.rerender(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(Profiler, {
        id: 'cross',
        onRender,
        children: createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot })
      })
    }))
    expect(created).toHaveLength(2)
    expect(created[1].layout).toHaveBeenCalled()
  })

  it('lays the editors out again once a guard strip has taken its height from a slot', () => {
    const f = withThemeStore(workbenchFixture())
    cleanups.push(f.dispose)
    // The guard runs after the first commit, so its strip is absent at the mount's layout and present at the next one.
    // The group's own (primary) editor is the one a tab switch moves in; the secondary is created with the tab.
    const strips = () => document.querySelectorAll('.cross-engine-guard-strip').length
    const stripsAtLayout: number[] = [], stripsAtPrimaryLayout: number[] = []
    Object.assign(f.monaco.editor, {
      create: vi.fn((container: HTMLElement) => {
        const inst = makeFakeEditor(container, 1)
        inst.layout.mockImplementation(() => { stripsAtLayout.push(strips()) })
        return inst
      }),
      setModelMarkers: vi.fn()
    })
    const primary = makeFakeEditor(document.createElement('div'), 2)
    primary.layout.mockImplementation(() => { stripsAtPrimaryLayout.push(strips()) })
    vi.spyOn(f.documents, 'editorOf').mockImplementation((_id, pane) => (pane === 'secondary' ? undefined : primary) as never)
    const c1 = connectionInfo('sql-1')
    f.connections.add(c1, connectionOptions)
    const tab = f.documents.openMultiQuery({
      mode: 'cross',
      sql: 'DELETE FROM dbo.Orders;',
      bigQuerySql: 'SELECT 2;',
      targets: [{ connectionId: c1.id, provider: 'sqlserver', database: 'master', enabled: true }]
    })
    mountIn(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: { current: null as HTMLDivElement | null } })
    }))
    expect(document.querySelectorAll('.cross-engine-guard-strip')).toHaveLength(1)
    expect(stripsAtLayout[0]).toBe(0)
    expect(stripsAtLayout.at(-1)).toBe(1)
    expect(stripsAtPrimaryLayout[0]).toBe(0)
    expect(stripsAtPrimaryLayout.at(-1)).toBe(1)
  })

  it('re-renders CrossEngineEditor when a target connection transitions lifecycle.state (e.g. connected -> disconnecting)', () => {
    const f = withThemeStore(workbenchFixture())
    cleanups.push(f.dispose)
    Object.assign(f.monaco.editor, {
      create: vi.fn((container: HTMLElement) => makeFakeEditor(container, 1)),
      setModelMarkers: vi.fn()
    })

    const targetId = crypto.randomUUID()
    const attempt = f.connections.beginConnect(connectionOptions, 1, targetId)!
    const c1 = { ...connectionInfo(crypto.randomUUID(), 1), targetId }
    expect(f.connections.accept(c1, connectionOptions, targetId, {
      principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' }
    }, attempt).status).toBe('accepted')
    const conn = f.connections.get(c1.id)!
    expect(conn.lifecycle?.state).toBe('connected')
    const tab = f.documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1;',
      bigQuerySql: 'SELECT 2;',
      targets: [{ connectionId: conn.id, targetId, provider: 'sqlserver', database: 'master', enabled: true }]
    })
    const primarySlot = { current: null as HTMLDivElement | null }
    let renders = 0

    const view = mountIn(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(Profiler, {
        id: 'cross-lifecycle',
        onRender: () => { renders++ },
        children: createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot })
      })
    }))
    const rendersBefore = renders
    expect(view.host.querySelector('.cross-engine-chip')?.hasAttribute('data-live')).toBe(true)
    expect(view.host.querySelector('.cross-engine-chip-offline')).toBeNull()

    // Transition lifecycle.state from 'connected' -> 'disconnecting' (conn.lost stays undefined; only lifecycle.state changes).
    act(() => {
      f.connectionTargets.beginDisconnect(targetId, crypto.randomUUID())
    })
    expect(f.connections.get(conn.id)?.lifecycle?.state).toBe('disconnecting')
    expect(f.connections.get(conn.id)?.lost).toBeUndefined()
    expect(renders).toBeGreaterThan(rendersBefore)
    expect(view.host.querySelector('.cross-engine-chip')?.hasAttribute('data-live')).toBe(false)
    expect(view.host.querySelector('.cross-engine-chip-offline')?.textContent).toBe('Disconnected')
  })
})

describe('M31: QueryBar settle runs only when controls/disabled state change', () => {
  it('does not sweep querySelectorAll on selection-only scope updates', async () => {
    const f = withThemeStore(workbenchFixture())
    cleanups.push(f.dispose)
    f.connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = f.documents.create('Q1.sql', 'SELECT 1\nSELECT 2', 'master', 'server-a')
    class TestSelections extends SnapshotStore<ReadonlyMap<string, EditorSelection>> {
      set(lines?: { startLine: number; endLine: number }) { const uri = documentUri(tab.id); this.publish(new Map(lines ? [[uri, { uri, ...lines }]] : [])) }
    }
    const selections = new TestSelections(new Map())
    const view = mountIn(createElement(WorkbenchProvider, {
      workbench: { ...f, editorSelections: selections } as unknown as Workbench,
      children: createElement(QueryBar, { tabId: tab.id })
    }))
    await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve() })
    const bar = view.host.querySelector('.query-bar') as HTMLElement
    expect(bar).toBeTruthy()
    const qsaSpy = vi.spyOn(bar, 'querySelectorAll')

    // Updating editor selection changes QueryBar's scope pill text, NOT its controls or disabled state -> 0 sweeps.
    act(() => {
      selections.set({ startLine: 1, endLine: 1 })
    })
    expect(bar.querySelector('.query-scope')?.textContent).toBe('Line 1')
    act(() => {
      selections.set()
    })
    expect(bar.querySelector('.query-scope')?.textContent).toBe('All')
    expect(qsaSpy).toHaveBeenCalledTimes(0)
  })
})

describe('M32: GoogleSQL incremental document scan & version-keyed model cache', () => {
  it('produces identical tokens, completion, hover, and statement sources after incremental tail edits', () => {
    const prefix = 'SELECT a.id FROM `p.d.t1` AS a WHERE a.msg = \'a;b\'; -- comment;\n'.repeat(20)
    const initial = prefix + 'SELECT o. FROM `p.d.orders` AS o'
    const firstScan = scanGoogleSqlDocument(initial)
    const editAt = prefix.length + 'SELECT o.'.length
    const edited = initial.slice(0, editAt) + 'order_id' + initial.slice(editAt)
    const incremental = updateGoogleSqlDocumentScan(firstScan, edited, editAt)
    const fresh = scanGoogleSqlDocument(edited)

    expect(incremental.tokens).toEqual(fresh.tokens)
    expect(incremental.semicolons).toEqual(fresh.semicolons)
    expect(readGoogleSqlCompletion(edited, editAt + 8, incremental)).toEqual(readGoogleSqlCompletion(edited, editAt + 8))
    expect(readGoogleSqlHover(edited, editAt + 2, incremental)).toEqual(readGoogleSqlHover(edited, editAt + 2))
    expect(readGoogleSqlStatementSources(edited, editAt + 8, incremental)).toEqual(readGoogleSqlStatementSources(edited, editAt + 8))
    expect(extractBigQueryRefreshScopes(edited, 'p', 'd', incremental)).toEqual(extractBigQueryRefreshScopes(edited, 'p', 'd'))
  })

  it('caches scans by (uri, versionId) in IndexCompletionService so repeated ops at the same version avoid re-reading model text', async () => {
    let completionProvider: Monaco.languages.CompletionItemProvider | undefined
    let hoverProvider: Monaco.languages.HoverProvider | undefined
    const monaco = {
      languages: {
        registerCompletionItemProvider: vi.fn((_lang: string, provider: Monaco.languages.CompletionItemProvider) => {
          completionProvider = provider
          return { dispose: () => {} }
        }),
        registerHoverProvider: vi.fn((_lang: string, provider: Monaco.languages.HoverProvider) => {
          hoverProvider = provider
          return { dispose: () => {} }
        }),
        registerSignatureHelpProvider: vi.fn(() => ({ dispose: () => {} })),
        registerDefinitionProvider: vi.fn(() => ({ dispose: () => {} })),
        CompletionItemKind: { Keyword: 17, Field: 4, Struct: 6, Module: 8, Function: 1, Snippet: 27, Variable: 5 },
        CompletionItemInsertTextRule: { InsertAsSnippet: 4 }
      },
      Range: class { constructor(public startLineNumber: number, public startColumn: number, public endLineNumber: number, public endColumn: number) {} }
    }
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const conn = {
      ...connectionInfo('bq-1'),
      providerId: 'bigquery' as const,
      options: { provider: 'bigquery' as const, project: 'my-proj', dataset: 'sales', location: 'US', authentication: 'gcloud' as const }
    }
    f.connections.add(conn, conn.options)
    const tab = f.documents.create('BQ.sql', 'SELECT 1; SELECT o.id FROM `my-proj.sales.orders` AS o', 'sales', conn.id)
    const model = f.documents.getModel(tab.id) as unknown as TestModel
    const service = new IndexCompletionService(monaco as unknown as typeof Monaco, {
      languageLookup: async () => ({ ok: true as const, value: { index: 'ready' as const, answers: [] } })
    }, f.documents, f.connections, { ensureIndex: () => {} })
    cleanups.push(() => service.dispose())

    const scanSpy = vi.spyOn(lexerMod, 'scanGoogleSql')
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) } as Monaco.CancellationToken
    const pos = model.getPositionAt(model.getValue().length - 10) as unknown as Monaco.Position
    scanSpy.mockClear()

    await completionProvider!.provideCompletionItems(model as unknown as Monaco.editor.ITextModel, pos, { triggerKind: 0 } as Monaco.languages.CompletionContext, token)
    await hoverProvider!.provideHover(model as unknown as Monaco.editor.ITextModel, pos, token)
    await completionProvider!.provideCompletionItems(model as unknown as Monaco.editor.ITextModel, pos, { triggerKind: 0 } as Monaco.languages.CompletionContext, token)
    // Only the first call at this versionId lexes the model; subsequent completion & hover calls hit the version scan cache.
    expect(scanSpy).toHaveBeenCalledTimes(1)
  })
})

describe('M34: MenuLayer, SplitSash rAF batching, and ObjectInspectorFrame modHeld scoping', () => {
  it('MenuLayer does not re-measure item bounding rects on pointer hover across items', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const items = Array.from({ length: 5 }, (_, i) => ({
      kind: 'command' as const, key: `k${i}`, id: 'file.new' as const, title: `Item ${i}`, mnemonic: -1, enabled: true
    }))
    mountIn(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(MenuLayer) }))
    act(() => {
      f.menus.controller.openContext(items, { kind: 'point', x: 50, y: 50 }, { keyboard: false, label: 'Test menu' })
    })
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    // Hovering items updates `level.active` without re-measuring every menu item rect.
    act(() => { f.menus.controller.pointerEnterItem(0, 1, { x: 60, y: 70 }) })
    act(() => { f.menus.controller.pointerEnterItem(0, 2, { x: 60, y: 90 }) })
    act(() => { f.menus.controller.pointerEnterItem(0, 3, { x: 60, y: 110 }) })
    expect(rectSpy).toHaveBeenCalledTimes(0)
  })

  it('SplitSash rAF-batches rapid pointermove drag previews within a single frame and cancels pending rAF on pointerup', () => {
    const queued: FrameRequestCallback[] = []
    let nextId = 1
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { queued.push(cb); return nextId++ })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const onDragPreview = vi.fn()
    const onCommit = vi.fn()
    const view = mountIn(createElement(SplitSash, {
      side: 'left', label: 'Resize', value: 300, bounds: { minWidth: 200, maxWidth: 500, defaultWidth: 300, minOtherWidth: 200 },
      onDragPreview, onCommit
    }))
    const sash = view.host.querySelector('.varia-sash') as HTMLElement
    sash.setPointerCapture = vi.fn()

    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 300, bubbles: true }))
      for (let i = 1; i <= 10; i++) {
        sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 300 + i * 5, bubbles: true }))
      }
    })
    // Leading move fired immediately (305); moves 2..10 coalesced behind a single pending rAF.
    expect(onDragPreview).toHaveBeenCalledTimes(1)
    expect(onDragPreview).toHaveBeenLastCalledWith(305)
    expect(queued).toHaveLength(1)

    // Running the animation frame flushes only the latest coalesced width (350).
    act(() => { queued.shift()!(16) })
    expect(onDragPreview).toHaveBeenCalledTimes(2)
    expect(onDragPreview).toHaveBeenLastCalledWith(350)

    // Ending the drag cancels the armed frame, clears preview, and commits 350.
    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1, clientX: 350, bubbles: true }))
    })
    expect(cancelSpy).toHaveBeenCalled()
    expect(onDragPreview).toHaveBeenLastCalledWith(undefined)
    expect(onCommit).toHaveBeenCalledWith(350)
  })

  it('ObjectInspectorFrame ignores global modHeld toggles when unfocused or on peek surface, and reacts when focused', () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    let fullRenders = 0
    let peekRenders = 0
    const tabs = [{ id: 't1', title: 'Overview', layout: 'flow' as const, content: createElement('div', null, 'Body') }]
    const view = mountIn(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement('div', null,
        createElement(Profiler, {
          id: 'full', onRender: () => { fullRenders++ },
          children: createElement(ObjectInspectorFrame, { id: 'full-1', title: 'Orders', surface: 'full', tabs, activeTab: 't1', onSelectTab: () => {} })
        }),
        createElement(Profiler, {
          id: 'peek', onRender: () => { peekRenders++ },
          children: createElement(ObjectInspectorFrame, { id: 'peek-1', title: 'Orders', surface: 'peek', tabs, activeTab: 't1', onSelectTab: () => {} })
        })
      )
    }))
    const baseFull = fullRenders, basePeek = peekRenders
    // Pressing/releasing Ctrl while unfocused triggers 0 renders on both Full and Peek frames.
    act(() => {
      f.inspector.keyDown('Control', false)
      f.inspector.keyUp('Control')
      f.inspector.keyDown('Control', false)
      f.inspector.keyUp('Control')
    })
    expect(fullRenders).toBe(baseFull)
    expect(peekRenders).toBe(basePeek)

    // Focusing inside the Full frame subscribes to modHeld and shows data-mod-held when Ctrl is pressed.
    const tabBtn = view.host.querySelector('[data-document-frame="full-1"] [role="tab"]') as HTMLButtonElement
    act(() => { tabBtn.focus() })
    act(() => { f.inspector.keyDown('Control', false) })
    const fullEl = view.host.querySelector('[data-document-frame="full-1"]') as HTMLElement
    expect(fullEl.hasAttribute('data-mod-held')).toBe(true)
    act(() => { f.inspector.keyUp('Control') })
    expect(fullEl.hasAttribute('data-mod-held')).toBe(false)
  })
})

describe('M47: QueryStatusBar matches multi-target liveState by targetKey before connectionId', () => {
  it('distinguishes two targets sharing the same connectionId via targetKey and never leaks state to an unexecuted sibling target', () => {
    const f = withThemeStore(workbenchFixture())
    cleanups.push(f.dispose)
    f.connections.add(connectionInfo('sql-1'), connectionOptions)
    const tab = f.documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-1', targetId: 'tgt-a', provider: 'sqlserver', database: 'DbA', enabled: true },
        { connectionId: 'sql-1', targetId: 'tgt-b', provider: 'sqlserver', database: 'DbB', enabled: true },
        { connectionId: 'sql-1', targetId: 'tgt-c', provider: 'sqlserver', database: 'DbC', enabled: true }
      ]
    })
    vi.spyOn(f.queries, 'getSnapshot').mockReturnValue({
      [tab.id]: {
        running: { queryId: 'q1', connectionId: 'sql-1', startedAt: 100, multi: true },
        multiTargets: [
          { targetKey: 'tgt-a', connectionId: 'sql-1', provider: 'sqlserver', label: 'Server A', phase: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 1, resultSetCount: 1, elapsedMs: 10, resultSetIds: [0] },
          { targetKey: 'tgt-b', connectionId: 'sql-1', provider: 'sqlserver', label: 'Server A', phase: 'running', batchesCompleted: 0, batchesTotal: 1, rowsAffected: 0, resultSetCount: 0, elapsedMs: 5, resultSetIds: [] }
        ]
      }
    } as never)

    const { host } = mountIn(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: createElement(QueryStatusBar, { tab, variant: 'bar' })
    }))
    // Before M47, all 3 targets matched tgt-a by connectionId -> "Executing on 3 targets (3/3 settled)…"!
    // After M47, tgt-a matches succeeded, tgt-b matches running, and tgt-c has no liveState -> 2 active, 1/2 settled!
    expect(host.textContent).toContain('Executing on 2 targets (1/2 settled)…')
  })
})
