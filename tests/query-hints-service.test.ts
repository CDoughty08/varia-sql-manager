import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { ApiResult, VariaApi } from '../src/shared/contracts'
import type { ObjectIndexStatus } from '../src/shared/explorer/search'
import { languageLimits } from '../src/shared/language-service'
import type { ProviderId } from '../src/shared/providers'
import { ctePreviewLimits } from '../src/shared/query-hints/cte-preview'
import { queryHintLimits } from '../src/shared/query-hints/facts'
import { hintAnalysisLimits, type QueryHintsRequest, type QueryHintsResult } from '../src/shared/query-hints/ipc'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { HintCacheBudget } from '../src/renderer/src/languages/HintCacheBudget'
import { QueryHintsService, type QueryHintDemand } from '../src/renderer/src/languages/QueryHintsService'
import { pendingLimits, SqlLanguageService } from '../src/renderer/src/languages/SqlLanguageService'
import type { BackendSnapshot } from '../src/renderer/src/services/backend'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { previousWelcomeQueryText, welcomeQueryText } from '../src/renderer/src/services/documents'
import { deferred, documentFixture, TestModel } from './fixtures/documents'

class State<T> extends SnapshotStore<T> { set(value: T) { this.publish(value) } }
const ready = (generation: number): BackendSnapshot => ({ state: { status: 'ready', generation, pid: 1, platform: 'test', runtime: 'test' } })
const tick = (ms: number = hintAnalysisLimits.editMs) => vi.advanceTimersByTimeAsync(ms)
const cleanup: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.useRealTimers() })

const answer = ({ version, context, text }: QueryHintsRequest, patch: Partial<QueryHintsResult> = {}): ApiResult<QueryHintsResult> => ({
  ok: true, value: { version, provider: context.providerId, isIncomplete: false, reasons: [], edges: [], items: [
    { kind: 'scope', id: 1, span: { start: 0, end: text.length }, returnsRows: true },
    { kind: 'output', scope: 1, id: 2, ordinal: 1, span: { start: 7, end: text.length },
      type: { evidence: 'inferred', value: { base: context.providerId === 'sqlserver' ? 'int' : 'INT64' } } }
  ], ...patch }
})
const config = { settingsRevision: 1, analysisKey: 'session-1', families: ['outputType', 'nullability'] } as const
const capped = { isIncomplete: true, reasons: ['budget'], items: [] } satisfies Partial<QueryHintsResult>

async function fixture(hintBudget = new HintCacheBudget()) {
  const connections = new ConnectionService()
  const docs = documentFixture({ provider: id => connections.get(id)?.providerId })
  const api = {
    languageStatus: vi.fn<VariaApi['languageStatus']>(async () => ({ ok: true, value: { providers: [
      { id: 'sqlserver', configured: true, completion: true, hover: true, refresh: true, diagnostics: true }
    ] } })),
    languageComplete: vi.fn<VariaApi['languageComplete']>(),
    languageHover: vi.fn<VariaApi['languageHover']>(),
    languageDiagnostics: vi.fn<VariaApi['languageDiagnostics']>(async ({ version }) => ({ ok: true, value: { version, items: [], isIncomplete: false } })),
    languageRefresh: vi.fn<VariaApi['languageRefresh']>(async () => ({ ok: true, value: { refreshed: true } })),
    languageClose: vi.fn<VariaApi['languageClose']>(async () => ({ ok: true, value: { closed: true } })),
    languageCancel: vi.fn<VariaApi['languageCancel']>(async () => ({ ok: true, value: { cancelled: 1 } })),
    languageQueryHints: vi.fn<VariaApi['languageQueryHints']>(async request => answer(request))
  }
  const register = () => ({ dispose() {} })
  let hover!: Monaco.languages.HoverProvider
  const monaco = { languages: {
    registerCompletionItemProvider: register, registerDefinitionProvider: register,
    registerHoverProvider: (_: string, provider: Monaco.languages.HoverProvider) => { hover = provider; return register() }
  } } as unknown as typeof Monaco
  const language = new SqlLanguageService(monaco, api, docs.documents, connections)
  await language.refresh()
  const backend = new State(ready(1)), demand = new State<ReturnType<QueryHintDemand['read']>>(config)
  const indexes = new State<{ indexes: Record<string, { status: ObjectIndexStatus }> }>({ indexes: {} })
  const hints = new QueryHintsService(language, docs.documents, connections, backend, { read: demand.getSnapshot, subscribe: demand.subscribe }, indexes, { hintBudget })
  cleanup.push(() => { hints.dispose(); language.dispose(); docs.documents.dispose(); connections.dispose() })
  const connect = (providerId: ProviderId) => {
    const id = crypto.randomUUID()
    connections.add({ id, providerId, server: 'sample-proj', database: 'Sales', serverVersion: 'test', generation: 1 },
      { server: 'test', database: 'Sales', authentication: 'windows', trustServerCertificate: false })
    return id
  }
  const query = (text = 'SELECT 1', provider: ProviderId = 'sqlserver', connectionId?: string) => {
    const { id } = docs.documents.create('test.sql', text, 'Sales', connectionId, false, undefined, undefined, provider)
    const test = docs.model(id), model = test.asModel()
    return { id, model, test, view: hints.watch(model) }
  }
  const token: Monaco.CancellationToken = { isCancellationRequested: false, onCancellationRequested: register }
  const foreground = (model: Monaco.editor.ITextModel) => hover.provideHover(model, { lineNumber: 1, column: 1 } as Monaco.Position, token)
  return { ...docs, api, hints, query, language, demand, connect, backend, token, foreground, indexes, send: api.languageQueryHints }
}

describe('QueryHintsService', () => {
  it('preserves the incoming observation when a shared-cache eviction synchronously reads other entries', () => {
    const graph = {}, description = {}, estimate = {}, run = {}
    const evicted: string[] = []
    const sample = { x: 'a'.repeat(32) }
    const size = JSON.stringify(sample).length
    const budget = new HintCacheBudget(3 * size)
    budget.retain(graph, sample, () => {
      evicted.push('graph')
      // A renderer repaints on graph eviction while more space is still needed.
      expect(budget.reserveLayout({}, 1, vi.fn())).toBe(false)
      budget.touch(description)
      budget.touch(estimate)
    })
    budget.retain(description, sample, () => evicted.push('description'))
    budget.retain(estimate, sample, () => evicted.push('estimate'))
    expect(budget.retain(run, { ...sample, schema: sample }, () => evicted.push('run'))).toBe(true)
    expect(evicted).toEqual(['graph', 'description', 'estimate'])
    budget.shrink(run, sample)
    expect(budget.retain(graph, sample, () => evicted.push('graph'))).toBe(true)
    expect(budget.retain(estimate, sample, () => evicted.push('estimate'))).toBe(true)
    expect(evicted).not.toContain('run')
  })

  it('charges local analysis and supplemental estimates to the same LRU, releasing a model on hide', async () => {
    const budget = new HintCacheBudget(800), supplement = {}, evicted = vi.fn()
    const f = await fixture(budget)
    const first = f.query('SELECT 1')
    await tick()
    expect(f.hints.get(first.model)).toBeDefined()
    expect(budget.retain(supplement, { schema: 'x'.repeat(390) }, evicted)).toBe(true)
    const second = f.query('SELECT 2')
    await tick()
    expect(f.hints.get(first.model)).toBeUndefined()
    expect(f.hints.get(second.model)).toBeDefined()
    expect(evicted).not.toHaveBeenCalled()
    second.view.dispose()
    expect(budget.retain({}, { other: 'x'.repeat(200) }, vi.fn())).toBe(true)
    expect(evicted).not.toHaveBeenCalled()
    const third = f.query('SELECT 3')
    await tick()
    expect(f.hints.get(third.model)).toBeDefined()
    expect(evicted).toHaveBeenCalledOnce()
  })

  it.each(['sqlserver', 'bigquery'] as const)('shares one %s analysis between views only after a successful settings revision', async provider => {
    const f = await fixture()
    f.demand.set({ ...config, settingsRevision: 0 })
    const { id, model, view } = f.query('SELECT 1', provider)
    const popout = f.hints.watch(model)
    await tick()
    f.demand.set({ ...config, families: [] })
    await tick()
    expect(f.send).not.toHaveBeenCalled()
    f.demand.set({ ...config, families: ['scanCost', 'objectIndexes', 'outputType', 'outputType'] })
    await tick(99)
    expect(f.send).not.toHaveBeenCalled()
    await tick(1)
    expect(f.send).toHaveBeenCalledTimes(1)
    expect(f.send.mock.calls[0][0]).toMatchObject({
      documentId: id, context: provider === 'sqlserver' ? { providerId: provider, database: 'Sales' } : { providerId: provider, dataset: 'Sales' },
      families: provider === 'sqlserver' ? ['objectIndexes', 'outputType'] : ['outputType', 'scanCost']
    })
    expect(f.api.languageDiagnostics).not.toHaveBeenCalled()
    expect(f.hints.get(model)?.items[1]).toMatchObject({ type: { value: { base: provider === 'sqlserver' ? 'int' : 'INT64' } } })
    view.dispose()
    expect(f.hints.get(model)).toBeDefined()
    popout.dispose()
    expect(f.hints.get(model)).toBeUndefined()
    expect(f.api.languageClose).not.toHaveBeenCalled()
    await f.documents.close(id)
    expect(f.api.languageClose).toHaveBeenCalledWith(id)
  })

  it('retires the snapshot when the stale count or the newest stale mark changes without a rebuild', async () => {
    const f = await fixture()
    const id = f.connect('sqlserver')
    const status: ObjectIndexStatus = {
      state: 'ready', databases: 1, indexed: 1, objects: 1, modules: 0, cut: 0, skipped: [], definitions: false
    }
    f.indexes.set({ indexes: { [id]: { status } } })
    const { model } = f.query('SELECT 1', 'sqlserver', id)
    for (const change of [{ stale: 1 }, { stale: 1, staleMark: 2 }, { stale: 1, staleMark: 3 }]) {
      await tick()
      expect(f.hints.get(model)).toBeDefined()
      f.indexes.set({ indexes: { [id]: { status: { ...status, ...change } } } })
      expect(f.hints.get(model)).toBeUndefined()
    }
  })

  it('leaves ready, active, cached, and unwatched work alone on explicit retry', async () => {
    const f = await fixture()
    const hover = deferred<Awaited<ReturnType<VariaApi['languageHover']>>>()
    f.api.languageHover.mockReturnValueOnce(hover.promise)
    const held = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockReturnValueOnce(held.promise)
    const { model, view } = f.query()
    const foreground = f.foreground(model)
    await tick()
    expect(f.send).not.toHaveBeenCalled()
    f.hints.requestMissing(model)
    hover.resolve({ ok: true, value: null })
    await foreground
    await tick(0)
    expect(f.send).toHaveBeenCalledOnce()
    f.hints.requestMissing(model)
    await tick()
    held.resolve(answer(f.send.mock.calls[0][0]))
    await tick()
    expect(f.hints.get(model)).toBeDefined()
    f.hints.requestMissing(model)
    await tick()
    view.dispose()
    f.hints.requestMissing(model)
    await tick()
    expect(f.send).toHaveBeenCalledOnce()
  })

  it.each(['sqlserver', 'bigquery'] as const)('coalesces explicit %s focus and isolates whole graphs by view, even with reused IDs', async provider => {
    const f = await fixture()
    const text = 'SELECT 1;\r\nSELECT 2', second = text.lastIndexOf('SELECT')
    const statement = (start: number, end: number): QueryHintsResult['items'] => [
      { kind: 'scope', id: 1, span: { start, end }, returnsRows: true },
      { kind: 'output', id: 2, scope: 1, ordinal: 1, span: { start: start + 7, end: start + 8 } }
    ]
    const first = statement(0, 9), last = statement(second, text.length)
    const held = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockImplementationOnce(async request => answer(request, { ...capped, items: first })).mockReturnValueOnce(held.promise)
    const { model, view } = f.query(text, provider), split = f.hints.watch(model)
    expect(f.hints.requestFocus(model, second, view)).toBeUndefined()
    await tick()
    const full = f.hints.get(model)
    for (const offset of [0, second, text.length]) f.hints.focusChanged(model, offset, view)
    await tick()
    expect(f.send).toHaveBeenCalledOnce()
    const pending = f.hints.requestFocus(model, text.length, view)
    expect(pending).toBeDefined()
    expect(f.hints.requestFocus(model, text.length, view)).toBe(pending)
    expect(f.hints.get(model, view)).toBe(full)
    expect(f.send).toHaveBeenCalledTimes(2)
    const [whole, focused] = f.send.mock.calls.map(([request]) => request)
    expect(whole.focus).toBeUndefined()
    expect(focused).toEqual({ ...whole, requestId: focused.requestId, focus: { start: text.length - 1, end: text.length } })
    expect(focused.requestId).not.toBe(whole.requestId)
    // Supplemental anchors can hit their own cap without invalidating this statement.
    held.resolve(answer(focused, { ...capped, items: last }))
    await expect(pending).resolves.toBe(true)
    const slice = f.hints.get(model, view)
    expect(slice?.items).toEqual(last)
    expect(f.hints.get(model, split)).toBe(full)
    expect(f.hints.get(model)?.items).toEqual(first)
    f.hints.focusChanged(model, undefined, split)
    f.hints.focusChanged(model, second, view)
    expect(f.hints.requestFocus(model, second, view)).toBeUndefined()
    expect(f.hints.get(model, view)).toBe(slice)
    f.hints.focusChanged(model, 1, view)
    expect(f.hints.get(model, view)).toBe(full)
    f.hints.focusChanged(model, second, view)
    await tick(5000)
    expect(f.hints.get(model, view)).toBe(full)
    expect(f.send).toHaveBeenCalledTimes(2)
  })

  function previewScript() {
    const sql = 'WITH c AS (SELECT 1 AS n) SELECT n FROM c;'
    const anchors = Array.from({ length: ctePreviewLimits.definitions + 1 }, (_, i) => {
      const start = (sql.length + 2) * i
      const span = { start: start + 5, end: start + sql.indexOf(')') + 1 }
      return {
        name: 'c', identifier: { start: span.start, end: span.start + 1 }, span, statement: { start, end: start + sql.length },
        definitions: [span], verifiedDependencies: false
      }
    })
    return { text: anchors.map(() => sql).join('\r\n'), anchors }
  }

  it.each(['sqlserver', 'bigquery'] as const)('retains a %s preview-only statement past the anchor cap without losing the first 32', async provider => {
    const f = await fixture()
    f.demand.set({ ...config, families: ['ctePreview'] })
    const { text, anchors } = previewScript(), last = anchors.at(-1)!
    f.send.mockImplementationOnce(async request => answer(request, { ...capped, ctePreviews: anchors.slice(0, -1) }))
      .mockImplementationOnce(async request => answer(request, { items: [], ctePreviews: [last] }))
    const { model, view } = f.query(text, provider), split = f.hints.watch(model)
    await tick()
    const full = f.hints.get(model)
    expect(f.hints.requestFocus(model, anchors[0].identifier.start, view)).toBeUndefined()
    await expect(f.hints.requestFocus(model, last.identifier.start, view)).resolves.toBe(true)
    expect(f.send.mock.calls[1][0].focus).toEqual(last.identifier)
    expect(f.hints.get(model, view)).toMatchObject({ items: [], ctePreviews: [last] })
    f.hints.focusChanged(model, text.length, view)
    expect(f.hints.requestFocus(model, text.length, view)).toBeUndefined()
    expect(f.hints.requestFocus(model, anchors[1].identifier.start, split)).toBeUndefined()
    expect(f.hints.get(model, split)).toBe(full)
    expect(f.hints.get(model, view)?.ctePreviews).toEqual([last])
    f.hints.focusChanged(model, anchors[0].identifier.start, view)
    expect(f.hints.get(model, view)).toBe(full)
    expect(f.send).toHaveBeenCalledTimes(2)
  })

  it.each(['sqlserver', 'bigquery'] as const)('accepts only a covering %s execution anchor without projection items', async provider => {
    const f = await fixture()
    f.demand.set({ ...config, families: ['run'] })
    const sql = 'SELECT 1;', text = Array.from({ length: 101 }, () => sql).join('\n')
    const at = (start: number) => ({ span: { start, end: start + sql.length }, kind: 'select' as const, verifiedRead: true })
    const last = at(text.lastIndexOf(sql))
    f.send.mockImplementationOnce(async request => answer(request, { ...capped, attachSequence: 1 }))
      .mockImplementationOnce(async request => answer(request, { items: [], attachSequence: 1, executions: [at(0)] }))
      .mockImplementationOnce(async request => answer(request, { items: [], attachSequence: 1, executions: [last] }))
    const { model, view } = f.query(text, provider, f.connect(provider))
    await tick()
    const full = f.hints.get(model)
    await expect(f.hints.requestFocus(model, text.length, view)).resolves.toBe(false)
    expect(f.hints.get(model, view)).toBe(full)
    await expect(f.hints.requestFocus(model, text.length, view)).resolves.toBe(true)
    expect(f.hints.get(model, view)).toMatchObject({ items: [], executions: [last] })
    f.hints.focusChanged(model, 0, view)
    expect(f.hints.get(model, view)).toBe(full)
  })

  it.each(['sqlserver', 'bigquery'] as const)('retains complete %s reference evidence while paging missing Run and preview actions', async provider => {
    const f = await fixture()
    f.demand.set({ ...config, families: ['cteReferences', 'ctePreview', 'run'] })
    const { text: prefix, anchors } = previewScript()
    const text = prefix + '\r\nSELECT 1;'.repeat(100)
    const items: QueryHintsResult['items'] = []
    for (const { span, identifier, statement } of anchors) {
      const id = items.length
      items.push({ kind: 'scope', id, span: statement, returnsRows: true },
        { kind: 'scope', id: id + 1, parent: id, declarationKind: 'cte', declaration: 'c', identifier, span, referencesComplete: true },
        { kind: 'source', id: id + 2, scope: id, definitionId: id + 1, usage: 'read',
          span: { start: statement.end - 2, end: statement.end - 1 } })
    }
    f.send.mockImplementationOnce(async request => answer(request, {
      ...capped, items, attachSequence: 4, ctePreviews: anchors.slice(0, -1)
    }))
    const { model, view } = f.query(text, provider, f.connect(provider))
    await tick()
    const full = f.hints.get(model)!
    for (const target of [anchors[0], anchors.at(-1)!]) {
      // The focused reply need not share a single graph ID with the full analysis and
      // cannot certify whole-script references. The FROM read is not independently verified.
      const executions = [{ kind: 'select' as const, verifiedRead: false, span: target.statement }]
      f.send.mockImplementationOnce(async request => answer(request, {
        items: [{ kind: 'scope', id: 0, span: target.statement }, { kind: 'output', id: 1, scope: 0, ordinal: 1,
          span: { start: target.span.end + 8, end: target.span.end + 9 } }],
        attachSequence: 4, executions, ctePreviews: [target]
      }))
      await expect(f.hints.requestFocus(model, target.identifier.start, view)).resolves.toBe(true)
      const page = f.hints.get(model, view)!
      expect(page.items).toBe(full.items)
      expect(page.edges).toBe(full.edges)
      expect(page.executions).toEqual(executions)
      expect(page.ctePreviews).toEqual(target === anchors[0] ? full.ctePreviews : [target])
      expect(f.hints.get(model)).toBe(full)
      f.hints.focusChanged(model, text.length, view)
      expect(f.hints.get(model, view)).toBe(full)
      expect(full.executions).toBeUndefined()
    }
  })

  it('keeps an already covered graph on no new action, mismatched scope or a newer attachment sequence', async () => {
    const f = await fixture()
    f.demand.set({ ...config, families: ['run', 'outputType'] })
    const run = { kind: 'select' as const, verifiedRead: true, span: { start: 0, end: 8 } }
    f.send.mockImplementationOnce(async request => answer(request, { isIncomplete: true, reasons: ['budget'], attachSequence: 2 }))
    const { model, view } = f.query('SELECT 1', 'sqlserver', f.connect('sqlserver'))
    await tick()
    const full = f.hints.get(model)
    for (const reply of [
      { attachSequence: 2 }, { attachSequence: 3, executions: [run] },
      { attachSequence: 2, executions: [{ ...run, span: { start: 1, end: 8 } }] }
    ]) {
      f.send.mockImplementationOnce(async request => answer(request, reply))
      await expect(f.hints.requestFocus(model, 7, view)).resolves.toBe(false)
      expect(f.hints.get(model, view)).toBe(full)
    }
  })

  it('declines an action that would push the full graph past the item limit', async () => {
    const f = await fixture()
    f.demand.set({ ...config, families: ['run', 'outputType'] })
    const sql = 'SELECT 1;', text = sql.repeat(queryHintLimits.items / 2)
    const items: QueryHintsResult['items'] = []
    for (let start = 0; start < text.length; start += sql.length) {
      const id = items.length
      items.push({ kind: 'scope', id, span: { start, end: start + sql.length } },
        { kind: 'output', id: id + 1, scope: id, ordinal: 1, span: { start: start + 7, end: start + 8 } })
    }
    f.send.mockImplementationOnce(async request => answer(request, { ...capped, items, attachSequence: 2 }))
      .mockImplementationOnce(async request => answer(request, { items: items.slice(0, 2), attachSequence: 2,
        executions: [{ kind: 'select', verifiedRead: true, span: items[0].span }] }))
    const { model, view } = f.query(text, 'sqlserver', f.connect('sqlserver'))
    await tick()
    const full = f.hints.get(model)
    await expect(f.hints.requestFocus(model, 7, view)).resolves.toBe(false)
    expect(f.hints.get(model, view)).toBe(full)
  })

  it('keeps independent local facts and rechecks an attachment hidden only by the pending slice’s truncated cold list', async () => {
    const f = await fixture(), connectionId = f.connect('sqlserver'), held = deferred<ApiResult<QueryHintsResult>>()
    f.demand.set({ ...config, families: ['outputType', 'run'] })
    const executions = [{ span: { start: 0, end: 8 }, kind: 'select' as const, verifiedRead: true }]
    f.send.mockImplementationOnce(async request => answer(request, {
      ...capped, executions, reasons: ['budget', 'incompleteMetadata'], attachSequence: 1, coldCount: 1, coldDatabases: ['A']
    })).mockReturnValueOnce(held.promise)
    const { model, view } = f.query('SELECT 1', 'sqlserver', connectionId)
    await tick()
    const pending = f.hints.requestFocus(model, 7, view)
    f.hints.indexChanged({ reason: 'attached', connectionId, generation: 1, sequence: 2, databases: ['B'] })
    const coldDatabases = Array.from({ length: languageLimits.coldDatabases }, (_, i) => 'unit' + i)
    held.resolve(answer(f.send.mock.calls[1][0], {
      executions, attachSequence: 1, coldDatabases, coldCount: coldDatabases.length + 1, coldTruncated: true,
      isIncomplete: true, reasons: ['incompleteMetadata']
    }))
    await expect(pending).resolves.toBe(true)
    expect(f.hints.get(model, view)?.items).toHaveLength(2)
    expect(f.hints.get(model, view)?.executions).toEqual(executions)
    await tick()
    expect(f.send).toHaveBeenCalledTimes(3)
    expect(f.send.mock.calls[2][0].focus).toBeUndefined()
    expect(f.hints.get(model, view)).toBe(f.hints.get(model))
  })

  it('serializes a superseding split and never bisects a surrogate or CRLF', async () => {
    const f = await fixture(), stale = deferred<ApiResult<QueryHintsResult>>()
    const text = 'SELECT N\'🙂\'\r\n', face = text.indexOf('🙂'), eol = text.indexOf('\r')
    f.send.mockImplementationOnce(async request => answer(request, capped)).mockReturnValueOnce(stale.promise)
    const { model, view } = f.query(text), split = f.hints.watch(model)
    await tick()
    for (const invalid of [-1, face + 1, eol + 1, text.length + 1])
      expect(f.hints.requestFocus(model, invalid, view)).toBeUndefined()
    const previous = f.hints.requestFocus(model, face, view)
    expect(f.send.mock.calls[1][0].focus).toEqual({ start: face, end: face + 2 })
    const next = f.hints.requestFocus(model, eol, split)
    await expect(previous).resolves.toBe(false)
    expect(f.api.languageCancel).toHaveBeenCalledWith([f.send.mock.calls[1][0].requestId])
    expect(f.send).toHaveBeenCalledTimes(2)
    stale.resolve(answer(f.send.mock.calls[1][0]))
    await expect(next).resolves.toBe(true)
    expect(f.send.mock.calls[2][0].focus).toEqual({ start: eol - 1, end: eol })
    expect(f.hints.get(model, view)?.items).toEqual([])
    expect(f.hints.get(model, split)?.items).toHaveLength(2)
    f.hints.focusChanged(model, undefined, split)
    expect(f.hints.get(model, split)).toBe(f.hints.get(model))
  })

  it('leaves the original graph on a missing, preempted, empty or unrelated reply without automatic paging', async () => {
    const f = await fixture()
    f.send.mockImplementationOnce(async request => answer(request, capped))
      .mockResolvedValueOnce({ ok: false, error: 'failed', code: 'BACKEND_ERROR' })
      .mockResolvedValueOnce({ ok: false, error: 'busy', code: 'BUSY' })
      .mockImplementationOnce(async request => answer(request, capped))
      .mockImplementationOnce(async request => answer({ ...request, text: 'SELECT 1' }))
    const { model, view } = f.query('SELECT 1; SELECT 2')
    await tick()
    const full = f.hints.get(model)
    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(f.hints.requestFocus(model, 17, view)).resolves.toBe(false)
      await tick(2000)
      expect(f.hints.get(model, view)).toBe(full)
      expect(f.send).toHaveBeenCalledTimes(1 + attempt)
    }
    const complete = f.query()
    await tick()
    expect(f.hints.requestFocus(complete.model, 7, complete.view)).toBeUndefined()
  })

  it.each(['caret', 'dismiss', 'edit', 'session', 'disable', 'evict'] as const)('retires a late slice after %s, leaving ordinary demand intact', async change => {
    const budget = new HintCacheBudget(1024)
    const f = await fixture(budget), held = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockImplementationOnce(async request => answer(request, capped)).mockReturnValueOnce(held.promise)
    const { model, test, view } = f.query()
    await tick()
    const full = f.hints.get(model)
    const pending = f.hints.requestFocus(model, 7, view)
    if (change === 'caret') f.hints.focusChanged(model, 6, view)
    if (change === 'dismiss') f.hints.focusChanged(model, undefined, view)
    if (change === 'edit') test.edit('SELECT 2')
    if (change === 'session') f.demand.set({ ...config, analysisKey: 'session-2' })
    if (change === 'disable') f.demand.set(undefined)
    if (change === 'evict') budget.retain({}, { padding: 'x'.repeat(990) }, vi.fn())
    await expect(pending).resolves.toBe(false)
    expect(f.api.languageCancel).toHaveBeenCalledOnce()
    held.resolve(answer(f.send.mock.calls[1][0]))
    await tick(0)
    expect(f.hints.get(model, view)).toBe(change === 'caret' || change === 'dismiss' ? full : undefined)
    await tick(5000)
    const refresh = change === 'session' || change === 'edit'
    expect(f.send).toHaveBeenCalledTimes(refresh ? 3 : 2)
    if (refresh) expect(f.send.mock.calls[2][0].focus).toBeUndefined()
  })

  it.each([320, 500])('charges both graphs within %i bytes and releases only the slice on departure', async limit => {
    const budget = new HintCacheBudget(limit)
    const f = await fixture(budget)
    f.send.mockImplementationOnce(async request => answer(request, capped))
    const { model, view } = f.query()
    await tick()
    const full = f.hints.get(model)
    await expect(f.hints.requestFocus(model, 7, view)).resolves.toBe(limit === 500)
    f.hints.focusChanged(model, undefined, view)
    expect(budget.retain({}, { padding: 'x'.repeat(limit - 140) }, vi.fn())).toBe(true)
    expect(f.hints.get(model, view)).toBe(full)
  })

  it('preserves a real attachment recheck during a focus request and never redirects it to the slice', async () => {
    const f = await fixture(), connectionId = f.connect('sqlserver')
    const held = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockImplementationOnce(async request => answer(request, { ...capped, attachSequence: 2 })).mockReturnValueOnce(held.promise)
    const { model, view } = f.query('SELECT 1', 'sqlserver', connectionId)
    await tick()
    const pending = f.hints.requestFocus(model, 7, view)
    f.hints.indexChanged({ reason: 'attached', connectionId, generation: 1, sequence: 3, databases: ['Sales'] })
    held.resolve(answer(f.send.mock.calls[1][0], {
      attachSequence: 2, coldCount: 1, coldDatabases: ['Sales'], isIncomplete: true, reasons: ['incompleteMetadata']
    }))
    await expect(pending).resolves.toBe(true)
    expect(f.hints.get(model, view)?.coldDatabases).toEqual(['Sales'])
    f.hints.focusChanged(model, undefined, view)
    expect(f.hints.requestFocus(model, 7, view)).toBeUndefined()
    await tick()
    expect(f.send).toHaveBeenCalledTimes(3)
    expect(f.send.mock.calls[2][0].focus).toBeUndefined()
    expect(f.hints.get(model, view)?.isIncomplete).toBe(false)
  })

  it('shares the two scheduler slots and cancels a queued inspection without turning it into a full refresh', async () => {
    const f = await fixture(), a = deferred<ApiResult<QueryHintsResult>>(), b = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockImplementationOnce(async request => answer(request, capped)).mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    const { model, view } = f.query()
    await tick()
    f.query('SELECT 2')
    f.query('SELECT 3')
    await tick()
    const queued = f.hints.requestFocus(model, 7, view)
    f.demand.set({ ...config, typingPause: 5000 })
    expect(f.hints.requestFocus(model, 7, view)).toBe(queued)
    f.hints.focusChanged(model, undefined, view)
    await expect(queued).resolves.toBe(false)
    expect(f.api.languageCancel).not.toHaveBeenCalled()
    a.resolve(answer(f.send.mock.calls[1][0]))
    b.resolve(answer(f.send.mock.calls[2][0]))
    await tick(6000)
    expect(f.send).toHaveBeenCalledTimes(3)
    expect(f.hints.get(model)?.reasons).toEqual(['budget'])
  })

  it('yields an in-flight slice to foreground work without spending the next automatic full retry', async () => {
    const f = await fixture(), held = deferred<ApiResult<QueryHintsResult>>()
    const connectionId = f.connect('sqlserver')
    const hover = deferred<Awaited<ReturnType<VariaApi['languageHover']>>>()
    f.api.languageHover.mockReturnValueOnce(hover.promise)
    f.send.mockImplementationOnce(async request => answer(request, {
      ...capped, reasons: ['budget', 'incompleteMetadata'], attachSequence: 1, coldCount: 1, coldDatabases: ['Sales']
    })).mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce({ ok: false, error: 'busy', code: 'BUSY' })
    const { model, view } = f.query('SELECT 1', 'sqlserver', connectionId)
    await tick()
    const pending = f.hints.requestFocus(model, 7, view)
    const work = f.foreground(model)
    await expect(pending).resolves.toBe(false)
    held.resolve(answer(f.send.mock.calls[1][0]))
    hover.resolve({ ok: true, value: null })
    await work
    await tick(2000)
    expect(f.send).toHaveBeenCalledTimes(2)
    expect(f.hints.get(model, view)?.reasons).toContain('budget')
    f.hints.indexChanged({ reason: 'attached', connectionId, generation: 1, sequence: 2, databases: ['Sales'] })
    await tick(2000)
    expect(f.send.mock.calls.map(([request]) => request.focus)).toEqual([undefined, { start: 7, end: 8 }, undefined, undefined])
    expect(f.hints.get(model, view)?.isIncomplete).toBe(false)
  })

  it('says when a pass is on its way, and when one ended without facts', async () => {
    const f = await fixture()
    const reply = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockReturnValueOnce(reply.promise).mockResolvedValue({ ok: false, error: 'busy', code: 'BUSY' })
    const { model, view, test } = f.query()
    expect(f.hints.pending(model)).toBe(true)
    await tick()
    expect(f.hints.pending(model)).toBe(true)
    const changed = vi.fn()
    f.hints.subscribe(changed)
    reply.resolve({ ok: false, error: 'failed', code: 'BACKEND_ERROR' })
    await tick(0)
    expect(changed).toHaveBeenCalledOnce()
    expect(f.hints.pending(model)).toBe(false)
    // Preempted once, the pass is still to come. After its one retry it is not.
    test.edit('SELECT 2')
    await tick()
    expect(changed).toHaveBeenCalledOnce()
    expect(f.hints.pending(model)).toBe(true)
    await tick()
    expect(changed).toHaveBeenCalledTimes(2)
    expect(f.hints.pending(model)).toBe(false)
    view.dispose()
    expect(f.hints.pending(model)).toBe(false)
  })

  it('excludes welcome queries, blanks, large and unmanaged models, and both multi-target modes', async () => {
    const f = await fixture()
    for (const text of [welcomeQueryText, previousWelcomeQueryText.replaceAll('\n', '\r\n'), ' \r\n ', 'x'.repeat(languageLimits.documentCharacters + 1)]) f.query(text)
    f.hints.watch(new TestModel('SELECT 1', 'peek://unmanaged').asModel())
    for (const mode of ['same', 'cross'] as const) {
      const { id } = f.documents.openMultiQuery({ mode, targets: [], sql: 'SELECT 1', bigQuerySql: 'SELECT 2' })
      f.hints.watch(f.documents.getModel(id)!)
    }
    await tick()
    expect(f.send).not.toHaveBeenCalled()
  })

  it('retimes a pending edit from the last keystroke without invalidating cached or in-flight work', async () => {
    const f = await fixture()
    const { test, model } = f.query()
    await tick()
    const cached = f.hints.get(model)
    f.demand.set({ ...config, typingPause: 5000 })
    await tick()
    expect(f.hints.get(model)).toBe(cached)
    expect(f.send).toHaveBeenCalledOnce()
    test.edit('SELECT 2')
    await tick(200)
    f.demand.set({ ...config, typingPause: 1000 })
    await tick(799)
    expect(f.send).toHaveBeenCalledOnce()
    const held = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockReturnValueOnce(held.promise)
    await tick(1)
    expect(f.send).toHaveBeenCalledTimes(2)
    f.demand.set({ ...config, typingPause: 100 })
    held.resolve(answer(f.send.mock.calls[1][0]))
    await tick()
    expect(f.hints.get(model)?.version).toBe(model.getVersionId())
    expect(f.send).toHaveBeenCalledTimes(2)
    test.edit('SELECT 3')
    await tick(50)
    f.demand.set({ ...config, typingPause: 5000 })
    await tick(4949)
    expect(f.send).toHaveBeenCalledTimes(2)
    await tick(1)
    expect(f.send).toHaveBeenCalledTimes(3)
  })

  it('cancels obsolete analysis, holds two slots until IPC settles and sends just the latest edit', async () => {
    const f = await fixture()
    const a = deferred<ApiResult<QueryHintsResult>>(), b = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    const first = f.query(), second = f.query(), third = f.query()
    await tick()
    expect(f.send).toHaveBeenCalledTimes(2)
    first.test.edit('SELECT 2')
    first.test.edit('SELECT 3')
    second.view.dispose()
    await tick()
    expect(f.api.languageCancel.mock.calls).toEqual(f.send.mock.calls.map(([request]) => [[request.requestId]]))
    expect(f.send).toHaveBeenCalledTimes(2)
    a.resolve(answer(f.send.mock.calls[0][0]))
    b.resolve(answer(f.send.mock.calls[1][0]))
    await tick(0)
    expect(f.send.mock.calls.map(([request]) => request.text)).toEqual(['SELECT 1', 'SELECT 1', 'SELECT 1', 'SELECT 3'])
    expect(f.hints.get(first.model)?.version).toBe(first.model.getVersionId())
    expect(f.hints.get(second.model)).toBeUndefined()
    expect(f.hints.get(third.model)).toBeDefined()
  })

  it.each([true, false])('admits queued models across a parked model replacement (kept: %s)', async keep => {
    const f = await fixture()
    const old = deferred<ApiResult<QueryHintsResult>>(), held = deferred<ApiResult<QueryHintsResult>>()
    const first = f.query()
    f.send.mockReturnValueOnce(old.promise)
    await tick()
    first.view.dispose()
    const replacement = f.hints.watch(first.model)
    const second = f.query(), third = f.query()
    f.send.mockImplementation(async request => request.documentId === second.id ? held.promise : answer(request))
    await tick()
    if (!keep) replacement.dispose()
    await tick(0)
    old.resolve(answer(f.send.mock.calls[0][0]))
    await tick(0)
    const request = f.send.mock.calls.find(([r]) => r.documentId === second.id)![0]
    held.resolve(answer(request))
    expect(!!f.hints.get(first.model)).toBe(keep)
    expect(f.hints.get(third.model)).toBeDefined()
  })

  it('reserves all eight foreground slots while two hints are pending and serializes their replacements', async () => {
    const f = await fixture()
    const held = deferred<ApiResult<QueryHintsResult>>(), hover = deferred<Awaited<ReturnType<VariaApi['languageHover']>>>()
    f.send.mockReturnValueOnce(held.promise).mockReturnValueOnce(held.promise)
    f.api.languageHover.mockReturnValue(hover.promise)
    const model = () => f.documents.getModel(f.documents.create('test.sql', 'SELECT 1', 'Sales').id)!
    const first = model(), controller = new AbortController()
    const analyze = (source: Monaco.editor.ITextModel, signal = new AbortController().signal) => f.language.queryHints(source, config.families, signal)
    const requests = [analyze(first, controller.signal), analyze(model())]
    expect(f.send).toHaveBeenCalledTimes(hintAnalysisLimits.concurrent)
    await expect(analyze(model())).resolves.toBeUndefined()
    const work = Array.from({ length: pendingLimits.documents + 1 }, () => f.foreground(model()))
    await tick(0)
    expect(f.api.languageHover).toHaveBeenCalledTimes(8)
    controller.abort()
    const next = analyze(first)
    await tick(0)
    expect(f.send).toHaveBeenCalledTimes(2)
    held.resolve(answer(f.send.mock.calls[0][0]))
    await expect(next).resolves.toMatchObject({ version: 1 })
    expect(f.send.mock.calls[2][0].documentId).toBe(f.send.mock.calls[0][0].documentId)
    hover.resolve({ ok: true, value: null })
    await Promise.all([...requests, ...work])
  })

  it('retires a parked model on disposal even when the document owner has not published the close yet', async () => {
    const f = await fixture()
    const { id, model, view } = f.query()
    await tick()
    view.dispose()
    expect(f.api.languageClose).not.toHaveBeenCalled()
    model.dispose()
    expect(f.api.languageClose.mock.calls).toEqual([[id]])
    expect(f.hints.get(model)).toBeUndefined()
  })

  it('shares diagnostics identity and waits for urgent and post-settlement closes before switching dialects', async () => {
    const f = await fixture()
    const old = deferred<ApiResult<QueryHintsResult>>(), closed = deferred<ApiResult<{ closed: boolean }>>()
    f.send.mockReturnValueOnce(old.promise)
    const { id, model } = f.query()
    await f.language.diagnostics(model, f.token)
    await tick()
    expect(f.api.languageDiagnostics.mock.calls[0][0].documentId).toBe(f.send.mock.calls[0][0].documentId)
    const connectionId = f.connect('bigquery')
    f.documents.update(id, { connectionId, database: 'Accounts' })
    expect(f.api.languageCancel).toHaveBeenCalledWith([f.send.mock.calls[0][0].requestId])
    expect(f.api.languageClose).toHaveBeenCalledTimes(1)
    const cancelled = new AbortController()
    const abandoned = f.language.waitForDocumentClose(id, cancelled.signal)
    cancelled.abort()
    await expect(abandoned).resolves.toBe(false)
    const ready = vi.fn()
    const cleanup = f.language.waitForDocumentClose(id, new AbortController().signal)?.then(ready)
    f.api.languageClose.mockReturnValueOnce(closed.promise)
    await tick()
    old.resolve(answer(f.send.mock.calls[0][0]))
    await tick(0)
    expect(f.api.languageClose.mock.calls).toEqual([[id], [id]])
    expect(ready).not.toHaveBeenCalled()
    expect(f.send).toHaveBeenCalledTimes(1)
    expect(f.hints.get(model)).toBeUndefined()
    closed.resolve({ ok: true, value: { closed: true } })
    await tick(0)
    await cleanup
    expect(ready).toHaveBeenCalledWith(true)
    expect(f.send.mock.calls[1][0].context).toEqual({ providerId: 'bigquery', connectionId, project: 'sample-proj', dataset: 'Accounts' })
    expect(f.hints.get(model)?.provider).toBe('bigquery')
    expect(await f.language.diagnostics(model, f.token)).toBeUndefined()
    expect(f.api.languageDiagnostics).toHaveBeenCalledTimes(1)
  })

  it('preempts for foreground work and permits only one resubmission before the next edit', async () => {
    const f = await fixture()
    const old = deferred<ApiResult<QueryHintsResult>>(), hover = deferred<Awaited<ReturnType<VariaApi['languageHover']>>>()
    f.send.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ok: false, error: 'preempted', code: 'STALE' })
    f.api.languageHover.mockReturnValueOnce(hover.promise)
    const { model, test } = f.query()
    await tick()
    const work = f.foreground(model)
    old.resolve(answer(f.send.mock.calls[0][0]))
    await tick(1000)
    expect(f.api.languageCancel).toHaveBeenCalledOnce()
    expect(f.send).toHaveBeenCalledTimes(1)
    hover.resolve({ ok: true, value: null })
    await work
    await tick(2000)
    expect(f.send).toHaveBeenCalledTimes(2)
    expect(f.hints.get(model)).toBeUndefined()
    test.edit('SELECT 2')
    await tick()
    expect(f.hints.get(model)?.version).toBe(2)
  })

  it.each(['BUSY', 'TOO_MANY_REQUESTS'] as const)('recovers from saturation and bounds persistent %s to one fresh request', async code => {
    const f = await fixture()
    const busy = { ok: false, error: 'busy', code } as const
    f.send.mockResolvedValueOnce(busy)
    const { model, test } = f.query()
    await tick()
    expect(f.hints.get(model)).toBeUndefined()
    const hover = deferred<Awaited<ReturnType<VariaApi['languageHover']>>>()
    f.api.languageHover.mockReturnValueOnce(hover.promise)
    const work = f.foreground(model)
    await tick()
    expect(f.send).toHaveBeenCalledTimes(1)
    hover.resolve({ ok: true, value: null })
    await work
    await tick(0)
    expect(f.hints.get(model)?.version).toBe(1)
    expect(f.send.mock.calls[1][0].requestId).not.toBe(f.send.mock.calls[0][0].requestId)
    f.send.mockResolvedValue(busy)
    test.edit('SELECT 2')
    await tick(5000)
    expect(f.send).toHaveBeenCalledTimes(4)
    expect(f.hints.get(model)).toBeUndefined()
  })

  it('invalidates on session, suspension or backend loss, and ignores presentation changes', async () => {
    const f = await fixture()
    const { model } = f.query()
    await tick()
    f.demand.set({ ...config, settingsRevision: 2 })
    await tick()
    expect(f.send).toHaveBeenCalledTimes(1)
    f.demand.set({ ...config, analysisKey: 'session-2' })
    expect(f.hints.get(model)).toBeUndefined()
    await tick()
    f.demand.set(undefined)
    expect(f.hints.get(model)).toBeUndefined()
    f.backend.set({ state: { status: 'stopped' } })
    f.demand.set(config)
    await tick()
    expect(f.send).toHaveBeenCalledTimes(2)
    f.backend.set(ready(2))
    await tick()
    expect(f.send).toHaveBeenCalledTimes(3)
    f.backend.set({ state: { status: 'stopped' } })
    expect(f.hints.get(model)).toBeUndefined()
  })

  it.each(['sqlserver', 'bigquery'] as const)('coalesces a racing %s cold attach and reacts to subsequent invalidation', async provider => {
    const f = await fixture(), connectionId = f.connect(provider)
    const old = deferred<ApiResult<QueryHintsResult>>()
    const cold: Partial<QueryHintsResult> = {
      attachSequence: 4, coldCount: 1, coldDatabases: [provider === 'bigquery' ? 'sample-proj.Sales' : 'Sales'],
      isIncomplete: true, reasons: ['incompleteMetadata']
    }
    f.send.mockReturnValueOnce(old.promise).mockImplementation(async request => answer(request, cold))
    const { model } = f.query('SELECT 1', provider, connectionId)
    await tick()
    const attach = { reason: 'attached' as const, generation: 1, connectionId, sequence: 5,
      ...provider === 'bigquery' ? { datasets: [{ project: 'sample-proj', dataset: 'Sales' }] } : { databases: ['Sales'] } }
    f.hints.indexChanged(attach)
    old.resolve(answer(f.send.mock.calls[0][0], cold))
    await tick()
    expect(f.send).toHaveBeenCalledTimes(2)
    f.hints.indexChanged({ ...attach, sequence: 6 })
    f.hints.indexChanged({ reason: 'invalidated', connectionId, generation: 2, sequence: 6 })
    await tick()
    expect(f.send).toHaveBeenCalledTimes(2)
    f.hints.indexChanged({ reason: 'invalidated', connectionId, generation: 1, sequence: 6 })
    expect(f.hints.get(model)).toBeUndefined()
    await tick()
    f.hints.indexChanged({ ...attach, sequence: 4 })
    if (provider === 'bigquery') f.hints.indexChanged({ ...attach, datasets: [{ project: 'sample-proj', dataset: 'sales' }] })
    await tick()
    expect(f.send).toHaveBeenCalledTimes(3)
    f.hints.indexChanged(attach)
    await tick()
    expect(f.send).toHaveBeenCalledTimes(4)
  })

  it('rechecks newly listed dependencies after a truncated list becomes complete', async () => {
    const f = await fixture(), connectionId = f.connect('sqlserver')
    const names = Array.from({ length: languageLimits.coldDatabases }, (_, index) => 'db' + index)
    f.send.mockImplementationOnce(async request => answer(request, {
      attachSequence: 1, coldCount: names.length + 1, coldDatabases: names, coldTruncated: true,
      isIncomplete: true, reasons: ['incompleteMetadata']
    })).mockImplementationOnce(async request => answer(request, {
      attachSequence: 2, coldCount: 1, coldDatabases: ['last'], isIncomplete: true, reasons: ['incompleteMetadata']
    }))
    const { model } = f.query('SELECT 1', 'sqlserver', connectionId)
    await tick()
    f.hints.indexChanged({ reason: 'attached', connectionId, generation: 1, sequence: 2, databases: names })
    await tick()
    expect(f.hints.get(model)?.coldDatabases).toEqual(['last'])
    f.hints.indexChanged({ reason: 'attached', connectionId, generation: 1, sequence: 3, databases: ['last'] })
    await tick()
    expect(f.send).toHaveBeenCalledTimes(3)
    expect(f.hints.get(model)?.coldDatabases).toBeUndefined()
  })

  it.each(['during', 'after'])('rechecks a different unit attached %s a failed refresh', async when => {
    const f = await fixture(), connectionId = f.connect('sqlserver')
    const cold: Partial<QueryHintsResult> = {
      attachSequence: 1, coldCount: 2, coldDatabases: ['A', 'B'], isIncomplete: true, reasons: ['incompleteMetadata']
    }
    const refresh = deferred<ApiResult<QueryHintsResult>>()
    f.send.mockImplementationOnce(async request => answer(request, cold)).mockReturnValueOnce(refresh.promise)
    const { model } = f.query('SELECT 1', 'sqlserver', connectionId)
    await tick()
    f.hints.indexChanged({ reason: 'attached', connectionId, generation: 1, sequence: 2, databases: ['A'] })
    await tick()
    const attach = () => f.hints.indexChanged({ reason: 'attached', connectionId, generation: 1, sequence: 3, databases: ['B'] })
    if (when === 'during') attach()
    refresh.resolve({ ok: false, error: 'unavailable', code: 'BACKEND_ERROR' })
    await tick(when === 'during' ? 0 : 5000)
    expect(f.send).toHaveBeenCalledTimes(2)
    if (when === 'after') attach()
    await tick()
    expect(f.send).toHaveBeenCalledTimes(3)
    expect(f.hints.get(model)?.coldDatabases).toBeUndefined()
  })

  it('rechecks separately attached names and children in the same database, with a per-unit bound', async () => {
    const f = await fixture(), connectionId = f.connect('sqlserver')
    let sequence = 1
    f.send.mockImplementation(async request => answer(request, {
      attachSequence: sequence, coldCount: 1, coldDatabases: ['Sales'], isIncomplete: true, reasons: ['incompleteMetadata']
    }))
    const { model } = f.query('SELECT 1', 'sqlserver', connectionId)
    const attach = () => f.hints.indexChanged({
      reason: 'attached', connectionId, generation: 1, sequence: ++sequence, databases: ['sales']
    })
    await tick()
    attach()
    await tick()
    expect(f.hints.get(model)?.attachSequence).toBe(2)
    attach()
    await tick()
    expect(f.hints.get(model)?.attachSequence).toBe(3)
    for (let i = 0; i < 6; i++) { attach(); await tick() }
    expect(f.send).toHaveBeenCalledTimes(4)
  })

  it('keeps truncated rechecks available after named dependencies resolve, once per snapshot and bounded per epoch', async () => {
    const f = await fixture(), connectionId = f.connect('sqlserver')
    const blocked = deferred<ApiResult<QueryHintsResult>>()
    const cold = (attachSequence: number, coldDatabases: string[]): Partial<QueryHintsResult> => ({
      attachSequence, coldDatabases, coldCount: coldDatabases.length, isIncomplete: true, reasons: ['incompleteMetadata']
    })
    let sequence = 1
    f.send.mockImplementationOnce(async request => answer(request, cold(sequence, ['A', 'B'])))
      .mockReturnValueOnce(blocked.promise).mockImplementation(async request => answer(request, cold(sequence, ['B'])))
    const attach = (truncated = false) => f.hints.indexChanged({
      reason: 'attached', connectionId, generation: 1, sequence: ++sequence, databases: truncated ? ['other'] : ['A'],
      ...truncated ? { truncated: true as const } : {}
    })
    f.query('SELECT 1', 'sqlserver', connectionId)
    await tick()
    attach()
    await tick()
    expect(f.send).toHaveBeenCalledTimes(2)
    // While the second pass is running, several truncated events could include B. Only one follow-up is needed.
    for (let i = 0; i < 20; i++) attach(true)
    blocked.resolve(answer(f.send.mock.calls[1][0], cold(2, ['B'])))
    await tick()
    expect(f.send).toHaveBeenCalledTimes(3)
    attach(true)
    await tick()
    expect(f.send).toHaveBeenCalledTimes(4)
    for (let i = 0; i < 5; i++) { attach(true); await tick() }
    expect(f.send).toHaveBeenCalledTimes(4)
    f.hints.indexChanged({ reason: 'attached', connectionId, generation: 1, sequence: ++sequence, databases: ['B'] })
    await tick()
    expect(f.send).toHaveBeenCalledTimes(5)
  })
})
