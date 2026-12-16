import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_EXPAND_STAR_CAP,
  expandStarAtOffset,
  findStarAtRange,
  findStarsInQuery,
  hasBigQueryPivotOperator,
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
  lineMayHaveWildcardStar,
  quickFixExpandStarAdvisoryCommand,
  quickFixExpandStarConfirmCommand,
  quickFixFormatStatementCommand,
  quickFixNormalizeAsCommand,
  quickFixQualifyColumnsCommand,
  SqlQuickFixService,
  type BigQueryStarQueries
} from '../src/renderer/src/editor/sql-quick-fixes'
import type { QueryState } from '../src/renderer/src/services/queries'
import { registerSqlModel, unregisterSqlModel } from '../src/renderer/src/explorer/peek-editor'
import { listenIndexChanged } from '../src/renderer/src/search/index-changed'
import { googleSqlLanguageId } from '../src/renderer/src/languages/googlesql'
import { SqlFormattingService } from '../src/renderer/src/services/sql-formatting'
import { defaultSettings } from '../src/shared/settings/catalog'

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
      ? { name: path[path.length - 1] ?? 'obj', kind: 'table', detailed: true, starVisibilityKnown: true }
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
  let getValueCalls = 0
  const editLog: { range: unknown; text: string }[] = []
  const stackMarks: string[] = []
  const disposeListeners = new Set<() => void>()

  const getLines = (): string[] => text.split('\n')

  const offsetAt = (pos: { lineNumber: number; column: number }): number => {
    const lines = getLines()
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
    getValue: () => { getValueCalls++; return text },
    getValueLength: () => text.length,
    getLineCount: () => getLines().length,
    getLineContent: (lineNumber: number) => getLines()[lineNumber - 1] ?? '',
    getVersionId: () => version,
    getAlternativeVersionId: () => version,
    getEOL: () => '\n',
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
    get stackDepth() { return stackDepth },
    get getValueCalls() { return getValueCalls },
    resetGetValueCalls: () => { getValueCalls = 0 }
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

  it.each(['pivot', 'unpivot'])('resolves the implicit GoogleSQL alias %s before an outer CTE', async alias => {
    const sql = `WITH ${alias} AS (SELECT 1 AS wrong) SELECT ${alias}.* FROM (SELECT 2 AS actual) ${alias}`
    const result = await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'bigquery', defaults: {} })
    expect(result.status).toBe('ok')
    expect(result.replacement).toBe(`${alias}.actual`)
  })

  it('never sends a literal SQL Server schema named * as the omitted-schema sentinel', async () => {
    const { lookup, requests } = makeTableLookup({
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('Id')])
    })
    for (const table of ['[*].[Orders]', 'AppData.[*].Orders', 'Orders', 'AppData..Orders']) {
      const sql = 'SELECT * FROM ' + table
      const defaults = { database: 'AppData', defaultSchema: table.includes('[*]') ? 'dbo' : '*' }
      const result = await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'sqlserver', defaults, lookup })
      expect(result.status).toBe('unresolvedSource')
      expect(result.canRefresh).toBe(false)
    }
    expect(requests).toEqual([])
    const explicit = 'SELECT * FROM dbo.Orders'
    expect((await expandStarAtOffset(explicit, explicit.indexOf('*'), {
      dialect: 'sqlserver', defaults: { database: 'AppData', defaultSchema: '*' }, lookup
    })).replacement).toBe('Id')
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

  it('preserves complete GoogleSQL REPLACE expressions with array, type and call commas', async () => {
    const first = 'ARRAY<STRUCT<a INT64, b STRING>>[STRUCT(1, "a,b"), STRUCT(2, "c")]'
    const second = '[1, 2, [3, 4][OFFSET(0)]]'
    const sql = `WITH t AS (SELECT 1 AS x, 2 AS y) SELECT * REPLACE (${second} AS y, ${first} AS x) FROM t`
    const result = await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'bigquery', defaults: {} })
    expect(result.replacement).toBe(`${first} AS x, ${second} AS y`)
  })

  it.each([
    'EXCEPT (absent) REPLACE (1 AS x)', 'EXCEPT (x,)',
    'REPLACE (1, 2 AS x)', 'REPLACE (AS x)', 'REPLACE (1 AS x,)', 'REPLACE ()', 'REPLACE ([1, 2 AS x)',
    'REPLACE (1 AS x, 2 AS X)', 'REPLACE (1 AS absent)', 'REPLACE (1 AS x) REPLACE (2 AS y)',
    'EXCEPT (x) REPLACE (1 AS x)', 'REPLACE (1 AS x AS y)', 'REPLACE (1 AS `prefix.x`)'
  ])('never expands a partially understood wildcard with %s', async modifier => {
    const sql = `WITH t AS (SELECT 1 AS x, 2 AS y) SELECT * ${modifier} FROM t`
    const result = await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'bigquery', defaults: {} })
    expect(result.replacement).toBeUndefined()
  })

  it.each(['[r.a, r.b]', 'ARRAY<STRUCT<a INT64, b INT64>>[STRUCT(r.a, r.b)]'])('keeps a derived GoogleSQL %s as one named column', async expression => {
    const sql = `SELECT * FROM (SELECT ${expression} AS arr, 9 AS a FROM (SELECT 1 AS a, 2 AS b) r) d`
    const result = await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'bigquery', defaults: {} })
    expect(result.replacement).toBe('arr, a')
  })

  it('rejects ambiguous REPLACE names and invalid nested substitutions', async () => {
    for (const sql of [
      'WITH t AS (SELECT 1 AS `prefix.x`) SELECT * REPLACE (2 AS x) FROM t',
      'WITH t AS (SELECT 1 AS x) SELECT * REPLACE (2 AS x) FROM t a CROSS JOIN t b',
      'WITH t AS (SELECT 1 AS x), u AS (SELECT * REPLACE (2 AS y) FROM t) SELECT * FROM u',
      'WITH t AS (SELECT 1 AS x), u AS (SELECT * EXCEPT (absent) FROM t) SELECT * FROM u',
      'SELECT * FROM (SELECT [r.a, r.b AS arr FROM (SELECT 1 AS a, 2 AS b) r) d'
    ]) {
      const result = await expandStarAtOffset(sql, sql.lastIndexOf('*'), { dialect: 'bigquery', defaults: {} })
      expect(result.replacement).toBeUndefined()
    }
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

  it('H1: refuses partial expansion when columnsCut, detailed=false, or truncated columns occur', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.CutTable': makeAnswer(['AppData', 'dbo', 'CutTable'], [sqlCol('Id'), sqlCol('Name')], {
        object: { name: 'CutTable', kind: 'table', detailed: true, columnsCut: true }
      }),
      'AppData.dbo.UndetailedTable': makeAnswer(['AppData', 'dbo', 'UndetailedTable'], [sqlCol('Id')], {
        object: { name: 'UndetailedTable', kind: 'table', detailed: false }
      }),
      'AppData.dbo.TruncatedCols': makeAnswer(['AppData', 'dbo', 'TruncatedCols'], [sqlCol('Id'), sqlCol('Name')], {
        truncated: true
      }),
      'AppData.dbo.TruncatedKeys': makeAnswer(
        ['AppData', 'dbo', 'TruncatedKeys'],
        [sqlCol('Id'), sqlCol('Name'), { name: 'IX_1', kind: 'index' }],
        { truncated: true }
      ),
      'my-proj.sales.bq_trunc': makeAnswer(['my-proj', 'sales', 'bq_trunc'], [bqCol('id'), bqCol('name')], {
        truncated: true
      })
    })

    const cut = await expandStarAtOffset('SELECT * FROM dbo.CutTable', 7, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(cut.status).toBe('truncated')
    expect(cut.message).toMatch(/incomplete or truncated/i)

    const undetailed = await expandStarAtOffset('SELECT * FROM dbo.UndetailedTable', 7, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(undetailed.status).toBe('indexUnavailable')

    const truncCols = await expandStarAtOffset('SELECT * FROM dbo.TruncatedCols', 7, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(truncCols.status).toBe('truncated')
    expect(truncCols.message).toMatch(/incomplete or truncated/i)

    // SQL Server answer truncated after columns (on trailing keys/indexes) still has all columns and expands cleanly.
    const truncKeys = await expandStarAtOffset('SELECT * FROM dbo.TruncatedKeys', 7, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(truncKeys.status).toBe('ok')
    expect(truncKeys.replacement).toBe('Id, Name')

    const bqTrunc = await expandStarAtOffset('SELECT * FROM sales.bq_trunc', 7, { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'sales' }, lookup })
    expect(bqTrunc.status).toBe('truncated')
    expect(bqTrunc.message).toMatch(/incomplete or truncated/i)

    // R3 L2: When one joined table is loading and another is truncated, status and message both report truncated.
    const mixedTruncLoad = await expandStarAtOffset(
      'SELECT * FROM dbo.UndetailedTable a JOIN dbo.CutTable b ON a.Id = b.Id',
      7,
      { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup }
    )
    expect(mixedTruncLoad.status).toBe('truncated')
    expect(mixedTruncLoad.message).toMatch(/incomplete or truncated/i)
  })

  it('H2: handles semicolon-less T-SQL scripts and BEGIN...END / IF...ELSE blocks with CASE...END inside', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.A': makeAnswer(['AppData', 'dbo', 'A'], [sqlCol('A1'), sqlCol('A2')]),
      'AppData.dbo.B': makeAnswer(['AppData', 'dbo', 'B'], [sqlCol('B1'), sqlCol('B2')])
    })

    const noSemi = 'SELECT * FROM dbo.A\nSELECT * FROM dbo.B'
    const stars = findStarsInQuery(noSemi, 'sqlserver')
    expect(stars).toHaveLength(2)
    const first = await expandStarAtOffset(noSemi, stars[0].span.start, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    const second = await expandStarAtOffset(noSemi, stars[1].span.start, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(first.replacement).toBe('A1, A2')
    expect(second.replacement).toBe('B1, B2')

    const ifElse = [
      'IF @x = 1',
      'BEGIN',
      '  SELECT *, CASE WHEN A1 > 0 THEN 1 ELSE 0 END AS Flag FROM dbo.A',
      'END',
      'ELSE',
      '  SELECT * FROM dbo.B'
    ].join('\n')
    const blockStars = findStarsInQuery(ifElse, 'sqlserver')
    expect(blockStars).toHaveLength(2)
    const s1 = await expandStarAtOffset(ifElse, blockStars[0].span.start, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    const s2 = await expandStarAtOffset(ifElse, blockStars[1].span.start, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(s1.replacement).toBe('A1, A2')
    expect(s2.replacement).toBe('B1, B2')
  })

  it('H3: preserves JOIN sources after CASE WHEN...END in ON and FOR SYSTEM_TIME on both dialects', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('OrderId'), sqlCol('CustId')]),
      'AppData.dbo.Customers': makeAnswer(['AppData', 'dbo', 'Customers'], [sqlCol('CustId'), sqlCol('Name')]),
      'my-proj.sales.orders': makeAnswer(['my-proj', 'sales', 'orders'], [bqCol('id'), bqCol('cid')]),
      'my-proj.sales.customers': makeAnswer(['my-proj', 'sales', 'customers'], [bqCol('cid'), bqCol('cname')])
    })

    const caseOn = 'SELECT * FROM dbo.Orders o JOIN dbo.Customers c ON o.CustId = CASE WHEN c.CustId > 0 THEN c.CustId ELSE 0 END JOIN dbo.Orders o2 ON o2.OrderId = o.OrderId'
    const caseRes = await expandStarAtOffset(caseOn, caseOn.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(caseRes.status).toBe('ok')
    expect(caseRes.replacement).toBe('o.OrderId, o.CustId, c.CustId, c.Name, o2.OrderId, o2.CustId')

    const tsqlTemporal = "SELECT * FROM dbo.Orders FOR SYSTEM_TIME AS OF '2026-01-01' o JOIN dbo.Customers FOR SYSTEM_TIME ALL c ON o.CustId = c.CustId"
    const tsqlTempRes = await expandStarAtOffset(tsqlTemporal, tsqlTemporal.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(tsqlTempRes.status).toBe('ok')
    expect(tsqlTempRes.replacement).toBe('o.OrderId, o.CustId, c.CustId, c.Name')

    const bqTemporal = "SELECT * FROM sales.orders FOR SYSTEM_TIME AS OF TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR) AS o JOIN sales.customers AS c ON o.cid = c.cid"
    const bqTempRes = await expandStarAtOffset(bqTemporal, bqTemporal.indexOf('*'), { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'sales' }, lookup })
    expect(bqTempRes.status).toBe('ok')
    expect(bqTempRes.replacement).toBe('o.id, o.cid, c.cid, c.cname')

    // R2 M3: BigQuery `FOR SYSTEM_TIME AS OF TIMESTAMP '...'` typed literal preserves trailing alias and JOINs.
    const bqTypedLiteral = "SELECT * FROM sales.orders FOR SYSTEM_TIME AS OF TIMESTAMP '2026-01-01 00:00:00 UTC' o JOIN sales.customers c ON o.cid = c.cid"
    const bqTypedRes = await expandStarAtOffset(bqTypedLiteral, bqTypedLiteral.indexOf('*'), { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'sales' }, lookup })
    expect(bqTypedRes.status).toBe('ok')
    expect(bqTypedRes.replacement).toBe('o.id, o.cid, c.cid, c.cname')
  })

  it('R2 M4: does not misclassify Throw/Try/Catch identifiers as T-SQL statement boundaries', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('OrderId'), sqlCol('Throw')]),
      'AppData.dbo.Throw': makeAnswer(['AppData', 'dbo', 'Throw'], [sqlCol('ThrowId'), sqlCol('Try'), sqlCol('Catch')])
    })

    const colThrow = 'SELECT Throw, * FROM dbo.Orders'
    const res1 = await expandStarAtOffset(colThrow, colThrow.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(res1.status).toBe('ok')
    expect(res1.replacement).toBe('OrderId, Throw')

    const tblThrow = 'SELECT * FROM dbo.Throw'
    const res2 = await expandStarAtOffset(tblThrow, tblThrow.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(res2.status).toBe('ok')
    expect(res2.replacement).toBe('ThrowId, Try, Catch')

    const aliasThrow = 'SELECT Throw.* FROM dbo.Orders AS Throw'
    const res3 = await expandStarAtOffset(aliasThrow, aliasThrow.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(res3.status).toBe('ok')
    expect(res3.replacement).toBe('Throw.OrderId, Throw.Throw')

    const tryCatchCols = 'SELECT Try, Catch, * FROM dbo.Throw'
    const res4 = await expandStarAtOffset(tryCatchCols, tryCatchCols.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(res4.status).toBe('ok')
    expect(res4.replacement).toBe('ThrowId, Try, Catch')
  })

  it('M1/M2/M3: handles BigQuery REPLACE comments, pipe syntax |>, and DDL-prefixed WITH CTEs', async () => {
    const { lookup } = makeTableLookup({
      'my-proj.sales.orders': makeAnswer(['my-proj', 'sales', 'orders'], [bqCol('id'), bqCol('name'), bqCol('amount')])
    })

    // M1: trailing `--` or `#` comment before `AS` in REPLACE must not comment out `AS alias`.
    const replaceComment = "SELECT * REPLACE (UPPER(name) -- normalize\n AS name, amount * 2 # double\n AS amount) FROM sales.orders"
    const repRes = await expandStarAtOffset(replaceComment, replaceComment.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'my-proj', dataset: 'sales' },
      lookup
    })
    expect(repRes.status).toBe('ok')
    expect(repRes.replacement).toBe('id, UPPER(name) AS name, amount * 2 AS amount')

    // M2: BigQuery pipe syntax `FROM ... |> WHERE ... |> SELECT *` and `SELECT * FROM ... |> SELECT *`.
    const pipe1 = "FROM sales.orders |> WHERE amount > 10 |> SELECT *"
    const pipe1Res = await expandStarAtOffset(pipe1, pipe1.lastIndexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'my-proj', dataset: 'sales' },
      lookup
    })
    expect(pipe1Res.status).toBe('ok')
    expect(pipe1Res.replacement).toBe('id, name, amount')

    const pipe2 = "SELECT * FROM sales.orders |> SELECT *"
    const pipe2Stars = findStarsInQuery(pipe2, 'bigquery')
    expect(pipe2Stars).toHaveLength(2)
    const pipe2Res = await expandStarAtOffset(pipe2, pipe2Stars[1].span.start, {
      dialect: 'bigquery',
      defaults: { project: 'my-proj', dataset: 'sales' },
      lookup
    })
    expect(pipe2Res.status).toBe('ok')
    expect(pipe2Res.replacement).toBe('id, name, amount')

    // M3: `CREATE OR REPLACE VIEW ... AS WITH cte AS (...) SELECT * FROM cte`
    const viewWith = "CREATE OR REPLACE VIEW sales.v_orders AS WITH active AS (SELECT id, amount FROM sales.orders) SELECT * FROM active"
    const viewRes = await expandStarAtOffset(viewWith, viewWith.lastIndexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'my-proj', dataset: 'sales' },
      lookup
    })
    expect(viewRes.status).toBe('ok')
    expect(viewRes.replacement).toBe('id, amount')
  })

  it('M4/L1/L2: validates segment lengths, refuses duplicate unaliased BigQuery tables, ignores STRUCT.*, handles (NOLOCK) and recursive CTEs', async () => {
    const { lookup, requests } = makeTableLookup({
      'my-proj.ds1.orders': makeAnswer(['my-proj', 'ds1', 'orders'], [bqCol('id'), bqCol('address', 'STRUCT<city STRING>'), bqCol('address.city', 'STRING')]),
      'my-proj.ds2.orders': makeAnswer(['my-proj', 'ds2', 'orders'], [bqCol('id'), bqCol('total')]),
      'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('OrderId'), sqlCol('Total')]),
      'AppData.dbo.Nodes': makeAnswer(['AppData', 'dbo', 'Nodes'], [sqlCol('NodeId'), sqlCol('ParentId')])
    })

    // M4a: oversized >1024-char segment is dropped safely instead of poisoning batch lookup.
    const hugeName = 'a'.repeat(1100)
    const oversizedSql = `SELECT * FROM dbo.${hugeName} a JOIN dbo.Orders o ON a.Id = o.OrderId`
    const oversizedRes = await expandStarAtOffset(oversizedSql, oversizedSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(oversizedRes.status).toBe('unresolvedSource')
    expect(requests.at(-1)?.every(r => r.path.every(seg => seg.length <= 1024))).toBe(true)

    // M4b: BigQuery duplicate unaliased leaf table names refuse expansion with an alias advisory.
    const dupBq = 'SELECT * FROM ds1.orders JOIN ds2.orders ON ds1.orders.id = ds2.orders.id'
    const dupBqRes = await expandStarAtOffset(dupBq, dupBq.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'my-proj' },
      lookup
    })
    expect(dupBqRes.status).toBe('unresolvedSource')
    expect(dupBqRes.message).toMatch(/table aliases/i)

    // L1: BigQuery `SELECT address.*` and `SELECT o.address.*` detect STRUCT wildcard cleanly.
    const structSql = 'SELECT address.* FROM ds1.orders'
    const structRes = await expandStarAtOffset(structSql, structSql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'my-proj' },
      lookup
    })
    expect(structRes.status).toBe('structWildcard')

    const aliasedStructSql = 'SELECT o.address.* FROM ds1.orders AS o'
    const aliasedStructRes = await expandStarAtOffset(aliasedStructSql, aliasedStructSql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'my-proj' },
      lookup
    })
    expect(aliasedStructRes.status).toBe('structWildcard')

    // L2a: Legacy T-SQL `(NOLOCK)` table hint is not misclassified as a TVF.
    const nolockSql = 'SELECT * FROM dbo.Orders (NOLOCK)'
    const nolockRes = await expandStarAtOffset(nolockSql, nolockSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(nolockRes.status).toBe('ok')
    expect(nolockRes.replacement).toBe('OrderId, Total')

    const aliasedNolock = 'SELECT * FROM dbo.Orders o (NOLOCK, READUNCOMMITTED)'
    const aliasedNolockRes = await expandStarAtOffset(aliasedNolock, aliasedNolock.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup
    })
    expect(aliasedNolockRes.status).toBe('ok')
    expect(aliasedNolockRes.replacement).toBe('OrderId, Total')

    // L2b: Recursive CTE resolves anchor shape for both recursive member and outer SELECT *.
    const recSql = 'WITH r AS (SELECT NodeId, ParentId FROM dbo.Nodes WHERE ParentId IS NULL UNION ALL SELECT * FROM r) SELECT * FROM r'
    const recStars = findStarsInQuery(recSql, 'sqlserver')
    expect(recStars).toHaveLength(2)
    const innerRec = await expandStarAtOffset(recSql, recStars[0].span.start, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    const outerRec = await expandStarAtOffset(recSql, recStars[1].span.start, { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(innerRec.status).toBe('ok')
    expect(innerRec.replacement).toBe('NodeId, ParentId')
    expect(outerRec.status).toBe('ok')
    expect(outerRec.replacement).toBe('NodeId, ParentId')
  })

  it('PR1001 MF2: fails closed on T-SQL and BigQuery PIVOT / UNPIVOT with canRefresh=false', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.Sales': makeAnswer(['AppData', 'dbo', 'Sales'], [sqlCol('Year'), sqlCol('Quarter'), sqlCol('Revenue')]),
      'my-proj.ds.sales': makeAnswer(['my-proj', 'ds', 'sales'], [bqCol('year'), bqCol('quarter'), bqCol('revenue')])
    })

    const tsqlPivot = 'SELECT * FROM dbo.Sales PIVOT (SUM(Revenue) FOR Quarter IN ([Q1], [Q2])) p'
    const r1 = await expandStarAtOffset(tsqlPivot, tsqlPivot.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(r1.status).toBe('unresolvedSource')
    expect(r1.canRefresh).toBe(false)

    const tsqlUnpivot = 'SELECT * FROM dbo.Sales UNPIVOT (Val FOR Qtr IN (Q1, Q2)) u'
    const r2 = await expandStarAtOffset(tsqlUnpivot, tsqlUnpivot.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(r2.status).toBe('unresolvedSource')
    expect(r2.canRefresh).toBe(false)

    const bqPivot = "SELECT * FROM ds.sales PIVOT (SUM(revenue) FOR quarter IN ('Q1', 'Q2'))"
    const r3 = await expandStarAtOffset(bqPivot, bqPivot.indexOf('*'), { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'ds' }, lookup })
    expect(r3.status).toBe('unresolvedSource')
    expect(r3.canRefresh).toBe(false)

    const bqUnpivot = 'SELECT * FROM ds.sales UNPIVOT (val FOR qtr IN (q1, q2))'
    const r4 = await expandStarAtOffset(bqUnpivot, bqUnpivot.indexOf('*'), { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'ds' }, lookup })
    expect(r4.status).toBe('unresolvedSource')
    expect(r4.canRefresh).toBe(false)

    // Adv M2: BigQuery UNPIVOT INCLUDE/EXCLUDE NULLS and (VALUES ...) AS v(...) PIVOT (...)
    const bqUnpivotNulls = 'SELECT * FROM ds.sales UNPIVOT INCLUDE NULLS (val FOR qtr IN (q1, q2))'
    const r5 = await expandStarAtOffset(bqUnpivotNulls, bqUnpivotNulls.indexOf('*'), { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'ds' }, lookup })
    expect(r5.status).toBe('unresolvedSource')
    expect(r5.canRefresh).toBe(false)

    const bqUnpivotExcl = 'SELECT * FROM ds.sales UNPIVOT EXCLUDE NULLS (val FOR qtr IN (q1, q2)) AS u'
    const r6 = await expandStarAtOffset(bqUnpivotExcl, bqUnpivotExcl.indexOf('*'), { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'ds' }, lookup })
    expect(r6.status).toBe('unresolvedSource')
    expect(r6.canRefresh).toBe(false)

    const valuesPivot = 'SELECT * FROM (VALUES (1, 2)) AS v(a, b) PIVOT (SUM(a) FOR b IN ([1], [2])) p'
    const r7 = await expandStarAtOffset(valuesPivot, valuesPivot.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
    expect(r7.status).toBe('unresolvedSource')
    expect(r7.canRefresh).toBe(false)
  })

  it('PR1001 MF3: coalesces BigQuery JOIN ... USING columns once unqualified and first (including FULL JOIN and pipe |>)', async () => {
    const { lookup } = makeTableLookup({
      'my-proj.ds.a': makeAnswer(['my-proj', 'ds', 'a'], [bqCol('id'), bqCol('left_only'), bqCol('shared')]),
      'my-proj.ds.b': makeAnswer(['my-proj', 'ds', 'b'], [bqCol('id'), bqCol('right_only'), bqCol('shared')])
    })
    const opts = { dialect: 'bigquery' as const, defaults: { project: 'my-proj', dataset: 'ds' }, lookup }

    const innerSql = 'SELECT * FROM ds.a JOIN ds.b USING (id)'
    const innerRes = await expandStarAtOffset(innerSql, innerSql.indexOf('*'), opts)
    expect(innerRes.status).toBe('ok')
    expect(innerRes.replacement).toBe('id, a.left_only, a.shared, b.right_only, b.shared')

    const leftSql = 'SELECT * FROM ds.a LEFT JOIN ds.b USING (id, shared)'
    const leftRes = await expandStarAtOffset(leftSql, leftSql.indexOf('*'), opts)
    expect(leftRes.status).toBe('ok')
    expect(leftRes.replacement).toBe('id, shared, a.left_only, b.right_only')

    const fullSql = 'SELECT * FROM ds.a a1 FULL OUTER JOIN ds.b b1 USING (id)'
    const fullRes = await expandStarAtOffset(fullSql, fullSql.indexOf('*'), opts)
    expect(fullRes.status).toBe('ok')
    expect(fullRes.replacement).toBe('id, a1.left_only, a1.shared, b1.right_only, b1.shared')

    const pipeSql = 'FROM ds.a |> FULL JOIN ds.b USING (id) |> SELECT *'
    const pipeRes = await expandStarAtOffset(pipeSql, pipeSql.indexOf('*'), opts)
    expect(pipeRes.status).toBe('ok')
    expect(pipeRes.replacement).toBe('id, a.left_only, a.shared, b.right_only, b.shared')
  })

  it.each(['ready', 'loading', 'building'] as const)('does not expand an unverified SQL Server wildcard from a %s index', async state => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.Temporal': makeAnswer(['AppData', 'dbo', 'Temporal'], [sqlCol('Id'), sqlCol('ValidFrom')],
        { state, object: { name: 'Temporal', kind: 'table', detailed: true } })
    })
    for (const sql of ['SELECT * FROM dbo.Temporal', 'SELECT t.* FROM dbo.Temporal t',
      'WITH c AS (SELECT * FROM dbo.Temporal) SELECT * FROM c']) {
      const result = await expandStarAtOffset(sql, sql.lastIndexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup })
      expect(result.replacement).toBeUndefined()
      expect(result.status).toBe('unresolvedSource')
      expect(result.message).toContain('hidden or column-set status')
      expect(result.canRefresh).toBe(false)
    }
  })

  it('PR1001 SF1/SF2/SF3/SF4/SF5/SF6/SF10/Nit1/Perf2: HIDDEN, COLUMN_SET, case-only dupes, semicolon-less USE, defaultSchema/ambiguous, superscript quoting, bare keywords, depth guard, unindexable canRefresh, 2000 CTEs', async () => {
    // SF1: HIDDEN skipped, COLUMN_SET fails closed
    const { lookup: sf1Lookup } = makeTableLookup({
      'AppData.dbo.Temporal': makeAnswer(['AppData', 'dbo', 'Temporal'], [
        sqlCol('Id'),
        { name: 'ValidFrom', kind: 'column', type: 'datetime2(7)', detail: 'HIDDEN' },
        sqlCol('Name')
      ]),
      'AppData.dbo.Sparse': makeAnswer(['AppData', 'dbo', 'Sparse'], [
        sqlCol('Id'),
        { name: 'AllSparse', kind: 'column', type: 'xml', detail: 'COLUMN_SET' }
      ])
    })
    const hiddenSql = 'SELECT * FROM dbo.Temporal'
    const hiddenRes = await expandStarAtOffset(hiddenSql, hiddenSql.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup: sf1Lookup })
    expect(hiddenRes.status).toBe('ok')
    expect(hiddenRes.replacement).toBe('Id, Name')

    const sparseSql = 'SELECT * FROM dbo.Sparse'
    const sparseRes = await expandStarAtOffset(sparseSql, sparseSql.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup: sf1Lookup })
    expect(sparseRes.status).toBe('unresolvedSource')
    expect(sparseRes.canRefresh).toBe(false)

    // SF2: Case-only duplicate columns preserved on SQL Server, deduped on BigQuery
    const { lookup: sf2Lookup } = makeTableLookup({
      'AppData.dbo.CsTable': makeAnswer(['AppData', 'dbo', 'CsTable'], [sqlCol('id'), sqlCol('ID'), sqlCol('Name')]),
      'my-proj.ds.bq_tbl': makeAnswer(['my-proj', 'ds', 'bq_tbl'], [bqCol('id'), bqCol('ID'), bqCol('Name')])
    })
    const csSql = 'SELECT * FROM dbo.CsTable'
    const csRes = await expandStarAtOffset(csSql, csSql.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup: sf2Lookup })
    expect(csRes.status).toBe('ok')
    expect(csRes.replacement).toBe('id, ID, Name')

    const bqDupeSql = 'SELECT * FROM ds.bq_tbl'
    const bqDupeRes = await expandStarAtOffset(bqDupeSql, bqDupeSql.indexOf('*'), { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'ds' }, lookup: sf2Lookup })
    expect(bqDupeRes.status).toBe('ok')
    expect(bqDupeRes.replacement).toBe('id, Name')

    // SF3: Semicolon-less USE switches active DB per star
    const { lookup: sf3Lookup } = makeTableLookup({
      'A.dbo.t': makeAnswer(['A', 'dbo', 't'], [sqlCol('FromA')]),
      'B.dbo.t': makeAnswer(['B', 'dbo', 't'], [sqlCol('FromB')])
    })
    const useSql = 'USE A\nSELECT * FROM t\nUSE B\nSELECT * FROM t'
    const firstStar = useSql.indexOf('*')
    const secondStar = useSql.lastIndexOf('*')
    const useA = await expandStarAtOffset(useSql, firstStar, { dialect: 'sqlserver', defaults: { database: 'master' }, lookup: sf3Lookup })
    const useB = await expandStarAtOffset(useSql, secondStar, { dialect: 'sqlserver', defaults: { database: 'master' }, lookup: sf3Lookup })
    expect(useA.status).toBe('ok')
    expect(useA.replacement).toBe('FromA')
    expect(useB.status).toBe('ok')
    expect(useB.replacement).toBe('FromB')
    // USE follows a complete statement even when no newline separates the tokens.
    for (const prefix of ['SELECT 1 USE B;', 'SELECT 1 AS [USE] USE [B]', 'SELECT 1 USE B']) {
      const script = prefix + ' SELECT * FROM dbo.t'
      expect((await expandStarAtOffset(script, script.indexOf('*'), {
        dialect: 'sqlserver', defaults: { database: 'A' }, lookup: sf3Lookup
      })).replacement).toBe('FromB')
    }
    const quotedUse = "SELECT 'USE B' AS [USE]; SELECT * FROM dbo.t"
    expect((await expandStarAtOffset(quotedUse, quotedUse.indexOf('*'), {
      dialect: 'sqlserver', defaults: { database: 'A' }, lookup: sf3Lookup
    })).replacement).toBe('FromA')

    // SF4: defaultSchema used for 1-part lookup; ambiguous wildcard fails closed with canRefresh=false
    const { lookup: sf4Lookup } = makeTableLookup({
      'AppData.sales.Orders': makeAnswer(['AppData', 'sales', 'Orders'], [sqlCol('SalesOrderId')]),
      'AppData.*.Ambig': makeAnswer(['AppData', '*', 'Ambig'], [sqlCol('Id')], {
        object: { name: 'Ambig', kind: 'table', detailed: true, ambiguous: true }
      })
    })
    const defSchemaSql = 'SELECT * FROM Orders'
    const defSchemaRes = await expandStarAtOffset(defSchemaSql, defSchemaSql.indexOf('*'), {
      dialect: 'sqlserver', defaults: { database: 'AppData', defaultSchema: 'sales' }, lookup: sf4Lookup
    })
    expect(defSchemaRes.status).toBe('ok')
    expect(defSchemaRes.replacement).toBe('SalesOrderId')

    // Adv L7: USE OtherDb must NOT carry home defaultSchema when defaults.database is undefined
    const { lookup: useOtherLookup, requests: useOtherReqs } = makeTableLookup({
      'OtherDb.dbo.Orders': makeAnswer(['OtherDb', 'dbo', 'Orders'], [sqlCol('OtherId')])
    })
    const useOtherSql = 'USE OtherDb\nSELECT * FROM Orders'
    const useOtherRes = await expandStarAtOffset(useOtherSql, useOtherSql.indexOf('*'), {
      dialect: 'sqlserver', defaults: { defaultSchema: 'sales' }, lookup: useOtherLookup
    })
    expect(useOtherRes.status).toBe('ok')
    expect(useOtherRes.replacement).toBe('OtherId')
    expect(useOtherReqs[0].map(r => r.path)).toEqual([['OtherDb', '*', 'Orders']])

    const ambigSql = 'SELECT * FROM Ambig'
    const ambigRes = await expandStarAtOffset(ambigSql, ambigSql.indexOf('*'), {
      dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup: sf4Lookup
    })
    expect(ambigRes.status).toBe('unresolvedSource')
    expect(ambigRes.canRefresh).toBe(false)

    // SF5: superscript/fraction non-decimal digits are bracketed in T-SQL
    expect(quoteSqlIdentifier('area²', 'sqlserver')).toBe('[area²]')
    expect(quoteSqlIdentifier('a½', 'sqlserver')).toBe('[a½]')

    // SF6: bare SQL literals & niladic functions excluded from inferred subquery columns
    const nullSubq = 'SELECT * FROM (SELECT NULL, id FROM dbo.t) s'
    const nullRes = await expandStarAtOffset(nullSubq, nullSubq.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup: sf1Lookup })
    expect(nullRes.status).toBe('unresolvedSource')

    const niladicSubq = 'SELECT * FROM (SELECT CURRENT_DATE, id FROM ds.t) s'
    const niladicRes = await expandStarAtOffset(niladicSubq, niladicSubq.indexOf('*'), { dialect: 'bigquery', defaults: { project: 'my-proj', dataset: 'ds' }, lookup: sf1Lookup })
    expect(niladicRes.status).toBe('unresolvedSource')

    // Nit 1: unindexable sources (#tmp, @t, TVF, VALUES) set canRefresh=false
    for (const unidxSql of [
      'SELECT * FROM #tmp',
      'SELECT * FROM @tblVar',
      'SELECT * FROM dbo.fn_rows(1)',
      'SELECT * FROM (VALUES (1, 2)) v'
    ]) {
      const r = await expandStarAtOffset(unidxSql, unidxSql.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup: sf1Lookup })
      expect(r.status).toBe('unresolvedSource')
      expect(r.canRefresh).toBe(false)
    }

    // SF10: 1,200 nested subqueries never overflow the JS call stack
    const deepNested = `${'SELECT * FROM ('.repeat(1200)}SELECT 1 AS a${') s'.repeat(1200)}`
    expect(() => findStarsInQuery(deepNested, 'sqlserver')).not.toThrow()

    // Perf #2: 2,000 chained CTEs finish in linear time (< 500 ms)
    const ctes: string[] = []
    for (let i = 0; i < 2000; i++) ctes.push(`c${i} AS (SELECT ${i} AS col_${i})`)
    const bigCteSql = `WITH ${ctes.join(', ')} SELECT * FROM c1999`
    const t0 = performance.now()
    const cteStars = findStarsInQuery(bigCteSql, 'sqlserver')
    const elapsed = performance.now() - t0
    expect(cteStars).toHaveLength(1)
    expect(elapsed).toBeLessThan(500)
    const cteExpanded = await expandStarAtOffset(bigCteSql, bigCteSql.lastIndexOf('*'), {
      dialect: 'sqlserver', defaults: { database: 'AppData' }, lookup: sf1Lookup
    })
    expect(cteExpanded.status).toBe('ok')
    expect(cteExpanded.replacement).toBe('col_1999')
  })
})

describe('SqlQuickFixService (Monaco CodeActionProvider)', () => {
  function setupService(overrides: {
    text?: string
    languageId?: 'sql' | 'googlesql'
    queries?: BigQueryStarQueries
    readOnly?: boolean
    connected?: boolean
    providerId?: 'sqlserver' | 'bigquery'
    database?: string
    defaultSchema?: string
    server?: string
    indexStatus?: { state: 'none' | 'building' | 'ready'; stale?: number }
    tables?: Record<string, LanguageLookupAnswer>
    resolveStatement?: (params: ResolveStatementParams) => Promise<{ ok: true; value: ResolveStatementResult } | { ok: false; error: string }>
    formatSql?: (params: FormatSqlParams) => Promise<{ ok: true; value: FormatSqlResult } | { ok: false; error: string }>
    confirmOverCap?: (info: { label: string; columnCount: number; maxColumns: number }) => Promise<boolean>
    maxExpandColumns?: number
    refreshShortcut?: () => string | undefined
    sqlFormatting?: Pick<SqlFormattingService, 'formatRangeDetailed'>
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
      pushUndoStop: editorPushUndoStop,
      getSelections: () => [{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 }],
      setSelections: vi.fn()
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
      ? {
          id: connId,
          generation: 1,
          providerId,
          server: overrides.server ?? (providerId === 'bigquery' ? 'my-proj' : 'localhost'),
          database: overrides.database ?? (providerId === 'bigquery' ? 'sales' : 'AppData'),
          defaultSchema: overrides.defaultSchema,
          status: 'connected' as const
        }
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
      queries: overrides.queries,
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
      refreshShortcut: overrides.refreshShortcut,
      confirmOverCap: overrides.confirmOverCap,
      maxExpandColumns: overrides.maxExpandColumns,
      sqlFormatting: overrides.sqlFormatting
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
    expect(list.actions[0].edit).toBeUndefined()
    expect(list.actions[0].command?.id).toBe(quickFixExpandStarConfirmCommand)
    expect(await service.runExpandStarConfirm(list.actions[0].command!.arguments![0] as never)).toBe('applied')
    expect(model.getValue()).toBe('SELECT OrderId, CustomerId, Total FROM dbo.Orders')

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

  it('M7: allows fresh tables when unrelated units are stale and surfaces stale advisory on lookup miss or disconnect', async () => {
    // Fresh indexed table still expands even when connection-wide status.stale > 0.
    const staleFresh = setupService({ indexStatus: { state: 'ready', stale: 2 } })
    const { token } = makeToken()
    const freshList = await staleFresh.service.provideCodeActions(
      staleFresh.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(freshList.actions[0].title).toBe('Expand SELECT *')
    staleFresh.service.dispose()

    // Missing table on a connection with stale units surfaces the stale advisory with Refresh IntelliSense.
    const staleMiss = setupService({
      text: 'SELECT * FROM dbo.NewTable',
      indexStatus: { state: 'ready', stale: 2 }
    })
    const missList = await staleMiss.service.provideCodeActions(
      staleMiss.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    const expandAction = missList.actions[0]
    expect(expandAction.title).toContain('index stale')
    expect(expandAction.command?.id).toBe(quickFixExpandStarAdvisoryCommand)

    staleMiss.service.runExpandStarAdvisory(expandAction.command!.arguments![0] as never)
    expect(staleMiss.notifications).toHaveLength(1)
    expect(staleMiss.notifications[0].actions?.[0].label).toBe('Refresh Local Cache')
    staleMiss.notifications[0].actions?.[0].run()
    expect(staleMiss.refreshSpy).toHaveBeenCalledWith('doc-1')
    staleMiss.service.dispose()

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

  it.each(['orders', 'sales.orders'])('retires Expand * after a BigQuery execution and withholds unproven %s', async table => {
    let execution = 0, state: QueryState = {}
    const listeners = new Set<() => void>()
    const queries = {
      getSnapshot: () => ({ 'doc-1': state }), executionVersion: () => execution, sessionLocation: () => undefined,
      subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
    }
    const text = `SELECT * FROM ${table}; SET @@dataset_id = 'other'`
    const indexStatus: { state: 'ready' | 'none' } = { state: 'ready' }
    const { service, model, notifications, editorExecuteEdits, api } = setupService({
      text, languageId: 'googlesql', queries, maxExpandColumns: 1, indexStatus,
      tables: { 'my-proj.sales.orders': makeAnswer(['my-proj', 'sales', 'orders'], [bqCol('id'), bqCol('total')]) }
    })
    const offer = async (blocked = false) => {
      const list = await service.provideCodeActions(model as never,
        { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 }, {} as never, makeToken().token as never)
      if (blocked) {
        const args = list.actions.find(a => a.command?.id === quickFixExpandStarAdvisoryCommand)?.command?.arguments?.[0]
        expect(args).toMatchObject({ canRefresh: false, message: expect.stringContaining('project.dataset.table') })
        service.runExpandStarAdvisory(args as never)
        expect(notifications.at(-1)?.actions).toBeUndefined()
      }
      return list.actions.find(item => item.command?.id === quickFixExpandStarConfirmCommand)?.command?.arguments?.[0]
    }
    const first = await offer()
    expect(first).toBeDefined()
    await service.runExpandStarConfirm(first as object)
    expect(notifications[0].actions?.[0].label).toBe('Expand all 2 columns')
    // Executing only SET changes neither the tab's selected dataset nor the editor version.
    execution++
    state = { bigQuerySession: { connectionId: '11111111-1111-4111-8111-111111111111',
      info: { defaultDataset: 'other', tempTables: [], tempTableCount: 0, transaction: 'none' } } }
    for (const fn of listeners) fn()
    notifications[0].actions![0].run()
    expect(editorExecuteEdits).not.toHaveBeenCalled()
    expect(model.getValue()).toBe(text)
    expect(await offer(true)).toBeUndefined()
    indexStatus.state = 'none'
    expect(await offer(true)).toBeUndefined()
    state = {}
    for (const fn of listeners) fn()
    expect(await offer(true)).toBeUndefined()
    expect(api.languageLookup).toHaveBeenCalledOnce()
    service.dispose()
    expect(listeners.size).toBe(0)
  })

  it('keeps explicit BigQuery paths available but retires commands across a session reset', async () => {
    let state: QueryState = { bigQuerySession: { connectionId: '11111111-1111-4111-8111-111111111111',
      info: { defaultProjectSet: true, tempTables: [], tempTableCount: 3, transaction: 'none' } } }
    let changed!: () => void
    const { service, model } = setupService({
      text: 'SELECT * FROM `my-proj.sales.orders`', languageId: 'googlesql',
      queries: { getSnapshot: () => ({ 'doc-1': state }), executionVersion: () => 1, sessionLocation: () => 'US',
        subscribe: fn => { changed = fn; return () => {} } },
      tables: { 'my-proj.sales.orders': makeAnswer(['my-proj', 'sales', 'orders'], [bqCol('id')]) }
    })
    const offer = async () => {
      const list = await service.provideCodeActions(model as never,
        { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 }, {} as never, makeToken().token as never)
      expect(list.actions[0]?.command?.id).toBe(quickFixExpandStarConfirmCommand)
      return list.actions[0].command!.arguments![0] as object
    }
    const pending = await offer()
    const before = state
    state = { ...state, resettingBigQuery: true }
    changed()
    state = before
    changed()
    expect(await service.runExpandStarConfirm(pending)).toBe('stale')
    expect(await service.runExpandStarConfirm(await offer())).toBe('applied')
    service.dispose()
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
    expect(list.actions[0].edit).toBeUndefined()
    expect(list.actions[0].command?.id).toBe(quickFixExpandStarConfirmCommand)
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
    expect(await setup.service.runExpandStarConfirm(list.actions[0].command!.arguments![0] as never)).toBe('stale')
    const fresh = await setup.service.provideCodeActions(setup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 }, {} as never, token as never)
    expect(await setup.service.runExpandStarConfirm(fresh.actions[0].command!.arguments![0] as never)).toBe('applied')
    expect(setup.model.getValue()).toContain('SELECT id, total FROM')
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

  it('C1/H4: gates Qualify/Normalize on target class edits, forwards database + preserve layout, and expands sub-statement selections', async () => {
    const capturedParams: FormatSqlParams[] = []
    const setup = setupService({
      text: 'SELECT OrderId, Total FROM dbo.Orders o',
      database: 'SalesDb',
      resolveStatement: async () => ({
        ok: true,
        value: {
          dialect: 'sqlserver',
          found: true,
          primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 40 },
          preambleRanges: [],
          effectiveSql: 'SELECT OrderId, Total FROM dbo.Orders o',
          lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 }],
          summary: 'Lines 1–1',
          notes: []
        }
      }),
      formatSql: async params => {
        capturedParams.push(params)
        // Simulate a layout-only diff with 0 rewrite/normalize edits -> MUST NOT modify the editor!
        return {
          ok: true,
          value: {
            dialect: 'sqlserver',
            formattedSql: 'SELECT\n    OrderId,\n    Total\nFROM dbo.Orders o',
            changed: true,
            wouldChange: true,
            aborted: false,
            report: {
              verified: true, idempotent: true, changed: true, wouldChange: true, lintOnly: false, aborted: false,
              linesOverWidth: 0, changedTokensByClass: { layout: 4, casing: 0, normalize: 0, rewrite: 0 },
              inactiveRules: [{ rule: 'qualifyColumns', reason: 'requiresMetadata' }],
              conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
            }
          }
        }
      }
    })

    // H4: selecting only `OrderId` (cols 8..15) expands to the full enclosing statement (1..40).
    const subSelection = { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 15 }
    const qualOutcome = await setup.service.runQualifyColumns({ uri: setup.model.uri.toString(), version: 1, range: subSelection })
    expect(qualOutcome).toBe('unchanged')
    expect(setup.model.getValue()).toBe('SELECT OrderId, Total FROM dbo.Orders o')
    expect(setup.notifications.at(-1)?.message).toMatch(/indexed catalog/i)
    expect(capturedParams[0]).toMatchObject({
      database: 'SalesDb',
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 40 },
      enabledClasses: { layout: false, casing: false, normalize: false, rewrite: true },
      options: { qualifyColumns: 'qualify', qualifySingleTableExempt: false },
      behavior: { insertFinalNewline: false, trimTrailingWhitespace: false }
    })

    const normOutcome = await setup.service.runNormalizeAs({ uri: setup.model.uri.toString(), version: 1, range: subSelection })
    expect(normOutcome).toBe('unchanged')
    expect(setup.model.getValue()).toBe('SELECT OrderId, Total FROM dbo.Orders o')
    expect(setup.notifications.at(-1)?.message).toMatch(/already normalized/i)
    expect(capturedParams[1]).toMatchObject({
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 40 },
      enabledClasses: { layout: false, casing: false, normalize: true, rewrite: false },
      options: { tableAliasAs: 'always', colAliasAs: 'always' },
      behavior: { insertFinalNewline: false, trimTrailingWhitespace: false }
    })
    expect(capturedParams[1].database).toBeUndefined()
    setup.service.dispose()

    // R2 L1: selecting leading indentation on an indented statement still expands cleanly to primaryRange.
    const indentedCaptured: FormatSqlParams[] = []
    const indentSetup = setupService({
      text: 'BEGIN\n    SELECT OrderId FROM dbo.Orders o\nEND',
      resolveStatement: async () => ({
        ok: true,
        value: {
          dialect: 'sqlserver',
          found: true,
          primaryRange: { startLine: 2, startColumn: 5, endLine: 2, endColumn: 39 },
          preambleRanges: [],
          effectiveSql: 'SELECT OrderId FROM dbo.Orders o',
          lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1, sourceStartColumn: 5 }],
          summary: 'Lines 2–2',
          notes: []
        }
      }),
      formatSql: async params => {
        indentedCaptured.push(params)
        return {
          ok: true,
          value: {
            dialect: 'sqlserver',
            formattedSql: params.sql,
            changed: false,
            wouldChange: false,
            aborted: false,
            report: {
              verified: true, idempotent: true, changed: false, wouldChange: false, lintOnly: false, aborted: false,
              linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
              inactiveRules: [], conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
            }
          }
        }
      }
    })
    await indentSetup.service.runNormalizeAs({
      uri: indentSetup.model.uri.toString(),
      version: 1,
      range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 19 }
    })
    expect(indentedCaptured[0]?.range).toEqual({ startLine: 2, startColumn: 5, endLine: 2, endColumn: 39 })
    indentSetup.service.dispose()
  })

  it('M5/M6/L1/L3/L4: cleans up modelDisposables, guards async context races & non-query models, omits STRUCT.* advisory, caches star scans, and clears cache on evicted', async () => {
    // M6a: Standalone non-query model (no languageContext, no editable Peek) returns empty actions.
    let langCtxValue: any = undefined
    let connLive = true
    let editorReadOnly = false
    let resolveLookup!: (v: any) => void
    const lookupPromise = new Promise<any>(resolve => { resolveLookup = resolve })
    const standaloneModel = createFakeModel('SELECT * FROM dbo.Orders', 'sql', 'inmemory://standalone/1')
    const editablePeekModel = createFakeModel('SELECT * FROM dbo.Orders', 'sql', 'varia-sql://peek/1')
    registerSqlModel(editablePeekModel, { documentId: 'peek-1', connectionId: '11111111-1111-4111-8111-111111111111', database: 'AppData', editable: true })

    const raceService = new SqlQuickFixService({
      monaco: {
        languages: { registerCodeActionProvider: () => ({ dispose: () => {} }) },
        editor: {
          EditorOption: { readOnly: 94 },
          getEditors: () => [{
            getModel: () => standaloneModel,
            getOption: () => editorReadOnly
          }] as never,
          getModels: () => [standaloneModel, editablePeekModel] as never,
          registerCommand: () => ({ dispose: () => {} })
        }
      } as never,
      api: {
        languageLookup: vi.fn(async () => lookupPromise),
        formatSql: vi.fn()
      } as never,
      documents: {
        get: () => undefined,
        getModel: () => undefined,
        languageContext: (m: any) => (m === standaloneModel ? langCtxValue : undefined)
      },
      connections: {
        get: (id: string) => (connLive && id === '11111111-1111-4111-8111-111111111111'
          ? { id, generation: 1, providerId: 'sqlserver', server: 'localhost', status: 'connected' } as never
          : undefined),
        isLive: () => connLive,
        subscribe: () => () => {}
      }
    })

    const { token } = makeToken()
    // Standalone model with no langCtx -> empty!
    const standaloneRes = await raceService.provideCodeActions(
      standaloneModel as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(standaloneRes.actions).toEqual([])

    // M6b: Async context race: editor flips readOnly mid-lookup -> returns empty actions!
    langCtxValue = { documentId: 'doc-1', provider: 'sqlserver', connectionId: '11111111-1111-4111-8111-111111111111', database: 'AppData', suspended: false }
    const raceCall = raceService.provideCodeActions(
      standaloneModel as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    editorReadOnly = true
    resolveLookup({ ok: true, value: { index: 'ready', answers: [makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('Id')])] } })
    expect((await raceCall).actions).toEqual([])

    // M6c: Editable Peek model works even without documents.languageContext!
    editorReadOnly = false
    const peekRes = await raceService.provideCodeActions(
      editablePeekModel as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(peekRes.actions[0]?.title).toBe('Expand SELECT *')

    // M5: Disposing a tracked model releases its subscription immediately.
    editablePeekModel.disposeForTest()
    unregisterSqlModel(editablePeekModel)
    raceService.dispose()

    // L1: BigQuery STRUCT.* omits Expand quick fix instead of showing misleading "columns not indexed".
    const structSetup = setupService({
      text: 'SELECT address.* FROM sales.orders',
      languageId: 'googlesql',
      providerId: 'bigquery',
      server: 'my-proj',
      database: 'sales',
      tables: {
        'my-proj.sales.orders': makeAnswer(['my-proj', 'sales', 'orders'], [bqCol('id'), bqCol('address', 'STRUCT<city STRING>'), bqCol('address.city')])
      }
    })
    const structList = await structSetup.service.provideCodeActions(
      structSetup.model as never,
      { startLineNumber: 1, startColumn: 10, endLineNumber: 1, endColumn: 10 },
      {} as never,
      token as never
    )
    expect(structList.actions.some(a => a.title.startsWith('Expand'))).toBe(false)
    structSetup.service.dispose()

    // L4a: Disposed service guard in over-cap toast callback does not throw or edit.
    const cols = Array.from({ length: 6 }, (_, i) => sqlCol(`C${i + 1}`))
    const dispSetup = setupService({
      tables: { 'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], cols) },
      maxExpandColumns: 4
    })
    const dispList = await dispSetup.service.provideCodeActions(
      dispSetup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    await dispSetup.service.runExpandStarConfirm(dispList.actions[0].command!.arguments![0] as never)
    dispSetup.service.dispose()
    dispSetup.notifications[0].actions?.[0].run()
    expect(dispSetup.model.getValue()).toBe('SELECT * FROM dbo.Orders')

    // L4b: listenIndexChanged 'evicted' clears sqlQuickFixes cache.
    let listener!: (event: any) => void
    const clearSpy = vi.fn()
    const sub = listenIndexChanged({
      api: { onIndexChanged: cb => { listener = cb; return () => {} } },
      connections: { get: () => ({ id: 'c1', generation: 2, status: 'connected' } as never) },
      completion: { forgetHydrated: vi.fn(), indexInvalidated: vi.fn() },
      sqlLanguage: { indexInvalidated: vi.fn() },
      sqlQuickFixes: { clearConnectionCache: clearSpy },
      search: { rebuildInvalidated: vi.fn(() => false) }
    })
    listener({ connectionId: 'c1', generation: 2, reason: 'evicted', truncated: true, targets: [] })
    expect(clearSpy).toHaveBeenCalledWith('c1')
    sub.dispose()

    // R2 L3: Editable Peek/Job-Step model does NOT attach a documentId to advisory Refresh IntelliSense button.
    const jobStepModel = createFakeModel('SELECT * FROM dbo.Missing', 'sql', 'varia-sql://job-step/1')
    registerSqlModel(jobStepModel, { documentId: 'job-step-1', connectionId: '11111111-1111-4111-8111-111111111111', database: 'AppData', editable: true })
    const jobStepToasts: any[] = []
    const jobStepService = new SqlQuickFixService({
      monaco: {
        languages: { registerCodeActionProvider: () => ({ dispose: () => {} }) },
        editor: {
          EditorOption: { readOnly: 94 },
          getEditors: () => [],
          getModels: () => [jobStepModel] as never,
          registerCommand: () => ({ dispose: () => {} })
        }
      } as never,
      api: {
        languageLookup: vi.fn(async () => ({ ok: true as const, value: { index: 'ready' as const, answers: [{ state: 'absent' as const, path: ['AppData', 'dbo', 'Missing'], items: [], truncated: false }] } }))
      } as never,
      documents: { get: () => undefined, getModel: () => undefined, languageContext: () => undefined },
      connections: {
        get: (id: string) => ({ id, generation: 1, providerId: 'sqlserver', server: 'localhost', status: 'connected' } as never),
        isLive: () => true,
        subscribe: () => () => {}
      },
      notify: t => jobStepToasts.push(t),
      refreshIntelliSense: vi.fn(async () => true)
    })
    const jobList = await jobStepService.provideCodeActions(
      jobStepModel as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    jobStepService.runExpandStarAdvisory(jobList.actions[0].command!.arguments![0] as never)
    expect(jobStepToasts[0]?.actions).toBeUndefined()
    unregisterSqlModel(jobStepModel)
    jobStepService.dispose()

    // R2 L4: Truncated column list surfaces dedicated `(column list truncated)` title without rewriting to `indexStale`.
    const truncSetup = setupService({
      indexStatus: { state: 'ready', stale: 3 },
      tables: {
        'AppData.dbo.Orders': makeAnswer(['AppData', 'dbo', 'Orders'], [sqlCol('Id')], {
          object: { name: 'Orders', kind: 'table', detailed: true, columnsCut: true }
        })
      }
    })
    const truncList = await truncSetup.service.provideCodeActions(
      truncSetup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      {} as never,
      token as never
    )
    expect(truncList.actions[0].title).toBe('Expand SELECT * (column list truncated)')
    truncSetup.service.dispose()
  })

  it('PR1001 MF4: Auto trigger returns 0 actions off-star, only quickfix on star, and Invoke gates Qualify on live indexed connection', async () => {
    const { token } = makeToken()

    // Auto trigger (trigger=2) on SELECT 1 returns ZERO actions (no lightbulb spam!)
    const autoOffStar = setupService({ text: 'SELECT 1' })
    const autoList1 = await autoOffStar.service.provideCodeActions(
      autoOffStar.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 8 },
      { trigger: 2 } as never,
      token as never
    )
    expect(autoList1.actions).toHaveLength(0)
    autoOffStar.service.dispose()

    // Auto trigger on SELECT * returns ONLY Expand SELECT * as quickfix
    const autoOnStar = setupService({ text: 'SELECT * FROM dbo.Orders' })
    const autoList2 = await autoOnStar.service.provideCodeActions(
      autoOnStar.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      { trigger: 2 } as never,
      token as never
    )
    expect(autoList2.actions).toHaveLength(1)
    expect(autoList2.actions[0].title).toBe('Expand SELECT *')
    expect(autoList2.actions[0].kind).toBe('quickfix')
    autoOnStar.service.dispose()

    // Invoke trigger (trigger=1) on disconnected SELECT 1 omits Qualify Unqualified Columns
    const discInvoke = setupService({ text: 'SELECT 1', connected: false })
    const discList = await discInvoke.service.provideCodeActions(
      discInvoke.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 8 },
      { trigger: 1 } as never,
      token as never
    )
    expect(discList.actions.map(a => a.title)).toEqual([
      'Normalize AS Aliases',
      'Format Statement at Caret'
    ])
    expect(discList.actions.every(a => a.kind === 'refactor.rewrite')).toBe(true)
    discInvoke.service.dispose()

    // Invoke trigger when index state is 'none' also omits Qualify
    const noIdxInvoke = setupService({ text: 'SELECT 1', indexStatus: { state: 'none' } })
    const noIdxList = await noIdxInvoke.service.provideCodeActions(
      noIdxInvoke.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 8 },
      { trigger: 1 } as never,
      token as never
    )
    expect(noIdxList.actions.map(a => a.title)).toEqual([
      'Normalize AS Aliases',
      'Format Statement at Caret'
    ])
    noIdxInvoke.service.dispose()
  })

  it('PR1001 MF5: sends mode=format, never rewrites whole document when resolveStatement returns found=false or rejects', async () => {
    const seenResolve: ResolveStatementParams[] = []
    const formatSpy = vi.fn()

    // 1. Impure DECLARE + two SELECTs -> resolveStatement called with mode='format', formats ONLY line 2
    const impureSql = [
      'DECLARE @x INT = (SELECT COUNT(*) FROM dbo.Orders);',
      'SELECT @x, a FROM dbo.Orders o;',
      'SELECT 2;'
    ].join('\n')
    const impureSetup = setupService({
      text: impureSql,
      resolveStatement: async params => {
        seenResolve.push(params)
        return {
          ok: true,
          value: {
            dialect: 'sqlserver',
            found: true,
            primaryRange: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 32 },
            preambleRanges: [],
            effectiveSql: 'SELECT @x, a FROM dbo.Orders o;',
            lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }],
            summary: 'Lines 2–2',
            notes: []
          }
        }
      },
      formatSql: async params => {
        formatSpy(params)
        return {
          ok: true,
          value: {
            dialect: 'sqlserver',
            formattedSql: impureSql.replace('FROM dbo.Orders o;', 'FROM dbo.Orders AS o;'),
            changed: true,
            wouldChange: true,
            aborted: false,
            report: {
              verified: true, idempotent: true, changed: true, wouldChange: true, lintOnly: false, aborted: false,
              linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 1, rewrite: 0 },
              inactiveRules: [], conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
            }
          }
        }
      }
    })
    const normRes = await impureSetup.service.runNormalizeAs({
      uri: impureSetup.model.uri.toString(),
      version: 1,
      range: { startLineNumber: 2, startColumn: 8, endLineNumber: 2, endColumn: 8 }
    })
    expect(normRes).toBe('applied')
    expect(seenResolve[0]?.mode).toBe('format')
    expect(formatSpy).toHaveBeenCalledWith(expect.objectContaining({
      range: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 32 }
    }))
    expect(impureSetup.model.getValue().split('\n')[2]).toBe('SELECT 2;')
    impureSetup.service.dispose()

    // 2. found=false with empty selection -> toasts 'No statement at the caret.' and NEVER calls formatSql
    const noStmtFormat = vi.fn()
    const noStmtSetup = setupService({
      text: '-- comment only\nSELECT 1;',
      resolveStatement: async () => ({
        ok: true,
        value: {
          dialect: 'sqlserver',
          found: false,
          preambleRanges: [],
          effectiveSql: '',
          lineMap: [],
          summary: '',
          notes: []
        }
      }),
      formatSql: noStmtFormat as never
    })
    const emptyCaret = { startLineNumber: 1, startColumn: 3, endLineNumber: 1, endColumn: 3 }
    expect(await noStmtSetup.service.runNormalizeAs({ uri: noStmtSetup.model.uri.toString(), version: 1, range: emptyCaret })).toBe('unchanged')
    expect(noStmtFormat).not.toHaveBeenCalled()
    expect(noStmtSetup.notifications.at(-1)?.message).toBe('No statement at the caret.')

    expect(await noStmtSetup.service.runQualifyColumns({ uri: noStmtSetup.model.uri.toString(), version: 1, range: emptyCaret })).toBe('unchanged')
    expect(noStmtFormat).not.toHaveBeenCalled()
    noStmtSetup.service.dispose()

    // 3. Rejected resolveStatement promise with empty selection -> NEVER falls back to whole-document formatSql
    const rejFormat = vi.fn()
    const rejSetup = setupService({
      text: 'SELECT 1;\nSELECT 2;',
      resolveStatement: async () => { throw new Error('transport closed') },
      formatSql: rejFormat as never
    })
    expect(await rejSetup.service.runNormalizeAs({ uri: rejSetup.model.uri.toString(), version: 1, range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 } })).toBe('unchanged')
    expect(rejFormat).not.toHaveBeenCalled()
    rejSetup.service.dispose()
  })

  it('PR1001 MF6: computeMinimalTextEdit never splits surrogate pairs or CRLF', () => {
    const emojiOrig = 'SELECT [🍕] FROM dbo.T AS [🍔]'
    const emojiNext = 'SELECT [🍕] FROM dbo.T [🍔]'
    const emojiModel = createFakeModel(emojiOrig)
    const emojiEdit = computeMinimalTextEdit(emojiModel as never, emojiOrig, emojiNext)!
    emojiModel.pushEditOperations([], [emojiEdit])
    expect(emojiModel.getValue()).toBe(emojiNext)

    const cjkOrig = 'SELECT 𠀀 FROM dbo.T 𠀁'
    const cjkNext = 'SELECT 𠀀 FROM dbo.T AS 𠀁'
    const cjkModel = createFakeModel(cjkOrig)
    const cjkEdit = computeMinimalTextEdit(cjkModel as never, cjkOrig, cjkNext)!
    cjkModel.pushEditOperations([], [cjkEdit])
    expect(cjkModel.getValue()).toBe(cjkNext)

    // Adjacent emoji change sharing high surrogate 0xD83C (🍕 = D83C DF55 vs 🍔 = D83C DF54)
    const sharedHiOrig = 'SELECT [🍕]'
    const sharedHiNext = 'SELECT [🍔]'
    const sharedHiModel = createFakeModel(sharedHiOrig)
    const sharedHiEdit = computeMinimalTextEdit(sharedHiModel as never, sharedHiOrig, sharedHiNext)!
    expect(sharedHiEdit.text).toBe('🍔')
    sharedHiModel.pushEditOperations([], [sharedHiEdit])
    expect(sharedHiModel.getValue()).toBe(sharedHiNext)
  })

  it('PR1001 SF10/Nit1/Nit2/Perf1/Perf4: 1200-deep subqueries safe, unindexable advisory omits Refresh, live shortcut shown, 250K Auto does 0 getValue() calls, 300K Format Statement works', async () => {
    const { token } = makeToken()

    // Nit 1 & Nit 2: #tmp advisory omits Refresh action; missing table advisory includes live shortcut
    const tmpSetup = setupService({ text: 'SELECT * FROM #tmp' })
    const tmpList = await tmpSetup.service.provideCodeActions(
      tmpSetup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      { trigger: 1 } as never,
      token as never
    )
    tmpSetup.service.runExpandStarAdvisory(tmpList.actions[0].command!.arguments![0] as never)
    expect(tmpSetup.notifications[0]?.actions).toBeUndefined()
    tmpSetup.service.dispose()

    const missSetup = setupService({
      text: 'SELECT * FROM dbo.NotIndexed',
      refreshShortcut: () => 'Ctrl+Alt+R'
    })
    const missList = await missSetup.service.provideCodeActions(
      missSetup.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      { trigger: 1 } as never,
      token as never
    )
    missSetup.service.runExpandStarAdvisory(missList.actions[0].command!.arguments![0] as never)
    expect(missSetup.notifications[0]?.actions?.[0].label).toBe('Refresh Local Cache (Ctrl+Alt+R)')
    missSetup.service.dispose()

    // Perf #1 & #4: 250K-char Auto trigger off-star does ZERO getValue() calls and runs in < 50 ms
    const filler = Array.from({ length: 4998 }, (_, i) => `SELECT ${i} AS col_${i} FROM dbo.Orders;`).join('\n')
    const bigDoc = `SELECT * FROM dbo.Orders;\n${filler}\nSELECT 1;`
    expect(bigDoc.length).toBeGreaterThanOrEqual(200_000)
    const perfSetup = setupService({ text: bigDoc })
    const lastLine = perfSetup.model.getLineCount()
    perfSetup.model.resetGetValueCalls()
    const t0 = performance.now()
    const perfAuto = await perfSetup.service.provideCodeActions(
      perfSetup.model as never,
      { startLineNumber: lastLine, startColumn: 8, endLineNumber: lastLine, endColumn: 8 },
      { trigger: 2 } as never,
      token as never
    )
    const elapsed = performance.now() - t0
    expect(perfAuto.actions).toHaveLength(0)
    expect(perfSetup.model.getValueCalls).toBe(0)
    expect(elapsed).toBeLessThan(50)
    perfSetup.service.dispose()

    // Perf #1: >250K-char document (300K) still offers Format Statement on Invoke trigger
    const big300k = `${'SELECT 1;\n'.repeat(30_000)}SELECT 2;`
    expect(big300k.length).toBeGreaterThan(250_000)
    const big300kSetup = setupService({ text: big300k })
    const big300kList = await big300kSetup.service.provideCodeActions(
      big300kSetup.model as never,
      { startLineNumber: 30_001, startColumn: 5, endLineNumber: 30_001, endColumn: 5 },
      { trigger: 1 } as never,
      token as never
    )
    expect(big300kList.actions.map(a => a.title)).toContain('Format Statement at Caret')
    big300kSetup.service.dispose()

    // Adv L6: multi-line CASE ... END AS flag, col2, * still finds `*` on Auto trigger,
    // and moving the caret across a cached version on `/* comment */` / `a * b` does 0 extra getValue() calls!
    const caseEndSql = [
      'SELECT',
      '  CASE WHEN 1 = 1 THEN 1',
      '  END AS flag,',
      '  OrderId,',
      '  *',
      'FROM dbo.Orders'
    ].join('\n')
    const caseSetup = setupService({ text: caseEndSql })
    const caseAuto = await caseSetup.service.provideCodeActions(
      caseSetup.model as never,
      { startLineNumber: 5, startColumn: 3, endLineNumber: 5, endColumn: 4 },
      { trigger: 2 } as never,
      token as never
    )
    expect(caseAuto.actions.map(a => a.title)).toEqual(['Expand SELECT *'])
    // Also caret on `OrderId` line (line 4, after `END AS flag,`) still finds `*` on line 5!
    const caseAutoCol = await caseSetup.service.provideCodeActions(
      caseSetup.model as never,
      { startLineNumber: 4, startColumn: 5, endLineNumber: 4, endColumn: 5 },
      { trigger: 2 } as never,
      token as never
    )
    expect(caseAutoCol.actions.map(a => a.title)).toEqual(['Expand SELECT *'])
    caseSetup.service.dispose()

    const starCommentSetup = setupService({ text: 'SELECT 1 /* note */ + a * b FROM dbo.Orders' })
    await starCommentSetup.service.provideCodeActions(
      starCommentSetup.model as never,
      { startLineNumber: 1, startColumn: 12, endLineNumber: 1, endColumn: 12 },
      { trigger: 2 } as never,
      token as never
    )
    starCommentSetup.model.resetGetValueCalls()
    const cachedAuto = await starCommentSetup.service.provideCodeActions(
      starCommentSetup.model as never,
      { startLineNumber: 1, startColumn: 25, endLineNumber: 1, endColumn: 25 },
      { trigger: 2 } as never,
      token as never
    )
    expect(cachedAuto.actions).toHaveLength(0)
    expect(starCommentSetup.model.getValueCalls).toBe(0)
    starCommentSetup.service.dispose()

    // Adv R3 M2: single-line `SELECT * FROM dbo.Orders|` keeps offering `Expand SELECT *` on warm starCache
    const warmLineSetup = setupService({ text: 'SELECT * FROM dbo.Orders' })
    const coldHit = await warmLineSetup.service.provideCodeActions(
      warmLineSetup.model as never,
      { startLineNumber: 1, startColumn: 25, endLineNumber: 1, endColumn: 25 },
      { trigger: 2 } as never,
      token as never
    )
    expect(coldHit.actions.map(a => a.title)).toEqual(['Expand SELECT *'])
    const warmHit = await warmLineSetup.service.provideCodeActions(
      warmLineSetup.model as never,
      { startLineNumber: 1, startColumn: 25, endLineNumber: 1, endColumn: 25 },
      { trigger: 2 } as never,
      token as never
    )
    expect(warmHit.actions.map(a => a.title)).toEqual(['Expand SELECT *'])
    warmLineSetup.service.dispose()
  })

  it('PR1001 R2 MF1: fails closed on PIVOT/UNPIVOT after JOIN ... ON or CROSS JOIN (both * and o.*)', async () => {
    const { lookup } = makeTableLookup({
      'AppDb.dbo.orders': makeAnswer(['AppDb', 'dbo', 'orders'], [sqlCol('id'), sqlCol('customer'), sqlCol('region'), sqlCol('amount')]),
      'AppDb.dbo.cs': makeAnswer(['AppDb', 'dbo', 'cs'], [sqlCol('cid'), sqlCol('cname')])
    })

    const joinPivotSql = 'SELECT * FROM orders o JOIN cs c ON o.customer = c.cid PIVOT (SUM(amount) FOR region IN ([E],[W])) p'
    const joinPivotRes = await expandStarAtOffset(joinPivotSql, joinPivotSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppDb', defaultSchema: 'dbo' },
      lookup,
      indexState: 'ready'
    })
    expect(joinPivotRes.status).toBe('unresolvedSource')
    expect(joinPivotRes.canRefresh).toBe(false)

    const joinUnpivotSql = 'SELECT * FROM orders o JOIN cs c ON o.customer = c.cid UNPIVOT (val FOR metric IN (amount, cid)) u'
    const joinUnpivotRes = await expandStarAtOffset(joinUnpivotSql, joinUnpivotSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppDb', defaultSchema: 'dbo' },
      lookup,
      indexState: 'ready'
    })
    expect(joinUnpivotRes.status).toBe('unresolvedSource')
    expect(joinUnpivotRes.canRefresh).toBe(false)

    const crossPivotQualSql = 'SELECT o.* FROM orders o CROSS JOIN cs c PIVOT (SUM(amount) FOR region IN ([E],[W])) p'
    const crossPivotQualRes = await expandStarAtOffset(crossPivotQualSql, crossPivotQualSql.indexOf('o.*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppDb', defaultSchema: 'dbo' },
      lookup,
      indexState: 'ready'
    })
    expect(crossPivotQualRes.status).toBe('unresolvedSource')
    expect(crossPivotQualRes.canRefresh).toBe(false)

    const joinPivotQualSql = 'SELECT o.* FROM orders o JOIN cs c ON o.customer = c.cid PIVOT (SUM(amount) FOR region IN ([E],[W])) p'
    const joinPivotQualRes = await expandStarAtOffset(joinPivotQualSql, joinPivotQualSql.indexOf('o.*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppDb', defaultSchema: 'dbo' },
      lookup,
      indexState: 'ready'
    })
    expect(joinPivotQualRes.status).toBe('unresolvedSource')
    expect(joinPivotQualRes.canRefresh).toBe(false)

    // Audit Low: TABLESAMPLE followed by PIVOT must NOT swallow PIVOT
    const samplePivotSql = 'SELECT * FROM orders TABLESAMPLE SYSTEM (10 PERCENT) PIVOT (SUM(amount) FOR region IN ([E],[W])) p'
    const samplePivotRes = await expandStarAtOffset(samplePivotSql, samplePivotSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppDb', defaultSchema: 'dbo' },
      lookup,
      indexState: 'ready'
    })
    expect(samplePivotRes.status).toBe('unresolvedSource')
    expect(samplePivotRes.canRefresh).toBe(false)
  })

  it('PR1001 R2 MF2: bounds nested CTE cross-join expansion width (w=16) in < 50 ms and never attaches over-limit replacement', async () => {
    const cols1000 = Array.from({ length: 1000 }, (_, i) => sqlCol(`c${i}`))
    const { lookup } = makeTableLookup({
      'AppData.dbo.t': makeAnswer(['AppData', 'dbo', 't'], cols1000)
    })
    const makeAliases = (prev: string, w: number) => Array.from({ length: w }, (_, i) => `${prev} a${i}`).join(', ')
    const w16Sql = [
      'WITH k1 AS (SELECT * FROM dbo.t),',
      `k2 AS (SELECT * FROM ${makeAliases('k1', 16)}),`,
      `k3 AS (SELECT * FROM ${makeAliases('k2', 16)}),`,
      `k4 AS (SELECT * FROM ${makeAliases('k3', 16)})`,
      'SELECT * FROM k4'
    ].join('\n')

    const t0 = performance.now()
    const res = await expandStarAtOffset(w16Sql, w16Sql.lastIndexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData', defaultSchema: 'dbo' },
      lookup,
      indexState: 'ready'
    })
    const elapsed = performance.now() - t0
    expect(res.status).toBe('capExceeded')
    expect(res.budgetExceeded).toBe(true)
    expect(res.replacement).toBeUndefined()
    expect(res.columns).toBeUndefined()
    expect(res.canRefresh).toBe(false)
    expect(elapsed).toBeLessThan(50)

    // Through SqlQuickFixService on Auto trigger: must return bounded advisory with NO replacement string in args
    const { token } = makeToken()
    const setup = setupService({
      text: w16Sql,
      tables: {
        'AppData.dbo.t': makeAnswer(['AppData', 'dbo', 't'], cols1000)
      }
    })
    const lastLine = setup.model.getLineCount()
    const t1 = performance.now()
    const list = await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: lastLine, startColumn: 8, endLineNumber: lastLine, endColumn: 9 },
      { trigger: 2 } as never,
      token as never
    )
    const providerElapsed = performance.now() - t1
    expect(providerElapsed).toBeLessThan(50)
    expect(list.actions).toHaveLength(1)
    expect(list.actions[0].command?.id).toBe(quickFixExpandStarAdvisoryCommand)
    expect(JSON.stringify(list.actions[0].command?.arguments)).not.toContain('c999')
    setup.service.dispose()

    // Audit Medium: repeated catalog table joins with BigQuery `SELECT * EXCEPT (x)` still enforce workColumns budget in < 50 ms
    const bqCols1000 = Array.from({ length: 1000 }, (_, i) => bqCol(`c${i}`))
    const { lookup: bqRepeatLookup } = makeTableLookup({
      'proj.ds.t': makeAnswer(['proj', 'ds', 't'], bqCols1000)
    })
    const repeatedJoins = Array.from({ length: 30 }, (_, i) => `ds.t a${i}`).join(', ')
    const exceptRepeatSql = `SELECT * EXCEPT (c0) FROM ${repeatedJoins}`
    const t2 = performance.now()
    const exceptRepeatRes = await expandStarAtOffset(exceptRepeatSql, exceptRepeatSql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'proj', dataset: 'ds' },
      lookup: bqRepeatLookup,
      indexState: 'ready'
    })
    const exceptElapsed = performance.now() - t2
    expect(exceptRepeatRes.status).toBe('capExceeded')
    expect(exceptRepeatRes.budgetExceeded).toBe(true)
    expect(exceptRepeatRes.replacement).toBeUndefined()
    expect(exceptElapsed).toBeLessThan(50)
  })

  it('PR1001 R2 MF3: fails closed when BigQuery JOIN ... USING is followed by an ON-join exposing the same key', async () => {
    const { lookup } = makeTableLookup({
      'proj.ds.a': makeAnswer(['proj', 'ds', 'a'], [bqCol('id'), bqCol('x')]),
      'proj.ds.b': makeAnswer(['proj', 'ds', 'b'], [bqCol('id'), bqCol('y')]),
      'proj.ds.c': makeAnswer(['proj', 'ds', 'c'], [bqCol('id'), bqCol('z')]),
      'proj.ds.d': makeAnswer(['proj', 'ds', 'd'], [bqCol('other_id'), bqCol('w')])
    })

    const collidingSql = 'SELECT * FROM ds.a JOIN ds.b USING (id) JOIN ds.c ON c.id = a.id'
    const collidingRes = await expandStarAtOffset(collidingSql, collidingSql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'proj', dataset: 'ds' },
      lookup,
      indexState: 'ready'
    })
    expect(collidingRes.status).toBe('unresolvedSource')
    expect(collidingRes.canRefresh).toBe(false)

    // Case-insensitive collision (ID vs id)
    const { lookup: ciLookup } = makeTableLookup({
      'proj.ds.a': makeAnswer(['proj', 'ds', 'a'], [bqCol('id'), bqCol('x')]),
      'proj.ds.b': makeAnswer(['proj', 'ds', 'b'], [bqCol('id'), bqCol('y')]),
      'proj.ds.c': makeAnswer(['proj', 'ds', 'c'], [bqCol('ID'), bqCol('z')])
    })
    const ciRes = await expandStarAtOffset(collidingSql, collidingSql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'proj', dataset: 'ds' },
      lookup: ciLookup,
      indexState: 'ready'
    })
    expect(ciRes.status).toBe('unresolvedSource')
    expect(ciRes.canRefresh).toBe(false)

    // Non-colliding ON-join after USING still expands cleanly
    const cleanSql = 'SELECT * FROM ds.a JOIN ds.b USING (id) JOIN ds.d ON d.other_id = a.id'
    const cleanRes = await expandStarAtOffset(cleanSql, cleanSql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'proj', dataset: 'ds' },
      lookup,
      indexState: 'ready'
    })
    expect(cleanRes.status).toBe('ok')
    expect(cleanRes.replacement).toBe('id, a.x, b.y, d.other_id, d.w')
  })

  it('PR1001 R2 SF1: widens partial cross-statement selection and never shows false already-normalized toasts on backend skip', async () => {
    // 1. Mid-statement selection (1,1)-(2,15) resolves BOTH start and end and widens to full covering statements
    const twoStmtSql = 'SELECT 1;\nSELECT name FROM dbo.Orders o;'
    const seenRanges: unknown[] = []
    const widenSetup = setupService({
      text: twoStmtSql,
      resolveStatement: async params => {
        if (params.line === 1) {
          return {
            ok: true,
            value: {
              dialect: 'sqlserver', found: true,
              primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 10 },
              preambleRanges: [], effectiveSql: '', lineMap: [], summary: '', notes: []
            }
          }
        }
        return {
          ok: true,
          value: {
            dialect: 'sqlserver', found: true,
            primaryRange: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 31 },
            preambleRanges: [], effectiveSql: '', lineMap: [], summary: '', notes: []
          }
        }
      },
      formatSql: async params => {
        seenRanges.push(params.range)
        return {
          ok: true,
          value: {
            dialect: 'sqlserver',
            formattedSql: 'SELECT 1;\nSELECT name FROM dbo.Orders AS o;',
            changed: true, wouldChange: true, aborted: false,
            report: {
              verified: true, idempotent: true, changed: true, wouldChange: true, lintOnly: false, aborted: false,
              linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 1, rewrite: 0 },
              inactiveRules: [], conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
            }
          }
        }
      }
    })
    const widenOutcome = await widenSetup.service.runNormalizeAs({
      uri: widenSetup.model.uri.toString(),
      version: 1,
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 15 }
    })
    expect(widenOutcome).toBe('applied')
    expect(seenRanges[0]).toEqual({ startLine: 1, startColumn: 1, endLine: 2, endColumn: 31 })
    widenSetup.service.dispose()

    // 2. Backend reports skippedSpans parseError -> toasts 'Fix the syntax error in this batch first.' (not 'already normalized')
    const parseErrSetup = setupService({
      text: 'SELECT a b FROM t x;\nSELEC oops FROM;\nSELECT c d FROM u y;',
      resolveStatement: async () => ({
        ok: true,
        value: {
          dialect: 'sqlserver', found: true,
          primaryRange: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 21 },
          preambleRanges: [], effectiveSql: '', lineMap: [], summary: '', notes: []
        }
      }),
      formatSql: async () => ({
        ok: true,
        value: {
          dialect: 'sqlserver',
          formattedSql: 'SELECT a b FROM t x;\nSELEC oops FROM;\nSELECT c d FROM u y;',
          changed: false, wouldChange: false, aborted: false,
          report: {
            verified: true, idempotent: true, changed: false, wouldChange: false, lintOnly: false, aborted: false,
            linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
            inactiveRules: [], conflicts: [],
            skippedSpans: [{ kind: 'parseError', startLine: 2, endLine: 2, reason: 'Syntax error' }],
            ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
          }
        }
      })
    })
    const caretLine3 = { startLineNumber: 3, startColumn: 5, endLineNumber: 3, endColumn: 5 }
    expect(await parseErrSetup.service.runNormalizeAs({ uri: parseErrSetup.model.uri.toString(), version: 1, range: caretLine3 })).toBe('unchanged')
    expect(parseErrSetup.notifications.at(-1)?.message).toBe('Fix the syntax error in this batch first.')
    expect(await parseErrSetup.service.runQualifyColumns({ uri: parseErrSetup.model.uri.toString(), version: 1, range: caretLine3 })).toBe('unchanged')
    expect(parseErrSetup.notifications.at(-1)?.message).toBe('Fix the syntax error in this batch first.')
    expect(await parseErrSetup.service.runFormatStatement({ uri: parseErrSetup.model.uri.toString(), version: 1, line: 3, column: 5 })).toBe('unchanged')
    expect(parseErrSetup.notifications.at(-1)?.message).toBe('Fix the syntax error in this batch first.')
    parseErrSetup.service.dispose()

    // 3. Backend reports partialStatementRange conflict -> toasts 'Select complete statements.' (not 'No unqualified columns')
    const partialNoResolve = setupService({
      text: 'SELECT a b FROM t x;',
      resolveStatement: async () => ({
        ok: true,
        value: { dialect: 'sqlserver', found: false, preambleRanges: [], effectiveSql: '', lineMap: [], summary: '', notes: [] }
      }),
      formatSql: async () => ({
        ok: true,
        value: {
          dialect: 'sqlserver',
          formattedSql: 'SELECT a b FROM t x;',
          changed: false, wouldChange: false, aborted: false,
          report: {
            verified: true, idempotent: true, changed: false, wouldChange: false, lintOnly: false, aborted: false,
            linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
            inactiveRules: [],
            conflicts: [{ rule: 'partialStatementRange', message: 'Selection does not cover complete statements.' }],
            skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
          }
        }
      })
    })
    expect(await partialNoResolve.service.runQualifyColumns({
      uri: partialNoResolve.model.uri.toString(),
      version: 1,
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 12 }
    })).toBe('unchanged')
    expect(partialNoResolve.notifications.at(-1)?.message).toBe('Select complete statements.')
    partialNoResolve.service.dispose()

    // 4. Audit Low: Multi-statement selection ending on a trailing comment line falls back to raw selection when starting at a complete statement start
    const trailingCommentSql = 'SELECT a b FROM dbo.T x;\nSELECT c d FROM dbo.U y;\n-- trailing comment'
    const seenTrailingRanges: unknown[] = []
    const trailingCommentSetup = setupService({
      text: trailingCommentSql,
      resolveStatement: async params => {
        if (params.line === 1) {
          return {
            ok: true,
            value: {
              dialect: 'sqlserver', found: true,
              primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 25 },
              preambleRanges: [], effectiveSql: '', lineMap: [], summary: '', notes: []
            }
          }
        }
        return {
          ok: true,
          value: { dialect: 'sqlserver', found: false, preambleRanges: [], effectiveSql: '', lineMap: [], summary: '', notes: ['No statement at the caret.'] }
        }
      },
      formatSql: async params => {
        seenTrailingRanges.push(params.range)
        return {
          ok: true,
          value: {
            dialect: 'sqlserver',
            formattedSql: 'SELECT a AS b FROM dbo.T AS x;\nSELECT c AS d FROM dbo.U AS y;\n-- trailing comment',
            changed: true, wouldChange: true, aborted: false,
            report: {
              verified: true, idempotent: true, changed: true, wouldChange: true, lintOnly: false, aborted: false,
              linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 4, rewrite: 0 },
              inactiveRules: [], conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
            }
          }
        }
      }
    })
    const trailingOutcome = await trailingCommentSetup.service.runNormalizeAs({
      uri: trailingCommentSetup.model.uri.toString(),
      version: 1,
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 3, endColumn: 20 }
    })
    expect(trailingOutcome).toBe('applied')
    expect(seenTrailingRanges[0]).toEqual({ startLine: 1, startColumn: 1, endLine: 3, endColumn: 20 })
    trailingCommentSetup.service.dispose()
  })

  it('PR1001 R2 SF8 & EXISTS nit: token-aware Auto pre-check skips COUNT(*), a * b, comments/strings with 0 getValue() at 250K after edit, and EXISTS (SELECT *) is not preferred', async () => {
    expect(lineMayHaveWildcardStar('SELECT COUNT(*) FROM dbo.Orders', 'sqlserver')).toBe(false)
    expect(lineMayHaveWildcardStar('SELECT COUNT( * ) FROM dbo.Orders', 'sqlserver')).toBe(false)
    expect(lineMayHaveWildcardStar('SELECT a * b FROM dbo.Orders', 'sqlserver')).toBe(false)
    expect(lineMayHaveWildcardStar('SELECT (a + b) * 2 FROM dbo.Orders', 'sqlserver')).toBe(false)
    expect(lineMayHaveWildcardStar('SELECT /* * */ a FROM dbo.Orders', 'sqlserver')).toBe(false)
    expect(lineMayHaveWildcardStar('SELECT a FROM dbo.Orders -- *', 'sqlserver')).toBe(false)
    expect(lineMayHaveWildcardStar('SELECT a FROM ds.orders # *', 'bigquery')).toBe(false)
    expect(lineMayHaveWildcardStar("SELECT '*' FROM dbo.Orders", 'sqlserver')).toBe(false)
    expect(lineMayHaveWildcardStar(' * bullet in block comment', 'sqlserver')).toBe(false)

    expect(lineMayHaveWildcardStar('SELECT * FROM dbo.Orders', 'sqlserver')).toBe(true)
    expect(lineMayHaveWildcardStar('SELECT DISTINCT * FROM dbo.Orders', 'sqlserver')).toBe(true)
    expect(lineMayHaveWildcardStar('SELECT TOP 10 * FROM dbo.Orders', 'sqlserver')).toBe(true)
    expect(lineMayHaveWildcardStar('SELECT TOP (10) * FROM dbo.Orders', 'sqlserver')).toBe(true)
    expect(lineMayHaveWildcardStar('SELECT o.* FROM dbo.Orders o', 'sqlserver')).toBe(true)
    expect(lineMayHaveWildcardStar('SELECT a, * FROM dbo.Orders', 'sqlserver')).toBe(true)
    expect(lineMayHaveWildcardStar('  *', 'sqlserver')).toBe(true)
    // Audit Low: closing `*/` from earlier-line block comment resets prev so following `*` is recognized
    expect(lineMayHaveWildcardStar('*/ * FROM dbo.Orders', 'sqlserver')).toBe(true)

    // 250K timing & 0-getValue guard with caret on COUNT(*) line AND an edit between Auto calls!
    const { token } = makeToken()
    const filler = Array.from({ length: 4990 }, (_, i) => `SELECT ${i} AS col_${i} FROM dbo.Orders;`).join('\n')
    const doc250k = `SELECT * FROM dbo.Orders;\n${filler}\nSELECT COUNT(*) AS cnt, price * qty /* * */ FROM dbo.Orders;`
    expect(doc250k.length).toBeGreaterThanOrEqual(200_000)
    expect(doc250k.length).toBeLessThanOrEqual(250_000)
    const setup = setupService({ text: doc250k })
    const countLine = setup.model.getLineCount()

    setup.model.resetGetValueCalls()
    const t0 = performance.now()
    const firstAuto = await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: countLine, startColumn: 15, endLineNumber: countLine, endColumn: 15 },
      { trigger: 2 } as never,
      token as never
    )
    const dt0 = performance.now() - t0
    expect(firstAuto.actions).toHaveLength(0)
    expect(setup.model.getValueCalls).toBe(0)
    expect(dt0).toBeLessThan(20)

    // Simulate an edit on the COUNT(*) line so any version cache would miss
    setup.model.pushEditOperations([], [{
      range: { startLineNumber: countLine, startColumn: 1, endLineNumber: countLine, endColumn: 1 },
      text: ' '
    }])
    setup.model.resetGetValueCalls()
    const t1 = performance.now()
    const afterEditAuto = await setup.service.provideCodeActions(
      setup.model as never,
      { startLineNumber: countLine, startColumn: 16, endLineNumber: countLine, endColumn: 16 },
      { trigger: 2 } as never,
      token as never
    )
    const dt1 = performance.now() - t1
    expect(afterEditAuto.actions).toHaveLength(0)
    expect(setup.model.getValueCalls).toBe(0)
    expect(dt1).toBeLessThan(20)
    setup.service.dispose()

    // EXISTS (SELECT * ...) and IF EXISTS (SELECT * ...) must NOT offer preferred auto-fix or noisy Auto lightbulb
    const existsSql = 'IF EXISTS (SELECT * FROM dbo.Orders) SELECT 1;'
    const existsSetup = setupService({ text: existsSql })
    const starCol = existsSql.indexOf('*') + 1
    const existsAuto = await existsSetup.service.provideCodeActions(
      existsSetup.model as never,
      { startLineNumber: 1, startColumn: starCol, endLineNumber: 1, endColumn: starCol + 1 },
      { trigger: 2 } as never,
      token as never
    )
    expect(existsAuto.actions).toHaveLength(0)

    const existsInvoke = await existsSetup.service.provideCodeActions(
      existsSetup.model as never,
      { startLineNumber: 1, startColumn: starCol, endLineNumber: 1, endColumn: starCol + 1 },
      { trigger: 1 } as never,
      token as never
    )
    const expandInExists = existsInvoke.actions.find(a => a.title === 'Expand SELECT *')
    expect(expandInExists).toBeDefined()
    expect(expandInExists?.isPreferred).toBeFalsy()
    existsSetup.service.dispose()
  })

  it('PR1001 R3 MF2: bounds collectNeededObjectSources and memoizes diamond CTE graphs under 50 ms on Auto trigger', async () => {
    const buildDiamondCtes = (levels: number, width: number, leafSelect: string) => {
      const defs = [`k1 AS (${leafSelect})`]
      for (let lvl = 2; lvl <= levels; lvl++) {
        const refs = Array.from({ length: width }, (_, i) => `k${lvl - 1} a${i}`).join(', ')
        defs.push(`k${lvl} AS (SELECT * FROM ${refs})`)
      }
      return `WITH ${defs.join(', ')}\nSELECT * FROM k${levels}`
    }

    const { token } = makeToken()

    // 1. 8 levels x w=12 with a table leaf through provideCodeActions trigger 2 (< 50 ms)
    const sql8x12 = buildDiamondCtes(8, 12, 'SELECT * FROM dbo.t')
    const setup8x12 = setupService({
      text: sql8x12,
      tables: {
        'AppData.dbo.t': makeAnswer(['AppData', 'dbo', 't'], [sqlCol('id'), sqlCol('name'), sqlCol('total')])
      }
    })
    const line8x12 = setup8x12.model.getLineCount()
    const t0 = performance.now()
    const actions8x12 = await setup8x12.service.provideCodeActions(
      setup8x12.model as never,
      { startLineNumber: line8x12, startColumn: 8, endLineNumber: line8x12, endColumn: 9 },
      { trigger: 2 } as never,
      token as never
    )
    const dt8x12 = performance.now() - t0
    expect(dt8x12).toBeLessThan(50)
    expect(actions8x12.actions).toHaveLength(1)
    expect(actions8x12.actions[0].command?.id).toBe(quickFixExpandStarAdvisoryCommand)
    setup8x12.service.dispose()

    // 2. 9 levels x w=10 with a literal leaf while disconnected (lookup: undefined, indexState: 'disconnected') through provideCodeActions trigger 2 (< 50 ms)
    for (const leaf of ['SELECT 1', 'SELECT 1 AS x']) {
      const sql9x10 = buildDiamondCtes(9, 10, leaf)
      const tDirect = performance.now()
      const directRes = await expandStarAtOffset(sql9x10, sql9x10.lastIndexOf('*'), {
        dialect: 'sqlserver',
        defaults: { database: 'AppData' },
        lookup: undefined,
        indexState: 'disconnected'
      })
      expect(performance.now() - tDirect).toBeLessThan(50)
      expect(['unresolvedSource', 'capExceeded']).toContain(directRes.status)
      expect(directRes.replacement).toBeUndefined()

      const setup9x10 = setupService({ text: sql9x10, connected: false })
      const line9x10 = setup9x10.model.getLineCount()
      const tAuto = performance.now()
      const actions9x10 = await setup9x10.service.provideCodeActions(
        setup9x10.model as never,
        { startLineNumber: line9x10, startColumn: 8, endLineNumber: line9x10, endColumn: 9 },
        { trigger: 2 } as never,
        token as never
      )
      const dt9x10 = performance.now() - tAuto
      expect(dt9x10).toBeLessThan(50)
      expect(actions9x10.actions).toHaveLength(1)
      expect(actions9x10.actions[0].command?.id).toBe(quickFixExpandStarAdvisoryCommand)
      setup9x10.service.dispose()
    }

    // 3. Adversarial 8 levels x w=32 with a table leaf must never throw RangeError and must stay under 50 ms
    const sql8x32 = buildDiamondCtes(8, 32, 'SELECT * FROM dbo.t')
    const { lookup } = makeTableLookup({
      'AppData.dbo.t': makeAnswer(['AppData', 'dbo', 't'], [sqlCol('id'), sqlCol('val')])
    })
    const t8x32 = performance.now()
    const res8x32 = await expandStarAtOffset(sql8x32, sql8x32.lastIndexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData' },
      lookup,
      indexState: 'ready'
    })
    expect(performance.now() - t8x32).toBeLessThan(50)
    expect(res8x32.status).toBe('capExceeded')
    expect(res8x32.budgetExceeded).toBe(true)
    expect(res8x32.replacement).toBeUndefined()
  })

  it('PR1001 R3 SF1: treats BigQuery non-reserved pivot/unpivot column names in ON conditions as identifiers, not operators', async () => {
    const { lookup } = makeTableLookup({
      'proj.ds.a': makeAnswer(['proj', 'ds', 'a'], [bqCol('id'), bqCol('pivot'), bqCol('unpivot')]),
      'proj.ds.b': makeAnswer(['proj', 'ds', 'b'], [bqCol('id'), bqCol('pivot'), bqCol('unpivot'), bqCol('y')]),
      'proj.ds.c': makeAnswer(['proj', 'ds', 'c'], [bqCol('id'), bqCol('z')])
    })
    const opts = { dialect: 'bigquery' as const, defaults: { project: 'proj', dataset: 'ds' }, lookup, indexState: 'ready' as const }

    const sql1 = 'SELECT * FROM ds.a JOIN ds.b ON a.pivot = b.pivot'
    const res1 = await expandStarAtOffset(sql1, sql1.indexOf('*'), opts)
    expect(res1.status).toBe('ok')
    expect(res1.replacement).toBe('a.id, a.pivot, a.unpivot, b.id, b.pivot, b.unpivot, b.y')

    const sql2 = 'SELECT * FROM ds.a JOIN ds.b ON a.pivot = b.id JOIN ds.c ON c.id = a.id'
    const res2 = await expandStarAtOffset(sql2, sql2.indexOf('*'), opts)
    expect(res2.status).toBe('ok')
    expect(res2.replacement).toBe('a.id, a.pivot, a.unpivot, b.id, b.pivot, b.unpivot, b.y, c.id, c.z')

    const sql3 = 'SELECT * FROM ds.a JOIN ds.b ON a.id = b.id AND b.pivot > 0'
    const res3 = await expandStarAtOffset(sql3, sql3.indexOf('*'), opts)
    expect(res3.status).toBe('ok')
    expect(res3.replacement).toBe('a.id, a.pivot, a.unpivot, b.id, b.pivot, b.unpivot, b.y')

    const sql4 = 'SELECT * FROM ds.a JOIN ds.b ON a.unpivot = b.unpivot'
    const res4 = await expandStarAtOffset(sql4, sql4.indexOf('*'), opts)
    expect(res4.status).toBe('ok')
    expect(res4.replacement).toBe('a.id, a.pivot, a.unpivot, b.id, b.pivot, b.unpivot, b.y')
  })

  it('PR1001 R3 SF2: PIVOT in a comma-separated FROM list collapses only its own comma item, preserving earlier comma sources', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.a': makeAnswer(['AppData', 'dbo', 'a'], [sqlCol('x'), sqlCol('y')]),
      'AppData.dbo.orders': makeAnswer(['AppData', 'dbo', 'orders'], [sqlCol('id'), sqlCol('cid'), sqlCol('region'), sqlCol('amount')]),
      'AppData.dbo.cs': makeAnswer(['AppData', 'dbo', 'cs'], [sqlCol('id'), sqlCol('name')])
    })
    const opts = { dialect: 'sqlserver' as const, defaults: { database: 'AppData', defaultSchema: 'dbo' }, lookup, indexState: 'ready' as const }

    const sql1 = "SELECT a.* FROM a, orders o PIVOT (SUM(amount) FOR region IN ([E])) p"
    const res1 = await expandStarAtOffset(sql1, sql1.indexOf('*'), opts)
    expect(res1.status).toBe('ok')
    expect(res1.replacement).toBe('a.x, a.y')

    const sql2 = "SELECT z.* FROM cs z, orders o JOIN cs c ON c.id = o.cid PIVOT (SUM(amount) FOR region IN ([E])) p"
    const res2 = await expandStarAtOffset(sql2, sql2.indexOf('*'), opts)
    expect(res2.status).toBe('ok')
    expect(res2.replacement).toBe('z.id, z.name')

    // Unqualified `*` and collapsed `o.*` still fail closed on the pivoted comma item
    const sqlAll = "SELECT * FROM a, orders o PIVOT (SUM(amount) FOR region IN ([E])) p"
    const resAll = await expandStarAtOffset(sqlAll, sqlAll.indexOf('*'), opts)
    expect(resAll.status).toBe('unresolvedSource')
    expect(resAll.canRefresh).toBe(false)

    const sqlCollapsed = "SELECT o.* FROM cs z, orders o JOIN cs c ON c.id = o.cid PIVOT (SUM(amount) FOR region IN ([E])) p"
    const resCollapsed = await expandStarAtOffset(sqlCollapsed, sqlCollapsed.indexOf('*'), opts)
    expect(resCollapsed.status).toBe('unresolvedSource')
    expect(resCollapsed.canRefresh).toBe(false)
  })

  it('PR1001 R3 SF3 (renderer pass-through) & SF4: forwards leading-indentation caret coordinates and shows accurate BigQuery PIVOT / unsupported syntax toast', async () => {
    // Renderer pass-through check: leading-indentation caret coordinates are forwarded unchanged to resolveStatement
    // (the actual leading-indentation statement-resolution guard lives in C# StatementScopeChecks).
    const indentedSql = 'SELECT a b FROM t x;\n    SELECT c d FROM u y;'
    const seenResolveCalls: { line: number; column: number; mode?: string }[] = []
    const indentSetup = setupService({
      text: indentedSql,
      resolveStatement: async params => {
        seenResolveCalls.push({ line: params.line, column: params.column, mode: params.mode })
        return {
          ok: true,
          value: {
            dialect: 'sqlserver',
            found: true,
            primaryRange: { startLine: 2, startColumn: 5, endLine: 2, endColumn: 25 },
            preambleRanges: [],
            effectiveSql: '',
            lineMap: [],
            summary: '',
            notes: []
          }
        }
      },
      formatSql: async () => ({
        ok: true,
        value: {
          dialect: 'sqlserver',
          formattedSql: 'SELECT a b FROM t x;\n    SELECT c AS d FROM u AS y;',
          changed: true,
          wouldChange: true,
          aborted: false,
          report: {
            verified: true, idempotent: true, changed: true, wouldChange: true, lintOnly: false, aborted: false,
            linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 2, rewrite: 0 },
            inactiveRules: [], conflicts: [], skippedSpans: [], ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
          }
        }
      })
    })
    const indentOutcome = await indentSetup.service.runFormatStatement({
      uri: indentSetup.model.uri.toString(),
      version: 1,
      line: 2,
      column: 1
    })
    expect(indentOutcome).toBe('applied')
    expect(seenResolveCalls[0]).toEqual({ line: 2, column: 1, mode: 'format' })
    expect(indentSetup.model.getValue()).toBe('SELECT a b FROM t x;\n    SELECT c AS d FROM u AS y;')
    indentSetup.service.dispose()

    // SF4: BigQuery valid PIVOT statement reports accurate unsupported-syntax wording (never 'syntax error' or 'batch')
    const bqPivotSql = "SELECT * FROM t x PIVOT (SUM(a) FOR b IN ('x')) p;\nSELECT c d FROM u y;"
    const bqPivotSetup = setupService({
      text: bqPivotSql,
      languageId: 'googlesql',
      providerId: 'bigquery',
      resolveStatement: async () => ({
        ok: true,
        value: {
          dialect: 'bigquery',
          found: true,
          primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 51 },
          preambleRanges: [],
          effectiveSql: '',
          lineMap: [],
          summary: '',
          notes: []
        }
      }),
      formatSql: async () => ({
        ok: true,
        value: {
          dialect: 'bigquery',
          formattedSql: bqPivotSql,
          changed: false,
          wouldChange: false,
          aborted: false,
          report: {
            verified: true, idempotent: true, changed: false, wouldChange: false, lintOnly: false, aborted: false,
            linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
            inactiveRules: [], conflicts: [],
            skippedSpans: [{ kind: 'parseError', startLine: 1, endLine: 1, reason: 'Unexpected keyword or identifier after statement.' }],
            ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
          }
        }
      })
    })
    const caretLine1 = { startLineNumber: 1, startColumn: 5, endLineNumber: 1, endColumn: 5 }
    expect(await bqPivotSetup.service.runNormalizeAs({ uri: bqPivotSetup.model.uri.toString(), version: 1, range: caretLine1 })).toBe('unchanged')
    const normMsg = bqPivotSetup.notifications.at(-1)?.message ?? ''
    expect(normMsg).toBe("Varia can't rewrite this statement (unsupported syntax such as PIVOT).")
    expect(normMsg.toLowerCase()).not.toContain('batch')
    expect(normMsg.toLowerCase()).not.toContain('syntax error')

    expect(await bqPivotSetup.service.runFormatStatement({ uri: bqPivotSetup.model.uri.toString(), version: 1, line: 1, column: 5 })).toBe('unchanged')
    expect(bqPivotSetup.notifications.at(-1)?.message).toBe("Varia can't rewrite this statement (unsupported syntax such as PIVOT).")
    bqPivotSetup.service.dispose()

    // SF4: BigQuery non-PIVOT parseError passes span reason cleanly and never says 'batch'
    const bqErrSql = 'SELEC oops FROM;'
    const bqErrSetup = setupService({
      text: bqErrSql,
      languageId: 'googlesql',
      providerId: 'bigquery',
      resolveStatement: async () => ({
        ok: true,
        value: {
          dialect: 'bigquery',
          found: true,
          primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 17 },
          preambleRanges: [],
          effectiveSql: '',
          lineMap: [],
          summary: '',
          notes: []
        }
      }),
      formatSql: async () => ({
        ok: true,
        value: {
          dialect: 'bigquery',
          formattedSql: bqErrSql,
          changed: false,
          wouldChange: false,
          aborted: false,
          report: {
            verified: true, idempotent: true, changed: false, wouldChange: false, lintOnly: false, aborted: false,
            linesOverWidth: 0, changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
            inactiveRules: [], conflicts: [],
            skippedSpans: [{ kind: 'parseError', startLine: 1, endLine: 1, reason: 'Unexpected keyword or identifier after statement.' }],
            ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
          }
        }
      })
    })
    expect(await bqErrSetup.service.runNormalizeAs({ uri: bqErrSetup.model.uri.toString(), version: 1, range: caretLine1 })).toBe('unchanged')
    const bqErrMsg = bqErrSetup.notifications.at(-1)?.message ?? ''
    expect(bqErrMsg).toBe("Varia can't rewrite this statement (Unexpected keyword or identifier after statement).")
    expect(bqErrMsg.toLowerCase()).not.toContain('batch')
    bqErrSetup.service.dispose()
  })

  it('PR1001 R3 SF6 & Nit: counts 1 depth unit per CTE level up to 16, names limit at 17, and reports exact character limit without inventing column count', async () => {
    const buildChain = (levels: number) => {
      const defs = ['k1 AS (SELECT * FROM dbo.t)']
      for (let i = 2; i <= levels; i++) defs.push(`k${i} AS (SELECT * FROM k${i - 1})`)
      return `WITH ${defs.join(', ')} SELECT * FROM k${levels}`
    }

    const { lookup } = makeTableLookup({
      'AppData.dbo.t': makeAnswer(['AppData', 'dbo', 't'], [sqlCol('Id'), sqlCol('Name')])
    })
    const opts = { dialect: 'sqlserver' as const, defaults: { database: 'AppData', defaultSchema: 'dbo' }, lookup, indexState: 'ready' as const }

    // 5-level chain (previously failed due to double counting at MAX_CTE_DEPTH=8) now succeeds
    const chain5 = buildChain(5)
    const res5 = await expandStarAtOffset(chain5, chain5.lastIndexOf('*'), opts)
    expect(res5.status).toBe('ok')
    expect(res5.replacement).toBe('Id, Name')

    // 16-level chain (at exact MAX_CTE_DEPTH=16) succeeds
    const chain16 = buildChain(16)
    const res16 = await expandStarAtOffset(chain16, chain16.lastIndexOf('*'), opts)
    expect(res16.status).toBe('ok')
    expect(res16.replacement).toBe('Id, Name')

    // 17-level chain (MAX_CTE_DEPTH + 1) stops cleanly and names the 16-level limit in the advisory
    const chain17 = buildChain(17)
    const res17 = await expandStarAtOffset(chain17, chain17.lastIndexOf('*'), opts)
    expect(res17.status).toBe('unresolvedSource')
    expect(res17.canRefresh).toBe(false)
    expect(res17.message).toContain('16-level')

    // Nit (expand-star.ts:2366): maxReplacementCharacters limit reports editor character limit without inventing maxColumns+1
    const cols20 = Array.from({ length: 20 }, (_, i) => sqlCol(`ColumnName_${i}`))
    const { lookup: wideLookup } = makeTableLookup({
      'AppData.dbo.Wide': makeAnswer(['AppData', 'dbo', 'Wide'], cols20)
    })
    const wideSql = 'SELECT * FROM dbo.Wide'
    const charLimitRes = await expandStarAtOffset(wideSql, wideSql.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData', defaultSchema: 'dbo' },
      lookup: wideLookup,
      indexState: 'ready',
      maxReplacementCharacters: 50
    })
    expect(charLimitRes.status).toBe('capExceeded')
    expect(charLimitRes.budgetExceeded).toBe(true)
    expect(charLimitRes.columnCount).toBeLessThan(20)
    expect(charLimitRes.columnCount).not.toBe(201)
    expect(charLimitRes.message).toContain('250,000-character editor limit')
    expect(charLimitRes.message).not.toContain('10,000 columns')
  })

  it('PR1001 R3 Cert M2/L4/L5/L6/L7: BFS prevents depth poisoning, token-aware PIVOT checks, order-independent CTE depth memo, and exact emitColumn overflow count', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.t': makeAnswer(['AppData', 'dbo', 't'], [sqlCol('Id'), sqlCol('Name')])
    })
    const tsqlOpts = { dialect: 'sqlserver' as const, defaults: { database: 'AppData', defaultSchema: 'dbo' }, lookup, indexState: 'ready' as const }

    // M2: BFS collects `mid -> leaf -> dbo.t` at shallowest depth (depth 1) even when `holder -> c14..c1 -> mid` appears first
    const m2Defs = [
      'leaf AS (SELECT * FROM dbo.t)',
      'mid AS (SELECT * FROM leaf)',
      'c1 AS (SELECT * FROM mid)'
    ]
    for (let i = 2; i <= 14; i++) m2Defs.push(`c${i} AS (SELECT * FROM c${i - 1})`)
    m2Defs.push('holder AS (SELECT k.* FROM c14, (SELECT 1 AS x) k)')
    const m2Sql = `WITH ${m2Defs.join(', ')} SELECT * FROM holder, mid`
    const m2Res = await expandStarAtOffset(m2Sql, m2Sql.lastIndexOf('*'), tsqlOpts)
    expect(m2Res.status).toBe('ok')
    expect(m2Res.replacement).toBe('holder.x, mid.Id, mid.Name')

    // L4: `ON pivot(a.x) = b.x` and `UNPIVOT INCLUDE x` are not mistaken for relational PIVOT/UNPIVOT operators
    const { lookup: bqLookup } = makeTableLookup({
      'proj.ds.a': makeAnswer(['proj', 'ds', 'a'], [bqCol('id'), bqCol('x')]),
      'proj.ds.b': makeAnswer(['proj', 'ds', 'b'], [bqCol('id'), bqCol('x')])
    })
    const bqOpts = { dialect: 'bigquery' as const, defaults: { project: 'proj', dataset: 'ds' }, lookup: bqLookup, indexState: 'ready' as const }
    const fnCallSql = 'SELECT * FROM ds.a JOIN ds.b ON pivot(a.x) = b.x'
    const fnCallRes = await expandStarAtOffset(fnCallSql, fnCallSql.indexOf('*'), bqOpts)
    expect(fnCallRes.status).toBe('ok')
    expect(fnCallRes.replacement).toBe('a.id, a.x, b.id, b.x')

    // L5: token-aware BigQuery PIVOT check ignores strings, comments, and qualified function calls, while matching commented PIVOT/UNPIVOT
    expect(hasBigQueryPivotOperator("SELECT 'PIVOT (a)'")).toBe(false)
    expect(hasBigQueryPivotOperator('SELECT /* PIVOT (a) */ 1')).toBe(false)
    expect(hasBigQueryPivotOperator('SELECT a.pivot(1) FROM ds.a')).toBe(false)
    expect(hasBigQueryPivotOperator('SELECT * FROM ds.a JOIN ds.b ON pivot(a.x) = b.x')).toBe(false)
    expect(hasBigQueryPivotOperator("SELECT * FROM ds.t PIVOT /* comment */ (SUM(a) FOR b IN ('x')) p")).toBe(true)
    expect(hasBigQueryPivotOperator('SELECT * FROM ds.t UNPIVOT INCLUDE /* c */ NULLS (v FOR k IN (a, b))')).toBe(true)

    // L6: cteMemo tracks subtreeHeight so `SELECT * FROM a9, k8` and `SELECT * FROM k8, a9` behave identically at MAX_CTE_DEPTH=16
    const buildJoinedChain = (aDepth: number, kDepth: number, order: 'aFirst' | 'kFirst') => {
      const defs = ['a1 AS (SELECT * FROM dbo.t)']
      for (let i = 2; i <= aDepth; i++) defs.push(`a${i} AS (SELECT * FROM a${i - 1})`)
      defs.push(`k1 AS (SELECT * FROM a${aDepth})`)
      for (let i = 2; i <= kDepth; i++) defs.push(`k${i} AS (SELECT * FROM k${i - 1})`)
      const from = order === 'aFirst' ? `a${aDepth}, k${kDepth}` : `k${kDepth}, a${aDepth}`
      return `WITH ${defs.join(', ')} SELECT * FROM ${from}`
    }
    // 16 levels total (a8 + k8) succeeds in BOTH orders
    const okAF = buildJoinedChain(8, 8, 'aFirst')
    const okKF = buildJoinedChain(8, 8, 'kFirst')
    expect((await expandStarAtOffset(okAF, okAF.lastIndexOf('*'), tsqlOpts)).status).toBe('ok')
    expect((await expandStarAtOffset(okKF, okKF.lastIndexOf('*'), tsqlOpts)).status).toBe('ok')
    // 17 levels total (a9 + k8) fails with 16-level limit in BOTH orders (no memo bypass!)
    const failAF = buildJoinedChain(9, 8, 'aFirst')
    const failKF = buildJoinedChain(9, 8, 'kFirst')
    const resFailAF = await expandStarAtOffset(failAF, failAF.lastIndexOf('*'), tsqlOpts)
    const resFailKF = await expandStarAtOffset(failKF, failKF.lastIndexOf('*'), tsqlOpts)
    expect(resFailAF.status).toBe('unresolvedSource')
    expect(resFailAF.message).toContain('16-level')
    expect(resFailKF.status).toBe('unresolvedSource')
    expect(resFailKF.message).toContain('16-level')

    // L7: emitColumn hitting 10,000-column budget reports columnCount = 10,001 (never 10,000)
    const cols1000 = Array.from({ length: 1_000 }, (_, i) => bqCol(`c${i}`))
    const { lookup: bigLookup } = makeTableLookup({
      'proj.ds.wide': makeAnswer(['proj', 'ds', 'wide'], cols1000)
    })
    // 11 copies joined with `EXCEPT (x)` bypasses the pre-emit source count check so `emitColumn` trips at 10,001
    const joins11 = Array.from({ length: 11 }, (_, i) => `ds.wide w${i}`).join(', ')
    const emitOverflowSql = `SELECT * EXCEPT (nonexistent) FROM ${joins11}`
    const emitOverflowRes = await expandStarAtOffset(emitOverflowSql, emitOverflowSql.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'proj', dataset: 'ds' },
      lookup: bigLookup,
      indexState: 'ready'
    })
    expect(emitOverflowRes.status).toBe('capExceeded')
    expect(emitOverflowRes.budgetExceeded).toBe(true)
    expect(emitOverflowRes.columnCount).toBe(10_001)
    expect(emitOverflowRes.message).toContain('more than 10,000 columns')
  })

  it('PR1001 R4 SF2: T-SQL PIVOT on right operand of a JOIN preserves left sources while CROSS JOIN and post-ON PIVOT fail closed', async () => {
    const { lookup } = makeTableLookup({
      'AppData.dbo.cs': makeAnswer(['AppData', 'dbo', 'cs'], [sqlCol('id'), sqlCol('name')]),
      'AppData.dbo.orders': makeAnswer(['AppData', 'dbo', 'orders'], [sqlCol('id'), sqlCol('cid'), sqlCol('region'), sqlCol('amount')])
    })
    const opts = { dialect: 'sqlserver' as const, defaults: { database: 'AppData', defaultSchema: 'dbo' }, lookup, indexState: 'ready' as const }

    // VALUES + derived-table PIVOT on right operand of JOIN before ON -> b.* expands
    const sqlValuesJoin = "SELECT b.* FROM (VALUES(1)) b(x) JOIN (SELECT 1 AS id,'E' AS region,5 AS amount) o PIVOT (SUM(amount) FOR region IN ([E])) p ON p.id = b.x"
    const resValuesJoin = await expandStarAtOffset(sqlValuesJoin, sqlValuesJoin.indexOf('*'), opts)
    expect(resValuesJoin.status).toBe('ok')
    expect(resValuesJoin.replacement).toBe('b.x')

    // Named tables: dbo.cs c JOIN dbo.orders o PIVOT (...) p ON p.id = c.id -> c.* expands
    const sqlTableJoin = 'SELECT c.* FROM dbo.cs c JOIN dbo.orders o PIVOT (SUM(amount) FOR region IN ([E])) p ON p.id = c.id'
    const resTableJoin = await expandStarAtOffset(sqlTableJoin, sqlTableJoin.indexOf('*'), opts)
    expect(resTableJoin.status).toBe('ok')
    expect(resTableJoin.replacement).toBe('c.id, c.name')

    // LEFT JOIN ... AS p variant -> c.* expands
    const sqlLeftJoin = 'SELECT c.* FROM dbo.cs c LEFT JOIN dbo.orders o PIVOT (SUM(amount) FOR region IN ([E])) AS p ON p.id = c.id'
    const resLeftJoin = await expandStarAtOffset(sqlLeftJoin, sqlLeftJoin.indexOf('*'), opts)
    expect(resLeftJoin.status).toBe('ok')
    expect(resLeftJoin.replacement).toBe('c.id, c.name')

    // Unqualified `*` and pivoted right operand `p.*` still fail closed
    const resAll = await expandStarAtOffset(sqlTableJoin.replace('c.*', '*'), sqlTableJoin.indexOf('c.*'), opts)
    expect(resAll.status).toBe('unresolvedSource')
    expect(resAll.canRefresh).toBe(false)

    // CROSS JOIN ... PIVOT binds to the joined result -> b.* fails closed
    const sqlCrossJoin = "SELECT b.* FROM (VALUES(1)) b(x) CROSS JOIN (SELECT 1 AS id,'E' AS region,5 AS amount) o PIVOT (SUM(amount) FOR region IN ([E])) p"
    const resCrossJoin = await expandStarAtOffset(sqlCrossJoin, sqlCrossJoin.indexOf('*'), opts)
    expect(resCrossJoin.status).toBe('unresolvedSource')
    expect(resCrossJoin.canRefresh).toBe(false)

    // PIVOT written AFTER ON collapses both sides of the JOIN -> c.* fails closed
    const sqlPostOn = 'SELECT c.* FROM dbo.cs c JOIN dbo.orders o ON o.cid = c.id PIVOT (SUM(amount) FOR region IN ([E])) p'
    const resPostOn = await expandStarAtOffset(sqlPostOn, sqlPostOn.indexOf('*'), opts)
    expect(resPostOn.status).toBe('unresolvedSource')
    expect(resPostOn.canRefresh).toBe(false)
  })

  it('PR1001 R4 SF3: batches language.lookup 16 paths at a time and reports lookup/traversal caps as non-refreshable', async () => {
    // 1. 17 dbo tables resolve cleanly across 2 lookup batches (16 + 1) with NO Refresh action
    const tables17: Record<string, LanguageLookupAnswer> = {}
    for (let i = 0; i < 17; i++) {
      tables17[`AppData.dbo.t${i}`] = makeAnswer(['AppData', 'dbo', `t${i}`], [sqlCol(`c${i}`)])
    }
    const { lookup: lookup17, requests: calls17 } = makeTableLookup(tables17)
    const sql17 = `SELECT * FROM ${Array.from({ length: 17 }, (_, i) => `dbo.t${i}`).join(', ')}`
    const res17 = await expandStarAtOffset(sql17, sql17.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData', defaultSchema: 'dbo' },
      lookup: lookup17,
      indexState: 'ready'
    })
    expect(res17.status).toBe('ok')
    expect(res17.columnCount).toBe(17)
    expect(calls17.length).toBe(2)
    expect(calls17[0].length).toBe(16)
    expect(calls17[1].length).toBe(1)

    // Through SqlQuickFixService the guarded command applies immediately without a refresh.
    const { token } = makeToken()
    const svc17 = setupService({ text: sql17, tables: tables17 })
    const acts17 = await svc17.service.provideCodeActions(
      svc17.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      { trigger: 2 } as never,
      token as never
    )
    expect(acts17.actions).toHaveLength(1)
    expect(acts17.actions[0].edit).toBeUndefined()
    expect(acts17.actions[0].command?.id).toBe(quickFixExpandStarConfirmCommand)
    expect(await svc17.service.runExpandStarConfirm(acts17.actions[0].command!.arguments![0] as never)).toBe('applied')
    svc17.service.dispose()

    // 2. 9 unqualified tables with non-dbo defaultSchema='sales' produce 18 candidate paths -> batched cleanly (16 + 2)
    const salesTables: Record<string, LanguageLookupAnswer> = {}
    for (let i = 0; i < 9; i++) {
      salesTables[`AppData.sales.t${i}`] = makeAnswer(['AppData', 'sales', `t${i}`], [sqlCol(`s${i}`)])
    }
    const { lookup: lookupSales, requests: callsSales } = makeTableLookup(salesTables)
    const sqlSales = `SELECT * FROM ${Array.from({ length: 9 }, (_, i) => `t${i}`).join(', ')}`
    const resSales = await expandStarAtOffset(sqlSales, sqlSales.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData', defaultSchema: 'sales' },
      lookup: lookupSales,
      indexState: 'ready'
    })
    expect(resSales.status).toBe('ok')
    expect(resSales.columnCount).toBe(9)
    expect(callsSales.length).toBe(2)
    expect(callsSales[0].length).toBe(16)
    expect(callsSales[1].length).toBe(2)

    const svcSales = setupService({ text: sqlSales, tables: salesTables, defaultSchema: 'sales' })
    const actsSales = await svcSales.service.provideCodeActions(
      svcSales.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      { trigger: 2 } as never,
      token as never
    )
    expect(actsSales.actions).toHaveLength(1)
    expect(actsSales.actions[0].edit).toBeUndefined()
    expect(actsSales.actions[0].command?.id).toBe(quickFixExpandStarConfirmCommand)
    expect(await svcSales.service.runExpandStarConfirm(actsSales.actions[0].command!.arguments![0] as never)).toBe('applied')
    svcSales.service.dispose()

    // 3. Over the 64-path lookup cap (65 dbo tables): non-refreshable capExceeded naming the 64-path limit, NO Refresh button
    const tables65: Record<string, LanguageLookupAnswer> = {}
    for (let i = 0; i < 65; i++) {
      tables65[`AppData.dbo.t${i}`] = makeAnswer(['AppData', 'dbo', `t${i}`], [sqlCol(`c${i}`)])
    }
    const { lookup: lookup65, requests: calls65 } = makeTableLookup(tables65)
    const sql65 = `SELECT * FROM ${Array.from({ length: 65 }, (_, i) => `dbo.t${i}`).join(', ')}`
    const res65 = await expandStarAtOffset(sql65, sql65.indexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData', defaultSchema: 'dbo' },
      lookup: lookup65,
      indexState: 'ready'
    })
    expect(res65.status).toBe('capExceeded')
    expect(res65.canRefresh).toBe(false)
    expect(res65.budgetExceeded).toBe(true)
    expect(res65.message).toContain('64-path lookup limit')
    expect(calls65.length).toBe(0)

    const svc65 = setupService({ text: sql65, tables: tables65 })
    const acts65 = await svc65.service.provideCodeActions(
      svc65.model as never,
      { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 },
      { trigger: 2 } as never,
      token as never
    )
    expect(acts65.actions).toHaveLength(1)
    expect(acts65.actions[0].command?.id).toBe(quickFixExpandStarAdvisoryCommand)
    const advArgs65 = acts65.actions[0].command!.arguments![0] as { message: string; canRefresh: boolean }
    expect(advArgs65.canRefresh).toBe(false)
    svc65.service.runExpandStarAdvisory(advArgs65)
    expect(svc65.notifications.at(-1)?.actions).toBeUndefined()
    svc65.service.dispose()

    // 4. MAX_COLLECT_OBJECT_STEPS (4,096) traversal cap returns non-refreshable capExceeded naming the 4,096 limit
    const manyRefs = Array.from({ length: 4_100 }, (_, i) => `dbo.t0 a${i}`).join(', ')
    const sqlSteps = `WITH k AS (SELECT * FROM ${manyRefs}) SELECT * FROM k`
    const resSteps = await expandStarAtOffset(sqlSteps, sqlSteps.lastIndexOf('*'), {
      dialect: 'sqlserver',
      defaults: { database: 'AppData', defaultSchema: 'dbo' },
      lookup: lookup17,
      indexState: 'ready'
    })
    expect(resSteps.status).toBe('capExceeded')
    expect(resSteps.canRefresh).toBe(false)
    expect(resSteps.budgetExceeded).toBe(true)
    expect(resSteps.message).toContain('4,096-source traversal limit')

    // 5. BigQuery struct-wildcard probe batches past 16 tables and detects STRUCT on the 17th table
    const bqTables17: Record<string, LanguageLookupAnswer> = {}
    for (let i = 0; i < 16; i++) {
      bqTables17[`proj.ds.t${i}`] = makeAnswer(['proj', 'ds', `t${i}`], [bqCol('id')])
    }
    bqTables17['proj.ds.t16'] = makeAnswer(['proj', 'ds', 't16'], [bqCol('id'), bqCol('payload', 'STRUCT<a INT64>'), bqCol('payload.a', 'INT64')])
    const { lookup: bqLookup17 } = makeTableLookup(bqTables17)
    const sqlBqStruct17 = `SELECT payload.* FROM ${Array.from({ length: 17 }, (_, i) => `ds.t${i}`).join(', ')}`
    const resBqStruct17 = await expandStarAtOffset(sqlBqStruct17, sqlBqStruct17.indexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'proj', dataset: 'ds' },
      lookup: bqLookup17,
      indexState: 'ready'
    })
    expect(resBqStruct17.status).toBe('structWildcard')
    expect(resBqStruct17.canRefresh).toBe(false)
  })

  it('PR1001 R4 SF4: 3,000-column table through 6-9 chained CTEs returns real 3,000-column confirm action, and work limit never reports workColumns as columnCount', async () => {
    const cols3000 = Array.from({ length: 3_000 }, (_, i) => sqlCol(`c${i}`))
    const tables3000 = { 'AppData.dbo.wide3k': makeAnswer(['AppData', 'dbo', 'wide3k'], cols3000) }
    const { lookup: lookup3000 } = makeTableLookup(tables3000)
    const buildChain = (levels: number) => {
      const defs = ['k1 AS (SELECT * FROM dbo.wide3k)']
      for (let i = 2; i <= levels; i++) defs.push(`k${i} AS (SELECT * FROM k${i - 1})`)
      return `WITH ${defs.join(', ')}\nSELECT * FROM k${levels}`
    }

    const { token } = makeToken()
    for (const levels of [6, 9]) {
      const sql = buildChain(levels)
      const res = await expandStarAtOffset(sql, sql.lastIndexOf('*'), {
        dialect: 'sqlserver',
        defaults: { database: 'AppData', defaultSchema: 'dbo' },
        lookup: lookup3000,
        indexState: 'ready'
      })
      expect(res.status).toBe('capExceeded')
      expect(res.budgetExceeded).toBeFalsy()
      expect(res.columnCount).toBe(3_000)
      expect(res.replacement).toBeDefined()

      // Through SqlQuickFixService: offers confirm action with real "Expand all 3000 columns" toast action
      const svc = setupService({ text: sql, tables: tables3000 })
      const lastLine = svc.model.getLineCount()
      const acts = await svc.service.provideCodeActions(
        svc.model as never,
        { startLineNumber: lastLine, startColumn: 8, endLineNumber: lastLine, endColumn: 9 },
        { trigger: 2 } as never,
        token as never
      )
      expect(acts.actions).toHaveLength(1)
      expect(acts.actions[0].title).toBe('Expand SELECT * (3000 columns — confirm)')
      expect(acts.actions[0].command?.id).toBe(quickFixExpandStarConfirmCommand)
      await svc.service.runExpandStarConfirm(acts.actions[0].command!.arguments![0] as never)
      expect(svc.notifications.at(-1)?.actions?.[0]?.label).toBe('Expand all 3000 columns')
      svc.service.dispose()
    }

    // Genuine work-limit trip: two 16-level non-pass-through CTE chains over 6,000-column tables stay well under
    // 10,000 columns per block while pushing cumulative work past the work ceiling -> reports work limit in its own
    // words and NEVER reports `workColumns` as `columnCount`.
    const bqCols6000 = Array.from({ length: 6_000 }, (_, i) => bqCol(`c${i}`))
    const { lookup: bqWorkLookup } = makeTableLookup({
      'proj.ds.wideA': makeAnswer(['proj', 'ds', 'wideA'], bqCols6000),
      'proj.ds.wideB': makeAnswer(['proj', 'ds', 'wideB'], bqCols6000)
    })
    const workDefs: string[] = []
    for (let i = 1; i <= 16; i++) {
      const prevA = i === 1 ? 'ds.wideA' : `a${i - 1}`
      workDefs.push(`a${i} AS (SELECT * EXCEPT (c${i}) FROM ${prevA})`)
    }
    for (let i = 1; i <= 16; i++) {
      const prevB = i === 1 ? 'ds.wideB' : `b${i - 1}`
      workDefs.push(`b${i} AS (SELECT * EXCEPT (c${i}) FROM ${prevB})`)
    }
    const workSql = `WITH ${workDefs.join(', ')}\nSELECT * FROM a16 JOIN b16 USING (c0)`
    const workRes = await expandStarAtOffset(workSql, workSql.lastIndexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'proj', dataset: 'ds' },
      lookup: bqWorkLookup,
      indexState: 'ready'
    })
    expect(workRes.status).toBe('capExceeded')
    expect(workRes.budgetExceeded).toBe(true)
    expect(workRes.canRefresh).toBe(false)
    expect(workRes.columnCount).toBe(0)
    expect(workRes.replacement).toBeUndefined()
    expect(workRes.message).toContain('CTE expansion work limit')
    expect(workRes.message).not.toContain('10,000 columns')

    // PR1001 R4 Cert L2: SELECT * EXCEPT (dup) over a CTE exposing many duplicate excluded columns does NOT
    // spuriously trip the 10,000-column budget when the non-excluded column count is small.
    const dupCols = Array.from({ length: 2_500 }, () => '1 AS dup').join(', ')
    const dupJoins = Array.from({ length: 10 }, (_, i) => `c a${i}`).join(', ')
    const dupExceptSql = `WITH c AS (SELECT ${dupCols}, 2 AS keep_a, 3 AS keep_b)\nSELECT * EXCEPT (dup) FROM ${dupJoins}`
    const dupExceptRes = await expandStarAtOffset(dupExceptSql, dupExceptSql.lastIndexOf('*'), {
      dialect: 'bigquery',
      defaults: { project: 'proj', dataset: 'ds' },
      indexState: 'ready'
    })
    expect(dupExceptRes.status).toBe('ok')
    expect(dupExceptRes.columnCount).toBe(20)
    expect(dupExceptRes.replacement).toBe(Array.from({ length: 10 }, (_, i) => `a${i}.keep_a, a${i}.keep_b`).join(', '))
  })

  it('Merge audit H1: Format Statement at Caret delegates through SqlFormattingService (respecting profile, lintOnlyMode, database) and forwards database in fallback mode', async () => {
    const captured: FormatSqlParams[] = []
    const formatSql = vi.fn(async (params: FormatSqlParams) => {
      captured.push(params)
      const lintOnly = Boolean(params.behavior?.lintOnlyMode)
      const formatted = 'SELECT a\nFROM dbo.Orders'
      return {
        ok: true as const,
        value: {
          dialect: params.dialect ?? 'sqlserver',
          formattedSql: lintOnly ? params.sql : formatted,
          changed: !lintOnly && formatted !== params.sql,
          wouldChange: formatted !== params.sql,
          aborted: false,
          report: {
            verified: true,
            idempotent: true,
            changed: !lintOnly && formatted !== params.sql,
            wouldChange: formatted !== params.sql,
            lintOnly,
            aborted: false,
            linesOverWidth: 0,
            changedTokensByClass: { layout: 1, casing: 1, normalize: 0, rewrite: 0 },
            inactiveRules: [],
            conflicts: [],
            skippedSpans: [],
            ambiguousColumns: [],
            directivesSeen: [],
            sentinelsMasked: 0
          }
        }
      }
    })

    let settingsValues: Record<string, unknown> = { ...defaultSettings }
    const fmtNotifications: { severity: string; message: string }[] = []
    const sqlFormatting = new SqlFormattingService(
      { formatSql },
      { getSnapshot: () => ({ values: settingsValues }), subscribe: () => () => {} } as never,
      { notify: (toast: { severity: string; message: string }) => { fmtNotifications.push(toast) } } as never,
      undefined,
      undefined,
      94
    )

    // 1. Delegated normal mode applies scoped profile, forwards sanitized database, updates lastReportsByDocId, and avoids double-toasts
    const wired = setupService({
      text: 'select a from dbo.Orders',
      database: 'SalesDb',
      sqlFormatting
    })
    const res1 = await wired.service.runFormatStatement({ uri: wired.model.uri.toString(), version: 1, line: 1, column: 3 })
    expect(res1).toBe('applied')
    expect(wired.model.getValue()).toBe('SELECT a\nFROM dbo.Orders')
    expect(captured).toHaveLength(1)
    expect(captured[0].database).toBe('SalesDb')
    expect(captured[0].profileName).toBe('Varia Calm Pro')
    expect(captured[0].range).toEqual({ startLine: 1, startColumn: 1, endLine: 1, endColumn: 25 })
    expect(sqlFormatting.getSnapshot().lastReportsByDocId?.['doc-1']).toBeDefined()
    expect(wired.notifications).toHaveLength(0)
    expect(fmtNotifications).toHaveLength(0)
    wired.service.dispose()

    // 2. Delegated lintOnlyMode respects lintOnlyMode: leaves text unchanged, emits exactly one lint notification (from SqlFormattingService, no duplicate from SqlQuickFixService)
    captured.length = 0
    settingsValues = { ...defaultSettings, 'textEditor.sqlFormatting.lintOnlyMode': true }
    const wiredLint = setupService({
      text: 'select a from dbo.Orders',
      database: 'SalesDb',
      sqlFormatting
    })
    const res2 = await wiredLint.service.runFormatStatement({ uri: wiredLint.model.uri.toString(), version: 1, line: 1, column: 3 })
    expect(res2).toBe('unchanged')
    expect(wiredLint.model.getValue()).toBe('select a from dbo.Orders')
    expect(captured[0].behavior?.lintOnlyMode).toBe(true)
    expect(fmtNotifications).toHaveLength(1)
    expect(fmtNotifications[0].message).toContain('Format lint')
    expect(wiredLint.notifications).toHaveLength(0)
    wiredLint.service.dispose()
    sqlFormatting.dispose()

    // 3. Fallback direct api.formatSql path (without sqlFormatting) also forwards sanitized database (and omits invalid BigQuery placeholder)
    captured.length = 0
    const fallbackBq = setupService({
      text: 'select a from orders',
      languageId: 'googlesql',
      providerId: 'bigquery',
      database: 'sales_ds',
      formatSql
    })
    const res3 = await fallbackBq.service.runFormatStatement({ uri: fallbackBq.model.uri.toString(), version: 1, line: 1, column: 3 })
    expect(res3).toBe('applied')
    expect(captured[0].database).toBe('sales_ds')
    fallbackBq.service.dispose()

    captured.length = 0
    const fallbackInvalidBq = setupService({
      text: 'select a from orders',
      languageId: 'googlesql',
      providerId: 'bigquery',
      database: '<no default dataset>',
      formatSql
    })
    await fallbackInvalidBq.service.runFormatStatement({ uri: fallbackInvalidBq.model.uri.toString(), version: 1, line: 1, column: 3 })
    expect(captured[0].database).toBeUndefined()
    fallbackInvalidBq.service.dispose()

    // 4. provideCodeActions still offers Format Statement at Caret when sqlFormatting is wired even without direct api.formatSql
    const formatOnlyViaSvc = new SqlQuickFixService({
      monaco: {
        languages: { registerCodeActionProvider: vi.fn(() => ({ dispose: () => {} })) },
        editor: { EditorOption: { readOnly: 94 }, getEditors: () => [], getModels: () => [], registerCommand: vi.fn(() => ({ dispose: () => {} })) }
      } as never,
      api: { resolveStatement: vi.fn() } as never,
      documents: {
        get: () => undefined,
        getModel: () => undefined,
        languageContext: () => ({ documentId: 'doc-1', provider: 'sqlserver', suspended: false }) as never
      },
      connections: { get: () => undefined, isLive: () => false, subscribe: () => () => {} },
      sqlFormatting: { formatRangeDetailed: vi.fn() }
    })
    const mDirect = createFakeModel('select 1', 'sql')
    const directActions = await formatOnlyViaSvc.provideCodeActions(
      mDirect as never,
      { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
      { trigger: 1 } as never,
      makeToken().token as never
    )
    expect(directActions.actions.map(a => a.title)).toEqual(['Format Statement at Caret'])
    formatOnlyViaSvc.dispose()
  })
})
