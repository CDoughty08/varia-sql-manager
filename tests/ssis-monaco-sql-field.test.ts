// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { peekModelContext } from '../src/renderer/src/explorer/peek-editor'
import { EditorOptionsService } from '../src/renderer/src/services/editor-options'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import type { SettingsService } from '../src/renderer/src/settings/SettingsService'
import MonacoSqlField, { matchLiveSqlWorkbenchConnection, ssisSqlDiagnosticOwner } from '../src/renderer/src/ssis-studio/editors/MonacoSqlField'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

class FakeSettingsStore extends SnapshotStore<{ values: SettingsValues }> {
  constructor(initial: Partial<SettingsValues> = {}) {
    super({ values: { ...defaultSettings, ...initial } })
  }
  get<K extends keyof SettingsValues>(key: K): SettingsValues[K] {
    return this.getSnapshot().values[key]
  }
  set(patch: Partial<SettingsValues>): void {
    this.publish({ values: { ...this.getSnapshot().values, ...patch } })
  }
}

class FakeConnectionsStore extends SnapshotStore<readonly LiveConnection[]> {
  constructor(initial: readonly LiveConnection[] = []) {
    super(initial)
  }
  set(next: readonly LiveConnection[]): void {
    this.publish(next)
  }
}

function makeLiveConn(overrides: Partial<LiveConnection> = {}): LiveConnection {
  return {
    id: 'conn-live-1',
    server: 'localhost',
    database: 'RetailDW',
    serverVersion: '16.0.1000.6',
    generation: 1,
    providerId: 'sqlserver',
    options: {
      provider: 'sqlserver',
      server: 'localhost',
      database: 'RetailDW',
      authentication: 'windows',
      encrypt: 'mandatory',
      trustServerCertificate: true
    },
    ...overrides
  }
}

function makeSsisConn(overrides: Partial<SsisConnectionManagerView> = {}): SsisConnectionManagerView {
  return {
    id: 'cm-1',
    projectId: 'proj-1',
    projectName: 'WarehouseEtl',
    scope: 'project',
    dtsId: '{11111111-1111-1111-1111-111111111111}',
    name: 'DW_Retail',
    creationName: 'OLEDB',
    kind: 'oledb',
    delayValidation: false,
    retainSameConnection: false,
    sanitizedConnectionString: 'Data Source=(local);Initial Catalog=RetailDW;Provider=MSOLEDBSQL.1;Integrated Security=SSPI;',
    hasPassword: false,
    secretSlotOwnerId: 'proj:dw_retail',
    parsedFields: {
      server: '(local)',
      database: 'RetailDW',
      integratedSecurity: true,
      provider: 'MSOLEDBSQL.1'
    },
    propertyExpressions: [],
    isSqlServerTarget: true,
    ...overrides
  }
}

function makeFakeMonaco() {
  const models: Array<{
    value: string
    version: number
    disposed: boolean
    options: Record<string, unknown>
    listeners: Array<() => void>
    getValue(): string
    setValue(next: string): void
    getVersionId(): number
    getLineCount(): number
    getLineMaxColumn(line: number): number
    updateOptions(opts: Record<string, unknown>): void
    onDidChangeContent(fn: () => void): { dispose(): void }
    isDisposed(): boolean
    dispose(): void
  }> = []

  const editors: Array<{
    initialOptions: Record<string, unknown>
    updatedOptions: Record<string, unknown>[]
    layout: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
    domNode: HTMLDivElement
  }> = []

  const setModelMarkers = vi.fn()

  const monaco = {
    MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 },
    Uri: { parse: (s: string) => ({ toString: () => s }) },
    editor: {
      createModel: vi.fn((initial: string) => {
        const model = {
          value: initial,
          version: 1,
          disposed: false,
          options: {} as Record<string, unknown>,
          listeners: [] as Array<() => void>,
          getValue() { return model.value },
          setValue(next: string) {
            model.value = next
            model.version++
            for (const fn of [...model.listeners]) fn()
          },
          getVersionId() { return model.version },
          getLineCount() { return model.value.split('\n').length },
          getLineMaxColumn(line: number) { return (model.value.split('\n')[line - 1] ?? '').length + 1 },
          updateOptions(opts: Record<string, unknown>) { model.options = { ...model.options, ...opts } },
          onDidChangeContent(fn: () => void) {
            model.listeners.push(fn)
            return { dispose: () => { model.listeners = model.listeners.filter(l => l !== fn) } }
          },
          isDisposed() { return model.disposed },
          dispose() { model.disposed = true }
        }
        models.push(model)
        return model
      }),
      create: vi.fn((container: HTMLElement, options: Record<string, unknown>) => {
        const domNode = container.ownerDocument.createElement('div')
        domNode.className = 'monaco-editor vs-dark'
        container.appendChild(domNode)
        const rec = {
          initialOptions: options,
          updatedOptions: [] as Record<string, unknown>[],
          layout: vi.fn(),
          dispose: vi.fn(),
          domNode
        }
        editors.push(rec)
        return {
          getId: () => `editor-${editors.length}`,
          getDomNode: () => domNode,
          updateOptions: (patch: Record<string, unknown>) => { rec.updatedOptions.push(patch) },
          layout: rec.layout,
          dispose: rec.dispose
        }
      }),
      setModelMarkers
    }
  }

  return { monaco, models, editors, setModelMarkers }
}

describe('matchLiveSqlWorkbenchConnection', () => {
  it('matches normalized SQL Server host aliases and prefers exact database & auth matches without opening connections', () => {
    const connMaster = makeLiveConn({ id: 'c1', database: 'master', options: { provider: 'sqlserver', server: '127.0.0.1', database: 'master', authentication: 'windows', encrypt: 'mandatory', trustServerCertificate: true } })
    const connRetail = makeLiveConn({ id: 'c2', database: 'RetailDW', options: { provider: 'sqlserver', server: 'localhost', database: 'RetailDW', authentication: 'windows', encrypt: 'mandatory', trustServerCertificate: true } })
    const connLost = makeLiveConn({ id: 'c3', database: 'RetailDW', lost: true })
    const connBq = makeLiveConn({ id: 'c4', providerId: 'bigquery', options: { provider: 'bigquery', project: 'gcp-proj', authentication: 'gcloud' } })

    const matched = matchLiveSqlWorkbenchConnection(
      { server: 'tcp:(local)', database: 'RetailDW', integratedSecurity: true, isSqlServerTarget: true },
      [connMaster, connLost, connBq, connRetail]
    )
    expect(matched?.connection.id).toBe('c2')
    expect(matched?.database).toBe('RetailDW')

    // Falls back to server match while carrying the SSIS target's configured database.
    const serverOnly = matchLiveSqlWorkbenchConnection(
      { server: '.', database: 'StagingDB', isSqlServerTarget: true },
      [connMaster]
    )
    expect(serverOnly?.connection.id).toBe('c1')
    expect(serverOnly?.database).toBe('StagingDB')

    // Never matches lost connections, BigQuery, non-SQL targets, or different servers.
    expect(matchLiveSqlWorkbenchConnection({ server: 'localhost', isSqlServerTarget: true }, [connLost, connBq])).toBeUndefined()
    expect(matchLiveSqlWorkbenchConnection({ server: 'localhost', isSqlServerTarget: false }, [connRetail])).toBeUndefined()
    expect(matchLiveSqlWorkbenchConnection({ server: 'sql-other.corp', isSqlServerTarget: true }, [connRetail])).toBeUndefined()

    // P2-13: enforces authentication mode & SQL username match.
    const connSqlSa = makeLiveConn({
      id: 'c-sql-sa',
      database: 'RetailDW',
      options: { provider: 'sqlserver', server: 'localhost', database: 'RetailDW', authentication: 'sql', username: 'sa', encrypt: 'mandatory', trustServerCertificate: true }
    })
    const connSqlEtl = makeLiveConn({
      id: 'c-sql-etl',
      database: 'RetailDW',
      options: { provider: 'sqlserver', server: 'localhost', database: 'RetailDW', authentication: 'sql', username: 'etl_reader', encrypt: 'mandatory', trustServerCertificate: true }
    })
    expect(matchLiveSqlWorkbenchConnection(
      { server: 'localhost', database: 'RetailDW', integratedSecurity: false, userId: 'etl_reader', isSqlServerTarget: true },
      [connRetail, connSqlSa]
    )).toBeUndefined()
    expect(matchLiveSqlWorkbenchConnection(
      { server: 'localhost', database: 'RetailDW', integratedSecurity: false, userId: 'etl_reader', isSqlServerTarget: true },
      [connRetail, connSqlSa, connSqlEtl]
    )?.connection.id).toBe('c-sql-etl')
    expect(matchLiveSqlWorkbenchConnection(
      { server: 'localhost', database: 'RetailDW', integratedSecurity: true, isSqlServerTarget: true },
      [connSqlSa, connSqlEtl]
    )).toBeUndefined()
  })
})

describe('MonacoSqlField', () => {
  it('inherits Tools -> Options -> Editor & Advanced Monaco settings and updates live when Options change', () => {
    const settingsStore = new FakeSettingsStore({
      'environment.fonts.editorFontSize': 15,
      'textEditor.sql.wordWrap': false,
      'textEditor.sql.lineNumbers': true,
      'textEditor.monaco.minimapEnabled': true,
      'textEditor.monaco.minimapSide': 'left',
      'textEditor.monaco.cursorStyle': 'block',
      'textEditor.monaco.stickyScroll': true,
      'textEditor.monaco.rulerColumn': 100,
      'textEditor.sql.tabSize': 2
    })
    const editorOptions = new EditorOptionsService(settingsStore as unknown as SettingsService)
    cleanups.push(() => editorOptions.dispose())
    const connectionsStore = new FakeConnectionsStore([])
    const { monaco, models, editors } = makeFakeMonaco()

    const workbench = {
      monaco,
      editorOptions,
      settings: settingsStore,
      connections: connectionsStore
    } as unknown as Workbench

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MonacoSqlField, {
          ariaLabel: 'Execute SQL T-SQL Statement',
          value: 'SELECT 1',
          onChange: vi.fn()
        })
      }))
    })

    expect(editors).toHaveLength(1)
    expect(editors[0]!.initialOptions).toMatchObject({
      fontSize: 15,
      wordWrap: 'off',
      lineNumbers: 'on',
      cursorStyle: 'block',
      rulers: [100],
      minimap: { enabled: true, side: 'left', renderCharacters: true, showSlider: 'mouseover' },
      stickyScroll: { enabled: true, maxLineCount: 5 },
      automaticLayout: true
    })
    expect(models[0]!.options).toMatchObject({ tabSize: 2 })

    // Live update from Tools -> Options -> Editor & Advanced Monaco reflects immediately.
    act(() => {
      settingsStore.set({
        'environment.fonts.editorFontSize': 18,
        'textEditor.sql.wordWrap': true,
        'textEditor.monaco.minimapEnabled': false,
        'textEditor.monaco.cursorStyle': 'underline',
        'textEditor.sql.tabSize': 4
      })
    })

    const lastPatch = editors[0]!.updatedOptions[editors[0]!.updatedOptions.length - 1]
    expect(lastPatch).toMatchObject({
      fontSize: 18,
      wordWrap: 'on',
      cursorStyle: 'underline',
      minimap: { enabled: false, side: 'left', renderCharacters: true, showSlider: 'mouseover' }
    })
    expect(models[0]!.options).toMatchObject({ tabSize: 4 })

    // Offline indicator when no SQL Workbench connection matches.
    expect(host.querySelector('[data-testid="ssis-sql-intellisense-status"]')?.textContent)
      .toContain('T-SQL · Offline (connect in SQL Workbench for live IntelliSense)')
    expect(peekModelContext(models[0]!)).toBeUndefined()
  })

  it('binds/unbinds SQL Indexer model context and live diagnostics when matching a live SQL Workbench connection', async () => {
    vi.useFakeTimers()
    const settingsStore = new FakeSettingsStore()
    const editorOptions = new EditorOptionsService(settingsStore as unknown as SettingsService)
    cleanups.push(() => editorOptions.dispose())
    const connectionsStore = new FakeConnectionsStore([])
    const { monaco, models, setModelMarkers } = makeFakeMonaco()

    const diagnostics = vi.fn(async (model: { getVersionId(): number }) => ({
      version: model.getVersionId(),
      items: [{
        range: { start: { line: 0, character: 7 }, end: { line: 0, character: 15 } },
        severity: 1 as const,
        message: "Invalid object name 'dbo.BadTbl'.",
        source: 'sqlserver'
      }]
    }))
    const sqlLanguage = {
      diagnostics,
      subscribe: () => () => {}
    }

    const workbench = {
      monaco,
      editorOptions,
      settings: settingsStore,
      connections: connectionsStore,
      sqlLanguage
    } as unknown as Workbench

    const ssisConn = makeSsisConn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MonacoSqlField, {
          ariaLabel: 'Execute SQL T-SQL Statement',
          value: 'SELECT * FROM dbo.BadTbl',
          connection: ssisConn,
          onChange: vi.fn()
        })
      }))
    })

    // Initially offline: no model context bound and no diagnostics requested.
    expect(peekModelContext(models[0]!)).toBeUndefined()
    expect(host.querySelector('[data-testid="ssis-sql-intellisense-status"]')?.textContent).toContain('T-SQL · Offline')
    expect(diagnostics).not.toHaveBeenCalled()

    // Connect matching SQL Workbench session: binds live automatically without re-creating the model!
    act(() => {
      connectionsStore.set([makeLiveConn({ id: 'live-retail-1', database: 'RetailDW' })])
    })

    expect(models).toHaveLength(1)
    expect(peekModelContext(models[0]!)).toMatchObject({
      connectionId: 'live-retail-1',
      database: 'RetailDW',
      editable: true
    })
    expect(host.querySelector('[data-testid="ssis-sql-intellisense-status"]')?.textContent)
      .toContain('IntelliSense · RetailDW (live)')

    // Debounced diagnostics run and apply Monaco markers.
    await act(async () => {
      vi.advanceTimersByTime(600)
      await Promise.resolve()
    })
    expect(diagnostics).toHaveBeenCalledTimes(1)
    expect(setModelMarkers).toHaveBeenCalledWith(
      models[0],
      ssisSqlDiagnosticOwner,
      expect.arrayContaining([expect.objectContaining({ message: "Invalid object name 'dbo.BadTbl'.", severity: 8 })])
    )

    // Disconnecting SQL Workbench unbinds model context, clears markers, and flips indicator back to Offline.
    act(() => {
      connectionsStore.set([])
    })
    expect(peekModelContext(models[0]!)).toBeUndefined()
    expect(host.querySelector('[data-testid="ssis-sql-intellisense-status"]')?.textContent).toContain('T-SQL · Offline')
    expect(setModelMarkers).toHaveBeenLastCalledWith(models[0], ssisSqlDiagnosticOwner, [])
  })

  it('mounts Monaco overflow widgets into ownerDocument.body when hosted inside a child OS dialog window', () => {
    const childDoc = document.implementation.createHTMLDocument('SSIS Dialog')
    const childHost = childDoc.createElement('div')
    childDoc.body.appendChild(childHost)

    const settingsStore = new FakeSettingsStore()
    const editorOptions = new EditorOptionsService(settingsStore as unknown as SettingsService)
    cleanups.push(() => editorOptions.dispose())
    const { monaco, editors } = makeFakeMonaco()

    const workbench = {
      monaco,
      editorOptions,
      settings: settingsStore,
      connections: new FakeConnectionsStore([])
    } as unknown as Workbench

    const root = createRoot(childHost)
    cleanups.push(() => { act(() => { root.unmount() }); childHost.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MonacoSqlField, {
          ariaLabel: 'Child Dialog SQL',
          value: 'SELECT 42',
          onChange: vi.fn()
        })
      }))
    })

    const overflow = editors[0]!.initialOptions.overflowWidgetsDomNode as HTMLElement
    expect(overflow.ownerDocument).toBe(childDoc)
    expect(childDoc.body.contains(overflow)).toBe(true)
    expect(document.body.contains(overflow)).toBe(false)
  })

  it('updates ariaLabel via updateOptions without recreating editor/model and handles partial settingsService safely', async () => {
    vi.useFakeTimers()
    const { monaco, models, editors } = makeFakeMonaco()
    const diagnostics = vi.fn(async (model: { getVersionId(): number }) => ({ version: model.getVersionId(), items: [] }))
    // Partial settingsService without `.get` (defensive guard regression test).
    const partialSettings = { getSnapshot: () => ({ values: defaultSettings }), subscribe: () => () => {} }
    const connectionsStore = new FakeConnectionsStore([makeLiveConn({ id: 'live-1', database: 'RetailDW' })])
    const workbench = {
      monaco,
      settings: partialSettings,
      connections: connectionsStore,
      sqlLanguage: { diagnostics, subscribe: () => () => {} }
    } as unknown as Workbench

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MonacoSqlField, {
          ariaLabel: 'Initial SQL Label',
          value: 'SELECT 1',
          connection: makeSsisConn(),
          onChange: vi.fn()
        })
      }))
    })
    expect(editors).toHaveLength(1)
    expect(models).toHaveLength(1)

    // Changing ariaLabel must NOT destroy/recreate Monaco editor or model.
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MonacoSqlField, {
          ariaLabel: 'Updated SQL Label',
          value: 'SELECT 1',
          connection: makeSsisConn(),
          onChange: vi.fn()
        })
      }))
    })
    expect(editors).toHaveLength(1)
    expect(models).toHaveLength(1)
    expect(editors[0]!.updatedOptions).toContainEqual({ ariaLabel: 'Updated SQL Label' })

    // Debounced diagnostics run cleanly even when settingsService lacks `.get`.
    await act(async () => {
      vi.advanceTimersByTime(600)
      await Promise.resolve()
    })
    expect(diagnostics).toHaveBeenCalledTimes(1)
  })

  it('P2-13: calls sqlLanguageService.reconcile() on register/unregister and diffs errorChecking setting before re-validating', async () => {
    vi.useFakeTimers()
    const settingsStore = new FakeSettingsStore({ 'textEditor.sql.errorChecking': true })
    const editorOptions = new EditorOptionsService(settingsStore as unknown as SettingsService)
    cleanups.push(() => editorOptions.dispose())
    const connectionsStore = new FakeConnectionsStore([makeLiveConn({ id: 'live-1', database: 'RetailDW' })])
    const { monaco } = makeFakeMonaco()

    const diagnostics = vi.fn(async (model: { getVersionId(): number }) => ({ version: model.getVersionId(), items: [] }))
    const reconcile = vi.fn()
    const langSnap = { checking: false, documentErrors: new Map(), activities: new Map() }
    const langListeners = new Set<() => void>()
    const sqlLanguage = {
      diagnostics,
      reconcile,
      getSnapshot: () => langSnap,
      subscribe: (fn: () => void) => { langListeners.add(fn); return () => langListeners.delete(fn) }
    }
    const workbench = {
      monaco,
      editorOptions,
      settings: settingsStore,
      connections: connectionsStore,
      sqlLanguage
    } as unknown as Workbench

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(MonacoSqlField, {
          ariaLabel: 'Reconcile SQL',
          value: 'SELECT 1',
          connection: makeSsisConn(),
          onChange: vi.fn()
        })
      }))
    })
    expect(reconcile).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(600)
      await Promise.resolve()
    })
    expect(diagnostics).toHaveBeenCalledTimes(1)

    // Unrelated setting change (fontSize) must NOT re-trigger diagnostics!
    act(() => {
      settingsStore.set({ 'environment.fonts.editorFontSize': 17 })
    })
    await act(async () => {
      vi.advanceTimersByTime(600)
      await Promise.resolve()
    })
    expect(diagnostics).toHaveBeenCalledTimes(1)

    // Same language snapshot reference (foreground busy tick) must NOT re-trigger diagnostics!
    act(() => {
      for (const fn of langListeners) fn()
    })
    await act(async () => {
      vi.advanceTimersByTime(600)
      await Promise.resolve()
    })
    expect(diagnostics).toHaveBeenCalledTimes(1)

    // Disabling then re-enabling textEditor.sql.errorChecking DOES re-run diagnostics.
    act(() => { settingsStore.set({ 'textEditor.sql.errorChecking': false }) })
    await act(async () => {
      vi.advanceTimersByTime(600)
      await Promise.resolve()
    })
    expect(diagnostics).toHaveBeenCalledTimes(1)

    act(() => { settingsStore.set({ 'textEditor.sql.errorChecking': true }) })
    await act(async () => {
      vi.advanceTimersByTime(600)
      await Promise.resolve()
    })
    expect(diagnostics).toHaveBeenCalledTimes(2)

    // Disconnecting triggers reconcile() after unregisterSqlModel.
    const callsBeforeDisconnect = reconcile.mock.calls.length
    act(() => { connectionsStore.set([]) })
    expect(reconcile.mock.calls.length).toBeGreaterThan(callsBeforeDisconnect)
  })
})
