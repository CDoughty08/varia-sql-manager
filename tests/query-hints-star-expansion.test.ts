import { describe, expect, it, vi } from 'vitest'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import * as expandStar from '../src/shared/completion/expand-star'
import { expandStarTarget, findStarsInQuery } from '../src/shared/completion/expand-star'
import { lookupCacheLimits } from '../src/shared/completion/lookup-cache'
import type { LanguageLookupAnswer, LanguageLookupPath } from '../src/shared/language-lookup'
import { analyzeBigQueryCostHygiene } from '../src/shared/googlesql/cost-hygiene'
import { queryHintLimits } from '../src/shared/query-hints/facts'
import { matchesQueryHintsRequest, queryHintsResultSchema, type QueryHintsRequest, type QueryHintsResult } from '../src/shared/query-hints/ipc'
import { SqlQuickFixService, quickFixExpandStarConfirmCommand, starEditLifetimeMs } from '../src/renderer/src/editor/sql-quick-fixes'
import { BigQueryCostHygieneService } from '../src/renderer/src/bigquery/BigQueryCostHygieneService'
import { wideStarActions } from '../src/renderer/src/editor/query-hint-wide-stars'
import { defaultSettings } from '../src/shared/settings/catalog'

const sql = 'SELECT * FROM dbo.T'
const path = ['db', 'dbo', 'T']
const names = ['id', 'ID', 'Order', 'a]b']
const connectionId = '11111111-1111-4111-8111-111111111111'
const request = {
  version: 1, requestId: connectionId, documentId: connectionId, text: sql,
  context: { providerId: 'sqlserver', database: 'db', connectionId }, families: ['starPreview']
} satisfies QueryHintsRequest

function graph(columns = names): QueryHintsResult {
  return {
    version: 1, provider: 'sqlserver', attachSequence: 0, isIncomplete: true, reasons: ['unknownWidth'], edges: [],
    items: [
      { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
      { kind: 'star', id: 1, scope: 0, span: { start: 7, end: 8 }, source: 2 },
      { kind: 'source', id: 2, scope: 0, span: { start: 14, end: sql.length }, name: { value: 'T', evidence: 'syntax' }, path }
    ],
    projections: [{ path, columns, types: columns.map((_, i) => i === 1 ? null : 'int') }]
  }
}

const answer = (path: string[], names: string[], big = false): LanguageLookupAnswer => ({
  path, state: 'ready', truncated: false,
  object: { detailed: true, ...!big && { starVisibilityKnown: true as const }, name: path[2], kind: big ? 'bqTable' : 'table', bytes: 200_000_000 },
  items: names.map(name => ({ kind: big ? 'bqColumn' : 'column', name }))
})

function setup(columns = names, initial = sql, big = false, confirmOverCap?: () => Promise<boolean>) {
  const tab = { id: 'q', targetId: 'a', database: 'db', connectionId, kind: 'sql', provider: big ? 'bigquery' : 'sqlserver' }
  const conn = { id: connectionId, providerId: tab.provider, generation: 1, server: 'proj', database: 'db',
    options: { provider: tab.provider, project: 'proj' }, defaultSchema: 'dbo' }
  const state = { text: initial, version: 1, readOnly: false, current: true, binding: 0, present: true }
  const noop = () => ({ dispose() {} })
  const attached = new Set<() => void>()
  const model = {
    uri: { toString: () => 'query:1' }, getValue: () => state.text, getValueLength: () => state.text.length,
    getLanguageId: () => big ? 'googlesql' : 'sql', isDisposed: () => false, getVersionId: () => state.version,
    onDidChangeAttached: (fn: () => void) => { attached.add(fn); return { dispose: () => attached.delete(fn) } },
    getLineContent: () => state.text, getLineCount: () => 1, onDidChangeContent: noop, onWillDispose: noop,
    getLineMaxColumn: (line: number) => state.text.split(/\r?\n/)[line - 1].length + 1,
    getOffsetAt: (pos: Monaco.IPosition) => pos.column - 1,
    getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 })
  } as unknown as Monaco.editor.ITextModel
  let active = model
  const undo = vi.fn()
  const edit = vi.fn((_source: string, edits: { text: string, range: Monaco.IRange }[]) => {
    const { text, range } = edits[0]
    state.text = state.text.slice(0, range.startColumn - 1) + text + state.text.slice(range.endColumn - 1)
    state.version++
    return true
  })
  const split = { enabled: false, focused: 0 }
  const owner = (index: number) => {
    const changing = new Set<() => void>()
    let mounted = true
    const editor = {
      getModel: () => mounted ? active : null, hasTextFocus: () => split.focused === index,
      getPosition: () => model.getPositionAt(0), getSelections: () => [],
      onWillChangeModel: (fn: () => void) => { changing.add(fn); return { dispose: () => changing.delete(fn) } },
      getOption: () => state.readOnly, pushUndoStop: undo, executeEdits: edit
    } as unknown as Monaco.editor.ICodeEditor
    const rebind = () => {
      // The other view stays attached, so the model does not fire onDidChangeAttached.
      for (const next of [false, true]) {
        for (const fn of changing) fn()
        mounted = next
      }
    }
    return { editor, rebind, changing }
  }
  const first = owner(0), second = owner(1), editor = first.editor
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) }
  const changed = () => { for (const fn of listeners) fn() }
  const monaco = { MarkerSeverity: { Hint: 1, Info: 2 }, editor: { EditorOption: { readOnly: 1 },
    getEditors: () => !state.present ? [] : split.enabled ? [editor, second.editor] : [editor], setModelMarkers: vi.fn(), getModels: () => [active] } }
  const documents = {
    get: () => tab, getModel: () => active, getSnapshot: () => ({ documents: [tab] }), subscribe,
    languageContext: () => ({ documentId: tab.id, connectionId, provider: tab.provider, database: tab.database })
  }
  const connections = { get: () => conn, isLive: () => true, bindingRevision: () => state.binding, subscribe }
  const lookup = vi.fn(async ({ requests }: {requests: LanguageLookupPath[]}) => ({
    ok: true, value: { index: 'ready', answers: requests.map(r => answer(r.path, columns, big)) }
  }))
  const index: { status?: { state: string; stale?: number; staleMark?: number }; requestId?: string; error?: string } = { status: { state: 'ready' } }
  const api = { languageLookup: lookup }
  const notify = vi.fn()
  const indexState = { subscribe, getSnapshot: () => ({ indexes: { [connectionId]: index } }) }
  const fixes = new SqlQuickFixService({ monaco, documents, connections, indexState, api, notify, confirmOverCap } as never)
  const hints = (value = graph(columns)) => fixes.resolveQueryHintStars(model, value, editor, () => state.current)
  const actions = () => {
    const star = state.text.indexOf('*')
    return fixes.provideCodeActions(model,
      { startLineNumber: 1, endLineNumber: 1, startColumn: star + 1, endColumn: star + 2 },
      {} as never, { isCancellationRequested: false, onCancellationRequested: noop } as never)
  }
  const quick = async () => {
    const result = await actions()
    const action = result.actions[0]
    expect(action.edit).toBeUndefined()
    expect(action.command?.id).toBe(quickFixExpandStarConfirmCommand)
    return () => fixes.runExpandStarConfirm(action.command!.arguments![0] as object)
  }
  const advisory = () => new BigQueryCostHygieneService({
    monaco, documents, connections, indexState, api, notify, settings: { get: (key: keyof typeof defaultSettings) => defaultSettings[key], subscribe },
    confirmExpandStar: (args: object) => fixes.runExpandStarConfirm(args)
  } as never)
  return { fixes, hints, actions, quick, advisory, notify, model, editor, conn, state, tab, lookup, undo, edit, changed, split, first, index,
    detach: () => { for (const fn of attached) fn() },
    replace: () => { active = { ...model } as Monaco.editor.ITextModel } }
}

describe('query hint wildcard contract', () => {
  it('stops preferring the previous default schema after a database redirect', async () => {
    const fx = setup(['id'], 'SELECT * FROM T')
    fx.conn.defaultSchema = 'prior'
    await fx.quick()
    expect(fx.lookup.mock.calls[0][0].requests[0].path).toEqual(['db', 'prior', 'T'])
    fx.tab.database = fx.conn.database = 'master'
    fx.state.binding++
    fx.changed()
    fx.lookup.mockClear()
    await fx.quick()
    expect(fx.lookup.mock.calls[0][0].requests.map(r => r.path)).toEqual([['master', '*', 'T']])
    fx.fixes.dispose()
  })

  it.each(['sqlserver', 'bigquery'] as const)('preserves token boundaries when expanding compact %s SQL', async provider => {
    for (const [prefix, star, column] of [['SELECT', '*', 'id'], ['SELECT ', 'd.*', 'd.id']]) {
      const text = prefix + star + 'FROM (SELECT 1 AS id) d'
      for (const caller of ['hint', 'quick']) {
        const fx = setup([], text, provider === 'bigquery')
        if (caller === 'quick') await (await fx.quick())()
        else {
          const [site] = await fx.hints({
            version: 1, provider, isIncomplete: true, reasons: ['unknownWidth'], edges: [],
            items: [
              { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
              { kind: 'source', id: 1, scope: 0, span: { start: text.indexOf('('), end: text.length },
                name: { value: 'd', evidence: 'syntax' }, local: true },
              { kind: 'star', id: 2, scope: 0, span: { start: prefix.length, end: prefix.length + star.length }, source: 1 }
            ]
          })
          expect(site.columns.map(c => c.sql)).toEqual([column])
          await site.invoke!()
        }
        expect(fx.state.text).toBe('SELECT ' + column + ' FROM (SELECT 1 AS id) d')
        expect(fx.edit).toHaveBeenCalledOnce()
        fx.fixes.dispose()
      }
    }
    const [target] = findStarsInQuery('SELECT*FROM (SELECT 1 AS id) d', provider)
    const options = { dialect: provider, defaults: {} }
    expect((await expandStarTarget(target, { ...options, maxReplacementCharacters: 3 })).budgetExceeded).toBe(true)
    expect((await expandStarTarget(target, { ...options, maxReplacementCharacters: 4 })).replacement).toBe(' id ')
  })

  const accepts = (value: unknown, input: QueryHintsRequest = request) => {
    const result = queryHintsResultSchema.safeParse(value)
    return result.success && matchesQueryHintsRequest(result.data, input)
  }
  it('only accepts aligned structured wildcard types for conversion requests within metadata limits', () => {
    const typed = (dataTypes: unknown[], columns = names) => ({ ...graph(columns), projections: [{ path, columns, dataTypes }] })
    const valid = typed([{ base: 'int' }, null, null, null])
    for (const kind of ['narrowing', 'implicitConversion'] as const) {
      const input = { ...request, families: [kind] }
      expect(accepts(valid, input)).toBe(true)
      expect(accepts(typed([{ base: 'int' }]), input)).toBe(false)
      for (const bad of [{ base: 'int', precision: 38, scale: 3 }, { base: 'numeric', precision: 39, scale: 5 },
        { base: 'char' }, { base: 'datetime2', scale: 8 }, { base: 'money', collation: 'Latin1' },
        { base: 'varchar', capacity: { size: 8001, unit: 'bytes' } }, { base: 'nvarchar', capacity: { size: 4001, unit: 'utf16' } }])
        expect(accepts(typed([bad, null, null, null]), input)).toBe(false)
      expect(accepts(typed([{ base: 'varchar', capacity: { size: 3, unit: 'characters' } }, null, null, null]), input)).toBe(false)
      const huge = Array.from({ length: 280 }, (_, i) => 'c' + i)
      expect(accepts(typed(huge.map(() => ({ base: 'varchar', collation: 'x'.repeat(1000) })), huge), input)).toBe(false)
    }
    expect(accepts(valid)).toBe(false)
    expect(accepts(valid, { ...request, families: ['lineage'] })).toBe(false)
  })
  it('requires connected, requested SQL Server projections with complete types and an exact referenced path', () => {
    const base = graph(), p = base.projections![0]
    expect(accepts(base)).toBe(true)
    expect(accepts(base, { ...request, families: ['starCount'] })).toBe(false)
    expect(accepts(base, { ...request, context: { providerId: 'sqlserver' } })).toBe(false)
    expect(accepts({ ...base, attachSequence: undefined })).toBe(false)
    expect(accepts({ ...base, provider: 'bigquery' }, { ...request, context: { providerId: 'bigquery', connectionId } })).toBe(false)
    for (const projections of [undefined, [p, p], [{ ...p, types: ['int'] }], [{ ...p, columns: ['x', 'x'], types: [null, null] }],
      [{ ...p, path: ['db', 'dbo', 't'] }], [p, { ...p, path: ['db', 'dbo', 't'] }],
      [{ ...p, columns: ['x\u202e'], types: [null] }], [{ path, columns: Array.from({ length: 2001 }, (_, i) => String(i)) }],
      [{ path, columns: Array.from({ length: 1000 }, (_, i) => String(i) + '名'.repeat(100)) }]]) {
      expect(accepts({ ...base, projections })).toBe(false)
    }
  })

  function bigTable(star = '*', table = 'db.T', prefix = '') {
    const text = prefix + 'SELECT ' + star + ' FROM ' + table
    const path = ['sample-project', 'db', 'T']
    const columns = ['id', 'cost', 'Order']
    const types = ['INT64', 'NUMERIC', null]
    const site: QueryHintsResult = {
      version: 1, provider: 'bigquery', attachSequence: 0, isIncomplete: true, reasons: ['unknownWidth'], edges: [],
      items: [
        { kind: 'scope', id: 0, span: { start: prefix.length, end: text.length }, returnsRows: true },
        { kind: 'source', id: 1, scope: 0, span: { start: text.length - table.length, end: text.length },
          name: { value: 'T', evidence: 'syntax' }, path },
        { kind: 'star', id: 2, scope: 0, span: { start: prefix.length + 7, end: prefix.length + 7 + star.length }, source: 1 }
      ], projections: [{ path, columns, types }]
    }
    const context = { providerId: 'bigquery' as const, connectionId }
    return { text, site, path, columns, input: { ...request, context, text } }
  }

  it('accepts only aligned, facet-free GoogleSQL scalar evidence for the requested conversion families', () => {
    const { site, input, path, columns } = bigTable()
    const typed = (type: unknown) => ({ ...site, projections: [{ path, columns, dataTypes: [type, null, { base: 'STRING' }] }] })
    for (const kind of ['implicitConversion', 'narrowing'] as const) {
      const conversion = { ...input, families: [kind] }
      for (const base of ['INT64', 'NUMERIC', 'BIGNUMERIC', 'FLOAT64', 'STRING', 'BYTES'])
        expect(accepts(typed({ base }), conversion)).toBe(true)
      for (const bad of ['INT64', { base: 'int64' }, { base: 'DECIMAL' }, { base: 'BOOL' }, { base: 'ARRAY<INT64>' },
        { base: 'NUMERIC', precision: 12, scale: 4 }, { base: 'BYTES', capacity: { size: 8, unit: 'bytes' } },
        { base: 'STRING', collation: 'und_ci' }, { base: 'INT64', mode: 'REPEATED' }])
        expect(accepts(typed(bad), conversion)).toBe(false)
      expect(accepts({ ...site, projections: [{ path, columns, dataTypes: [null] }] }, conversion)).toBe(false)
      const both = { ...site, projections: [{ ...site.projections![0], dataTypes: [null, { base: 'NUMERIC' }, null] }] }
      expect(accepts(both, conversion)).toBe(false)
      expect(accepts(both, { ...input, families: [kind, 'starPreview'] })).toBe(true)
    }
    for (const family of ['trace', 'lineage', 'starPreview', 'insertTarget', 'setMapping'] as const)
      expect(accepts(typed(null), { ...input, families: [family] })).toBe(false)
  })

  it('charges the exact compact GoogleSQL type array including nulls against the shared metadata budget', () => {
    const { site, input, path } = bigTable()
    const dataTypes = Array.from({ length: 900 }, (_, i) => i % 2 ? { base: 'BIGNUMERIC' } : null)
    // The ASCII path is present twice, in the projection and the named source T.
    const room = queryHintLimits.metadataBytes - 2 * path.join('').length - 1 - JSON.stringify(dataTypes).length
    const fits = (bytes: number) => {
      const columns = dataTypes.map((_, i) => ('c' + i).padEnd(Math.floor((bytes + i) / dataTypes.length), 'x'))
      return accepts({ ...site, projections: [{ path, columns, dataTypes }] }, { ...input, families: ['narrowing'] })
    }
    expect(fits(room)).toBe(true)
    expect(fits(room + 1)).toBe(false)
  })

  it('requires connected BigQuery projections with distinct top-level names and no pseudo-columns', () => {
    const { site, input, path } = bigTable()
    expect(accepts(site, input)).toBe(true)
    expect(accepts({ ...site, attachSequence: undefined }, input)).toBe(false)
    expect(accepts(site, { ...input, context: { providerId: 'bigquery' } })).toBe(false)
    for (const columns of [['id', 'ID'], ['_PARTITIONTIME'], ['_TABLE_SUFFIX'], ['_CHANGE_TIMESTAMP'], ['a.b']])
      expect(accepts({ ...site, projections: [{ path, columns }] }, input)).toBe(false)
    for (const reserved of ['INFORMATION_SCHEMA', '_SESSION']) {
      const copy = structuredClone(site)
      copy.projections![0].path[1] = reserved
      const source = copy.items.find(item => item.kind === 'source')
      if (source?.kind === 'source' && source.path) source.path[1] = reserved
      expect(accepts(copy, input)).toBe(false)
    }
  })

  it.each(['*', '* EXCEPT (cost)', '* REPLACE (4 AS cost)'])('uses the existing BigQuery edit for a hot %s without another lookup', async star => {
    const { text, site, columns } = bigTable(star)
    const fx = setup(columns, text, true)
    fx.conn.server = 'sample-project'
    const [entry] = await fx.hints(site)
    expect(entry.columns.map(column => column.name)).toEqual(star.includes('EXCEPT') ? ['id', 'Order'] : columns)
    expect(entry.columns.map(column => column.type)).toEqual(star === '*' ? ['INT64', 'NUMERIC', undefined] :
      entry.columns.map(() => undefined))
    expect(fx.lookup).not.toHaveBeenCalled()
    expect(fx.edit).not.toHaveBeenCalled()
    await entry.invoke!()
    expect(fx.lookup).not.toHaveBeenCalled()
    expect(fx.edit).toHaveBeenCalledOnce()
    const quick = setup(columns, text, true)
    quick.conn.server = 'sample-project'
    await (await quick.quick())()
    expect(quick.state.text).toBe(fx.state.text)
    quick.fixes.dispose()
    fx.fixes.dispose()
  })

  it('requires the active BigQuery project, dataset and exact table spelling before granting expansion', async () => {
    for (const table of ['db.T', 'DB.T', 'other.T', 'db.t', 'T']) {
      const { text, site, columns } = bigTable('*', table)
      const fx = setup(columns, text, true)
      expect(await fx.hints(site)).toEqual([])
      fx.conn.server = 'sample-project'
      const available = await fx.hints(site)
      expect(available).toHaveLength(table === 'db.T' || table === 'T' ? 1 : 0)
      if (table === 'T') {
        fx.tab.database = 'other'
        await available[0].invoke!()
        expect(fx.edit).not.toHaveBeenCalled()
        expect(await fx.hints(site)).toEqual([])
      }
      expect(fx.lookup).not.toHaveBeenCalled()
      fx.fixes.dispose()
    }
  })

  it('expands only when literal BigQuery defaults and the indexed projection agree at that statement', async () => {
    const project = 'sEt @@DATASET_PROJECT_ID = "sample-project"; '
    const both = project + "SET @@dataset_id = 'db'; "
    for (const [prefix, table, available] of [
      [project, 'db.T', true], [project, 'T', false], [both, 'T', true],
      [both + "SET @@dataset_id = 'DB'; ", 'T', false],
      [both + 'SET @@dataset_project_id = @p; ', 'db.T', false],
      [both + 'SET @@dataset_id = @d; ', 'T', false],
      ['SET @@dataset_project_id = @p; SET @@dataset_id = @d; ' + both, 'T', true],
      [both + 'SET @@dataset_project_id = NULL; ', 'db.T', false],
      [both + 'SET @@dataset_id = NULL; ', 'T', false],
      [both + "SET @@dataset_id = CONCAT('d', 'b'); ", 'T', false],
      [both + 'CREATE TEMP TABLE T AS SELECT 1 AS n; ', 'T', false],
      [both + 'CALL ds.proc(); ', 'db.T', false],
      ["SET @@dataset_project_id = 'other-project'; ", 'db.T', false]
    ] as const) {
      const { text, site, columns } = bigTable('*', table, prefix)
      const fx = setup(columns, text, true)
      fx.tab.database = 'other'
      const hints = await fx.hints(site)
      expect(hints, text).toHaveLength(available ? 1 : 0)
      if (available) {
        expect(hints[0].columns.map(c => c.name)).toEqual(columns)
        await hints[0].invoke!()
        expect(fx.state.text).toBe(prefix + 'SELECT id, cost, `Order` FROM ' + table)
      }
      expect(fx.lookup).not.toHaveBeenCalled()
      fx.fixes.dispose()
    }
  })

  it('keeps script defaults out of ordinary Quick Fixes and respects possible session shadows', async () => {
    const prefix = "SET @@dataset_project_id = 'sample-project'; SET @@dataset_id = 'db'; "
    const { text, site, columns } = bigTable('*', 'T', prefix)
    const fx = setup(columns, text, true)
    await fx.actions()
    expect(await fx.hints(site)).toHaveLength(1)
    await fx.actions()
    expect(fx.lookup).not.toHaveBeenCalled()
    expect(findStarsInQuery(text, 'bigquery', 'project')[0].sources[0].kind).toBe('other')
    expect(findStarsInQuery(prefix + 'SELECT * FROM db.T', 'bigquery', 'project')[0].sources[0])
      .toMatchObject({ kind: 'object', parts: ['sample-project', 'db', 'T'] })
    fx.fixes.dispose()
  })

  it('honors a fully qualified BigQuery table path and cancels the edit after the index changes', async () => {
    const { text, site, columns } = bigTable('*', '`sample-project.db.T`')
    const fx = setup(columns, text, true)
    const [entry] = await fx.hints(site)
    expect(entry.columns.map(col => col.name)).toEqual(columns)
    fx.index.status!.staleMark = 1
    fx.changed()
    await entry.invoke!()
    expect(fx.edit).not.toHaveBeenCalled()
    expect(fx.lookup).not.toHaveBeenCalled()
    fx.fixes.dispose()
  })

  it('counts 62 stars with 64 sources and 32 other edges against the same 4000-reference budget', () => {
    const text = 'SELECT ' + '*, '.repeat(62) + 'x FROM t'
    const ids = Array.from({ length: 64 }, (_, i) => i + 1)
    const last = { start: text.length - 1, end: text.length }
    const items = [
      { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
      ...ids.map(id => ({ kind: 'source', id, scope: 0, local: true, span: last })),
      { kind: 'expression', id: 100, scope: 0, span: last },
      ...Array.from({ length: 62 }, (_, i) => ({ kind: 'star', id: 101 + i, scope: 0, sources: ids,
        span: { start: 7 + 3 * i, end: 8 + 3 * i } }))
    ]
    const edges = ids.slice(0, 33).map(from => ({ kind: 'contributes', from, to: 100, evidence: 'syntax' }))
    const result = { ...graph(), items, projections: undefined }
    expect(accepts({ ...result, edges: edges.slice(0, 32) }, { ...request, text })).toBe(true)
    expect(accepts({ ...result, edges }, { ...request, text })).toBe(false)
  })

  it('binds an ordered, unique list of source IDs in one scope', () => {
    const { items, ...base } = graph()
    const star = { ...items[1], source: undefined, sources: [2, 3] }
    const second = { kind: 'source', id: 3, scope: 0, span: { start: 14, end: sql.length }, local: true }
    const valid = (overrides: object, source = second) => accepts({ ...base, items: [items[0], { ...star, ...overrides }, items[2], source] })
    expect(valid({})).toBe(true)
    for (const sources of [[2], [2, 2], [2, 4], [2, 0], Array.from({ length: 65 }, (_, i) => i + 2)]) expect(valid({ sources })).toBe(false)
    expect(valid({ source: 2 })).toBe(false)
    expect(valid({}, { ...second, scope: 1 })).toBe(false)
    expect(valid({}, { ...second, path } as typeof second)).toBe(false)
  })
})

describe('passive stars and Quick Fix parity', () => {
  it.each(['*', 'v.*'])('expands %s across a SQL Server CROSS JOIN with a named VALUES source', async star => {
    const left = '(SELECT 1 AS id) a', right = '(VALUES (2, 3), (4, 5)) AS v(x, [Order])'
    const text = 'SELECT ' + star + ' FROM ' + left + ' CROSS JOIN ' + right
    const expected = star === '*' ? ['a.id', 'v.x', 'v.[Order]'] : ['v.x', 'v.[Order]']
    const site = (end: number): QueryHintsResult => ({
      provider: 'sqlserver', version: 1, reasons: ['unknownWidth'], isIncomplete: true, edges: [],
      items: [
        { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
        { kind: 'star', id: 1, scope: 0, span: { start: 7, end: 7 + star.length },
          ...star === '*' ? { sources: [2, 3] } : { source: 3 } },
        { kind: 'source', id: 2, scope: 0, local: true, name: { value: 'a', evidence: 'syntax' },
          span: { start: text.indexOf(left), end: text.indexOf(left) + left.length } },
        { kind: 'source', id: 3, scope: 0, local: true, name: { value: 'v', evidence: 'syntax' },
          span: { start: text.indexOf(right), end } }
      ]
    })
    const hint = setup([], text)
    expect(await hint.hints(site(text.length - 1))).toEqual([])
    const [entry] = await hint.hints(site(text.length))
    expect(entry.columns.map(c => c.sql)).toEqual(expected)
    await entry.invoke!()
    expect(hint.state.text).toBe(text.replace(star, expected.join(', ')))
    expect(hint.lookup).not.toHaveBeenCalled()
    hint.fixes.dispose()
    const quick = setup([], text)
    await (await quick.quick())()
    expect(quick.state.text).toBe(hint.state.text)
    expect(quick.lookup).not.toHaveBeenCalled()
    quick.fixes.dispose()
  })

  it.each([
    ['(SELECT 1 AS d, 2 AS extra) AS d', 'd', 'd', 'd.d'],
    ['(SELECT 1 AS `Order`, 2 AS extra) AS `order`', 'order', 'Order', '`order`.`Order`'],
    ['db.D', 'D', 'd', 'D.d'],
    ['db.D AS src', 'src', 'd', 'd']
  ])('addresses a GoogleSQL field without selecting the entire row from %s', async (from, alias, field, expected) => {
    const text = 'SELECT * FROM ' + from
    const local = from.startsWith('(')
    const path = ['proj', 'db', 'D'], columns = [field, 'extra']
    const site: QueryHintsResult = {
      provider: 'bigquery', version: 1, reasons: ['unknownWidth'], isIncomplete: true, edges: [],
      ...!local && { attachSequence: 0, projections: [{ path, columns }] },
      items: [
        { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
        { kind: 'source', id: 1, scope: 0, name: { value: alias, evidence: 'syntax' },
          span: { start: 14, end: local ? text.length : 18 }, ...local ? { local: true as const } : { path } },
        { kind: 'star', id: 2, scope: 0, source: 1, span: { start: 7, end: 8 } }
      ]
    }
    const hint = setup(columns, text, true)
    const [entry] = await hint.hints(site)
    expect(entry.columns.map(c => c.sql)).toEqual([expected, 'extra'])
    await entry.invoke!()
    expect(hint.state.text).toBe(text.replace('*', expected + ', extra'))
    expect(hint.lookup).not.toHaveBeenCalled()
    hint.fixes.dispose()
    const quick = setup(columns, text, true)
    await quick.quick()
    await (await quick.quick())()
    expect(quick.state.text).toBe(hint.state.text)
    expect(quick.lookup).toHaveBeenCalledTimes(local ? 0 : 1)
    quick.fixes.dispose()
  })

  it('charges the GoogleSQL range prefix and withholds shadowed fields of unnamed inputs', async () => {
    const text = 'SELECT * FROM (SELECT 1 AS d) d'
    const [target] = findStarsInQuery(text, 'bigquery')
    expect((await expandStarTarget(target, { dialect: 'bigquery', defaults: {}, maxReplacementCharacters: 2 })).budgetExceeded).toBe(true)
    const [tsql] = findStarsInQuery(text, 'sqlserver')
    expect((await expandStarTarget(tsql, { dialect: 'sqlserver', defaults: {} })).replacement).toBe('d')
    const [anonymous] = findStarsInQuery('SELECT * FROM (SELECT 1 AS d) CROSS JOIN (SELECT 2 AS x) d', 'bigquery')
    expect(await expandStarTarget(anonymous, { dialect: 'bigquery', defaults: {} })).toMatchObject({ status: 'unresolvedSource', canRefresh: false })
  })

  it.each([['d', 'r'], ['l', 'D']])('keeps USING keys independent of the range variables %s and %s', async (left, right) => {
    const a = '(SELECT 1 AS d, 2 AS x) ' + left, b = '(SELECT 1 AS d, 3 AS y) ' + right
    for (const star of ['*', '* EXCEPT (d)', '* REPLACE (7 AS d)']) {
      const text = 'SELECT ' + star + ' FROM ' + a + ' FULL JOIN ' + b + ' USING (d)'
      const fx = setup([], text, true)
      const source = (id: number, value: string, from: string) => {
        const start = text.indexOf(from)
        return { kind: 'source' as const, id, scope: 0, local: true as const, name: { value, evidence: 'syntax' as const },
          span: { start, end: start + from.length } }
      }
      const sites = await fx.hints({
        provider: 'bigquery', version: 1, reasons: ['unknownWidth'], isIncomplete: true, edges: [],
        items: [{ kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
          source(1, left, a), source(2, right, b),
          { kind: 'star', id: 3, scope: 0, sources: [1, 2], span: { start: 7, end: 7 + star.length } }]
      })
      if (star === '*') {
        expect(sites).toEqual([])
        expect((await fx.actions()).actions.some(action => action.command?.id === quickFixExpandStarConfirmCommand)).toBe(false)
      } else {
        const expected = (star.includes('REPLACE') ? '7 AS d, ' : '') + left + '.x, ' + right + '.y'
        expect(sites[0].columns.map(c => c.sql).join(', ')).toBe(expected)
        await (await fx.quick())()
        expect(fx.state.text).toBe(text.replace(star, expected))
      }
      expect(fx.lookup).not.toHaveBeenCalled()
      fx.fixes.dispose()
    }
  })

  it('never populates a separate whole-document parse cache from passive hints', async () => {
    const parse = vi.spyOn(expandStar, 'findStarsInQuery')
    const fx = setup()
    try {
      await fx.hints()
      expect(parse).toHaveBeenCalledOnce()
      await fx.quick()
      expect(parse).toHaveBeenCalledTimes(2)
      await fx.hints()
      expect(parse).toHaveBeenCalledTimes(2)
    } finally { parse.mockRestore(); fx.fixes.dispose() }
  })

  it('resolves visible sites without reading or populating language.lookup, with no action in a read-only editor', async () => {
    const fx = setup()
    expect(await fx.fixes.resolveQueryHintStars(fx.model, graph(), fx.editor, () => true, () => false)).toEqual([])
    fx.state.readOnly = true
    const [entry] = await fx.hints()
    expect(entry.columns.map(c => [c.name, c.type])).toEqual([['id', 'int'], ['ID', undefined], ['Order', 'int'], ['a]b', 'int']])
    expect(entry.invoke).toBeUndefined()
    expect(fx.lookup).not.toHaveBeenCalled()
    expect(fx.edit).not.toHaveBeenCalled()
    fx.state.readOnly = false
    await fx.quick()
    expect(fx.lookup).toHaveBeenCalledTimes(1)
    fx.fixes.dispose()
  })

  it('suppresses a missing, shifted, unproven or differently cased source without refreshing', async () => {
    const fx = setup()
    const base = graph(), [scope, star, source] = base.items
    for (const changed of [
      { ...base, projections: undefined }, { ...base, reasons: ['budget'] as ['budget'] },
      { ...base, items: [scope, { ...star, source: undefined }, source] },
      { ...base, items: [scope, star, { ...source, span: { start: 15, end: sql.length } }] },
      { ...base, items: [scope, star, { ...source, name: { value: 't', evidence: 'syntax' as const } }] },
      { ...base, items: [scope, star, { ...source, local: true as const, path: undefined }] }
    ]) expect(await fx.hints(changed)).toEqual([])
    expect(fx.lookup).not.toHaveBeenCalled()
    fx.fixes.dispose()
  })

  it.each(['true', '[1, 2]', 'STRUCT<a INT64, b STRING>(1, "b")'])('preserves local GoogleSQL EXCEPT, REPLACE and USING with %s', async expression => {
    const text = `WITH L AS (SELECT 1 AS id, 2 AS a), R AS (SELECT 1 AS id, 3 AS b) SELECT * EXCEPT (b) REPLACE (${expression} -- keep AS outside this comment\r\n AS a) FROM L JOIN R USING (id)`
    const fx = setup([], text, true)
    const source = (name: string, id: number) => {
      const start = text.lastIndexOf(' ' + name + ' ') + 1
      return { kind: 'source' as const, id, scope: 0, local: true as const, span: { start, end: start + 1 }, name: { value: name, evidence: 'syntax' as const } }
    }
    const [entry] = await fx.hints({
      provider: 'bigquery', version: 1, reasons: ['unknownWidth'], isIncomplete: true, edges: [],
      items: [{ kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
        { kind: 'star', id: 1, scope: 0, sources: [2, 3], span: { start: text.indexOf('*'), end: text.indexOf(' FROM') } },
        source('L', 2), source('R', 3)]
    })
    expect(entry.columns.map(c => c.sql)).toEqual(['id', `${expression} AS a`])
    const start = text.indexOf(expression, text.indexOf('REPLACE'))
    expect(entry.columns[1]).toMatchObject({ replaced: true, replacementSpan: { start, end: start + expression.length } })
    expect(entry.columns[1].inputs).toBeUndefined()
    expect(entry.columns[1].type).toBeUndefined()
    expect(fx.lookup).not.toHaveBeenCalled()
    await entry.invoke!()
    expect(fx.state.text).toContain(`SELECT id, ${expression} AS a FROM L`)
    fx.fixes.dispose()
  })

  it.each([["'renamed'", 'renamed'], ["N'O''Brien'", "[O'Brien]"], ['[other name]', '[other name]']])(
    'keeps the T-SQL assignment alias %s instead of expanding its source column', async (alias, expected) => {
      const text = `SELECT * FROM (SELECT ${alias} = src.original FROM (SELECT 1 AS original) src) d`
      for (const caller of ['hint', 'quick']) {
        const fx = setup([], text)
        if (caller === 'quick') await (await fx.quick())()
        else {
          const [site] = await fx.hints({
            version: 1, provider: 'sqlserver', isIncomplete: true, reasons: ['unknownWidth'], edges: [],
            items: [
              { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
              { kind: 'source', id: 1, scope: 0, span: { start: text.indexOf('('), end: text.length },
                name: { value: 'd', evidence: 'syntax' }, local: true },
              { kind: 'star', id: 2, scope: 0, span: { start: 7, end: 8 }, source: 1 }
            ]
          })
          expect(site.columns.map(c => c.sql)).toEqual([expected])
          await site.invoke!()
        }
        expect(fx.state.text).toBe(text.replace('*', expected))
        expect(fx.lookup).not.toHaveBeenCalled()
        fx.fixes.dispose()
      }
    })

  it('expands the indexed target columns on a synonym path only when their visibility is known', async () => {
    const [star] = findStarsInQuery('SELECT * FROM dbo.Clients', 'sqlserver')
    const row = answer(['db', 'dbo', 'Clients'], ['id', 'internal', 'city'])
    const object = { ...row.object!, kind: 'synonym' }
    const items = row.items.map(item => item.name === 'internal' ? { ...item, detail: 'HIDDEN' } : item)
    const lookup = vi.fn(async (requests: readonly LanguageLookupPath[]) => {
      expect(requests).toMatchObject([{ path: row.path, details: true }])
      return [{ ...row, object, items }]
    })
    const options = { dialect: 'sqlserver' as const, defaults: { database: 'db' }, lookup }
    expect((await expandStarTarget(star, options)).replacement).toBe('id, city')
    lookup.mockResolvedValueOnce([{ ...row, object: { ...object, starVisibilityKnown: undefined }, items }])
    expect((await expandStarTarget(star, options)).replacement).toBeUndefined()
  })

  it('does not mistake a SQL Server collation for a projection alias', async () => {
    for (const [tail, expected] of [
      [' FROM dbo.T t) d', undefined], [' AS n FROM dbo.T t) d', 'n'], [' FROM dbo.T t) d(n)', 'n']
    ] as const) {
      const [target] = findStarsInQuery('SELECT * FROM (SELECT t.name COLLATE Latin1_General_CI_AS' + tail, 'sqlserver')
      const lookup = vi.fn()
      expect((await expandStarTarget(target, { dialect: 'sqlserver', defaults: {}, lookup })).replacement).toBe(expected)
      expect(lookup).not.toHaveBeenCalled()
    }
  })

  it.each(['sqlserver', 'bigquery'] as const)('rejects an unnamed expression ending in a dotted path for %s', async dialect => {
    const [star] = findStarsInQuery('SELECT * FROM (SELECT 1 + s.value FROM (SELECT 1 AS value) s) d', dialect)
    const lookup = vi.fn()
    expect((await expandStarTarget(star, { dialect, defaults: {}, lookup })).replacement).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })

  it.each([
    ...['option', 'offset', 'pivot', 'unpivot'].map(alias => ({ big: true, select: 'x ' + alias + ', 99 AS x, 100 AS y', expected: [alias, 'x', 'y'] })),
    ...['limit', 'qualify', 'offset', 'window', 'throw'].map(alias =>
      ({ big: false, select: 'x ' + alias + ', 99 AS x, 100 AS y', expected: [alias, 'x', 'y'] })),
    { big: true, select: '7 AS `CURRENT_TIMESTAMP`, 8 AS `current_date`', expected: ['`CURRENT_TIMESTAMP`', '`current_date`'] },
    { big: true, select: '7 AS `CURRENT_TIME`, 8 AS `CURRENT_DATETIME`', expected: ['`CURRENT_TIME`', '`CURRENT_DATETIME`'] }
  ])('preserves the full projection of $select in both expansion paths', async ({ big, select, expected }) => {
    const text = 'SELECT * FROM (SELECT ' + select + ' FROM (SELECT 1 AS x) src) d'
    for (const caller of ['hint', 'quick']) {
      const fx = setup([], text, big)
      if (caller === 'quick') await (await fx.quick())()
      else {
        const [site] = await fx.hints({
          version: 1, provider: big ? 'bigquery' : 'sqlserver', isIncomplete: true, reasons: ['unknownWidth'], edges: [],
          items: [
            { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
            { kind: 'source', id: 1, scope: 0, span: { start: text.indexOf('('), end: text.length },
              name: { value: 'd', evidence: 'syntax' }, local: true },
            { kind: 'star', id: 2, scope: 0, span: { start: 7, end: 8 }, source: 1 }
          ]
        })
        expect(site.columns.map(c => c.sql)).toEqual(expected)
        await site.invoke!()
      }
      expect(fx.state.text).toBe(text.replace('*', expected.join(', ')))
      expect(fx.lookup).not.toHaveBeenCalled()
      fx.fixes.dispose()
    }
  })

  it.each(['recursive', 'offset', 'schemabinding', 'natural', 'using', 'apply', 'straight_join'])(
    'keeps a local SQL Server name %s and both sides of MERGE JOIN', async name => {
      const text = 'WITH ' + name + ' AS (SELECT 1 AS a) SELECT * FROM ' + name + ' x INNER MERGE JOIN (SELECT 2 AS b) y ON x.a = y.b'
      const [star] = findStarsInQuery(text, 'sqlserver')
      const lookup = vi.fn()
      const result = await expandStarTarget(star, { dialect: 'sqlserver', defaults: {}, lookup })
      expect(result.columns?.map(c => c.sql)).toEqual(['x.a', 'y.b'])
      expect(lookup).not.toHaveBeenCalled()
    })

  it('shares a CTE between set arms but retires it at a new SQL Server statement', () => {
    const text = 'WITH c AS (SELECT 1 AS a) SELECT * FROM c UNION ALL SELECT * FROM c\nSELECT * FROM c'
    const stars = findStarsInQuery(text, 'sqlserver')
    expect(stars.map(star => star.sources[0].kind)).toEqual(['cte', 'cte', 'object'])
  })

  it.each(['limit', 'window', 'offset', 'qualify', 'throw'])(
    'does not end a SQL Server projection or FROM at a contextual identifier %s', async word => {
      const text = 'SELECT * FROM (SELECT 1 AS a, ' + word + ' AS b, 3 AS c FROM (SELECT 2 AS [' + word + ']) s) AS ' +
        word + ' CROSS JOIN (SELECT 4 AS d) y'
      const [star] = findStarsInQuery(text, 'sqlserver')
      const result = await expandStarTarget(star, { dialect: 'sqlserver', defaults: {}, lookup: vi.fn() })
      expect(result.columns?.map(c => c.name)).toEqual(['a', 'b', 'c', 'd'])
    })

  it('keeps reserved path components inside GoogleSQL expressions', async () => {
    const [star] = findStarsInQuery('SELECT * FROM (SELECT r.from AS a, r.case AS b, r.limit AS c FROM ds.t r) x', 'bigquery')
    const result = await expandStarTarget(star, { dialect: 'bigquery', defaults: {}, lookup: vi.fn() })
    expect(result.columns?.map(c => c.name)).toEqual(['a', 'b', 'c'])
  })

  it.each([
    ['? AS b, ? AS a', false],
    ['? + ? AS b, 7 * ? AS a', false],
    ['? AS a, ? AS b', true],
    ['@second AS b, @first AS a', true],
    ['? AS b, "?" AS a', true],
    ['? AS b, 2 /* ? */ + 1 AS a', true]
  ] as const)('checks positional bindings before reordering REPLACE (%s)', async (list, safe) => {
    const text = 'WITH t AS (SELECT 1 AS a, 2 AS b) SELECT * REPLACE (' + list + ') FROM t'
    const [star] = findStarsInQuery(text, 'bigquery')
    const expanded = await expandStarTarget(star, { dialect: 'bigquery', defaults: {}, lookup: vi.fn() })
    expect(!!expanded.replacement).toBe(safe)
    if (!safe) {
      expect(expanded.message).toContain('positional parameters')
      const fx = setup([], text, true)
      const start = text.indexOf('*')
      const from = text.indexOf(' FROM t')
      expect(await fx.hints({
        version: 1, provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: [],
        items: [
          { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
          { kind: 'source', id: 1, scope: 0, span: { start: text.length - 1, end: text.length },
            name: { value: 't', evidence: 'syntax' }, local: true },
          { kind: 'star', id: 2, scope: 0, span: { start, end: from }, source: 1 }
        ]
      })).toEqual([])
      expect(fx.state.text).toBe(text)
      expect(fx.lookup).not.toHaveBeenCalled()
      fx.fixes.dispose()
    }
  })

  it('expands a named array as a single slot in both the local hint and the Quick Fix', async () => {
    const text = 'SELECT * FROM (SELECT [r.a, r.b] AS arr, 9 AS a FROM (SELECT 1 AS a, 2 AS b) r) d'
    for (const caller of ['hint', 'quick']) {
      const fx = setup([], text, true)
      if (caller === 'quick') await (await fx.quick())()
      else {
        const [site] = await fx.hints({
          version: 1, provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: [],
          items: [
            { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
            { kind: 'source', id: 1, scope: 0, span: { start: text.indexOf('('), end: text.length },
              name: { value: 'd', evidence: 'syntax' }, local: true },
            { kind: 'star', id: 2, scope: 0, span: { start: 7, end: 8 }, source: 1 }
          ]
        })
        expect(site.columns.map(c => c.name)).toEqual(['arr', 'a'])
        await site.invoke!()
      }
      expect(fx.state.text).toBe(text.replace('*', 'arr, a'))
      expect(fx.lookup).not.toHaveBeenCalled()
      fx.fixes.dispose()
    }
  })

  it.each([4, 200, 201])('preserves quoting and one undo operation at %i columns for both callers', async count => {
    const columns = [...names, ...Array.from({ length: count - 4 }, (_, i) => 'col' + i)]
    for (const via of ['hint', 'quick']) {
      const fx = setup(columns)
      if (via === 'quick') await (await fx.quick())()
      else {
        const [entry] = await fx.hints()
        expect(entry.columns).toHaveLength(count)
        expect(fx.lookup).not.toHaveBeenCalled()
        await entry.invoke!()
      }
      if (count > 200) {
        expect(fx.edit).not.toHaveBeenCalled()
        const button = fx.notify.mock.calls[0][0].actions[0]
        button.run()
        button.run()
      } else expect(fx.notify).not.toHaveBeenCalled()
      expect(fx.edit).toHaveBeenCalledTimes(1)
      expect(fx.undo).toHaveBeenCalledTimes(2)
      expect(fx.state.text).toBe('SELECT ' + ['id', 'ID', '[Order]', '[a]]b]', ...columns.slice(4)].join(', ') + ' FROM dbo.T')
      fx.fixes.dispose()
    }
  })

  it.each(['edit', 'replace', 'binding', 'cycle', 'expired', 'index', 'readonly', 'parked', 'detached', 'dispose'])('retires immediate and pending actions on %s', async change => {
    for (const via of ['hint', 'quick', 'toast']) {
      const fx = setup(via === 'toast' ? Array.from({ length: 201 }, (_, i) => 'c' + i) : names)
      const invoke = via === 'hint' ? (await fx.hints())[0].invoke! : await fx.quick()
      if (via === 'toast') await invoke()
      switch (change) {
        case 'edit': fx.state.version++; break
        case 'replace': fx.replace(); break
        case 'binding': fx.state.binding++; break
        case 'cycle': fx.tab.targetId = 'b'; fx.changed(); fx.tab.targetId = 'a'; fx.changed(); break
        case 'expired': vi.spyOn(Date, 'now').mockReturnValue(Date.now() + starEditLifetimeMs + 1); break
        case 'index': fx.fixes.clearConnectionCache(connectionId); break
        case 'readonly': fx.state.readOnly = true; break
        case 'detached': fx.detach(); break
        case 'parked': fx.state.present = false; break
        case 'dispose': fx.fixes.dispose(); break
      }
      try {
        if (via === 'toast') fx.notify.mock.calls[0][0].actions[0].run()
        else await invoke()
        expect(fx.edit).not.toHaveBeenCalled()
        expect(fx.undo).not.toHaveBeenCalled()
      } finally { vi.restoreAllMocks(); fx.fixes.dispose() }
    }
  })

  it.each(['quick', 'advisory', 'shortcut'])('drops an in-flight %s expansion if its editor leaves and returns to a shared model', async caller => {
    const fx = setup(Array.from({ length: 201 }, (_, i) => 'c' + i), 'SELECT * FROM ds.Orders', true)
    fx.split.enabled = true
    const advisory = caller === 'quick' ? undefined : fx.advisory()
    const pending = advisory ? advisory.expandStarHint('q', (await advisory.refreshTab('q'))[0], caller === 'shortcut' ? () => true : undefined)
      : fx.actions().then(result => result.actions.length > 0)
    fx.first.rebind()
    expect(await pending).toBe(false)
    expect(fx.notify).not.toHaveBeenCalled()
    expect(fx.edit).not.toHaveBeenCalled()
    advisory?.dispose()
    fx.fixes.dispose()
  })

  it.each(['quick', 'advisory'])('retires only the rebound editor’s pending %s confirmation on a shared model', async caller => {
    const fx = setup(Array.from({ length: 201 }, (_, i) => 'c' + i), 'SELECT * FROM ds.Orders', true)
    fx.split.enabled = true
    const advisory = caller === 'advisory' ? fx.advisory() : undefined
    const hint = (await advisory?.refreshTab('q'))?.[0]
    for (const focused of [0, 1]) {
      fx.split.focused = focused
      if (advisory) await advisory.expandStarHint('q', hint!)
      else await (await fx.quick())()
    }
    const [first, second] = fx.notify.mock.calls.map(([toast]) => toast.actions[0])
    expect(fx.first.changing.size).toBe(1)
    fx.first.rebind()
    fx.split.focused = 0
    expect(fx.first.changing.size).toBe(0)
    first.run()
    expect(fx.edit).not.toHaveBeenCalled()
    expect(fx.undo).not.toHaveBeenCalled()
    second.run()
    expect(fx.edit).toHaveBeenCalledOnce()
    expect(fx.undo).toHaveBeenCalledTimes(2)
    advisory?.dispose()
    fx.fixes.dispose()
  })

  it.each(['quick', 'hint', 'advisory', 'shortcut'])('invalidates a pending %s confirmation on a new stale mark alone', async caller => {
    const big = caller === 'advisory' || caller === 'shortcut'
    const fx = setup(Array.from({ length: 201 }, (_, i) => 'c' + i), big ? 'SELECT * FROM ds.Orders' : sql, big)
    const advisory = big ? fx.advisory() : undefined
    if (advisory) await advisory.expandStarHint('q', (await advisory.refreshTab('q'))[0], caller === 'shortcut' ? () => true : undefined)
    else if (caller === 'quick') await (await fx.quick())()
    else await (await fx.hints())[0].invoke!()
    const confirm = fx.notify.mock.calls[0][0].actions[0]
    fx.index.status!.staleMark = 1
    fx.changed()
    confirm.run()
    expect(fx.edit).not.toHaveBeenCalled()
    expect(fx.undo).not.toHaveBeenCalled()
    advisory?.dispose()
    fx.fixes.dispose()
  })

  it('checks the original wildcard text captured before a lookup', async () => {
    const fx = setup()
    fx.lookup.mockImplementationOnce(async ({ requests }) => {
      fx.state.text = 'SELECT 1 FROM dbo.T'
      return { ok: true, value: { index: 'ready', answers: requests.map(r => answer(r.path, names)) } }
    })
    const run = await fx.quick()
    expect(await run()).toBe('stale')
    expect(fx.edit).not.toHaveBeenCalled()
    fx.fixes.dispose()
  })

  it('rechecks after an asynchronous confirmation and refuses manufactured command arguments', async () => {
    let approve!: (value: boolean) => void
    const fx = setup(Array.from({ length: 201 }, (_, i) => 'c' + i), sql, false, () => new Promise(resolve => { approve = resolve }))
    const run = await fx.quick()
    const wait = run()
    fx.tab.database = 'elsewhere'
    approve(true)
    expect(await wait).toBe('stale')
    expect(await run()).toBe('stale')
    expect(await fx.fixes.runExpandStarConfirm({ uri: 'query:1', version: 1, replacement: 'foo' })).toBe('stale')
    expect(fx.edit).not.toHaveBeenCalled()
    fx.fixes.dispose()
  })

  it.each(['\n', '\r\n', ' ', '\t', ''])('keeps End in a wide statement unless it starts the next statement (separator %j)', async separator => {
    const first = 'SELECT * FROM ds.Orders;'
    const fx = setup(Array.from({ length: 20 }, (_, i) => 'c' + i), first + separator + 'SELECT 1', true)
    const hygiene = fx.advisory()
    await hygiene.refreshTab('q')
    const context = { id: 'q', model: fx.model, editor: fx.editor, actions: [], current: () => true,
      view: { provider: 'bigquery' as const }, caret: first.length, selections: [], existing: () => false }
    for (const mode of ['always', 'statement'] as const) {
      const settings = { ...defaultSettings, 'textEditor.queryHints.starAction.mode': mode,
        'textEditor.queryHints.starAction.scope': mode === 'always' ? 'statement' as const : 'all' as const }
      expect(wideStarActions(hygiene, { ...context, settings, caret: first.length - 1 })).toHaveLength(1)
      expect(wideStarActions(hygiene, { ...context, settings })).toHaveLength(separator ? 1 : 0)
    }
    hygiene.dispose()
    fx.fixes.dispose()
  })

  it.each([200, 201])('shares an existing wide-table advisory at %i columns without another lookup', async count => {
    const fx = setup(Array.from({ length: count }, (_, i) => 'c' + i), 'SELECT * FROM ds.Orders', true)
    const hygiene = fx.advisory()
    const [hint] = await hygiene.refreshTab('q')
    const lookups = fx.lookup.mock.calls.length
    const actions: (() => void | Promise<void>)[] = []
    const settings = { ...defaultSettings, 'textEditor.queryHints.starAction.mode': 'always' as const }
    let owned = true
    const context = { id: 'q', model: fx.model, editor: fx.editor, actions, settings,
      view: { provider: 'bigquery' as const }, caret: 0, selections: [], existing: () => false, current: () => owned }
    expect(wideStarActions(hygiene, { ...context, existing: () => true })).toEqual([])
    expect(wideStarActions(hygiene, { ...context, settings: { ...settings, 'textEditor.googleSql.costHygieneHints': false } })).toEqual([])
    expect(wideStarActions(hygiene, { ...context, settings: { ...settings, 'textEditor.queryHints.starAction.bare': false } })).toEqual([])
    expect(wideStarActions(hygiene, { ...context, settings: { ...settings, 'textEditor.queryHints.starAction.mode': 'off' } })).toEqual([])
    expect(hygiene.getSnapshot().get('q')?.hints).toContain(hint)
    expect(hygiene.editableStars('q', fx.model, fx.editor)).toEqual([hint])
    expect(actions).toHaveLength(0)
    const duplicate = { editableStars: () => [hint, hint], expandStarHint: hygiene.expandStarHint.bind(hygiene) }
    expect(wideStarActions(duplicate, context)).toMatchObject([
      { line: 1, column: 9, action: 0, icon: 'replace', label: 'Expand * · wide table' }
    ])
    expect(wideStarActions(duplicate, { ...context, actions: [],
      settings: { ...settings, 'textEditor.queryHints.starAction.detail': 'brief' } }))
      .toMatchObject([{ label: 'Expand *', icon: 'replace', action: 0 }])
    const [plain] = wideStarActions(duplicate, { ...context, actions: [],
      settings: { ...settings, 'textEditor.queryHints.appearance.icons': false } })
    expect(plain.label).toBe('Expand * · wide table')
    expect(plain.icon).toBeUndefined()
    expect(plain.action).toBe(0)
    expect(actions).toHaveLength(1)
    expect(fx.lookup).toHaveBeenCalledTimes(lookups)
    await actions[0]()
    expect(fx.lookup).toHaveBeenCalledTimes(lookups)
    if (count === 201) {
      expect(fx.edit).not.toHaveBeenCalled()
      owned = false
      await fx.notify.mock.calls[0][0].actions[0].run()
      expect(fx.edit).not.toHaveBeenCalled()
    } else {
      expect(fx.edit).toHaveBeenCalledOnce()
      expect(fx.undo).toHaveBeenCalledTimes(2)
    }
    hygiene.dispose()
    fx.fixes.dispose()
  })

  it('explains a replaced alias disambiguator without attempting a second edit or a lookup', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
    const confirm = vi.fn(async () => false)
    const fx = setup(Array.from({ length: 201 }, (_, i) => 'c' + i), 'SELECT * FROM ds.Other', true, confirm)
    const hygiene = fx.advisory()
    try {
      await hygiene.refreshTab('q')
      clock.mockReturnValue(10 + lookupCacheLimits.ttlMs / 2)
      fx.state.text = 'SELECT a.* FROM ds.Wide a CROSS JOIN ds.Other b;\nSELECT * FROM ds.Other'
      fx.state.version++
      const [qualified, other] = await hygiene.refreshTab('q')
      expect(qualified.starSite?.qualified).toBe(true)
      // The regular menu refreshes Other after it expires. Wide is still fresh.
      clock.mockReturnValue(11 + lookupCacheLimits.ttlMs)
      expect(await hygiene.expandStarHint('q', other)).toBe(false)
      expect(confirm).toHaveBeenCalledOnce()
      fx.notify.mockClear()
      fx.lookup.mockClear()
      expect(await hygiene.expandStarHint('q', qualified, () => true)).toBe(false)
      expect(fx.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Quick Fix'), 'info')
      expect(fx.lookup).not.toHaveBeenCalled()
      expect(confirm).toHaveBeenCalledOnce()
      expect(fx.edit).not.toHaveBeenCalled()
    } finally { clock.mockRestore(); hygiene.dispose(); fx.fixes.dispose() }
  })

  it('keeps an expired advisory shortcut cache-only and lets the ordinary cost menu refresh it', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
    const fx = setup(Array.from({ length: 16 }, (_, i) => 'c' + i), 'SELECT * FROM ds.Orders', true)
    const hygiene = fx.advisory()
    try {
      const [hint] = await hygiene.refreshTab('q')
      expect((await hygiene.refreshTab('q'))[0]).toBe(hint)
      clock.mockReturnValue(11 + lookupCacheLimits.ttlMs)
      expect(await hygiene.expandStarHint('q', hint, () => true)).toBe(false)
      expect(fx.lookup).toHaveBeenCalledOnce()
      expect(fx.notify).toHaveBeenCalledWith(expect.stringContaining('Quick Fix'), 'info')
      expect(fx.edit).not.toHaveBeenCalled()
      expect(await hygiene.expandStarHint('q', hint)).toBe(true)
      expect(fx.lookup).toHaveBeenCalledTimes(2)
      expect(fx.edit).toHaveBeenCalledOnce()
    } finally { clock.mockRestore(); hygiene.dispose(); fx.fixes.dispose() }
  })

  it.each([
    { status: { state: 'ready', stale: 1 } }, { status: { state: 'ready', staleMark: 42 } },
    { status: { state: 'building' } }, { status: undefined }, { requestId: 'refresh' }, { error: 'failed' }
  ])('keeps the advisory but withholds its editor shortcut on an unsettled index %j', async index => {
    const fx = setup(Array.from({ length: 16 }, (_, i) => 'c' + i), 'SELECT * FROM proj.ds.Orders', true)
    const hygiene = fx.advisory()
    try {
      await hygiene.refreshTab('q')
      Object.assign(fx.index, index)
      fx.changed()
      const [hint] = await hygiene.refreshTab('q')
      expect(hint.code).toBe('select-star-wide')
      expect(hygiene.editableStars('q', fx.model, fx.editor)).toEqual([])
      const lookups = fx.lookup.mock.calls.length
      expect(await hygiene.expandStarHint('q', hint, () => true)).toBe(false)
      expect(fx.lookup).toHaveBeenCalledTimes(lookups)
      expect(fx.edit).not.toHaveBeenCalled()
      expect(await hygiene.expandStarHint('q', hint)).toBe(true)
    } finally { hygiene.dispose(); fx.fixes.dispose() }
  })

  it.each(['elapsed', 'stale', 'replaced'] as const)('checks pending wide approval after the lookup TTL (%s)', async change => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
    let reviewing!: () => void, finish!: (answer: boolean) => void
    const started = new Promise<void>(resolve => { reviewing = resolve })
    const confirm = vi.fn(async () => false).mockImplementationOnce(() => new Promise<boolean>(resolve => {
      finish = resolve
      reviewing()
    }))
    const fx = setup(Array.from({ length: 201 }, (_, i) => 'c' + i), 'SELECT * FROM proj.ds.Orders', true, confirm)
    const hygiene = fx.advisory()
    try {
      const [hint] = await hygiene.refreshTab('q')
      const pending = hygiene.expandStarHint('q', hint, () => true)
      await started
      clock.mockReturnValue(11 + lookupCacheLimits.ttlMs)
      if (change === 'stale') fx.index.status!.stale = 1
      if (change === 'replaced') expect(await hygiene.expandStarHint('q', hint)).toBe(false)
      finish(true)
      expect(await pending).toBe(change === 'elapsed')
      expect(fx.lookup).toHaveBeenCalledTimes(change === 'replaced' ? 2 : 1)
      expect(fx.edit).toHaveBeenCalledTimes(change === 'elapsed' ? 1 : 0)
    } finally { clock.mockRestore(); hygiene.dispose(); fx.fixes.dispose() }
  })

  it('requires the published column list and the existing confirmation before expanding 201 columns', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
    const confirm = vi.fn(async () => true).mockResolvedValueOnce(false)
    const fx = setup(Array.from({ length: 201 }, (_, i) => 'c' + i), 'SELECT * FROM ds.Orders', true, confirm)
    const hygiene = fx.advisory()
    try {
      const [hint] = await hygiene.refreshTab('q')
      clock.mockReturnValue(11 + lookupCacheLimits.ttlMs)
      // The menu refreshes the same cache path. The previous publication cannot borrow its answer.
      expect(await hygiene.expandStarHint('q', hint)).toBe(false)
      expect(await hygiene.expandStarHint('q', hint, () => true)).toBe(false)
      expect(confirm).toHaveBeenCalledOnce()
      expect(fx.edit).not.toHaveBeenCalled()
      const [current] = await hygiene.refreshTab('q')
      expect(await hygiene.expandStarHint('q', current, () => true)).toBe(true)
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(fx.lookup).toHaveBeenCalledTimes(2)
      expect(fx.edit).toHaveBeenCalledOnce()
      expect(fx.undo).toHaveBeenCalledTimes(2)
    } finally { clock.mockRestore(); hygiene.dispose(); fx.fixes.dispose() }
  })

  it('offers one action for a wide join and checks the current selection even before the next paint', async () => {
    const fx = setup(Array.from({ length: 16 }, (_, i) => 'c' + i), 'SELECT * FROM ds.A a JOIN ds.B b ON 1=1;', true)
    const hygiene = fx.advisory()
    const hints = await hygiene.refreshTab('q')
    expect(hints).toHaveLength(2)
    const actions: (() => void | Promise<void>)[] = []
    const settings = { ...defaultSettings, 'textEditor.queryHints.starAction.mode': 'statement' as const }
    const context = { id: 'q', model: fx.model, editor: fx.editor, actions, settings, current: () => true,
      view: { provider: 'bigquery' as const }, caret: fx.state.text.length, selections: [], existing: () => false }
    expect(wideStarActions(hygiene, { ...context, unverifiedDefaults: true })).toEqual([])
    expect(wideStarActions(hygiene, { ...context, selections: [hints[0].span],
      settings: { ...settings, 'textEditor.queryHints.starAction.scope': 'selection' } })).toHaveLength(1)
    await actions[0]()
    expect(fx.edit).not.toHaveBeenCalled()
    expect(wideStarActions(hygiene, context)).toHaveLength(1)
    await actions[1]()
    expect(fx.lookup).toHaveBeenCalledOnce()
    expect(fx.edit).toHaveBeenCalledOnce()
    expect(fx.state.text).toContain('a.c15, b.c0')
    hygiene.dispose()
    fx.fixes.dispose()
  })

  it.each([
    'CREATE TEMP TABLE A AS SELECT 1; SELECT * FROM A',
    'SELECT * FROM _SESSION.A'
  ])('does not infer the width of a temporary table from a permanent one in %s', async query => {
    const wide = Array.from({ length: 16 }, (_, i) => 'c' + i)
    const hints = await analyzeBigQueryCostHygiene(query, { project: 'proj', dataset: 'ds' }, async requests =>
      requests.map(({ path }) => answer(path, wide, true)))
    expect(hints).toEqual([])
  })

  it('keeps wide warnings but withholds editor edits on incomplete or default-changing sources', async () => {
    const wide = Array.from({ length: 16 }, (_, i) => 'c' + i)
    for (const query of [
      'SELECT * FROM ds.A a JOIN ds.incomplete b ON 1=1',
      'SELECT * FROM ds.A a JOIN ds.partial b ON 1=1',
      'SELECT * FROM ds.A a JOIN ds.missing b ON 1=1',
      'SELECT c0.* FROM ds.A c0',
      'SELECT * FROM ds.A a JOIN ds.nested b ON 1=1',
      'SELECT * FROM ds.A; SET @@dataset_project_id = "another";'
    ]) {
      const hints = await analyzeBigQueryCostHygiene(query, { project: 'proj', dataset: 'ds' }, async requests =>
        requests.map(({ path }) => ({ ...answer(path, path[2] === 'missing' ? [] : path[2] === 'nested' ? ['field.child'] : wide, true),
          state: path[2] === 'partial' ? 'partial' : 'ready', truncated: path[2] === 'incomplete' })))
      expect(hints.length, query).toBeGreaterThan(0)
      expect(hints.every(hint => !hint.starSite), query).toBe(true)
    }
  })

  it('keeps fully qualified sources available in sessions and respects qualified and bare switches separately', async () => {
    const fx = setup(Array.from({ length: 16 }, (_, i) => 'c' + i), 'SELECT a.* FROM proj.ds.A a', true)
    const hygiene = fx.advisory()
    await hygiene.refreshTab('q')
    const settings = { ...defaultSettings, 'textEditor.queryHints.starAction.mode': 'always' as const,
      'textEditor.queryHints.starAction.bare': false }
    const context = { id: 'q', model: fx.model, editor: fx.editor, actions: [], settings, current: () => true,
      view: { provider: 'bigquery' as const }, unverifiedDefaults: true, caret: 0, selections: [], existing: () => false }
    expect(wideStarActions(hygiene, { ...context,
      settings: { ...settings, 'textEditor.queryHints.starAction.qualified': false } })).toEqual([])
    expect(wideStarActions(hygiene, context)).toHaveLength(1)
    hygiene.dispose()
    fx.fixes.dispose()
  })

  it.each(['CREATE OR REPLACE TABLE proj.ds.A AS SELECT 1 AS replacement', 'CALL proj.ds.change_schema()', 'EXECUTE IMMEDIATE @sql'])(
    'keeps the warning without using a pre-script schema after %s', async statement => {
      const read = 'SELECT * FROM proj.ds.A'
      const fx = setup(Array.from({ length: 16 }, (_, i) => 'c' + i), read + '; ' + statement + '; ' + read, true)
      const hygiene = fx.advisory()
      try {
        const [before, after] = await hygiene.refreshTab('q')
        expect(before.code).toBe('select-star-wide')
        expect(after.code).toBe('select-star-wide')
        expect(hygiene.editableStars('q', fx.model, fx.editor)).toEqual([before])
        expect(await hygiene.expandStarHint('q', after, () => true)).toBe(false)
        expect(fx.lookup).toHaveBeenCalledOnce()
        expect(fx.edit).not.toHaveBeenCalled()
      } finally { hygiene.dispose(); fx.fixes.dispose() }
    })

  it.each([200, 201])('guards the existing BigQuery wide-table advisory at %i columns', async count => {
    const fx = setup(Array.from({ length: count }, (_, i) => 'c' + i), 'SELECT * FROM ds.Orders', true)
    const hygiene = fx.advisory()
    const hint = (await hygiene.refreshTab('q'))[0]
    expect(hint.code).toBe('select-star-wide')
    expect(await hygiene.expandStarHint('q', hint)).toBe(count === 200)
    if (count === 201) {
      const confirm = fx.notify.mock.calls[0][0].actions[0]
      fx.tab.targetId = 'new'
      fx.changed()
      confirm.run()
      expect(fx.edit).not.toHaveBeenCalled()
      expect(await hygiene.expandStarHint('q', hint)).toBe(false)
    } else {
      expect(fx.edit).toHaveBeenCalledOnce()
      expect(fx.undo).toHaveBeenCalledTimes(2)
    }
    hygiene.dispose()
    fx.fixes.dispose()
  })
})

describe('lossless object paths', () => {
  it.each(['sqlserver', 'bigquery'] as const)('reads LEFT and RIGHT calls in a join condition as functions for %s', dialect => {
    for (const on of ["LEFT(a.x, 1) = 'x' AND a.y = b.y", 'a.y = b.y AND RIGHT(a.x, 4) = b.code AND b.z = 1', 'a.y = LEFT(b.y, 2)']) {
      const [star] = findStarsInQuery(`SELECT * FROM ds.t1 a JOIN ds.t2 b ON ${on} LEFT JOIN ds.t3 c ON 1 = 1`, dialect)
      expect(star.sources.map(source => source.kind === 'object' ? source.parts.join('.') : source.kind), on).toEqual(['ds.t1', 'ds.t2', 'ds.t3'])
    }
  })

  it('accepts a canonical SQL Server match only for its exact request and preserves distinct alias lookups', async () => {
    const [star] = findStarsInQuery('SELECT * FROM dbo.orders a JOIN dbo.ORDERS b ON a.id = b.id', 'sqlserver')
    const dialect = 'sqlserver' as const
    const defaults = { database: 'db' }
    const lookup = vi.fn(async (requests: readonly LanguageLookupPath[]) => requests.map(request => {
      const canonical = answer(['DB', 'dbo', 'Orders'], ['id'])
      return { ...canonical, object: { ...canonical.object!, requestPath: request.path } }
    }))
    expect((await expandStarTarget(star, { dialect, defaults, lookup })).replacement).toBe('a.id, b.id')
    expect(lookup.mock.calls[0][0]).toHaveLength(2)
    for (const invalid of [
      async (requests: readonly LanguageLookupPath[]) => (await lookup(requests)).reverse(),
      async (requests: readonly LanguageLookupPath[]) => requests.map(() => answer(['DB', 'dbo', 'Orders'], ['id']))
    ]) expect((await expandStarTarget(star, { dialect, defaults, lookup: invalid })).replacement).toBeUndefined()
  })

  it.each(['sqlserver', 'bigquery'] as const)('keeps case-distinct paths and rejects a reordered path for %s', async dialect => {
    const text = 'SELECT * FROM ds.Orders a JOIN ds.orders b ON 1 = 1'
    const [star] = findStarsInQuery(text, dialect)
    const lookup = vi.fn(async (requests: readonly LanguageLookupPath[]) => requests.map(r =>
      answer(r.path, [r.path[2] === 'Orders' ? 'upperId' : 'lowerId'], dialect === 'bigquery')))
    const defaults = { project: 'proj', database: 'db' }
    const result = await expandStarTarget(star, { dialect, defaults, lookup })
    expect(result.replacement).toBe('a.upperId, b.lowerId')
    expect(lookup.mock.calls[0][0]).toHaveLength(2)
    const swapped = await expandStarTarget(star, { dialect, defaults, lookup: async reqs => (await lookup(reqs)).reverse() })
    expect(swapped.replacement).toBeUndefined()
  })

  it('keeps the BigQuery advisory on the wide table even when both names occur together', async () => {
    const wide = Array.from({ length: 201 }, (_, i) => 'c' + i)
    const text = 'SELECT a.*, b.* FROM ds.Orders a JOIN ds.orders b ON 1 = 1'
    const hints = await analyzeBigQueryCostHygiene(text, { project: 'proj' },
      async reqs => reqs.map(r => answer(r.path, r.path[2] === 'Orders' ? ['id'] : wide, true)))
    expect(hints.map(h => [h.starLabel, h.tableName])).toEqual([['b.*', 'ds.orders']])
  })

  it.each(['SELECT a.* FROM dbo.T a JOIN dbo.t A ON 1=1',
    'WITH c AS (SELECT 1 AS X), C AS (SELECT 2 AS Y) SELECT * FROM c'])('avoids colliding aliases or CTEs in %s', async text => {
    const [star] = findStarsInQuery(text, 'sqlserver')
    const lookup = vi.fn(async (reqs: readonly LanguageLookupPath[]) => reqs.map(r => answer(r.path, ['id'])))
    expect((await expandStarTarget(star, { dialect: 'sqlserver', defaults: { database: 'db' }, lookup })).replacement).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })
})
