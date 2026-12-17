import { describe, expect, it, vi } from 'vitest'
import { expandStarAtOffset, findStarsInQuery } from '../src/shared/completion/expand-star'
import type { IndexLookup } from '../src/shared/completion/model'
import { resolveHotStars } from '../src/renderer/src/editor/query-hint-stars'

const defaults = { project: 'billing', dataset: 'sales' }
async function expand(sql: string, at = sql.lastIndexOf('*')) {
  const lookup = vi.fn<IndexLookup>(async requests => requests.map(({ path }) => ({
    path, state: 'ready', truncated: false, object: { name: path[2], kind: 'bqTable', detailed: true },
    items: ['id', 'amount'].map(name => ({ name, kind: 'bqColumn' }))
  })))
  const result = await expandStarAtOffset(sql, at, { dialect: 'bigquery', defaults, lookup })
  return { replacement: result.replacement, paths: lookup.mock.calls.flatMap(([batch]) => batch.map(request => request.path)) }
}

describe('GoogleSQL wildcard source identity', () => {
  it('does not look through intervening CTEs when folded declarations collide', async () => {
    const sql = 'WITH c AS (SELECT 1 AS x), d AS (SELECT * FROM c), C AS (SELECT * FROM dbo.t) SELECT * FROM d CROSS JOIN C'
    for (const at of [sql.indexOf('*'), sql.lastIndexOf('*')]) {
      const lookup = vi.fn()
      const result = await expandStarAtOffset(sql, at, { dialect: 'sqlserver', defaults: { database: 'Sales' }, lookup })
      expect(result.replacement).toBeUndefined()
      expect(lookup).not.toHaveBeenCalled()
    }
  })

  it.each([
    'SELECT [i].* FROM (SELECT 1 AS x) AS [I] CROSS JOIN (SELECT 2 AS y) AS [İ]',
    'WITH [İ] AS (SELECT 1 AS x) SELECT * FROM [i]',
    'WITH [ı] AS (SELECT 1 AS x) SELECT * FROM [I]',
    'WITH [Résumé] AS (SELECT 1 AS x) SELECT * FROM resume',
    'WITH [あ] AS (SELECT 1 AS x) SELECT * FROM [ア]',
    'WITH [か] AS (SELECT 1 AS x) SELECT * FROM [ｶ]',
    'WITH [Straẞe] AS (SELECT 1 AS x) SELECT * FROM [Strasse]'
  ])('does not guess the SQL Server collation for %s', async sql => {
    const lookup = vi.fn()
    const result = await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'sqlserver', defaults: { database: 'Sales' }, lookup })
    expect(result.replacement).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })

  it.each(['sqlserver', 'bigquery'] as const)('abandons a too-deep join without losing neighboring %s statements', dialect => {
    const sibling = 'SELECT * FROM (SELECT 0 AS n) a'
    const inner = '(SELECT 2 AS b) r CROSS JOIN (SELECT 3 AS c) s'
    const deep = 'SELECT * FROM (SELECT 1 AS a) l CROSS JOIN ' + '('.repeat(70) + inner + ')'.repeat(70)
    const script = [sibling, deep, sibling].join('; ')
    expect(findStarsInQuery(script, dialect).map(star => star.span.start)).toEqual([script.indexOf('*'), script.lastIndexOf('*')])
  })

  it('limits nested alias scans even when each star selects only one source', async () => {
    const stars = Array.from({ length: 500 }, () => 'a0.*').join(', ')
    const sources = Array.from({ length: 350 }, (_, i) => 't a' + i).join(', ')
    const sql = 'WITH t AS (SELECT 1 AS x) SELECT * FROM (SELECT ' + stars + ' FROM ' + sources + ') d'
    const result = await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'bigquery', defaults })
    expect(result.budgetExceeded).toBe(true)
    expect(result.replacement).toBeUndefined()
  })

  it('registers forward references in WITH RECURSIVE before probing a same-named permanent table', async () => {
    const sql = 'WITH RECURSIVE a AS (SELECT * FROM b), b AS (SELECT 1 AS x) SELECT * FROM a'
    for (const at of [sql.indexOf('*'), sql.lastIndexOf('*')])
      expect(await expand(sql, at)).toEqual({ replacement: 'x', paths: [] })
    const cycle = 'WITH RECURSIVE a AS (SELECT * FROM b), b AS (SELECT * FROM a) SELECT * FROM a'
    expect(await expand(cycle)).toEqual({ replacement: undefined, paths: [] })
    const ordinary = sql.replace('WITH RECURSIVE', 'WITH')
    expect((await expand(ordinary, ordinary.indexOf('*'))).paths).toEqual([['billing', 'sales', 'b']])
  })

  it('retains implicit aliases after GoogleSQL array constructors and subscripts', async () => {
    for (const expr of ['[1, 2]', 'ARRAY<INT64>[1, 2]', '[1, 2][OFFSET(0)]'])
      expect(await expand('SELECT * FROM (SELECT ' + expr + ' nums) d')).toEqual({ replacement: 'nums', paths: [] })
  })

  it('bounds cumulative USING and pipe work per statement and discards partial results only for that statement', async () => {
    const first = 'SELECT * FROM (SELECT 1 AS x) q; '
    const last = '; SELECT * FROM (SELECT 2 AS y) q'
    const chain = ' JOIN t USING(k)'.repeat(400)
    for (const middle of [
      'SELECT 1 FROM t' + chain,
      'SELECT * FROM t' + chain,
      'WITH d AS (SELECT * FROM t) SELECT * FROM d' + chain,
      'FROM t' + ' |> JOIN t USING(k)'.repeat(400) + ' |> SELECT *'
    ]) {
      const sql = first + middle + last
      expect(findStarsInQuery(sql, 'bigquery').map(site => site.span.start)).toEqual([sql.indexOf('*'), sql.lastIndexOf('*')])
    }
  })

  it('does not reconstitute a changed pipe input from the right side of a later join', async () => {
    const left = 'FROM (SELECT 1 AS a) AS l'
    const join = ' |> CROSS JOIN (SELECT 2 AS c) AS r'
    const select = ' |> SELECT *'
    for (const change of [' |> EXTEND 7 AS b', ' |> EXTEND 7 AS b |> AS t |> WHERE TRUE', ' |> RENAME a AS n']) {
      const pipe = left + change + join + select
      expect(await expand(pipe)).toEqual({ replacement: undefined, paths: [] })
      expect(await expand('SELECT * FROM (' + pipe + ') d', 7)).toEqual({ replacement: undefined, paths: [] })
      expect(await expand('SELECT * FROM ((' + pipe + ')) d', 7)).toEqual({ replacement: undefined, paths: [] })
      expect((await expand(left + change + join + ' |> CROSS JOIN sales.another' + select)).paths).toEqual([])
    }
    expect(await expand(left + ' |> WHERE TRUE' + join + select)).toEqual({ replacement: 'l.a, r.c', paths: [] })
    expect(await expand('SELECT * FROM (' + left + join + select + ') d', 7)).toEqual({ replacement: 'a, c', paths: [] })
    expect(await expand('SELECT * FROM ((SELECT 1 AS n)) d')).toEqual({ replacement: 'n', paths: [] })
  })

  it('does not publish an AS VALUE alias or a superseded projection as the outer shape', async () => {
    const value = 'SELECT AS VALUE STRUCT(1 AS id, 2 AS amount) AS id'
    for (const sql of [
      'SELECT * FROM (' + value + ') d',
      'WITH d AS (' + value + ') SELECT * FROM d',
      'SELECT * FROM (SELECT DISTINCT AS VALUE 1 AS lost) d',
      value + ' |> SELECT *',
      'SELECT AS VALUE * FROM (SELECT 1 AS id) d |> SELECT *',
      'SELECT * FROM (SELECT 1 AS id |> SELECT id AS changed) d',
      'WITH d AS (SELECT 1 AS id |> EXTEND 2 AS amount) SELECT * FROM d'
    ]) expect(await expand(sql), sql).toEqual({ replacement: undefined, paths: [] })
    expect(await expand('SELECT * FROM (SELECT AS STRUCT 1 AS id, 2 AS amount) d'))
      .toEqual({ replacement: 'id, amount', paths: [] })
    expect(await expand('SELECT * FROM (SELECT 1 AS id |> WHERE id > 0) d'))
      .toEqual({ replacement: 'id', paths: [] })
  })

  it('never borrows column order from the first input to a name-based set', async () => {
    for (const set of [
      'SELECT 1 AS x, 2 AS y UNION ALL BY NAME ON (y, x) SELECT 3 AS x, 4 AS y',
      'SELECT 1 AS x, 2 AS y UNION ALL CORRESPONDING SELECT 3 AS x',
      'SELECT x FROM (SELECT 1 AS x) FULL OUTER UNION ALL BY NAME SELECT 2 AS y',
      'SELECT 1 AS x, 2 AS y UNION DISTINCT STRICT CORRESPONDING BY (y, x) SELECT 3 AS x, 4 AS y'
    ]) expect(await expand('WITH u AS (' + set + ') SELECT * FROM u'), set).toEqual({ replacement: undefined, paths: [] })
    expect(await expand('SELECT * FROM (SELECT 1 AS x UNION ALL SELECT 2 AS y) u'))
      .toEqual({ replacement: 'x', paths: [] })
  })

  it('keeps a dotted CTE distinct from its suffix and from a separately qualified object', async () => {
    const cte = 'WITH `s.c` AS (SELECT 1 AS id) SELECT a.* FROM '
    expect(await expand(cte + 'c a CROSS JOIN ds.T t')).toEqual({
      replacement: 'a.id, a.amount', paths: [['billing', 'sales', 'c']]
    })
    expect(await expand(cte + 's.c a')).toEqual({ replacement: 'a.id, a.amount', paths: [['billing', 's', 'c']] })
    expect(await expand(cte + '`s.c` a')).toEqual({ replacement: undefined, paths: [] })
    expect(await expand('WITH `s.c` AS (SELECT 1 AS id), c AS (SELECT 2 AS n) SELECT * FROM c'))
      .toEqual({ replacement: 'n', paths: [] })
  })

  it('uses a dotted range alias as one quoted name for both the hint and Quick Fix', async () => {
    const sql = 'SELECT `s.c`.* FROM (SELECT 1 AS n) AS `s.c` CROSS JOIN ds.t c'
    const targets = findStarsInQuery(sql, 'bigquery')
    const [hot] = await resolveHotStars({
      version: 1, provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: [],
      items: [
        { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
        { kind: 'source', id: 1, scope: 0, span: { start: sql.indexOf('('), end: sql.indexOf(' CROSS') },
          local: true, name: { value: 's.c', evidence: 'syntax' } },
        { kind: 'star', id: 2, span: { start: 7, end: sql.indexOf(' FROM') }, scope: 0, source: 1 }
      ]
    }, targets, defaults, sql.length, 200, () => true)
    expect(hot.columns.map(c => c.sql)).toEqual(['`s.c`.n'])
    expect(await expand(sql)).toEqual({ replacement: '`s.c`.n', paths: [] })
    expect(await expand(sql.replace('`s.c`.*', 'c.*'))).toEqual({ replacement: 'c.id, c.amount', paths: [['billing', 'ds', 't']] })
  })

  it.each([
    'SELECT * FROM `sales.ord\\x65rs`',
    'SELECT * FROM `sales.orders',
    'WITH `\\x63` AS (SELECT 1 AS n) SELECT * FROM c',
    'SELECT * FROM (SELECT 1 AS n) `s.\\x63` CROSS JOIN ds.T t',
    'SELECT `\\x63`.* FROM ds.T x63'
  ])('does not guess a name from %s', async sql => {
    expect(await expand(sql)).toEqual({ replacement: undefined, paths: [] })
  })

  const source = '(SELECT [STRUCT(1 AS id, 2 AS amount)] AS details) o'
  it.each([
    'SELECT d.* FROM ' + source + ', o.details d',
    'SELECT d.* FROM ' + source + ' CROSS JOIN `O`.details AS d',
    'SELECT d.* FROM ' + source + ', o.a.details d',
    'SELECT d.* FROM ' + source + ', (o.details d JOIN ds.T t ON d.id = t.id)',
    'FROM ' + source + ' |> CROSS JOIN o.details d |> SELECT d.*',
    'FROM ' + source + ' CROSS JOIN (SELECT 7 AS n) r |> AS bundle |> CROSS JOIN bundle.details d |> SELECT d.*',
    'FROM ' + source + ' CROSS JOIN (SELECT 7 AS n) r |> AS bundle |> WHERE EXISTS (SELECT d.* FROM bundle.details d) |> SELECT 1',
    'FROM ' + source + ' |> EXTEND 7 AS b |> WHERE EXISTS (SELECT d.* FROM o.details d) |> SELECT 1',
    'FROM ' + source + ' |> WHERE (SELECT AS STRUCT d.* FROM o.details d LIMIT 1).id = 1 |> SELECT o.details',
    'FROM ' + source + ' |> EXTEND (SELECT AS STRUCT d.* FROM o.details d LIMIT 1) AS nested |> SELECT nested',
    'FROM ' + source + ' |> ORDER BY (SELECT AS STRUCT d.* FROM o.details d LIMIT 1).id |> SELECT o.details',
    'SELECT (SELECT AS STRUCT d.* FROM o.details d) FROM ' + source,
    'SELECT 1 FROM ' + source + ' WHERE EXISTS (SELECT d.* FROM o.details d)',
    'WITH c AS (SELECT d.* FROM ' + source + ', o.details d) SELECT * FROM c'
  ])('cannot substitute a catalog table for an implicit UNNEST in %s', async sql => {
    expect(await expand(sql)).toEqual({ replacement: undefined, paths: [] })
  })

  it('retains independent qualified sources with a matching suffix or a different scope', async () => {
    for (const sql of [
      'SELECT d.* FROM ' + source + ', `o.details` d',
      'SELECT d.* FROM ds.T o2, o.details d',
      'SELECT d.* FROM o.details d, ds.T o',
      'SELECT 1 FROM ds.T o UNION ALL SELECT d.* FROM o.details d'
    ]) expect(await expand(sql)).toEqual({ replacement: 'd.id, d.amount', paths: [['billing', 'o', 'details']] })
    expect(await expand('SELECT o.* FROM ' + source + ', o.details d')).toEqual({ replacement: 'o.details', paths: [] })
  })

  it('preserves default-dependent lookups only when proven at the statement', async () => {
    const list = "SET (x, @@dataset_id) = (1, 'other'); "
    const before = 'SELECT * FROM orders; ' + list
    expect((await expand(before)).paths).toEqual([['billing', 'sales', 'orders']])
    expect(await expand(list + 'SELECT * FROM orders')).toEqual({ replacement: undefined, paths: [] })
    expect((await expand(list + 'SELECT * FROM sales.orders')).paths).toEqual([['billing', 'sales', 'orders']])
    const project = "SET (@@dataset_project_id, x) = ('another', 1); "
    expect((await expand('SELECT * FROM sales.orders; ' + project)).paths).toEqual([['billing', 'sales', 'orders']])
    expect(await expand('SELECT * FROM orders; ' + project)).toEqual({ replacement: undefined, paths: [] })
    expect(await expand(project + 'SELECT * FROM sales.orders')).toEqual({ replacement: undefined, paths: [] })
    expect((await expand(project + 'SELECT * FROM `example.com:proj.sales.orders`')).paths)
      .toEqual([['example.com:proj', 'sales', 'orders']])
    expect((await expand('SET x = @@dataset_id; /* SET @@dataset_project_id */ SELECT * FROM orders')).paths)
      .toEqual([['billing', 'sales', 'orders']])
  })

  it('tracks temporary shadows without masking distinct tables or subsequent direct CTEs', async () => {
    const temp = 'CREATE OR REPLACE TEMPORARY TABLE `_SESSION.orders` AS SELECT 1 AS id; '
    expect(await expand(temp + 'SELECT * FROM Orders')).toEqual({ replacement: undefined, paths: [] })
    expect(await expand('CREATE TEMP TABLE IF NOT EXISTS orders (id INT64); SELECT * FROM orders'))
      .toEqual({ replacement: undefined, paths: [] })
    expect(await expand('SELECT * FROM _SESSION.orders')).toEqual({ replacement: undefined, paths: [] })
    expect((await expand('SELECT * FROM orders; ' + temp)).paths).toEqual([['billing', 'sales', 'orders']])
    expect((await expand(temp + 'SELECT * FROM sales.orders')).paths).toEqual([['billing', 'sales', 'orders']])
    expect((await expand(temp + 'SELECT * FROM customers')).paths).toEqual([['billing', 'sales', 'customers']])
    expect(await expand(temp + 'WITH orders AS (SELECT 1 AS n) SELECT * FROM orders')).toEqual({ replacement: 'n', paths: [] })
    expect(await expand("EXECUTE IMMEDIATE 'CREATE TEMP TABLE orders AS SELECT 1'; SELECT * FROM orders"))
      .toEqual({ replacement: undefined, paths: [] })
  })
})
