// @vitest-environment happy-dom
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LayoutStore } from '../src/main/layout-store'
import { WindowStateTracker, type SavedWindowState, type TrackedWindow } from '../src/main/window-state'
import { emptySsisLayoutState, parseSsisLayoutFile, parseSsisLayoutState, ssisLayoutFile } from '../src/shared/ssis-studio/layouts'
import { WindowRegistry } from '../src/renderer/src/core/windows'
import { SaveToTableService } from '../src/renderer/src/bigquery/SaveToTableService'
import { JobDiffService } from '../src/renderer/src/agent/JobDiffService'
import { NewDatabaseService } from '../src/renderer/src/new-database/NewDatabaseService'
import { QueryStoreService } from '../src/renderer/src/query-store/QueryStoreService'
import PopoutFrame from '../src/renderer/src/popouts/PopoutFrame'
import { EditorPopoutCoordinator } from '../src/renderer/src/editor-groups/EditorPopoutCoordinator'
import { TimeTravelDialogContent } from '../src/renderer/src/bigquery/TimeTravelDialog'
import RestoreDatabase from '../src/renderer/src/restore/RestoreDatabase'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { commandCatalog } from '../src/shared/commands/catalog'
import { contextKeys } from '../src/shared/commands/context-keys'
import { workbenchFixture } from './fixtures/workbench'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'varia-ui133-final-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()!()
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
})

describe('UI-558 (#1786): LayoutStore unreadable protection, Wayland WindowStateTracker, and refuseReadOnly abort', () => {
  it('LayoutStore marks unreadable file without quarantining or overwriting it even after the read error clears', async () => {
    const dir = await makeTempDir()
    const path = join(dir, 'ssis-layouts.json')
    // A directory at the target file path triggers a non-ENOENT read failure (not a JSON syntax error).
    await mkdir(path)

    const store = new LayoutStore(path, {
      emptyState: emptySsisLayoutState,
      parseState: parseSsisLayoutState,
      parseFile: parseSsisLayoutFile,
      formatFile: ssisLayoutFile
    })
    await expect(store.load()).rejects.toThrow(/regular file/)
    expect(await readdir(dir)).toEqual(['ssis-layouts.json'])
    // Even if the path later becomes writable, save() must stay blocked for the session so unreadable data is never overwritten.
    await rm(path, { recursive: true })
    await expect(store.save(emptySsisLayoutState())).rejects.toThrow(/cannot be saved/)
    expect(await readdir(dir)).toEqual([])
  })

  it('WindowStateTracker preserves saved x/y on Wayland (canPosition: false) while still saving updated size', async () => {
    const saved: SavedWindowState[] = []
    const initial: SavedWindowState = { x: 240, y: 120, width: 1440, height: 900, maximized: false }
    const tracker = new WindowStateTracker({
      platform: 'linux',
      canPosition: false,
      delayMs: 0,
      save: async state => { saved.push(state) }
    }, initial)

    const listeners = new Map<string, Array<() => void>>()
    const bounds = { x: 0, y: 0, width: 1680, height: 1020 }
    const win: TrackedWindow = {
      getBounds: () => bounds,
      getNormalBounds: () => bounds,
      isMaximized: () => false,
      isMinimized: () => false,
      isFullScreen: () => false,
      isDestroyed: () => false,
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
      }
    }

    tracker.track(win)
    for (const fn of listeners.get('resize') ?? []) fn()
    for (const fn of listeners.get('close') ?? []) fn()
    await tracker.flush()

    expect(saved.at(-1)).toEqual({ x: 240, y: 120, width: 1680, height: 1020, maximized: false })
  })

  it('QueryService.refuseReadOnly() aborts an active gated AbortController before deleting it', () => {
    const wb = workbenchFixture()
    cleanups.push(wb.dispose)

    const doc = wb.documents.newQuery('DELETE FROM dbo.Orders;')
    const stop = new AbortController()
    const internal = wb.queries as unknown as {
      gated: Map<string, { queryId: string; stop: AbortController; before: () => void }>
      update: (id: string, patch: unknown) => void
    }
    internal.update(doc.id, { running: { queryId: 'gate-1', startedAt: Date.now(), canceling: false } })
    internal.gated.set(doc.id, { queryId: 'gate-1', stop, before: () => {} })

    wb.queries.refuseReadOnly(doc.id, [{ line: 1, message: 'Write statement blocked in read-only mode.' }])
    expect(stop.signal.aborted).toBe(true)
    expect(internal.gated.has(doc.id)).toBe(false)
  })
})

describe('UI-566 (#1794): Disconnect guards, QueryStoreService.comparePlans concurrency, NewDatabaseService.choosePath, and JobDiffService.swapSides', () => {
  it('SaveToTableService closes open dialog on connection disconnect and refuses executeCopy when disconnected', async () => {
    let connected = true
    const listeners = new Set<() => void>()
    const copySpy = vi.fn(async () => ({
      ok: true as const,
      value: { jobId: 'job-1', elapsedMs: 10, destination: { project: 'p', dataset: 'd', table: 't' }, writeDisposition: 'WRITE_EMPTY' as const }
    }))
    const notifySpy = vi.fn()

    const service = new SaveToTableService({
      api: { bigQueryCopyToTable: copySpy },
      notifications: { notify: notifySpy },
      connections: {
        get: id => (id === 'bq-1' && connected ? ({ id: 'bq-1', lost: false } as never) : undefined),
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } }
      }
    })
    cleanups.push(() => service.dispose())

    const req = { connectionId: 'bq-1', defaultProject: 'p', sourceLabel: 'Result 1' }
    service.open(req)
    expect(service.getSnapshot().request).toEqual(req)

    // Connection drops -> open dialog closes automatically.
    connected = false
    for (const l of listeners) l()
    expect(service.getSnapshot().request).toBeUndefined()

    // Direct executeCopy while disconnected fails cleanly without calling IPC.
    const res = await service.executeCopy(req, { project: 'p', dataset: 'd', table: 't' }, 'WRITE_EMPTY')
    expect(res.ok).toBe(false)
    expect(copySpy).not.toHaveBeenCalled()
    expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }))
  })

  it('NewDatabaseService.choosePath() aborts applying path if document becomes non-editable or disconnects while picker is open', async () => {
    let resolvePick!: (value: string | undefined) => void
    const pickPromise = new Promise<string | undefined>(resolve => { resolvePick = resolve })
    const wb = workbenchFixture()
    cleanups.push(wb.dispose)
    wb.connections.add({ id: 'c1', server: 'SRV', database: 'master', serverVersion: '16.0', providerId: 'sqlserver', authentication: 'sql', connectedAt: Date.now() } as never, { server: 'SRV', database: 'master', authentication: 'sql' } as never)

    const doc = wb.documents.openCustom('newDatabase', 'New Database', 'c1', 'master')
    const svc = new NewDatabaseService({
      api: {
        actionsScript: vi.fn(),
        actionsExecute: vi.fn(),
        cancel: vi.fn(),
        objectProperties: vi.fn()
      } as never,
      documents: {
        get: (id: string) => wb.documents.get(id),
        getSnapshot: () => wb.documents.getSnapshot(),
        subscribe: (fn: () => void) => wb.documents.subscribe(fn),
        openCustom: (...args: Parameters<typeof wb.documents.openCustom>) => wb.documents.openCustom(...args),
        registerProvider: () => ({ dispose: () => {} })
      } as never,
      connections: wb.connections,
      files: wb.files,
      explorer: wb.explorer,
      serverFiles: { pick: () => pickPromise }
    })
    cleanups.push(() => svc.dispose())

    const internal = svc as unknown as {
      publish: (snap: { documents: Record<string, unknown> }) => void
      get: (id: string) => { files: Array<{ path: string }> } | undefined
    }
    internal.publish({
      documents: {
        [doc.id]: {
          id: doc.id,
          server: 'SRV',
          phase: 'ready',
          model: { linux: false, defaultDataPath: 'C:\\Data', defaultLogPath: 'C:\\Log', collations: [], logins: [] },
          files: [{ key: 1, name: 'Test', type: 'rows', path: 'C:\\Data', sizeMb: 8, growth: { enabled: false } }],
          filegroups: [],
          fresh: [],
          dirty: false,
          touched: false,
          frame: { section: 'general', scriptOpen: false, scriptHeight: 180 }
        }
      }
    })

    const choosing = svc.choosePath(doc.id, 1)
    // Disconnect while picker is open!
    wb.connections.remove('c1')
    resolvePick('D:\\NewData')
    await choosing

    expect(internal.get(doc.id)?.files[0]?.path).toBe('C:\\Data')
  })

  it('JobDiffService.swapSides() clears stale diff and selectedStepKey when either side has no model yet', () => {
    const wb = workbenchFixture()
    cleanups.push(wb.dispose)
    const doc = wb.documents.openCustom('agentJobDiff', 'Job A vs Job B', 'c1', 'msdb')
    const svc = new JobDiffService({
      api: { objectProperties: vi.fn() } as never,
      documents: {
        get: (id: string) => wb.documents.get(id),
        getSnapshot: () => wb.documents.getSnapshot(),
        subscribe: (fn: () => void) => wb.documents.subscribe(fn),
        update: (id: string, patch: Parameters<typeof wb.documents.update>[1]) => wb.documents.update(id, patch),
        registerProvider: () => ({ dispose: () => {} })
      } as never,
      connections: wb.connections,
      quickInput: wb.quickInput
    })
    cleanups.push(() => svc.dispose())

    const internal = svc as unknown as {
      setView: (id: string, view: Record<string, unknown>) => void
    }
    internal.setView(doc.id, {
      id: doc.id,
      status: 'loading',
      left: { target: { connectionId: 'c1', server: 'S1', jobId: '1', jobName: 'Job A' }, status: 'loading' },
      right: { target: { connectionId: 'c2', server: 'S2', jobId: '2', jobName: 'Job B' }, status: 'ready', model: { name: 'Job B' } },
      diff: { summary: { changed: 1 } },
      selectedStepKey: 'step-1',
      section: 'summary',
      differencesOnly: false,
      sideBySide: true,
      ignoreWhitespace: false,
      version: 1
    })

    svc.swapSides(doc.id)
    const next = svc.view(doc.id)!
    expect(next.diff).toBeUndefined()
    expect(next.selectedStepKey).toBeUndefined()
    expect(next.left.target.jobName).toBe('Job B')
    expect(next.right.target.jobName).toBe('Job A')
  })

  it('QueryStoreService.comparePlans() catches IPC rejections cleanly and discards stale results after selection change', async () => {
    const rejectors: Array<(err: Error) => void> = []
    const resolvers: Array<(value: unknown) => void> = []
    let callCount = 0
    const notifySpy = vi.fn()
    const openCustomSpy = vi.fn(() => ({ id: 'cmp-tab' }))

    const svc = new QueryStoreService({
      api: {
        queryStoreQuery: vi.fn(() => {
          callCount++
          if (callCount <= 2) {
            return new Promise((_res, rej) => { rejectors.push(rej) })
          }
          return new Promise(res => { resolvers.push(res) })
        })
      } as never,
      documents: {
        get: () => undefined,
        getSnapshot: () => ({ documents: [], activeId: '' }),
        openCustom: openCustomSpy,
        activate: vi.fn(),
        subscribe: () => () => {},
        registerProvider: () => ({ dispose: () => {} })
      } as never,
      connections: {
        get: () => ({ id: 'c1', server: 'SRV', lost: false }),
        getSnapshot: () => [],
        subscribe: () => () => {}
      } as never,
      targetIdOf: () => undefined,
      notifications: { notify: notifySpy }
    })
    cleanups.push(() => svc.dispose())

    const internal = svc as unknown as {
      docs: Map<string, Record<string, unknown>>
    }
    internal.docs.set('qs-1', {
      documentId: 'qs-1',
      connectionId: 'c1',
      serverLabel: 'SRV',
      database: 'AppDb',
      disconnected: false,
      selectedQueryId: 10,
      selectedPlanId: 101,
      comparePlanId: 102,
      detail: {
        plans: [
          { planId: 101, isForcedPlan: false, executions: 5, avgDurationMs: 12 },
          { planId: 102, isForcedPlan: false, executions: 5, avgDurationMs: 25 }
        ]
      }
    })

    // 1. IPC rejection is caught cleanly (no unhandled rejection) and notifies error.
    const rejecting = svc.comparePlans('qs-1')
    for (const rej of rejectors) rej(new Error('IPC channel lost'))
    await expect(rejecting).resolves.toBeUndefined()
    expect(notifySpy).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error', key: 'queryStore.compare.failed' }))
    expect(openCustomSpy).not.toHaveBeenCalled()

    // 2. Selection changes while comparePlans() is awaiting plan XML -> stale result is discarded!
    const staleCompare = svc.comparePlans('qs-1')
    internal.docs.get('qs-1')!.selectedQueryId = 99
    for (const res of resolvers) res({ ok: true, value: { plan: { planXml: '<ShowPlanXML />', xmlBytes: 15 } } })
    await expect(staleCompare).resolves.toBeUndefined()
    expect(openCustomSpy).not.toHaveBeenCalled()
  })
})

describe('UI-567 (#1795): SSIS Properties padding, ssisWindow.* toggle catalog, PopoutFrame Move Back active tab, and WindowRegistry.active() recency', () => {
  it('ssis-properties.css pads .ssis-props-scroll bottom clearance and catalog declares toggled keys for all 5 ssisWindow.* commands', async () => {
    const css = await readFile(join(process.cwd(), 'src/renderer/src/ssis-studio/properties/ssis-properties.css'), 'utf8')
    expect(css).toMatch(/\.ssis-props-scroll\s*\{[^}]*padding-bottom:\s*var\(--varia-space-4\)/)

    const pairs = [
      ['ssisWindow.solutionExplorer', 'ssisSolutionExplorerVisible'],
      ['ssisWindow.variables', 'ssisVariablesVisible'],
      ['ssisWindow.search', 'ssisSearchVisible'],
      ['ssisWindow.properties', 'ssisPropertiesVisible'],
      ['ssisWindow.columnLineage', 'ssisColumnLineageVisible']
    ] as const
    for (const [cmdId, key] of pairs) {
      expect(commandCatalog[cmdId].toggled).toBe(key)
      expect(contextKeys[key].type).toBe('boolean')
    }
  })

  it('PopoutFrame Move Back moves view.active last so the active tab remains active in Main Window', () => {
    const wb = workbenchFixture()
    cleanups.push(wb.dispose)
    const moved: string[] = []
    const hostA = document.createElement('div')
    const hostB = document.createElement('div')
    const hostC = document.createElement('div')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb as never,
        children: createElement(PopoutFrame, {
          view: {
            id: 'pop-1',
            panes: ['solutionExplorer', 'properties', 'variables'] as const,
            active: 'solutionExplorer' as const
          },
          hosts: { solutionExplorer: hostA, properties: hostB, variables: hostC },
          parking: null,
          commands: {
            select: vi.fn(),
            close: vi.fn(),
            moveToMain: (pane: string) => moved.push(pane),
            moveToWindow: vi.fn(),
            dockAt: vi.fn(),
            tabWith: vi.fn(),
            showTabMenu: vi.fn()
          } as never
        })
      }))
    })

    const btn = container.querySelector<HTMLButtonElement>('button.popout-dock')!
    act(() => { btn.click() })
    expect(moved).toEqual(['properties', 'variables', 'solutionExplorer'])
  })

  it('WindowRegistry.active() prefers the most recently focused window when multiple windows report hasFocus()', () => {
    const makeFakeWin = (focused: boolean) => {
      const listeners = new Map<string, Set<() => void>>()
      const win = {
        closed: false,
        document: { hasFocus: () => focused, activeElement: null },
        addEventListener: (event: string, fn: () => void) => {
          const set = listeners.get(event) ?? new Set()
          set.add(fn)
          listeners.set(event, set)
        },
        removeEventListener: (event: string, fn: () => void) => { listeners.get(event)?.delete(fn) },
        emitFocus: () => { for (const fn of listeners.get('focus') ?? []) fn() }
      }
      return win
    }

    const mainWin = makeFakeWin(true)
    const pop1 = makeFakeWin(true)
    const pop2 = makeFakeWin(true)
    const registry = new WindowRegistry(mainWin as unknown as Window)
    const d1 = registry.add(pop1 as unknown as Window, { workspace: 'sql', popoutKind: 'panel' })
    const d2 = registry.add(pop2 as unknown as Window, { workspace: 'sql', popoutKind: 'panel' })
    cleanups.push(() => { d1.dispose(); d2.dispose() })

    pop1.emitFocus()
    expect(registry.active()).toBe(pop1)
    pop2.emitFocus()
    expect(registry.active()).toBe(pop2)
    mainWin.emitFocus()
    expect(registry.active()).toBe(mainWin)
  })
})

describe('UI-532 (#1760), TimeTravelDialog & RestoreDatabase disconnect (#1794)', () => {
  it('EditorPopoutCoordinator.moveToMain() passes a deferred { focus } callback to workspace.switchTo() instead of focusing into the hidden layer', () => {
    let capturedFocus: (() => boolean) | undefined
    const switchTo = vi.fn((ws: 'sql' | 'ssis', opts?: { readonly focus?: () => boolean }) => {
      activeWorkspace = ws
      capturedFocus = opts?.focus
      return true
    })
    let activeWorkspace: 'sql' | 'ssis' = 'ssis'
    const mainRoot = document.createElement('div')
    const popRoot = document.createElement('div')
    const mainPane = {
      windowId: undefined,
      root: mainRoot,
      api: { groups: [], getPanel: () => undefined, activePanel: undefined }
    }
    const popPane = {
      windowId: 'pop-w1',
      root: popRoot,
      api: { groups: [], getPanel: () => undefined, activePanel: undefined }
    }
    const focusLater = vi.fn()
    const coordinator = new EditorPopoutCoordinator(
      {
        commands: { execute: vi.fn() },
        attachWindow: vi.fn(),
        workspace: {
          get active() { return activeWorkspace },
          switchTo
        }
      } as never,
      {
        workspace: 'sql',
        store: { getSnapshot: () => ({ documents: [{ id: 'doc-1' }], activeId: 'doc-1' }) },
        get: (id: string) => (id === 'doc-1' ? { id: 'doc-1' } : undefined),
        canPopOut: () => true,
        activate: vi.fn()
      } as never,
      {
        paneFor: (windowId: string | undefined) => (windowId === 'pop-w1' ? popPane : mainPane),
        withReconciling: (fn: () => void) => fn(),
        placeIdsInPane: vi.fn(),
        keepPinsFirst: vi.fn(),
        publish: vi.fn(),
        focusLater,
        unregisterPane: vi.fn()
      } as never
    )

    // Seed ownership of doc-1 in popout window 'pop-w1' while Main Window shows 'ssis'.
    coordinator.owners.set('doc-1', 'pop-w1')
    coordinator.moveToMain('doc-1')

    expect(switchTo).toHaveBeenCalledWith('sql', expect.objectContaining({ focus: expect.any(Function) }))
    expect(activeWorkspace).toBe('sql')
    // Must not synchronously focus into the still-inert layer before App runs the deferred focus callback.
    expect(focusLater).not.toHaveBeenCalled()
    expect(capturedFocus?.()).toBe(true)
    expect(focusLater).toHaveBeenCalledTimes(1)
  })

  it('TimeTravelDialog disables submission when BigQuery connection disconnects or enters disconnecting lifecycle state', () => {
    let lifecycleState: 'connected' | 'disconnecting' = 'connected'
    const listeners = new Set<() => void>()
    const onOpenSql = vi.fn()
    const onClose = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    const fakeWorkbench = {
      connections: {
        get: (id: string) => (id === 'bq-1' ? { id: 'bq-1', server: 'proj', database: 'ds', lost: false, lifecycle: { state: lifecycleState } } : undefined),
        subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
      },
      documents: { newQuery: vi.fn(), focusActive: vi.fn() }
    }

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fakeWorkbench as never,
        children: createElement(TimeTravelDialogContent, {
          request: { connectionId: 'bq-1', project: 'proj', dataset: 'ds', table: 'tbl', initialMode: 'query', maxTimeTravelHours: 168 },
          nowMs: Date.UTC(2026, 6, 1, 12, 0, 0),
          onOpenSql,
          onClose
        })
      }))
    })

    const okBtn = () => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Open SQL in New Tab'))!
    expect(okBtn().disabled).toBe(false)

    // Transitioning to disconnecting must disable submission immediately.
    act(() => {
      lifecycleState = 'disconnecting'
      for (const l of listeners) l()
    })
    expect(okBtn().disabled).toBe(true)
    expect(document.body.textContent).toContain('Connection lost')
  })

  it('RestoreDatabase marks sections inert and hides sub-dialogs when disconnected', () => {
    const wb = workbenchFixture()
    cleanups.push(wb.dispose)
    wb.connections.add(
      { id: 'c1', server: 'SRV', database: 'master', serverVersion: '16.0', providerId: 'sqlserver', authentication: 'sql', connectedAt: Date.now() } as never,
      { server: 'SRV', database: 'master', authentication: 'sql' } as never
    )
    const doc = wb.documents.openCustom('restoreDatabase', 'Restore Database', 'c1', 'master')
    const restoreInternal = wb.restore as unknown as {
      publish: (snap: { documents: Record<string, unknown> }) => void
      targetBindings: { bind: (docId: string, connId: string) => void }
    }
    restoreInternal.targetBindings.bind(doc.id, 'c1')
    restoreInternal.publish({
      documents: {
        [doc.id]: {
          id: doc.id,
          mode: 'database',
          server: 'SRV',
          phase: 'ready',
          sets: 'ready',
          files: 'ready',
          dialog: 'devices',
          draft: {
            source: 'device',
            devices: ['C:\\Backups\\App.bak'],
            destination: 'App',
            selectedSets: [],
            files: [],
            relocateAll: false,
            replace: false,
            recovery: 'RECOVERY',
            keepReplication: false,
            restrictedUser: false,
            closeConnections: false,
            tailLog: false,
            tailLogNoRecovery: true
          },
          facts: {
            server: { server: 'SRV', linux: false, defaultDataPath: 'C:\\Data', defaultLogPath: 'C:\\Log', defaultBackupPath: 'C:\\Backups', destinations: [] },
            historyDatabases: [],
            sets: [],
            files: []
          },
          frame: { collapsed: [], scriptOpen: false, scriptSize: 0.3 },
          script: { state: 'idle', message: '' },
          revision: 1,
          scriptRevision: 0
        }
      }
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb as never,
        children: createElement(RestoreDatabase, { documentId: doc.id })
      }))
    })

    const section = () => container.querySelector<HTMLElement>('[data-restore-section="general"]')!
    expect(section().hasAttribute('inert')).toBe(false)
    expect(document.body.textContent).toContain('Select backup devices')

    // Disconnect the server: sections become inert and the devices sub-dialog unmounts.
    act(() => { wb.connections.remove('c1') })
    expect(section().hasAttribute('inert')).toBe(true)
    expect(document.body.textContent).not.toContain('Select backup devices')
  })
})
