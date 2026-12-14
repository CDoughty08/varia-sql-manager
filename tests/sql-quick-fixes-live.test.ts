import { afterAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { BackendConnection } from '../src/main/backend/connection'
import { validateRequest, validateResult } from '../src/main/validation'
import { deadlineFor } from '../src/shared/ipc/methods'
import type { BackendMethods } from '../src/shared/contracts'
import type { LanguageLookupAnswer, LanguageLookupPath } from '../src/shared/language-lookup'
import {
  quickFixFormatStatementCommand,
  quickFixNormalizeAsCommand,
  quickFixQualifyColumnsCommand,
  SqlQuickFixService
} from '../src/renderer/src/editor/sql-quick-fixes'
import { googleSqlLanguageId } from '../src/renderer/src/languages/googlesql'

// Runs against the real Release Varia.Backend sidecar (same pattern as tests/bigquery-formatter-golden-live.test.ts).
const dll = resolve('backend/Varia.Backend/bin/Release/net11.0/Varia.Backend.dll')
let sharedConnection: BackendConnection | undefined

function sharedBackend(): BackendConnection {
  return (sharedConnection ??= new BackendConnection({ command: 'dotnet', args: [dll], cwd: process.cwd(), packaged: false }, 1))
}

afterAll(async () => {
  await sharedConnection?.close()
  sharedConnection = undefined
})

type FormatParams = BackendMethods['language.formatSql']['params']
type ResolveParams = BackendMethods['language.resolveStatement']['params']

async function callBackend<M extends 'language.formatSql' | 'language.resolveStatement'>(
  method: M,
  params: BackendMethods[M]['params']
): Promise<{ ok: true; value: BackendMethods[M]['result'] } | { ok: false; error: string }> {
  try {
    const validated = validateRequest(method, params) as BackendMethods[M]['params']
    const raw = await sharedBackend().send(method, validated, deadlineFor(method, validated)).done
    const result = validateResult(method, raw) as BackendMethods[M]['result']
    return { ok: true, value: result }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function createFakeModel(initialText: string, languageId: 'sql' | 'googlesql', uri: string) {
  let text = initialText
  let version = 1
  let disposed = false

  const offsetAt = (pos: { lineNumber: number; column: number }): number => {
    const lines = text.split('\n')
    let off = 0
    for (let i = 0; i < pos.lineNumber - 1 && i < lines.length; i++) off += lines[i].length + 1
    return Math.min(text.length, off + pos.column - 1)
  }

  const positionAt = (offset: number): { lineNumber: number; column: number } => {
    const clamped = Math.max(0, Math.min(offset, text.length))
    let line = 1
    let lastNewline = -1
    for (let i = 0; i < clamped; i++) {
      if (text.charCodeAt(i) === 10) { line++; lastNewline = i }
    }
    return { lineNumber: line, column: clamped - lastNewline }
  }

  const applyRangeEdit = (range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }, next: string) => {
    const start = offsetAt({ lineNumber: range.startLineNumber, column: range.startColumn })
    const end = offsetAt({ lineNumber: range.endLineNumber, column: range.endColumn })
    text = text.slice(0, start) + next + text.slice(end)
    version++
  }

  return {
    uri: { toString: () => uri },
    getLanguageId: () => languageId,
    getValue: () => text,
    getValueLength: () => text.length,
    getLineCount: () => text.split('\n').length,
    getLineContent: (lineNumber: number) => text.split('\n')[lineNumber - 1] ?? '',
    getVersionId: () => version,
    isDisposed: () => disposed,
    getOffsetAt: offsetAt,
    getPositionAt: positionAt,
    getOptions: () => ({ indentSize: 4, insertSpaces: true }),
    pushStackElement: () => {},
    pushEditOperations: (_before: unknown, edits: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]) => {
      for (const edit of edits) applyRangeEdit(edit.range, edit.text)
      return null
    },
    onWillDispose: () => ({ dispose: () => {} }),
    setValueForTest: (next: string) => { text = next; version++ },
    disposeForTest: () => { disposed = true }
  }
}

const dummyToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => {} })
}

function createWiredService(
  model: ReturnType<typeof createFakeModel>,
  dialect: 'sqlserver' | 'bigquery',
  tables: Record<string, LanguageLookupAnswer>
) {
  const notifications: { severity: string; message: string }[] = []
  const byKey = new Map(Object.entries(tables).map(([k, v]) => [k.toLowerCase(), v]))
  const connId = '22222222-2222-4222-8222-222222222222'
  const docId = 'live-doc-1'

  const service = new SqlQuickFixService({
    monaco: {
      languages: { registerCodeActionProvider: () => ({ dispose: () => {} }) },
      editor: {
        EditorOption: { readOnly: 94 },
        getEditors: () => [{
          getModel: () => model,
          hasTextFocus: () => true,
          getOption: () => false,
          executeEdits: (_s: string, edits: any[]) => { model.pushEditOperations([], edits); return true },
          pushUndoStop: () => {}
        }] as never,
        getModels: () => [model] as never,
        registerCommand: () => ({ dispose: () => {} })
      }
    } as never,
    api: {
      languageLookup: async (params: { requests: LanguageLookupPath[] }) => ({
        ok: true as const,
        value: {
          index: 'ready' as const,
          answers: params.requests.map(r => byKey.get(r.path.join('.').toLowerCase()) ?? { state: 'absent', path: [...r.path], items: [], truncated: false })
        }
      }),
      resolveStatement: (params: ResolveParams) => callBackend('language.resolveStatement', {
        ...params,
        connectionId: undefined
      }),
      formatSql: (params: FormatParams) => callBackend('language.formatSql', {
        ...params,
        // Drop synthetic connectionId so offline Release sidecar runs without an open DB handle.
        connectionId: undefined
      })
    } as never,
    documents: {
      get: (id: string) => (id === docId ? { id: docId, kind: 'query', name: 'Live.sql', database: dialect === 'bigquery' ? 'sales' : 'AppData', provider: dialect } as never : undefined),
      getModel: (id: string) => (id === docId ? model as never : undefined),
      languageContext: () => ({
        documentId: docId,
        provider: dialect,
        connectionId: connId,
        database: dialect === 'bigquery' ? 'sales' : 'AppData',
        suspended: false
      }) as never
    },
    connections: {
      get: (id: string) => (id === connId ? { id: connId, generation: 1, providerId: dialect, server: dialect === 'bigquery' ? 'my-proj' : 'localhost', status: 'connected' } as never : undefined),
      isLive: (id: string) => id === connId,
      subscribe: () => () => {}
    },
    notify: toast => { notifications.push({ severity: toast.severity, message: toast.message }) }
  })
  return { service, notifications }
}

describe('SqlQuickFixService live Release backend integration (T-SQL & BigQuery)', () => {
  it('runs all 4 Quick Fixes end-to-end against real Varia.Backend on T-SQL', async () => {
    const model = createFakeModel(
      'SELECT * FROM dbo.Orders o',
      'sql',
      'inmemory://live/tsql'
    )
    const { service, notifications } = createWiredService(model, 'sqlserver', {
      'AppData.dbo.Orders': {
        state: 'ready',
        path: ['AppData', 'dbo', 'Orders'],
        items: [
          { name: 'OrderId', kind: 'column', type: 'int' },
          { name: 'Total', kind: 'column', type: 'decimal' }
        ],
        truncated: false,
        object: { name: 'Orders', kind: 'table', detailed: true }
      }
    })

    // 1. Expand SELECT *
    const list1 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      dummyToken as never
    )
    expect(list1.actions[0].title).toBe('Expand SELECT *')
    const expandEdit = list1.actions[0].edit!.edits[0] as { textEdit: { range: any; text: string } }
    model.pushEditOperations([], [expandEdit.textEdit])
    expect(model.getValue()).toBe('SELECT OrderId, Total FROM dbo.Orders o')

    // 2. Normalize AS Aliases (with sub-statement selection inside SELECT list — verifies H4 + exact byte-for-byte Layout-OFF preservation!)
    const list2 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 15 },
      {} as never,
      dummyToken as never
    )
    const normAction = list2.actions.find(a => a.command?.id === quickFixNormalizeAsCommand)!
    const normOutcome = await service.runNormalizeAs(normAction.command!.arguments![0] as never)
    expect(normOutcome).toBe('applied')
    expect(model.getValue()).toBe('SELECT OrderId, Total FROM dbo.Orders AS o')

    // 2b. Custom multi-line indentation/spacing preserved byte-for-byte on T-SQL Normalize AS Aliases!
    const customTsql = 'SELECT   OrderId   oid,\n    Total   amt\n      FROM   dbo.Orders   o'
    model.setValueForTest(customTsql)
    const list2b = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 10, endLineNumber: 1, endColumn: 10 },
      {} as never,
      dummyToken as never
    )
    const norm2b = list2b.actions.find(a => a.command?.id === quickFixNormalizeAsCommand)!
    expect(await service.runNormalizeAs(norm2b.command!.arguments![0] as never)).toBe('applied')
    expect(model.getValue()).toBe('SELECT   OrderId   AS oid,\n    Total   AS amt\n      FROM   dbo.Orders   AS o')

    // 2c. R2 H2: `SELECT 1\nWITH cte AS (SELECT 1 AS a) SELECT a FROM cte` is NOT mutated by semicolonWith leak!
    const cteWithSql = 'SELECT 1\nWITH cte AS (SELECT 1 AS a) SELECT a FROM cte'
    model.setValueForTest(cteWithSql)
    const list2c = await service.provideCodeActions(
      model as never,
      { startLineNumber: 2, startColumn: 5, endLineNumber: 2, endColumn: 5 },
      {} as never,
      dummyToken as never
    )
    const norm2c = list2c.actions.find(a => a.command?.id === quickFixNormalizeAsCommand)!
    expect(await service.runNormalizeAs(norm2c.command!.arguments![0] as never)).toBe('unchanged')
    expect(model.getValue()).toBe(cteWithSql)

    // Restore single-line query for Qualify Unqualified Columns check
    model.setValueForTest('SELECT OrderId, Total FROM dbo.Orders AS o')

    // 3. Qualify Unqualified Columns without a live DB catalog -> 0 rewrite edits -> MUST NOT clobber layout!
    const beforeQualify = model.getValue()
    const list3 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 8 },
      {} as never,
      dummyToken as never
    )
    const qualAction = list3.actions.find(a => a.command?.id === quickFixQualifyColumnsCommand)!
    const qualOutcome = await service.runQualifyColumns(qualAction.command!.arguments![0] as never)
    expect(qualOutcome).toBe('unchanged')
    expect(model.getValue()).toBe(beforeQualify)
    expect(notifications.at(-1)?.message).toMatch(/indexed catalog/i)

    // 4. Format Statement at Caret inside BEGIN...END preserves base indent & surrounding lines!
    model.setValueForTest('BEGIN\n    select   OrderId,Total   from   dbo.Orders   as   o   where   Total>0;\nEND')
    const list4 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 2, startColumn: 12, endLineNumber: 2, endColumn: 12 },
      {} as never,
      dummyToken as never
    )
    const fmtAction = list4.actions.find(a => a.command?.id === quickFixFormatStatementCommand)!
    const fmtOutcome = await service.runFormatStatement(fmtAction.command!.arguments![0] as never)
    expect(fmtOutcome).toBe('applied')
    const lines = model.getValue().split('\n')
    expect(lines[0]).toBe('BEGIN')
    expect(lines.at(-1)).toBe('END')
    expect(lines[1]).toMatch(/^ {4}SELECT\b/)
    expect(model.getValue()).toContain('FROM dbo.Orders AS o')
    expect(model.getValue()).toContain('WHERE Total > 0;')

    // 5. PR #1001 SF13: Verify exact qualifyColumnsOverrides + enabledClasses IPC contract against real Varia.Backend
    //    (connected-catalog `SELECT OrderId FROM dbo.Orders o` -> `SELECT o.OrderId FROM dbo.Orders o` is covered both
    //    offline in TsqlFormatterChecks / BigQueryFormatterChecks and below when VARIA_TEST_SQL_SERVER is configured).
    const qualProbe = await callBackend('language.formatSql', {
      sql: 'SELECT   OrderId  FROM   dbo.Orders   o',
      dialect: 'sqlserver',
      enabledClasses: { layout: false, casing: false, normalize: false, rewrite: true },
      options: {
        qualifyColumns: 'qualify',
        qualifySingleTableExempt: false,
        autoGenAliases: 'preserve',
        qualifyDefaultSchema: 'preserve',
        identCase: 'preserve',
        whereAnchor: 'preserve',
        havingAnchor: 'preserve',
        qualifyAnchor: 'preserve'
      },
      behavior: { insertFinalNewline: false, trimTrailingWhitespace: false, verifyFormattingOutput: true }
    })
    expect(qualProbe.ok).toBe(true)
    if (qualProbe.ok) {
      expect(qualProbe.value.aborted).toBe(false)
      expect(qualProbe.value.formattedSql).toBe('SELECT   OrderId  FROM   dbo.Orders   o')
      expect(qualProbe.value.report.inactiveRules).toContainEqual({ rule: 'qualifyColumns', reason: 'requiresMetadata' })
    }

    // 6. PR #1001 MF5: Impure DECLARE + two SELECTs -> Normalize AS on line 2 ONLY touches line 2 (mode='format')!
    model.setValueForTest([
      'DECLARE @x INT = (SELECT COUNT(*) FROM dbo.Orders);',
      'SELECT   @x   v  FROM   dbo.Orders   o;',
      'SELECT   1   k  FROM   dbo.Orders   o2;'
    ].join('\n'))
    const list6 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 2, startColumn: 10, endLineNumber: 2, endColumn: 10 },
      { trigger: 1 } as never,
      dummyToken as never
    )
    const norm6 = list6.actions.find(a => a.command?.id === quickFixNormalizeAsCommand)!
    expect(await service.runNormalizeAs(norm6.command!.arguments![0] as never)).toBe('applied')
    expect(model.getValue().split('\n')).toEqual([
      'DECLARE @x INT = (SELECT COUNT(*) FROM dbo.Orders);',
      'SELECT   @x   AS v  FROM   dbo.Orders   AS o;',
      'SELECT   1   k  FROM   dbo.Orders   o2;'
    ])

    service.dispose()
  })

  it('runs all 4 Quick Fixes end-to-end against real Varia.Backend on BigQuery', async () => {
    const model = createFakeModel(
      'SELECT * EXCEPT (secret) FROM sales.orders o',
      googleSqlLanguageId,
      'inmemory://live/bigquery'
    )
    const { service, notifications } = createWiredService(model, 'bigquery', {
      'my-proj.sales.orders': {
        state: 'ready',
        path: ['my-proj', 'sales', 'orders'],
        items: [
          { name: 'id', kind: 'bqColumn', type: 'INT64' },
          { name: 'secret', kind: 'bqColumn', type: 'STRING' },
          { name: 'total', kind: 'bqColumn', type: 'NUMERIC' }
        ],
        truncated: false,
        object: { name: 'orders', kind: 'bqTable', detailed: true }
      }
    })

    // 1. Expand SELECT * EXCEPT (secret)
    const list1 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      dummyToken as never
    )
    expect(list1.actions[0].title).toBe('Expand SELECT *')
    const expandEdit = list1.actions[0].edit!.edits[0] as { textEdit: { range: any; text: string } }
    model.pushEditOperations([], [expandEdit.textEdit])
    expect(model.getValue()).toBe('SELECT id, total FROM sales.orders o')

    // 2. Normalize AS Aliases with sub-statement selection (H4) -> adds `AS o` while preserving single-line layout byte-for-byte!
    const list2 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 10 },
      {} as never,
      dummyToken as never
    )
    const normAction = list2.actions.find(a => a.command?.id === quickFixNormalizeAsCommand)!
    const normOutcome = await service.runNormalizeAs(normAction.command!.arguments![0] as never)
    expect(normOutcome).toBe('applied')
    expect(model.getValue()).toBe('SELECT id, total FROM sales.orders AS o')

    // 2b. Custom multi-line indentation/spacing preserved byte-for-byte on BigQuery Normalize AS Aliases!
    const customBq = 'SELECT   id   oid,\n    total   amt\n      FROM   sales.orders   o'
    model.setValueForTest(customBq)
    const list2b = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 10, endLineNumber: 1, endColumn: 10 },
      {} as never,
      dummyToken as never
    )
    const norm2b = list2b.actions.find(a => a.command?.id === quickFixNormalizeAsCommand)!
    expect(await service.runNormalizeAs(norm2b.command!.arguments![0] as never)).toBe('applied')
    expect(model.getValue()).toBe('SELECT   id   AS oid,\n    total   AS amt\n      FROM   sales.orders   AS o')

    // Restore single-line query for Qualify check
    model.setValueForTest('SELECT id, total FROM sales.orders AS o')

    // 3. Qualify Unqualified Columns without catalog metadata -> 0 rewrite edits -> leaves single-line SQL untouched!
    const beforeQualify = model.getValue()
    const list3 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 8 },
      {} as never,
      dummyToken as never
    )
    const qualAction = list3.actions.find(a => a.command?.id === quickFixQualifyColumnsCommand)!
    const qualOutcome = await service.runQualifyColumns(qualAction.command!.arguments![0] as never)
    expect(qualOutcome).toBe('unchanged')
    expect(model.getValue()).toBe(beforeQualify)
    expect(notifications.at(-1)?.message).toMatch(/indexed catalog/i)

    // 4. Format Statement at Caret on statement 2 leaves statement 1 untouched!
    model.setValueForTest('select 1;\nselect   id,total   from   sales.orders   as   o   where   total>0;')
    const list4 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 2, startColumn: 10, endLineNumber: 2, endColumn: 10 },
      {} as never,
      dummyToken as never
    )
    const fmtAction = list4.actions.find(a => a.command?.id === quickFixFormatStatementCommand)!
    const fmtOutcome = await service.runFormatStatement(fmtAction.command!.arguments![0] as never)
    expect(fmtOutcome).toBe('applied')
    const lines = model.getValue().split('\n')
    expect(lines[0]).toBe('select 1;')
    expect(model.getValue()).toContain('SELECT')
    expect(model.getValue()).toContain('WHERE total > 0;')

    // 5. PR #1001 MF5: BigQuery impure SET + two SELECTs -> Normalize AS on line 3 ONLY touches line 3 (mode='format')!
    model.setValueForTest([
      "DECLARE keep DATE DEFAULT DATE '9999-12-31';",
      'SET keep = (SELECT MIN(d) FROM ds.archive);',
      'SELECT   id   oid  FROM   sales.orders   o  WHERE d < keep;',
      'SELECT   1   k  FROM   sales.orders   o2;'
    ].join('\n'))
    const list5 = await service.provideCodeActions(
      model as never,
      { startLineNumber: 3, startColumn: 10, endLineNumber: 3, endColumn: 10 },
      { trigger: 1 } as never,
      dummyToken as never
    )
    const norm5 = list5.actions.find(a => a.command?.id === quickFixNormalizeAsCommand)!
    expect(await service.runNormalizeAs(norm5.command!.arguments![0] as never)).toBe('applied')
    expect(model.getValue().split('\n')).toEqual([
      "DECLARE keep DATE DEFAULT DATE '9999-12-31';",
      'SET keep = (SELECT MIN(d) FROM ds.archive);',
      'SELECT   id   AS oid  FROM   sales.orders   AS o  WHERE d < keep;',
      'SELECT   1   k  FROM   sales.orders   o2;'
    ])

    service.dispose()
  })

  const liveServer = process.env.VARIA_TEST_SQL_SERVER
  const liveUser = process.env.VARIA_TEST_SQL_USER
  it.skipIf(!liveServer)('PR1001 SF13: qualifies bare columns with connected live SQL Server catalog preserving whitespace', async () => {
    const connectOpts = liveUser
      ? { server: liveServer!, database: 'master', authentication: 'sql' as const, username: liveUser, password: process.env.VARIA_TEST_SQL_PASSWORD ?? '', trustServerCertificate: true }
      : { server: liveServer!, database: 'master', authentication: 'windows' as const, trustServerCertificate: true }
    const connected = await sharedBackend().send('connections.connect', validateRequest('connections.connect', connectOpts), deadlineFor('connections.connect', connectOpts)).done as { id: string }
    try {
      const indexReq = { connectionId: connected.id, definitions: false, requestId: randomUUID() }
      await sharedBackend().send('explorer.index', validateRequest('explorer.index', indexReq), deadlineFor('explorer.index', indexReq)).done
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        const status = await sharedBackend().send('explorer.indexStatus', validateRequest('explorer.indexStatus', { connectionId: connected.id }), deadlineFor('explorer.indexStatus', { connectionId: connected.id })).done as { state: string }
        if (status.state === 'ready') break
        await new Promise(r => setTimeout(r, 150))
      }
      const res = await callBackend('language.formatSql', {
        sql: 'SELECT   name  FROM   sys.tables   t',
        dialect: 'sqlserver',
        connectionId: connected.id,
        database: 'master',
        enabledClasses: { layout: false, casing: false, normalize: false, rewrite: true },
        options: {
          qualifyColumns: 'qualify',
          qualifySingleTableExempt: false,
          autoGenAliases: 'preserve',
          qualifyDefaultSchema: 'preserve',
          identCase: 'preserve',
          whereAnchor: 'preserve',
          havingAnchor: 'preserve',
          qualifyAnchor: 'preserve'
        },
        behavior: { insertFinalNewline: false, trimTrailingWhitespace: false, verifyFormattingOutput: true }
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.value.aborted).toBe(false)
        expect(res.value.formattedSql).toBe('SELECT   t.name  FROM   sys.tables   t')
      }
    } finally {
      await sharedBackend().send('connections.disconnect', validateRequest('connections.disconnect', { connectionId: connected.id }), deadlineFor('connections.disconnect', { connectionId: connected.id })).done.catch(() => {})
    }
  }, 30_000)
})
