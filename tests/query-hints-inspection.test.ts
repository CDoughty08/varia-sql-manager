import { describe, expect, it } from 'vitest'
import { inspectionLabels } from '../src/renderer/src/editor/query-hint-inspection'
import { queryHintGraphSchema, type QueryHintGraph } from '../src/shared/query-hints/facts'
import type { HintView } from '../src/shared/query-hints/visibility'
import { activeHintSettings, type ActiveHintId, type HintOverrides } from '../src/shared/settings/query-hints'

const definition = 'DECLARE @temp TABLE(id int)'
const insert = 'INSERT INTO @temp VALUES (1)'
const read = 'SELECT a.id FROM @temp a JOIN @temp b ON b.id=a.id'
const sql = [definition, insert, read].join(';\r\n')
const span = (fragment: string, text = sql, from = 0) => {
  const start = text.indexOf(fragment, from)
  return { start, end: start + fragment.length }
}
const name = (value: string) => ({ value, evidence: 'syntax' })
const temp = queryHintGraphSchema(sql).parse({
  provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
  items: [
    { kind: 'scope', id: 0, span: span(definition), identifier: span('@temp'), declaration: '@temp',
      declarationKind: 'tableVariable', columnsComplete: true, referencesComplete: true },
    { kind: 'output', id: 1, scope: 0, ordinal: 1, name: name('id'), span: span('id'), type: { value: { base: 'int' }, evidence: 'syntax' } },
    { kind: 'scope', id: 2, span: span(insert) },
    { kind: 'source', scope: 2, id: 3, usage: 'write', definitionId: 0, span: span('@temp', sql, span(insert).start) },
    { kind: 'scope', id: 4, span: span(read) },
    ...['@temp a', '@temp b'].map((site, i) => ({ kind: 'source', scope: 4, id: 5 + i, usage: 'read',
      definitionId: 0, span: span('@temp', sql, span(site).start) }))
  ]
})

const statement = 'SELECT 1 FROM Sales.Orders o JOIN Sales.Orders x ON 1=1'
const objects = queryHintGraphSchema(statement).parse({
  provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
  items: [
    { kind: 'scope', id: 0, span: span(statement, statement) },
    ...['o', 'x'].map((alias, i) => ({ kind: 'source', id: i + 1, scope: 0, name: name('Orders'), usage: 'read',
      span: span('Sales.Orders', statement, statement.indexOf('Sales.Orders ' + alias)),
      object: { path: ['db', 'Sales', 'Orders'], alias, kind: 'table', columns: 12, indexes: 0 } }))
  ]
})

function show(graph: QueryHintGraph, id: ActiveHintId, overrides: HintOverrides = {},
  caret = 0, selections: { start: number, end: number }[] = [], view: HintView = { provider: graph.provider }) {
  const settings: HintOverrides = {
    ...activeHintSettings.defaults, 'textEditor.queryHints.defaultMode': 'off',
    [`textEditor.queryHints.${id}.mode`]: 'always', ...overrides
  }
  return inspectionLabels(graph, { text: graph === temp ? sql : statement, caret, settings, view, selections })
}

describe('Query hint statement rows', () => {
  it('uses distinct statement roots for counts, with a navigable entry for each individual site', () => {
    const [reads] = show(temp, 'tempReads')
    expect(reads).toMatchObject({ id: 'tempReads', label: '@temp · 1 read statement', icon: 'references' })
    expect(reads.action?.kind === 'references' && reads.action.sources.map(item => item.id)).toEqual([5, 6])
    const [writes] = show(temp, 'tempWrites', { 'textEditor.queryHints.tempWrites.countBy': 'reference' })
    expect(writes.label).toBe('@temp · 1 write')
    expect(writes.action?.kind === 'references' && writes.action.sources.map(item => item.id)).toEqual([3])
    const atUses = show(temp, 'tempReads', {
      'textEditor.queryHints.tempReads.countBy': 'reference', 'textEditor.queryHints.tempReads.atDeclaration': false,
      'textEditor.queryHints.tempReads.atUses': true, 'textEditor.queryHints.appearance.icons': false
    })
    expect(atUses.map(row => row.anchor)).toEqual([3, 5, 6].map(i => temp.items[i].span.start))
    expect(atUses.every(row => row.label === '@temp · 2 reads' && !row.icon)).toBe(true)
    expect(show(temp, 'tempReads', { 'textEditor.queryHints.tempReads.tableVariables': false })).toEqual([])
  })

  it('keeps local schema, width and usage proofs independent and never synthesizes a zero', () => {
    expect(show(temp, 'tempSchema')).toMatchObject([{ id: 'tempSchema', action: { kind: 'schema', types: true } }])
    expect(show(temp, 'tempColumns')).toMatchObject([{ id: 'tempColumns', label: '@temp · 1 column', action: undefined }])
    const partial = { ...temp, items: temp.items.map(i => i.kind === 'scope' ? { ...i, columnsComplete: undefined } : i) }
    expect(show(partial, 'tempSchema')).toEqual([])
    expect(show(partial, 'tempReads')).toHaveLength(1)
    const incomplete = { ...temp, items: temp.items.map(i => i.kind === 'scope' ? { ...i, referencesComplete: undefined } : i) }
    expect(show(incomplete, 'tempWrites')).toEqual([])
    expect(show(incomplete, 'tempColumns')).toHaveLength(1)
  })

  it('anchors object facts and Peek at the aliased JOIN by default, independently of the CTE declaration', () => {
    const cte = 'sales AS (SELECT 1 AS id)'
    const text = 'WITH ' + cte + '\nSELECT o.id FROM sales\nJOIN dbo.Orders AS o ON o.id = sales.id'
    const join = span('dbo.Orders', text)
    const graph = queryHintGraphSchema(text).parse({
      provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
      items: [
        { kind: 'scope', id: 0, span: span(text, text), returnsRows: true },
        { kind: 'scope', id: 1, parent: 0, span: span(cte, text), declaration: 'sales', declarationKind: 'cte',
          identifier: span('sales', text), referencesComplete: true },
        { kind: 'source', id: 2, scope: 0, usage: 'read', name: name('sales'), definitionId: 1,
          span: span('sales', text, text.indexOf('FROM')) },
        { kind: 'source', id: 3, scope: 0, usage: 'read', name: name('Orders'), span: join,
          object: { path: ['db', 'dbo', 'Orders'], alias: 'o', kind: 'table', columns: 12, indexes: 2 } }
      ]
    })
    const rows = (overrides: HintOverrides = {}) => inspectionLabels(graph, {
      text, caret: 0, view: { provider: graph.provider }, selections: [], settings: { ...activeHintSettings.defaults, ...overrides }
    })
    const expected = (anchor: number) => [
      { id: 'cteReferences', anchor: text.indexOf('sales'), label: 'sales · 1 reference' },
      { id: 'objectKind', anchor, label: 'Orders AS o · table' },
      { id: 'objectColumns', anchor, label: 'Orders AS o · 12 columns' },
      { id: 'objectIndexes', anchor, label: 'Orders AS o · 2 indexes' },
      { id: 'objectPeek', anchor, label: 'Peek Orders AS o', action: { kind: 'peek', source: { id: 3, span: join } } }
    ]
    expect(rows()).toMatchObject(expected(join.start))
    expect(rows({ 'textEditor.queryHints.appearance.objectSite': 'statement' })).toMatchObject(expected(0))
  })

  it('applies filtering per site before first occurrence and keeps position distinct from the row anchor', () => {
    expect(show(objects, 'objectKind')).toMatchObject([{ anchor: objects.items[1].span.start, label: 'Orders AS o · table' }])
    expect(show(objects, 'objectColumns')).toMatchObject([{ label: 'Orders AS o · 12 columns' }])
    expect(show(objects, 'objectIndexes')).toMatchObject([{ label: 'Orders AS o · 0 indexes' }])
    expect(show(objects, 'objectColumns', { 'textEditor.queryHints.objectColumns.tables': false })).toEqual([])
    const rows = show(objects, 'objectPeek', { 'textEditor.queryHints.objectPeek.firstOnly': false })
    expect(rows.map(row => row.anchor)).toEqual(objects.items.slice(1).map(site => site.span.start))
    expect(rows.map(row => row.label)).toEqual(['Peek Orders AS o', 'Peek Orders AS x'])
    const [selected] = show(objects, 'objectPeek', { 'textEditor.queryHints.objectPeek.scope': 'selection',
      'textEditor.queryHints.objectPeek.qualification': 'full', 'textEditor.queryHints.appearance.objectSite': 'statement' }, 0, [objects.items[2].span])
    expect(selected).toMatchObject({ label: 'Peek db.Sales.Orders', anchor: 0, action: { kind: 'peek', source: { id: 2 } } })
  })

  it('honors provider, mute, demand, scope, smart, and reveal independently', () => {
    const reveal = { provider: 'sqlserver' as const, reveal: true }
    expect(show(objects, 'objectPeek', {}, 0, [], { ...reveal, muted: true })).toEqual([])
    expect(show(objects, 'objectPeek', {}, 0, [], { provider: 'bigquery' })).toEqual([])
    expect(show(objects, 'objectPeek', { 'textEditor.queryHints.objectPeek.sqlserver.mode': 'off' }, 0, [], reveal)).toEqual([])
    expect(show(objects, 'objectPeek', { 'textEditor.queryHints.objectPeek.mode': 'onDemand' })).toEqual([])
    expect(show(objects, 'objectPeek', { 'textEditor.queryHints.objectPeek.mode': 'onDemand' }, 0, [], reveal)).toHaveLength(1)
    const prefs = { 'textEditor.queryHints.tempSchema.mode': 'smart' } as const
    expect(show(temp, 'tempSchema', prefs, span(read).start)).toEqual([])
    expect(show(temp, 'tempSchema', prefs, span('@temp a').start)).toHaveLength(1)
    expect(show(temp, 'tempSchema', prefs, span('@temp', sql, span(read).start).end)).toHaveLength(1)
    expect(show(temp, 'tempSchema', prefs, span(definition).end)).toHaveLength(1)
    expect(show(temp, 'tempSchema', prefs, span(definition).end + 1)).toEqual([])
    expect(show(temp, 'tempSchema', { ...prefs, 'textEditor.queryHints.tempSchema.scope': 'statement' },
      span('@temp a').start, [], reveal)).toEqual([])
  })

  it('keeps quoted path segments separate and includes aliases when qualifying collisions', () => {
    const path = (id: number) => id === 1 ? ['db', 'Sales.Orders', 'Lines'] : ['db', 'Sales', 'Orders.Lines']
    const distinct = queryHintGraphSchema(statement).parse({ ...objects, items: objects.items.map(item =>
      item.kind === 'source' ? { ...item, object: { ...item.object, path: path(item.id) }, name: name(path(item.id)[2]) } : item) })
    const rows = show(distinct, 'objectPeek', { 'textEditor.queryHints.objectPeek.qualification': 'full' })
    expect(rows.map(row => row.label)).toEqual(['Peek db."Sales.Orders".Lines', 'Peek db.Sales."Orders.Lines"'])
    const collision = queryHintGraphSchema(statement).parse({ ...objects, items: objects.items.map(item =>
      item.kind === 'source' && item.id === 2 ? { ...item, object: { ...item.object, path: ['db', 'shop', 'Orders'], alias: 'x y' } } : item) })
    expect(show(collision, 'objectPeek', { 'textEditor.queryHints.objectPeek.qualification': 'alias' }).map(row => row.label))
      .toEqual(['Peek db.Sales.Orders AS o', 'Peek db.shop.Orders AS "x y"'])
  })

  it('takes the first proven count even when an earlier reference had no count', () => {
    const graph = queryHintGraphSchema(statement).parse({ ...objects, items: objects.items.map(item =>
      item.kind === 'source' && item.id === 1 ? { ...item, object: { ...item.object, columns: undefined, indexes: undefined } } : item) })
    const anchor = objects.items[2].span.start
    expect(show(graph, 'objectColumns', { 'textEditor.queryHints.objectColumns.qualification': 'short' }))
      .toMatchObject([{ anchor, label: 'Orders · 12 columns' }])
    expect(show(graph, 'objectIndexes')).toMatchObject([{ anchor, label: 'Orders AS x · 0 indexes' }])
  })
})
