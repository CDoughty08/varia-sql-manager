import { describe, expect, it } from 'vitest'
import { expandStarAtOffset } from '../src/shared/completion/expand-star'

const expand = (sql: string) => expandStarAtOffset(sql, sql.indexOf('*'), { dialect: 'bigquery', defaults: {} })
const left = '(SELECT 1 AS Id, 2 AS x, 3 AS a) l'
const right = '(SELECT 1 AS id, 4 AS b) r'
const extra = '(SELECT 1 AS ID, 2 AS x, 5 AS c) t'
const joined = left + ' FULL JOIN ' + right + ' USING (id)'

describe('GoogleSQL wildcard USING keys', () => {
  it.each([
    'SELECT * FROM ' + left + ' JOIN ' + right + ' USING (missing)',
    'SELECT * EXCEPT (x) FROM ' + left + ' JOIN ' + right + ' USING (x)',
    'SELECT * REPLACE (1 AS b) FROM ' + left + ' JOIN ' + right + ' USING (b)',
    'SELECT * FROM (SELECT 1 AS id, 2 AS Id) l JOIN ' + right + ' USING (id)',
    'SELECT * FROM ' + left + ' JOIN (SELECT 1 AS id, 2 AS Id) r USING (id)',
    'SELECT * FROM ' + left + ' JOIN ' + right + ' USING (id, ID)',
    'SELECT * FROM ' + left + ' JOIN ' + right + ' USING (id,)',
    'SELECT * FROM ' + left + ' JOIN ' + right + ' USING (id x)',
    'SELECT * FROM ' + left + ' JOIN ' + right + ' USING ()',
    'SELECT * FROM ' + left + ' CROSS JOIN ' + right + ' JOIN ' + extra + ' USING (id)',
    'SELECT * FROM ' + left + ' JOIN (' + right + ' CROSS JOIN ' + extra + ') USING (id)',
    'SELECT * FROM ' + joined + ' CROSS JOIN ' + extra,
    'SELECT * FROM ' + joined + ' JOIN (SELECT 1 AS c) t USING (id)',
    'SELECT * FROM (SELECT 10 AS v) a JOIN ' + right + ' JOIN ' + extra + ' USING (id) ON a.v = r.b',
    'SELECT * FROM ' + left + ' JOIN ' + right + ' JOIN (SELECT 1 AS c) t ON t.c = r.b USING (id)'
  ])('withholds both direct and propagated edits for %s', async sql => {
    for (const query of [sql, 'SELECT * FROM (' + sql + ') d']) {
      const result = await expand(query)
      expect(result.status).toBe('unresolvedSource')
      expect(result.replacement).toBeUndefined()
      expect(result.canRefresh).toBe(false)
    }
  })

  it('counts a prior coalescence once, retaining the outer key order and left spelling', async () => {
    const sql = 'SELECT * FROM ' + joined + ' LEFT JOIN ' + extra + ' USING (x, id)'
    expect((await expand(sql)).replacement).toBe('x, Id, l.a, r.b, t.c')
    expect((await expand('SELECT d.* FROM (' + sql + ') d')).replacement).toBe('d.x, d.Id, d.a, d.b, d.c')
    expect((await expand('SELECT * EXCEPT (x) REPLACE (7 AS Id) FROM ' + joined)).replacement).toBe('7 AS Id, l.a, r.b')
  })

  it('resolves the key in an ON subtree and keeps qualified references independent', async () => {
    const tail = ' JOIN (' + right + ' JOIN (SELECT 1 AS c) t ON t.c = r.b) USING (id)'
    expect((await expand('SELECT * FROM ' + left + tail)).replacement).toBe('Id, l.x, l.a, r.b, t.c')
    expect((await expand('SELECT l.* FROM ' + left + ' JOIN ' + right + ' USING (missing)')).replacement).toBe('l.Id, l.x, l.a')
  })

  it.each([joined, '(SELECT 1 AS keep) k'])('bounds repeated excluded columns after %s in direct and nested stars', async initial => {
    const names = Array.from({ length: 1000 }, (_, i) => 'v' + i)
    const definition = 'WITH wide AS (SELECT ' + names.map(name => '1 AS ' + name).join(', ') + ') '
    const repeated = Array.from({ length: 180 }, (_, i) => ' CROSS JOIN wide w' + i).join('')
    const query = 'SELECT * EXCEPT (' + names.join(', ') + ') FROM ' + initial + repeated
    for (const sql of [definition + query, definition + 'SELECT * FROM (' + query + ') d']) {
      const result = await expand(sql)
      expect(result.status).toBe('capExceeded')
      expect(result.budgetExceeded).toBe(true)
      expect(result.replacement).toBeUndefined()
    }
  })
})
