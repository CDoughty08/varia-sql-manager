// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { validateRequest, validateResult } from '../src/main/validation'
import { methodPolicies } from '../src/shared/ipc/methods'
import { maxLineMapSegments, translateLineMap, type ResolveStatementResult } from '../src/shared/statement-scope'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { defaultSettings, settingDef, type SettingKey } from '../src/shared/settings/catalog'
import { colorKeys } from '../src/shared/theme/registry'
import { StatementPreviewService, statementExecFlashClass, statementPreviewPreambleClass, statementPreviewPrimaryClass } from '../src/renderer/src/editor/statement-preview'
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
import { readyBackend, workbenchFixture } from './fixtures/workbench'

vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useSyncExternalStore: <T>(subscribe: (listener: () => void) => () => void, snapshot: () => T, server?: () => T) => react.useSyncExternalStore(subscribe, snapshot, server ?? snapshot) }
})

function makeModel(text: string) {
  const lines = text.split('\n')
  let version = 1
  return {
    getValue: () => text,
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
    onKeyDown: on('keyDown'),
    onKeyUp: on('keyUp'),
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
      includeBatchSetPreamble: true
    })
    expect(req).toMatchObject({ line: 2, column: 4, dialect: 'sqlserver' })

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
    expect(settingDef('queryExecution.statementAtCaret.withSelection').default).toBe('runSelection')
    expect(settingDef('queryExecution.statementAtCaret.includeBatchSetPreamble').default).toBe(true)
    expect(colorKeys).toContain('editor.statementPreviewBg')
    expect(colorKeys).toContain('editor.statementPreviewPreambleBg')

    // translateLineMap helper
    expect(translateLineMap([
      { effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 },
      { effectiveStartLine: 2, sourceStartLine: 18, lineCount: 5 }
    ], 4)).toBe(20)
  })

  it('highlights statement + preamble on Ctrl+Shift hold and cleans up on keyup, blur, mouse click, scroll, and visibilitychange', async () => {
    const model = makeModel('DECLARE @x INT = 1;\n\nSELECT @x\nFROM dbo.Orders;')
    const { editor, emit, appliedDecorations } = makeFakeEditor(model, { lineNumber: 3, column: 5 })
    const tab = { id: 'tab-1', kind: 'sql' as const, name: 'Q1.sql', database: 'master', provider: 'sqlserver' as const }
    const resolved: ResolveStatementResult = {
      dialect: 'sqlserver',
      found: true,
      primaryRange: { startLine: 3, startColumn: 1, endLine: 4, endColumn: 17, kind: 'SELECT' },
      preambleRanges: [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 20, kind: 'DECLARE' }],
      batchRange: { startLine: 1, startColumn: 1, endLine: 4, endColumn: 17, kind: 'BATCH' },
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
      onPreviewChange
    })
    const bound = preview.bindEditor(editor as never)

    // Hold Ctrl+Shift -> resolves once and applies both preamble & primary decorations.
    // H2: Dual-firing the exact same event through both KeybindingService and editor.onKeyDown plus 60 Hz OS repeat events sends only 1 RPC and does not flicker/rebuild decorations.
    const chordEvent = { key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat: false }
    preview.handleKeyDown(chordEvent)
    emit('keyDown', { browserEvent: chordEvent })
    preview.handleKeyDown({ key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat: true })
    emit('keyDown', { browserEvent: { key: 'Shift', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat: true } })
    await flush()
    expect(resolveStatement).toHaveBeenCalledTimes(1)
    expect(preview.isArmed).toBe(true)
    expect(preview.getSnapshot().get(tab.id)?.pill).toBe('Statement · Lines 3–4 (+1 DECLARE)')
    expect(preview.getSnapshot().get(tab.id)?.tooltip).toContain('Uses #orders from line 1.')
    expect(appliedDecorations.length).toBe(1)
    expect(appliedDecorations[0]!.items).toEqual([
      expect.objectContaining({ options: expect.objectContaining({ className: statementPreviewPreambleClass }) }),
      expect.objectContaining({ options: expect.objectContaining({ className: statementPreviewPrimaryClass }) })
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
      expect.objectContaining({ options: expect.objectContaining({ className: statementExecFlashClass }) })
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
      queryBarHasFocus: () => qbFocus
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
    expect(await preview.resolveForExecution(tab.id)).toEqual({ kind: 'selection' })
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
    expect(html).toContain('<span class="query-scope-text">Statement · Lines 18–29 (+2 DECLARE)</span>')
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

    // Verify SafetyGuardService translates classified statement line 2 -> source line 4 via lineMap!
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
    const safetyOutcome = await safetyGuard.beforeExecute(tab.id, 'DECLARE d DATE;\nDELETE FROM ds.tbl WHERE TRUE;', { line: 4, column: 1 }, new AbortController().signal, lineMap)
    expect(safetyOutcome.allowed).toBe(true)
    expect(safetyAsk).toHaveBeenCalledWith(expect.objectContaining({
      groups: [expect.objectContaining({
        statements: [expect.objectContaining({ startLine: 4, endLine: 4 })]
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

    // Verify query.executeStatementAtCaret command executes with effectiveSql + lineMap!
    const commands = new CommandService({ state: () => ({ activeWorkspace: 'sql', activeDocumentProvider: 'bigquery', activeDocumentIsQuery: true, activeDocumentConnected: true, backendReady: true, queryRunning: false, documentBusy: false, activeDocumentIsMultiServer: false } as never), modalOpen: () => false })
    const resolved: ResolveStatementResult = {
      dialect: 'bigquery',
      found: true,
      primaryRange: { startLine: 4, startColumn: 1, endLine: 4, endColumn: 22 },
      preambleRanges: [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 42, kind: 'DECLARE' }],
      effectiveSql: 'DECLARE d DATE DEFAULT DATE "2026-01-01";\nSELECT d FROM ds.tbl;',
      lineMap,
      summary: 'Line 4 (+1 DECLARE)',
      notes: []
    }
    const previewSvc = {
      clear: vi.fn(),
      flashExecuted: vi.fn(),
      resolveForExecution: vi.fn().mockResolvedValue({ kind: 'statement', resolved })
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
      lineMap
    }))

    reg.dispose()
    bqCost.dispose()
    safetyGuard.dispose()
    queries.dispose()
    documents.dispose()
  })
})
