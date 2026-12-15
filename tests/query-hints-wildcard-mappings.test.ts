import { describe, expect, it } from 'vitest'
import { expandStarTarget, findStarsInQuery } from '../src/shared/completion/expand-star'
import type { QueryHintItem } from '../src/shared/query-hints/facts'
import type { QueryHintsResult } from '../src/shared/query-hints/ipc'
import { stitchWildcardMappings } from '../src/renderer/src/editor/query-hint-wildcard-mappings'
import { columnTrace } from '../src/renderer/src/editor/query-hint-trace'
import { defaultSettings } from '../src/shared/settings/catalog'

const name = (value: string) => ({ value, evidence: 'syntax' as const })
const span = (start: number, length = 1) => ({ start, end: start + length })

function fixture(named = false) {
  const wildcardMatch = named ? 'name' as const : 'position' as const
  const star = { kind: 'star' as const, span: span(25), scope: 3, id: 4, source: 5 }
  const items: QueryHintItem[] = [
    { kind: 'scope', span: span(0, 90), id: 0, destination: ['dst'] },
    { kind: 'target', span: span(8), id: 1, scope: 0, name: name('left'), ordinal: 1 },
    { kind: 'target', span: span(10), id: 2, scope: 0, name: name('right'), ordinal: 2 },
    { kind: 'scope', span: span(15, 29), id: 3, parent: 0, wildcardMatch },
    star,
    { kind: 'source', span: span(35), id: 5, scope: 3, name: name('s'), local: true },
    { kind: 'scope', span: span(50, 39), id: 6, parent: 0, wildcardMatch, setOperator: 'union' },
    { kind: 'output', span: span(60), id: 7, scope: 6, name: name('b'), ordinal: 1 },
    { kind: 'output', span: span(75), id: 8, scope: 6, name: name('a'), ordinal: 2 }
  ]
  const facts: QueryHintsResult = { provider: 'bigquery', version: 3, items, edges: [], reasons: ['unknownWidth'], isIncomplete: true }
  const columns = ['a', 'b'].map((name, i) => ({
    name, sql: 'opaque', inputs: [{ sourceIndex: 0, name, ordinal: i + 1, span: span(35) }]
  }))
  return { items, facts, site: { star, columns, qualified: false } }
}

describe('wildcard mappings', () => {
  it.each([false, true])('joins verified arms and resolves incoming trace without guessing a wildcard root (named %s)', named => {
    const { facts, site } = fixture(named)
    const graph = stitchWildcardMappings(facts, [site], 100)
    expect(facts.edges).toEqual([])
    expect(facts.items[4]).toBe(site.star)
    expect(graph.edges.map(e => [e.kind, e.from, e.to])).toEqual([
      ['contributes', 5, 9], ['contributes', 5, 10],
      [named ? 'branchByName' : 'branch', 7, named ? 10 : 9],
      [named ? 'branchByName' : 'branch', 8, named ? 9 : 10],
      ['assigns', 9, 1], ['assigns', 10, 2]
    ])
    const trace = (caret: number) => columnTrace(graph, {
      settings: { ...defaultSettings, 'textEditor.queryHints.enabled': true, 'textEditor.queryHints.trace.mode': 'always' },
      caret, selection: { start: caret, end: caret }, explicit: true,
      view: { provider: 'bigquery', reveal: true }
    })
    expect(trace(25)).toBeUndefined()
    expect(trace(10)?.hops.map(h => h.span.start)).toEqual(expect.arrayContaining([10, 25, 35, named ? 60 : 75]))
  })

  it('omits every assignment and branch if any arm is unresolved, missing, mismatched or over budget', () => {
    for (const fault of ['missing', 'width', 'name', 'unresolved', 'over', 'differentOwner']) {
      const { facts, items, site } = fixture(true)
      if (fault === 'missing') items.splice(7)
      if (fault === 'width') items.pop()
      if (fault === 'name') site.columns[0].name = 'B'
      if (fault === 'unresolved') items.push({ kind: 'star', span: span(80), id: 15, scope: 6 })
      if (fault === 'differentOwner') site.star = { ...site.star }
      const graph = stitchWildcardMappings(facts, [site], fault === 'over' ? 9 : 100)
      expect(graph.edges.filter(e => e.kind !== 'contributes'), fault).toEqual([])
    }
  })

  it('links the exact replacement expression and never reuses its previous source on a mismatch', () => {
    const { facts, items, site } = fixture()
    items.push({ id: 50, kind: 'expression', scope: 3, span: span(28), name: name('a') })
    const star = { ...site.star, replacements: [50] }
    items[4] = star
    for (const start of [28, 29]) {
      const columns = [{ ...site.columns[0], replaced: true, replacementSpan: span(start) }, site.columns[1]]
      const graph = stitchWildcardMappings(facts, [{ ...site, star, columns }], 100)
      expect(graph.edges.filter(e => e.kind === 'contributes' && e.to === 51).map(e => e.from)).toEqual(start === 28 ? [50] : [])
    }
  })

  it('keeps original ordinals and paths for USING, removes EXCEPT and separates the REPLACE span', async () => {
    const sql = 'SELECT * EXCEPT (dropme) REPLACE (a.x + 2 AS x) FROM ds.One a JOIN ds.Two b USING (id)'
    const [star] = findStarsInQuery(sql, 'bigquery')
    const result = await expandStarTarget(star, {
      dialect: 'bigquery', defaults: { project: 'example-prj' },
      lookup: async requests => requests.map(({ path }) => ({
        path, state: 'ready' as const, truncated: false, object: { kind: 'bqTable', name: path[2], detailed: true },
        items: (path[2] === 'One' ? ['x', 'id', 'dropme'] : ['id', 'y']).map(name => ({ kind: 'bqColumn', name }))
      }))
    })
    expect(result.columns?.map(c => c.name)).toEqual(['id', 'x', 'y'])
    const [id, x, y] = result.columns!
    expect(id.inputs?.map(i => [i.sourceIndex, i.ordinal, i.path?.at(-1)])).toEqual([[0, 2, 'One'], [1, 1, 'Two']])
    expect(x.inputs).toBeUndefined()
    expect(sql.slice(x.replacementSpan!.start, x.replacementSpan!.end)).toBe('a.x + 2')
    expect(y.inputs?.[0]).toMatchObject({ sourceIndex: 1, ordinal: 2, name: 'y' })
  })
})
