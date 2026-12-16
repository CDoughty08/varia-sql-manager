import { describe, expect, it, vi } from 'vitest'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { expandStarTarget, findStarsInQuery } from '../src/shared/completion/expand-star'
import { lookupCacheLimits } from '../src/shared/completion/lookup-cache'
import type { LanguageLookupAnswer, LanguageLookupPath } from '../src/shared/language-lookup'
import { analyzeBigQueryCostHygiene } from '../src/shared/googlesql/cost-hygiene'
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
  const state = { text: initial, version: 1, readOnly: false, current: true, binding: 1, present: true }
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
  const editor = { getModel: () => active, getOption: () => state.readOnly, pushUndoStop: undo, executeEdits: edit,
    getPosition: () => model.getPositionAt(0), getSelections: () => [] } as unknown as Monaco.editor.ICodeEditor
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) }
  const changed = () => { for (const fn of listeners) fn() }
  const monaco = { MarkerSeverity: { Hint: 1, Info: 2 }, editor: { EditorOption: { readOnly: 1 },
    getEditors: () => state.present ? [editor] : [], setModelMarkers: vi.fn(), getModels: () => [active] } }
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
  const fixes = new SqlQuickFixService({ monaco, documents, connections, api, notify, confirmOverCap } as never)
  const hints = (value = graph(columns)) => fixes.resolveQueryHintStars(model, value, editor, () => state.current)
  const quick = async () => {
    const star = state.text.indexOf('*')
    const result = await fixes.provideCodeActions(model,
      { startLineNumber: 1, endLineNumber: 1, startColumn: star + 1, endColumn: star + 2 },
      {} as never, { isCancellationRequested: false, onCancellationRequested: noop } as never)
    const action = result.actions[0]
    expect(action.edit).toBeUndefined()
    expect(action.command?.id).toBe(quickFixExpandStarConfirmCommand)
    return () => fixes.runExpandStarConfirm(action.command!.arguments![0] as object)
  }
  const advisory = () => new BigQueryCostHygieneService({
    monaco, documents, connections, api, notify, settings: { get: (key: keyof typeof defaultSettings) => defaultSettings[key], subscribe },
    indexState: { getSnapshot: () => ({ indexes: { [connectionId]: index } }), subscribe },
    confirmExpandStar: (args: object) => fixes.runExpandStarConfirm(args)
  } as never)
  return { fixes, hints, quick, advisory, notify, model, editor, conn, state, tab, lookup, undo, edit, changed, index,
    detach: () => { for (const fn of attached) fn() },
    replace: () => { active = { ...model } as Monaco.editor.ITextModel } }
}

describe('query hint wildcard contract', () => {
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

  it.each(['\n', '\r\n', ''])('keeps End in a wide statement unless it starts the next statement (separator %j)', async separator => {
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
    expect(wideStarActions(duplicate, context)).toMatchObject([{ line: 1, column: 9, action: 0 }])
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

  it('keeps wide warnings but withholds editor edits on incomplete, temporary or default-changing sources', async () => {
    const wide = Array.from({ length: 16 }, (_, i) => 'c' + i)
    for (const query of [
      'SELECT * FROM ds.A a JOIN ds.incomplete b ON 1=1',
      'SELECT * FROM ds.A a JOIN ds.partial b ON 1=1',
      'SELECT * FROM ds.A a JOIN ds.missing b ON 1=1',
      'SELECT c0.* FROM ds.A c0',
      'SELECT * FROM ds.A a JOIN ds.nested b ON 1=1',
      'SELECT * FROM ds.A; SET @@dataset_project_id = "another";',
      'CREATE TEMP TABLE A AS SELECT 1; SELECT * FROM A',
      'SELECT * FROM _SESSION.A'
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
