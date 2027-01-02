// @vitest-environment happy-dom
import { act, createElement, createRef, type ReactElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseInfo } from '../src/shared/contracts'
import { serializeCrossEngineSql } from '../src/shared/multi-query'
import { connectionAccent } from '../src/shared/theme/connection-colors'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { SnapshotStore } from '../src/renderer/src/core/store'
import CrossEngineEditor, {
  crossEngineGuardDebounceMs,
  crossEngineGuardOwner,
  evaluateCrossEngineGuard,
  formatGuardSummary,
  layoutKeepingCaret,
  toGuardMarkers,
  visibleTargetChips
} from '../src/renderer/src/CrossEngineEditor'
import MultiTargetPopover, {
  canonicalDatabaseName,
  findSharedSqlDatabases,
  loadDatabaseListsBounded,
  maxMultiTargets,
  multiTargetTriggerSummary,
  requestMultiTargetPopover,
  resolveMultiTargets
} from '../src/renderer/src/MultiTargetPopover'
import QueryBar from '../src/renderer/src/QueryBar'
import QueryStatusBar from '../src/renderer/src/QueryStatusBar'
import GoToLineDialog from '../src/renderer/src/editor/GoToLineDialog'
import { BookmarkService, type BookmarkEditor, type BookmarkModel } from '../src/renderer/src/editor/bookmarks'
import { AreaContext, DocumentTab } from '../src/renderer/src/editor-groups/EditorArea'
import { dropVerdict, ServerDropService, verdicts, type ServerDrag } from '../src/renderer/src/editor-groups/server-drop'
import { placeOf } from '../src/renderer/src/editor-groups/ServerDropLayer'
import { EventBus } from '../src/renderer/src/core/events'
import { EditorDialogs } from '../src/renderer/src/editor/go-to-line'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { TargetService } from '../src/renderer/src/services/targets'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeFakeEditor(container: HTMLElement) {
  let model: unknown = null
  let pos = { lineNumber: 1, column: 1 }
  let revealedLine: number | undefined
  let focused = 0
  const modelListeners = new Set<() => void>()
  const focusListeners = new Set<() => void>()
  const id = `fake-ed-${Math.random().toString(36).slice(2, 8)}`
  const instance = {
    getId: () => id,
    getModel: () => model,
    setModel: (next: unknown) => { model = next; modelListeners.forEach(fn => fn()) },
    getDomNode: () => container,
    getContainerDomNode: () => container,
    getPosition: () => pos,
    setPosition: vi.fn((next: { lineNumber: number; column: number }) => { pos = next }),
    revealLineInCenter: vi.fn((line: number) => { revealedLine = line }),
    revealLineInCenterIfOutsideViewport: vi.fn((line: number) => { revealedLine = line }),
    focus: vi.fn(() => { focused++ }),
    hasTextFocus: () => false,
    updateOptions: vi.fn(),
    saveViewState: () => null,
    restoreViewState: vi.fn(),
    getSelection: () => null,
    getContribution: () => undefined,
    onDidChangeModel: (fn: () => void) => { modelListeners.add(fn); return { dispose: () => modelListeners.delete(fn) } },
    onDidChangeCursorSelection: () => ({ dispose: () => {} }),
    onDidChangeModelDecorations: () => ({ dispose: () => {} }),
    getLineDecorations: () => [],
    onDidFocusEditorWidget: (fn: () => void) => { focusListeners.add(fn); return { dispose: () => focusListeners.delete(fn) } },
    onDidPaste: () => ({ dispose() {} }),
    onMouseUp: () => ({ dispose: () => {} }),
    onMouseMove: () => ({ dispose: () => {} }),
    onMouseLeave: () => ({ dispose: () => {} }),
    dispose: vi.fn()
  }
  return {
    instance,
    triggerFocusWidget: () => focusListeners.forEach(fn => fn()),
    getRevealed: () => revealedLine,
    getFocused: () => focused
  }
}

function uiFixture() {
  const value = workbenchFixture({ platform: 'win32' })
  const registry = new ConnectionTargetService()
  const targets = new TargetService(value.documents, value.queries, value.connections, value.files, registry)
  const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color: string | undefined) => color ? `var(--varia-connection-${color})` : undefined }
  const editorStatus = new EditorStatusService(callback => callback())
  const editorDialogs = new EditorDialogs()
  const tabRename = new SnapshotStore({ id: '' })
  const menuTargets = { register: () => ({ dispose: () => {} }) }
  const gestures = { matches: () => false, modifiers: () => '', phrase: () => '' }
  const emptyEstimates = new Map()
  const bigQueryCost = { getSnapshot: () => emptyEstimates, subscribe: () => () => {}, status: () => undefined, asksAboveThreshold: () => true, thresholdFor: () => 1 }
  const panes = new SnapshotStore({ editor: true, explorer: true, results: true, messages: false, plan: false, statistics: false })
  const editorOptions = {
    monacoOptions: () => ({}),
    bindEditor: () => ({ dispose: () => {} }),
    getSnapshot: () => ({ wordWrap: false, whitespace: false, lineNumbers: true }),
    subscribe: () => () => {}
  }

  const createdEditors: ReturnType<typeof makeFakeEditor>[] = []
  const markerCalls: { model: unknown; owner: string; markers: unknown[] }[] = []
  const monaco = {
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
    editor: {
      create: vi.fn((container: HTMLElement) => {
        const fake = makeFakeEditor(container)
        createdEditors.push(fake)
        return fake.instance
      }),
      setModelMarkers: vi.fn((model: unknown, owner: string, markers: unknown[]) => {
        markerCalls.push({ model, owner, markers })
      })
    }
  }

  cleanups.push(value.dispose, () => editorStatus.dispose(), () => editorDialogs.dispose())
  value.api.push(readyBackend())
  const workbench = {
    ...value,
    targets,
    theme,
    editorStatus,
    editorDialogs,
    tabRename,
    menuTargets,
    gestures,
    bigQueryCost,
    panes,
    editorOptions,
    monaco
  } as unknown as Workbench

  const mount = async (element: ReactElement) => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: element })) })
    return {
      host,
      rerender: async (next: ReactElement) => { await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: next })) }) }
    }
  }

  return { ...value, targets, registry, editorStatus, editorDialogs, workbench, monaco, createdEditors, markerCalls, mount }
}

function addSqlConnection(connections: ReturnType<typeof uiFixture>['connections'], id: string, displayName: string, extra: Partial<{ color: string; environment: string; database: string }> = {}) {
  connections.add(
    { ...connectionInfo(id), displayName, server: `${id}.corp.local`, database: extra.database ?? 'SalesDB', color: extra.color },
    { ...connectionOptions, server: `${id}.corp.local`, database: extra.database ?? 'SalesDB', displayName, color: extra.color, environment: extra.environment }
  )
}

function addBqConnection(connections: ReturnType<typeof uiFixture>['connections'], id: string, displayName: string, extra: Partial<{ color: string; environment: string; database: string }> = {}) {
  connections.add(
    { ...connectionInfo(id), providerId: 'bigquery', displayName, server: id, database: extra.database ?? 'sales_dw', color: extra.color },
    { provider: 'bigquery', projectId: id, displayName, defaultDataset: extra.database ?? 'sales_dw', color: extra.color, environment: extra.environment } as never
  )
}

describe('Cross-Engine read-only guard evaluation', () => {
  it('permits BigQuery read pipes in Split and File views and marks the exact blocked stage', () => {
    const query = 'FROM sales.orders |> SELECT id |> LIMIT 5'
    const split = evaluateCrossEngineGuard({ crossView: 'split', primaryText: 'SELECT 1', secondaryText: query })
    expect(split.bqViolations).toEqual([])
    const file = (sql: string) => evaluateCrossEngineGuard({ crossView: 'file', primaryText: serializeCrossEngineSql('SELECT 1', sql) })
    expect(file(query).bqViolations).toEqual([])
    expect(file(query + '\n|>\n  CALL p()').bqViolations).toEqual([])
    expect(file(query + '\n|> CALL p() |>\n  INSERT INTO t').bqViolations[0]).toMatchObject({ line: 6, keyword: 'INSERT', dialect: 'bigquery' })
  })

  it('allows clean SELECT and WITH queries in both dialects and flags DML/DDL/multi-statement violations with exact lines', () => {
    const clean = evaluateCrossEngineGuard({
      crossView: 'split',
      primaryText: 'SELECT TOP 10 id FROM dbo.Orders;',
      secondaryText: 'WITH cte AS (SELECT id FROM `sales_dw.orders`) SELECT * FROM cte;'
    })
    expect(clean.sqlViolations).toEqual([])
    expect(clean.bqViolations).toEqual([])

    const blocked = evaluateCrossEngineGuard({
      crossView: 'split',
      primaryText: 'SELECT 1;\nUPDATE dbo.Orders SET Status = 1;\nDELETE FROM dbo.Orders;',
      secondaryText: 'SELECT 1;\nSELECT 2;'
    })
    expect(blocked.sqlViolations).toHaveLength(2)
    expect(blocked.sqlViolations[0]).toMatchObject({ line: 2, keyword: 'UPDATE', dialect: 'sqlserver' })
    expect(blocked.sqlViolations[1]).toMatchObject({ line: 3, keyword: 'DELETE', dialect: 'sqlserver' })
    expect(blocked.bqViolations).toHaveLength(1)
    expect(blocked.bqViolations[0]).toMatchObject({ line: 2, keyword: 'MULTI_STATEMENT', dialect: 'bigquery' })
    expect(formatGuardSummary(blocked.sqlViolations)).toContain('Read-only guard (2 blocked, first on Line 2)')

    const markers = toGuardMarkers(blocked.sqlViolations, 8)
    expect(markers).toHaveLength(2)
    expect(markers[0]).toMatchObject({ severity: 8, startLineNumber: 2, code: 'READ_ONLY_VIOLATION', source: 'Cross-Engine Read-Only Guard' })
  })

  it('maps violations across both sections to exact file line numbers in Cross-Engine File mode', () => {
    const fileSql = serializeCrossEngineSql(
      'SELECT 1;\nINSERT INTO dbo.Audit VALUES (1);',
      'SELECT 1;\nDROP TABLE sales_dw.orders;'
    )
    // Line 1: -- #Dialect="sqlserver"
    // Line 2: SELECT 1;
    // Line 3: INSERT INTO dbo.Audit VALUES (1);
    // Line 4: -- #Dialect="bigquery"
    // Line 5: SELECT 1;
    // Line 6: DROP TABLE sales_dw.orders;
    const result = evaluateCrossEngineGuard({ crossView: 'file', primaryText: fileSql })
    expect(result.parseError).toBeUndefined()
    expect(result.sqlViolations[0]).toMatchObject({ line: 3, dialect: 'sqlserver' })
    expect(result.bqViolations[0]).toMatchObject({ line: 6, dialect: 'bigquery' })

    const malformed = evaluateCrossEngineGuard({ crossView: 'file', primaryText: 'SELECT 1;' })
    expect(malformed.parseError).toBeTruthy()
  })

  it('allows BigQuery DECLARE* + SELECT in Split and File views and maps DECLARE violations to exact file line numbers', () => {
    const cleanSplit = evaluateCrossEngineGuard({
      crossView: 'split',
      primaryText: 'SELECT 1 AS store_nbr;',
      secondaryText: 'DECLARE target_store INT64 DEFAULT 10;\nSELECT target_store AS store_nbr;'
    })
    expect(cleanSplit.sqlViolations).toEqual([])
    expect(cleanSplit.bqViolations).toEqual([])

    const cleanFile = evaluateCrossEngineGuard({
      crossView: 'file',
      primaryText: serializeCrossEngineSql(
        'SELECT 1 AS store_nbr;',
        'DECLARE target_store INT64 DEFAULT 10;\nSELECT target_store AS store_nbr;'
      )
    })
    expect(cleanFile.parseError).toBeUndefined()
    expect(cleanFile.sqlViolations).toEqual([])
    expect(cleanFile.bqViolations).toEqual([])

    // Line 1: -- #Dialect="sqlserver"
    // Line 2: SELECT 1;
    // Line 3: -- #Dialect="bigquery"
    // Line 4: DECLARE target_store INT64 DEFAULT 10;
    // Line 5: DELETE FROM sales_dw.orders WHERE store_nbr = target_store;
    const blockedFile = evaluateCrossEngineGuard({
      crossView: 'file',
      primaryText: serializeCrossEngineSql(
        'SELECT 1;',
        'DECLARE target_store INT64 DEFAULT 10;\nDELETE FROM sales_dw.orders WHERE store_nbr = target_store;'
      )
    })
    expect(blockedFile.sqlViolations).toEqual([])
    expect(blockedFile.bqViolations).toHaveLength(1)
    expect(blockedFile.bqViolations[0]).toMatchObject({ line: 5, keyword: 'DELETE', dialect: 'bigquery' })

    // Line 1: -- #Dialect="sqlserver"
    // Line 2: SELECT 1;
    // Line 3: -- #Dialect="bigquery"
    // Line 4: DECLARE target_store INT64 DEFAULT 10;
    const declareOnlyFile = evaluateCrossEngineGuard({
      crossView: 'file',
      primaryText: serializeCrossEngineSql('SELECT 1;', 'DECLARE target_store INT64 DEFAULT 10;')
    })
    expect(declareOnlyFile.bqViolations).toHaveLength(1)
    expect(declareOnlyFile.bqViolations[0]).toMatchObject({ line: 4, keyword: 'DECLARE', dialect: 'bigquery' })
  })

  it('allows T-SQL scalar DECLARE + BigQuery DECLARE in Split and File views and maps T-SQL DECLARE violations to exact file line numbers', () => {
    const tsqlDeclareQuery = 'DECLARE @target_store INT = 10;\nDECLARE @since_date DATE = DATEADD(DAY, -30, CAST(GETDATE() AS DATE));\nSELECT OrderId FROM dbo.Orders WHERE StoreNbr = @target_store AND OrderDate >= @since_date;'
    const bqDeclareQuery = 'DECLARE target_store INT64 DEFAULT 10;\nDECLARE since_date DATE DEFAULT DATE_SUB(CURRENT_DATE(), INTERVAL 30 DAY);\nSELECT order_id FROM `sales_prod.orders` WHERE store_nbr = target_store AND order_date >= since_date;'

    const cleanSplit = evaluateCrossEngineGuard({
      crossView: 'split',
      primaryText: tsqlDeclareQuery,
      secondaryText: bqDeclareQuery
    })
    expect(cleanSplit.sqlViolations).toEqual([])
    expect(cleanSplit.bqViolations).toEqual([])

    const cleanFile = evaluateCrossEngineGuard({
      crossView: 'file',
      primaryText: serializeCrossEngineSql(tsqlDeclareQuery, bqDeclareQuery)
    })
    expect(cleanFile.parseError).toBeUndefined()
    expect(cleanFile.sqlViolations).toEqual([])
    expect(cleanFile.bqViolations).toEqual([])

    // Line 1: -- #Dialect="sqlserver"
    // Line 2: DECLARE @x INT = 1;
    // Line 3: SELECT @x = 2;
    // Line 4: -- #Dialect="bigquery"
    // Line 5: DECLARE x INT64 DEFAULT 1;
    // Line 6: SELECT x;
    const assignFile = evaluateCrossEngineGuard({
      crossView: 'file',
      primaryText: serializeCrossEngineSql(
        'DECLARE @x INT = 1;\nSELECT @x = 2;',
        'DECLARE x INT64 DEFAULT 1;\nSELECT x;'
      )
    })
    expect(assignFile.bqViolations).toEqual([])
    expect(assignFile.sqlViolations).toHaveLength(1)
    expect(assignFile.sqlViolations[0]).toMatchObject({ line: 3, keyword: 'SELECT_ASSIGN', dialect: 'sqlserver' })

    // Line 1: -- #Dialect="bigquery"
    // Line 2: DECLARE x INT64 DEFAULT 1;
    // Line 3: SELECT x;
    // Line 4: -- #Dialect="sqlserver"
    // Line 5: DECLARE @x INT = 1
    // Line 6: WITH cte AS (SELECT @x AS v) SELECT * FROM cte
    const bqFirstWithFile = evaluateCrossEngineGuard({
      crossView: 'file',
      primaryText: [
        '-- #Dialect="bigquery"',
        'DECLARE x INT64 DEFAULT 1;',
        'SELECT x;',
        '-- #Dialect="sqlserver"',
        'DECLARE @x INT = 1',
        'WITH cte AS (SELECT @x AS v) SELECT * FROM cte'
      ].join('\n')
    })
    expect(bqFirstWithFile.bqViolations).toEqual([])
    expect(bqFirstWithFile.sqlViolations).toHaveLength(1)
    expect(bqFirstWithFile.sqlViolations[0]).toMatchObject({ line: 6, keyword: 'WITH', dialect: 'sqlserver' })

    // Line 1: -- #Dialect="sqlserver"
    // Line 2: SELECT 1;
    // Line 3: DECLARE @t TABLE (id INT);
    // Line 4: SELECT * FROM @t;
    // Line 5: -- #Dialect="bigquery"
    // Line 6: SELECT 1;
    const tableVarFile = evaluateCrossEngineGuard({
      crossView: 'file',
      primaryText: serializeCrossEngineSql(
        'SELECT 1;\nDECLARE @t TABLE (id INT);\nSELECT * FROM @t;',
        'SELECT 1;'
      )
    })
    expect(tableVarFile.bqViolations).toEqual([])
    expect(tableVarFile.sqlViolations).toHaveLength(1)
    expect(tableVarFile.sqlViolations[0]).toMatchObject({ line: 3, column: 12, keyword: 'TABLE', dialect: 'sqlserver' })

    // Line 1: -- #Dialect="sqlserver"
    // Line 2: DECLARE @x INT = 1;
    // Line 3: -- #Dialect="bigquery"
    // Line 4: SELECT 1;
    const declOnlyFile = evaluateCrossEngineGuard({
      crossView: 'file',
      primaryText: serializeCrossEngineSql('DECLARE @x INT = 1;', 'SELECT 1;')
    })
    expect(declOnlyFile.bqViolations).toEqual([])
    expect(declOnlyFile.sqlViolations).toHaveLength(1)
    expect(declOnlyFile.sqlViolations[0]).toMatchObject({ line: 2, keyword: 'DECLARE', dialect: 'sqlserver' })
  })
})

describe('CrossEngineEditor surface', () => {
  it('renders Dual-Dialect Split, binds secondary editor, tracks onFocusCapture synchronously, auto-stacks <= 680px, and debounces guard markers', async () => {
    const resizeCallbacks: (() => void)[] = []
    let width = 900
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resizeCallbacks.push(cb) }
      observe() {}
      disconnect() {}
    })

    const { connections, documents, createdEditors, markerCalls, mount } = uiFixture()
    addSqlConnection(connections, 'sql-prod', 'prod-sql-01', { color: 'red', environment: 'Production', database: 'SalesDB' })
    addBqConnection(connections, 'bq-prod', 'analytics-prod', { color: 'orange', environment: 'Production', database: 'sales_dw' })

    const tab = documents.openMultiQuery({
      mode: 'cross',
      name: 'CrossCompare.sql',
      sql: 'SELECT 1;\nUPDATE dbo.Orders SET A = 1;\nDELETE FROM dbo.Orders;',
      bigQuerySql: 'SELECT 1;',
      targets: [
        { connectionId: 'sql-prod', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'bq-prod', provider: 'bigquery', database: 'sales_dw', enabled: true }
      ]
    })

    const primarySlot = createRef<HTMLDivElement>()
    const onActivate = vi.fn()
    const onOpenSingle = vi.fn()
    const primaryFake = makeFakeEditor(document.createElement('div'))
    documents.showIn(primaryFake.instance as never, tab.id, 'primary')

    vi.useFakeTimers()
    const { host } = await mount(createElement(CrossEngineEditor, {
      tabId: tab.id,
      visible: true,
      primarySlotRef: primarySlot,
      onActivate,
      onOpenInSingleEngine: onOpenSingle
    }))

    // Pane headers with dialect labels, target chips, and drag-and-drop data-cross-dialect attributes.
    const sqlPane = host.querySelector<HTMLElement>('.cross-engine-pane[data-cross-dialect="sqlserver"]')!
    const bqPane = host.querySelector<HTMLElement>('.cross-engine-pane[data-cross-dialect="bigquery"]')!
    expect(sqlPane).not.toBeNull()
    expect(bqPane).not.toBeNull()
    expect(sqlPane.textContent).toContain('Transact-SQL')
    expect(sqlPane.textContent).toContain('prod-sql-01')
    expect(bqPane.textContent).toContain('GoogleSQL')
    expect(bqPane.textContent).toContain('analytics-prod')

    // Secondary Monaco editor was created and bound to secondary model.
    expect(createdEditors).toHaveLength(1)
    expect(documents.editorOf(tab.id, 'secondary')).toBe(createdEditors[0]!.instance)

    // Synchronous activePane update via onFocusCapture.
    const bqBtn = bqPane.querySelector<HTMLButtonElement>('button')!
    await act(async () => { bqBtn.focus() })
    expect(documents.get(tab.id)?.activePane).toBe('secondary')
    expect(onActivate).toHaveBeenCalled()

    const sqlBtn = sqlPane.querySelector<HTMLButtonElement>('button')!
    await act(async () => { sqlBtn.focus() })
    expect(documents.get(tab.id)?.activePane).toBe('primary')

    // Initial read-only guard ran: markers set under varia-cross-engine-guard, collapsed into ONE summary strip.
    const sqlStrip = sqlPane.querySelector<HTMLElement>('.cross-engine-guard-strip')!
    expect(sqlStrip).not.toBeNull()
    expect(sqlStrip.textContent).toContain('Read-only guard (2 blocked, first on Line 2)')
    expect(bqPane.querySelector('.cross-engine-guard-strip')).toBeNull()
    expect(markerCalls.some(call => call.owner === crossEngineGuardOwner && call.markers.length === 2)).toBe(true)

    // Next blocked cycles through lines 2 -> 3 -> 2 in the primary editor.
    const nextBtn = sqlStrip.querySelector<HTMLButtonElement>('.cross-engine-guard-next')!
    await act(async () => { nextBtn.click() })
    expect(primaryFake.instance.setPosition).toHaveBeenLastCalledWith({ lineNumber: 2, column: 1 })
    await act(async () => { nextBtn.click() })
    expect(primaryFake.instance.setPosition).toHaveBeenLastCalledWith({ lineNumber: 3, column: 1 })

    // Open in SQL Server tab invokes callback with T-SQL content.
    const openBtn = sqlStrip.querySelector<HTMLButtonElement>('.cross-engine-guard-open')!
    await act(async () => { openBtn.click() })
    expect(onOpenSingle).toHaveBeenCalledWith('sqlserver', expect.stringContaining('UPDATE dbo.Orders'))

    // Typing in secondary model debounces guard evaluation by 150 ms.
    markerCalls.length = 0
    const secondaryModel = documents.getSecondaryModel(tab.id)! as unknown as { edit(text: string): void }
    await act(async () => { secondaryModel.edit('DROP TABLE sales_dw.orders;') })
    expect(bqPane.querySelector('.cross-engine-guard-strip')).toBeNull()
    await act(async () => { vi.advanceTimersByTime(crossEngineGuardDebounceMs - 10) })
    expect(bqPane.querySelector('.cross-engine-guard-strip')).toBeNull()
    await act(async () => { vi.advanceTimersByTime(20) })
    expect(bqPane.querySelector('.cross-engine-guard-strip')?.textContent).toContain('Read-only guard (1 blocked, first on Line 1)')

    // Auto-stacking when container width <= 680 px.
    const rootEl = host.querySelector<HTMLElement>('.cross-engine-editor')!
    Object.defineProperty(rootEl, 'clientWidth', { configurable: true, get: () => width })
    const panes = () => host.querySelector<HTMLElement>('.cross-engine-panes')!
    width = 640
    await act(async () => { resizeCallbacks.forEach(cb => cb()) })
    expect(panes().dataset.layout).toBe('vertical')
    // Manual toggle overrides back to horizontal.
    const stackBtn = host.querySelector<HTMLButtonElement>('.cross-engine-stack-btn')!
    await act(async () => { stackBtn.click() })
    expect(panes().dataset.layout).toBe('horizontal')

    // Switch to Cross-Engine File mode: secondary editor unmounts, calm info strip shows, guard remains active across both sections.
    const fileBtn = [...host.querySelectorAll<HTMLButtonElement>('.cross-engine-view-btn')].find(b => b.textContent?.includes('#Dialect File'))!
    await act(async () => { fileBtn.click() })
    expect(documents.get(tab.id)?.crossView).toBe('file')
    expect(documents.editorOf(tab.id, 'secondary')).toBeUndefined()
    expect(host.textContent).toContain('Split view has per-dialect IntelliSense and syntax checking.')
    const fileGuardStrip = host.querySelector<HTMLElement>('.cross-engine-guard-strip[data-guard-scope="file"]')!
    expect(fileGuardStrip).not.toBeNull()
    expect(fileGuardStrip.textContent).toContain('3 blocked')
  })
})

describe('MultiTargetPopover', () => {
  it('portals to body, lists grouped servers + disconnected Reconnect, filters > 8 targets, applies shared SQL database to all, and locks while executing', async () => {
    const { connections, documents, databaseList, queries, commands, safetyPrompts, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'prod-sql-01', { color: 'red', environment: 'Production', database: 'SalesDB' })
    addSqlConnection(connections, 'sql-2', 'stage-sql-01', { color: 'blue', environment: 'Staging', database: 'master' })
    addBqConnection(connections, 'bq-1', 'analytics-prod', { color: 'orange', environment: 'Production', database: 'sales_dw' })

    const dbMap = new Map<string, readonly DatabaseInfo[]>([
      ['sql-1', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }, { name: 'Reporting', isSystem: false, isSnapshot: false }, { name: 'master', isSystem: true, isSnapshot: false }]],
      ['sql-2', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }, { name: 'master', isSystem: true, isSnapshot: false }]],
      ['bq-1', [{ name: 'sales_dw', isSystem: false, isSnapshot: false }]]
    ])
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'get').mockImplementation(id => dbMap.get(id) ?? [])
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'cross',
      name: 'Cross.sql',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'bq-1', provider: 'bigquery', database: 'sales_dw', enabled: true },
        { provider: 'sqlserver', database: 'SalesDB', enabled: true, lastServer: 'offline-sql-03' }
      ]
    })

    const onReconnect = vi.fn()
    const { host, rerender } = await mount(createElement(MultiTargetPopover, { tabId: tab.id, onReconnectTarget: onReconnect }))
    const trigger = host.querySelector<HTMLButtonElement>('.multi-target-trigger')!
    expect(trigger.getAttribute('aria-label')).toContain('2/3 SQL Servers + 1 BigQuery · 1 disconnected (2 PROD)')

    // Open popover -> portaled into document.body with grouped SQL Server & BigQuery sections + disconnected target.
    await act(async () => { trigger.click() })
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('SQL Server (Transact-SQL)')
    expect(dialog.textContent).toContain('BigQuery (GoogleSQL)')
    expect(dialog.textContent).toContain('offline-sql-03')
    expect(dialog.textContent).toContain('Disconnected')

    // Shared SQL databases include SalesDB and master -> "Apply Database to All" updates both enabled SQL Server targets.
    expect(findSharedSqlDatabases(tab.multiTargets!, connections.getSnapshot(), dbMap)).toEqual(['SalesDB', 'master'])
    const applyBtn = dialog.querySelector<HTMLButtonElement>('.multi-target-apply-btn')!
    expect(applyBtn).not.toBeNull()
    await act(async () => { applyBtn.click() })
    const updated = documents.get(tab.id)!.multiTargets!
    expect(updated.filter(t => t.enabled && t.provider === 'sqlserver').map(t => t.database)).toEqual(['SalesDB', 'SalesDB', 'SalesDB'])

    // One-click Reconnect invokes handler for disconnected target.
    const reconnectBtn = dialog.querySelector<HTMLButtonElement>('.multi-target-reconnect')!
    await act(async () => { reconnectBtn.click() })
    expect(onReconnect).toHaveBeenCalledTimes(1)

    // Add > 8 connections -> quick filter input appears and filters rows.
    await act(async () => {
      for (let i = 3; i <= 10; i++) {
        addSqlConnection(connections, `sql-${i}`, `extra-sql-${i}`, { database: 'master' })
      }
    })
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const filterInput = document.body.querySelector<HTMLInputElement>('.multi-target-filter input')!
    expect(filterInput).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(filterInput, 'extra-sql-10')
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(document.body.querySelectorAll('.multi-target-row')).toHaveLength(1)

    // While executing, interactive controls are disabled.
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: { queryId: 'r1', connectionId: 'sql-1', startedAt: 100 } } } as never)
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    const openDialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    expect(openDialog.textContent).toContain('locked while this query is executing')
    for (const cb of openDialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      expect(cb.disabled).toBe(true)
    }
    // Nothing runs yet while the query is checked or a prompt waits for its answer: the notice says what unlocks the targets.
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: { queryId: 'r1', connectionId: 'sql-1', startedAt: 100, gated: true } } } as never)
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(openDialog.querySelector('.multi-target-notice')!.textContent).toBe('Targets are locked while this query is being checked.')
    const answer = new AbortController()
    void safetyPrompts.ask({ tabId: tab.id, groups: [{ label: 'sql-1', provider: 'sqlserver', statements: [] }] }, answer.signal)
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(openDialog.querySelector('.multi-target-notice')!.textContent).toBe('Targets are locked until you answer the prompt.')
    answer.abort()
    expect(commands).toBeDefined()
  })

  it('bounds lazy database-list loads to configured concurrency', async () => {
    let active = 0
    let peak = 0
    const resolvers: (() => void)[] = []
    const task = loadDatabaseListsBounded(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], () => {
      active++
      peak = Math.max(peak, active)
      return new Promise<void>(resolve => {
        resolvers.push(() => { active--; resolve() })
      })
    }, 3)
    expect(peak).toBe(3)
    expect(active).toBe(3)
    while (resolvers.length) {
      resolvers.shift()!()
      await Promise.resolve()
    }
    await task.promise
    expect(peak).toBe(3)
    expect(active).toBe(0)
  })
})

describe('Multi-server QueryBar, DocumentTab & QueryStatusBar', () => {
  it('renders multi-server QueryBar with Both dialects, SELECT-only pill, MultiTargetPopover, and hides single-server plan controls', async () => {
    const { connections, documents, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'prod-sql-01', { color: 'red', environment: 'Production', database: 'SalesDB' })
    addBqConnection(connections, 'bq-1', 'analytics-prod', { color: 'orange', environment: 'Production', database: 'sales_dw' })

    const crossTab = documents.openMultiQuery({
      mode: 'cross',
      name: 'Cross.sql',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'bq-1', provider: 'bigquery', database: 'sales_dw', enabled: true }
      ]
    })

    const barView = await mount(createElement(QueryBar, { tabId: crossTab.id }))
    expect(barView.host.querySelector('.query-scope')?.textContent).toBe('Both dialects')
    expect(barView.host.querySelector('.query-readonly-pill')?.textContent).toContain('SELECT-only')
    expect(barView.host.querySelector('.plan-menu-trigger')).toBeNull()
    expect(barView.host.querySelector('.multi-target-trigger')?.textContent).toContain('1 SQL Server + 1 BigQuery')
    expect(barView.host.querySelector<HTMLButtonElement>('button[aria-label="Execute"]')?.disabled).toBe(false)
  })

  it('renders DocumentTab with stacked 8px swatches, --tab-accent + data-tab-accent (no inline borderTopColor), and PROD badge', async () => {
    const { connections, documents, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'prod-sql-01', { color: 'red', environment: 'Production' })
    addSqlConnection(connections, 'sql-2', 'stage-sql-01', { color: 'blue', environment: 'Staging' })
    addSqlConnection(connections, 'sql-3', 'dev-sql-01', { color: 'green', environment: 'Development' })

    const tab = documents.openMultiQuery({
      mode: 'same',
      name: 'SchemaAudit.sql',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-3', provider: 'sqlserver', database: 'SalesDB', enabled: true }
      ]
    })

    const props = {
      api: { id: tab.id, isVisible: true, location: { type: 'grid' }, onDidVisibilityChange: () => ({ dispose: () => {} }) },
      containerApi: { onDidLayoutChange: () => ({ dispose: () => {} }) }
    } as unknown as IDockviewPanelHeaderProps

    const view = await mount(createElement(DocumentTab, props))
    const tabEl = view.host.querySelector<HTMLElement>('.query-tab')!
    expect(tabEl.hasAttribute('data-tab-accent')).toBe(true)
    expect(tabEl.style.getPropertyValue('--tab-accent')).toBe('var(--varia-connection-red)')
    expect(tabEl.style.borderTopColor).toBe('')
    expect(view.host.querySelectorAll('.tab-swatch')).toHaveLength(3)
    expect(view.host.querySelector('.environment-tag')?.textContent).toContain('PROD')
    expect(view.host.querySelector('.tab-multi-summary')?.textContent).toContain('3 SQL Servers')
  })

  it('marks every target with a square swatch, neutral for a server without a color, so none is missing or reads as the online dot', async () => {
    const { connections, documents, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'dev-sql-01', { color: 'green' })
    addSqlConnection(connections, 'sql-2', 'plain-sql-02', {})
    const tab = documents.openMultiQuery({ mode: 'same', targets: ['sql-1', 'sql-2'].map(connectionId => ({ connectionId, provider: 'sqlserver' as const, database: 'master', enabled: true })) })
    const api = { id: tab.id, isVisible: true, location: { type: 'grid' }, onDidVisibilityChange: () => ({ dispose: () => {} }) }
    const drawn = (root: ParentNode, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)].map(swatch => swatch.style.background)
    const expected = ['var(--varia-connection-green)', 'var(--varia-connection-default)']
    const header = await mount(createElement(DocumentTab, { api, containerApi: { onDidLayoutChange: () => ({ dispose: () => {} }) } } as unknown as IDockviewPanelHeaderProps))
    expect(drawn(header.host, '.tab-swatch')).toEqual(expected)
    const bar = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(drawn(bar.host, '.multi-swatch')).toEqual(expected)
    await act(async () => { bar.host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    expect(drawn(document.body, '.multi-target-popover .multi-target-swatch').sort()).toEqual([...expected].sort())
  })

  it('renders multi-server status in QueryStatusBar ("3 SQL Servers (1 PROD) · Ready", "2 of 3 connected", "1 SQL Server + 1 BigQuery · Read-only")', async () => {
    const { connections, documents, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'prod-sql-01', { color: 'red', environment: 'Production' })
    addSqlConnection(connections, 'sql-2', 'stage-sql-01', { color: 'blue', environment: 'Staging' })
    addSqlConnection(connections, 'sql-3', 'dev-sql-01', { color: 'green', environment: 'Development' })
    addBqConnection(connections, 'bq-1', 'analytics-prod', { color: 'orange', environment: 'Production' })

    const sameTab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-3', provider: 'sqlserver', database: 'SalesDB', enabled: true }
      ]
    })
    const readyView = await mount(createElement(QueryStatusBar, { tab: sameTab, variant: 'bar' }))
    expect(readyView.host.textContent).toContain('3 SQL Servers (1 PROD) · Ready')
    expect(readyView.host.querySelector('.query-status-environment')?.textContent).toContain('PROD')

    const partialTab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { provider: 'sqlserver', database: 'SalesDB', enabled: true, lastServer: 'offline-sql-03' }
      ]
    })
    const partialView = await mount(createElement(QueryStatusBar, { tab: partialTab, variant: 'segment' }))
    expect(partialView.host.textContent).toContain('2 of 3 connected')

    const crossTab = documents.openMultiQuery({
      mode: 'cross',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'bq-1', provider: 'bigquery', database: 'sales_dw', enabled: true }
      ]
    })
    const crossView = await mount(createElement(QueryStatusBar, { tab: crossTab, variant: 'segment' }))
    expect(crossView.host.textContent).toContain('1 SQL Server + 1 BigQuery (2 PROD) · Read-only')

    expect(multiTargetTriggerSummary(crossTab, connections.getSnapshot(), []).ready).toBe(true)
  })
})

describe('Dual-pane GoToLineDialog, BookmarkService & ServerDropLayer', () => {
  it('jumps GoToLineDialog inside the focused secondary GoogleSQL pane', async () => {
    const { documents, mount } = uiFixture()
    const tab = documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1;\nSELECT 2;',
      bigQuerySql: 'SELECT 10;\nSELECT 20;\nSELECT 30;\nSELECT 40;',
      targets: []
    })
    const secondaryFake = makeFakeEditor(document.createElement('div'))
    documents.bindSecondaryEditor(secondaryFake.instance as never, tab.id)
    documents.setActivePane(tab.id, 'secondary')

    const { host } = await mount(createElement(GoToLineDialog, { request: { tabId: tab.id, lineCount: 4, line: 1 } }))
    const input = host.querySelector<HTMLInputElement>('#go-to-line-input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '3')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const form = host.querySelector<HTMLFormElement>('form')!
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(secondaryFake.instance.setPosition).toHaveBeenCalledWith({ lineNumber: 3, column: 1 })
    expect(secondaryFake.instance.focus).toHaveBeenCalled()
  })

  it('tracks bookmarks independently per pane on Cross-Engine Split tabs and clears cleanly on Split ↔ File toggle', () => {
    class FakeBmModel implements BookmarkModel {
      readonly decorations = new Map<string, { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }>()
      private seq = 0
      constructor(public lineCount = 20) {}
      deltaDecorations(old: string[], added: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } }[]) {
        for (const id of old) this.decorations.delete(id)
        return added.map(item => { const id = `d${++this.seq}`; this.decorations.set(id, item.range); return id })
      }
      getDecorationRange(id: string) { return this.decorations.get(id) ?? null }
      getLineCount() { return this.lineCount }
    }
    const primaryModel = new FakeBmModel(20)
    const secondaryModel = new FakeBmModel(20)
    const events = new EventBus()
    let crossView: 'split' | 'file' = 'split'
    let activePane: 'primary' | 'secondary' = 'primary'
    let primaryLine = 1
    let secondaryLine = 1
    const primaryEditor: BookmarkEditor = {
      getModel: () => primaryModel,
      getPosition: () => ({ lineNumber: primaryLine, column: 1 }),
      setPosition: p => { primaryLine = p.lineNumber },
      revealLineInCenterIfOutsideViewport: () => {},
      focus: () => {}
    }
    const secondaryEditor: BookmarkEditor = {
      getModel: () => secondaryModel,
      getPosition: () => ({ lineNumber: secondaryLine, column: 1 }),
      setPosition: p => { secondaryLine = p.lineNumber },
      revealLineInCenterIfOutsideViewport: () => {},
      focus: () => {}
    }
    const docs = {
      getSnapshot: () => ({ documents: [{ id: 'x', multiMode: 'cross' as const, crossView, activePane }], activeId: 'x' }),
      getModel: () => primaryModel,
      getSecondaryModel: () => crossView === 'split' ? secondaryModel : undefined,
      activeModel: () => crossView === 'split' && activePane === 'secondary' ? secondaryModel : primaryModel,
      editorOf: (_id: string, pane?: 'primary' | 'secondary') => pane === 'secondary' ? secondaryEditor : primaryEditor,
      setActivePane: (_id: string, pane: 'primary' | 'secondary') => { activePane = pane },
      activate: () => {},
      get boundEditor() { return crossView === 'split' && activePane === 'secondary' ? secondaryEditor : primaryEditor }
    }
    const service = new BookmarkService(docs, events)
    primaryLine = 4; service.toggle()
    activePane = 'secondary'; secondaryLine = 7; service.toggle()
    expect(service.lines('x', 'primary')).toEqual([4])
    expect(service.lines('x', 'secondary')).toEqual([7])
    expect(service.getSnapshot().counts).toEqual({ x: 2 })

    // Next Bookmark from primary line 4 jumps into secondary line 7, then wraps back to primary line 4.
    activePane = 'primary'; primaryLine = 4
    service.go(1, 'document')
    expect(activePane).toBe('secondary')
    expect(secondaryLine).toBe(7)
    service.go(1, 'document')
    expect(activePane).toBe('primary')
    expect(primaryLine).toBe(4)

    // Toggling Split -> File clears decorations cleanly and zeros counts.
    crossView = 'file'
    events.emit({ type: 'documents.changed' })
    expect(primaryModel.decorations.size).toBe(0)
    expect(service.getSnapshot().counts).toEqual({})
    service.dispose()
  })

  it('recognizes [data-cross-dialect] panes in placeOf and handles additive / wrong-dialect drops cleanly', async () => {
    document.body.innerHTML = `<div id="root">
      <div class="cross-engine-pane" data-cross-dialect="sqlserver" data-document-id="cross-1"><div id="sql-code"></div></div>
      <div class="cross-engine-pane" data-cross-dialect="bigquery" data-document-id="cross-1"><div id="bq-code"></div></div>
    </div>`
    const root = document.getElementById('root')!
    expect(placeOf(root, document.getElementById('sql-code'))).toMatchObject({ place: 'editor', tabId: 'cross-1', dialect: 'sqlserver' })
    expect(placeOf(root, document.getElementById('bq-code'))).toMatchObject({ place: 'editor', tabId: 'cross-1', dialect: 'bigquery' })

    const sqlDrag: ServerDrag = { connectionId: 'sql-2', label: 'stage-sql-01', server: 'stage-sql-01' }
    const bqDrag: ServerDrag = { connectionId: 'bq-1', label: 'analytics-prod', server: 'analytics-prod' }
    const idle = { running: false, live: true, busy: false }

    const sameDoc = {
      database: '',
      multiMode: 'same' as const,
      multiTargets: [{ connectionId: 'sql-1', provider: 'sqlserver' as const, database: 'SalesDB', enabled: true }]
    }
    expect(dropVerdict(sameDoc, sqlDrag, idle, { dragProvider: 'sqlserver' })).toBe(verdicts.addTarget)
    expect(dropVerdict(sameDoc, bqDrag, idle, { dragProvider: 'bigquery' })).toBe(verdicts.wrongEngine)

    const crossDoc = {
      database: '',
      multiMode: 'cross' as const,
      multiTargets: [{ connectionId: 'sql-1', provider: 'sqlserver' as const, database: 'SalesDB', enabled: true }]
    }
    expect(dropVerdict(crossDoc, bqDrag, idle, { dragProvider: 'bigquery', dropDialect: 'bigquery' })).toBe(verdicts.addTarget)
    expect(dropVerdict(crossDoc, bqDrag, idle, { dragProvider: 'bigquery', dropDialect: 'sqlserver' })).toBe(verdicts.wrongDialectPane)

    // ServerDropService additively adds target onto multi-server tab.
    const { connections, documents, targets, queries } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'prod-sql-01', { database: 'SalesDB' })
    addSqlConnection(connections, 'sql-2', 'stage-sql-01', { database: 'Reporting' })
    const multiTab = documents.openMultiQuery({
      mode: 'same',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true }]
    })
    const dropService = new ServerDropService({ documents, queries, targets, connections })
    dropService.start(sqlDrag)
    expect(await dropService.moveQuery(multiTab.id, { left: 0, top: 0, width: 100, height: 24 })).toBe(true)
    expect(documents.get(multiTab.id)?.multiTargets?.map(t => [t.connectionId, t.database])).toEqual([
      ['sql-1', 'SalesDB'],
      ['sql-2', 'Reporting']
    ])
  })
})

describe('Round 1 Editor Surfaces regressions', () => {
  it('names logins and billing caps in target chips, checkbox labels and tooltips', async () => {
    const { connections, documents, mount } = uiFixture()
    for (const login of ['alex', 'sam']) connections.add(
      { ...connectionInfo(login), server: 'sql', login }, { ...connectionOptions, server: 'sql', username: login })
    for (const id of ['limited', 'default']) connections.add(
      { ...connectionInfo(id), server: 'analytics', providerId: 'bigquery' },
      { provider: 'bigquery', project: 'analytics', authentication: 'gcloud', maximumBytesBilled: id === 'limited' ? 10 * 2 ** 30 : undefined })
    const tab = documents.openMultiQuery({
      mode: 'cross',
      targets: connections.getSnapshot().map(conn => ({ connectionId: conn.id, provider: conn.providerId === 'bigquery' ? 'bigquery' : 'sqlserver', database: conn.database, enabled: true }))
    })
    const names = ['sql (alex)', 'sql (sam)', 'analytics (10 GiB)', 'analytics (Use Options)']
    expect(resolveMultiTargets(tab, connections.getSnapshot(), []).map(item => item.name)).toEqual(expect.arrayContaining(names))
    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    for (const name of names) {
      expect(document.body.querySelector(`.multi-target-popover [aria-label="Disable ${name}"]`)).not.toBeNull()
      expect(document.body.querySelector(`.multi-target-name[title*="${name}"]`)).not.toBeNull()
    }
  })
  it('Finding 1: resolves live strictly from attached handle and re-attaches detached targetId in-place when checked', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-live', 'Prod Primary', { color: 'red', environment: 'Production', database: 'SalesDB' })
    const liveConn = connections.get('sql-live')!
    const sharedTargetId = liveConn.targetId!
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([['sql-live', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }]]]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [{ targetId: sharedTargetId, provider: 'sqlserver', database: 'SalesDB', enabled: true, attachWanted: false }]
    })

    // Detached target must NOT resolve as live even though a live connection shares its targetId, while still inheriting metadata.
    const resolved = resolveMultiTargets(tab, connections.getSnapshot(), [])
    expect(resolved).toHaveLength(1)
    expect(resolved[0]).toMatchObject({ live: false, connection: undefined, name: 'Prod Primary', color: 'red', environment: 'Production' })
    expect(multiTargetTriggerSummary(tab, connections.getSnapshot(), [])).toMatchObject({ enabledCount: 1, connectedCount: 0, ready: false })

    // In MultiTargetPopover, the live row is unchecked until clicked, and clicking re-attaches in-place without duplicating.
    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const checkbox = document.body.querySelector<HTMLInputElement>('.multi-target-popover input[type="checkbox"]')!
    expect(checkbox.checked).toBe(false)
    await act(async () => { checkbox.click() })
    const updated = documents.get(tab.id)!.multiTargets!
    expect(updated).toHaveLength(1)
    expect(updated[0]).toMatchObject({ targetId: sharedTargetId, connectionId: 'sql-live', attachWanted: true, enabled: true })
  })

  it('Finding 2: reconnectRow checks commands.isEnabled and inExplorer before connection.reconnect, otherwise falls back to connection.connect', async () => {
    const { connections, documents, commands, mount } = uiFixture()
    // Connection 1: lost + in explorer -> reconnect enabled -> runs connection.reconnect.
    addSqlConnection(connections, 'sql-lost-in', 'Lost In Explorer')
    // Connection 2: lost + removed from explorer (inExplorer: false) -> falls back to connection.connect.
    addSqlConnection(connections, 'sql-lost-out', 'Lost Hidden')
    // Mark connections lost via snapshot mock so inExplorer flags are exact.
    const baseConns = connections.getSnapshot()
    const mockedConns = [
      { ...baseConns[0]!, lost: true as const, inExplorer: true },
      { ...baseConns[1]!, lost: true as const, inExplorer: false }
    ]
    vi.spyOn(connections, 'getSnapshot').mockReturnValue(mockedConns)

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-lost-in', provider: 'sqlserver', database: 'master', enabled: true, lastServer: 'Lost In Explorer' },
        { connectionId: 'sql-lost-out', provider: 'sqlserver', database: 'master', enabled: true, lastServer: 'Lost Hidden' },
        { provider: 'sqlserver', database: 'master', enabled: true, lastServer: 'Restored Target' }
      ]
    })

    const isEnabled = vi.spyOn(commands, 'isEnabled').mockReturnValue(true)
    const execute = vi.spyOn(commands, 'execute').mockResolvedValue(true)

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    const open = async () => { await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() }) }

    // 1. Lost + inExplorer + command enabled -> connection.reconnect.
    await open()
    let buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.multi-target-reconnect')]
    expect(buttons).toHaveLength(3)
    await act(async () => { buttons[0]!.click() })
    expect(isEnabled).toHaveBeenCalledWith('connection.reconnect', expect.objectContaining({ target: expect.objectContaining({ kind: 'explorer' }) }))
    expect(execute).toHaveBeenLastCalledWith('connection.reconnect', expect.any(Object), 'toolbar')

    // 2. Lost + inExplorer, but command disabled -> falls back to connection.connect.
    isEnabled.mockReturnValue(false)
    await open()
    buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.multi-target-reconnect')]
    await act(async () => { buttons[0]!.click() })
    expect(execute).toHaveBeenLastCalledWith('connection.connect', undefined, 'toolbar')

    // 3. Lost + inExplorer === false -> skips connection.reconnect and falls back to connection.connect.
    isEnabled.mockReturnValue(true)
    execute.mockClear()
    await open()
    buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.multi-target-reconnect')]
    await act(async () => { buttons[1]!.click() })
    expect(execute).toHaveBeenCalledWith('connection.connect', undefined, 'toolbar')

    // 4. Restored target without connection -> falls back to connection.connect.
    execute.mockClear()
    await open()
    buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.multi-target-reconnect')]
    await act(async () => { buttons[2]!.click() })
    expect(execute).toHaveBeenCalledWith('connection.connect', undefined, 'toolbar')
  })

  it('Finding 3: Open in BigQuery / SQL Server tab never opens a multi-server tab for single-engine opening and skips non-live handles', async () => {
    const { connections, documents, mount } = uiFixture()
    addSqlConnection(connections, 'sql-live', 'prod-sql', { database: 'SalesDB' })
    addBqConnection(connections, 'bq-dead', 'dead-bq', { database: 'sales_dw' })
    vi.spyOn(connections, 'isLive').mockImplementation(id => id === 'sql-live')

    const tab = documents.openMultiQuery({
      mode: 'cross',
      name: 'Audit.sql',
      sql: 'UPDATE dbo.Orders SET A = 1;',
      bigQuerySql: 'DROP TABLE sales_dw.orders;',
      targets: [
        { connectionId: 'sql-live', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'bq-dead', provider: 'bigquery', database: 'sales_dw', enabled: true }
      ]
    })

    const primarySlot = createRef<HTMLDivElement>()
    const openMultiSpy = vi.spyOn(documents, 'openMultiQuery')
    const { host } = await mount(createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot }))

    // BigQuery target is NOT live -> opens single-server BigQuery tab via reopen (no multiMode, no dead connectionId).
    const bqOpenBtn = host.querySelector<HTMLButtonElement>('.cross-engine-pane[data-cross-dialect="bigquery"] .cross-engine-guard-open')!
    await act(async () => { bqOpenBtn.click() })
    expect(openMultiSpy).not.toHaveBeenCalled()
    const openedBq = documents.active!
    expect(openedBq.name).toBe('Audit_BigQuery.sql')
    expect(openedBq.multiMode).toBeUndefined()
    expect(openedBq.provider).toBe('bigquery')
    expect(openedBq.connectionId).toBeUndefined()
    expect(documents.getText(openedBq.id)).toContain('DROP TABLE sales_dw.orders')

    // Zero BigQuery targets case also opens a single-server BigQuery tab via reopen.
    await act(async () => {
      documents.setMultiTargets(tab.id, [{ connectionId: 'sql-live', provider: 'sqlserver', database: 'SalesDB', enabled: true }])
      documents.activate(tab.id)
    })
    await act(async () => { bqOpenBtn.click() })
    expect(openMultiSpy).not.toHaveBeenCalled()
    const openedEmptyBq = documents.active!
    expect(openedEmptyBq.multiMode).toBeUndefined()
    expect(openedEmptyBq.provider).toBe('bigquery')
    expect(openedEmptyBq.database).toBe('')
    expect(openedEmptyBq.connectionId).toBeUndefined()

    // Live SQL Server target opens single-server SQL Server tab attached to the live handle.
    documents.activate(tab.id)
    const sqlOpenBtn = host.querySelector<HTMLButtonElement>('.cross-engine-pane[data-cross-dialect="sqlserver"] .cross-engine-guard-open')!
    await act(async () => { sqlOpenBtn.click() })
    expect(openMultiSpy).not.toHaveBeenCalled()
    const openedSql = documents.active!
    expect(openedSql.name).toBe('Audit_SqlServer.sql')
    expect(openedSql.multiMode).toBeUndefined()
    expect(openedSql.connectionId).toBe('sql-live')
    expect(openedSql.database).toBe('SalesDB')
  })

  it('Finding 4: CrossEngineEditor calls AreaContext.syncStatus on secondary editor bind, focus, and unbind', async () => {
    const { documents, createdEditors, mount } = uiFixture()
    const tab = documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1;',
      bigQuerySql: 'SELECT 2;',
      targets: []
    })
    const syncStatus = vi.fn()
    const area = { mount: vi.fn(), unmount: vi.fn(), syncStatus }
    const primarySlot = createRef<HTMLDivElement>()

    const { host } = await mount(
      createElement(AreaContext.Provider, {
        value: area,
        children: createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot })
      })
    )
    expect(syncStatus).toHaveBeenCalledTimes(1)

    await act(async () => { createdEditors[0]!.triggerFocusWidget() })
    expect(syncStatus).toHaveBeenCalledTimes(2)
    expect(documents.get(tab.id)?.activePane).toBe('secondary')

    // Switching Split -> File unbinds secondary editor and calls syncStatus again.
    const fileBtn = [...host.querySelectorAll<HTMLButtonElement>('.cross-engine-view-btn')].find(b => b.textContent?.includes('#Dialect File'))!
    await act(async () => { fileBtn.click() })
    expect(syncStatus).toHaveBeenCalledTimes(3)
  })

  it('Finding 6: MultiTargetPopover skips already-loaded empty BigQuery projects, keys effect on liveIds, and deduplicates in-flight reloads on focus', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addBqConnection(connections, 'bq-empty', 'Empty Project', { database: '' })
    addSqlConnection(connections, 'sql-pending', 'Pending SQL', { database: 'master' })

    let resolvePending!: () => void
    const dbMap = new Map<string, readonly DatabaseInfo[]>([
      ['bq-empty', []]
    ])
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'get').mockImplementation(id => dbMap.get(id) ?? [])
    const reload = vi.spyOn(databaseList, 'reload').mockImplementation(id => {
      if (id === 'sql-pending') return new Promise<void>(resolve => { resolvePending = resolve })
      return Promise.resolve()
    })

    const tab = documents.openMultiQuery({
      mode: 'cross',
      targets: [
        { connectionId: 'bq-empty', provider: 'bigquery', database: '', enabled: true },
        { connectionId: 'sql-pending', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })

    const { host, rerender } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })

    // bq-empty is already in snapshot (with 0 datasets) -> must NOT reload; sql-pending reloads once.
    expect(reload).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledWith('sql-pending')

    // Focusing sql-pending's <select> while reload is in flight must NOT fire a duplicate reload and keeps loading state.
    const sqlSelect = document.body.querySelector<HTMLSelectElement>('select[aria-label="Pending SQL Database"]')!
    expect(sqlSelect.title).toBe('Loading…')
    await act(async () => { sqlSelect.dispatchEvent(new FocusEvent('focus', { bubbles: true })) })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(sqlSelect.title).toBe('Loading…')

    // Settle sql-pending reload.
    await act(async () => { resolvePending(); await Promise.resolve() })
    expect(sqlSelect.title).toBe('Database: master')

    // Swap sql-pending out and add sql-new (same live row count!) -> liveIdsKey changes and triggers reload for sql-new.
    await act(async () => {
      connections.remove('sql-pending')
      addSqlConnection(connections, 'sql-new', 'New SQL', { database: 'master' })
    })
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(reload).toHaveBeenCalledWith('sql-new')
  })

  it('Finding 7: traps Tab and Shift+Tab inside the open MultiTargetPopover dialog', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'prod-sql-01', { database: 'master' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([['sql-1', [{ name: 'master', isSystem: true, isSnapshot: false }]]]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover[role="dialog"]')!
    const focusables = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')]
    for (const el of focusables) {
      vi.spyOn(el, 'getClientRects').mockReturnValue([{ width: 10, height: 10 }] as unknown as DOMRectList)
    }
    const first = focusables[0]!
    const last = focusables.at(-1)!

    // Tab on last control wraps to first.
    last.focus()
    expect(document.activeElement).toBe(last)
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => { last.dispatchEvent(tabEvent) })
    expect(tabEvent.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    // Shift+Tab on first control wraps to last.
    const shiftTabEvent = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    await act(async () => { first.dispatchEvent(shiftTabEvent) })
    expect(shiftTabEvent.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
  })

  it('Finding 9: Apply Database to All only updates live enabled SQL Server targets using each server\'s canonical casing', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL One', { database: 'master' })
    addSqlConnection(connections, 'sql-2', 'SQL Two', { database: 'master' })
    const dbMap = new Map<string, readonly DatabaseInfo[]>([
      ['sql-1', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }, { name: 'master', isSystem: true, isSnapshot: false }]],
      ['sql-2', [{ name: 'salesdb', isSystem: false, isSnapshot: false }, { name: 'master', isSystem: true, isSnapshot: false }]]
    ])
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'get').mockImplementation(id => dbMap.get(id) ?? [])
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    expect(canonicalDatabaseName('sql-2', 'SalesDB', dbMap)).toBe('salesdb')

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'master', enabled: true },
        { provider: 'sqlserver', database: 'ArchiveDB', enabled: true, lastServer: 'offline-sql' }
      ]
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const sharedSelect = document.body.querySelector<HTMLSelectElement>('.multi-target-shared-select')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
      setter.call(sharedSelect, 'SalesDB')
      sharedSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { document.body.querySelector<HTMLButtonElement>('.multi-target-apply-btn')!.click() })

    const updated = documents.get(tab.id)!.multiTargets!
    expect(updated.map(t => t.database)).toEqual(['SalesDB', 'salesdb', 'ArchiveDB'])
  })

  it('Finding 10: GoToLineDialog captures expectedModel on mount and refuses to jump if active pane changes before OK', async () => {
    const { documents, mount } = uiFixture()
    const tab = documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1;\nSELECT 2;',
      bigQuerySql: 'SELECT 10;\nSELECT 20;\nSELECT 30;\nSELECT 40;',
      targets: []
    })
    const primaryFake = makeFakeEditor(document.createElement('div'))
    const secondaryFake = makeFakeEditor(document.createElement('div'))
    documents.showIn(primaryFake.instance as never, tab.id, 'primary')
    documents.bindSecondaryEditor(secondaryFake.instance as never, tab.id)
    documents.setActivePane(tab.id, 'secondary')

    const { host } = await mount(createElement(GoToLineDialog, { request: { tabId: tab.id, lineCount: 4, line: 1 } }))
    // Switch activePane to primary while Go To Line is still open.
    await act(async () => { documents.setActivePane(tab.id, 'primary') })

    const input = host.querySelector<HTMLInputElement>('#go-to-line-input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '2')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const form = host.querySelector<HTMLFormElement>('form')!
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(primaryFake.instance.setPosition).not.toHaveBeenCalled()
    expect(secondaryFake.instance.setPosition).not.toHaveBeenCalled()
  })

  it('Finding 11: MultiTargetPopover enforces 32-target cap against enabled targets, prunes disabled entries on add, and CrossEngineEditor chip remove deletes target', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    const dbMap = new Map<string, readonly DatabaseInfo[]>()
    for (let i = 1; i <= maxMultiTargets + 1; i++) {
      addSqlConnection(connections, `sql-${i}`, `Server ${i}`, { database: 'master' })
      dbMap.set(`sql-${i}`, [{ name: 'master', isSystem: true, isSnapshot: false }])
    }
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const initialTargets = [
      ...Array.from({ length: maxMultiTargets - 1 }, (_, i) => ({
        connectionId: `sql-${i + 1}`, provider: 'sqlserver' as const, database: 'master', enabled: true
      })),
      { connectionId: `sql-${maxMultiTargets}`, provider: 'sqlserver' as const, database: 'master', enabled: false }
    ]
    const tab = documents.openMultiQuery({ mode: 'same', targets: initialTargets })

    // 31 enabled + 1 disabled (= 32 stored): adding sql-33 is allowed and prunes the disabled sql-32 entry.
    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const cb33 = document.body.querySelector<HTMLInputElement>('input[aria-label="Enable Server 33"]')!
    expect(cb33.disabled).toBe(false)
    await act(async () => { cb33.click() })
    const afterAdd = documents.get(tab.id)!.multiTargets!
    expect(afterAdd).toHaveLength(maxMultiTargets)
    expect(afterAdd.filter(t => t.enabled)).toHaveLength(maxMultiTargets)
    expect(afterAdd.some(t => t.connectionId === 'sql-33')).toBe(true)
    expect(afterAdd.some(t => t.connectionId === `sql-${maxMultiTargets}`)).toBe(false)

    // At 32 enabled targets, unchecked sql-32 is now disabled.
    const cb32 = document.body.querySelector<HTMLInputElement>('input[aria-label="Enable Server 32"]')!
    expect(cb32.disabled).toBe(true)

    // CrossEngineEditor chip remove deletes the target entry cleanly instead of leaving a disabled slot.
    let crossTab!: ReturnType<typeof documents.openMultiQuery>
    await act(async () => {
      crossTab = documents.openMultiQuery({
        mode: 'cross',
        targets: [
          { connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true },
          { connectionId: 'sql-2', provider: 'sqlserver', database: 'master', enabled: true }
        ]
      })
    })
    const primarySlot = createRef<HTMLDivElement>()
    const crossView = await mount(createElement(CrossEngineEditor, { tabId: crossTab.id, visible: true, primarySlotRef: primarySlot }))
    // Servers without a color have a neutral mark, not none.
    expect([...crossView.host.querySelectorAll<HTMLElement>('.cross-engine-chip-dot')].map(mark => mark.style.background)).toEqual(Array(2).fill('var(--varia-connection-default)'))
    await act(async () => { crossView.host.querySelector<HTMLButtonElement>('button[aria-label="Remove Server 1"]')!.click() })
    expect(documents.get(crossTab.id)!.multiTargets!.map(t => t.connectionId)).toEqual(['sql-2'])
  })

  it('Finding 12: MultiTargetPopover closes on tabId change and active-tab QueryBar resets popover when active tab switches', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'Server 1', { database: 'master' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([['sql-1', [{ name: 'master', isSystem: true, isSnapshot: false }]]]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tabA = documents.openMultiQuery({
      mode: 'same',
      name: 'TabA.sql',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })
    const tabB = documents.openMultiQuery({
      mode: 'same',
      name: 'TabB.sql',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })

    // Direct tabId prop change closes open popover.
    const direct = await mount(createElement(MultiTargetPopover, { tabId: tabA.id }))
    await act(async () => { direct.host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    expect(document.body.querySelector('.multi-target-popover')).not.toBeNull()
    await direct.rerender(createElement(MultiTargetPopover, { tabId: tabB.id }))
    expect(document.body.querySelector('.multi-target-popover')).toBeNull()

    // Active-tab QueryBar switches active tab -> popover closes on tabId change.
    await act(async () => { documents.activate(tabA.id) })
    const bar = await mount(createElement(QueryBar))
    await act(async () => { bar.host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    expect(document.body.querySelector('.multi-target-popover')).not.toBeNull()
    await act(async () => { documents.activate(tabB.id) })
    expect(document.body.querySelector('.multi-target-popover')).toBeNull()
  })
})

describe('Round 2 Editor Surfaces regressions', () => {
  it('Finding 1: toggleRow never writes dead/lost connectionId or flips attachWanted when unchecking or toggling an offline row', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-live', 'Live SQL', { database: 'SalesDB' })
    addSqlConnection(connections, 'sql-lost', 'Lost SQL', { database: 'SalesDB' })
    const liveConn = connections.get('sql-live')!
    const lostConn = connections.get('sql-lost')!
    const mockedConns = [
      liveConn,
      { ...lostConn, lost: true as const }
    ]
    vi.spyOn(connections, 'getSnapshot').mockReturnValue(mockedConns)
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([['sql-live', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }]]]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-live', targetId: liveConn.targetId, provider: 'sqlserver', database: 'SalesDB', enabled: true, attachWanted: false },
        { targetId: lostConn.targetId, provider: 'sqlserver', database: 'SalesDB', enabled: true, attachWanted: false, lastServer: 'Lost SQL' }
      ]
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })

    // Unchecking a live row must NOT flip attachWanted to true.
    const liveCb = document.body.querySelector<HTMLInputElement>('input[aria-label="Disable Live SQL"]')!
    await act(async () => { liveCb.click() })
    expect(documents.get(tab.id)!.multiTargets![0]).toMatchObject({
      connectionId: 'sql-live',
      enabled: false,
      attachWanted: false
    })

    // Unchecking and re-checking an offline row matching a lost connection must NEVER write dead connectionId or flip attachWanted.
    const offlineDisable = document.body.querySelector<HTMLInputElement>('input[aria-label="Disable Lost SQL"]')!
    await act(async () => { offlineDisable.click() })
    expect(documents.get(tab.id)!.multiTargets![1]).toMatchObject({
      targetId: lostConn.targetId,
      enabled: false,
      attachWanted: false
    })
    expect(documents.get(tab.id)!.multiTargets![1]!.connectionId).toBeUndefined()

    const offlineEnable = document.body.querySelector<HTMLInputElement>('input[aria-label="Enable Lost SQL"]')!
    await act(async () => { offlineEnable.click() })
    expect(documents.get(tab.id)!.multiTargets![1]).toMatchObject({
      targetId: lostConn.targetId,
      enabled: true,
      attachWanted: false
    })
    expect(documents.get(tab.id)!.multiTargets![1]!.connectionId).toBeUndefined()
  })

  it('Finding 2: marks detached live rows with Detached badge and Remove button, reflects detached counts in summaries & 32-target cap, and allows clearing without re-attaching', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    const dbMap = new Map<string, readonly DatabaseInfo[]>()
    for (let i = 1; i <= maxMultiTargets + 1; i++) {
      addSqlConnection(connections, `sql-${i}`, `Server ${i}`, { database: 'master' })
      dbMap.set(`sql-${i}`, [{ name: 'master', isSystem: true, isSnapshot: false }])
    }
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const detachedTargetId = connections.get('sql-1')!.targetId!
    const targets = [
      { targetId: detachedTargetId, provider: 'sqlserver' as const, database: 'master', enabled: true, attachWanted: false },
      ...Array.from({ length: maxMultiTargets - 1 }, (_, i) => ({
        connectionId: `sql-${i + 2}`, provider: 'sqlserver' as const, database: 'master', enabled: true
      }))
    ]
    const tab = documents.openMultiQuery({ mode: 'same', targets })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })

    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const detachedRow = dialog.querySelector<HTMLElement>('.multi-target-row[data-detached="true"]')!
    expect(detachedRow).not.toBeNull()
    expect(detachedRow.querySelector('.multi-target-detached-badge')?.textContent).toBe('Detached')

    // Summaries & cap hint accurately report the detached slot.
    expect(dialog.querySelector('.multi-target-popover-title')?.textContent).toContain('32 active, 1 detached')
    expect(dialog.querySelector('.multi-target-section-count')?.textContent).toContain('32 of 33 selected (1 detached)')
    expect(dialog.querySelector('.multi-target-popover-hint')?.textContent).toContain('Maximum 32 targets reached (1 detached)')

    // At 32/32 cap: unselected Server 33 is disabled, while detached Server 1's checkbox (re-attach) and Remove button remain usable.
    const cb33 = dialog.querySelector<HTMLInputElement>('input[aria-label="Enable Server 33"]')!
    const cbDetached = detachedRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    const clearBtn = detachedRow.querySelector<HTMLButtonElement>('button[aria-label="Remove Server 1"]')!
    expect(cb33.disabled).toBe(true)
    expect(cbDetached.checked).toBe(false)
    expect(cbDetached.disabled).toBe(false)
    expect(clearBtn.disabled).toBe(false)

    // Clicking Remove deletes the detached slot from tab.multiTargets WITHOUT attaching connectionId or attachWanted.
    await act(async () => { clearBtn.click() })
    const afterClear = documents.get(tab.id)!.multiTargets!
    expect(afterClear).toHaveLength(maxMultiTargets - 1)
    expect(afterClear.some(t => t.targetId === detachedTargetId)).toBe(false)
    // Cap is now 31/32 so Server 33 is immediately enabled.
    expect(dialog.querySelector<HTMLInputElement>('input[aria-label="Enable Server 33"]')!.disabled).toBe(false)
  })

  it('Finding 3: computes naturalHeight from chrome + body scrollHeight to flip above when filter clears, and ignores internal panel scroll events', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    const dbMap = new Map<string, readonly DatabaseInfo[]>()
    for (let i = 1; i <= 10; i++) {
      addSqlConnection(connections, `sql-${i}`, `Server ${i}`, { database: 'master' })
      dbMap.set(`sql-${i}`, [{ name: 'master', isSystem: true, isSnapshot: false }])
    }
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })

    const originalInnerHeight = window.innerHeight
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
    cleanups.push(() => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    const trigger = host.querySelector<HTMLButtonElement>('.multi-target-trigger')!
    const rectSpy = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 380, bottom: 406, left: 200, right: 500, width: 300, height: 26, x: 200, y: 380, toJSON: () => ({})
    })

    await act(async () => { trigger.click() })
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const body = dialog.querySelector<HTMLElement>('.multi-target-popover-body')!
    const filterInput = dialog.querySelector<HTMLInputElement>('.multi-target-filter input')!

    // Simulate a popover currently clamped at offsetHeight/scrollHeight=160 while body scrollHeight reflects actual rows.
    let bodyScrollHeight = 80
    Object.defineProperty(dialog, 'offsetWidth', { configurable: true, get: () => 380 })
    Object.defineProperty(dialog, 'offsetHeight', { configurable: true, get: () => 160 })
    Object.defineProperty(dialog, 'scrollHeight', { configurable: true, get: () => 160 })
    Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => 70 })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => bodyScrollHeight })

    // Filter down to 1 row: naturalHeight = 160 - 70 + 80 = 170 <= below (182) -> stays below trigger (top = 410).
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(filterInput, 'Server 10')
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(dialog.style.top).toBe('410px')
    expect(dialog.style.maxHeight).toBe('182px')

    // Clear filter: panel.scrollHeight stays crushed at 160, but body.scrollHeight expands to 420 -> naturalHeight = 510 -> flips ABOVE trigger!
    bodyScrollHeight = 420
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(filterInput, '')
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(parseFloat(dialog.style.top)).toBeLessThan(380)
    expect(dialog.style.maxHeight).toBe('368px')

    // Internal scroll inside .multi-target-popover-body must NOT call place(); external scroll DOES call place().
    const callsBefore = rectSpy.mock.calls.length
    await act(async () => { body.dispatchEvent(new Event('scroll')) })
    expect(rectSpy.mock.calls.length).toBe(callsBefore)
    await act(async () => { document.body.dispatchEvent(new Event('scroll')) })
    expect(rectSpy.mock.calls.length).toBe(callsBefore + 1)
  })

  it('Finding 4: focuses the first control inside .multi-target-popover-body when <= 8 servers, never the close button', async () => {
    const { connections, documents, databaseList, queries, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'Alpha SQL', { database: 'master' })
    addSqlConnection(connections, 'sql-2', 'Beta SQL', { database: 'master' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([
      ['sql-1', [{ name: 'master', isSystem: true, isSnapshot: false }]],
      ['sql-2', [{ name: 'master', isSystem: true, isSnapshot: false }]]
    ]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })

    const { host, rerender } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const closeBtn = document.body.querySelector<HTMLButtonElement>('.multi-target-popover-close')!
    const firstBodyCheckbox = document.body.querySelector<HTMLInputElement>('.multi-target-popover-body input[type="checkbox"]')!
    expect(document.activeElement).toBe(firstBodyCheckbox)
    expect(document.activeElement).not.toBe(closeBtn)

    // Close, lock via running query (disabling all body controls), and re-open -> still must NOT focus close button.
    await act(async () => { closeBtn.click() })
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: { queryId: 'r1', connectionId: 'sql-1', startedAt: 1 } } } as never)
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const lockedCloseBtn = document.body.querySelector<HTMLButtonElement>('.multi-target-popover-close')!
    expect(document.activeElement).not.toBe(lockedCloseBtn)
  })

  it('Finding 5: CrossEngineEditor activates inactive tab before requesting popover, and pending open survives QueryBar mount until consumed or next frame', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL One', { database: 'master' })
    addBqConnection(connections, 'bq-1', 'BQ One', { database: 'sales_dw' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([
      ['sql-1', [{ name: 'master', isSystem: true, isSnapshot: false }]],
      ['bq-1', [{ name: 'sales_dw', isSystem: false, isSnapshot: false }]]
    ]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tabA = documents.openMultiQuery({
      mode: 'same',
      name: 'TabA.sql',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })
    const tabB = documents.openMultiQuery({
      mode: 'cross',
      name: 'TabB.sql',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'bq-1', provider: 'bigquery', database: 'sales_dw', enabled: true }
      ]
    })

    // Tab A is active so active-tab QueryBar mounts MultiTargetPopover only for Tab A.
    documents.activate(tabA.id)
    const primarySlot = createRef<HTMLDivElement>()
    const onActivate = vi.fn(() => { documents.activate(tabB.id) })
    await mount(createElement(QueryBar))
    const editorView = await mount(createElement(CrossEngineEditor, {
      tabId: tabB.id,
      visible: true,
      primarySlotRef: primarySlot,
      onActivate
    }))

    // Clicking "+ Add / Change" on inactive Tab B activates Tab B and opens Tab B's QueryBar popover after mount.
    const addBtn = editorView.host.querySelector<HTMLButtonElement>('.cross-engine-add-btn')!
    await act(async () => { addBtn.click() })
    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(documents.active?.id).toBe(tabB.id)
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('aria-label')).toBe('Cross-Engine Targets')

    // Unmatched pending open request expires cleanly on the next animation frame.
    vi.useFakeTimers()
    let tabC!: ReturnType<typeof documents.openMultiQuery>
    await act(async () => {
      tabC = documents.openMultiQuery({
        mode: 'same',
        name: 'TabC.sql',
        targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
      })
      documents.activate(tabA.id)
    })
    requestMultiTargetPopover(tabC.id, 'sqlserver')
    await act(async () => { vi.advanceTimersByTime(32) })
    await mount(createElement(MultiTargetPopover, { tabId: tabC.id }))
    expect(document.body.querySelector('.multi-target-popover')).toBeNull()
  })

  it('Finding 6: QueryStatusBar matches live states by connectionId when attached and strictly by targetKey === targetId when detached (never by display label)', async () => {
    const { connections, documents, queries, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'Shared Name', { database: 'SalesDB' })

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { targetId: 'tgt-detached', provider: 'sqlserver', database: 'SalesDB', enabled: true, lastServer: 'Shared Name' },
        { provider: 'sqlserver', database: 'SalesDB', enabled: true, lastServer: 'Shared Name' }
      ]
    })

    vi.spyOn(queries, 'getSnapshot').mockReturnValue({
      [tab.id]: {
        running: { queryId: 'q1', connectionId: 'sql-1', startedAt: 100, multi: true },
        multiTargets: [
          {
            targetKey: 'sql-1', connectionId: 'sql-1', provider: 'sqlserver', label: 'Shared Name',
            phase: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 1, resultSetCount: 1, elapsedMs: 10, resultSetIds: [0]
          },
          {
            targetKey: 'tgt-detached', connectionId: '', provider: 'sqlserver', label: 'Unrelated Label',
            phase: 'running', batchesCompleted: 0, batchesTotal: 1, rowsAffected: 0, resultSetCount: 0, elapsedMs: 5, resultSetIds: []
          }
        ]
      }
    } as never)

    const { host } = await mount(createElement(QueryStatusBar, { tab, variant: 'bar' }))
    // Target 1 matches by connectionId (succeeded), Target 2 matches strictly by targetKey === targetId (running),
    // and Target 3 (no connectionId, no targetId, same display label "Shared Name") MUST NOT match by label -> 2 targets, 1/2 settled.
    expect(host.textContent).toContain('Executing on 2 targets (1/2 settled)…')
  })

  it('Finding 7: CrossEngineEditor secondary editor onDidFocusEditorWidget always invokes the latest onActivate via ref without recreating Monaco', async () => {
    const { documents, createdEditors, mount } = uiFixture()
    const tab = documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1;',
      bigQuerySql: 'SELECT 2;',
      targets: []
    })
    const primarySlot = createRef<HTMLDivElement>()
    const firstActivate = vi.fn()
    const secondActivate = vi.fn()

    const { rerender } = await mount(createElement(CrossEngineEditor, {
      tabId: tab.id,
      visible: true,
      primarySlotRef: primarySlot,
      onActivate: firstActivate
    }))
    expect(createdEditors).toHaveLength(1)

    await rerender(createElement(CrossEngineEditor, {
      tabId: tab.id,
      visible: true,
      primarySlotRef: primarySlot,
      onActivate: secondActivate
    }))
    expect(createdEditors).toHaveLength(1)

    await act(async () => { createdEditors[0]!.triggerFocusWidget() })
    expect(firstActivate).not.toHaveBeenCalled()
    expect(secondActivate).toHaveBeenCalledTimes(1)
  })

  it('Finding 8: changeRowDatabase sets sharedChoice to the canonical entry from sharedSqlDatabases so case-differing servers do not snap back to master', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL Upper', { database: 'master' })
    addSqlConnection(connections, 'sql-2', 'SQL Lower', { database: 'master' })
    const dbMap = new Map<string, readonly DatabaseInfo[]>([
      ['sql-1', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }, { name: 'master', isSystem: true, isSnapshot: false }]],
      ['sql-2', [{ name: 'salesdb', isSystem: false, isSnapshot: false }, { name: 'master', isSystem: true, isSnapshot: false }]]
    ])
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'get').mockImplementation(id => dbMap.get(id) ?? [])
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })

    const sharedSelect = document.body.querySelector<HTMLSelectElement>('.multi-target-shared-select')!
    expect(sharedSelect.value).toBe('master')

    // Change SQL Lower's database dropdown to lowercase "salesdb" -> sharedChoice must update to canonical "SalesDB", NOT snap back to "master".
    const lowerSelect = document.body.querySelector<HTMLSelectElement>('select[aria-label="SQL Lower Database"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
      setter.call(lowerSelect, 'salesdb')
      lowerSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(sharedSelect.value).toBe('SalesDB')
  })

  it('Finding 9: toGuardMarkers clamps endColumn to column + 1 only on single-line spans and uses Math.max(endColumn, 1) on multi-line spans', () => {
    const markers = toGuardMarkers([
      { line: 2, column: 10, endLine: 2, endColumn: 10, keyword: 'UPDATE', message: 'Single-line blocked' },
      { line: 2, column: 40, endLine: 4, endColumn: 8, keyword: 'DELETE', message: 'Multi-line blocked' },
      { line: 5, column: 15, endLine: 6, endColumn: 0, keyword: 'DROP', message: 'Multi-line zero endColumn' }
    ], 8)
    expect(markers[0]).toMatchObject({ startLineNumber: 2, startColumn: 10, endLineNumber: 2, endColumn: 11 })
    expect(markers[1]).toMatchObject({ startLineNumber: 2, startColumn: 40, endLineNumber: 4, endColumn: 8 })
    expect(markers[2]).toMatchObject({ startLineNumber: 5, startColumn: 15, endLineNumber: 6, endColumn: 1 })
  })
})

describe('Round 3 Editor Surfaces regressions', () => {
  it('Finding 1: consumes pendingOpen synchronously via useLayoutEffect and expires unmatched pendingOpen only after two animation frames', async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let nextId = 0
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++nextId
      frames.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
    cleanups.push(() => { vi.unstubAllGlobals() })

    const flushOneFrame = () => {
      const batch = [...frames.entries()]
      frames.clear()
      for (const [, cb] of batch) cb(performance.now())
    }

    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL One', { database: 'master' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([['sql-1', [{ name: 'master', isSystem: true, isSnapshot: false }]]]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tabSurvive = documents.openMultiQuery({
      mode: 'same',
      name: 'Survive.sql',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })
    // Survives the first pre-paint rAF and opens when mounted before the second frame.
    requestMultiTargetPopover(tabSurvive.id, 'sqlserver')
    flushOneFrame()
    expect(frames.size).toBe(1)
    await mount(createElement(MultiTargetPopover, { tabId: tabSurvive.id }))
    expect(document.body.querySelector('.multi-target-popover[role="dialog"]')).not.toBeNull()
    // Consuming pendingOpen cancelled the second frame.
    expect(frames.size).toBe(0)
    await act(async () => { document.body.querySelector<HTMLButtonElement>('.multi-target-popover-close')!.click() })

    // Unmatched pendingOpen expires cleanly after two frames.
    let tabExpire!: ReturnType<typeof documents.openMultiQuery>
    await act(async () => {
      tabExpire = documents.openMultiQuery({
        mode: 'same',
        name: 'Expire.sql',
        targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
      })
    })
    requestMultiTargetPopover(tabExpire.id, 'sqlserver')
    flushOneFrame()
    flushOneFrame()
    await mount(createElement(MultiTargetPopover, { tabId: tabExpire.id }))
    expect(document.body.querySelector('.multi-target-popover')).toBeNull()
  })

  it('Finding 2: place() uses raw available space to flip above in short viewports and clamps top and maxHeight inside viewport bounds', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL One', { database: 'master' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([['sql-1', [{ name: 'master', isSystem: true, isSnapshot: false }]]]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })

    const originalInnerHeight = window.innerHeight
    const originalInnerWidth = window.innerWidth
    let innerHeight = 200
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => innerHeight })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 })
    cleanups.push(() => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    const trigger = host.querySelector<HTMLButtonElement>('.multi-target-trigger')!
    let box = { top: 150, bottom: 176, left: 200, right: 450, width: 250, height: 26, x: 200, y: 150, toJSON: () => ({}) }
    vi.spyOn(trigger, 'getBoundingClientRect').mockImplementation(() => box)

    await act(async () => { trigger.click() })
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const body = dialog.querySelector<HTMLElement>('.multi-target-popover-body')!
    let bodyScrollHeight = 60
    Object.defineProperty(dialog, 'offsetWidth', { configurable: true, get: () => 380 })
    Object.defineProperty(dialog, 'offsetHeight', { configurable: true, get: () => 100 })
    Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => 60 })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => bodyScrollHeight })

    // Short viewport (200px), trigger near bottom (rawBelow=12, rawAbove=138), naturalHeight=100 -> must flip above!
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    expect(dialog.style.top).toBe('46px')
    expect(dialog.style.maxHeight).toBe('138px')

    // Very short viewport (120px) where neither side fits 80px -> top is clamped so panel stays inside [8, innerHeight - 8].
    innerHeight = 120
    box = { top: 22, bottom: 98, left: 200, right: 450, width: 250, height: 76, x: 200, y: 22, toJSON: () => ({}) }
    bodyScrollHeight = 200
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    const top = parseFloat(dialog.style.top)
    const maxHeight = parseFloat(dialog.style.maxHeight)
    expect(maxHeight).toBe(80)
    expect(top).toBeGreaterThanOrEqual(8)
    expect(top + maxHeight).toBeLessThanOrEqual(innerHeight - 8)
  })

  it('Finding 3: clearing a detached row tags data-row-key and moves focus to that row checkbox or falls back to the popover dialog', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    cleanups.push(() => { vi.unstubAllGlobals() })

    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'Detached One', { database: 'master' })
    addSqlConnection(connections, 'sql-2', 'Detached Two', { database: 'master' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([
      ['sql-1', [{ name: 'master', isSystem: true, isSnapshot: false }]],
      ['sql-2', [{ name: 'master', isSystem: true, isSnapshot: false }]]
    ]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const targetId1 = connections.get('sql-1')!.targetId!
    const targetId2 = connections.get('sql-2')!.targetId!
    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { targetId: targetId1, provider: 'sqlserver', database: 'master', enabled: true, attachWanted: false },
        { targetId: targetId2, provider: 'sqlserver', database: 'master', enabled: true, attachWanted: false }
      ]
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })

    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const row1 = dialog.querySelector<HTMLElement>('.multi-target-row[data-row-key="live:sql-1"]')!
    expect(row1).not.toBeNull()
    const removeBtn1 = row1.querySelector<HTMLButtonElement>('.multi-target-clear')!
    removeBtn1.focus()
    await act(async () => { removeBtn1.click() })
    await act(async () => { while (frames.length) frames.shift()!(performance.now()) })

    const row1Check = dialog.querySelector<HTMLInputElement>('.multi-target-row[data-row-key="live:sql-1"] .multi-target-check')!
    expect(document.activeElement).toBe(row1Check)

    // If the row disappears before the rAF runs, focus falls back to the dialog container instead of document.body.
    const row2 = dialog.querySelector<HTMLElement>('.multi-target-row[data-row-key="live:sql-2"]')!
    const removeBtn2 = row2.querySelector<HTMLButtonElement>('.multi-target-clear')!
    removeBtn2.focus()
    await act(async () => { removeBtn2.click() })
    await act(async () => { connections.remove('sql-2') })
    await act(async () => { while (frames.length) frames.shift()!(performance.now()) })
    expect(document.activeElement).toBe(dialog)
  })

  it('Finding 4: resets filter, unblocks rows, and rescues focus when target count drops to or below filter threshold while open', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    const dbMap = new Map<string, readonly DatabaseInfo[]>()
    for (let i = 1; i <= 9; i++) {
      addSqlConnection(connections, `sql-${i}`, `Server ${i}`, { database: 'master' })
      dbMap.set(`sql-${i}`, [{ name: 'master', isSystem: true, isSnapshot: false }])
    }
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })

    const { host, rerender } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })

    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const filterInput = dialog.querySelector<HTMLInputElement>('.multi-target-filter input')!
    expect(filterInput).not.toBeNull()
    filterInput.focus()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(filterInput, 'Server 9')
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(dialog.querySelectorAll('.multi-target-row')).toHaveLength(1)

    // Drop below threshold (> 8 -> 7 rows) while filterInput is focused.
    await act(async () => {
      connections.remove('sql-9')
      connections.remove('sql-8')
    })
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))

    expect(dialog.querySelector('.multi-target-filter input')).toBeNull()
    expect(dialog.querySelectorAll('.multi-target-row')).toHaveLength(7)
    expect(document.activeElement).toBe(dialog)

    // Re-crossing above threshold starts with an empty filter input.
    await act(async () => {
      addSqlConnection(connections, 'sql-8', 'Server 8', { database: 'master' })
      addSqlConnection(connections, 'sql-9', 'Server 9', { database: 'master' })
    })
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(dialog.querySelector<HTMLInputElement>('.multi-target-filter input')!.value).toBe('')
    expect(dialog.querySelectorAll('.multi-target-row')).toHaveLength(9)
  })

  it('Finding 5: keeps constant "Stack Vertically" label on stack toggle button across aria-pressed states', async () => {
    const { connections, documents, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL One', { database: 'SalesDB' })
    addBqConnection(connections, 'bq-1', 'BQ One', { database: 'sales_dw' })

    const tab = documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1;',
      bigQuerySql: 'SELECT 1;',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'bq-1', provider: 'bigquery', database: 'sales_dw', enabled: true }
      ]
    })

    const primarySlot = createRef<HTMLDivElement>()
    const { host } = await mount(createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot }))
    const stackBtn = host.querySelector<HTMLButtonElement>('.cross-engine-stack-btn')!
    expect(stackBtn.textContent).toBe('Stack Vertically')
    expect(stackBtn.getAttribute('aria-pressed')).toBe('false')

    await act(async () => { stackBtn.click() })
    expect(stackBtn.textContent).toBe('Stack Vertically')
    expect(stackBtn.getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps a pane\'s targets on one row, folding the ones with no room into a button that names them and opens the picker', async () => {
    expect([visibleTargetChips([false, false, false], 0), visibleTargetChips([false, false, false], 1200)]).toEqual([3, 3])
    // Tight rows shorten "+ Add / Change" to a compact icon button, freeing room for another chip; a disconnected server's chip still needs more room.
    expect([visibleTargetChips([false, false, false], 400), visibleTargetChips([true, false, false], 400), visibleTargetChips([false], 212), visibleTargetChips([false], 100)]).toEqual([3, 2, 1, 0])
    const { connections, documents, mount } = uiFixture(), width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(240)
    const resized = new Set<() => void>()
    vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resized.add(callback) } observe() {} unobserve() {} disconnect() {} })
    cleanups.push(() => { width.mockRestore(); vi.unstubAllGlobals() })
    for (const [id, name] of [['sql-1', 'SQL One'], ['sql-2', 'SQL Two'], ['sql-3', 'SQL Three']] as const) addSqlConnection(connections, id, name, { database: 'SalesDB' })
    const tab = documents.openMultiQuery({
      mode: 'cross', sql: 'SELECT 1;', bigQuerySql: 'SELECT 1;',
      targets: ['sql-1', 'sql-2', 'sql-3', 'gone'].map(connectionId => ({ connectionId, provider: 'sqlserver' as const, database: 'SalesDB', enabled: true }))
    })
    const asked = vi.fn()
    const { host } = await mount(createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: createRef<HTMLDivElement>(), onActivate: asked }))
    const pane = host.querySelector<HTMLElement>('.cross-engine-pane[data-cross-dialect="sqlserver"]')!
    expect([...pane.querySelectorAll('.cross-engine-chip-name')].map(chip => chip.textContent)).toEqual(['SQL One'])
    const addBtn = pane.querySelector<HTMLButtonElement>('.cross-engine-add-btn:not(.cross-engine-more-btn)')!
    expect(addBtn.classList.contains('is-compact')).toBe(true)
    expect(addBtn.getAttribute('aria-label')).toBe('Add or Change Targets')
    const more = pane.querySelector<HTMLButtonElement>('.cross-engine-more-btn')!
    expect(more.textContent).toBe('+3')
    for (const said of ['SQL Two · SalesDB', 'SQL Three · SalesDB', '(disconnected)']) expect([more.getAttribute('aria-label'), more.title].map(text => text!.includes(said))).toEqual([true, true])
    await act(async () => { more.click() })
    expect(asked).toHaveBeenCalledTimes(1)
    // A chip with the focus that folds hands it to the picker beside it.
    const remove = pane.querySelector<HTMLButtonElement>('button[aria-label="Remove SQL One"]')!
    await act(async () => { remove.focus() })
    width.mockReturnValue(110)
    await act(async () => { resized.forEach(callback => callback()) })
    expect([remove.isConnected, more.textContent]).toEqual([false, '+4'])
    expect(document.activeElement).toBe(pane.querySelector('.cross-engine-add-btn:not(.cross-engine-more-btn)'))
  })

  it('takes no change to the targets from the start of a run, but grays them only once the run is seen running', async () => {
    vi.useFakeTimers()
    const { connections, documents, queries, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL One', { database: 'SalesDB' })
    const tab = documents.openMultiQuery({ mode: 'cross', sql: 'SELECT 1;', bigQuerySql: 'SELECT 1;', targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true }] })
    const running = vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: { queryId: 'run-1', connectionId: 'sql-1', startedAt: Date.now() } } } as never)
    const { host } = await mount(createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: createRef<HTMLDivElement>() }))
    const chips = host.querySelector<HTMLElement>('.cross-engine-pane[data-cross-dialect="sqlserver"] .cross-engine-chips')!
    expect([...chips.querySelectorAll('button')].map(button => button.disabled)).toEqual([true, true])
    expect(chips.dataset.runStarting).toBe('')
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(chips.dataset.runStarting).toBeUndefined()
    expect(chips.querySelector('button')!.disabled).toBe(true)
    running.mockRestore()
  })

  it('keeps the caret\'s line in view when a strip takes the editor\'s last lines, and scrolls for nothing else', () => {
    const line = 18
    const editorAt = (caret: number, room: () => number, scrollWidth = 300) => {
      let height = 180, top = 0
      const instance = {
        getPosition: () => ({ lineNumber: caret, column: 1 }), getScrolledVisiblePosition: () => ({ top: (caret - 1) * line - top, left: 0, height: line }),
        getLayoutInfo: () => ({ height, contentWidth: 300, horizontalScrollbarHeight: 12 }), getScrollWidth: () => scrollWidth, getScrollTop: () => top, setScrollTop: vi.fn((next: number) => { top = next }), layout: () => { height = room() }
      }
      layoutKeepingCaret(instance as never)
      return { top, scrolls: instance.setScrollTop.mock.calls.length }
    }
    // Ten lines fit. A 54 px strip leaves seven: the last line's caret is brought just above it.
    expect(editorAt(10, () => 126)).toEqual({ top: 54, scrolls: 1 })
    expect(editorAt(3, () => 126)).toEqual({ top: 0, scrolls: 0 })
    // Over a horizontal scrollbar, where there is one.
    expect(editorAt(9, () => 126, 900)).toEqual({ top: 48, scrolls: 1 })
    // Scrolled out of view before the strip came, or the strip going away.
    expect(editorAt(12, () => 126)).toEqual({ top: 0, scrolls: 0 })
    expect(editorAt(10, () => 234)).toEqual({ top: 0, scrolls: 0 })
  })

  it('Finding 6: moves focus to next/previous chip remove button or add button after removing a chip', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    cleanups.push(() => { vi.unstubAllGlobals() })

    const { connections, documents, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL One', { database: 'SalesDB' })
    addSqlConnection(connections, 'sql-2', 'SQL Two', { database: 'SalesDB' })
    addSqlConnection(connections, 'sql-3', 'SQL Three', { database: 'SalesDB' })

    const tab = documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1;',
      bigQuerySql: 'SELECT 1;',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-3', provider: 'sqlserver', database: 'SalesDB', enabled: true }
      ]
    })

    const primarySlot = createRef<HTMLDivElement>()
    const { host } = await mount(createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot }))
    const sqlPane = host.querySelector<HTMLElement>('.cross-engine-pane[data-cross-dialect="sqlserver"]')!

    // Remove middle chip (SQL Two) -> focus moves to next chip remove button (Remove SQL Three).
    const removeTwo = sqlPane.querySelector<HTMLButtonElement>('button[aria-label="Remove SQL Two"]')!
    removeTwo.focus()
    await act(async () => { removeTwo.click() })
    await act(async () => { while (frames.length) frames.shift()!(performance.now()) })
    expect(document.activeElement).toBe(sqlPane.querySelector('button[aria-label="Remove SQL Three"]'))

    // Remove last chip (SQL Three) -> focus moves to previous chip remove button (Remove SQL One).
    const removeThree = sqlPane.querySelector<HTMLButtonElement>('button[aria-label="Remove SQL Three"]')!
    await act(async () => { removeThree.click() })
    await act(async () => { while (frames.length) frames.shift()!(performance.now()) })
    expect(document.activeElement).toBe(sqlPane.querySelector('button[aria-label="Remove SQL One"]'))

    // Remove final chip (SQL One) -> focus moves to the pane's add button.
    const removeOne = sqlPane.querySelector<HTMLButtonElement>('button[aria-label="Remove SQL One"]')!
    await act(async () => { removeOne.click() })
    await act(async () => { while (frames.length) frames.shift()!(performance.now()) })
    expect(document.activeElement).toBe(sqlPane.querySelector('.cross-engine-add-btn'))
  })
})

describe('Round 4 Editor Surfaces regressions', () => {
  it('Finding 1: resolves stored preset hex identifiers for Production (red) and Cross-Engine (purple) fallbacks through real connectionAccent across DocumentTab, QueryBar, and QueryStatusBar', async () => {
    const activeTheme = resolveBuiltin('dark')
    const themeSnapshot = { active: activeTheme }
    const fixture = uiFixture()
    const realTheme = {
      subscribe: () => () => {},
      getSnapshot: () => themeSnapshot,
      accent: (color: string | undefined) => connectionAccent(color, activeTheme)
    }
    const realWorkbench = { ...fixture.workbench, theme: realTheme } as unknown as Workbench
    const mountReal = async (element: ReactElement) => {
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: realWorkbench, children: element })) })
      return { host }
    }

    // Connections have NO custom color so Production and Cross-Engine fallback presets are exercised.
    addSqlConnection(fixture.connections, 'sql-prod', 'Prod SQL', { environment: 'Production', database: 'SalesDB' })
    addSqlConnection(fixture.connections, 'sql-dev', 'Dev SQL', { environment: 'Development', database: 'SalesDB' })
    addBqConnection(fixture.connections, 'bq-dev', 'Dev BQ', { environment: 'Development', database: 'sales_dw' })

    const prodTab = fixture.documents.openMultiQuery({
      mode: 'same',
      name: 'ProdFallback.sql',
      targets: [
        { connectionId: 'sql-prod', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-dev', provider: 'sqlserver', database: 'SalesDB', enabled: true }
      ]
    })
    const crossTab = fixture.documents.openMultiQuery({
      mode: 'cross',
      name: 'CrossFallback.sql',
      targets: [
        { connectionId: 'sql-dev', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'bq-dev', provider: 'bigquery', database: 'sales_dw', enabled: true }
      ]
    })

    const makeTabProps = (id: string) => ({
      api: { id, isVisible: true, location: { type: 'grid' }, onDidVisibilityChange: () => ({ dispose: () => {} }) },
      containerApi: { onDidLayoutChange: () => ({ dispose: () => {} }) }
    }) as unknown as IDockviewPanelHeaderProps

    // Production fallback -> var(--varia-connection-red) on all 3 surfaces.
    const prodTabView = await mountReal(createElement(DocumentTab, makeTabProps(prodTab.id)))
    const prodTabEl = prodTabView.host.querySelector<HTMLElement>('.query-tab')!
    expect(prodTabEl.hasAttribute('data-tab-accent')).toBe(true)
    expect(prodTabEl.style.getPropertyValue('--tab-accent')).toBe('var(--varia-connection-red)')

    const prodBarView = await mountReal(createElement(QueryBar, { tabId: prodTab.id }))
    const prodBarEl = prodBarView.host.querySelector<HTMLElement>('.query-bar')!
    expect(prodBarEl.hasAttribute('data-connection-accent')).toBe(true)
    expect(prodBarEl.style.getPropertyValue('--query-bar-accent')).toBe('var(--varia-connection-red)')

    const prodStatusView = await mountReal(createElement(QueryStatusBar, { tab: prodTab, variant: 'bar' }))
    const prodStatusEl = prodStatusView.host.querySelector<HTMLElement>('.query-status-bar')!
    expect(prodStatusEl.style.getPropertyValue('--status-accent')).toBe('var(--varia-connection-red)')

    // Cross-Engine fallback (no Production targets) -> var(--varia-connection-purple) on all 3 surfaces.
    const crossTabView = await mountReal(createElement(DocumentTab, makeTabProps(crossTab.id)))
    const crossTabEl = crossTabView.host.querySelector<HTMLElement>('.query-tab')!
    expect(crossTabEl.hasAttribute('data-tab-accent')).toBe(true)
    expect(crossTabEl.style.getPropertyValue('--tab-accent')).toBe('var(--varia-connection-purple)')

    const crossBarView = await mountReal(createElement(QueryBar, { tabId: crossTab.id }))
    const crossBarEl = crossBarView.host.querySelector<HTMLElement>('.query-bar')!
    expect(crossBarEl.hasAttribute('data-connection-accent')).toBe(true)
    expect(crossBarEl.style.getPropertyValue('--query-bar-accent')).toBe('var(--varia-connection-purple)')

    const crossStatusView = await mountReal(createElement(QueryStatusBar, { tab: crossTab, variant: 'bar' }))
    const crossStatusEl = crossStatusView.host.querySelector<HTMLElement>('.query-status-bar')!
    expect(crossStatusEl.style.getPropertyValue('--status-accent')).toBe('var(--varia-connection-purple)')
  })

  it('Finding 2: clearDetachedRow deletes the entry from tab.multiTargets so disconnecting the live server never resurrects a ghost Disconnected row', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'Detached Server', { database: 'SalesDB' })
    addSqlConnection(connections, 'sql-2', 'Active Server', { database: 'SalesDB' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([
      ['sql-1', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }]],
      ['sql-2', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }]]
    ]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const detachedTargetId = connections.get('sql-1')!.targetId!
    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { targetId: detachedTargetId, provider: 'sqlserver', database: 'SalesDB', enabled: true, attachWanted: false, lastServer: 'Detached Server' },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'SalesDB', enabled: true }
      ]
    })

    const { host, rerender } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!

    const removeBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Remove Detached Server"]')!
    await act(async () => { removeBtn.click() })

    // Entry is completely removed from tab.multiTargets (not left as enabled: false).
    expect(documents.get(tab.id)!.multiTargets).toEqual([
      { connectionId: 'sql-2', provider: 'sqlserver', database: 'SalesDB', enabled: true }
    ])

    // Removing the live connection later must NOT resurrect a ghost Disconnected row.
    await act(async () => { connections.remove('sql-1') })
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(dialog.textContent).not.toContain('Detached Server')
    expect(dialog.textContent).not.toContain('Disconnected')
    expect(dialog.querySelectorAll('.multi-target-row')).toHaveLength(1)
  })

  it('Finding 3: upward-anchored MultiTargetPopover repositions when locked (.multi-target-notice) or showFilter (.multi-target-filter) mounts/unmounts', async () => {
    const { connections, documents, databaseList, queries, mount } = uiFixture()
    const dbMap = new Map<string, readonly DatabaseInfo[]>()
    for (let i = 1; i <= 8; i++) {
      addSqlConnection(connections, `sql-${i}`, `Server ${i}`, { database: 'master' })
      dbMap.set(`sql-${i}`, [{ name: 'master', isSystem: true, isSnapshot: false }])
    }
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [{ connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true }]
    })

    const originalInnerHeight = window.innerHeight
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
    cleanups.push(() => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
    })

    const { host, rerender } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    const trigger = host.querySelector<HTMLButtonElement>('.multi-target-trigger')!
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 520, bottom: 546, left: 200, right: 500, width: 300, height: 26, x: 200, y: 520, toJSON: () => ({})
    })

    await act(async () => { trigger.click() })
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const body = dialog.querySelector<HTMLElement>('.multi-target-popover-body')!

    // Dynamic height model reflecting .multi-target-notice and .multi-target-filter chrome.
    Object.defineProperty(dialog, 'offsetWidth', { configurable: true, get: () => 380 })
    Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => 180 })
    Object.defineProperty(body, 'scrollHeight', {
      configurable: true,
      get: () => 180 + (dialog.querySelector('.multi-target-notice') ? 40 : 0)
    })
    Object.defineProperty(dialog, 'offsetHeight', {
      configurable: true,
      get: () => 260 + (dialog.querySelector('.multi-target-filter') ? 36 : 0)
    })

    // Trigger resize once to apply mocked measurements for baseline upward placement:
    // chrome = 260 - 180 = 80, body.scrollHeight = 180 => naturalHeight = 260, top = 520 - 4 - 260 = 256.
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    expect(dialog.style.top).toBe('256px')

    // Toggle locked=true (mounts .multi-target-notice, filteredRows.length unchanged at 8) -> naturalHeight = 300, top = 520 - 4 - 300 = 216.
    const querySpy = vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: { queryId: 'r1', connectionId: 'sql-1', startedAt: 1 } } } as never)
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(dialog.querySelector('.multi-target-notice')).not.toBeNull()
    expect(dialog.style.top).toBe('216px')

    // Toggle locked=false (unmounts .multi-target-notice) -> top returns to 256px.
    querySpy.mockReturnValue({})
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(dialog.querySelector('.multi-target-notice')).toBeNull()
    expect(dialog.style.top).toBe('256px')

    // Cross filter threshold (8 -> 9 rows, mounts .multi-target-filter) -> chrome = 296 - 180 = 116, naturalHeight = 296, top = 520 - 4 - 296 = 220.
    await act(async () => {
      addSqlConnection(connections, 'sql-9', 'Server 9', { database: 'master' })
      dbMap.set('sql-9', [{ name: 'master', isSystem: true, isSnapshot: false }])
    })
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(dialog.querySelector('.multi-target-filter')).not.toBeNull()
    expect(dialog.style.top).toBe('220px')
  })

  it('Finding 4: honors requested provider by scrolling its section into view and focusing its first control, including when already open without leaving focusOnOpen stuck', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL One', { database: 'master' })
    addBqConnection(connections, 'bq-1', 'BQ One', { database: 'sales_dw' })
    const dbMap = new Map<string, readonly DatabaseInfo[]>([
      ['sql-1', [{ name: 'master', isSystem: true, isSnapshot: false }]],
      ['bq-1', [{ name: 'sales_dw', isSystem: false, isSnapshot: false }]]
    ])
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'cross',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'bq-1', provider: 'bigquery', database: 'sales_dw', enabled: true }
      ]
    })

    const scrollSpy = vi.fn()
    const origScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollSpy
    cleanups.push(() => { Element.prototype.scrollIntoView = origScrollIntoView })

    const { rerender } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))

    // 1. Open via requestMultiTargetPopover(tab.id, 'bigquery') while closed -> scrolls BQ section and focuses BQ checkbox.
    await act(async () => { requestMultiTargetPopover(tab.id, 'bigquery') })
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const sqlSection = dialog.querySelector<HTMLElement>('.multi-target-section[data-provider="sqlserver"]')!
    const bqSection = dialog.querySelector<HTMLElement>('.multi-target-section[data-provider="bigquery"]')!
    const sqlCheck = sqlSection.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    const bqCheck = bqSection.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
    expect(scrollSpy.mock.instances.at(-1)).toBe(bqSection)
    expect(document.activeElement).toBe(bqCheck)

    // 2. While ALREADY open, requestMultiTargetPopover(tab.id, 'sqlserver') scrolls SQL section and moves focus cleanly.
    scrollSpy.mockClear()
    await act(async () => { requestMultiTargetPopover(tab.id, 'sqlserver') })
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
    expect(scrollSpy.mock.instances.at(-1)).toBe(sqlSection)
    expect(document.activeElement).toBe(sqlCheck)

    // 3. focusOnOpen must NOT remain stuck: moving focus to Done and toggling showFilter (> 8 rows) must NOT hijack focus.
    const doneBtn = dialog.querySelector<HTMLButtonElement>('.multi-target-popover-foot button.primary')!
    doneBtn.focus()
    expect(document.activeElement).toBe(doneBtn)
    await act(async () => {
      for (let i = 2; i <= 9; i++) {
        addSqlConnection(connections, `sql-${i}`, `SQL ${i}`, { database: 'master' })
        dbMap.set(`sql-${i}`, [{ name: 'master', isSystem: true, isSnapshot: false }])
      }
    })
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    expect(dialog.querySelector('.multi-target-filter input')).not.toBeNull()
    expect(document.activeElement).toBe(doneBtn)

    // 4. With showFilter active (> 8 rows), requesting 'bigquery' scrolls BQ section into view while focusing filterInput.
    scrollSpy.mockClear()
    await act(async () => { requestMultiTargetPopover(tab.id, 'bigquery') })
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
    expect(scrollSpy.mock.instances.at(-1)).toBe(bqSection)
    expect(document.activeElement).toBe(dialog.querySelector('.multi-target-filter input'))

    // 5. Deferred pendingOpen preserves requested provider across mount.
    await act(async () => { dialog.querySelector<HTMLButtonElement>('.multi-target-popover-close')!.click() })
    for (let i = 2; i <= 9; i++) {
      await act(async () => { connections.remove(`sql-${i}`) })
    }
    let tabDeferred!: ReturnType<typeof documents.openMultiQuery>
    await act(async () => {
      tabDeferred = documents.openMultiQuery({
        mode: 'cross',
        targets: [
          { connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true },
          { connectionId: 'bq-1', provider: 'bigquery', database: 'sales_dw', enabled: true }
        ]
      })
    })
    scrollSpy.mockClear()
    requestMultiTargetPopover(tabDeferred.id, 'bigquery')
    await mount(createElement(MultiTargetPopover, { tabId: tabDeferred.id }))
    const deferredDialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const deferredBqSection = deferredDialog.querySelector<HTMLElement>('.multi-target-section[data-provider="bigquery"]')!
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
    expect(scrollSpy.mock.instances.at(-1)).toBe(deferredBqSection)
    expect(document.activeElement).toBe(deferredBqSection.querySelector('input[type="checkbox"]'))
  })

  it('Finding 5: disables cross-engine-guard-open while documents are busy and preserves database, targetId/attachWanted, lastServer, and CRLF EOL on reopen', async () => {
    const { documents, mount } = uiFixture()
    const targetId = '00000000-0000-4000-8000-000000000099'
    const tab = documents.openMultiQuery({
      mode: 'cross',
      name: 'Report.sql',
      sql: 'UPDATE dbo.Orders SET A = 1;\r\nSELECT 1;',
      bigQuerySql: 'DROP TABLE analytics.orders;\r\nSELECT 1;',
      eol: 'crlf',
      targets: [
        { targetId, attachWanted: true, lastServer: 'offline-sql-01', provider: 'sqlserver', database: 'BillingDB', enabled: true },
        { targetId: '00000000-0000-4000-8000-000000000098', attachWanted: false, lastServer: 'offline-bq-proj', provider: 'bigquery', database: 'analytics_dw', enabled: true }
      ]
    })

    const primarySlot = createRef<HTMLDivElement>()
    const busySnap = { ...documents.getSnapshot(), busy: true }
    const snapSpy = vi.spyOn(documents, 'getSnapshot').mockReturnValue(busySnap)
    const reopenSpy = vi.spyOn(documents, 'reopen')

    const { host, rerender } = await mount(createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot }))
    const sqlOpenBtn = host.querySelector<HTMLButtonElement>('.cross-engine-pane[data-cross-dialect="sqlserver"] .cross-engine-guard-open')!
    expect(sqlOpenBtn.disabled).toBe(true)
    await act(async () => { sqlOpenBtn.click() })
    expect(reopenSpy).not.toHaveBeenCalled()

    // Clear busy and click Open in SQL Server tab -> preserves database, targetId, attachWanted, lastServer, and CRLF EOL.
    snapSpy.mockRestore()
    await rerender(createElement(CrossEngineEditor, { tabId: tab.id, visible: true, primarySlotRef: primarySlot }))
    expect(sqlOpenBtn.disabled).toBe(false)

    await act(async () => { sqlOpenBtn.click() })
    const openedSql = documents.active!
    expect(openedSql.name).toBe('Report_SqlServer.sql')
    expect(openedSql.database).toBe('BillingDB')
    expect(openedSql.targetId).toBe(targetId)
    expect(openedSql.attachWanted).toBe(true)
    expect(openedSql.lastServer).toBe('offline-sql-01')
    expect(openedSql.sessionNotice).toBeUndefined()
    expect(documents.getModel(openedSql.id)?.getEOL()).toBe('\r\n')

    // Click Open in BigQuery tab -> preserves dataset, targetId, attachWanted: false, lastServer, and CRLF EOL.
    await act(async () => { documents.activate(tab.id) })
    const bqOpenBtn = host.querySelector<HTMLButtonElement>('.cross-engine-pane[data-cross-dialect="bigquery"] .cross-engine-guard-open')!
    await act(async () => { bqOpenBtn.click() })
    const openedBq = documents.active!
    expect(openedBq.name).toBe('Report_BigQuery.sql')
    expect(openedBq.provider).toBe('bigquery')
    expect(openedBq.database).toBe('analytics_dw')
    expect(openedBq.targetId).toBe('00000000-0000-4000-8000-000000000098')
    expect(openedBq.attachWanted).toBe(false)
    expect(openedBq.lastServer).toBe('offline-bq-proj')
    expect(openedBq.sessionNotice).toBeUndefined()
    expect(documents.getModel(openedBq.id)?.getEOL()).toBe('\r\n')
  })

  it('R5 D2 #1: MultiTargetPopover falls back to targetId for offlineConn when target.connectionId is stale', async () => {
    const { connections, documents, databaseList, commands, mount } = uiFixture()
    connections.add(
      { ...connectionInfo('lost-sql-2'), generation: 1, displayName: 'Recovered Prod SQL', server: 'prod.corp.local', database: 'SalesDB', color: 'red' },
      { ...connectionOptions, server: 'prod.corp.local', database: 'SalesDB', displayName: 'Recovered Prod SQL', color: 'red', environment: 'Production' }
    )
    const sharedTargetId = connections.get('lost-sql-2')!.targetId!
    connections.markLostBefore(2)
    connections.add(
      { ...connectionInfo('sql-live'), generation: 2, displayName: 'Live SQL', server: 'live.corp.local', database: 'SalesDB' },
      { ...connectionOptions, server: 'live.corp.local', database: 'SalesDB', displayName: 'Live SQL' }
    )
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([['sql-live', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }]]]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    // Target carries a stale connectionId ('stale-sql-1') that is no longer in connections, plus matching targetId.
    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'stale-sql-1', targetId: sharedTargetId, provider: 'sqlserver', database: 'SalesDB', enabled: true, lastServer: 'prod.corp.local' },
        { connectionId: 'sql-live', provider: 'sqlserver', database: 'SalesDB', enabled: true }
      ]
    })

    const onReconnect = vi.fn()
    const { host, rerender } = await mount(createElement(MultiTargetPopover, { tabId: tab.id, onReconnectTarget: onReconnect }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    expect(dialog.textContent).toContain('Recovered Prod SQL')
    expect(dialog.textContent).toContain('PROD')

    const reconnectBtn = dialog.querySelector<HTMLButtonElement>('.multi-target-reconnect')!
    await act(async () => { reconnectBtn.click() })
    expect(onReconnect).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'stale-sql-1', targetId: sharedTargetId }), 'lost-sql-2')

    // Without onReconnectTarget, targeted connection.reconnect receives the lost connection's id ('lost-sql-2').
    const isEnabledSpy = vi.spyOn(commands, 'isEnabled').mockReturnValue(true)
    const executeSpy = vi.spyOn(commands, 'execute').mockResolvedValue(true)
    await rerender(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })
    const reconnectBtn2 = document.body.querySelector<HTMLButtonElement>('.multi-target-reconnect')!
    await act(async () => { reconnectBtn2.click() })
    expect(isEnabledSpy).toHaveBeenCalledWith('connection.reconnect', expect.objectContaining({
      target: expect.objectContaining({ node: expect.objectContaining({ connectionId: 'lost-sql-2', lost: true }) })
    }))
    expect(executeSpy).toHaveBeenCalledWith('connection.reconnect', expect.objectContaining({
      target: expect.objectContaining({ node: expect.objectContaining({ connectionId: 'lost-sql-2', lost: true }) })
    }), 'toolbar')
  })

  it('clears a refused Split notice on the first edit without a view change (UI-668)', async () => {
    const { documents, mount } = uiFixture()
    const valid = serializeCrossEngineSql('SELECT 1;', 'SELECT 2;')
    const sql = valid.replace('"bigquery"', 'bigquery')
    const tab = documents.openMultiQuery({ mode: 'cross', name: 'Headers.sql', sql, crossView: 'file', targets: [] })
    const { host } = await mount(createElement(CrossEngineEditor, {
      tabId: tab.id, visible: true, primarySlotRef: createRef<HTMLDivElement>()
    }))
    const split = host.querySelector<HTMLButtonElement>('.cross-engine-switch-btn')!
    await act(async () => { split.click() })
    expect(host.textContent).toContain('Cannot switch to Split view: Malformed -- #Dialect header on line 3.')
    const model = documents.getModel(tab.id)! as unknown as { edit(text: string): void }
    await act(async () => { model.edit(valid) })
    expect(host.textContent).not.toContain('Cannot switch to Split view')
    expect(documents.get(tab.id)?.crossView).toBe('file')
    await act(async () => { split.click() })
    expect(documents.get(tab.id)?.crossView).toBe('split')
  })

  it('R5 D2 #2: CrossEngineEditor disables view-switch buttons while busy, names the target view in switchError, and clears it on view or tab change', async () => {
    const { documents, mount } = uiFixture()
    const tab1 = documents.openMultiQuery({
      mode: 'cross',
      name: 'One.sql',
      sql: 'SELECT 1;',
      bigQuerySql: 'SELECT 2;',
      targets: []
    })
    const tab2 = documents.openMultiQuery({
      mode: 'cross',
      name: 'Two.sql',
      sql: 'SELECT 3;',
      bigQuerySql: 'SELECT 4;',
      targets: []
    })
    documents.activate(tab1.id)

    const primarySlot = createRef<HTMLDivElement>()
    const setCrossViewSpy = vi.spyOn(documents, 'setCrossView')

    // 1. Busy state disables toolbar view-switch buttons and blocks switching.
    const snapSpy = vi.spyOn(documents, 'getSnapshot').mockReturnValue({ ...documents.getSnapshot(), busy: true })
    const { host, rerender } = await mount(createElement(CrossEngineEditor, { tabId: tab1.id, visible: true, primarySlotRef: primarySlot }))
    const splitBtn = () => [...host.querySelectorAll<HTMLButtonElement>('.cross-engine-view-btn')].find(b => b.textContent?.includes('Split'))!
    const fileBtn = () => [...host.querySelectorAll<HTMLButtonElement>('.cross-engine-view-btn')].find(b => b.textContent?.includes('#Dialect File'))!
    expect(splitBtn().disabled).toBe(true)
    expect(fileBtn().disabled).toBe(true)
    await act(async () => { fileBtn().click() })
    expect(setCrossViewSpy).not.toHaveBeenCalled()

    // 2. Switching to File fails -> banner says "Cannot switch to File view: ...".
    snapSpy.mockRestore()
    await rerender(createElement(CrossEngineEditor, { tabId: tab1.id, visible: true, primarySlotRef: primarySlot }))
    expect(fileBtn().disabled).toBe(false)
    setCrossViewSpy.mockReturnValueOnce({ ok: false, reason: 'Document operation in progress.' })
    await act(async () => { fileBtn().click() })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Cannot switch to File view: Document operation in progress.')

    // 3. Switching tabId clears switchError automatically.
    await rerender(createElement(CrossEngineEditor, { tabId: tab2.id, visible: true, primarySlotRef: primarySlot }))
    expect(host.querySelector('[role="alert"]')).toBeNull()

    // 4. In File mode, busy disables the inline "Switch to Split view" button too; failure names Split view; external view change clears error.
    await rerender(createElement(CrossEngineEditor, { tabId: tab1.id, visible: true, primarySlotRef: primarySlot }))
    await act(async () => { fileBtn().click() })
    expect(documents.get(tab1.id)?.crossView).toBe('file')

    const busyFileSnap = vi.spyOn(documents, 'getSnapshot').mockReturnValue({ ...documents.getSnapshot(), busy: true })
    await rerender(createElement(CrossEngineEditor, { tabId: tab1.id, visible: true, primarySlotRef: primarySlot }))
    const inlineSplitBtn = () => host.querySelector<HTMLButtonElement>('.cross-engine-switch-btn')!
    expect(inlineSplitBtn().disabled).toBe(true)
    expect(splitBtn().disabled).toBe(true)
    expect(fileBtn().disabled).toBe(true)
    busyFileSnap.mockRestore()
    await rerender(createElement(CrossEngineEditor, { tabId: tab1.id, visible: true, primarySlotRef: primarySlot }))
    expect(inlineSplitBtn().disabled).toBe(false)

    // Corrupt header so switching to Split fails -> banner says "Cannot switch to Split view: ...".
    const primaryModel = documents.getModel(tab1.id)! as unknown as { edit(text: string): void }
    await act(async () => { primaryModel.edit('SELECT 1;') })
    await act(async () => { inlineSplitBtn().click() })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Cannot switch to Split view:')

    // Fixing headers and switching crossView externally clears switchError via the [crossView, tabId] effect.
    await act(async () => { primaryModel.edit(serializeCrossEngineSql('SELECT 1;', 'SELECT 2;')) })
    await act(async () => { documents.setCrossView(tab1.id, 'split') })
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })
})

describe('Round 6 Editor Surfaces regressions', () => {
  it('R6 #1: MultiTargetPopover derives effectiveSharedChoice synchronously on first paint so button never renders "Apply  to All"', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    addSqlConnection(connections, 'sql-1', 'SQL-01', { database: 'SalesDB' })
    addSqlConnection(connections, 'sql-2', 'SQL-02', { database: 'master' })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(new Map([
      ['sql-1', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }]],
      ['sql-2', [{ name: 'SalesDB', isSystem: false, isSnapshot: false }]]
    ]))
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'SalesDB', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    // Spy on button state right after synchronous commit (before passive useEffects run) inside act so no act warning fires.
    let firstPaintText = ''
    let firstPaintTitle = ''
    let firstPaintDisabled = true
    let btn!: HTMLButtonElement
    await act(async () => {
      flushSync(() => {
        host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click()
      })
      btn = document.body.querySelector<HTMLButtonElement>('.multi-target-apply-btn')!
      firstPaintText = btn.textContent ?? ''
      firstPaintTitle = btn.title
      firstPaintDisabled = btn.disabled
    })

    expect(firstPaintText).toBe('Apply SalesDB to All')
    expect(firstPaintTitle).toBe('Set every enabled SQL Server target to SalesDB')
    expect(firstPaintDisabled).toBe(false)

    // Clicking Apply immediately works using effectiveSharedChoice.
    await act(async () => { btn.click() })
    expect(documents.get(tab.id)!.multiTargets!.map(t => t.database)).toEqual(['SalesDB', 'SalesDB'])
  })

  it('M10: reports total selected targets vs shown targets in MultiTargetPopover and distinguishes hidden enabled vs detached targets', async () => {
    const { connections, documents, databaseList, mount } = uiFixture()
    const dbMap = new Map<string, readonly DatabaseInfo[]>()
    const names = ['Prod-East', 'Prod-West', 'Staging-1', 'Dev-1', 'Dev-2', 'QA-1', 'QA-2', 'Archive-1', 'Archive-2']
    names.forEach((name, index) => {
      const id = `sql-${index + 1}`
      addSqlConnection(connections, id, name, { database: 'master' })
      dbMap.set(id, [{ name: 'master', isSystem: true, isSnapshot: false }])
    })
    vi.spyOn(databaseList, 'getSnapshot').mockReturnValue(dbMap)
    vi.spyOn(databaseList, 'reload').mockResolvedValue()

    const detachedTargetId = connections.get('sql-3')!.targetId!
    const tab = documents.openMultiQuery({
      mode: 'same',
      targets: [
        { connectionId: 'sql-1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 'sql-2', provider: 'sqlserver', database: 'master', enabled: true },
        // Detached: matches sql-3 by targetId, without an attached live connectionId.
        { targetId: detachedTargetId, provider: 'sqlserver', database: 'master', enabled: true, attachWanted: false }
      ]
    })

    const { host } = await mount(createElement(MultiTargetPopover, { tabId: tab.id }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.multi-target-trigger')!.click() })

    const dialog = document.body.querySelector<HTMLElement>('.multi-target-popover')!
    const countEl = () => dialog.querySelector<HTMLElement>('.multi-target-section-count')!
    const filterInput = dialog.querySelector<HTMLInputElement>('.multi-target-filter input')!
    const setFilterText = async (value: string) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(filterInput, value)
        filterInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }

    // Unfiltered: exact total count without "(X shown)".
    expect(countEl().textContent).toBe('3 of 9 selected (1 detached)')
    expect(countEl().title).toBe('')

    // Filter to "Prod": both enabled targets shown, only the detached target is hidden (must not claim it "will still execute").
    await setFilterText('Prod')
    expect(countEl().textContent).toBe('3 of 9 selected (2 shown, 1 detached)')
    expect(countEl().title).toBe('1 detached target is hidden by the current filter.')
    expect(countEl().title).not.toContain('will still execute')

    // Filter to "Dev": 0 shown, 2 enabled + 1 detached hidden -> both described accurately.
    await setFilterText('Dev')
    expect(countEl().textContent).toBe('3 of 9 selected (0 shown, 1 detached)')
    expect(countEl().title).toBe('2 selected targets are hidden by the current filter and will still execute. 1 detached target is hidden by the current filter.')

    // Filter to "Staging-1": detached target shown, 2 enabled targets hidden -> only enabled targets mention execution.
    await setFilterText('Staging-1')
    expect(countEl().textContent).toBe('3 of 9 selected (1 shown, 1 detached)')
    expect(countEl().title).toBe('2 selected targets are hidden by the current filter and will still execute.')
  })
})
