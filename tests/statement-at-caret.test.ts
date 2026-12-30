// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { validateRequest, validateResult } from '../src/main/validation'
import { methodPolicies } from '../src/shared/ipc/methods'
import { maxLineMapSegments, translateLineMap, translateLineMapPosition, type ResolveStatementResult } from '../src/shared/statement-scope'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { defaultSettings, settingDef, type SettingKey } from '../src/shared/settings/catalog'
import { colorKeys } from '../src/shared/theme/registry'
import { StatementPreviewService, statementExecFlashClass, statementPreviewHoldDelayMs, statementPreviewPreambleClass, statementPreviewPrimaryClass } from '../src/renderer/src/editor/statement-preview'
import { DocumentService } from '../src/renderer/src/services/documents'
import { QueryService } from '../src/renderer/src/services/queries'
import { SafetyGuardService } from '../src/renderer/src/services/safety-guard'
import { BigQueryCostService, costOptOut } from '../src/renderer/src/services/bigquery-cost'
import { EventBus } from '../src/renderer/src/core/events'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { TargetService } from '../src/renderer/src/services/targets'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import QueryBar from '../src/renderer/src/QueryBar'
import { CommandService } from '../src/renderer/src/core/commands'
import { queryContribution } from '../src/renderer/src/contributions/query'
import { planConnectRequest } from '../src/renderer/src/connect-form'
import { executePendingQuery } from '../src/renderer/src/services/connection-opening'
import { connectionDefaults } from '../src/shared/connections'
import { cancellableRequests } from '../src/main/backend/renderer-requests'
import type { VariaApi } from '../src/shared/contracts'
import { deferred } from './fixtures/documents'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useSyncExternalStore: <T>(subscribe: (listener: () => void) => () => void, snapshot: () => T, server?: () => T) => react.useSyncExternalStore(subscribe, snapshot, server ?? snapshot) }
})

function makeModel(text: string) {
  const lines = text.split('\n')
  let version = 1
  return {
    getValue: vi.fn(() => text),
    getValueLength: () => text.length,
    getVersionId: () => version,
    bumpVersion: () => { version++ },
    getLineCount: () => lines.length,
    getLineMaxColumn: (line: number) => (lines[Math.max(0, Math.min(line - 1, lines.length - 1))] ?? '').length + 1,
    getWordAtPosition: () => null,
    isDisposed: () => false,
    onDidChangeContent: () => ({ dispose: () => {} })
  }
}

function makeFakeEditor(model: ReturnType<typeof makeModel>, initialPos = { lineNumber: 1, column: 1 }) {
  let pos = initialPos
  let selection = { isEmpty: () => true, startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }
  const handlers: Record<string, ((arg?: unknown) => void)[]> = {}
  const on = (name: string) => (cb: (arg?: unknown) => void) => {
    ;(handlers[name] ??= []).push(cb)
    return { dispose: () => { handlers[name] = (handlers[name] ?? []).filter(fn => fn !== cb) } }
  }
  const emit = (name: string, arg?: unknown) => { for (const cb of [...(handlers[name] ?? [])]) cb(arg) }
  const appliedDecorations: { items: unknown[]; cleared: boolean }[] = []

  const editor = {
    getModel: () => model as never,
    getPosition: () => pos,
    setPosition: (next: { lineNumber: number; column: number }) => { pos = next; emit('cursor') },
    getSelection: () => selection as never,
    setSelection: (next: typeof selection) => { selection = next },
    hasTextFocus: () => true,
    onDidBlurEditorWidget: on('blur'),
    onMouseDown: on('mouseDown'),
    onMouseMove: on('mouseMove'),
    onDidScrollChange: on('scroll'),
    onDidChangeCursorPosition: on('cursor'),
    onDidChangeModelContent: on('content'),
    onDidChangeModel: on('model'),
    createDecorationsCollection: (items: unknown[]) => {
      const record = { items, cleared: false }
      appliedDecorations.push(record)
      return { clear: () => { record.cleared = true } }
    }
  }
  return { editor, emit, appliedDecorations }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

describe('QOL-06 Execute Current Statement at Caret', () => {
  it('wires language.resolveStatement IPC policy, strict Zod schemas, bounded lineMap, and command/settings/theme catalogs', () => {
    expect(methodPolicies['language.resolveStatement']).toMatchObject({
      kind: 'unary',
      lane: 'lookup',
      providers: ['sqlserver', 'bigquery']
    })

    const req = validateRequest('language.resolveStatement', {
      sql: 'DECLARE @a INT = 1;\nSELECT @a;',
      line: 2,
      column: 4,
      dialect: 'sqlserver',
      includeBatchSetPreamble: true,
      requestId: crypto.randomUUID()
    })
    expect(req).toMatchObject({ line: 2, column: 4, dialect: 'sqlserver' })

    // Dead includeTempTables parameter is rejected by strict Zod schema.
    expect(() => validateRequest('language.resolveStatement', {
      sql: 'SELECT 1;',
      line: 1,
      column: 1,
      includeTempTables: true
    })).toThrow()

    // language.resolveStatement routes to LanguageRequests cancellation channel only when requestId is present.
    const channels = { explorer: 'e', scripting: 's', actions: 'a', ssis: 'i', activity: 'v', connections: 'c', language: 'lang' }
    expect(cancellableRequests('language.resolveStatement', channels, undefined, crypto.randomUUID())).toBe('lang')
    expect(cancellableRequests('language.resolveStatement', channels, undefined, undefined)).toBeUndefined()

    // Rejects invalid bounds and > 256 lineMap segments on query.execute and bigquery.dryRun.
    expect(() => validateRequest('language.resolveStatement', { sql: 'SELECT 1', line: 0, column: 1 })).toThrow()
    const oversizedLineMap = Array.from({ length: maxLineMapSegments + 1 }, (_, i) => ({
      effectiveStartLine: i + 1,
      sourceStartLine: i + 1,
      lineCount: 1
    }))
    expect(() => validateRequest('query.execute', {
      connectionId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      database: 'master',
      sql: 'SELECT 1',
      queryId: crypto.randomUUID(),
      maxRows: 0,
      timeoutSeconds: 0,
      lineMap: oversizedLineMap
    })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', {
      connectionId: crypto.randomUUID(),
      sql: 'SELECT 1',
      lineMap: oversizedLineMap
    })).toThrow()

    // H4: lineMapSchema rejects end-line overflow and overlapping / non-ascending effective ranges.
    expect(() => validateRequest('bigquery.dryRun', {
      connectionId: crypto.randomUUID(),
      sql: 'SELECT 1',
      lineMap: [{ effectiveStartLine: 1_000_000, sourceStartLine: 1, lineCount: 2 }]
    })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', {
      connectionId: crypto.randomUUID(),
      sql: 'SELECT 1',
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1_000_000, lineCount: 2 }]
    })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', {
      connectionId: crypto.randomUUID(),
      sql: 'SELECT 1',
      lineMap: [
        { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 3 },
        { effectiveStartLine: 3, sourceStartLine: 10, lineCount: 1 }
      ]
    })).toThrow()
    expect(() => validateRequest('bigquery.dryRun', {
      connectionId: crypto.randomUUID(),
      sql: 'SELECT 1',
      lineMap: [
        { effectiveStartLine: 5, sourceStartLine: 5, lineCount: 2 },
        { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 2 }
      ]
    })).toThrow()

    const res = validateResult('language.resolveStatement', {
      dialect: 'sqlserver',
      found: true,
      primaryRange: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 11, kind: 'SELECT' },
      preambleRanges: [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 20, kind: 'DECLARE' }],
      batchRange: { startLine: 1, startColumn: 1, endLine: 2, endColumn: 11, kind: 'BATCH' },
      effectiveSql: 'DECLARE @a INT = 1;\nSELECT @a;',
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 2 }],
      summary: 'Line 2 (+1 DECLARE)',
      notes: [],
      isSingleQuery: false,
      fallbackToBatch: false
    })
    expect(res).toMatchObject({ found: true, summary: 'Line 2 (+1 DECLARE)' })

    // Command, settings, and theme tokens registered cleanly.
    expect(commandDescriptor('query.executeStatementAtCaret').title).toBe('Execute Current Statement')
    expect(commandDescriptor('query.executeStatementAtCaret').keybindings).toEqual([{ key: 'mod+shift+enter', when: 'editorFocus || queryBarFocus' }])
    expect(commandDescriptor('edit.insertLineAbove').keybindings).toBeUndefined()
    expect(settingDef('queryExecution.statementAtCaret.withSelection').page).toBe('queryExecution.general')
    expect(settingDef('queryExecution.statementAtCaret.includeBatchSetPreamble').page).toBe('queryExecution.general')
    expect(settingDef('queryExecution.statementAtCaret.withSelection').default).toBe('runSelection')
    expect(settingDef('queryExecution.statementAtCaret.includeBatchSetPreamble').default).toBe(true)
    expect(colorKeys).toContain('editor.statementPreviewBg')
    expect(colorKeys).toContain('editor.statementPreviewPreambleBg')

    // translateLineMap and translateLineMapPosition helpers (including mid-line sourceStartColumn)
    expect(translateLineMap([
      { effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 },
      { effectiveStartLine: 2, sourceStartLine: 18, lineCount: 5 }
    ], 4)).toBe(20)
    expect(translateLineMapPosition([
      { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1, sourceStartColumn: 1 },
      { effectiveStartLine: 2, sourceStartLine: 1, lineCount: 1, sourceStartColumn: 28 }
    ], 2, 12)).toEqual({ line: 1, column: 39 })
    expect(translateLineMapPosition([
      { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1, sourceStartColumn: 1 },
      { effectiveStartLine: 2, sourceStartLine: 1, lineCount: 1, sourceStartColumn: 28 }
    ], 1, 5)).toEqual({ line: 1, column: 5 })
  })

  it('highlights statement + preamble on Ctrl+Shift hold and cleans up on keyup, blur, mouse click, scroll, and visibilitychange', async () => {
    const model = makeModel('DECLARE @x INT = 1;\n\nSELECT @x\nFROM dbo.Orders; SELECT 99;')
    const { editor, emit, appliedDecorations } = makeFakeEditor(model, { lineNumber: 3, column: 5 })
    const tab = { id: 'tab-1', kind: 'sql' as const, name: 'Q1.sql', database: 'master', provider: 'sqlserver' as const }
    const resolved: ResolveStatementResult = {
      dialect: 'sqlserver',
      found: true,
      primaryRange: { startLine: 3, startColumn: 1, endLine: 4, endColumn: 17, kind: 'SELECT' },
      preambleRanges: [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 20, kind: 'DECLARE' }],
      batchRange: { startLine: 1, startColumn: 1, endLine: 4, endColumn: model.getLineMaxColumn(4), kind: 'BATCH' },
      effectiveSql: 'DECLARE @x INT = 1;\nSELECT @x\nFROM dbo.Orders;',
      lineMap: [
        { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 },
        { effectiveStartLine: 2, sourceStartLine: 3, lineCount: 2 }
      ],
      summary: 'Lines 3–4 (+1 DECLARE)',
      notes: ['Uses #orders from line 1.'],
      isSingleQuery: false
    }
    const resolveStatement = vi.fn().mockResolvedValue({ ok: true, value: resolved })
    const onPreviewChange = vi.fn()
    const preview = new StatementPreviewService({
      platform: 'win32',
      api: { resolveStatement },
      documents: {
        get: id => id === tab.id ? tab as never : undefined,
        getModel: id => id === tab.id ? model as never : undefined,
        getSnapshot: () => ({ activeId: tab.id, documents: [tab] as never, busy: false }),
        editorOf: id => id === tab.id ? editor as never : undefined,
        subscribe: () => () => {}
      },
      settings: { get: (<K extends SettingKey>(key: K) => defaultSettings[key]) },
      onPreviewChange,
      holdDelayMs: 0
    })
    const bound = preview.bindEditor(editor as never)

    // Hold Ctrl+Shift -> resolves once (OS repeat events deduplicated) and applies both preamble & primary decorations.
    preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat: false })
    preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat: true })
    await flush()
    expect(resolveStatement).toHaveBeenCalledTimes(1)
    expect(preview.isArmed).toBe(true)
    expect(preview.getSnapshot().get(tab.id)?.pill).toBe('Statement · Lines 3–4 (+1 DECLARE)')
    expect(preview.getSnapshot().get(tab.id)?.tooltip).toContain('Uses #orders from line 1.')
    expect(appliedDecorations.length).toBe(1)
    expect(appliedDecorations[0]!.items).toEqual([
      expect.objectContaining({ options: expect.objectContaining({ className: statementPreviewPreambleClass, isWholeLine: true }) }),
      expect.objectContaining({ options: expect.objectContaining({ className: statementPreviewPrimaryClass, isWholeLine: false }) })
    ])
    expect(onPreviewChange).toHaveBeenLastCalledWith(tab.id, resolved)

    // Keyup clears immediately.
    preview.handleKeyUp({ key: 'Shift', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false })
    expect(preview.isArmed).toBe(false)
    expect(appliedDecorations[0]!.cleared).toBe(true)
    expect(preview.getSnapshot().size).toBe(0)
    expect(onPreviewChange).toHaveBeenLastCalledWith(tab.id, undefined)

    // Re-arming at the same caret hits cache (still 1 RPC), and mouse click clears (anti-stuck).
    preview.handleKeyDown({ key: 'Control', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    await flush()
    expect(resolveStatement).toHaveBeenCalledTimes(1)
    expect(preview.isArmed).toBe(true)
    emit('mouseDown')
    expect(preview.isArmed).toBe(false)
    expect(appliedDecorations[1]!.cleared).toBe(true)

    // Re-arm and verify mouseMove without Ctrl+Shift self-heals swallowed Windows keyup!
    preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    await flush()
    expect(preview.isArmed).toBe(true)
    emit('mouseMove', { event: { browserEvent: { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false } } })
    expect(preview.isArmed).toBe(false)

    // Re-arm and verify wheel scroll + blur clear.
    preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    await flush()
    emit('scroll')
    expect(preview.isArmed).toBe(false)

    preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    await flush()
    emit('blur')
    expect(preview.isArmed).toBe(false)

    // Flash applies flash classes and auto-clears.
    let flashCb: (() => void) | undefined
    const flashPreview = new StatementPreviewService({
      platform: 'win32',
      api: { resolveStatement },
      documents: {
        get: id => id === tab.id ? tab as never : undefined,
        getModel: id => id === tab.id ? model as never : undefined,
        getSnapshot: () => ({ activeId: tab.id, documents: [tab] as never, busy: false }),
        editorOf: id => id === tab.id ? editor as never : undefined,
        subscribe: () => () => {}
      },
      settings: { get: (<K extends SettingKey>(key: K) => defaultSettings[key]) },
      schedule: (cb => { flashCb = cb; return 1 as never })
    })
    flashPreview.flashExecuted(tab.id, resolved)
    const flashRecord = appliedDecorations.at(-1)!
    expect(flashRecord.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ options: expect.objectContaining({ className: statementExecFlashClass, isWholeLine: false }) })
    ]))
    expect(flashRecord.cleared).toBe(false)
    flashCb?.()
    expect(flashRecord.cleared).toBe(true)

    // H2: Focus outside SQL editor / QueryBar (or non-SQL workspace / Quick Input) does NOT arm preview.
    const unfocusedEditor = { ...editor, hasTextFocus: () => false }
    const unfocusedResolve = vi.fn().mockResolvedValue({ ok: true, value: resolved })
    let quickOpen = false
    let sqlWs = true
    let qbFocus = false
    const gatedPreview = new StatementPreviewService({
      platform: 'win32',
      api: { resolveStatement: unfocusedResolve },
      documents: {
        get: id => id === tab.id ? tab as never : undefined,
        getModel: id => id === tab.id ? model as never : undefined,
        getSnapshot: () => ({ activeId: tab.id, documents: [tab] as never, busy: false }),
        editorOf: id => id === tab.id ? unfocusedEditor as never : undefined,
        subscribe: () => () => {}
      },
      settings: { get: (<K extends SettingKey>(key: K) => defaultSettings[key]) },
      quickInputOpen: () => quickOpen,
      isSqlWorkspace: () => sqlWs,
      queryBarHasFocus: () => qbFocus,
      holdDelayMs: 0
    })
    gatedPreview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    await flush()
    expect(gatedPreview.isArmed).toBe(false)
    expect(unfocusedResolve).not.toHaveBeenCalled()

    // Non-SQL workspace blocks even if QueryBar flag were true.
    qbFocus = true
    sqlWs = false
    gatedPreview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    await flush()
    expect(gatedPreview.isArmed).toBe(false)
    expect(unfocusedResolve).not.toHaveBeenCalled()

    // Quick Input open blocks arming.
    sqlWs = true
    quickOpen = true
    gatedPreview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    await flush()
    expect(gatedPreview.isArmed).toBe(false)
    expect(unfocusedResolve).not.toHaveBeenCalled()

    // QueryBar focused in SQL workspace with Quick Input closed DOES arm.
    quickOpen = false
    gatedPreview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    await flush()
    expect(gatedPreview.isArmed).toBe(true)
    expect(unfocusedResolve).toHaveBeenCalledTimes(1)
    gatedPreview.dispose()

    bound.dispose()
    flashPreview.dispose()
    preview.dispose()
  })

  it('honors queryExecution.statementAtCaret.withSelection (runSelection vs expandToStatement)', async () => {
    const model = makeModel('SELECT 1;\nSELECT 2;')
    const { editor } = makeFakeEditor(model, { lineNumber: 2, column: 4 })
    editor.setSelection({ isEmpty: () => false, startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 5 })
    const tab = { id: 'tab-sel', kind: 'sql' as const, name: 'Q.sql', database: 'master', provider: 'sqlserver' as const }
    let withSelection: 'runSelection' | 'expandToStatement' = 'runSelection'
    const resolveStatement = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        dialect: 'sqlserver',
        found: true,
        primaryRange: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 10 },
        preambleRanges: [],
        effectiveSql: 'SELECT 2;',
        lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }],
        summary: 'Line 2',
        notes: []
      }
    })
    const preview = new StatementPreviewService({
      platform: 'win32',
      api: { resolveStatement },
      documents: {
        get: id => id === tab.id ? tab as never : undefined,
        getModel: id => id === tab.id ? model as never : undefined,
        getSnapshot: () => ({ activeId: tab.id, documents: [tab] as never, busy: false }),
        editorOf: id => id === tab.id ? editor as never : undefined,
        subscribe: () => () => {}
      },
      settings: {
        get: (<K extends SettingKey>(key: K) => (key === 'queryExecution.statementAtCaret.withSelection' ? withSelection : defaultSettings[key]) as never)
      }
    })

    // Default runSelection returns kind: 'selection' without invoking resolveStatement.
    expect(await preview.resolveForExecution(tab.id)).toMatchObject({ kind: 'selection' })
    expect(resolveStatement).not.toHaveBeenCalled()

    // expandToStatement resolves the full enclosing statement even when text is selected.
    withSelection = 'expandToStatement'
    const expanded = await preview.resolveForExecution(tab.id)
    expect(expanded.kind).toBe('statement')
    expect(resolveStatement).toHaveBeenCalledTimes(1)
    preview.dispose()
  })

  it('morphs QueryBar Execution Scope Pill to Statement · Lines X–Y (+N DECLARE) while holding Ctrl+Shift', () => {
    const value = workbenchFixture({ platform: 'win32' })
    value.api.push(readyBackend())
    const registry = new ConnectionTargetService()
    const targets = new TargetService(value.documents, value.queries, value.connections, value.files, registry)
    const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: () => undefined }
    const editorStatus = new EditorStatusService(cb => cb())
    const tab = value.documents.create('q.sql', 'DECLARE @a INT = 1;\nSELECT @a;', 'master')
    const previewMap = new Map([[tab.id, {
      tabId: tab.id,
      resolved: {
        dialect: 'sqlserver' as const,
        found: true,
        primaryRange: { startLine: 18, startColumn: 1, endLine: 29, endColumn: 10 },
        preambleRanges: [
          { startLine: 1, startColumn: 1, endLine: 1, endColumn: 20, kind: 'DECLARE' },
          { startLine: 2, startColumn: 1, endLine: 2, endColumn: 20, kind: 'DECLARE' }
        ],
        effectiveSql: 'SELECT 1;',
        lineMap: [{ effectiveStartLine: 1, sourceStartLine: 18, lineCount: 12 }],
        summary: 'Lines 18–29 (+2 DECLARE)',
        notes: []
      },
      summary: 'Lines 18–29 (+2 DECLARE)',
      pill: 'Statement · Lines 18–29 (+2 DECLARE)',
      tooltip: 'Execute Current Statement: Lines 18–29 (+2 DECLARE)'
    }]])

    const workbench = {
      ...value,
      targets,
      theme,
      editorStatus,
      statementPreview: { getSnapshot: () => previewMap, subscribe: () => () => {} }
    }
    const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: workbench as never, children: createElement(QueryBar) }))
    expect(html).toContain('data-statement-preview=""')
    // The words a short room leaves out are apart from the lines, which it keeps.
    expect(html).toContain('<span class="query-scope-text"><span class="query-scope-more">Statement · </span>Lines 18–29<span class="query-scope-more"> (+2 DECLARE)</span></span>')
    editorStatus.dispose()
    value.dispose()
  })

  it('threads lineMap through query.execute, SafetyGuardService, and BigQueryCostService dryRun preview', async () => {
    const events = new EventBus()
    const documents = new DocumentService(
      ((text: string) => ({ ...makeModel(text), setValue: () => {}, updateOptions: () => {}, dispose: () => {}, getEndOfLineSequence: () => 0, setEOL: () => {}, getAlternativeVersionId: () => 1, getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }), getValueLength: () => text.length })) as never,
      { closeQuerySession: vi.fn().mockResolvedValue({ ok: true, value: { closed: true } }) } as never,
      events,
      callback => callback(),
      { provider: () => 'bigquery' }
    )
    const tab = documents.create('bq.sql', 'DECLARE d DATE DEFAULT DATE "2026-01-01";\n\n\nSELECT d FROM ds.tbl;', 'ds', 'conn-bq', false)
    const executeSpy = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        resultSets: [],
        discardedResultSets: 0,
        messages: [],
        recordsAffected: 0,
        elapsedMs: 5,
        status: 'completed',
        completedBatches: 1,
        totalBatches: 1,
        database: 'ds',
        messagesTruncated: false,
        budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1 },
        completedAt: '2026-01-01T00:00:00.0000000'
      }
    })
    const dryRunSpy = vi.fn().mockResolvedValue({ ok: true, value: { bytesProcessed: 4096, statementType: 'SELECT' } })
    const classifySafetySpy = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        dialect: 'bigquery',
        statements: [{
          category: 'dmlUnscoped',
          kind: 'DELETE',
          startLine: 2,
          startColumn: 1,
          endLine: 2,
          endColumn: 20,
          batchNumber: 1,
          tempOnly: false,
          readOnlyAllowed: false,
          summary: 'DELETE WHERE TRUE'
        }],
        hasSyntaxErrors: false,
        readOnlySafe: false
      }
    })
    const connection = { id: 'conn-bq', server: 'proj', database: 'ds', serverVersion: 'bq', generation: 1, providerId: 'bigquery' as const, environment: 'Production', options: { provider: 'bigquery' as const, project: 'proj' } }
    const resultsSink = { begin: vi.fn(), finish: vi.fn().mockResolvedValue(undefined) }

    const queries = new QueryService(
      documents,
      { execute: executeSpy, cancel: vi.fn(), confirmSessions: vi.fn(), querySessionState: vi.fn() } as never,
      id => id === connection.id ? connection as never : undefined,
      events,
      resultsSink as never
    )

    const lineMap = [
      { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 },
      { effectiveStartLine: 2, sourceStartLine: 4, lineCount: 1 }
    ]

    // Verify SafetyGuardService translates classified statement line AND mid-line column via lineMap!
    const midLineMap = [
      { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1, sourceStartColumn: 1 },
      { effectiveStartLine: 2, sourceStartLine: 1, lineCount: 1, sourceStartColumn: 28 }
    ]
    const safetyAsk = vi.fn().mockResolvedValue(true)
    const safetyGuard = new SafetyGuardService({
      api: { classifySafety: classifySafetySpy },
      monaco: { MarkerSeverity: { Error: 8 }, editor: { setModelMarkers: vi.fn() } } as never,
      documents,
      connections: { get: id => id === connection.id ? connection as never : undefined },
      queries,
      settings: { getSnapshot: () => ({ values: defaultSettings }) },
      safetyPrompts: { ask: safetyAsk },
      events
    })
    const safetyOutcome = await safetyGuard.beforeExecute(tab.id, 'DECLARE d DATE;\nDELETE FROM ds.tbl WHERE TRUE;', { line: 1, column: 28 }, new AbortController().signal, midLineMap)
    expect(safetyOutcome.allowed).toBe(true)
    expect(safetyAsk).toHaveBeenCalledWith(expect.objectContaining({
      groups: [expect.objectContaining({
        statements: [expect.objectContaining({ startLine: 1, startColumn: 28, endLine: 1, endColumn: 47 })]
      })]
    }), expect.anything(), expect.any(Function))

    // Verify BigQueryCostService previewStatement runs free dryRun with lineMap + startColumn and restores fresh background estimate on clearStatementPreview!
    const bqCost = new BigQueryCostService({
      api: { bigQueryDryRun: dryRunSpy },
      documents,
      connections: { get: id => id === connection.id ? connection as never : undefined, isLive: id => id === connection.id, subscribe: () => () => {} },
      settings: { get: (<K extends SettingKey>(k: K) => defaultSettings[k]), subscribe: () => () => {}, choose: async () => {} },
      events,
      monaco: { MarkerSeverity: { Error: 8 }, editor: { setModelMarkers: vi.fn() } } as never,
      ask: vi.fn().mockResolvedValue({ run: true }),
      optOut: costOptOut({ loadConnectionLibrary: vi.fn().mockResolvedValue({ ok: true, value: { bigQuery: { profiles: [] } } }), setBigQueryCostPrompt: vi.fn() } as never)
    })
    bqCost.previewStatement(tab.id, 'SELECT 1', lineMap, 12)
    await flush()
    expect(dryRunSpy).toHaveBeenCalledWith(expect.objectContaining({ sql: 'SELECT 1', lineMap, startColumn: 12 }))
    expect(bqCost.getSnapshot().get(tab.id)).toEqual({ phase: 'estimate', bytes: 4096 })
    bqCost.clearStatementPreview(tab.id)
    expect(bqCost.getSnapshot().get(tab.id)).toBeUndefined()

    // L1: If a background document dryRun resolves while Ctrl+Shift preview is active, clearStatementPreview restores the completed estimate rather than stale 'checking'.
    let resolveBg!: (value: { ok: true; value: { bytesProcessed: number; statementType: string } }) => void
    const bgDryRun = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { resolveBg = resolve }))
      .mockResolvedValueOnce({ ok: true, value: { bytesProcessed: 128, statementType: 'SELECT' } })
    const bqCost2 = new BigQueryCostService({
      api: { bigQueryDryRun: bgDryRun },
      documents,
      connections: { get: id => id === connection.id ? connection as never : undefined, isLive: id => id === connection.id, subscribe: () => () => {} },
      settings: { get: (<K extends SettingKey>(k: K) => defaultSettings[k]), subscribe: () => () => {}, choose: async () => {} },
      events,
      monaco: { MarkerSeverity: { Error: 8 }, editor: { setModelMarkers: vi.fn() } } as never,
      ask: vi.fn().mockResolvedValue({ run: true }),
      optOut: costOptOut({ loadConnectionLibrary: vi.fn().mockResolvedValue({ ok: true, value: { bigQuery: { profiles: [] } } }), setBigQueryCostPrompt: vi.fn() } as never)
    })
    const bgRun = bqCost2.beforeExecute(tab.id, 'SELECT 99')
    // Background dryRun is now in 'checking' phase; arm Ctrl+Shift preview while it is in flight.
    expect(bqCost2.getSnapshot().get(tab.id)).toEqual({ phase: 'checking' })
    bqCost2.previewStatement(tab.id, 'SELECT 2', lineMap)
    await flush()
    expect(bqCost2.getSnapshot().get(tab.id)).toEqual({ phase: 'estimate', bytes: 128 })
    // Now background dryRun completes while preview is still active!
    resolveBg({ ok: true, value: { bytesProcessed: 8192, statementType: 'SELECT' } })
    await bgRun
    // Preview pill remains visible until released; releasing restores fresh 8192 estimate, NOT stale 'checking'!
    expect(bqCost2.getSnapshot().get(tab.id)).toEqual({ phase: 'estimate', bytes: 128 })
    bqCost2.clearStatementPreview(tab.id)
    expect(bqCost2.getSnapshot().get(tab.id)).toEqual({ phase: 'estimate', bytes: 8192 })
    bqCost2.dispose()

    // Verify query.executeStatementAtCaret command executes with effectiveSql + lineMap + mid-line startColumn (not overridden to 1)!
    const commands = new CommandService({ state: () => ({ activeWorkspace: 'sql', activeDocumentProvider: 'bigquery', activeDocumentIsQuery: true, activeDocumentConnected: true, backendReady: true, queryRunning: false, documentBusy: false, activeDocumentIsMultiServer: false } as never), modalOpen: () => false })
    const bqMidLineMap = [
      { effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1, sourceStartColumn: 1 },
      { effectiveStartLine: 2, sourceStartLine: 4, lineCount: 1, sourceStartColumn: 28 }
    ]
    const resolved: ResolveStatementResult = {
      dialect: 'bigquery',
      found: true,
      primaryRange: { startLine: 4, startColumn: 28, endLine: 4, endColumn: 49 },
      preambleRanges: [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 42, kind: 'DECLARE' }],
      effectiveSql: 'DECLARE d DATE DEFAULT DATE "2026-01-01";\nSELECT d FROM ds.tbl;',
      lineMap: bqMidLineMap,
      summary: 'Line 4 (+1 DECLARE)',
      notes: []
    }
    const previewSvc = {
      clear: vi.fn(),
      flashExecuted: vi.fn(),
      resolveForExecution: vi.fn().mockResolvedValue({ kind: 'statement', resolved, status: () => 'current' })
    }
    const reg = queryContribution({
      commands,
      queries,
      documents,
      connections: { isLive: () => true, get: () => connection as never, connectionTargets: { get: () => undefined } } as never,
      targets: {} as never,
      quickInput: {} as never,
      events,
      backend: { getSnapshot: () => ({ state: { status: 'ready' } }) } as never,
      statementPreview: previewSvc as never
    }, { databases: vi.fn() })

    await commands.execute('query.executeStatementAtCaret', { tabId: tab.id }, 'keybinding')
    expect(previewSvc.flashExecuted).toHaveBeenCalledWith(tab.id, resolved)
    expect(executeSpy).toHaveBeenCalledWith(expect.objectContaining({
      sql: resolved.effectiveSql,
      startLine: 4,
      startColumn: 28,
      lineMap: bqMidLineMap
    }))

    reg.dispose()
    bqCost.dispose()
    safetyGuard.dispose()
    queries.dispose()
    documents.dispose()
  })

  it('requires ~300 ms modifier-only hold before resolving/dry-running, ignores Ctrl+Shift+Z, and cancels in-flight resolves via languageCancel', async () => {
    const model = makeModel('SELECT 1;\nSELECT 2;')
    const { editor } = makeFakeEditor(model, { lineNumber: 2, column: 4 })
    const tab = { id: 'tab-hold', kind: 'sql' as const, name: 'Hold.sql', database: 'ds', provider: 'bigquery' as const }
    const resolved: ResolveStatementResult = {
      dialect: 'bigquery',
      found: true,
      primaryRange: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 10, kind: 'SELECT' },
      preambleRanges: [],
      effectiveSql: 'SELECT 2;',
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1, sourceStartColumn: 1 }],
      summary: 'Line 2',
      notes: []
    }
    let pendingResolve: ((value: { ok: true; value: ResolveStatementResult }) => void) | undefined
    const resolveStatement = vi.fn(() => new Promise<{ ok: true; value: ResolveStatementResult }>(resolve => { pendingResolve = resolve }))
    const languageCancel = vi.fn().mockResolvedValue({ ok: true, value: { cancelled: 1 } })
    const onPreviewChange = vi.fn()

    const scheduled: { id: number; cb: () => void; ms: number; cancelled: boolean }[] = []
    let nextTimerId = 1
    const preview = new StatementPreviewService({
      platform: 'win32',
      api: { resolveStatement, languageCancel },
      documents: {
        get: id => id === tab.id ? tab as never : undefined,
        getModel: id => id === tab.id ? model as never : undefined,
        getSnapshot: () => ({ activeId: tab.id, documents: [tab] as never, busy: false }),
        editorOf: id => id === tab.id ? editor as never : undefined,
        subscribe: () => () => {}
      },
      settings: { get: (<K extends SettingKey>(key: K) => defaultSettings[key]) },
      onPreviewChange,
      schedule: (cb, ms) => {
        const entry = { id: nextTimerId++, cb, ms, cancelled: false }
        scheduled.push(entry)
        return entry.id as never
      },
      cancelSchedule: handle => {
        const found = scheduled.find(t => t.id === (handle as unknown as number))
        if (found) found.cancelled = true
      }
    })

    // 5x Ctrl+Shift+Z (redo chord) MUST call resolveStatement 0 times and trigger 0 BigQuery dry runs!
    for (let i = 0; i < 5; i++) {
      preview.handleKeyDown({ key: 'Control', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false })
      preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
      preview.handleKeyDown({ key: 'z', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
      preview.handleKeyUp({ key: 'z', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
      preview.handleKeyUp({ key: 'Shift', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false })
      preview.handleKeyUp({ key: 'Control', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false })
    }
    expect(resolveStatement).toHaveBeenCalledTimes(0)
    expect(onPreviewChange).toHaveBeenCalledTimes(0)
    expect(scheduled.every(t => t.cancelled)).toBe(true)

    // Holding Ctrl+Shift alone schedules a ~300 ms hold delay; firing it starts resolveStatement with a requestId.
    preview.handleKeyDown({ key: 'Control', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false })
    preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
    expect(resolveStatement).toHaveBeenCalledTimes(0)
    const activeTimer = scheduled.at(-1)!
    expect(activeTimer.ms).toBe(statementPreviewHoldDelayMs)
    expect(activeTimer.cancelled).toBe(false)
    activeTimer.cb()
    expect(resolveStatement).toHaveBeenCalledTimes(1)
    const sentRequestId = (resolveStatement.mock.calls[0] as unknown as [{ requestId?: string }])[0].requestId
    expect(sentRequestId).toMatch(/^[0-9a-f-]{36}$/i)

    // Releasing Ctrl+Shift while resolveStatement is still in flight cancels it through languageCancel!
    preview.handleKeyUp({ key: 'Shift', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false })
    expect(languageCancel).toHaveBeenCalledWith([sentRequestId])
    // Late resolution after release must not paint or fire BigQuery preview.
    pendingResolve?.({ ok: true, value: resolved })
    await flush()
    expect(preview.isArmed).toBe(false)
    expect(onPreviewChange).not.toHaveBeenCalledWith(tab.id, resolved)
    preview.dispose()
  })

  it('wires real StatementPreviewService end to end: disconnected connect-first (statement only), { ok: false } error toast, fallbackToBatch refusal, stale-var refusal, and single getValue() copy', async () => {
    const events = new EventBus()
    const createdModels = new Map<string, ReturnType<typeof makeModel>>()
    const documents = new DocumentService(
      ((text: string) => {
        const m = makeModel(text)
        const full = {
          ...m,
          setValue: () => {},
          updateOptions: () => {},
          dispose: () => {},
          getEndOfLineSequence: () => 0,
          setEOL: () => {},
          getAlternativeVersionId: () => 1,
          getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
        }
        createdModels.set(text, full)
        return full
      }) as never,
      { closeQuerySession: vi.fn().mockResolvedValue({ ok: true, value: { closed: true } }) } as never,
      events,
      callback => callback()
    )

    const script = 'DELETE FROM dbo.Orders;\nDECLARE @x INT = 1; SELECT @x + 1;'
    const tab = documents.create('q.sql', script, 'master', undefined, false)
    const model = createdModels.get(script)!
    const { editor } = makeFakeEditor(model, { lineNumber: 2, column: 25 })
    const previewDocuments = {
      get: (id: string) => documents.get(id),
      getModel: (id: string) => documents.getModel(id),
      getSnapshot: () => documents.getSnapshot(),
      editorOf: (id: string) => (id === tab.id ? editor as never : documents.editorOf(id)),
      subscribe: (listener: () => void) => documents.subscribe(listener)
    }

    const executeSpy = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        resultSets: [],
        discardedResultSets: 0,
        messages: [],
        recordsAffected: 0,
        elapsedMs: 2,
        status: 'completed',
        completedBatches: 1,
        totalBatches: 1,
        database: 'master',
        messagesTruncated: false,
        budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1 },
        completedAt: '2026-01-01T00:00:00.0000000'
      }
    })
    const liveConn = { id: 'conn-1', targetId: 'target-1', server: 'srv', database: 'master', serverVersion: '16', generation: 1, providerId: 'sqlserver' as const }
    let connected = false
    const connections = {
      isLive: (id: string) => connected && id === liveConn.id,
      get: (id: string) => connected && (id === liveConn.id || id === liveConn.targetId) ? liveConn as never : undefined,
      bindingRevision: () => 1,
      connectionTargets: { get: () => undefined }
    }
    const queries = new QueryService(
      documents,
      { execute: executeSpy, cancel: vi.fn(), confirmSessions: vi.fn(), querySessionState: vi.fn() } as never,
      id => connections.get(id),
      events,
      { begin: vi.fn(), finish: vi.fn().mockResolvedValue(undefined) } as never
    )

    const resolveStatement = vi.fn()
    const notifications = { notify: vi.fn() }
    const statementPreview = new StatementPreviewService({
      platform: 'win32',
      api: { resolveStatement },
      documents: previewDocuments,
      connections,
      settings: { get: (<K extends SettingKey>(key: K) => defaultSettings[key]) }
    })

    const commands = new CommandService({
      state: () => ({
        activeWorkspace: 'sql',
        activeDocumentProvider: 'sqlserver',
        activeDocumentIsQuery: true,
        activeDocumentConnected: connected,
        backendReady: true,
        queryRunning: false,
        documentBusy: false,
        activeDocumentIsMultiServer: false
      } as never),
      modalOpen: () => false
    })
    const reg = queryContribution({
      commands,
      queries,
      documents,
      connections: connections as never,
      targets: {} as never,
      quickInput: {} as never,
      events,
      backend: { getSnapshot: () => ({ state: { status: 'ready' } }) } as never,
      notifications: notifications as never,
      statementPreview
    }, { databases: vi.fn() })

    // 1. Disconnected tab: Ctrl+Shift+Enter emits query.connectRequested with mode: 'statement', NEVER executes whole buffer after connect!
    const connectEvents: { tabId: string; mode?: string }[] = []
    const unsub = events.subscribe(e => {
      if (e.type === 'query.connectRequested') connectEvents.push({ tabId: e.tabId, mode: e.mode })
    })
    await commands.execute('query.executeStatementAtCaret', { tabId: tab.id }, 'keybinding')
    expect(connectEvents).toEqual([{ tabId: tab.id, mode: 'statement' }])
    expect(executeSpy).not.toHaveBeenCalled()

    const plan = planConnectRequest(false, false, 1, {
      kind: 'execute',
      pendingExecute: { tabId: connectEvents[0]!.tabId, kind: connectEvents[0]!.mode as 'statement', cancel: () => {}, resume: async () => {} }
    }, connectionDefaults('win32'))
    expect(plan).toMatchObject({ action: 'open', pendingExecute: { tabId: tab.id, kind: 'statement' } })

    const resolvedStmt: ResolveStatementResult = {
      dialect: 'sqlserver',
      found: true,
      primaryRange: { startLine: 2, startColumn: 21, endLine: 2, endColumn: 35, kind: 'SELECT' },
      preambleRanges: [{ startLine: 2, startColumn: 1, endLine: 2, endColumn: 20, kind: 'DECLARE' }],
      effectiveSql: 'DECLARE @x INT = 1;\nSELECT @x + 1;',
      lineMap: [
        { effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1, sourceStartColumn: 1 },
        { effectiveStartLine: 2, sourceStartLine: 2, lineCount: 1, sourceStartColumn: 21 }
      ],
      summary: 'Line 2 (+1 DECLARE)',
      notes: []
    }
    resolveStatement.mockResolvedValueOnce({ ok: true, value: resolvedStmt })
    model.getValue.mockClear()

    // Simulate connection opening & executePendingQuery completing the connect-first round trip.
    connected = true
    await executePendingQuery({
      tabId: tab.id,
      kind: 'statement',
      opened: { id: liveConn.id, targetId: liveConn.targetId, generation: 1, bindingRevision: 1, reused: false, current: {} as never, selected: {} as never },
      connections: connections as never,
      documents,
      targets: {
        changeConnection: async (id, connId) => {
          documents.update(id, { connectionId: connId, targetId: liveConn.targetId, attachWanted: true })
        }
      },
      queries,
      executeStatement: id => commands.execute('query.executeStatementAtCaret', { tabId: id }, 'keybinding')
    })
    await flush()

    // Executed ONLY the caret statement (NOT the whole buffer containing DELETE!), carrying lineMap with sourceStartColumn: 21, and copied model.getValue() only ONCE!
    expect(executeSpy).toHaveBeenCalledTimes(1)
    expect(executeSpy).toHaveBeenCalledWith(expect.objectContaining({
      sql: 'DECLARE @x INT = 1;\nSELECT @x + 1;',
      startLine: 2,
      lineMap: resolvedStmt.lineMap
    }))
    expect(model.getValue).toHaveBeenCalledTimes(1)

    // 2. { ok: false } resolver failure surfaces as an ERROR toast (NOT "No executable statement at the caret.").
    model.bumpVersion()
    resolveStatement.mockResolvedValueOnce({ ok: false, error: 'Backend request timed out.', code: 'TIMEOUT' })
    await commands.execute('query.executeStatementAtCaret', { tabId: tab.id }, 'keybinding')
    expect(notifications.notify).toHaveBeenLastCalledWith({ severity: 'error', message: 'Backend request timed out.' })
    expect(executeSpy).toHaveBeenCalledTimes(1)

    // 2b (M6). CANCELLED resolveForExecution returns silently with NO error toast!
    model.bumpVersion()
    notifications.notify.mockClear()
    resolveStatement.mockResolvedValueOnce({ ok: false, error: 'The operation was canceled.', code: 'CANCELLED' })
    await commands.execute('query.executeStatementAtCaret', { tabId: tab.id }, 'keybinding')
    expect(notifications.notify).not.toHaveBeenCalled()
    expect(executeSpy).toHaveBeenCalledTimes(1)

    // 3. fallbackToBatch: true is refused with a WARNING toast and does NOT execute the whole batch!
    model.bumpVersion()
    resolveStatement.mockResolvedValueOnce({
      ok: true,
      value: {
        dialect: 'sqlserver',
        found: true,
        primaryRange: { startLine: 1, startColumn: 1, endLine: 2, endColumn: 35, kind: 'BATCH' },
        preambleRanges: [],
        effectiveSql: script,
        lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 2, sourceStartColumn: 1 }],
        summary: 'Lines 1–2',
        notes: ['Syntax error near caret prevents isolating a single statement.'],
        fallbackToBatch: true
      }
    })
    await commands.execute('query.executeStatementAtCaret', { tabId: tab.id }, 'keybinding')
    expect(notifications.notify).toHaveBeenLastCalledWith({
      severity: 'warning',
      message: 'Syntax error near caret prevents isolating a single statement.'
    })
    expect(executeSpy).toHaveBeenCalledTimes(1)

    // 4. Stale-variable / DML refusal (found: false with refusal note) surfaces as WARNING toast naming variable & line and does NOT execute!
    model.bumpVersion()
    resolveStatement.mockResolvedValueOnce({
      ok: true,
      value: {
        dialect: 'sqlserver',
        found: false,
        preambleRanges: [],
        effectiveSql: '',
        lineMap: [],
        summary: 'Cannot isolate statement',
        notes: ['Cannot isolate statement: @keep is assigned dynamically at line 2 (not replayed). Run the full batch or select the statements to execute.']
      }
    })
    await commands.execute('query.executeStatementAtCaret', { tabId: tab.id }, 'keybinding')
    expect(notifications.notify).toHaveBeenLastCalledWith({
      severity: 'warning',
      message: 'Cannot isolate statement: @keep is assigned dynamically at line 2 (not replayed). Run the full batch or select the statements to execute.'
    })
    expect(executeSpy).toHaveBeenCalledTimes(1)

    unsub.dispose()
    reg.dispose()
    statementPreview.dispose()
    queries.dispose()
    documents.dispose()
  })
})

describe('Execute Current Statement while the statement lookup is pending', () => {
  const response = {
    ok: true, value: {
      dialect: 'sqlserver', found: true,
      primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 10, kind: 'SELECT' },
      preambleRanges: [], effectiveSql: 'SELECT 1;',
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, sourceStartColumn: 1, lineCount: 1 }],
      summary: 'Line 1', notes: []
    }
  } as const

  function setup() {
    const f = workbenchFixture()
    f.api.push(readyBackend())
    const { documents, connections, settings, context, api } = f
    connections.add(connectionInfo('one'), connectionOptions)
    connections.add(connectionInfo('two'), connectionOptions)
    const tab = documents.create('q.sql', 'SELECT 1;\nSELECT 2;', 'master', 'one')
    const lookup = deferred<typeof response>()
    const resolveStatement = vi.fn<VariaApi['resolveStatement']>().mockResolvedValue(response).mockReturnValueOnce(lookup.promise)
    const notify = vi.spyOn(f.notifications, 'notify')
    const languageCancel = vi.fn<VariaApi['languageCancel']>()
    const overrides: Partial<Record<SettingKey, unknown>> = {}
    const preview = new StatementPreviewService({
      platform: 'win32', api: { resolveStatement, languageCancel }, documents, connections, holdDelayMs: 0,
      settings: { get: (<K extends SettingKey>(key: K) => (overrides[key] ?? settings.get(key)) as never) }
    })
    const commands = new CommandService({ state: () => context.getState(), modalOpen: () => false })
    const contribution = queryContribution({ ...f, commands, statementPreview: preview }, api)
    const run = () => commands.execute('query.executeStatementAtCaret', { tabId: tab.id }, 'keybinding')
    const start = () => {
      const running = run()
      expect(resolveStatement).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'one', line: 1, column: 1 }))
      expect(api.execute).not.toHaveBeenCalled()
      return running
    }
    return {
      ...f, tab, run, start, resolveStatement, languageCancel, overrides, notify, finish: () => lookup.resolve(response), preview,
      dispose: () => { contribution.dispose(); preview.dispose(); f.dispose() }
    }
  }

  const cancelled = { severity: 'info', message: 'Execute Current Statement was canceled because the query, target or statement settings changed. Review the query and run it again.' }

  it.each(['server', 'database', 'database and back', 'edit', 'other line', 'switch tabs and back', 'rebind', 'preamble', 'selection mode', 'superseded', 'blur', 'closed', 'unchanged'])('checks ownership before dispatch — %s', async change => {
    const f = setup()
    try {
      const { documents, targets, connections, tab, api } = f
      const pending = f.start()
      if (change === 'server') {
        await targets.changeConnection(tab.id, 'two')
        expect(documents.get(tab.id)?.connectionId).toBe('two')
      }
      if (change.startsWith('database')) {
        targets.changeDatabase(tab.id, 'newdb')
        expect(documents.get(tab.id)?.database).toBe('newdb')
        if (change === 'database and back') targets.changeDatabase(tab.id, 'master')
      }
      if (change === 'edit') {
        documents.getModel(tab.id)!.applyEdits([{ range: { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 }, text: '3' }])
      }
      if (change === 'switch tabs and back') {
        documents.create('Other.sql', 'SELECT 4;', 'master', 'two')
        documents.activate(tab.id)
      }
      if (change === 'rebind') vi.spyOn(connections, 'bindingRevision').mockReturnValue(78)
      if (change === 'superseded') await f.run()
      if (change === 'blur') f.preview.clear()
      if (change === 'other line') {
        documents.getModel(tab.id)!.applyEdits([{ range: { startLineNumber: 2, startColumn: 10, endLineNumber: 2, endColumn: 10 }, text: ' ' }])
      }
      const preamble = 'queryExecution.statementAtCaret.includeBatchSetPreamble'
      if (change === 'preamble') f.overrides[preamble] = !f.settings.get(preamble)
      if (change === 'selection mode') f.overrides['queryExecution.statementAtCaret.withSelection'] = 'expandToStatement'
      if (change === 'closed') await documents.close(tab.id)
      if (['server', 'database', 'database and back', 'switch tabs and back', 'closed', 'superseded'].includes(change)) {
        const { requestId } = f.resolveStatement.mock.calls[0][0]
        expect(requestId).toBeTruthy()
        expect(f.languageCancel).toHaveBeenCalledExactlyOnceWith([requestId])
      }
      if (change === 'blur') expect(f.languageCancel).not.toHaveBeenCalled()
      f.finish()
      await pending
      if (change === 'unchanged' || change === 'superseded' || change === 'blur') {
        expect(f.notify).not.toHaveBeenCalledWith(cancelled)
        expect(api.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          connectionId: 'one', database: 'master', sessionId: tab.id, sql: 'SELECT 1;'
        }))
      } else {
        expect(api.execute).not.toHaveBeenCalled()
        expect(f.notify).toHaveBeenCalledWith(cancelled)
      }
    } finally { f.dispose() }
  })

  it('keeps an explicit execution through a fresh modifier hold and release without a second parse', async () => {
    const f = setup()
    try {
      const { editor } = makeFakeEditor(f.documents.getModel(f.tab.id) as never)
      vi.spyOn(f.documents, 'editorOf').mockReturnValue(editor as never)
      const pending = f.start()
      f.preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })
      f.preview.handleKeyUp({ key: 'Shift', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false })
      expect(f.languageCancel).not.toHaveBeenCalled()
      f.finish()
      await pending
      expect(f.resolveStatement).toHaveBeenCalledOnce()
      expect(f.api.execute).toHaveBeenCalledOnce()
      expect(f.notify).not.toHaveBeenCalledWith(cancelled)
    } finally { f.dispose() }
  })

  it('ignores a reply when a nonempty selection changes under expandToStatement', async () => {
    const f = setup()
    try {
      f.overrides['queryExecution.statementAtCaret.withSelection'] = 'expandToStatement'
      const { editor } = makeFakeEditor(f.documents.getModel(f.tab.id) as never)
      vi.spyOn(f.documents, 'editorOf').mockReturnValue(editor as never)
      const selected = { isEmpty: () => false, startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 5 }
      editor.setSelection(selected)
      const pending = f.start()
      editor.setSelection({ ...selected, endColumn: 8 })
      f.finish()
      await pending
      expect(f.api.execute).not.toHaveBeenCalled()
      expect(f.notify).toHaveBeenCalledWith(cancelled)
    } finally { f.dispose() }
  })

  it('does not run twice when a newer batch completed before the lookup returned', async () => {
    const f = setup()
    try {
      const pending = f.start()
      await f.queries.execute(f.tab.id)
      expect(f.api.execute).toHaveBeenCalledOnce()
      f.finish()
      await pending
      expect(f.api.execute).toHaveBeenCalledOnce()
      expect(f.notify).not.toHaveBeenCalledWith(cancelled)
    } finally { f.dispose() }
  })

  it('silently drops the older of two cached executions dispatched together', async () => {
    const f = setup()
    try {
      const pending = f.start()
      f.finish()
      await pending
      f.api.execute.mockClear()
      await Promise.all([f.run(), f.run()])
      expect(f.resolveStatement).toHaveBeenCalledOnce()
      expect(f.api.execute).toHaveBeenCalledOnce()
      expect(f.notify).not.toHaveBeenCalledWith(cancelled)
    } finally { f.dispose() }
  })

  it('rejects a moved caret and never caches the late result', async () => {
    const f = setup()
    try {
      const { editor } = makeFakeEditor(f.documents.getModel(f.tab.id) as never)
      const spy = vi.spyOn(f.documents, 'editorOf').mockReturnValue(editor as never)
      const pending = f.start()
      editor.setPosition({ lineNumber: 2, column: 1 })
      f.finish()
      await pending
      expect(f.api.execute).not.toHaveBeenCalled()
      expect(f.notify).toHaveBeenCalledWith(cancelled)
      spy.mockRestore()
      await f.run()
      expect(f.resolveStatement).toHaveBeenCalledTimes(2)
      expect(f.api.execute).toHaveBeenCalledOnce()
    } finally { f.dispose() }
  })

  it('never expands a vanished selection to the entire batch', async () => {
    const f = setup()
    try {
      const { editor } = makeFakeEditor(f.documents.getModel(f.tab.id) as never)
      vi.spyOn(f.documents, 'editorOf').mockReturnValue(editor as never)
      editor.setSelection({ isEmpty: () => false, startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 10 })
      const pending = f.run()
      editor.setSelection({ isEmpty: () => true, startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
      await pending
      expect(f.api.execute).not.toHaveBeenCalled()
      expect(f.notify).toHaveBeenCalledWith(cancelled)
    } finally { f.dispose() }
  })

  it('checks a cached answer again at dispatch', async () => {
    const f = setup()
    try {
      const pending = f.start()
      f.finish()
      await pending
      const rerun = f.run()
      f.targets.changeDatabase(f.tab.id, 'newdb')
      await rerun
      expect(f.resolveStatement).toHaveBeenCalledOnce()
      expect(f.api.execute).toHaveBeenCalledOnce()
      expect(f.notify).toHaveBeenCalledWith(cancelled)
    } finally { f.dispose() }
  })

  it('never falls back to running the entire script without a resolver', async () => {
    const f = setup()
    try {
      // The fixture's own commands omit the optional statement service.
      await f.commands.execute('query.executeStatementAtCaret', { tabId: f.tab.id }, 'keybinding')
      expect(f.api.execute).not.toHaveBeenCalled()
    } finally { f.dispose() }
  })

  it('reuses a lookup only while the server and query still match', async () => {
    const f = setup()
    try {
      const pending = f.start()
      f.finish()
      await pending
      await f.run()
      expect(f.resolveStatement).toHaveBeenCalledOnce()
      await f.targets.changeConnection(f.tab.id, 'two')
      await f.run()
      expect(f.resolveStatement).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'two' }))
    } finally { f.dispose() }
  })
})
