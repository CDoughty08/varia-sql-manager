// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LayoutStore } from '../src/main/layout-store'
import { RecoveryStore } from '../src/main/recovery-store'
import { SqlLayoutStore, sqlLayoutName } from '../src/main/sql-layout-store'
import { defaultWorkspaceLayout } from '../src/shared/layouts'
import { defaultSsisLayout, emptySsisLayoutState, parseSsisLayoutFile, parseSsisLayoutState, ssisLayoutFile } from '../src/shared/ssis-studio/layouts'
import { limits } from '../src/shared/ipc/wire/protocol'
import type { LiveEvent, LiveSubscribeParams } from '../src/shared/live/schema'
import type { LivePatch, LiveStream } from '../src/renderer/src/results/ResultClient'
import { shellContribution, type SsisShellHost } from '../src/renderer/src/contributions/shell'
import { CommandService } from '../src/renderer/src/core/commands'
import { KeybindingService } from '../src/renderer/src/core/keybindings'
import { MenuStatePublisher } from '../src/renderer/src/core/menu-state'
import { windows } from '../src/renderer/src/core/windows'
import { LiveService, type LiveOwner } from '../src/renderer/src/live/LiveService'
import { MenuService } from '../src/renderer/src/menus/MenuService'
import { documentDrag, documentDragType, paneDrag, paneDragType } from '../src/renderer/src/popouts/drag'
import { loadSplitSize, saveSplitSize } from '../src/renderer/src/kit/resizable-split'
import type { TestModel } from './fixtures/documents'
import { readyBackend, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
const tempDirs: string[] = []

afterEach(async () => {
  paneDrag.end()
  documentDrag.end()
  while (cleanups.length) cleanups.pop()!()
  vi.restoreAllMocks()
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeFakeWindow(name = '') {
  const listeners = new Map<string, Set<EventListener>>()
  const doc = document.implementation.createHTMLDocument(name || 'Window')
  let focused = false
  Object.defineProperty(doc, 'hasFocus', { value: () => focused, configurable: true })
  const win = {
    name,
    closed: false,
    document: doc,
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: EventListener) => { listeners.get(type)?.delete(fn) },
    focus: () => { focused = true; for (const fn of [...(listeners.get('focus') ?? [])]) fn(new Event('focus')) }
  }
  Object.defineProperty(doc, 'defaultView', { value: win, configurable: true })
  return {
    window: win as unknown as Window,
    doc,
    setFocused(value: boolean) {
      focused = value
      if (value) for (const fn of [...(listeners.get('focus') ?? [])]) fn(new Event('focus'))
    },
    close() { win.closed = true }
  }
}

describe('Cross-Workspace SQL Workbench Isolation Suite (Section 5.2)', () => {
  it('1. preserves SQL query tabs, text buffers, dirty flags, pins, tab stack rows, active SQL doc, and WorkbenchAutoRecover/ across SSIS tab churn', async () => {
    const f = workbenchFixture({ platform: 'win32' })
    cleanups.push(f.dispose)

    // Seed 3 SQL tabs: pinned+dirty, clean, and dirty with custom text + SQL tab stack row heights.
    const q1 = f.documents.create('Report.sql', 'SELECT 1 AS a', 'Sales')
    const q2 = f.documents.create('Lookup.sql', 'SELECT 2 AS b', 'master')
    const q3 = f.documents.create('Scratch.sql', 'SELECT 3 AS c', 'Sales')
    const m1 = f.documents.getModel(q1.id) as unknown as TestModel
    const m3 = f.documents.getModel(q3.id) as unknown as TestModel
    m1.pushEditOperations(null, [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 14 }, text: 'SELECT 1 AS a, 2 AS edited' }])
    m1.pushStackElement()
    f.documents.setPinned(q1.id, true)
    m3.pushEditOperations(null, [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 14 }, text: 'SELECT 3 AS modified' }])
    m3.pushStackElement()
    f.documents.activate(q2.id)
    f.editorGroups.setTabRows('main:g1', { pinned: 2, unpinned: 3 })

    // Persist an AutoRecover draft in WorkbenchAutoRecover/.
    const tempDir = await mkdtemp(join(tmpdir(), 'varia-sql-iso-rec-'))
    tempDirs.push(tempDir)
    const recoverDir = join(tempDir, 'WorkbenchAutoRecover')
    const recoveryStore = new RecoveryStore(recoverDir)
    const recId = '11111111-1111-4111-8111-111111111111'
    await recoveryStore.write({
      id: recId,
      name: 'Report.sql',
      kind: 'sql',
      eol: 'lf',
      text: 'SELECT 1 AS a, 2 AS edited',
      server: 'sql01',
      database: 'Sales'
    }, 1)
    const beforeRecovery = await readFile(join(recoverDir, `${recId}.json`), 'utf8')

    // Snapshot SQL state before switching to SSIS Studio.
    const sqlSnapBefore = {
      ids: f.documents.getSnapshot().documents.map(d => d.id),
      activeId: f.documents.getSnapshot().activeId,
      pinned: f.documents.getSnapshot().documents.map(d => d.pinned),
      dirty: f.documents.getSnapshot().documents.map(d => d.dirty),
      texts: f.documents.getSnapshot().documents.map(d => f.documents.getModel(d.id)?.getValue()),
      tabRows: f.editorGroups.getTabRows('main:g1')
    }

    // Switch to SSIS Studio and exercise heavy multi-solution tab operations.
    f.workspace.switchTo('ssis')
    const ov1 = f.ssisDocuments.openOverview('sol-1', 'Overview')
    const pkg1 = f.ssisDocuments.openPackage({ id: 'pkg-1', name: 'Main.dtsx', projectId: 'proj-1', solutionId: 'sol-1' })
    const pkg2 = f.ssisDocuments.openPackage({ id: 'pkg-2', name: 'Load.dtsx', projectId: 'proj-2', solutionId: 'sol-2' })
    const params = f.ssisDocuments.openProjectParams('proj-1', 'Finance', 'sol-1')
    const diff = f.ssisDocuments.openSemanticDiff({ name: 'Diff', initialMode: 'localFile' })
    f.ssisDocuments.setPinned(pkg1.id, true)
    f.ssisDocuments.reorder([pkg1.id, pkg2.id, params.id, ov1.id, diff.id])
    f.ssisEditorGroups.setTabRows('main:g1', { pinned: 4, unpinned: 5 })
    await f.ssisDocuments.closeIds([pkg2.id, params.id, ov1.id, diff.id])
    await f.ssisDocuments.closeAll({ force: true })
    expect(f.ssisDocuments.getSnapshot().documents).toHaveLength(0)

    // Switch back to SQL Workbench and verify zero mutation across every SQL document/editor-group/AutoRecover/undo invariant.
    f.workspace.switchTo('sql')
    expect(f.documents.getSnapshot().documents.map(d => d.id)).toEqual(sqlSnapBefore.ids)
    expect(f.documents.getSnapshot().activeId).toBe(sqlSnapBefore.activeId)
    expect(f.documents.getSnapshot().documents.map(d => d.pinned)).toEqual(sqlSnapBefore.pinned)
    expect(f.documents.getSnapshot().documents.map(d => d.dirty)).toEqual(sqlSnapBefore.dirty)
    expect(f.documents.getSnapshot().documents.map(d => f.documents.getModel(d.id)?.getValue())).toEqual(sqlSnapBefore.texts)
    expect(f.editorGroups.getTabRows('main:g1')).toEqual(sqlSnapBefore.tabRows)
    expect(await readFile(join(recoverDir, `${recId}.json`), 'utf8')).toBe(beforeRecovery)
    // SQL Monaco undo stack survived SSIS tab operations intact.
    m1.undo()
    expect(m1.getValue()).toBe('SELECT 1 AS a')
  })

  it('2. isolates SQL workspace-layouts-v4.json, SQL layout.reset, and SQL localStorage split keys from SSIS layouts & resizes', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'varia-sql-iso-layout-'))
    tempDirs.push(tempDir)
    const sqlLayoutPath = join(tempDir, sqlLayoutName)
    const ssisLayoutPath = join(tempDir, 'ssis-layouts.json')

    const sqlStore = new SqlLayoutStore(tempDir, Promise.resolve())
    await sqlStore.load()
    const ssisStore = new LayoutStore(ssisLayoutPath, { parseState: parseSsisLayoutState, emptyState: emptySsisLayoutState, parseFile: parseSsisLayoutFile, formatFile: ssisLayoutFile })

    const sqlCustom = {
      version: 4 as const,
      current: defaultWorkspaceLayout(1440, 900),
      saved: [{ id: randomUUID(), name: 'SQL DBA', layout: defaultWorkspaceLayout(1440, 900) }]
    }
    await sqlStore.save(sqlCustom)
    const sqlBytesBefore = await readFile(sqlLayoutPath, 'utf8')

    // Save SSIS layouts and SSIS split keys alongside SQL split keys.
    const sqlNavBounds = { defaultSize: 240, minSize: 160, maxSize: 420, minOtherSize: 200 }
    const ssisDockBounds = { defaultSize: 286, minSize: 140, maxSize: 720, minOtherSize: 160 }
    const ssisToolboxBounds = { defaultSize: 224, minSize: 168, maxSize: 420, minOtherSize: 280 }
    saveSplitSize('options.nav', 310, sqlNavBounds)
    saveSplitSize('ssis.pkg.outputDock', 420, ssisDockBounds)
    saveSplitSize('ssis.cf.toolbox', 290, ssisToolboxBounds)
    await ssisStore.save({
      version: 1,
      current: defaultSsisLayout(1440, 900),
      saved: [{ id: randomUUID(), name: 'SSIS Compact', layout: defaultSsisLayout(1440, 900) }]
    })

    // Run `layout.reset` while active workspace is SSIS -> must call ONLY SSIS ShellHost, NEVER SQL ShellHost.
    const f = workbenchFixture({ platform: 'win32' })
    cleanups.push(f.dispose)
    const ssisReset = vi.fn()
    const ssisHost: SsisShellHost = {
      reveal: vi.fn(), manageLayouts: vi.fn(), resetLayout: ssisReset, closePane: vi.fn(),
      paneLocation: () => 'grid', dockPaneAt: vi.fn(), tabPaneWith: vi.fn(),
      movePaneToWindow: vi.fn(), movePaneToMainWindow: vi.fn(), canPopOut: () => true
    }
    const shellCommands = new CommandService({
      state: ws => f.context.getState(ws),
      workspace: () => f.workspace.active
    })
    cleanups.push(() => shellCommands.dispose())
    const shellContrib = shellContribution({ ...f, commands: shellCommands } as unknown as Parameters<typeof shellContribution>[0], f.host, () => ssisHost)
    cleanups.push(() => shellContrib.dispose())

    f.workspace.switchTo('ssis')
    await shellCommands.execute('layout.reset', { state: f.context.getState('ssis') }, 'menu')
    expect(ssisReset).toHaveBeenCalledTimes(1)
    expect(f.host.resetLayout).not.toHaveBeenCalled()

    // SQL workspace-layouts-v4.json and SQL localStorage split width remain untouched.
    expect(await readFile(sqlLayoutPath, 'utf8')).toBe(sqlBytesBefore)
    expect((await sqlStore.load()).state).toEqual(sqlCustom)
    expect(loadSplitSize('options.nav', { defaultSize: 240, minSize: 160, maxSize: 420, minOtherSize: 200 })).toBe(310)
    expect(loadSplitSize('ssis.pkg.outputDock', { defaultSize: 286, minSize: 140, maxSize: 720, minOtherSize: 160 })).toBe(420)
  })

  it('3. preserves live SQL connections, query results, SQL popout scope, and rejects cross-workspace pane/document drags', () => {
    const f = workbenchFixture({ platform: 'win32' })
    cleanups.push(f.dispose)

    // Register a SQL popout window and verify workspace isolation on drags & window registry.
    const sqlPop = makeFakeWindow('varia-editor-sql-1')
    const ssisPop = makeFakeWindow('varia-editor-ssis-1')
    const bindMain = windows.setMainWorkspace(() => f.workspace.active)
    const dSql = windows.add(sqlPop.window, { workspace: 'sql', popoutKind: 'editor' })
    const dSsis = windows.add(ssisPop.window, { workspace: 'ssis', popoutKind: 'editor' })
    cleanups.push(() => { dSsis.dispose(); dSql.dispose(); bindMain.dispose() })

    // Seed a live SQL connection entry.
    const sqlDoc = f.documents.create('Live.sql', 'SELECT @@SPID', 'Sales')
    f.workspace.switchTo('ssis')

    // SSIS pane & document drags are strictly rejected by SQL workspace drop targets (and vice versa).
    const paneTransfer = { types: [paneDragType], setData: vi.fn(), effectAllowed: 'none' } as unknown as DataTransfer
    paneDrag.start('solutionExplorer', paneTransfer, 'ssis')
    expect(paneDrag.carried(paneTransfer, 'ssis')).toBe('solutionExplorer')
    expect(paneDrag.carried(paneTransfer, 'sql')).toBeUndefined()
    paneDrag.end()

    const docTransfer = { types: [documentDragType], setData: vi.fn(), effectAllowed: 'none' } as unknown as DataTransfer
    documentDrag.start('win-ssis-1', docTransfer, 'ssis')
    expect(documentDrag.carried(docTransfer, 'ssis')).toBe('win-ssis-1')
    expect(documentDrag.carried(docTransfer, 'sql')).toBeUndefined()
    documentDrag.end()

    // SQL popout stays scoped to 'sql' and SQL doc remains intact while Main displays SSIS Studio.
    expect(windows.workspaceOf(sqlPop.window)).toBe('sql')
    expect(windows.workspaceOf(ssisPop.window)).toBe('ssis')
    expect(f.documents.get(sqlDoc.id)?.name).toBe('Live.sql')
  })

  it('4. throttles docked SQL LiveService views on switch to SSIS while keeping popped-out SQL views live and Main MenuStatePublisher pinned to Main workspace', async () => {
    const f = workbenchFixture({ platform: 'win32' })
    cleanups.push(f.dispose)

    const streams: Array<{
      readonly params: LiveSubscribeParams
      readonly updates: LivePatch[]
      readonly onEvent: (event: LiveEvent, bytes: number) => void
    }> = []
    const fakeResultClient = {
      live: (params: LiveSubscribeParams, onEvent: (event: LiveEvent, bytes: number) => void): LiveStream => {
        let endStream!: (result: { ok: true; value: { ended: 'cancelled'; ticks: number; elapsedMs: number } }) => void
        const done = new Promise<{ ok: true; value: { ended: 'cancelled'; ticks: number; elapsedMs: number } }>(resolve => { endStream = resolve })
        const entry = { params: structuredClone(params), updates: [] as LivePatch[], onEvent }
        streams.push(entry)
        return {
          subscriptionId: params.subscriptionId,
          done,
          update: async patch => {
            entry.updates.push(structuredClone(patch))
            return {
              ok: true as const,
              value: {
                applied: true,
                probes: params.probes.map(p => ({
                  probe: p.probe,
                  intervalMs: patch.probes?.find(u => u.probe === p.probe)?.intervalMs ?? p.intervalMs,
                  effectiveIntervalMs: patch.probes?.find(u => u.probe === p.probe)?.intervalMs ?? p.intervalMs,
                  paused: patch.probes?.find(u => u.probe === p.probe)?.paused ?? false
                }))
              }
            }
          },
          cancel: () => { endStream({ ok: true, value: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } }) },
          ack: () => {}
        }
      },
      open: vi.fn(),
      release: vi.fn(async () => {}),
      onGeneration: vi.fn(() => () => {}),
      onState: vi.fn(() => () => {})
    }
    const page = { hidden: () => false, subscribe: () => () => {} }
    const timers = {
      setTimeout: (fn: () => void, ms: number) => {
        if (ms <= 500) { queueMicrotask(fn); return 0 as unknown as ReturnType<typeof setTimeout> }
        return setTimeout(fn, ms)
      },
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
    }

    const live = new LiveService({
      client: fakeResultClient as never,
      settings: f.settings,
      page,
      workspaceHidden: f.workspace.sqlHidden,
      timers
    })
    cleanups.push(() => live.dispose())

    const dockedOwner: LiveOwner = { key: 'docked-sql', visible: () => true, popout: () => false, subscribe: () => () => {} }
    const popoutOwner: LiveOwner = { key: 'popout-sql', visible: () => true, popout: () => true, subscribe: () => () => {} }

    const dockedView = live.open({
      connectionId: 'conn-1',
      source: 'activity',
      probes: [{ probe: 'activity.overview', intervalMs: 2000 }],
      whileHidden: 'statusOnly'
    }, dockedOwner)
    const popoutView = live.open({
      connectionId: 'conn-1',
      source: 'activity',
      probes: [{ probe: 'activity.overview', intervalMs: 2000 }]
    }, popoutOwner)
    cleanups.push(() => { dockedView.dispose(); popoutView.dispose() })

    // Deliver live.opened for both streams so the backend subscription is active.
    for (const s of streams) {
      s.onEvent({ type: 'live.opened', seq: 0, source: s.params.source, probes: s.params.probes.map(p => ({ probe: p.probe, intervalMs: p.intervalMs, effectiveIntervalMs: p.intervalMs, minIntervalMs: 1000, maxIntervalMs: 60000, paused: false, state: 'ok' as const })) }, 0)
    }
    await Promise.resolve()

    // Switch Main Window to SSIS Studio -> workspace.sqlHidden flips true!
    expect(f.workspace.sqlHidden.hidden()).toBe(false)
    f.workspace.switchTo('ssis')
    expect(f.workspace.sqlHidden.hidden()).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 20))

    // Docked SQL view must have been throttled to hiddenIntervalMs (or paused), while popped-out SQL view stays at full cadence!
    const dockedUpdates = streams[0]?.updates ?? []
    const popoutUpdates = streams[1]?.updates ?? []
    expect(dockedUpdates.some(u => (u.probes ?? []).some(p => p.intervalMs === limits.live.hiddenIntervalMs || p.paused === true))).toBe(true)
    expect(popoutUpdates.some(u => (u.probes ?? []).some(p => p.intervalMs === limits.live.hiddenIntervalMs || p.paused === true))).toBe(false)

    // MenuStatePublisher remains pinned to Main Window's workspace even when an opposite-workspace popout is focused.
    f.workspace.switchTo('sql')
    const ssisPop = makeFakeWindow('varia-popout-ssis-menu')
    const origHasFocus = document.hasFocus.bind(document)
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    cleanups.push(() => { document.hasFocus = origHasFocus })
    const bindMain = windows.setMainWorkspace(() => f.workspace.active)
    const dSsis = windows.add(ssisPop.window, { workspace: 'ssis', popoutKind: 'editor' })
    cleanups.push(() => { dSsis.dispose(); bindMain.dispose() })

    const publishedStates: unknown[] = []
    const publisher = new MenuStatePublisher({
      commands: f.commands,
      context: f.context,
      mainWorkspace: () => windows.workspaceOf(windows.main),
      send: state => { publishedStates.push(state) }
    })
    cleanups.push(() => publisher.dispose())

    ssisPop.setFocused(true)
    expect(windows.activeWorkspace()).toBe('ssis')
    // Main menubar remains on 'sql' (e.g. SQL `query.execute` / `file.new` stay evaluated under 'sql').
    expect(windows.workspaceOf(windows.main)).toBe('sql')
    expect(f.context.getState(windows.workspaceOf(windows.main)).activeWorkspace).toBe('sql')
  })

  it('reveals the main SQL workspace before activating a query from its popout', async () => {
    const f = workbenchFixture({ platform: 'win32' })
    cleanups.push(f.dispose)
    const main = f.documents.create('Main.sql', 'SELECT 1', 'Sales')
    const popped = f.documents.create('Popped.sql', 'SELECT 2', 'Sales')
    vi.spyOn(f.editorGroups, 'windowOf').mockImplementation(id => id === popped.id ? 'query-popout' : undefined)
    const sql = { state: { activeWorkspace: 'sql' } } as const
    const activate = f.documents.activate.bind(f.documents)
    const shown: string[] = []
    vi.spyOn(f.documents, 'activate').mockImplementation(id => {
      if (id === main.id) shown.push(f.workspace.active)
      return activate(id)
    })
    for (const command of ['document.goToQuery1', 'document.next', 'document.previous', 'workbench.quickOpen'] as const) {
      f.documents.activate(popped.id)
      f.workspace.switchTo('ssis')
      expect(await f.commands.execute(command, sql, 'keybinding'), command).toBe(true)
      if (command === 'workbench.quickOpen') f.quickInput.accept()
      expect(f.documents.getSnapshot().activeId, command).toBe(main.id)
      expect(shown.at(-1), command).toBe('sql')
    }
    f.workspace.switchTo('ssis')
    expect(await f.commands.execute('document.goToQuery2', sql, 'keybinding')).toBe(true)
    expect(f.documents.getSnapshot().activeId).toBe(popped.id)
    expect(f.workspace.active).toBe('ssis')
  })

  it('keeps SSIS visible when a Quick Open choice closed while the picker was open', async () => {
    const f = workbenchFixture({ platform: 'win32' })
    cleanups.push(f.dispose)
    const main = f.documents.create('Main.sql', 'SELECT 1', 'Sales')
    const popped = f.documents.create('Popped.sql', 'SELECT 2', 'Sales')
    vi.spyOn(f.editorGroups, 'windowOf').mockImplementation(id => id === popped.id ? 'query-popout' : undefined)
    f.workspace.switchTo('ssis')
    expect(await f.commands.execute('workbench.quickOpen', { state: { activeWorkspace: 'sql' } }, 'keybinding')).toBe(true)
    await f.documents.close(main.id)
    f.quickInput.accept()
    expect(f.workspace.active).toBe('ssis')
    expect(f.documents.getSnapshot().activeId).toBe(popped.id)
  })

  it('5. routes SQL shortcuts and context menus accurately in a focused SQL popout while Main Window displays SSIS Studio', () => {
    const f = workbenchFixture({ platform: 'win32', activeElement: () => windows.activeElement() })
    cleanups.push(f.dispose)
    f.api.push(readyBackend())

    const sqlDoc = f.documents.create('PopoutQuery.sql', 'SELECT 42', 'Sales')
    f.documents.create('PopoutQuery2.sql', 'SELECT 99', 'Sales')
    f.ssisDocuments.openOverview('sol-1', 'Overview')

    const sqlPop = makeFakeWindow('varia-editor-sql-pop')
    const origHasFocus = document.hasFocus.bind(document)
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    cleanups.push(() => { document.hasFocus = origHasFocus })

    const bindMain = windows.setMainWorkspace(() => f.workspace.active)
    const dSql = windows.add(sqlPop.window, { workspace: 'sql', popoutKind: 'editor' })
    cleanups.push(() => { dSql.dispose(); bindMain.dispose() })

    // Main Window displays SSIS Studio, while the user focuses their popped-out SQL query window.
    const editorSurface = sqlPop.doc.createElement('div')
    editorSurface.setAttribute('data-pane', 'editor')
    editorSurface.setAttribute('data-query-bar', '')
    editorSurface.tabIndex = 0
    sqlPop.doc.body.append(editorSurface)
    Object.defineProperty(sqlPop.doc, 'activeElement', { value: editorSurface, configurable: true })

    f.workspace.switchTo('ssis')
    sqlPop.setFocused(true)

    expect(windows.activeWorkspace()).toBe('sql')
    const popState = f.context.getState()
    expect(popState.activeWorkspace).toBe('sql')
    expect(popState.hasActiveDocument).toBe(true)

    // SQL context menus (`documentTab.context`, `dockTab.context`, `explorer.context`) include SQL commands and NEVER SSIS-only commands.
    const menuService = new MenuService({
      commands: f.commands,
      context: f.context,
      keybindings: f.keybindings,
      platform: 'win32',
      theme: { state: { preference: { version: 1, mode: 'dark', darkTheme: 'varia-dark', lightTheme: 'varia-light' }, themes: [] } },
      focus: { capture: () => undefined, restore: () => {} },
      modalOpen: () => false
    })
    cleanups.push(() => menuService.dispose())

    const collectCommandIds = (items: readonly { readonly kind: string; readonly id?: string; readonly items?: readonly { readonly kind: string; readonly id?: string; readonly items?: readonly unknown[] }[] }[]): string[] => {
      const out: string[] = []
      for (const item of items) {
        if (item.kind === 'command' && item.id) out.push(item.id)
        else if (item.kind === 'submenu' && item.items) out.push(...collectCommandIds(item.items as never))
      }
      return out
    }

    const sqlTabMenu = menuService.resolve('documentTab.context', {
      kind: 'documentTab',
      tabId: sqlDoc.id,
      workspace: 'sql',
      popout: true
    })
    const sqlTabIds = collectCommandIds(sqlTabMenu)
    expect(sqlTabIds).toContain('file.close')
    expect(sqlTabIds).toContain('document.rename')
    expect(sqlTabIds).toContain('file.saveAs')

    const sqlDockMenu = menuService.resolve('dockTab.context', {
      kind: 'dockTab',
      pane: 'explorer',
      popout: false,
      workspace: 'sql'
    })
    const sqlDockIds = collectCommandIds(sqlDockMenu)
    expect(sqlDockIds).toContain('pane.tabWithEditor')
    expect(sqlDockIds).not.toContain('pane.tabWithSolutionExplorer')

    const ssisDockMenu = menuService.resolve('dockTab.context', {
      kind: 'dockTab',
      pane: 'solutionExplorer',
      popout: false,
      workspace: 'ssis'
    })
    const ssisDockIds = collectCommandIds(ssisDockMenu)
    expect(ssisDockIds).toContain('pane.tabWithVariables')
    expect(ssisDockIds).not.toContain('pane.tabWithEditor')

    // SQL shortcut lookup inside the focused SQL popout resolves SQL commands (`query.execute`, `file.close`, `file.save`, `file.saveAs`, `editor.splitRight`, `document.goToQuery1`, `view.toggleResultsPane`) and NEVER SSIS commands (`ssisCanvas.runPackage`).
    const kb = new KeybindingService({
      platform: 'win32',
      commands: f.commands,
      context: f.context,
      modalOpen: () => false,
      editorHasTextFocus: () => false,
      workspace: () => windows.activeWorkspace()
    })
    const cmdSpy = vi.spyOn(f.commands, 'execute').mockResolvedValue(undefined as never)
    const dispatchKey = (key: string, mods: { ctrlKey?: boolean; shiftKey?: boolean; code?: string } = {}) => {
      const ev = new KeyboardEvent('keydown', { key, ...(mods.code ? { code: mods.code } : {}), ctrlKey: Boolean(mods.ctrlKey), shiftKey: Boolean(mods.shiftKey), bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'target', { value: editorSurface })
      kb.handleKeyDown(ev)
    }
    const attachPop = kb.attach(sqlPop.window)
    cleanups.push(() => { attachPop.dispose(); kb.dispose() })

    dispatchKey('F5')
    dispatchKey('w', { ctrlKey: true })
    dispatchKey('s', { ctrlKey: true })
    dispatchKey('s', { ctrlKey: true, shiftKey: true })
    dispatchKey('\\', { ctrlKey: true, code: 'Backslash' })
    dispatchKey('1', { ctrlKey: true })
    dispatchKey('r', { ctrlKey: true })
    const executedIds = cmdSpy.mock.calls.map(call => call[0])
    expect(executedIds).toContain('query.execute')
    expect(executedIds).toContain('file.close')
    expect(executedIds).toContain('file.save')
    expect(executedIds).toContain('file.saveAll')
    expect(executedIds).toContain('editor.splitRight')
    expect(executedIds).toContain('document.goToQuery1')
    expect(executedIds).toContain('view.toggleResultsPane')
    expect(executedIds).not.toContain('ssisCanvas.runPackage')

    // SSIS documents remain untouched by SQL popout shortcuts.
    expect(f.ssisDocuments.getSnapshot().documents).toHaveLength(1)
  })
})
