import { describe, expect, it, vi } from 'vitest'
import { expandStarAtOffset, expandStarTarget, findStarsInQuery } from '../src/shared/completion/expand-star'
import type { IndexLookup } from '../src/shared/completion/model'

const defaults = { project: 'billing', dataset: 'sales' }
const locals = 'WITH a AS (SELECT 10 AS v), b AS (SELECT 1 AS k, 2 AS x), c AS (SELECT 1 AS k, 3 AS y) '
const nested = 'a CROSS JOIN (b JOIN c USING (k))'

async function expand(sql: string) {
  const lookup = vi.fn<IndexLookup>(async requests => requests.map(({ path }) => ({
    path, state: 'ready', truncated: false, object: { name: path[2], kind: 'bqTable', detailed: true },
    items: (path[2] === 'a' ? ['v'] : ['k', path[2] === 'b' ? 'x' : 'y']).map(name => ({ name, kind: 'bqColumn' }))
  })))
  const outer = sql.startsWith('WITH') ? sql.lastIndexOf('*') : sql.indexOf('*')
  const result = await expandStarAtOffset(sql, outer, { dialect: 'bigquery', defaults, lookup })
  return { status: result.status, replacement: result.replacement, paths: lookup.mock.calls.flatMap(([batch]) => batch.map(({ path }) => path[2])) }
}

describe('Wildcard column references', () => {
  it.each([
    'SELECT d.* FROM (SELECT 1 AS a, 2 AS a) AS d',
    'SELECT * FROM (SELECT 1 AS a, 2 AS A) d',
    'WITH d AS (SELECT 1 AS a, 2 AS A) SELECT d.* FROM d',
    'SELECT * FROM (SELECT 1 AS a) CROSS JOIN (SELECT 2 AS A) q',
    'SELECT * FROM (SELECT p.*, q.* FROM (SELECT 1 AS a) p CROSS JOIN (SELECT 2 AS A) q) d',
    'SELECT d.* EXCEPT (x) FROM (SELECT 1 AS a, 2 AS A, 3 AS x) AS d'
  ])('declines names that cannot be addressed even with the source alias in %s', async sql => {
    expect(await expand(sql)).toEqual({ status: 'unresolvedSource', replacement: undefined, paths: [] })
  })

  it('checks only retained names within each source, respecting SQL Server case', async () => {
    expect((await expand('SELECT d.* EXCEPT (a) FROM (SELECT 1 AS a, 2 AS A, 3 AS x) d')).replacement).toBe('d.x')
    expect((await expand('SELECT * FROM (SELECT 1 AS a) p CROSS JOIN (SELECT 2 AS A) q')).replacement).toBe('p.a, q.A')
    const sql = 'SELECT d.* FROM (SELECT 1 AS a, 2 AS A) d'
    expect((await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'sqlserver', defaults: {} })).replacement).toBe('d.a, d.A')
  })

  it.each([
    locals + 'SELECT * FROM ' + nested,
    'SELECT * FROM ' + nested,
    'SELECT * FROM (SELECT * FROM ' + nested + ') d',
    'WITH d AS (SELECT * FROM ' + nested + ') SELECT d.* FROM d',
    'WITH d AS (SELECT * FROM ' + nested + '), e AS (SELECT * FROM d) SELECT * FROM e'
  ])('declines unproven USING order before catalog lookup in %s', async sql => {
    expect(await expand(sql)).toEqual({ status: 'unresolvedSource', replacement: undefined, paths: [] })
  })

  it('never reinterprets a STRUCT wildcard as another input with a matching table path', async () => {
    const from = ' FROM (SELECT STRUCT(1 AS inner_col) AS payload) s CROSS JOIN `s.payload`'
    const nested = 'SELECT s.payload.*' + from
    for (const sql of [nested, 'SELECT * FROM (' + nested + ') d', 'SELECT * FROM (SELECT 1 AS x, s.payload.*' + from + ') d']) {
      expect((await expand(sql)).replacement).toBeUndefined()
    }
    expect((await expand('SELECT `s.payload`.* FROM (SELECT 1 AS x) AS `s.payload`')).replacement).toBe('`s.payload`.x')
    const one = 'SELECT k.b.* FROM `k.b`'
    for (const sql of [one, 'SELECT * FROM (' + one + ') d', 'SELECT * FROM (SELECT 1 AS n, k.b.* FROM `k.b`) d'])
      expect((await expand(sql)).replacement).toBeUndefined()
    expect((await expand('SELECT sales.b.* FROM `sales.b`')).replacement).toBe('b.k, b.x')
  })

  it.each(['INTERVAL 1 DAY', "INTERVAL '1-2' YEAR TO MONTH", "DATE '2000-01-01' + INTERVAL 1 YEAR", 'SUM(x) OVER w'])(
    'never uses a trailing word of %s as an output alias', async expression => {
      expect((await expand('SELECT * FROM (SELECT ' + expression + ', 2 AS b) d')).replacement).toBeUndefined()
      expect((await expand('SELECT * FROM (SELECT ' + expression + ' AS x, 2 AS b) d')).replacement).toBe('x, b')
    })

  it.each(['NEXT VALUE FOR seq', 'date_col AT TIME ZONE zone_column'])('requires a real SQL Server alias for %s', async expression => {
    const sql = 'SELECT * FROM (SELECT ' + expression + ', 2 AS b) d'
    expect((await expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'sqlserver', defaults: {} })).replacement).toBeUndefined()
    const named = sql.replace(', 2 AS b', ' AS n, 2 AS b')
    expect((await expandStarAtOffset(named, named.indexOf('*'), { dialect: 'sqlserver', defaults: {} })).replacement).toBe('n, b')
  })

  it('applies REPLACE to one coalesced key but not to independent outputs', async () => {
    const sql = locals + 'SELECT * REPLACE (7 AS k) FROM b JOIN c '
    expect((await expand(sql + 'USING (k)')).replacement).toBe('7 AS k, b.x, c.y')
    expect((await expand(sql + 'ON b.k = c.k')).replacement).toBeUndefined()
  })

  it('requires a proven left prefix, even when join indices are missing', async () => {
    const [target] = findStarsInQuery(locals + 'SELECT * FROM b JOIN c USING (k)', 'bigquery')
    const block = { ...target.block, usingJoins: [{ columns: ['unknown'], sourceIndices: [] }] }
    expect((await expandStarTarget({ ...target, block }, { dialect: 'bigquery', defaults })).status).toBe('unresolvedSource')
  })

  it('preserves qualified projections and proven left-prefix key order', async () => {
    expect((await expand(locals + 'SELECT * FROM (b JOIN c USING (k)) CROSS JOIN a')).replacement).toBe('k, b.x, c.y, a.v')
    expect((await expand(locals + 'SELECT * FROM b JOIN c USING (k)')).replacement).toBe('k, b.x, c.y')
    for (const sql of [
      'SELECT b.* FROM ' + nested,
      'WITH d AS (SELECT b.* FROM ' + nested + ') SELECT d.* FROM d'
    ]) expect(await expand(sql)).toEqual({ status: 'ok', replacement: sql.startsWith('WITH') ? 'd.k, d.x' : 'b.k, b.x', paths: ['b'] })
  })
})
