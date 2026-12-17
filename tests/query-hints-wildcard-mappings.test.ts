import { describe, expect, it } from 'vitest'
import { expandStarTarget, findStarsInQuery } from '../src/shared/completion/expand-star'
import { queryHintLimits, validHintGraph, type QueryHintItem } from '../src/shared/query-hints/facts'
import type { QueryHintsResult } from '../src/shared/query-hints/ipc'
import { stitchWildcardMappings } from '../src/renderer/src/editor/query-hint-wildcard-mappings'
import { columnTrace } from '../src/renderer/src/editor/query-hint-trace'
import { projectionLabels } from '../src/renderer/src/editor/query-hint-projections'
import { resolveHotStars } from '../src/renderer/src/editor/query-hint-stars'
import type { HintOverrides } from '../src/shared/settings/query-hints'
import { defaultSettings } from '../src/shared/settings/catalog'

const name = (value: string) => ({ value, evidence: 'syntax' as const })
const span = (start: number, length = 1) => ({ start, end: start + length })
const locate = (sql: string) => (token: string) => span(sql.indexOf(token), token.length)
const link = (from: number, to: number) => ({ from, to, kind: 'contributes' as const, evidence: 'syntax' as const })
async function resolve(sql: string, facts: QueryHintsResult, limit = 100) {
  const sites = await resolveHotStars(facts, findStarsInQuery(sql, facts.provider), { database: 'db' }, sql.length, 200, () => true)
  expect(sites).toHaveLength(1)
  return stitchWildcardMappings(facts, sites, limit)
}
function lineage(graph: QueryHintsResult, anchor: number, settings: HintOverrides = {}) {
  return projectionLabels(graph, {
    text: '', caret: anchor, selections: [], view: { provider: graph.provider },
    settings: { ...defaultSettings, 'textEditor.queryHints.enabled': true, 'textEditor.queryHints.lineage.mode': 'always',
      'textEditor.queryHints.lineage.summarize': false, ...settings }
  }).filter(label => label.id === 'lineage' && label.span.start === anchor).map(label => label.label)
}
function trace(graph: QueryHintsResult, caret: number) {
  return columnTrace(graph, {
    settings: { ...defaultSettings, 'textEditor.queryHints.enabled': true, 'textEditor.queryHints.trace.mode': 'always' },
    caret, selection: { start: caret, end: caret }, explicit: true, view: { provider: graph.provider, reveal: true }
  })
}

function fixture(named = false, firstName = 'a', matchedName = firstName) {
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
    { kind: 'output', span: span(75), id: 8, scope: 6, name: name(matchedName), ordinal: 2 }
  ]
  const facts: QueryHintsResult = { provider: 'bigquery', version: 3, items, edges: [], reasons: ['unknownWidth'], isIncomplete: true }
  const columns = [firstName, 'b'].map((name, i) => ({
    name, sql: 'opaque', inputs: [{ sourceKind: 'cte' as const, sourceIndex: 0, name, ordinal: i + 1, span: span(35) }]
  }))
  return { items, facts, site: { star, columns, qualified: false } }
}

describe('wildcard mappings', () => {
  function risks(graph: QueryHintsResult, settings: HintOverrides = {}) {
    return projectionLabels(graph, {
      text: '', caret: 0, selections: [], view: { provider: graph.provider },
      settings: { ...defaultSettings, 'textEditor.queryHints.enabled': true, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.implicitConversion.mode': 'always', 'textEditor.queryHints.narrowing.mode': 'always', ...settings }
    }).map(x => x.label)
  }

  it('maps an indexed wildcard into narrower SQL Server columns with independent filters and no guessed type', () => {
    const { items, facts, site } = fixture()
    const path = ['db', 'dbo', 'incoming']
    const capacity = (size: number) => ({ base: 'varchar', capacity: { size, unit: 'bytes' as const } })
    const source = items[5]
    if (source.kind !== 'source') throw Error('Missing source')
    const mapped: QueryHintsResult = {
      ...facts, provider: 'sqlserver', attachSequence: 1,
      items: [...items.slice(0, 5).map(node => node.kind === 'target'
        ? { ...node, type: { value: capacity(3), evidence: 'index' as const } } : node), { ...source, local: undefined, path }],
      projections: [{ path, columns: ['a', 'b'], dataTypes: [capacity(6), null], types: ['varchar(90)', 'int'] }]
    }
    const expand = (parts: string[]) => ({ ...site, columns: site.columns.map(c => ({
      ...c, inputs: c.inputs.map(input => ({ ...input, sourceKind: 'object' as const, path: parts }))
    })) })
    const joined = stitchWildcardMappings(mapped, [expand(path)], 100)
    expect(risks(joined, { 'textEditor.queryHints.implicitConversion.mode': 'off' })).toEqual(['#1 a · Width risk · varchar(6) → varchar(3) · bytes'])
    expect(risks(joined, { 'textEditor.queryHints.narrowing.mode': 'off' })).toEqual(['#1 a · Implicit write · varchar(6) → varchar(3)'])
    expect(risks(joined, { 'textEditor.queryHints.localInference': false })).toEqual([])
    expect(risks(stitchWildcardMappings(mapped, [expand(['db', 'dbo', 'Incoming'])], 100))).toEqual([])
    expect(risks(stitchWildcardMappings(mapped, [expand(path)], 6))).toEqual([])
    expect(risks(mapped)).toEqual([])
    const money = stitchWildcardMappings({
      ...mapped, projections: [{ path, columns: ['a', 'b'], dataTypes: [{ base: 'money' }, null] }],
      items: mapped.items.map(node => node.kind === 'target'
        ? { ...node, type: { value: { base: 'smallmoney' }, evidence: 'index' as const } } : node)
    }, [expand(path)], 100)
    expect(risks(money, { 'textEditor.queryHints.implicitConversion.mode': 'off' })).toEqual(['#1 a · Precision risk · money → smallmoney'])
  })

  it('uses syntax-proven casts beside and opposite a SQL Server star without calling the cast a column', () => {
    const { items, facts, site } = fixture()
    const path = ['db', 'dbo', 'incoming']
    const source = items[5]
    if (source.kind !== 'source') throw Error('Missing source')
    const type = (base: string) => ({ value: { base }, evidence: 'syntax' as const })
    const cast = { kind: 'output' as const, span: span(60), id: 7, scope: 6, ordinal: 1,
      type: type('bigint'), form: 'cast' as const }
    const mapped: QueryHintsResult = { ...facts, provider: 'sqlserver', attachSequence: 1,
      items: [...items.slice(0, 2), ...items.slice(3, 5), { ...source, local: undefined, path }, items[6], cast],
      projections: [{ path, columns: ['a'], dataTypes: [{ base: 'smallint' }] }] }
    const expanded = [{ ...site, columns: [{ ...site.columns[0], inputs: [
      { ...site.columns[0].inputs[0], sourceKind: 'object' as const, path }
    ] }] }]
    expect(risks(stitchWildcardMappings(mapped, expanded, 100))).toEqual(['#1 a · Implicit set operation · smallint → bigint'])
    const beside: QueryHintsResult = { ...mapped, items: [
      ...items.slice(0, 5).map(node => node.kind === 'target' && node.ordinal === 2 ? { ...node, type: type('tinyint') } : node),
      { ...cast, scope: 3, span: span(28), ordinal: undefined }, { ...source, local: undefined, path }
    ] }
    const write = stitchWildcardMappings(beside, expanded, 100)
    expect(risks(write, { 'textEditor.queryHints.implicitConversion.mode': 'off' })).toEqual(['Precision risk · bigint → tinyint'])
    expect(risks(write, { 'textEditor.queryHints.implicitConversion.columnOnly': true,
      'textEditor.queryHints.narrowing.columnOnly': true })).toEqual([])
  })

  async function googleWrite(qualified: boolean, idType: string | null, replace = false) {
    const path = ['sample-project', 'db', 'Items']
    const table = '`sample-project.db.Items`'
    const cte = 'Items AS (SELECT 1 AS id)'
    const star = (qualified ? 'r.* EXCEPT (dropme, id)' : '* EXCEPT (dropme)') + (replace ? " REPLACE ('ok' AS title)" : '')
    const select = 'SELECT ' + star + ' FROM Items l JOIN ' + table + ' r USING (id)'
    const columns = qualified ? ['short_name', 'qty'] : ['key_col', 'short_name', 'qty']
    const sql = 'INSERT INTO dst (' + columns.join(', ') + ') WITH ' + cte + ' ' + select
    const at = locate(sql)
    const facts: QueryHintsResult = {
      provider: 'bigquery', attachSequence: 1, version: 1, reasons: ['unknownWidth'], isIncomplete: true, edges: [],
      items: [
        { id: 0, kind: 'scope', span: at(sql), destination: ['dst'] },
        ...columns.map((col, i) => ({
          id: i + 1, kind: 'target' as const, scope: 0, span: at(col), ordinal: i + 1, name: name(col),
          type: { evidence: 'index' as const, value: col === 'short_name'
            ? { base: 'STRING', capacity: { unit: 'characters' as const, size: 3 } } : { base: 'NUMERIC' } }
        })),
        { id: 4, kind: 'scope', parent: 0, span: at(cte), declarationKind: 'cte', declaration: 'Items', identifier: at('Items') },
        { id: 5, kind: 'output', scope: 4, ordinal: 1, name: name('id'), span: at('1'), form: 'literal',
          type: { evidence: 'syntax', value: { base: 'INT64' } } },
        { id: 6, kind: 'scope', parent: 0, span: at(select), wildcardMatch: 'position' },
        { id: 7, kind: 'star', scope: 6, span: at(star), ...qualified ? { source: 9 } : { sources: [8, 9] },
          ...replace && { replacements: [10] } },
        { id: 8, kind: 'source', scope: 6, span: span(at('Items l').start, 5), name: name('l'),
          definitionId: 4, local: true, usage: 'read' },
        { id: 9, kind: 'source', scope: 6, span: at(table), name: name('r'), path, usage: 'read' }
      ],
      projections: [{ path, columns: ['dropme', 'title', 'id', 'other'], types: ['STRING', 'BYTES', 'INT64', 'INT64'],
        dataTypes: [{ base: 'BYTES' }, { base: 'STRING' }, idType ? { base: idType } : null, null] }]
    }
    if (replace) facts.items.push({ id: 10, kind: 'expression', scope: 6, name: name('title'), span: at("'ok'"),
      sourceFree: true, type: { evidence: 'syntax', value: { base: 'STRING' } } })
    expect(validHintGraph(facts, sql)).toBe(true)
    const sites = await resolveHotStars(facts, findStarsInQuery(sql, 'bigquery'), {}, sql.length, 200, () => true)
    expect(sites).toHaveLength(1)
    const graph = stitchWildcardMappings(facts, sites, 100, () => sql)
    return { graph, facts, site: sites[0] }
  }

  it('uses the selected second relation and pre-EXCEPT ordinal, never preview strings or a nearby input', async () => {
    const { graph, facts, site } = await googleWrite(true, 'INT64')
    expect(site.columns[0].inputs).toMatchObject([{ sourceIndex: 0, ordinal: 2, name: 'title' }])
    expect(risks(graph)).toEqual(['#1 title · Width risk · STRING → STRING(3) · characters'])
    expect(lineage(graph, site.star.span.start)).toContain('title ← Items.title')
    const input = site.columns[0].inputs![0]
    for (const bad of [{ ordinal: 1 }, { sourceIndex: 1 }, { span: span(0) }, { path: ['sample-project', 'db', 'items'] }]) {
      const columns = [{ ...site.columns[0], inputs: [{ ...input, ...bad }] }, site.columns[1]]
      const unbound = stitchWildcardMappings(facts, [{ ...site, columns }], 100)
      expect(risks(unbound)).toEqual([])
      expect(lineage(unbound, site.star.span.start)).toEqual(['other ← Items.other'])
    }
    expect(risks((await googleWrite(true, 'INT64', true)).graph)).toEqual([])
  })

  it('requires agreement across a shadowing CTE and the indexed USING input without hiding unrelated risks', async () => {
    const title = '#2 title · Width risk · STRING → STRING(3) · characters'
    expect(risks((await googleWrite(false, 'INT64')).graph)).toEqual(['#1 id · Implicit write · INT64 → NUMERIC', title])
    expect(risks((await googleWrite(false, null)).graph)).toEqual([title])
    expect(risks((await googleWrite(false, 'NUMERIC')).graph)).toEqual([title])
  })

  it('uses a unique anonymous GoogleSQL input for a write only at its exact source span', async () => {
    const body = '(SELECT 1 AS units)'
    const sql = 'INSERT INTO dst (amount) SELECT * FROM ' + body
    const at = locate(sql)
    const items: QueryHintItem[] = [
      { id: 0, kind: 'scope', span: at(sql), destination: ['dst'] },
      { id: 1, kind: 'target', scope: 0, span: at('amount'), ordinal: 1, name: name('amount'),
        type: { value: { base: 'NUMERIC' }, evidence: 'index' } },
      { id: 2, kind: 'scope', parent: 0, span: at('SELECT * FROM ' + body), wildcardMatch: 'position' },
      { id: 3, kind: 'scope', parent: 2, span: at(body) },
      { id: 4, kind: 'output', scope: 3, span: at('1'), ordinal: 1, name: name('units'), form: 'literal',
        type: { value: { base: 'INT64' }, evidence: 'syntax' } },
      { id: 5, kind: 'star', scope: 2, span: at('*'), source: 6 },
      { id: 6, kind: 'source', scope: 2, span: at(body), local: true, usage: 'read' }
    ]
    const write = () => resolve(sql, { provider: 'bigquery', version: 1, items, edges: [], attachSequence: 1,
      reasons: ['unknownWidth'], isIncomplete: true })
    expect(risks(await write())).toEqual(['#1 units · Implicit write · INT64 → NUMERIC'])
    items[3] = { ...items[3], span: at('SELECT 1 AS units') }
    expect(risks(await write())).toEqual([])
  })

  it('uses a local column after BY NAME alignment and refuses an unproved branch or literal', () => {
    const { items, facts, site } = fixture(true)
    const type = (base: string) => ({ value: { base }, evidence: 'inferred' as const })
    const decl: QueryHintItem[] = [
      { kind: 'scope', id: 10, span: span(1, 10), parent: 0, declaration: 'src', declarationKind: 'cte', identifier: span(1) },
      { kind: 'output', id: 11, span: span(5), scope: 10, ordinal: 1, name: name('a'), type: type('INT64'), form: 'literal' },
      { kind: 'output', id: 12, span: span(7), scope: 10, ordinal: 2, name: name('b'), type: type('NUMERIC'), form: 'literal' }
    ]
    const result = (form: 'column' | 'literal', duplicate = false) => stitchWildcardMappings({
      ...facts, items: [...decl, ...items.map(node => node.kind === 'source'
        ? { ...node, usage: 'read' as const, definitionId: 10 }
        : node.kind === 'output' ? { ...node, type: type('NUMERIC'), form, name: duplicate ? name('b') : node.name } : node)]
    }, [site], 100)
    expect(risks(result('column'))).toEqual(['#1 a · Implicit set operation · INT64 → NUMERIC'])
    expect(risks(result('literal'))).toEqual([])
    expect(risks(result('column', true))).toEqual([])
    // The ordinary column can be the converted operand. The shared graph stays unmodified.
    const reverse: QueryHintsResult = { ...facts, items: [
      ...decl.map(node => node.kind === 'output' ? { ...node, type: type('NUMERIC') } : node),
      ...items.map(node => node.kind === 'source' ? { ...node, usage: 'read' as const, definitionId: 10 } :
        node.kind === 'output' ? { ...node, type: type(node.id === 8 ? 'INT64' : 'NUMERIC'), form: 'column' as const,
          aliasEnd: node.span.end + 5 } : node)
    ] }
    const reversed = stitchWildcardMappings(reverse, [site], 100)
    expect(risks(reversed, { 'textEditor.queryHints.implicitConversion.columnOnly': true })).toEqual(['Implicit set operation · INT64 → NUMERIC'])
    const selection = (start: number) => projectionLabels(reversed, {
      text: '', caret: start, selections: [span(start)], view: { provider: 'bigquery' },
      settings: { ...defaultSettings, 'textEditor.queryHints.enabled': true, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.implicitConversion.mode': 'always', 'textEditor.queryHints.implicitConversion.scope': 'selection' }
    })
    expect(selection(75)).toMatchObject([{ span: span(75), anchor: 76, label: 'Implicit set operation · INT64 → NUMERIC' }])
    expect(selection(80)).toEqual([]) // Selecting only the alias is not selecting the operand.
    expect(risks(reverse)).toEqual([])
    expect(risks(stitchWildcardMappings(reverse, [], 100))).toEqual([])
  })

  it('preserves GoogleSQL REPLACE literal coercion and integer fit through a BY NAME set', () => {
    const { items, facts, site } = fixture(true)
    const type = (base: string) => ({ value: { base }, evidence: 'inferred' as const })
    const set = (text: string, operand: string, other: string, literal = true) => {
      const location = span(25, text.length)
      const star = { ...site.star, span: location, replacements: [9] }
      const data: QueryHintsResult = { ...facts, items: [
        ...items.map(node => node.kind === 'star' ? star : node.kind === 'output' && node.id === 8
          ? { ...node, form: 'column' as const, type: type(other) } : node),
        { kind: 'expression', id: 9, scope: 3, span: location, name: name('a'),
          type: type(operand), sourceFree: literal ? true : undefined }
      ] }
      return stitchWildcardMappings(data, [{ ...site, star, columns: [
        { ...site.columns[0], replaced: true, replacementSpan: location }, site.columns[1]
      ] }], 100, () => ' '.repeat(25) + text)
    }
    const arrows = { 'textEditor.queryHints.narrowing.mode': 'off' } as const
    expect(risks(set('1.5', 'FLOAT64', 'NUMERIC'), arrows)).toEqual(['#1 a · Implicit set operation · FLOAT64 → NUMERIC'])
    expect(risks(set('1.5', 'FLOAT64', 'BIGNUMERIC'))).toEqual([])
    expect(risks(set('s.f', 'FLOAT64', 'NUMERIC', false), arrows)).toEqual(['Implicit set operation · NUMERIC → FLOAT64'])
    expect(risks(set('1', 'INT64', 'FLOAT64'))).toEqual(['#1 a · Implicit set operation · INT64 → FLOAT64'])
  })

  it('uses the exact REPLACE expression for a BigQuery STRING limit and never reuses a replaced type', () => {
    const { items, facts, site } = fixture()
    const star = { ...site.star, replacements: [11] }
    const target = { value: { base: 'STRING', capacity: { unit: 'characters' as const, size: 3 } }, evidence: 'syntax' as const }
    const data: QueryHintsResult = { ...facts, items: [
      ...items.slice(0, 4).map(node => node.kind === 'target' ? { ...node, type: target } : node), star, items[5],
      { kind: 'expression', id: 11, scope: 3, name: name('b'), span: span(25), type: { value: { base: 'STRING' }, evidence: 'inferred' } }
    ] }
    const render = (at: number, column = false) => stitchWildcardMappings(column ? {
      ...data, items: data.items.map(node => node.kind === 'expression' ? { ...node, form: 'column' as const } : node)
    } : data, [{ ...site, star, columns: [
      site.columns[0], { ...site.columns[1], replaced: true, replacementSpan: span(at) }
    ] }], 100)
    expect(risks(render(25))).toEqual(['#2 b · Width risk · STRING → STRING(3) · characters'])
    expect(risks(render(25), { 'textEditor.queryHints.narrowing.columnOnly': true })).toEqual([])
    expect(risks(render(25, true), { 'textEditor.queryHints.narrowing.columnOnly': true }))
      .toEqual(['#2 b · Width risk · STRING → STRING(3) · characters'])
    expect(risks(render(24, true), { 'textEditor.queryHints.narrowing.columnOnly': true })).toEqual([])
    expect(risks(render(24))).toEqual([])
    const literal = (text: string) => {
      const location = span(25, text.length)
      const literalStar = { ...star, span: location }
      return stitchWildcardMappings({
        ...data, items: data.items.map(node => node.kind === 'expression'
          ? { ...node, span: location, sourceFree: true as const } : node.kind === 'star' ? literalStar : node)
      }, [{ ...site, star: literalStar, columns: [
        site.columns[0], { ...site.columns[1], replaced: true, replacementSpan: location }
      ] }], 100, () => ' '.repeat(25) + text)
    }
    expect(risks(literal("'🌊ab'"))).toEqual([])
    expect(risks(literal("'🌊abc'"), { 'textEditor.queryHints.narrowing.potential': false }))
      .toEqual(['#2 b · Too long · STRING → STRING(3) · characters'])
    expect(risks(literal("'🌊abc'"), { 'textEditor.queryHints.narrowing.certain': false })).toEqual([])
  })

  it('selects each REPLACE conversion on its operand without selecting an alias or an untouched sibling', async () => {
    const star = "o.* REPLACE ('bb' AS b, 42 AS a)"
    const table = 'project1.ds.Orders'
    const select = 'SELECT ' + star + ' FROM ' + table + ' o'
    const sql = 'INSERT dst(first_col, second_col, third_col) ' + select
    const at = locate(sql)
    const path = table.split('.')
    const string = { base: 'STRING' }
    const short = { ...string, capacity: { size: 1, unit: 'characters' as const } }
    const facts: QueryHintsResult = {
      provider: 'bigquery', attachSequence: 1, version: 1, reasons: ['unknownWidth'], isIncomplete: true, edges: [],
      projections: [{ path, columns: ['a', 'b', 'c'], dataTypes: [string, string, string] }],
      items: [
        { id: 0, kind: 'scope', span: at(sql), destination: ['dst'] },
        ...['first_col', 'second_col', 'third_col'].map((col, i) => ({
          id: i + 1, kind: 'target' as const, scope: 0, ordinal: i + 1, name: name(col), span: at(col),
          type: { evidence: 'index' as const, value: i === 0 ? { base: 'NUMERIC' } : short }
        })),
        { id: 4, kind: 'scope', parent: 0, span: at(select), wildcardMatch: 'position' },
        { id: 5, kind: 'star', scope: 4, span: at(star), source: 6, replacements: [7, 8] },
        { id: 6, kind: 'source', scope: 4, span: at(table), name: name('o'), path, usage: 'read' },
        { id: 7, kind: 'expression', scope: 4, name: name('b'), span: at("'bb'"), sourceFree: true,
          type: { evidence: 'inferred', value: string } },
        { id: 8, kind: 'expression', scope: 4, name: name('a'), span: at('42'), sourceFree: true,
          type: { evidence: 'inferred', value: { base: 'INT64' } } }
      ]
    }
    expect(validHintGraph(facts, sql)).toBe(true)
    const sites = await resolveHotStars(facts, findStarsInQuery(sql, 'bigquery'), {}, sql.length, 200, () => true)
    const graph = stitchWildcardMappings(facts, sites, 100, () => sql)
    const selected = (token: string) => projectionLabels(graph, {
      text: sql, caret: at(token).start, selections: [at(token)], view: { provider: 'bigquery' },
      settings: { ...defaultSettings, 'textEditor.queryHints.enabled': true, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.implicitConversion.mode': 'always', 'textEditor.queryHints.implicitConversion.scope': 'selection',
        'textEditor.queryHints.narrowing.mode': 'always', 'textEditor.queryHints.narrowing.scope': 'selection' }
    })
    expect(selected("'bb'")).toMatchObject([{ span: at("'bb'"), anchor: at("'bb'").end,
      label: '#2 b · Too long · STRING → STRING(1) · characters' }])
    expect(selected('42')).toMatchObject([{ span: at('42'), anchor: at('42').end, label: '#1 a · Implicit write · INT64 → NUMERIC' }])
    expect(selected('AS b')).toEqual([])
    expect(selected('o.*')).toMatchObject([{ span: at(star), label: '#3 c · Width risk · STRING → STRING(1) · characters' }])
    expect(graph.items.filter(i => i.kind === 'output').map(i => i.span)).toEqual([at(star), at(star), at(star)])
  })

  it.each(['syntax', 'index'] as const)('keeps %s evidence on implicit destinations without navigating to the shared span', evidence => {
    const { facts, site } = fixture()
    const items = facts.items.map(node => node.kind === 'target' ? {
      ...node, implicit: true as const, span: span(8), name: { value: node.id === 1 ? 'left' : 'right', evidence }
    } : node)
    const graph = stitchWildcardMappings({ ...facts, items }, [site], 100)
    expect(graph.edges.filter(edge => edge.kind === 'assigns').map(edge => edge.evidence)).toEqual([evidence, evidence])
    expect(trace(graph, 8)).toBeUndefined()
    // Following the second arm reaches its matching first-arm slot. Neither that slot's
    // unrelated input nor the shared table name is a destination of this expression.
    expect(trace(graph, 60)?.hops.map(hop => hop.span.start)).toEqual([60, 25])
  })

  it.each([false, true])('joins verified arms and resolves incoming trace without guessing a wildcard root (named %s)', named => {
    const { facts, site } = fixture(named)
    const graph = stitchWildcardMappings(facts, [site], 100)
    expect(facts.edges).toEqual([])
    expect(facts.items[4]).toBe(site.star)
    expect(graph.edges.every(edge => edge.evidence === 'syntax')).toBe(true)
    expect(graph.items[4]).toMatchObject({ name: name('a') })
    expect(graph.edges.map(e => [e.kind, e.from, e.to])).toEqual([
      ['contributes', 5, 9], ['contributes', 5, 10],
      [named ? 'branchByName' : 'branch', 7, named ? 10 : 9],
      [named ? 'branchByName' : 'branch', 8, named ? 9 : 10],
      ['assigns', 9, 1], ['assigns', 10, 2]
    ])
    expect(trace(graph, 25)).toBeUndefined()
    expect(trace(graph, 10)?.hops.map(h => h.span.start)).toEqual(expect.arrayContaining([10, 25, 35, named ? 60 : 75]))
  })

  it('matches exact non-ASCII output names across a reordered wildcard set', () => {
    const routes = (spelling: string) => {
      const { facts, site } = fixture(true, 'Café', spelling)
      return stitchWildcardMappings(facts, [site], 100).edges.filter(e => e.kind !== 'contributes')
        .map(e => [e.kind, e.from, e.to])
    }
    expect(routes('Café')).toEqual([
      ['branchByName', 7, 10], ['branchByName', 8, 9], ['assigns', 9, 1], ['assigns', 10, 2]
    ])
    expect(routes('CAFÉ')).toEqual([])
    expect(routes('B')).toEqual([])
  })

  it('keeps assignments without tracing through an unbound GoogleSQL derived body', async () => {
    const body = '(SELECT n AS x, 7 AS fixed_col FROM UNNEST([1,2]) AS n) s'
    const select = 'SELECT * FROM ' + body
    const sql = 'INSERT INTO dst(alpha,beta) ' + select
    const at = locate(sql)
    const graph = await resolve(sql, { provider: 'bigquery', version: 1, isIncomplete: true,
      reasons: ['unsupported', 'unknownWidth'], edges: [], items: [
        { id: 0, kind: 'scope', span: at(sql), destination: ['dst'] },
        { id: 1, kind: 'target', span: at('alpha'), scope: 0, ordinal: 1, name: name('alpha') },
        { id: 2, kind: 'target', span: at('beta'), scope: 0, ordinal: 2, name: name('beta'),
          type: { value: { base: 'NUMERIC' }, evidence: 'index' } },
        { id: 3, kind: 'scope', span: at(select), parent: 0, wildcardMatch: 'position' },
        { id: 4, kind: 'star', span: at('*'), scope: 3, source: 5 },
        { id: 5, kind: 'source', span: at(body), scope: 3, name: name('s'), local: true }
      ] })
    expect(trace(graph, at('7').start)).toBeUndefined()
    expect(trace(graph, at('alpha').start)?.hops.map(h => h.label)).toEqual(['Destination 1 · alpha', 'Output 1 · x'])
    expect(trace(graph, at('beta').start)?.hops.map(h => h.label)).toEqual(['Destination 2 · beta', 'Output 2 · fixed_col'])
    expect(lineage(graph, at('*').start)).toEqual([])
    expect(risks(graph)).toEqual([])
  })

  it('distinguishes a shape-only SQL Server subquery from a narrow CTE read', async () => {
    const body = '(SELECT n AS x, COUNT(*) AS total FROM dbo.T GROUP BY n)'
    for (const cte of [false, true]) {
      const sql = cte ? 'WITH d AS ' + body + ' SELECT * FROM d' : 'SELECT * FROM ' + body + ' d'
      const star = span(sql.indexOf('SELECT *') + 7)
      const read = cte ? span(sql.length - 1) : locate(sql)(body + ' d')
      const graph = await resolve(sql, { provider: 'sqlserver', version: 1, isIncomplete: true,
        reasons: ['unsupported', 'unknownWidth'], edges: [], items: [
          { id: 0, kind: 'scope', span: locate(sql)(sql), returnsRows: true },
          { id: 1, kind: 'star', span: star, scope: 0, source: 2 },
          { id: 2, kind: 'source', span: read, scope: 0, name: name('d'), local: true }
        ] })
      expect(trace(graph, sql.indexOf('COUNT'))).toBeUndefined()
      expect(graph.edges.length).toBe(cte ? 2 : 0)
    }
  })

  it('follows the SQL Server derived alias to its own slot at the exact display budget', async () => {
    const body = '(SELECT o.Amount AS parsed FROM dbo.Orders o) d'
    const sql = 'INSERT dst (total) SELECT d.* FROM ' + body
    const at = locate(sql)
    const items: QueryHintItem[] = [
      { id: 0, kind: 'scope', span: at(sql), destination: ['dst'] },
      { id: 1, kind: 'target', span: at('total'), scope: 0, ordinal: 1, name: name('total'),
        type: { value: { base: 'int' }, evidence: 'index' } },
      { id: 2, kind: 'scope', span: at('SELECT d.* FROM ' + body), parent: 0, wildcardMatch: 'position' },
      { id: 3, kind: 'scope', span: at(body), parent: 2, declarationKind: 'derived', declaration: 'd', identifier: span(sql.length - 1) },
      { id: 4, kind: 'output', span: at('o.Amount'), scope: 3, ordinal: 1, form: 'column', aliasEnd: at('parsed').end,
        name: name('parsed'), origin: ['dbo', 'Orders', 'Amount'], qualifier: 'o', relation: 5,
        type: { value: { base: 'smallint' }, evidence: 'index' } },
      { id: 5, kind: 'source', span: at('dbo.Orders'), scope: 3, name: name('Orders'), usage: 'read' },
      { id: 6, kind: 'star', span: at('d.*'), scope: 2, source: 8 },
      { id: 7, kind: 'source', span: span(sql.length - 1), scope: 2, name: name('d'), definitionId: 3, usage: 'read' },
      { id: 8, kind: 'source', span: at(body), scope: 2, name: name('d'), local: true }
    ]
    const graph = await resolve(sql, { provider: 'sqlserver', version: 1, items, edges: [link(5, 4)],
      reasons: ['unknownWidth'], isIncomplete: true }, items.length)
    const star = at('d.*').start
    expect(trace(graph, at('total').start)?.hops.map(h => h.span.start)).toEqual([
      at('total').start, star, at('o.Amount').start, sql.length - 1, at('dbo.Orders').start
    ])
    expect(trace(graph, sql.length - 1)?.hops.map(h => h.span.start)).toEqual([
      sql.length - 1, star, at('total').start, at('o.Amount').start, at('dbo.Orders').start
    ])
    expect(lineage(graph, star)).toEqual(['parsed ← Orders.Amount'])
    expect(risks(graph)).toEqual(['#1 parsed · Implicit write · smallint → int'])
    expect(lineage(graph, star, { 'textEditor.queryHints.lineage.source': 'nearest' })).toEqual(['parsed ← d.parsed'])
    expect(lineage(graph, star, { 'textEditor.queryHints.lineage.aliasesOnly': true })).toEqual([])
  })

  it('shares the SQL Server CTE read between wildcard and explicit outputs at the same FROM span', async () => {
    const cte = 'c AS (SELECT 1 AS x)'
    const body = 'SELECT c.*, c.x FROM c'
    const sql = 'WITH ' + cte + ' INSERT dst(alpha,beta) ' + body
    const at = locate(sql)
    const read = span(sql.length - 1)
    const items: QueryHintItem[] = [
      { id: 0, kind: 'scope', span: at(sql), destination: ['dst'] },
      { id: 1, kind: 'target', span: at('alpha'), scope: 0, ordinal: 1, name: name('alpha') },
      { id: 2, kind: 'target', span: at('beta'), scope: 0, ordinal: 2, name: name('beta') },
      { id: 3, kind: 'scope', span: at(cte), parent: 0, declarationKind: 'cte', declaration: 'c', identifier: at('c') },
      { id: 4, kind: 'output', span: at('1'), scope: 3, ordinal: 1, form: 'literal', name: name('x'), sourceFree: true },
      { id: 5, kind: 'scope', span: at(body), parent: 0, wildcardMatch: 'position' },
      { id: 6, kind: 'star', span: at('c.*'), scope: 5, source: 9 },
      { id: 7, kind: 'output', span: at('c.x'), scope: 5, name: name('x'), origin: ['c', 'x'], relation: 8 },
      { id: 8, kind: 'source', span: read, scope: 5, name: name('c'), definitionId: 3, usage: 'read' },
      { id: 9, kind: 'source', span: read, scope: 5, name: name('c'), local: true }
    ]
    const graph = await resolve(sql, { provider: 'sqlserver', version: 1, items, edges: [link(8, 7), link(4, 7)],
      reasons: ['unknownWidth'], isIncomplete: true })
    expect(trace(graph, read.start)?.hops.map(h => h.span.start)).toEqual([
      read.start, at('c.x').start, at('c.*').start, at('beta').start, at('alpha').start, at('1').start
    ])
    expect(trace(graph, at('alpha').start)?.hops.map(h => h.span.start)).toEqual([
      at('alpha').start, at('c.*').start, at('1').start, read.start
    ])
  })

  it.each([false, true])('keeps typed SQL Server star routes with canonical object inspection (alias %s)', async aliased => {
    const body = aliased ? 'SELECT o.* FROM iapp.orders o' : 'SELECT * FROM iapp.orders'
    const sql = 'INSERT dbo.Sink(dst) ' + body
    const at = locate(sql)
    const path = ['db', 'iapp', 'orders']
    type Read = Extract<QueryHintItem, { kind: 'source' }>
    const read: Read = { id: 4, kind: 'source', scope: 2, span: at('iapp.orders'), usage: 'read',
      name: { value: 'Orders', evidence: 'index' },
      object: { kind: 'table', path: ['db', 'IAPP', 'Orders'], alias: aliased ? 'o' : undefined } }
    const solve = async (...reads: Read[]) => {
      const facts: QueryHintsResult = {
        provider: 'sqlserver', version: 1, attachSequence: 1, isIncomplete: true, reasons: ['unknownWidth'], edges: [],
        projections: [{ path, columns: ['id'], dataTypes: [{ base: 'int' }] }],
        items: [
          { id: 0, kind: 'scope', span: at(sql), destination: ['dbo', 'Sink'] },
          { id: 1, kind: 'target', span: at('dst'), scope: 0, ordinal: 1, name: name('dst'),
            type: { value: { base: 'tinyint' }, evidence: 'index' } },
          { id: 2, kind: 'scope', span: at(body), parent: 0, wildcardMatch: 'position' },
          { id: 3, kind: 'star', span: at(aliased ? 'o.*' : '*'), scope: 2, source: 5 },
          ...reads, { id: 5, kind: 'source', scope: 2, span: at('iapp.orders'), name: name(aliased ? 'o' : 'orders'), path }
        ]
      }
      expect(validHintGraph(facts, sql)).toBe(true)
      return resolve(sql, facts)
    }
    const graph = await solve(read)
    const risk = { 'textEditor.queryHints.implicitConversion.mode': 'off' } as const
    expect(risks(graph, risk)).toEqual(['#1 id · Precision risk · int → tinyint'])
    expect(lineage(graph, at(aliased ? 'o.*' : '*').start)).toEqual(['id ← orders.id'])
    expect(trace(graph, at('dst').start)?.hops.map(h => h.label)).toEqual([
      'Destination 1 · dst', 'Output 1 · id', 'Source · Orders'
    ])
    expect(risks(await solve({ ...read, object: undefined, name: name('Orders') }), risk)).toEqual([])
    expect(risks(await solve({ ...read, object: { ...read.object!, alias: 'other' } }), risk)).toEqual([])
    const inspected = (database: string, schema: string, table: string) => solve({
      ...read, name: { value: table, evidence: 'index' }, object: { ...read.object!, path: [database, schema, table] }
    })
    expect(risks(await inspected('db', 'İAPP', 'Orders'), risk)).toEqual(['#1 id · Precision risk · int → tinyint'])
    expect(risks(await inspected('other', 'IAPP', 'Orders'), risk)).toEqual([])
    expect(risks(await inspected('db', 'Other', 'Orders'), risk)).toEqual([])
    expect(risks(await inspected('db', 'IAPP', 'Invoices'), risk)).toEqual([])
    expect(risks(await solve(read, { ...read, id: 6 }), risk)).toEqual([])
  })

  it('walks one physical SQL Server read through explicit and expanded outputs without merging target traces', async () => {
    const sql = 'INSERT dst(a,b,c) SELECT o.*, o.Id FROM dbo.Orders o'
    const at = locate(sql)
    const path = ['db', 'dbo', 'Orders']
    const items: QueryHintItem[] = [
      { id: 0, kind: 'scope', span: at(sql), destination: ['dst'] },
      ...['a', 'b', 'c'].map((column, i) => ({
        id: i + 1, kind: 'target' as const, span: at(column), scope: 0, name: name(column), ordinal: i + 1
      })),
      { id: 4, kind: 'scope', parent: 0, span: at('SELECT o.*, o.Id FROM dbo.Orders o'), wildcardMatch: 'position' },
      { id: 5, kind: 'star', scope: 4, span: at('o.*'), source: 8 },
      { id: 6, kind: 'output', scope: 4, span: at('o.Id'), name: name('Id'), relation: 7, origin: ['dbo', 'Orders', 'Id'] },
      { id: 7, kind: 'source', scope: 4, span: at('dbo.Orders'), name: name('Orders'), usage: 'read' },
      { id: 8, kind: 'source', scope: 4, span: at('dbo.Orders'), name: name('o'), path }
    ]
    const graph = await resolve(sql, { provider: 'sqlserver', version: 1, items, edges: [link(7, 6)],
      projections: [{ path, columns: ['Id', 'Name'] }], reasons: ['unknownWidth'], isIncomplete: true })
    const labels = (token: string) => trace(graph, at(token).start)?.hops.map(h => h.label)
    expect(labels('dbo.Orders')).toEqual(['Source · Orders', 'Output 3 · Id', 'Wildcard columns',
      'Destination 3 · c', 'Destination 1 · a', 'Destination 2 · b'])
    expect(labels('b')).toEqual(['Destination 2 · b', 'Output 2 · Name', 'Source · Orders'])
    expect(labels('o.Id')).toEqual(['Output 3 · Id', 'Source · Orders', 'Destination 3 · c'])
    expect(trace(graph, at('b').start)?.hops.map(h => h.evidence)).toEqual([undefined, 'index', 'index'])
    expect(trace(graph, at('o.Id').start)?.hops.map(h => h.evidence)).toEqual([undefined, 'syntax', 'index'])
    expect(graph.items.filter(item => item.kind === 'output').map(item => item.name)).toEqual([
      { value: 'Id', evidence: 'index' }, { value: 'Name', evidence: 'index' }, name('Id')
    ])
  })

  it.each([false, true])('distinguishes written names from indexed GoogleSQL positions (named %s)', async named => {
    const table = 'project1.ds.Orders'
    const first = 'SELECT 1 AS p, o.* REPLACE (7 AS z), 9 AS q FROM ' + table + ' o'
    const second = 'SELECT 2 AS p, 3 AS z, 4 AS v, 5 AS q'
    const sql = 'INSERT dst(head,x,y,tail) ' + first + (named ? ' UNION ALL BY NAME ' : ' UNION ALL ') + second
    const at = locate(sql)
    const path = table.split('.')
    const wildcardMatch = named ? 'name' : 'position'
    const graph = await resolve(sql, { provider: 'bigquery', version: 1, reasons: ['unknownWidth'], isIncomplete: true,
      projections: [{ path, columns: ['z', 'v'] }], edges: [], items: [
        { id: 0, kind: 'scope', span: at(sql), destination: ['dst'] },
        ...['head', 'x', 'y', 'tail'].map((column, i) => ({
          id: i + 1, kind: 'target' as const, span: at(column), scope: 0, name: name(column), ordinal: i + 1
        })),
        { id: 5, kind: 'scope', span: at(first), parent: 0, wildcardMatch },
        { id: 6, kind: 'output', scope: 5, span: at('1'), ordinal: 1, name: name('p') },
        { id: 7, kind: 'star', scope: 5, span: at('o.* REPLACE (7 AS z)'), source: 9, replacements: [10] },
        { id: 8, kind: 'output', scope: 5, span: at('9'), name: name('q') },
        { id: 9, kind: 'source', scope: 5, span: at(table), name: name('o'), path, usage: 'read' },
        { id: 10, kind: 'expression', scope: 5, span: at('7'), name: name('z'), sourceFree: true },
        { id: 11, kind: 'scope', span: at(second), parent: 0, wildcardMatch, setOperator: 'union' },
        ...['p', 'z', 'v', 'q'].map((column, i) => ({
          id: i + 12, kind: 'output' as const, span: span(sql.indexOf(second) + second.indexOf(String(i + 2))),
          scope: 11, ordinal: i + 1, name: name(column)
        }))
      ] })
    expect(graph.items.filter(item => item.kind === 'output' && item.scope === 5)).toMatchObject([
      { name: name('p') }, { name: name('z') }, { name: { value: 'v', evidence: 'index' } }, { name: name('q') }
    ])
    const evidence = (kind: string) => graph.edges.filter(edge => edge.kind === kind).map(edge => edge.evidence)
    expect(evidence('contributes')).toEqual(['syntax', 'index'])
    expect(evidence('assigns')).toEqual(['syntax', 'index', 'index', 'index'])
    if (named) expect(evidence('branchByName')).toEqual(['syntax', 'syntax', 'index', 'syntax'])
    else expect(evidence('branch')).toEqual(['syntax', 'index', 'index', 'index'])
  })

  it('uses the unique unaliased GoogleSQL subquery at the exact span for base and trace evidence', async () => {
    const body = '(SELECT a.x FROM ds.A a)'
    const sql = 'SELECT * FROM ' + body
    const at = locate(sql)
    const items: QueryHintItem[] = [
      { id: 0, kind: 'scope', span: at(sql), returnsRows: true },
      { id: 1, kind: 'scope', span: at(body), parent: 0 },
      { id: 2, kind: 'output', span: at('a.x'), scope: 1, ordinal: 1, name: name('x'), origin: ['ds', 'A', 'x'], relation: 3 },
      { id: 3, kind: 'source', span: at('ds.A'), scope: 1, name: name('A'), usage: 'read' },
      { id: 4, kind: 'star', span: at('*'), scope: 0, source: 5 },
      { id: 5, kind: 'source', span: at(body), scope: 0, local: true, usage: 'read' }
    ]
    const render = () => resolve(sql, { provider: 'bigquery', version: 1, items, edges: [link(3, 2)],
      reasons: ['unknownWidth'], isIncomplete: true })
    const graph = await render()
    const star = at('*').start
    expect(lineage(graph, star)).toEqual(['x ← A.x'])
    expect(trace(graph, star)?.hops.map(h => h.span.start)).toEqual([star, at('a.x').start, at('ds.A').start])
    items.push({ id: 6, kind: 'scope', span: at(body), parent: 0 })
    expect(lineage(await render(), star)).toEqual([])
    expect(trace(await render(), star)).toBeUndefined()
  })

  it('keeps both USING relations and requires complete evidence for the base label', async () => {
    const left = '(SELECT a.id FROM ds.A a) l', right = '(SELECT 2 AS id) r'
    const sql = 'SELECT * FROM ' + left + ' JOIN ' + right + ' USING (id)'
    const at = locate(sql)
    const origin = { kind: 'output' as const, span: at('2'), scope: 3, ordinal: 1, id: 4, name: name('id') }
    const items: QueryHintItem[] = [
      { id: 0, kind: 'scope', span: at(sql), returnsRows: true },
      { id: 1, kind: 'scope', span: at(left), parent: 0, declarationKind: 'derived', declaration: 'l', identifier: span(at(left).end - 1) },
      { id: 2, kind: 'output', span: at('a.id'), scope: 1, ordinal: 1, name: name('id'), origin: ['ds', 'A', 'id'] },
      { id: 3, kind: 'scope', span: at(right), parent: 0, declarationKind: 'derived', declaration: 'r', identifier: span(at(right).end - 1) },
      origin,
      { id: 5, kind: 'star', span: at('*'), scope: 0, sources: [6, 7] },
      { id: 6, kind: 'source', span: at(left), scope: 0, name: name('l'), definitionId: 1, local: true },
      { id: 7, kind: 'source', span: at(right), scope: 0, name: name('r'), definitionId: 3, local: true }
    ]
    const graph = () => resolve(sql, { provider: 'bigquery', version: 1, items, edges: [], reasons: ['unknownWidth'], isIncomplete: true })
    const star = at('*').start
    const unknown = await graph()
    expect(trace(unknown, star)?.hops.map(h => h.span.start)).toEqual(expect.arrayContaining([star, at('a.id').start, at('2').start]))
    expect(lineage(unknown, star, { 'textEditor.queryHints.lineage.source': 'nearest' })).toEqual(['id ← l.id, r.id'])
    expect(lineage(unknown, star)).toEqual([])
    items[4] = { ...origin, sourceFree: true }
    expect(lineage(await graph(), star)).toEqual(['id ← A.id'])
    items[4] = { ...origin, name: name('unrelated') }
    expect((await graph()).edges).toEqual([])
  })

  it.each([false, true])('keeps a physical USING input alongside a derived output (table first %s)', async first => {
    const local = '(SELECT a.id FROM ds.A a) l'
    const table = 'project1.ds.B'
    const sources = first ? table + ' b FULL JOIN ' + local : local + ' FULL JOIN ' + table + ' b'
    const sql = 'SELECT * FROM ' + sources + ' USING (id)'
    const at = locate(sql), star = at('*').start
    const path = table.split('.')
    const items: QueryHintItem[] = [
      { id: 0, kind: 'scope', span: at(sql), returnsRows: true },
      { id: 1, kind: 'scope', span: at(local), parent: 0, declarationKind: 'derived', declaration: 'l', identifier: span(at(local).end - 1) },
      { id: 2, kind: 'output', span: at('a.id'), scope: 1, ordinal: 1, name: name('id'), origin: ['ds', 'A', 'id'] },
      { id: 3, kind: 'star', span: at('*'), scope: 0, sources: first ? [5, 4] : [4, 5] },
      { id: 4, kind: 'source', span: at(local), scope: 0, name: name('l'), definitionId: 1, local: true, usage: 'read' },
      { id: 5, kind: 'source', span: at(table), scope: 0, name: name('b'), path, usage: 'read' }
    ]
    const render = () => resolve(sql, { provider: 'bigquery', version: 1, items, edges: [], reasons: ['unknownWidth'],
      isIncomplete: true, projections: [{ path, columns: ['id'] }] })
    const graph = await render()
    expect(graph.edges.filter(edge => edge.from === 5)).toMatchObject([{ evidence: 'index' }])
    expect(graph.edges.filter(edge => edge.from !== 5).map(edge => edge.evidence)).toEqual(['syntax', 'syntax'])
    expect(graph.items.find(item => item.kind === 'output' && item.scope === 0))
      .toMatchObject({ name: { value: 'id', evidence: first ? 'index' : 'syntax' } })
    expect(lineage(graph, star)).toEqual([first ? 'id ← B.id, A.id' : 'id ← A.id, B.id'])
    expect(lineage(graph, star, { 'textEditor.queryHints.lineage.source': 'nearest' }))
      .toEqual([first ? 'id ← B.id, l.id' : 'id ← l.id, B.id'])
    expect(trace(graph, at(local).end - 1)?.hops.map(h => h.span.start)).toEqual([at(local).end - 1, star])
    const unknown = { kind: 'output' as const, id: 2, span: at('a.id'), scope: 1, ordinal: 1, name: name('id') }
    items[2] = unknown
    expect(lineage(await render(), star)).toEqual([])
    items[2] = { ...unknown, sourceFree: true }
    expect(lineage(await render(), star)).toEqual(['id ← B.id'])
  })

  it('retains both aliases when a USING key points at the same CTE output twice', async () => {
    const cte = 'c AS (SELECT a.id FROM ds.A a)'
    const sql = 'WITH ' + cte + ' SELECT * FROM c l JOIN c r USING (id)'
    const at = locate(sql)
    const left = span(at('c l').start), right = span(at('c r').start)
    const graph = await resolve(sql, { provider: 'bigquery', version: 1, reasons: ['unknownWidth'], isIncomplete: true, edges: [], items: [
      { id: 0, kind: 'scope', span: at(sql), returnsRows: true },
      { id: 1, kind: 'scope', span: at(cte), parent: 0, declarationKind: 'cte', declaration: 'c', identifier: at('c') },
      { id: 2, kind: 'output', span: at('a.id'), scope: 1, ordinal: 1, name: name('id'), origin: ['ds', 'A', 'id'] },
      { id: 3, kind: 'scope', span: at('SELECT * FROM c l JOIN c r USING (id)'), parent: 0 },
      { id: 4, kind: 'star', span: at('*'), scope: 3, sources: [5, 6] },
      { id: 5, kind: 'source', span: left, scope: 3, name: name('l'), definitionId: 1, local: true },
      { id: 6, kind: 'source', span: right, scope: 3, name: name('r'), definitionId: 1, local: true }
    ] })
    const star = at('*').start
    expect(lineage(graph, star, { 'textEditor.queryHints.lineage.source': 'nearest',
      'textEditor.queryHints.lineage.qualification': 'alias' })).toEqual(['id ← l.id, r.id'])
    expect(lineage(graph, star)).toEqual(['id ← A.id'])
    expect(trace(graph, star)?.hops.map(h => h.span.start)).toEqual(expect.arrayContaining([left.start, right.start, at('a.id').start]))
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

  it('counts an off-screen star’s unresolved source and replacement against the rendered edge limit', () => {
    const { facts, items, site } = fixture()
    const operands = Array.from({ length: 65 }, (_, i) => ({
      kind: 'expression' as const, scope: 10, id: i + 13, span: span(92), name: name('x')
    }))
    items.push(
      { id: 10, kind: 'scope', span: span(90, 10) },
      { id: 11, kind: 'star', scope: 10, span: span(91, 4), source: 12, replacements: [13] },
      { id: 12, kind: 'source', scope: 10, span: span(97), local: true },
      ...operands
    )
    const edges = operands.flatMap(a => operands.filter(b => b !== a).map(b => link(a.id, b.id)))
    // Resolving the visible star adds two contributors, two branch links and two assignments.
    const stitch = (count: number) => {
      const original = { ...facts, edges: edges.slice(0, count) }
      return stitchWildcardMappings(original, [site], 100) !== original
    }
    expect(stitch(queryHintLimits.edges - 8)).toBe(true)
    expect(stitch(queryHintLimits.edges - 7)).toBe(false)
  })

  it('links the exact replacement expression and never reuses its previous source on a mismatch', () => {
    const { facts, items, site } = fixture()
    items.push({ id: 50, kind: 'expression', scope: 3, span: span(28), name: name('a'), origin: ['Details', 'b'] })
    const star = { ...site.star, replacements: [50] }
    items[4] = star
    for (const start of [28, 29]) {
      const columns = [{ ...site.columns[0], replaced: true, replacementSpan: span(start) }, site.columns[1]]
      const graph = stitchWildcardMappings(facts, [{ ...site, star, columns }], 100)
      expect(graph.edges.filter(e => e.kind === 'contributes' && e.to === 51).map(e => e.from)).toEqual(start === 28 ? [50] : [])
      expect(lineage(graph, 25, { 'textEditor.queryHints.lineage.aliasesOnly': true })).toEqual(start === 28 ? ['a ← Details.b'] : [])
    }
  })

  it('does not select a multi-column star when only one contributor is known', () => {
    const { facts, site } = fixture()
    const columns = [{ ...site.columns[0], replaced: true }, site.columns[1]]
    const graph = stitchWildcardMappings({ ...facts, items: facts.items.slice(0, 6).filter(i => i.kind !== 'target') },
      [{ ...site, columns }], 100)
    expect(graph.edges).toHaveLength(1)
    expect(trace(graph, 25)).toBeUndefined()
  })

  it('preserves a later qualified origin after an unknown width without inventing positions', async () => {
    const sql = 'SELECT m.*, o.* FROM dbo.Missing m CROSS JOIN dbo.Orders o'
    const at = locate(sql)
    const path = ['db', 'dbo', 'Orders']
    const graph = await resolve(sql, { provider: 'sqlserver', version: 1, reasons: ['unknownWidth'], isIncomplete: true,
      projections: [{ path, columns: ['Id'] }], edges: [], items: [
        { id: 0, kind: 'scope', span: at(sql), returnsRows: true },
        { id: 1, kind: 'star', span: at('m.*'), scope: 0 },
        { id: 2, kind: 'star', span: at('o.*'), scope: 0, source: 3 },
        { id: 3, kind: 'source', span: at('dbo.Orders'), scope: 0, name: name('o'), path }
      ] })
    expect(graph.items[2]).toMatchObject({ kind: 'output', ordinal: undefined })
    expect(lineage(graph, at('o.*').start)).toEqual(['Id ← Orders.Id'])
    expect(trace(graph, at('o.*').start)?.hops.map(h => h.label)).toEqual(['Output · Id', 'Source · o'])
  })

  it('keeps distinct INSERT destinations after a long shared wildcard prefix and table name', () => {
    const { facts, site, items } = fixture()
    items[0] = { kind: 'scope', span: span(0, 90), id: 0, destination: ['dbo', 'VeryLongDestinationTableForOrders'] }
    for (const column of site.columns)
      column.name = column.inputs[0].name = 'shared_prefix_'.repeat(5) + column.name
    const graph = stitchWildcardMappings(facts, [site], 100)
    const labels = projectionLabels(graph, {
      text: '', caret: 25, selections: [], view: { provider: graph.provider },
      settings: { ...defaultSettings, 'textEditor.queryHints.enabled': true, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.insertTarget.mode': 'always', 'textEditor.queryHints.insertTarget.qualification': 'full',
        'textEditor.queryHints.appearance.compactNames': true }
    }).filter(label => label.span.start === 25).map(label => label.label)
    expect(labels).toEqual([expect.stringMatching(/… → INSERT …\.left$/), expect.stringMatching(/… → INSERT …\.right$/)])
    expect(labels.every(label => label.length <= 64)).toBe(true)
  })

  it('preserves the destination and source arrows after a long wildcard name', () => {
    const { facts, site, items } = fixture()
    const path = ['project1', 'ds', 'Orders']
    items[5] = { kind: 'source', span: span(35), id: 5, scope: 3, name: name('s'), path }
    const field = 'x'.repeat(65)
    site.columns[0].name = site.columns[0].inputs[0].name = field
    const columns = site.columns.map(column => ({ ...column,
      inputs: column.inputs.map(input => ({ ...input, sourceKind: 'object' as const, path }))
    }))
    const graph = stitchWildcardMappings({ ...facts, projections: [{ path, columns: [field, 'b'] }] }, [{ ...site, columns }], 100)
    const labels = projectionLabels(graph, {
      text: '', caret: 25, selections: [], view: { provider: graph.provider },
      settings: { ...defaultSettings, 'textEditor.queryHints.enabled': true, 'textEditor.queryHints.defaultMode': 'off',
        'textEditor.queryHints.insertTarget.mode': 'always', 'textEditor.queryHints.lineage.mode': 'always',
        'textEditor.queryHints.appearance.compactNames': true }
    }).filter(label => label.span.start === 25 && label.label.startsWith('x')).map(label => label.label)
    expect(labels).toEqual([expect.stringMatching(/… ← Orders\.x+…$/), expect.stringMatching(/… → INSERT left$/)])
    expect(labels.every(label => label.length <= 64)).toBe(true)
  })

  it('uses structured, indexed paths and original aliases even for embedded dots', async () => {
    const sql = 'SELECT o.* FROM dbo.[Orders.2025] AS o'
    const at = locate(sql)
    const path = ['db', 'dbo', 'Orders.2025']
    const graph = await resolve(sql, { provider: 'sqlserver', version: 1, reasons: ['unknownWidth'], isIncomplete: true,
      projections: [{ path, columns: ['Id', 'Amount'] }], edges: [], items: [
        { id: 0, kind: 'scope', span: at(sql), returnsRows: true },
        { id: 1, kind: 'star', span: at('o.*'), scope: 0, source: 2 },
        { id: 2, kind: 'source', span: at('dbo.[Orders.2025]'), scope: 0, name: name('o'), path }
      ] })
    expect(lineage(graph, at('o.*').start, { 'textEditor.queryHints.lineage.qualification': 'full' }))
      .toEqual(['Id ← db.dbo."Orders.2025".Id', 'Amount ← db.dbo."Orders.2025".Amount'])
    expect(lineage(graph, at('o.*').start, { 'textEditor.queryHints.lineage.qualification': 'alias' }))
      .toEqual(['Id ← o.Id', 'Amount ← o.Amount'])
  })

  it('retains all contributors of a chained USING key and none when it is replaced', async () => {
    for (const replace of ['', ' REPLACE (7 AS id)']) {
      const sql = 'SELECT *' + replace +
        ' FROM (SELECT 1 AS x, 2 AS Id) a JOIN (SELECT 2 AS id) b USING (id) JOIN (SELECT 2 AS id, 3 AS z) c USING (id)'
      const [star] = findStarsInQuery(sql, 'bigquery')
      const result = await expandStarTarget(star, { dialect: 'bigquery', defaults: {} })
      expect(result.status).toBe('ok')
      expect(result.columns?.map(c => c.name)).toEqual([replace ? 'id' : 'Id', 'x', 'z'])
      const entry = result.columns![0]
      if (replace) {
        expect(entry.inputs).toBeUndefined()
        expect(sql.slice(entry.replacementSpan!.start, entry.replacementSpan!.end)).toBe('7')
      } else {
        expect(entry.inputs?.map(i => [i.sourceIndex, i.ordinal, i.name]))
          .toEqual([[0, 2, 'Id'], [1, 1, 'id'], [2, 1, 'id']])
      }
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
