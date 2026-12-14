import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_EXPAND_STAR_CAP,
  expandStarAtOffset,
  findStarAtRange,
  findStarsInQuery,
  quoteSqlIdentifier,
  type ExpandStarOptions
} from '../src/shared/completion/expand-star'
import type { IndexLookup } from '../src/shared/completion/model'
import type { LanguageLookupAnswer, LanguageLookupItem, LanguageLookupPath } from '../src/shared/language-lookup'
import type { FormatSqlParams, FormatSqlResult } from '../src/shared/formatting'
import type { ResolveStatementParams, ResolveStatementResult } from '../src/shared/statement-scope'
import {
  applySingleUndoEdit,
  computeMinimalTextEdit,
  quickFixExpandStarAdvisoryCommand,
  quickFixExpandStarConfirmCommand,
  quickFixFormatStatementCommand,
  quickFixNormalizeAsCommand,
  quickFixQualifyColumnsCommand,
  SqlQuickFixService
} from '../src/renderer/src/editor/sql-quick-fixes'
import { googleSqlLanguageId } from '../src/renderer/src/languages/googlesql'

function makeAnswer(
  path: readonly string[],
  items: readonly LanguageLookupItem[],
  opts: Partial<LanguageLookupAnswer> = {}
): LanguageLookupAnswer {
  return {
    state: opts.state ?? 'ready',
    path: [...path],
    items: [...items],
    truncated: opts.truncated ?? false,
    object: opts.object === undefined
      ? { name: path[path.length - 1] ?? 'obj', kind: 'table', detailed: true }
      : opts.object,
    ...opts.skip ? { skip: opts.skip } : {}
  }
}

function sqlCol(name: string, type = 'int'): LanguageLookupItem {
  return { name, kind: 'column', type }
}

function bqCol(name: string, type = 'STRING'): LanguageLookupItem {
  return { name, kind: 'bqColumn', type }
}

function makeTableLookup(tables: Record<string, LanguageLookupAnswer>): {
  readonly lookup: IndexLookup
  readonly requests: LanguageLookupPath[][]
} {
  const requests: LanguageLookupPath[][] = []
  const byKey = new Map<string, LanguageLookupAnswer>(
    Object.entries(tables).map(([k, v]) => [k.toLowerCase(), v])
  )
  const lookup: IndexLookup = async reqs => {
    requests.push([...reqs])
    return reqs.map(req => {
      const exact = byKey.get(req.path.join('.').toLowerCase())
      if (exact) return exact
      // Fallback when schema is '*' (default wildcard schema lookup on SQL Server).
      if (req.path.length === 3 && req.path[1] === '*') {
        const db = req.path[0].toLowerCase()
        const name = req.path[2].toLowerCase()
        for (const [key, answer] of byKey) {
          const parts = key.split('.')
          if (parts.length === 3 && parts[0] === db && parts[2] === name) return answer
        }
      }
      return { state: 'absent', path: [...req.path], items: [], truncated: false }
    })
  }
  return { lookup, requests }
}

function createFakeModel(initialText: string, languageId: 'sql' | 'googlesql' = 'sql', uri = 'inmemory://model/1') {
  let text = initialText
  let version = 1
  let disposed = false
  let stackDepth = 0
  const editLog: { range: unknown; text: string }[] = []
  const stackMarks: string[] = []
  const disposeListeners = new Set<() => void>()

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
    editLog.push({ range, text: next })
  }

  const model = {
    uri: { toString: () => uri },
    getLanguageId: () => languageId,
    getValue: () => text,
    getValueLength: () => text.length,
    getVersionId: () => version,
    isDisposed: () => disposed,
    getOffsetAt: offsetAt,
    getPositionAt: positionAt,
    getOptions: () => ({ indentSize: 4, insertSpaces: true }),
    pushStackElement: () => { stackDepth++; stackMarks.push('stack') },
    pushEditOperations: (_before: unknown, edits: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]) => {
      for (const edit of edits) applyRangeEdit(edit.range, edit.text)
      return null
    },
    onWillDispose: (fn: () => void) => {
      disposeListeners.add(fn)
      return { dispose: () => { disposeListeners.delete(fn) } }
    },
    setValueForTest: (next: string) => { text = next; version++ },
    disposeForTest: () => { disposed = true; for (const fn of [...disposeListeners]) fn() },
    editLog,
    stackMarks,
    get stackDepth() { return stackDepth }
  }
  return model
}

function makeToken(cancelled = false) {
  let isCancelled = cancelled
  const listeners = new Set<() => void>()
  return {
    token: {
      get isCancellationRequested() { return isCancelled },
      onCancellationRequested: (cb: () => void) => {
        listeners.add(cb)
        return { dispose: () => { listeners.delete(cb) } }
      }
    },
    cancel: () => {
      if (isCancelled) return
      isCancelled = true
      for (const cb of [...listeners]) cb()
    }
  }
}

describe('expand-star helper (T-SQL & BigQuery)', () => {
  it('expands single-table T-SQL SELECT * in ordinal order and filters non-column lookup items', async () => {
    const { lookup, requests } = makeTableLookup({
      'AppData.dbo.Orders': makeAnswer(
        ['AppData', 'dbo', 'Orders'],
        [
          sqlCol('OrderId'),
          sqlCol('CustomerId'),
          sqlCol('Order'), // reserved keyword -> bracketed
          sqlCol('Order Date'), // space -> bracketed
          sqlCol('Total'),
          { name: 'PK_Orders', kind: 'key', subtype: 'primary' },
          { name: '@p1', kind: 'parameter', type: 'int' }
        ]
      )
    })
    const sql = 'SELECT * FROM dbo.Orders'
    const result = await expandStarAtOffset(sql, sql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(result.status).toBe('ok')
    expect(result.columnCount).toBe(5)
    expect(result.replacement).toBe('OrderId, CustomerId, [Order], [Order Date], Total')
    expect(requests).toHaveLength(1)
    expect(requests[0][0]).toMatchObject({ path: ['AppData', 'dbo', 'Orders'], details: true })
  })

  it('handles T-SQL multi-table joins with alias disambiguation and unaliased duplicate table names', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('Id'), sqlCol('CustomerId')]),
      'AppData.dbo.Customers': makeAnswer(['AppData', 'dbo', 'Customers'], [sqlCol('Id'), sqlCol('Name')]),
      'AppData.sales.Orders': makeAnswer(['AppData', 'sales', 'Orders'], [sqlCol('Id'), sqlCol('Total')]),
      'AppData.archive.Orders': makeAnswer(['AppData', 'archive', 'Orders'], [sqlCol('Id'), sqlCol('ArchivedAt')])
    })

    // Aliased join: prefixes with aliases o and c.
    const aliasedSql = 'SELECT * FROM dbo.Orders o INNER JOIN dbo.Customers c ON o.CustomerId = c.Id'
    const aliased = await expandStarAtOffset(aliasedSql, aliasedSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(aliased.status).toBe('ok')
    expect(aliased.replacement).toBe('o.Id, o.CustomerId, c.Id, c.Name')

    // Qualified star `o.*` in join: expands only `o`.
    const qualifiedSql = 'SELECT o.*, c.Name FROM dbo.Orders o JOIN dbo.Customers c ON o.CustomerId = c.Id'
    const qualified = await expandStarAtOffset(qualifiedSql, qualifiedSql.indexOf('o.*') + 1, {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(qualified.status).toBe('ok')
    expect(qualified.target?.label).toBe('o.*')
    expect(qualified.replacement).toBe('o.Id, o.CustomerId')

    // Unaliased duplicate leaf names across schemas: disambiguates with schema.table.
    const dupSql = 'SELECT * FROM sales.Orders JOIN archive.Orders ON sales.Orders.Id = archive.Orders.Id'
    const dup = await expandStarAtOffset(dupSql, dupSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(dup.status).toBe('ok')
    expect(dup.replacement).toBe('sales.Orders.Id, sales.Orders.Total, archive.Orders.Id, archive.Orders.ArchivedAt')
  })

  it('supports T-SQL TOP, DISTINCT, schema.table.*, db..table, and USE db switches', async () => {
    const { lookup } = makeTableLookup({
      'Billing.dbo.Invoices': makeAnswer(['Billing', 'dbo', 'Invoices'], [sqlCol('InvoiceId'), sqlCol('Amount')])
    })
    const sql = 'USE Billing;\nSELECT TOP (10) PERCENT WITH TIES dbo.Invoices.* FROM Billing..Invoices'
    const res = await expandStarAtOffset(sql, sql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'master' },
      lookup
    })
    expect(res.status).toBe('ok')
    expect(res.replacement).toBe('dbo.Invoices.InvoiceId, dbo.Invoices.Amount')
  })

  it('resolves CTE column lists (explicit, inferred, chained, and derived tables) including offline CTEs', async () => {
    // Pure CTE with explicit columns works even when disconnected (no lookup needed).
    const explicitCte = 'WITH Metrics (OrderId, NetAmount, [Select]) AS (SELECT 1, 2, 3) SELECT * FROM Metrics'
    const offline = await expandStarAtOffset(explicitCte, explicitCte.lastIndexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      indexState: 'disconnected'
    })
    expect(offline.status).toBe('ok')
    expect(offline.replacement).toBe('OrderId, NetAmount, [Select]')

    // Inferred & chained CTEs + derived table.
    const { lookup } = makeTableLookup({
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('OrderId'), sqlCol('Total')])
    })
    const chained = `
      WITH Base AS (SELECT * FROM dbo.Orders),
      Summary AS (SELECT OrderId, Total AS GrossTotal, COUNT(*) Cnt FROM Base)
      SELECT * FROM Summary
    `
    const chainedRes = await expandStarAtOffset(chained, chained.lastIndexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(chainedRes.status).toBe('ok')
    expect(chainedRes.replacement).toBe('OrderId, GrossTotal, Cnt')

    const derivedSql = 'SELECT * FROM (SELECT o.OrderId, o.Total AS Amount FROM dbo.Orders o) sub'
    const derivedRes = await expandStarAtOffset(derivedSql, derivedSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(derivedRes.status).toBe('ok')
    expect(derivedRes.replacement).toBe('OrderId, Amount')

    // Self-referential broken CTE terminates safely without infinite recursion.
    const cycleSql = 'WITH r AS (SELECT * FROM r) SELECT * FROM r'
    const cycleRes = await expandStarAtOffset(cycleSql, cycleSql.lastIndexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(cycleRes.status).toBe('unresolvedSource')
  })

  it('expands BigQuery SELECT * with EXCEPT, REPLACE, backticks, nested STRUCT filtering, and pseudo-column exclusion', async () => {
    const { lookup } = makeTableLookup({
      'my-proj.sales.orders': makeAnswer(
        ['my-proj', 'sales', 'orders'],
        [
          bqCol('order_id', 'INT64'),
          bqCol('customer_name', 'STRING'),
          bqCol('secret_token', 'STRING'),
          bqCol('amount', 'NUMERIC'),
          bqCol('order', 'STRING'), // reserved in GoogleSQL -> backticked
          bqCol('address', 'STRUCT<city STRING, zip STRING>'),
          bqCol('address.city', 'STRING'), // nested field must NOT be emitted
          bqCol('address.zip', 'STRING'),
          bqCol('_PARTITIONTIME', 'TIMESTAMP') // pseudo-column must NOT be emitted
        ]
      )
    })

    const sql = "SELECT * EXCEPT (secret_token) REPLACE (UPPER(customer_name) AS customer_name, COALESCE(amount, 0) AS amount) FROM `my-proj.sales.orders`"
    const res = await expandStarAtOffset(sql, sql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'my-proj', dataset: 'sales' },
      lookup
    })
    expect(res.status).toBe('ok')
    expect(res.replacement).toBe(
      'order_id, UPPER(customer_name) AS customer_name, COALESCE(amount, 0) AS amount, `order`, address'
    )
    expect(res.target?.span).toEqual({
      start: sql.indexOf('*'),
      end: sql.indexOf(' FROM')
    })

    // Qualified BigQuery star with alias + EXCEPT + REPLACE.
    const qualSql = 'SELECT o.* EXCEPT (secret_token, address) REPLACE (o.amount * 1.1 AS amount) FROM my-proj.sales.orders AS o'
    const qualRes = await expandStarAtOffset(qualSql, qualSql.indexOf('o.*') + 1, {
      dialect: 'bigquery',
      defaults: { project: 'my-proj', dataset: 'sales' },
      lookup
    })
    expect(qualRes.status).toBe('ok')
    expect(qualRes.replacement).toBe('o.order_id, o.customer_name, o.amount * 1.1 AS amount, o.`order`')

    // 3-part BigQuery qualified star `project.dataset.table.*` and dashed numeric project IDs.
    const { lookup: dashedLookup } = makeTableLookup({
      'my-proj-123.sales.events': makeAnswer(['my-proj-123', 'sales', 'events'], [bqCol('event_id'), bqCol('ts')])
    })
    const threePartSql = 'SELECT my-proj-123.sales.events.* FROM my-proj-123.sales.events'
    const threePartRes = await expandStarAtOffset(threePartSql, threePartSql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'other-proj' },
      lookup: dashedLookup
    })
    expect(threePartRes.status).toBe('ok')
    expect(threePartRes.replacement).toBe('events.event_id, events.ts')
  })

  it('quotes special identifiers per dialect cleanly', () => {
    expect(quoteSqlIdentifier('OrderId', 'sqlserver')).toBe('OrderId')
    expect(quoteSqlIdentifier('Order', 'sqlserver')).toBe('[Order]')
    expect(quoteSqlIdentifier('Order Date', 'sqlserver')).toBe('[Order Date]')
    expect(quoteSqlIdentifier('a]b', 'sqlserver')).toBe('[a]]b]')
    expect(quoteSqlIdentifier('GO', 'sqlserver')).toBe('[GO]')

    expect(quoteSqlIdentifier('order_id', 'bigquery')).toBe('order_id')
    expect(quoteSqlIdentifier('order', 'bigquery')).toBe('`order`')
    expect(quoteSqlIdentifier('order-id', 'bigquery')).toBe('`order-id`')
    expect(quoteSqlIdentifier('a`b', 'bigquery')).toBe('`a\\`b`')
  })

  it('enforces the default 200-column cap and supports allowOverCap after confirmation', async () => {
    const manyCols = Array.from({ length: 205 }, (_, i) => sqlCol(`Col${i + 1}`))
    const { lookup } = makeTableLookup({
      'AppData.dbo.WideTable': makeAnswer(['AppData', 'dbo', 'WideTable'], manyCols)
    })
    const sql = 'SELECT * FROM dbo.WideTable'
    const capped = await expandStarAtOffset(sql, sql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(DEFAULT_EXPAND_STAR_CAP).toBe(200)
    expect(capped.status).toBe('capExceeded')
    expect(capped.columnCount).toBe(205)
    expect(capped.maxColumns).toBe(200)
    expect(capped.message).toContain('205')
    expect(capped.replacement).toContain('Col205')

    const confirmed = await expandStarAtOffset(sql, sql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup,
      allowOverCap: true
    })
    expect(confirmed.status).toBe('ok')
    expect(confirmed.columnCount).toBe(205)
  })

  it('skips gracefully with advisory status when disconnected, stale, building, or missing from index', async () => {
    const sql = 'SELECT * FROM dbo.Orders'
    const baseOpts: Omit<ExpandStarOptions, 'indexState' | 'lookup'> = {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' }
    }

    const disconnected = await expandStarAtOffset(sql, sql.indexOf('*'), { ...baseOpts, indexState: 'disconnected' })
    expect(disconnected.status).toBe('disconnected')
    expect(disconnected.message).toMatch(/connect/i)

    const { lookup } = makeTableLookup({
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('Id')])
    })
    const stale = await expandStarAtOffset(sql, sql.indexOf('*'), { ...baseOpts, lookup, indexState: 'stale' })
    expect(stale.status).toBe('indexStale')
    expect(stale.message).toMatch(/stale/i)

    const notBuilt = await expandStarAtOffset(sql, sql.indexOf('*'), { ...baseOpts, lookup, indexState: 'none' })
    expect(notBuilt.status).toBe('indexUnavailable')

    const loadingLookup: IndexLookup = async reqs => reqs.map(r => ({
      state: 'loading',
      path: [...r.path],
      items: [],
      truncated: false
    }))
    const loading = await expandStarAtOffset(sql, sql.indexOf('*'), { ...baseOpts, lookup: loadingLookup, indexState: 'ready' })
    expect(loading.status).toBe('indexUnavailable')
    expect(loading.message).toMatch(/loading/i)
  })

  it('ignores comments, strings, multiplication, COUNT(*), and scopes nested subqueries accurately', async () => {
    const nonStarSql = `
      -- SELECT * FROM dbo.Fake
      /* SELECT * FROM dbo.Fake2 */
      SELECT 'SELECT * FROM dbo.Fake3', COUNT(*), a * b, (1 + 2) * 3 FROM dbo.Orders WHERE x * y > 10
    `
    expect(findStarsInQuery(nonStarSql, 'sqlserver')).toEqual([])

    const bqNonStar = `
      # SELECT * FROM fake
      SELECT COUNT(*), price * qty FROM \`my-proj.sales.events_*\`
    `
    expect(findStarsInQuery(bqNonStar, 'bigquery')).toEqual([])

    // Nested subquery scoping: inner `*` expands `dbo.Items`, NOT outer `dbo.Orders`.
    const { lookup } = makeTableLookup({
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('OrderId')]),
      'AppData.dbo.Items': makeAnswer(['AppData', 'dbo', 'Items'], [sqlCol('ItemId'), sqlCol('Sku')])
    })
    const nested = 'SELECT o.OrderId, (SELECT * FROM dbo.Items) FROM dbo.Orders o'
    const innerStarOffset = nested.indexOf('*')
    const found = findStarAtRange(nested, 'sqlserver', innerStarOffset)
    expect(found?.sources).toHaveLength(1)
    const expanded = await expandStarAtOffset(nested, innerStarOffset, {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(expanded.status).toBe('ok')
    expect(expanded.replacement).toBe('ItemId, Sku')
  })
})

describe('SqlQuickFixService (Monaco CodeActionProvider)', () => {
  function setupService(overrides: {
    text?: string
    languageId?: 'sql' | 'googlesql'
    readOnly?: boolean
    connected?: boolean
    providerId?: 'sqlserver' | 'bigquery'
    database?: string
    server?: string
    indexStatus?: { state: 'none' | 'building' | 'ready'; stale?: number }
    tables?: Record<string, LanguageLookupAnswer>
    resolveStatement?: (params: ResolveStatementParams) => Promise<{ ok: true; value: ResolveStatementResult } | { ok: false; error: string }>
    formatSql?: (params: FormatSqlParams) => Promise<{ ok: true; value: FormatSqlResult } | { ok: false; error: string }>
    confirmOverCap?: (info: { label: string; columnCount: number; maxColumns: number }) => Promise<boolean>
    maxExpandColumns?: number
  } = {}) {
    const model = createFakeModel(overrides.text ?? 'SELECT * FROM dbo.Orders', overrides.languageId ?? 'sql')
    const providers = new Map<string, { provideCodeActions: Function }>()
    const commands = new Map<string, Function>()
    const notifications: { severity: string; message: string; actions?: { label: string; run: () => void }[] }[] = []
    const refreshSpy = vi.fn(async () => true)
    const editorExecuteEdits = vi.fn((_source: string, edits: { range: any; text: string }[]) => {
      model.pushEditOperations([], edits)
      return true
    })
    const editorPushUndoStop = vi.fn()
    const fakeEditor = {
      getModel: () => model,
      hasTextFocus: () => true,
      hasWidgetFocus: () => true,
      getOption: (opt: number) => opt === 94 ? Boolean(overrides.readOnly) : false,
      getRawOptions: () => ({ readOnly: Boolean(overrides.readOnly) }),
      executeEdits: editorExecuteEdits,
      pushUndoStop: editorPushUndoStop
    }
    const monaco = {
      languages: {
        registerCodeActionProvider: vi.fn((lang: string, provider: any) => {
          providers.set(lang, provider)
          return { dispose: () => { providers.delete(lang) } }
        })
      },
      editor: {
        EditorOption: { readOnly: 94 },
        getEditors: () => [fakeEditor],
        getModels: () => [model],
        registerCommand: vi.fn((id: string, handler: Function) => {
          commands.set(id, handler)
          return { dispose: () => { commands.delete(id) } }
        })
      }
    }

    const connId = '11111111-1111-4111-8111-111111111111'
    const connected = overrides.connected ?? true
    const providerId = overrides.providerId ?? (overrides.languageId === 'googlesql' ? 'bigquery' : 'sqlserver')
    const conn = connected
      ? { id: connId, generation: 1, providerId, server: overrides.server ?? (providerId === 'bigquery' ? 'my-proj' : 'localhost'), status: 'connected' as const }
      : undefined
    const docId = 'doc-1'
    const doc = {
      id: docId,
      kind: 'query' as const,
      name: 'SQLQuery1.sql',
      connectionId: connected ? connId : undefined,
      database: overrides.database ?? (providerId === 'bigquery' ? 'sales' : 'AppData'),
      provider: providerId
    }

    const { lookup } = makeTableLookup(overrides.tables ?? {
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('OrderId'), sqlCol('CustomerId'), sqlCol('Total')])
    })

    const api = {
      languageLookup: vi.fn(async (params: { requests: LanguageLookupPath[] }) => {
        const answers = await lookup(params.requests)
        return answers ? { ok: true as const, value: { index: 'ready' as const, answers: [...answers] } } : { ok: false as const, error: 'lookup failed' }
      }),
      resolveStatement: vi.fn(overrides.resolveStatement ?? (async (params: ResolveStatementParams) => ({
        ok: true as const,
        value: {
          dialect: params.dialect ?? 'sqlserver',
          found: true,
          primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: params.sql.length + 1 },
          preambleRanges: [],
          effectiveSql: params.sql,
          lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 }],
          summary: 'Lines 1–1',
          notes: []
        }
      }))),
      formatSql: vi.fn(overrides.formatSql ?? (async (params: FormatSqlParams) => ({
        ok: true as const,
        value: {
          dialect: params.dialect ?? 'sqlserver',
          formattedSql: params.sql,
          changed: false,
          wouldChange: false,
          aborted: false,
          report: {
            verified: true,
            idempotent: true,
            changed: false,
            wouldChange: false,
            lintOnly: false,
            aborted: false,
            linesOverWidth: 0,
            changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
            inactiveRules: [],
            conflicts: [],
            skippedSpans: [],
            ambiguousColumns: [],
            directivesSeen: [],
            sentinelsMasked: 0
          }
        }
      })))
    }

    const indexListeners = new Set<() => void>()
    let indexStateSnapshot = {
      indexes: connected && overrides.indexStatus
        ? { [connId]: { status: overrides.indexStatus as any } }
        : {}
    }

    const service = new SqlQuickFixService({
      monaco: monaco as never,
      api: api as never,
      documents: {
        get: (id: string) => (id === docId ? doc as never : undefined),
        getModel: (id: string) => (id === docId ? model as never : undefined),
        languageContext: () => ({
          documentId: docId,
          provider: providerId,
          connectionId: connected ? connId : undefined,
          database: doc.database,
          suspended: false
        }) as never
      },
      connections: {
        get: (id: string) => (id === connId ? conn as never : undefined),
        isLive: (id: string) => Boolean(connected && id === connId),
        subscribe: () => () => {}
      },
      indexState: {
        getSnapshot: () => indexStateSnapshot,
        subscribe: fn => { indexListeners.add(fn); return () => { indexListeners.delete(fn) } }
      },
      notify: toast => { notifications.push(toast as never) },
      refreshIntelliSense: refreshSpy,
      confirmOverCap: overrides.confirmOverCap,
      maxExpandColumns: overrides.maxExpandColumns
    })

    return {
      service, model, providers, commands, notifications, api, refreshSpy, editorExecuteEdits, editorPushUndoStop,
      setIndexStatus: (next: { state: 'none' | 'building' | 'ready'; stale?: number }) => {
        indexStateSnapshot = { indexes: { [connId]: { status: next as any } } }
        for (const fn of [...indexListeners]) fn()
      }
    }
  }

  it('registers for both sql and googlesql and provides all 4 Quick Fixes on SELECT *', async () => {
    const { service, model, providers } = setupService()
    expect(providers.has('sql')).toBe(true)
    expect(providers.has(googleSqlLanguageId)).toBe(true)

    const { token } = makeToken()
    const list = await service.provideCodeActions(
      model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    const titles = list.actions.map(a => a.title)
    expect(titles).toEqual([
      'Expand SELECT *',
      'Qualify Unqualified Columns',
      'Normalize AS Aliases',
      'Format Statement at Caret'
    ])
    expect(list.actions[0].isPreferred).toBe(true)
    expect(list.actions[0].edit?.edits[0]).toMatchObject({
      textEdit: { text: 'OrderId, CustomerId, Total' },
      versionId: 1
    })

    service.dispose()
    expect(providers.size).toBe(0)
  })

  it('returns empty actions for read-only editors and when cancellation token fires', async () => {
    const readOnlySetup = setupService({ readOnly: true })
    const { token } = makeToken()
    const roList = await readOnlySetup.service.provideCodeActions(
      readOnlySetup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(roList.actions).toEqual([])
    readOnlySetup.service.dispose()

    const normal = setupService()
    const cancelled = makeToken(true)
    const cancelList = await normal.service.provideCodeActions(
      normal.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      cancelled.token as never
    )
    expect(cancelList.actions).toEqual([])
    normal.service.dispose()
  })

  it('surfaces advisory action when index is stale or disconnected and wires Refresh IntelliSense', async () => {
    const stale = setupService({ indexStatus: { state: 'ready', stale: 2 } })
    const { token } = makeToken()
    const list = await stale.service.provideCodeActions(
      stale.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    const expandAction = list.actions[0]
    expect(expandAction.title).toContain('index stale')
    expect(expandAction.command?.id).toBe(quickFixExpandStarAdvisoryCommand)

    stale.service.runExpandStarAdvisory(expandAction.command!.arguments![0] as never)
    expect(stale.notifications).toHaveLength(1)
    expect(stale.notifications[0].actions?.[0].label).toBe('Refresh IntelliSense')
    stale.notifications[0].actions?.[0].run()
    expect(stale.refreshSpy).toHaveBeenCalledWith('doc-1')
    stale.service.dispose()

    const disconnected = setupService({ connected: false })
    const discList = await disconnected.service.provideCodeActions(
      disconnected.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(discList.actions[0].title).toContain('connect to expand')
    disconnected.service.dispose()
  })

  it('confirms before expanding over the column cap and guards against stale model versions', async () => {
    const manyCols = Array.from({ length: 12 }, (_, i) => sqlCol(`Col${i + 1}`))
    let resolveConfirm!: (ok: boolean) => void
    const confirmPromise = new Promise<boolean>(resolve => { resolveConfirm = resolve })

    const setup = setupService({
      tables: { 'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], manyCols) },
      maxExpandColumns: 10,
      confirmOverCap: () => confirmPromise
    })
    const { token } = makeToken()
    const list = await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(list.actions[0].title).toContain('12 columns — confirm')
    expect(list.actions[0].command?.id).toBe(quickFixExpandStarConfirmCommand)

    // User types while confirmation is pending -> version changes -> must NOT clobber!
    const runPromise = setup.service.runExpandStarConfirm(list.actions[0].command!.arguments![0] as never)
    setup.model.setValueForTest('SELECT * FROM dbo.Orders WHERE 1 = 1')
    resolveConfirm(true)
    const outcome = await runPromise
    expect(outcome).toBe('stale')
    expect(setup.model.getValue()).toBe('SELECT * FROM dbo.Orders WHERE 1 = 1')
    setup.service.dispose()
  })

  it('executes Qualify Unqualified Columns and Normalize AS Aliases as single undo-stop edits and guards version staleness', async () => {
    let resolveFormat!: (val: any) => void
    let markFormatCalled!: () => void
    const formatCalled = new Promise<void>(resolve => { markFormatCalled = resolve })
    const setup = setupService({
      text: 'SELECT OrderId FROM dbo.Orders o',
      formatSql: params => new Promise(resolve => {
        if (params.options?.qualifyColumns === 'qualify') {
          resolve({
            ok: true,
            value: {
              dialect: 'sqlserver',
              formattedSql: 'SELECT o.OrderId FROM dbo.Orders o',
              changed: true,
              wouldChange: true,
              aborted: false,
              report: {
                verified: true, idempotent: true, changed: true, wouldChange: true, lintOnly: false, aborted: false,
                linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 1 },
                inactiveRules: [], conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
              }
            }
          })
          return
        }
        resolveFormat = resolve
        markFormatCalled()
      })
    })

    const { token } = makeToken()
    const list = await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: 1, startColumn: 10, endLineNumber: 1, endColumn: 10 },
      {} as never,
      token as never
    )
    // No star in query -> Expand SELECT * is omitted!
    expect(list.actions.map(a => a.title)).toEqual([
      'Qualify Unqualified Columns',
      'Normalize AS Aliases',
      'Format Statement at Caret'
    ])

    const qualifyArgs = list.actions[0].command!.arguments![0] as never
    expect(list.actions[0].command?.id).toBe(quickFixQualifyColumnsCommand)
    const outcome = await setup.service.runQualifyColumns(qualifyArgs)
    expect(outcome).toBe('applied')
    expect(setup.model.getValue()).toBe('SELECT o.OrderId FROM dbo.Orders o')
    expect(setup.editorPushUndoStop).toHaveBeenCalledTimes(2)
    expect(setup.editorExecuteEdits).toHaveBeenCalledTimes(1)

    // Now test Normalize AS Aliases with concurrent edit during async RPC -> stale abort, zero clobber!
    const list2 = await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: 1, startColumn: 10, endLineNumber: 1, endColumn: 10 },
      {} as never,
      token as never
    )
    const normArgs = list2.actions[1].command!.arguments![0] as never
    expect(list2.actions[1].command?.id).toBe(quickFixNormalizeAsCommand)
    const normPromise = setup.service.runNormalizeAs(normArgs)
    await formatCalled
    setup.model.setValueForTest('SELECT o.OrderId FROM dbo.Orders o WHERE o.Total > 0')
    resolveFormat({
      ok: true,
      value: {
        dialect: 'sqlserver',
        formattedSql: 'SELECT o.OrderId FROM dbo.Orders AS o',
        changed: true,
        wouldChange: true,
        aborted: false,
        report: {
          verified: true, idempotent: true, changed: true, wouldChange: true, lintOnly: false, aborted: false,
          linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 1, rewrite: 0 },
          inactiveRules: [], conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
        }
      }
    })
    expect(await normPromise).toBe('stale')
    expect(setup.model.getValue()).toBe('SELECT o.OrderId FROM dbo.Orders o WHERE o.Total > 0')
    setup.service.dispose()
  })

  it('formats only the statement at caret via resolveStatement + range formatSql preserving base indent', async () => {
    const initial = [
      'BEGIN',
      '    select  OrderId,Total  from  dbo.Orders  where  Total>0',
      'END'
    ].join('\n')
    const expectedFormatted = [
      'BEGIN',
      '    SELECT OrderId, Total',
      '    FROM dbo.Orders',
      '    WHERE Total > 0',
      'END'
    ].join('\n')

    const seenRanges: unknown[] = []
    const setup = setupService({
      text: initial,
      resolveStatement: async () => ({
        ok: true,
        value: {
          dialect: 'sqlserver',
          found: true,
          primaryRange: { startLine: 2, startColumn: 5, endLine: 2, endColumn: 60 },
          preambleRanges: [],
          effectiveSql: 'select  OrderId,Total  from  dbo.Orders  where  Total>0',
          lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1, sourceStartColumn: 5 }],
          summary: 'Lines 2–2',
          notes: []
        }
      }),
      formatSql: async params => {
        seenRanges.push(params.range)
        return {
          ok: true,
          value: {
            dialect: 'sqlserver',
            formattedSql: expectedFormatted,
            changed: true,
            wouldChange: true,
            aborted: false,
            report: {
              verified: true, idempotent: true, changed: true, wouldChange: true, lintOnly: false, aborted: false,
              linesOverWidth: 0, changedTokensByClass: { layout: 2, casing: 3, normalize: 0, rewrite: 0 },
              inactiveRules: [], conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
            }
          }
        }
      }
    })

    const { token } = makeToken()
    const list = await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: 2, startColumn: 12, endLineNumber: 2, endColumn: 12 },
      {} as never,
      token as never
    )
    const fmtAction = list.actions.find(a => a.command?.id === quickFixFormatStatementCommand)!
    expect(fmtAction.title).toBe('Format Statement at Caret')

    const outcome = await setup.service.runFormatStatement(fmtAction.command!.arguments![0] as never)
    expect(outcome).toBe('applied')
    expect(seenRanges).toEqual([{ startLine: 2, startColumn: 5, endLine: 2, endColumn: 60 }])
    expect(setup.model.getValue()).toBe(expectedFormatted)
    // Minimal edit only touches line 2, never lines 1 (`BEGIN`) or 3 (`END`).
    const edit = computeMinimalTextEdit(createFakeModel(initial) as never, initial, expectedFormatted)!
    expect(edit.range.startLineNumber).toBe(2)
    expect(edit.range.endLineNumber).toBe(2)
    setup.service.dispose()
  })

  it('refuses applySingleUndoEdit on disposed, read-only, or stale models', () => {
    const model = createFakeModel('SELECT 1')
    const fakeMonaco = { editor: { getEditors: () => [] } } as never
    expect(applySingleUndoEdit(fakeMonaco, model as never, 999, {
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 },
      text: 'SELECT 2'
    })).toBe('stale')

    model.disposeForTest()
    expect(applySingleUndoEdit(fakeMonaco, model as never, 1, {
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 },
      text: 'SELECT 2'
    })).toBe('disposed')
  })

  it('supports BigQuery googlesql models, toast over-cap confirmation, and cache invalidation', async () => {
    const setup = setupService({
      text: 'SELECT * EXCEPT (secret) FROM sales.orders',
      languageId: 'googlesql',
      providerId: 'bigquery',
      server: 'my-proj',
      database: 'sales',
      tables: {
        'my-proj.sales.orders': makeAnswer(['my-proj', 'sales', 'orders'], [bqCol('id'), bqCol('secret'), bqCol('total')])
      }
    })
    const { token } = makeToken()
    const list = await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(list.actions[0].title).toBe('Expand SELECT *')
    expect(list.actions[0].edit?.edits[0]).toMatchObject({
      textEdit: { text: 'id, total' }
    })
    // Second call hits LookupCache -> still only 1 RPC call.
    await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(setup.api.languageLookup).toHaveBeenCalledTimes(1)
    // Clearing cache forces a fresh lookup.
    setup.service.clearConnectionCache('11111111-1111-4111-8111-111111111111')
    await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(setup.api.languageLookup).toHaveBeenCalledTimes(2)
    setup.service.dispose()

    // Default toast confirmation flow when confirmOverCap is not supplied.
    const cols = Array.from({ length: 6 }, (_, i) => sqlCol(`C${i + 1}`))
    const toastSetup = setupService({
      tables: { 'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], cols) },
      maxExpandColumns: 4
    })
    const toastList = await toastSetup.service.provideCodeActions(
      toastSetup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    await toastSetup.service.runExpandStarConfirm(toastList.actions[0].command!.arguments![0] as never)
    expect(toastSetup.notifications).toHaveLength(1)
    expect(toastSetup.notifications[0].actions?.[0].label).toBe('Expand all 6 columns')
    toastSetup.notifications[0].actions?.[0].run()
    expect(toastSetup.model.getValue()).toBe('SELECT C1, C2, C3, C4, C5, C6 FROM dbo.Orders')
    toastSetup.service.dispose()
  })
})
