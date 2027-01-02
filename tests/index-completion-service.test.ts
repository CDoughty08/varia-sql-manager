import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { ApiResult, BigQuerySessionInfo, VariaApi } from '../src/shared/contracts'
import type { BigQueryIndexScope, ObjectIndexProgress, ObjectIndexResult, ObjectIndexStatus } from '../src/shared/explorer/search'
import { languageHydrateLimits, type LanguageHydrateRequest, type LanguageHydrateResult, type LanguageLookupAnswer, type LanguageLookupPath, type LanguageLookupResult } from '../src/shared/language-lookup'
import type { SettingKey, SettingValue } from '../src/shared/settings/catalog'
import { googleSqlLanguageId } from '../src/renderer/src/languages/googlesql'
import { keepsTypedWord, type SuggestFocus } from '../src/renderer/src/languages/suggest-enter'
import { extractBigQueryRefreshScopes, formatBigQueryProjectDetail, hydrateTableCommandId, indexCompletionLimits, IndexCompletionService, starProjectCommandId } from '../src/renderer/src/languages/IndexCompletionService'
import { definitionErrors } from '../src/renderer/src/languages/definition'
import { ObjectSearchService } from '../src/renderer/src/search/ObjectSearchService'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { bigQueryTabTempTables, type QueryState } from '../src/renderer/src/services/queries'
import type { BigQueryMode } from '../src/renderer/src/documents'
import { deferred, documentFixture } from './fixtures/documents'
// @ts-expect-error Monaco ships its internals without declarations; the suggest widget scores with this function.
import { fuzzyScore } from 'monaco-editor/base/common/filters.js'

type Scorer = (pattern: string, patternLow: string, patternStart: number, word: string, wordLow: string, wordStart: number) => [number] | undefined
const labelText = (label: string | Monaco.languages.CompletionItemLabel): string => typeof label === 'string' ? label : label.label
function monacoOrder(suggestions: Monaco.languages.CompletionItem[], typed: string): string[] {
  return suggestions.flatMap(item => {
    const text = labelText(item.label)
    const filter = item.filterText ?? text
    const score = (fuzzyScore as Scorer)(typed, typed.toLowerCase(), 0, filter, filter.toLowerCase(), 0)
    return score ? [{ label: text, score: score[0], sortText: item.sortText ?? '' }] : []
  }).sort((a, b) => b.score - a.score || (a.sortText < b.sortText ? -1 : a.sortText > b.sortText ? 1 : 0)).map(item => item.label)
}

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()); vi.restoreAllMocks() })

const token = (): Monaco.CancellationToken => ({ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) })
function cancellationSource() {
  let cancelled = false
  const listeners = new Set<() => void>()
  return {
    token: {
      get isCancellationRequested() { return cancelled },
      onCancellationRequested: (listener: () => void) => { listeners.add(listener); return { dispose: () => { listeners.delete(listener) } } }
    } satisfies Monaco.CancellationToken,
    cancel: () => { if (cancelled) return; cancelled = true; for (const listener of listeners) listener() }
  }
}

const bqConnId = '11111111-1111-4111-8111-111111111111'
const bqConnId2 = '22222222-2222-4222-8222-222222222222'

function makeStatus(overrides: Partial<ObjectIndexStatus> = {}): ObjectIndexStatus {
  return {
    state: 'ready',
    builtAt: '2026-11-27T00:00:00Z',
    databases: 1,
    indexed: 1,
    objects: 4,
    modules: 0,
    cut: 0,
    skipped: [],
    definitions: true,
    ...overrides
  }
}

function createFixture(options: {
  lookup?: (requests: LanguageLookupPath[]) => Promise<ApiResult<LanguageLookupResult>>
  hydrate?: (params: LanguageHydrateRequest) => Promise<ApiResult<LanguageHydrateResult>>
  refreshScopes?: (connectionId: string, scopes: readonly BigQueryIndexScope[]) => Promise<boolean>
  withSearch?: boolean
  jitHydrateEnabled?: () => boolean
  wordBasedSuggestions?: () => 'off' | 'currentDocument' | 'matchingDocuments'
  starProject?: (connectionId: string, project: string) => Promise<boolean>
  reportError?: (message: string) => void
  sessionTempTables?: (documentId: string) => readonly string[]
} = {}) {
  const connections = new ConnectionService()
  connections.add(
    { id: bqConnId, providerId: 'bigquery', generation: 1, server: 'varia-alpha', database: 'sales', serverVersion: 'BigQuery' },
    { provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' }
  )
  const { documents, events, model } = documentFixture({ provider: id => connections.get(id)?.providerId })
  let completionProvider: Monaco.languages.CompletionItemProvider | undefined
  let hoverProvider: Monaco.languages.HoverProvider | undefined
  const registeredCommands = new Map<string, (...args: unknown[]) => void>()
  const triggerCalls: string[] = []
  const monaco = {
    editor: {
      registerCommand: (id: string, handler: (...args: unknown[]) => void) => {
        registeredCommands.set(id, handler)
        return { dispose: () => { registeredCommands.delete(id) } }
      },
      getEditors: () => [{
        hasWidgetFocus: () => true,
        hasTextFocus: () => true,
        trigger: (_source: string, handlerId: string) => { triggerCalls.push(handlerId) }
      }]
    },
    languages: {
      CompletionItemKind: {
        Text: 0, Keyword: 14, Function: 1, Module: 8, Class: 6, Interface: 7, Method: 2, Value: 12, Field: 4, Property: 9, Variable: 5, Reference: 17
      },
      CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
      registerCompletionItemProvider: (_id: string, provider: Monaco.languages.CompletionItemProvider) => {
        completionProvider = provider
        return { dispose: () => {} }
      },
      registerHoverProvider: (_id: string, provider: Monaco.languages.HoverProvider) => {
        hoverProvider = provider
        return { dispose: () => {} }
      }
    }
  }

  const defaultLookup = async (requests: LanguageLookupPath[]): Promise<ApiResult<LanguageLookupResult>> => ({
    ok: true,
    value: {
      index: 'ready',
      answers: requests.map((request): LanguageLookupAnswer => {
        const key = request.path.join('.')
        if (key === 'varia-alpha.sales') {
          return {
            state: 'ready',
            path: [...request.path],
            truncated: false,
            items: [
              { name: 'orders', kind: 'bqTable' },
              { name: 'daily', kind: 'bqView' },
              { name: 'test_summary', kind: 'bqTable' },
              { name: 'TEST_archive', kind: 'bqTable' },
              { name: 'test', kind: 'bqTable' },
              { name: 'to_cents', kind: 'bqRoutine', subtype: 'scalar', detail: '(x NUMERIC) RETURNS INT64' }
            ]
          }
        }
        if (key === 'varia-alpha') {
          return { state: 'ready', path: [...request.path], truncated: false, items: [{ name: 'sales', kind: 'bqDataset' }, { name: 'staging', kind: 'bqDataset' }] }
        }
        if (key === '') {
          return { state: 'ready', path: [], truncated: false, items: [{ name: 'varia-alpha', kind: 'bqProject', detail: 'names' }] }
        }
        if (key === 'varia-alpha.sales.orders') {
          return {
            state: 'ready',
            path: [...request.path],
            object: { name: 'orders', kind: 'bqTable', detailed: true },
            truncated: false,
            items: [
              { name: 'id', kind: 'bqColumn', type: 'INT64', nullable: false },
              { name: 'customer', kind: 'bqColumn', type: 'STRING' }
            ]
          }
        }
        return { state: 'ready', path: [...request.path], truncated: false, items: [] }
      })
    }
  })

  const languageLookup = vi.fn(async (params: { connectionId: string; requests: LanguageLookupPath[]; wait?: boolean; requestId?: string }) => (options.lookup ?? defaultLookup)(params.requests))
  const languageCancel = vi.fn<VariaApi['languageCancel']>(async () => ({ ok: true, value: { cancelled: 1 } }))
  const languageHydrate = options.hydrate ? vi.fn(options.hydrate) : undefined
  const ensureIndex = vi.fn()
  const progressListeners = new Set<(progress: ObjectIndexProgress) => void>()
  const explorerIndex = vi.fn<VariaApi['explorerIndex']>(async () => ({ ok: true, value: { elapsedMs: 1, status: makeStatus() } }))
  const explorerCancel = vi.fn<VariaApi['explorerCancel']>(async () => ({ ok: true, value: { cancelled: 0 } }))
  const explorerSearch = vi.fn<VariaApi['explorerSearch']>(async () => ({
    ok: true,
    value: { hits: [], total: 0, truncated: false, partial: false, elapsedMs: 1, index: makeStatus() }
  }))

  let objectSearch: ObjectSearchService | undefined
  if (options.withSearch) {
    let nextSeq = 0
    objectSearch = new ObjectSearchService({
      api: {
        explorerIndex,
        explorerSearch,
        explorerCancel,
        onExplorerIndexProgress: listener => { progressListeners.add(listener); return () => { progressListeners.delete(listener) } }
      },
      documents,
      connections,
      settings: {
        get: <K extends SettingKey>(key: K): SettingValue<K> => {
          if (key === 'objectExplorer.search.indexOnConnect') return false as SettingValue<K>
          if (key === 'objectExplorer.search.definitions') return true as SettingValue<K>
          if (key === 'objectExplorer.search.memoryLimitMiB') return 512 as SettingValue<K>
          return undefined as never
        }
      },
      events,
      newId: () => `req-${++nextSeq}`
    })
    cleanups.push(() => objectSearch?.dispose())
  }

  const service = new IndexCompletionService(
    monaco as never,
    { languageLookup, languageCancel, ...languageHydrate ? { languageHydrate } : {} },
    documents,
    connections,
    {
      ensureIndex,
      ...(options.refreshScopes
        ? { refreshScopes: options.refreshScopes }
        : objectSearch
          ? {
              refreshScopes: (id, scopes) => objectSearch.refreshBigQueryScopes(id, scopes),
              refreshScopesOutcome: (id, scopes) => objectSearch.refreshBigQueryScopesOutcome(id, scopes)
            }
          : {}),
      ...(objectSearch ? { indexState: objectSearch } : {}),
      ...(options.jitHydrateEnabled ? { jitHydrateEnabled: options.jitHydrateEnabled } : {}),
      wordBasedSuggestions: options.wordBasedSuggestions,
      ...(options.starProject ? { starProject: options.starProject } : {}),
      ...(options.reportError ? { reportError: options.reportError } : {}),
      ...(options.sessionTempTables ? { sessionTempTables: options.sessionTempTables } : {})
    }
  )
  cleanups.push(() => service.dispose())

  async function completeAt(docId: string, sourceWithCaret: string, cancelToken?: Monaco.CancellationToken, context: Monaco.languages.CompletionContext = { triggerKind: 0 }) {
    const caret = sourceWithCaret.search(/\|(?!>)/)
    const text = sourceWithCaret.slice(0, caret) + sourceWithCaret.slice(caret + 1)
    const m = model(docId)
    m.edit(text)
    const pos = m.getPositionAt(caret) as Monaco.Position
    const result = await completionProvider!.provideCompletionItems(m.asModel(), pos, context, cancelToken ?? token())
    return result as Monaco.languages.CompletionList
  }

  async function hoverAt(docId: string, sourceWithCaret: string, cancelToken?: Monaco.CancellationToken) {
    const caret = sourceWithCaret.indexOf('|')
    const text = sourceWithCaret.slice(0, caret) + sourceWithCaret.slice(caret + 1)
    const m = model(docId)
    m.edit(text)
    const pos = m.getPositionAt(caret) as Monaco.Position
    return hoverProvider!.provideHover(m.asModel(), pos, cancelToken ?? token())
  }

  return {
    service,
    documents,
    connections,
    events,
    model,
    languageLookup,
    languageCancel,
    languageHydrate,
    ensureIndex,
    objectSearch,
    explorerIndex,
    emitProgress: (progress: ObjectIndexProgress) => { for (const l of progressListeners) l(progress) },
    completeAt,
    hoverAt,
    registeredCommands,
    triggerCalls,
    completionProvider: () => completionProvider!
  }
}

describe('IndexCompletionService', () => {
  it('mixes plain words into GoogleSQL completions and limits Open queries to the same language', async () => {
    let mode: 'off' | 'currentDocument' | 'matchingDocuments' = 'off'
    const wordBasedSuggestions = vi.fn(() => mode)
    const f = createFixture({ wordBasedSuggestions })
    f.documents.create('sql.sql', 'SELECT zebraSQL', 'master')
    f.documents.create('other.sql', 'SELECT zebraGoogle', 'sales', bqConnId)
    const tab = f.documents.create('query.sql', '', 'sales', bqConnId)
    const complete = () => f.completeAt(tab.id, 'SELECT zebracrossing;\nSELECT zeb|')
    expect(monacoOrder((await complete()).suggestions, 'zeb')).not.toContain('zebracrossing')
    mode = 'currentDocument'
    const keyword = await f.completeAt(tab.id, '-- Selected things\nsel|')
    expect(monacoOrder(keyword.suggestions, 'sel')[0]).toBe('SELECT')
    expect(keyword.suggestions.some(item => labelText(item.label) === 'Selected')).toBe(false)
    const current = await complete()
    expect(monacoOrder(current.suggestions, 'zeb')).toContain('zebracrossing')
    expect(current.suggestions.some(s => labelText(s.label) === 'zebraGoogle')).toBe(false)
    expect(current.suggestions.some(s => s.kind === 14)).toBe(true)
    mode = 'matchingDocuments'
    const open = await complete()
    expect(open.suggestions.filter(s => s.kind === 0).map(s => s.insertText)).toEqual(['zebracrossing', 'zebraGoogle'])
    expect(open.suggestions.find(s => s.insertText === 'zebracrossing')?.range).toMatchObject({
      insert: { startLineNumber: 2, endLineNumber: 2, startColumn: 8, endColumn: 11 }
    })
    wordBasedSuggestions.mockClear()
    const operators = (await f.completeAt(tab.id, 'FROM dataset.extendedOrders |> ext|')).suggestions.map(item => labelText(item.label))
    expect(operators).toContain('EXTEND')
    expect(operators).not.toContain('extendedOrders')
    expect(wordBasedSuggestions).not.toHaveBeenCalled()
  })

  it('offers script names and pipe outputs in GoogleSQL and only pipe operators at the separator', async () => {
    const f = createFixture()
    const tab = f.documents.create('script.sql', '', 'sales', bqConnId)
    const labels = async (sql: string) => (await f.completeAt(tab.id, sql)).suggestions.map(item => labelText(item.label))
    expect(await labels('DECLARE total INT64 DEFAULT 0; SELECT tot|')).toContain('total')
    expect(await labels('FROM orders |> EXTEND id * 2 AS dbl |> SELECT db|')).toContain('dbl')
    expect(await labels('CREATE TEMP FUNCTION `daily cost`(x INT64) AS (x); SELECT `dai|`')).toContain('daily cost')
    const operators = await labels('FROM orders |> |')
    expect(operators).toContain('EXTEND')
    for (const name of ['orders', 'id', 'COUNT']) expect(operators).not.toContain(name)
  })

  it('uses only visible GoogleSQL stage outputs and loop records in the editor list', async () => {
    const f = createFixture()
    const tab = f.documents.create('pipe.sql', '', 'sales', bqConnId)
    const labels = async (sql: string) => (await f.completeAt(tab.id, sql)).suggestions.map(item => labelText(item.label))
    const pipe = 'FROM sales.orders |> '
    const aggregate = await labels(pipe + 'AGGREGATE COUNT(*) AS cnt |> SELECT |')
    expect(aggregate).toContain('cnt')
    expect(aggregate).not.toContain('customer')
    expect(aggregate).not.toContain('id')
    const dropped = await labels(pipe + 'DROP id |> SELECT |')
    expect(dropped).toContain('customer')
    expect(dropped).not.toContain('id')
    const projected = await labels(pipe + 'SELECT id AS k |> SELECT |')
    expect(projected).toContain('k')
    expect(projected).not.toContain('id')
    const totals = await labels(pipe + 'CALL sales.order_totals() |> SELECT |')
    expect(totals).not.toContain('customer')
    expect(totals).not.toContain('id')
    expect(await labels(pipe + 'SELECT i|d AS k |> DROP id')).toContain('id')
    expect(await labels(pipe + 'AS zed |> SELECT zed.|')).toEqual(expect.arrayContaining(['id', 'customer']))
    expect(await labels('WITH a AS (' + pipe + 'EXTEND id+1 AS nxt) SELECT nx| FROM a')).toContain('nxt')
    expect(await labels('FOR rec IN (SELECT 1 AS n) DO SELECT re|')).toContain('rec')
  })

  it('emits structured CompletionItemLabel without label.detail (F5)', async () => {
    const f = createFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    expect(f.model(tab.id).getLanguageId()).toBe(googleSqlLanguageId)

    const list = await f.completeAt(tab.id, 'SELECT * FROM |')
    const orders = list.suggestions.find(s => labelText(s.label) === 'orders')!
    const daily = list.suggestions.find(s => labelText(s.label) === 'daily')!
    const routine = list.suggestions.find(s => labelText(s.label) === 'to_cents')!
    expect(orders.label).toEqual({ label: 'orders', description: 'Table' })
    expect((orders.label as Monaco.languages.CompletionItemLabel).detail).toBeUndefined()
    expect(orders.detail).toBe('Table')
    expect(daily.label).toEqual({ label: 'daily', description: 'View' })
    expect(routine.label).toEqual({ label: 'to_cents', description: 'Function (x NUMERIC) RETURNS INT64' })
    expect(routine.detail).toBe('Function (x NUMERIC) RETURNS INT64')

    const kwList = await f.completeAt(tab.id, '|')
    const select = kwList.suggestions.find(s => labelText(s.label) === 'SELECT')!
    expect(select.label).toEqual({ label: 'SELECT' })
    expect((select.label as Monaco.languages.CompletionItemLabel).detail).toBeUndefined()
  })

  it('boosts case- and backtick-insensitive exact matches and re-ranks on growing words with 0 extra IPCs (F7)', async () => {
    const f = createFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)

    // Initial prefix `te`: incomplete is true so Monaco re-invokes as the user types `s` -> `t`.
    const initial = await f.completeAt(tab.id, 'SELECT * FROM te|')
    expect(initial.incomplete).toBe(true)
    expect(f.languageLookup).toHaveBeenCalledTimes(1)

    // Typing `test` hits LookupCache in-memory (0 extra IPCs) and boosts exact `test` to #1 ahead of `test_summary` & `TEST_archive`.
    const exact = await f.completeAt(tab.id, 'SELECT * FROM test|')
    expect(exact.incomplete).toBe(true)
    expect(f.languageLookup).toHaveBeenCalledTimes(1)
    expect(monacoOrder(exact.suggestions, 'test')[0]).toBe('test')
    const exactItem = exact.suggestions.find(s => labelText(s.label) === 'test')!
    expect(exactItem.sortText?.startsWith('0:')).toBe(true)
    expect(exactItem.filterText).toBe('test')
    const summaryItem = exact.suggestions.find(s => labelText(s.label) === 'test_summary')!
    expect(summaryItem.sortText?.startsWith('1:')).toBe(true)

    // Mixed-case `TEST` and backticked `` `varia-alpha.sales.TEST|` `` also boost `test` to #1.
    const upper = await f.completeAt(tab.id, 'SELECT * FROM TEST|')
    expect(monacoOrder(upper.suggestions, 'TEST')[0]).toBe('test')
    const backticked = await f.completeAt(tab.id, 'SELECT * FROM `varia-alpha.sales.TEST|`')
    expect(monacoOrder(backticked.suggestions, 'TEST')[0]).toBe('test')
  })

  it('consumes auto-closed trailing backtick on leaf accepts and stays inside on container accepts (F8)', async () => {
    const f = createFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)

    // Closed backtick at leaf end: `SELECT * FROM `varia-alpha.sales.or|` -> consumes closing ` and appends ` to insertText.
    const leaf = await f.completeAt(tab.id, 'SELECT * FROM `varia-alpha.sales.or|`')
    const orders = leaf.suggestions.find(s => labelText(s.label) === 'orders')!
    expect(orders.insertText).toBe('orders`')
    expect(orders.range).toEqual({
      insert: { startLineNumber: 1, startColumn: 34, endLineNumber: 1, endColumn: 37 },
      replace: { startLineNumber: 1, startColumn: 34, endLineNumber: 1, endColumn: 37 }
    })

    // Container inside closed backticks: `SELECT * FROM `varia-alpha.sa|` -> keeps caret inside (no ` consumed).
    const container = await f.completeAt(tab.id, 'SELECT * FROM `varia-alpha.sa|`')
    const sales = container.suggestions.find(s => labelText(s.label) === 'sales')!
    expect(sales.insertText).toBe('sales')
    expect(sales.range).toEqual({
      insert: { startLineNumber: 1, startColumn: 28, endLineNumber: 1, endColumn: 30 },
      replace: { startLineNumber: 1, startColumn: 28, endLineNumber: 1, endColumn: 30 }
    })

    // Open unclosed backtick: no trailing ` appended.
    const open = await f.completeAt(tab.id, 'SELECT * FROM `varia-alpha.sales.or|')
    expect(open.suggestions.find(s => labelText(s.label) === 'orders')!.insertText).toBe('orders')

    // Mid-path before `.orders`: next char is `.`, no trailing ` appended.
    const midPath = await f.completeAt(tab.id, 'SELECT * FROM `varia-alpha.sa|.orders`')
    expect(midPath.suggestions.find(s => labelText(s.label) === 'sales')!.insertText).toBe('sales')

    // Mid-word before `d` in `or|d`: offset < word.end, no trailing ` appended.
    const midWord = await f.completeAt(tab.id, 'SELECT * FROM `varia-alpha.sales.or|d`')
    expect(midWord.suggestions.find(s => labelText(s.label) === 'orders')!.insertText).toBe('orders')

    // Escaped backtick and backslash inside names keep exact-match boosting, partial prefix filtering, and closing backtick exit.
    const seenPrefixes: (string | undefined)[] = []
    const special = createFixture({
      lookup: async requests => {
        for (const r of requests) seenPrefixes.push(r.prefix)
        const allItems = [
          { name: 'a`b', kind: 'bqTable' },
          { name: 'a`b_extra', kind: 'bqTable' },
          { name: '`raw', kind: 'bqTable' },
          { name: 'c\\d', kind: 'bqTable' }
        ]
        return {
          ok: true,
          value: {
            index: 'ready',
            answers: requests.map(request => {
              const prefix = (request.prefix ?? '').toLowerCase()
              return {
                state: 'ready',
                path: [...request.path],
                truncated: false,
                items: allItems.filter(item => item.name.toLowerCase().startsWith(prefix))
              }
            })
          }
        }
      }
    })
    const specialTab = special.documents.create('q2.sql', '', 'sales', bqConnId)
    const specialList = await special.completeAt(specialTab.id, 'SELECT * FROM `varia-alpha.sales.a\\`b|`')
    const exactEscaped = specialList.suggestions.find(s => labelText(s.label) === 'a`b')!
    expect(exactEscaped.insertText).toBe('a\\`b`')
    expect(exactEscaped.sortText?.startsWith('0:')).toBe(true)
    expect(exactEscaped.filterText).toBe('a\\`b')
    expect(monacoOrder(specialList.suggestions, 'a\\`b')[0]).toBe('a`b')

    const leadingTickList = await special.completeAt(specialTab.id, 'SELECT * FROM `varia-alpha.sales.\\`raw|`')
    const leadingTick = leadingTickList.suggestions.find(s => labelText(s.label) === '`raw')!
    expect(leadingTick.sortText?.startsWith('0:')).toBe(true)
    expect(leadingTick.filterText).toBe('\\`raw')
    expect(leadingTick.insertText).toBe('\\`raw`')

    // Partial escaped prefixes keep unescaped lookup prefix and escaped Monaco filterText so fuzzyScore matches.
    const partialTick = await special.completeAt(specialTab.id, 'SELECT * FROM `varia-alpha.sales.a\\`|')
    expect(seenPrefixes.at(-1)).toBe('a`')
    expect(monacoOrder(partialTick.suggestions, 'a\\`')).toEqual(['a`b', 'a`b_extra'])
    expect(partialTick.suggestions.find(s => labelText(s.label) === 'a`b')).toMatchObject({ filterText: 'a\\`b', insertText: 'a\\`b' })

    const partialLeadingTick = await special.completeAt(specialTab.id, 'SELECT * FROM `varia-alpha.sales.\\`ra|')
    expect(seenPrefixes.at(-1)).toBe('`ra')
    expect(monacoOrder(partialLeadingTick.suggestions, '\\`ra')).toEqual(['`raw'])
    expect(partialLeadingTick.suggestions.find(s => labelText(s.label) === '`raw')).toMatchObject({ filterText: '\\`raw', insertText: '\\`raw' })

    const partialBackslash = await special.completeAt(specialTab.id, 'SELECT * FROM `varia-alpha.sales.c\\\\|')
    expect(seenPrefixes.at(-1)).toBe('c\\')
    expect(monacoOrder(partialBackslash.suggestions, 'c\\\\')).toEqual(['c\\d'])
    expect(partialBackslash.suggestions.find(s => labelText(s.label) === 'c\\d')).toMatchObject({ filterText: 'c\\\\d', insertText: 'c\\\\d' })

    const partialClosedTick = await special.completeAt(specialTab.id, 'SELECT * FROM `varia-alpha.sales.a\\`|`')
    expect(monacoOrder(partialClosedTick.suggestions, 'a\\`')).toEqual(['a`b', 'a`b_extra'])
    expect(partialClosedTick.suggestions.find(s => labelText(s.label) === 'a`b')?.insertText).toBe('a\\`b`')
  })

  it('marks for Enter where a new name may go and the typed name', async () => {
    const f = createFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    const focus = (word: string, state: Partial<SuggestFocus> = {}): SuggestFocus => ({ word, manual: false, moved: false, ...state })
    const keeps = (list: Monaco.languages.CompletionList, label: string, state: SuggestFocus) => keepsTypedWord(list.suggestions.find(s => labelText(s.label) === label)!, state)
    // A table's alias: `t` never becomes TABLESAMPLE until the user moves through the list; `wh` starts WHERE, which can follow.
    const alias = await f.completeAt(tab.id, 'SELECT * FROM sales.orders t|')
    expect(keeps(alias, 'TABLESAMPLE', focus('t'))).toBe(true)
    expect(keeps(alias, 'TABLESAMPLE', focus('t', { moved: true }))).toBe(false)
    expect(keeps(alias, 'TABLESAMPLE', focus('`t'))).toBe(false)
    // A typed closing backtick finishes the name, so no list opens after it for Enter to accept from; an opening one lists names.
    const closing = { triggerKind: 1, triggerCharacter: '`' } as const
    for (const source of ['SELECT * FROM `varia-alpha.sales.orders`|', 'SELECT * FROM sales.orders `o`|', 'SELECT `id`|', 'SELECT `a\\`b`|']) {
      expect((await f.completeAt(tab.id, source, undefined, closing)).suggestions, source).toEqual([])
    }
    expect((await f.completeAt(tab.id, 'SELECT * FROM `|', undefined, closing)).suggestions.length).toBeGreaterThan(0)
    // A backtick starts a name, never a keyword, so none is listed inside one for Enter to put there.
    const inBackticks = await f.completeAt(tab.id, 'SELECT * FROM sales.orders `t|`')
    expect(inBackticks.suggestions.map(s => labelText(s.label)).filter(label => ['AS', 'WHERE', 'TABLESAMPLE'].includes(label))).toEqual([])
    const where = await f.completeAt(tab.id, 'SELECT * FROM sales.orders wh|')
    expect(keeps(where, 'WHERE', focus('wh'))).toBe(false)
    expect(keeps(where, 'WHERE', focus('who'))).toBe(true)
    // A select item's alias, as in T-SQL.
    const item = await f.completeAt(tab.id, 'SELECT COUNT(*) c|')
    expect(item.suggestions.length).toBeGreaterThan(0)
    expect(item.suggestions.every(s => keepsTypedWord(s, focus('c')))).toBe(true)
    // Where a word starts a keyword that can follow, Enter accepts only that keyword: `fr` is FROM, never FROM_BASE32().
    expect(keeps(item, 'FROM', focus('fr'))).toBe(false)
    expect(item.suggestions.filter(s => !keepsTypedWord(s, focus('fr'))).map(s => labelText(s.label))).toEqual(['FROM'])
    expect(item.suggestions.filter(s => !keepsTypedWord(s, focus('wh'))).map(s => labelText(s.label))).toEqual(['WHERE'])
    // ... and ranks it first, so Enter's first item is the one it accepts.
    expect(monacoOrder((await f.completeAt(tab.id, 'SELECT COUNT(*) fr|')).suggestions, 'fr')[0]).toBe('FROM')
    // After a finished value only the keywords that can come next move ahead of functions, in their own order; a select
    // list's `*` ends a value too.
    for (const [source, word, label] of [['SELECT a FROM t WHERE x = 1 an|', 'an', 'AND'], ['SELECT a FROM t ORDER BY a de|', 'de', 'DESC'],
      ['SELECT a FROM t WHERE x = 1\ngr|', 'gr', 'GROUP'], ['SELECT * fr|', 'fr', 'FROM'], ['SELECT a FROM t WHERE x IS nul|', 'nul', 'NULL']] as const) {
      expect(monacoOrder((await f.completeAt(tab.id, source)).suggestions, word)[0], source).toBe(label)
    }
    expect(monacoOrder((await f.completeAt(tab.id, 'SELECT AS VALUE co|')).suggestions, 'co')[0]).not.toBe('COLLATE')
    // GoogleSQL needs a semicolon between statements: a new line after a value continues the statement (`de` is DESC).
    expect(monacoOrder((await f.completeAt(tab.id, 'SELECT a FROM t ORDER BY u.id\nde|')).suggestions, 'de')[0]).toBe('DESC')
    expect(monacoOrder((await f.completeAt(tab.id, 'SELECT a FROM t GROUP BY a ha|')).suggestions, 'ha')[0]).toBe('HAVING')
    // A CASE's words go first only in a CASE open at the word's level, read from the tokens (a `#` comment hides nothing),
    // and only after a value or right after CASE; ASC and DESC only after an ORDER BY at that level.
    for (const [source, word, label] of [["# it's fine\nSELECT CASE WHEN a = 1 THEN 1 wh|", 'wh', 'WHEN'], ['SELECT CASE wh|', 'wh', 'WHEN'],
      ['SELECT CASE WHEN EXISTS (SELECT 1 FROM t JOIN u ON t.id = u.id wh|', 'wh', 'WHERE'], ['MERGE d.t USING d.s ON t.id = s.id wh|', 'wh', 'WHEN']] as const) {
      expect(monacoOrder((await f.completeAt(tab.id, source)).suggestions, word)[0], source).toBe(label)
    }
    expect(monacoOrder((await f.completeAt(tab.id, 'SELECT CASE WHEN en|')).suggestions, 'en')[0]).not.toBe('END')
    expect(monacoOrder((await f.completeAt(tab.id, 'SELECT a FROM t WHERE x IN (1, 2 de|')).suggestions, 'de')[0]).not.toBe('DESC')
    // An option's name keeps what was typed; a table constraint's tail is ENFORCED.
    const option = await f.completeAt(tab.id, 'CREATE TABLE d.t OPTIONS(de|')
    expect(option.suggestions.filter(s => !keepsTypedWord(s, focus('de'))).map(s => labelText(s.label))).toEqual([])
    const enforced = await f.completeAt(tab.id, 'CREATE TABLE d.t (a INT64, PRIMARY KEY (a) NOT en|')
    expect(enforced.suggestions.filter(s => !keepsTypedWord(s, focus('en'))).map(s => labelText(s.label))).toEqual(['ENFORCED'])
    // After a finished value a function or column is no next word: Enter keeps the word rather than accept it.
    const afterValue = await f.completeAt(tab.id, 'SELECT a FROM t WHERE x IS tr|')
    expect(afterValue.suggestions.filter(s => !keepsTypedWord(s, focus('tr'))).map(s => labelText(s.label))).toEqual(['TRUE'])
    // A new column's name keeps what was typed, except a keyword that can come there instead: CONSTRAINT in a table's
    // definition, but not after ADD COLUMN.
    for (const [source, accepted] of [['CREATE TABLE d.t (id INT64, co|', ['CONSTRAINT']], ['CREATE TABLE d.t (co|', ['CONSTRAINT']], ['ALTER TABLE d.t ADD COLUMN co|', []]] as const) {
      const column = await f.completeAt(tab.id, source)
      expect(column.suggestions.length, source).toBeGreaterThan(0)
      expect(column.suggestions.filter(s => !keepsTypedWord(s, focus('co'))).map(s => labelText(s.label)), source).toEqual(accepted)
    }
    // A backtick in a string is no quote: the backtick typed after it opens a name, so a list opens.
    expect((await f.completeAt(tab.id, "SELECT 'it`s' FROM `|", undefined, { triggerKind: 1, triggerCharacter: '`' })).suggestions.length).toBeGreaterThan(0)
    // Where only a type goes, a type's start is accepted and a whole type keeps.
    const cast = await f.completeAt(tab.id, 'SELECT CAST(x AS in|')
    expect(keepsTypedWord(cast.suggestions.find(s => labelText(s.label) === 'INT64')!, focus('in'))).toBe(false)
    const castWhole = await f.completeAt(tab.id, 'SELECT CAST(x AS INT|')
    expect(keepsTypedWord(castWhole.suggestions.find(s => labelText(s.label) === 'INT64')!, focus('INT'))).toBe(true)
    // `DELETE order` names the table being written, never backtick-quotes the typed word as its own table.
    const deleting = await f.completeAt(tab.id, 'DELETE order|')
    expect(deleting.suggestions.map(s => s.insertText)).not.toContain('`order`')
    // Openers keep where only a table goes; elsewhere a keyword-shaped prefix is a table's start.
    const merge = await f.completeAt(tab.id, 'MERGE INTO|')
    expect(merge.suggestions.every(s => labelText(s.label).toUpperCase() === 'INTO' || keepsTypedWord(s, focus('INTO')))).toBe(true)
    // After an alias, in an expression and for a keyword typed in full the word is no new name: Enter accepts what starts with it.
    for (const [source, word, label] of [['SELECT * FROM sales.orders t WH|', 'WH', 'WHERE'], ['SELECT * FROM sales.orders AS t WH|', 'WH', 'WHERE'],
      ['SELECT * FROM sales.orders ORDER|', 'ORDER', 'ORDER BY'], ['SELECT a + bi|', 'bi', 'BIT_COUNT'], ['SELECT co|', 'co', 'COUNT'], ['SELECT CASE WHEN a THEN b EN|', 'EN', 'END']] as const) {
      const list = await f.completeAt(tab.id, source)
      expect(list.suggestions.filter(s => !keepsTypedWord(s, focus(word))).map(s => labelText(s.label)), source).toContain(label)
    }
    // A prefix of a name accepts; the whole name, quoted or not, keeps what was typed wherever it is listed, but a table's name
    // in another case is another name to BigQuery, so Enter accepts it.
    const prefix = await f.completeAt(tab.id, 'SELECT * FROM te|')
    expect(prefix.suggestions.some(s => keepsTypedWord(s, focus('te')))).toBe(false)
    const upper = await f.completeAt(tab.id, 'SELECT * FROM TEST|')
    expect(keeps(upper, 'test', focus('TEST'))).toBe(false)
    const lower = await f.completeAt(tab.id, 'SELECT * FROM test|')
    expect(keeps(lower, 'test', focus('test', { moved: true }))).toBe(true)
    expect(keeps(upper, 'test_summary', focus('TEST'))).toBe(false)
    const backticked = await f.completeAt(tab.id, 'SELECT * FROM `varia-alpha.sales.test|`')
    expect(keeps(backticked, 'test', focus('`varia-alpha.sales.test'))).toBe(false)
    // Inside backticks the suggestion also steps past the closing backtick, so Enter accepts rather than splitting the path.
    expect(backticked.suggestions.find(s => labelText(s.label) === 'test')?.insertText).toBe('test`')
    expect(keeps(backticked, 'test', focus('test'))).toBe(false)
    // Inside backticks no built-in function is listed either: `id` would become IEEE_DIVIDE().
    const quotedExpression = await f.completeAt(tab.id, 'SELECT `id|`')
    expect(quotedExpression.suggestions.filter(s => s.kind === 1)).toEqual([])
  })

  it('keeps a typed word on Enter when the focused suggestion is only a guess at another word', async () => {
    const f = createFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    const focus = (word: string, state: Partial<SuggestFocus> = {}): SuggestFocus => ({ word, manual: false, moved: false, ...state })
    // Enter accepts only what starts with the word, and a whole keyword or type keeps its spelling over a longer suggestion.
    for (const [source, word, label] of [['SELECT id|', 'id', 'IEEE_DIVIDE'], ['SELECT name|', 'name', 'NORMALIZE'], ['SELECT day|', 'day', 'LAST_DAY'],
      ['SELECT date|', 'date', 'DATE'], ['SELECT timestamp|', 'timestamp', 'TIMESTAMP'], ['SELECT x FROM t ORDER BY cnt|', 'cnt', 'COUNT'],
      ['WITH cte|', 'cte', 'CREATE']] as const) {
      const list = await f.completeAt(tab.id, source)
      const found = list.suggestions.find(s => labelText(s.label) === label)
      expect(found, `${source} lists ${label}`).toBeDefined()
      expect(keepsTypedWord(found!, focus(word)), source).toBe(true)
      expect(keepsTypedWord(found!, focus(word, { moved: true })), source).toBe(false)
      expect(keepsTypedWord(found!, focus(word, { manual: true })), source).toBe(false)
    }
    // A column's type is a type site, where a whole type is listed and keeps its spelling.
    const columnType = await f.completeAt(tab.id, 'CREATE TABLE t (id INT64|')
    expect(keepsTypedWord(columnType.suggestions.find(s => labelText(s.label) === 'INT64')!, focus('INT64'))).toBe(true)
    // A keyword continued by more words, and a prefix of a name or keyword, are accepted.
    const group = await f.completeAt(tab.id, 'SELECT a FROM t GROUP|')
    expect(keepsTypedWord(group.suggestions.find(s => labelText(s.label) === 'GROUP BY')!, focus('GROUP'))).toBe(false)
    const prefix = await f.completeAt(tab.id, 'SELECT COU|')
    expect(keepsTypedWord(prefix.suggestions.find(s => labelText(s.label) === 'COUNT')!, focus('COU'))).toBe(false)
    // A single letter outside a name's place is still taken for a name: `SELECT a, b, c` never becomes COUNT().
    const letter = await f.completeAt(tab.id, 'SELECT a, b, c|')
    expect(keepsTypedWord(letter.suggestions.find(s => labelText(s.label) === 'COUNT')!, focus('c'))).toBe(true)
    // Where only a name can go, or after a dot, a word that spells a keyword is still the start of a name.
    const table = await f.completeAt(tab.id, 'SELECT * FROM sales.or|')
    expect(keepsTypedWord(table.suggestions.find(s => labelText(s.label) === 'orders')!, focus('or'))).toBe(false)
    expect(keepsTypedWord(table.suggestions.find(s => labelText(s.label) === 'orders')!, focus('o', { qualified: true }))).toBe(false)
    // An empty word keeps Enter for a new line, except just after a dot.
    const member = await f.completeAt(tab.id, 'SELECT * FROM sales.|')
    expect(member.suggestions.length).toBeGreaterThan(0)
    expect(keepsTypedWord(member.suggestions[0]!, focus('', { afterDot: true }))).toBe(false)
    expect(keepsTypedWord(member.suggestions[0]!, focus(''))).toBe(true)
  })

  it('does not treat keyword-only clause sites as needing index-building incomplete flags (F9)', async () => {
    const f = createFixture({
      lookup: async requests => ({ ok: true, value: { index: 'building', answers: requests.map(r => ({ state: 'building', path: [...r.path], items: [], truncated: false })) } })
    })
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    // Seed LookupCache.index = 'building' via an object lookup.
    const obj = await f.completeAt(tab.id, 'SELECT * FROM |')
    expect(obj.incomplete).toBe(true)

    // `afterFromTable` does not ask the index, so `building` is false (only `list.items.length > 0` drives exact re-ranking).
    const afterTable = await f.completeAt(tab.id, 'SELECT * FROM sales.orders t|')
    const labels = afterTable.suggestions.map(s => labelText(s.label))
    expect(labels).toContain('TABLESAMPLE')
    expect(labels).not.toContain('TABLE')
  })

  it('extracts validated BigQuery refresh scopes (F10)', () => {
    expect(extractBigQueryRefreshScopes('SELECT * FROM orders', 'varia-alpha', 'sales')).toEqual([
      { project: 'varia-alpha', dataset: 'sales' }
    ])
    expect(extractBigQueryRefreshScopes(
      'SELECT * FROM other_ds.t1; SELECT * FROM `ext-project.ext_ds.t2`; SELECT * FROM `varia-alpha.INFORMATION_SCHEMA.TABLES`; SELECT * FROM `pub-project.pub_ds.',
      'varia-alpha',
      'sales'
    )).toEqual([
      { project: 'varia-alpha', dataset: 'sales' },
      { project: 'varia-alpha', dataset: 'other_ds' },
      { project: 'ext-project', dataset: 'ext_ds' },
      { project: 'pub-project', dataset: 'pub_ds' }
    ])
    expect(extractBigQueryRefreshScopes('', 'varia-alpha')).toEqual([{ project: 'varia-alpha' }])
    // Trailing literals, parameters, system variables, semicolons, comments, subqueries, non-star CTEs, and domain-scoped projects.
    for (const sql of [
      'SELECT * FROM ds_1.t WHERE id = 1',
      'SELECT * FROM ds_1.t LIMIT 10',
      'SELECT * FROM ds_1.t LIMIT 10;',
      "SELECT * FROM ds_1.t WHERE name = 'abc'",
      'SELECT * FROM ds_1.t WHERE id = @p',
      'SELECT * FROM ds_1.t WHERE p = @@project_id',
      'SELECT * FROM ds_1.t -- trailing comment'
    ]) {
      expect(extractBigQueryRefreshScopes(sql, 'varia-alpha'), sql).toEqual([{ project: 'varia-alpha', dataset: 'ds_1' }])
    }
    expect(extractBigQueryRefreshScopes('SELECT * FROM ds_1.t WHERE id IN (SELECT id FROM ds_2.t2)', 'varia-alpha')).toEqual([
      { project: 'varia-alpha', dataset: 'ds_1' },
      { project: 'varia-alpha', dataset: 'ds_2' }
    ])
    expect(extractBigQueryRefreshScopes('WITH c1 AS (SELECT id FROM other_ds.t1) SELECT * FROM c1', 'varia-alpha')).toEqual([
      { project: 'varia-alpha', dataset: 'other_ds' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM `example.com:my-proj.my_ds.my_tbl` LIMIT 10', 'varia-alpha')).toEqual([
      { project: 'example.com:my-proj', dataset: 'my_ds' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM my-project-123456.2024_sales.orders', 'varia-alpha')).toEqual([
      { project: 'my-project-123456', dataset: '2024_sales' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM my-project-123456.2024_sales.', 'varia-alpha')).toEqual([
      { project: 'my-project-123456', dataset: '2024_sales' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM my-project-123456.2024e1.orders', 'varia-alpha')).toEqual([
      { project: 'my-project-123456', dataset: '2024e1' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM my-project-123456.2024e1.', 'varia-alpha')).toEqual([
      { project: 'my-project-123456', dataset: '2024e1' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM gcp-123abc.2024_01.2024_01-2b', 'varia-alpha')).toEqual([
      { project: 'gcp-123abc', dataset: '2024_01' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM gcp-123abc.2024_01.', 'varia-alpha')).toEqual([
      { project: 'gcp-123abc', dataset: '2024_01' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT a-1.5 FROM t', 'varia-alpha')).toEqual([{ project: 'varia-alpha' }])
    expect(extractBigQueryRefreshScopes('SELECT a-1.5e2 FROM t', 'varia-alpha')).toEqual([{ project: 'varia-alpha' }])
    expect(extractBigQueryRefreshScopes('SELECT 10-2.5', 'varia-alpha')).toEqual([{ project: 'varia-alpha' }])
    expect(extractBigQueryRefreshScopes('SELECT * FROM my-proj-1.my_ds.`my-table`', 'varia-alpha')).toEqual([
      { project: 'my-proj-1', dataset: 'my_ds' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM `my-project-123456`.`2024e1`.orders', 'varia-alpha')).toEqual([
      { project: 'my-project-123456', dataset: '2024e1' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM my-proj-1.`2024_sales`.orders', 'varia-alpha')).toEqual([
      { project: 'my-proj-1', dataset: '2024_sales' }
    ])
    expect(extractBigQueryRefreshScopes('SELECT * FROM `example.com:my-proj-1`.2024e1.`orders`', 'varia-alpha')).toEqual([
      { project: 'example.com:my-proj-1', dataset: '2024e1' }
    ])
  })

  it('shows IntelliSense refreshing during refreshCache, deduplicates, and settles cleanly on cancel/close/switch (F10)', async () => {
    const firstRefresh = deferred<boolean>()
    const refreshScopes = vi.fn(async () => firstRefresh.promise)
    const f = createFixture({ refreshScopes })
    const tab1 = f.documents.create('q1.sql', 'SELECT * FROM orders', 'sales', bqConnId)
    const tab2 = f.documents.create('q2.sql', 'SELECT 1', 'sales', bqConnId)

    // Seed cache before refresh.
    await f.completeAt(tab1.id, 'SELECT * FROM |')
    expect(f.languageLookup).toHaveBeenCalledTimes(1)

    const p1 = f.service.refreshCache(tab1.id)
    const p2 = f.service.refreshCache(tab1.id)
    expect(refreshScopes).toHaveBeenCalledTimes(1)
    expect(refreshScopes).toHaveBeenCalledWith(bqConnId, [{ project: 'varia-alpha', dataset: 'sales' }])
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense refreshing')

    // Switching active tab to tab2 keeps tab1 refreshing until settled.
    f.documents.activate(tab2.id)
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense refreshing')
    expect(f.service.availability(tab2.id)?.label).toBe('IntelliSense')

    firstRefresh.resolve(true)
    expect(await p1).toBe(true)
    expect(await p2).toBe(true)
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense')

    // Cache was cleared so next completion re-asks languageLookup.
    await f.completeAt(tab1.id, 'SELECT * FROM |')
    expect(f.languageLookup).toHaveBeenCalledTimes(2)

    // Token cancellation settles false cleanly when it is the only caller.
    const secondRefresh = deferred<boolean>()
    refreshScopes.mockImplementationOnce(async () => secondRefresh.promise)
    const cts = cancellationSource()
    const cancelled = f.service.refreshCache(tab1.id, cts.token)
    cts.cancel()
    expect(await cancelled).toBe(false)
    secondRefresh.resolve(true)
    await Promise.resolve()

    // Concurrent callers sharing a deduplicated refresh: cancelling one caller does not cancel the other or clear refreshing status.
    const sharedRefresh = deferred<boolean>()
    refreshScopes.mockImplementationOnce(async () => sharedRefresh.promise)
    const cts1 = cancellationSource()
    const caller1 = f.service.refreshCache(tab1.id, cts1.token)
    const caller2 = f.service.refreshCache(tab1.id)
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense refreshing')
    cts1.cancel()
    expect(await caller1).toBe(false)
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense refreshing')
    sharedRefresh.resolve(true)
    expect(await caller2).toBe(true)
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense')

    // Closing a tab mid-refresh cancels cleanly without throwing.
    const thirdRefresh = deferred<boolean>()
    refreshScopes.mockImplementationOnce(async () => thirdRefresh.promise)
    const onClose = f.service.refreshCache(tab1.id)
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense refreshing')
    await f.documents.close(tab1.id)
    expect(await onClose).toBe(false)
    thirdRefresh.resolve(true)
  })

  it('ignores stale languageLookup failures after a tab switches connections', async () => {
    const firstLookup = deferred<ApiResult<LanguageLookupResult>>()
    const secondLookup = deferred<ApiResult<LanguageLookupResult>>()
    let call = 0
    const f = createFixture({
      lookup: async () => (++call === 1 ? firstLookup.promise : secondLookup.promise)
    })
    f.connections.add(
      { id: bqConnId2, providerId: 'bigquery', generation: 1, server: 'varia-beta', database: 'census', serverVersion: 'BigQuery' },
      { provider: 'bigquery', project: 'varia-beta', dataset: 'census', authentication: 'gcloud' }
    )
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)

    const staleCompletion = f.completeAt(tab.id, 'SELECT * FROM |')
    f.documents.update(tab.id, { connectionId: bqConnId2, database: 'census' })
    expect(f.service.availability(tab.id)?.label).toBe('IntelliSense')

    firstLookup.resolve({ ok: false, code: 'TIMEOUT', error: 'conn1 exploded' })
    await staleCompletion
    expect(f.service.availability(tab.id)?.label).toBe('IntelliSense')
    expect(f.service.getSnapshot().errors.get(tab.id)).toBeUndefined()

    const freshCompletion = f.completeAt(tab.id, 'SELECT * FROM |')
    secondLookup.resolve({ ok: true, value: { index: 'ready', answers: [{ state: 'ready', path: ['varia-beta', 'census'], truncated: false, items: [] }] } })
    await freshCompletion
    expect(f.service.availability(tab.id)?.label).toBe('IntelliSense')
  })

  it('clears only the affected connection LookupCache at 0 ms on ObjectSearchService build, refresh and DDL stale updates (F11)', async () => {
    const f = createFixture({ withSearch: true })
    f.connections.add(
      { id: bqConnId2, providerId: 'bigquery', generation: 1, server: 'varia-beta', database: 'census', serverVersion: 'BigQuery' },
      { provider: 'bigquery', project: 'varia-beta', dataset: 'census', authentication: 'gcloud' }
    )
    const tab1 = f.documents.create('q1.sql', '', 'sales', bqConnId)
    const tab2 = f.documents.create('q2.sql', '', 'census', bqConnId2)

    const build1 = deferred<ApiResult<ObjectIndexResult>>()
    f.explorerIndex.mockImplementationOnce(async () => build1.promise)

    // Start a build on conn1: Snapshot.indexes moves to 'building' at 0 ms.
    f.objectSearch!.build(bqConnId)
    expect(f.service.getSnapshot().indexes.get(`${bqConnId}:1`)).toBe('building')
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense indexing')

    // Seed caches on both connections before completing conn1's build.
    await f.completeAt(tab1.id, 'SELECT * FROM |')
    await f.completeAt(tab2.id, 'SELECT * FROM |')
    const callsBeforeFinish = f.languageLookup.mock.calls.length

    // Progress ticks with the same requestId do not trigger spurious invalidations.
    f.emitProgress({ requestId: 'req-1', done: 1, total: 2, objects: 3, phase: 'details' })
    await f.completeAt(tab2.id, 'SELECT * FROM |')
    expect(f.languageLookup).toHaveBeenCalledTimes(callsBeforeFinish)

    // Completing conn1's build clears conn1's LookupCache at 0 ms (and NOT conn2's), and sets index to 'ready'.
    build1.resolve({ ok: true, value: { elapsedMs: 1, status: makeStatus() } })
    await vi.waitFor(() => expect(f.service.getSnapshot().indexes.get(`${bqConnId}:1`)).toBe('ready'))
    expect(f.service.availability(tab1.id)?.label).toBe('IntelliSense')

    // Conn2 still hits cache (0 new IPCs); conn1 re-asks languageLookup immediately (1 new IPC).
    await f.completeAt(tab2.id, 'SELECT * FROM |')
    expect(f.languageLookup).toHaveBeenCalledTimes(callsBeforeFinish)
    await f.completeAt(tab1.id, 'SELECT * FROM |')
    expect(f.languageLookup).toHaveBeenCalledTimes(callsBeforeFinish + 1)

    // DDL-stale event triggers stale refresh and invalidates conn1's LookupCache again upon completion.
    const staleBuild = deferred<ApiResult<ObjectIndexResult>>()
    f.explorerIndex.mockImplementationOnce(async () => staleBuild.promise)
    f.events.emit({ type: 'query.finished', tabId: tab1.id, queryId: 'query-1', summary: { indexStale: 1 } as never })
    expect(f.service.getSnapshot().indexes.get(`${bqConnId}:1`)).toBe('building')
    staleBuild.resolve({ ok: true, value: { elapsedMs: 1, status: makeStatus({ staleMark: 1, objects: 5 }) } })
    await vi.waitFor(() => expect(f.service.getSnapshot().indexes.get(`${bqConnId}:1`)).toBe('ready'))
    await f.completeAt(tab1.id, 'SELECT * FROM |')
    expect(f.languageLookup).toHaveBeenCalledTimes(callsBeforeFinish + 2)

    // Disposing IndexCompletionService unsubscribes from ObjectSearchService cleanly.
    f.service.dispose()
    const callsAfterDispose = f.languageLookup.mock.calls.length
    f.objectSearch!.build(bqConnId)
    expect(f.languageLookup).toHaveBeenCalledTimes(callsAfterDispose)
  })

  it('surfaces explorer.index failures on both initial build and scoped refresh while keeping cancel/disconnect silent', async () => {
    const f = createFixture({ withSearch: true })
    const tab = f.documents.create('q1.sql', 'SELECT * FROM orders', 'sales', bqConnId)

    // 1. Initial build fails during Ctrl+Shift+R: refreshCache rejects with real index error & availability shows IntelliSense unavailable.
    f.explorerIndex.mockResolvedValueOnce({ ok: false, code: 'TIMEOUT', error: 'BigQuery metadata timed out.' })
    await expect(f.service.refreshCache(tab.id)).rejects.toThrow('BigQuery metadata timed out.')
    expect(f.service.availability(tab.id)).toEqual({ label: 'IntelliSense unavailable', detail: 'BigQuery metadata timed out.' })

    // 2. Subsequent build succeeds: clears error back to IntelliSense.
    f.explorerIndex.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, status: makeStatus() } })
    expect(await f.service.refreshCache(tab.id)).toBe(true)
    expect(f.service.availability(tab.id)?.label).toBe('IntelliSense')

    // 3. Scoped refresh on ready index fails: refreshCache rejects with scoped error & availability shows IntelliSense unavailable.
    f.explorerIndex.mockResolvedValueOnce({ ok: false, code: 'TIMEOUT', error: 'Dataset refresh timed out.' })
    await expect(f.service.refreshCache(tab.id)).rejects.toThrow('Dataset refresh timed out.')
    expect(f.service.availability(tab.id)).toEqual({ label: 'IntelliSense unavailable', detail: 'Dataset refresh timed out.' })

    // 4. Token-backed refresh rejects if not cancelled, and settles false if token cancelled before failure.
    const errScope = deferred<ApiResult<ObjectIndexResult>>()
    f.explorerIndex.mockImplementationOnce(async () => errScope.promise)
    const activeToken = cancellationSource()
    const failingWithToken = f.service.refreshCache(tab.id, activeToken.token)
    errScope.resolve({ ok: false, code: 'PERMISSION_DENIED', error: 'Access denied.' })
    await expect(failingWithToken).rejects.toThrow('Access denied.')

    // Recover before testing deliberate cancellation / stopBuild / disconnect.
    f.explorerIndex.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, status: makeStatus() } })
    expect(await f.service.refreshCache(tab.id)).toBe(true)
    expect(f.service.availability(tab.id)?.label).toBe('IntelliSense')

    // 5. Deliberate stopBuild (CANCELLED) settles false cleanly without throwing or marking unavailable.
    const stopped = deferred<ApiResult<ObjectIndexResult>>()
    f.explorerIndex.mockImplementationOnce(async () => stopped.promise)
    const stopPromise = f.service.refreshCache(tab.id)
    f.objectSearch!.stopBuild(bqConnId)
    stopped.resolve({ ok: false, code: 'CANCELLED', error: 'Canceled' })
    expect(await stopPromise).toBe(false)
    expect(f.service.availability(tab.id)?.label).toBe('IntelliSense')

    // 6. Disconnect mid-refresh settles false cleanly without throwing.
    const disconnected = deferred<ApiResult<ObjectIndexResult>>()
    f.explorerIndex.mockImplementationOnce(async () => disconnected.promise)
    const disconnectPromise = f.service.refreshCache(tab.id)
    f.connections.remove(bqConnId)
    expect(await disconnectPromise).toBe(false)
    disconnected.resolve({ ok: false, code: 'CONNECTION_LOST', error: 'Disconnected' })
  })

  it('clears stale refresh errors on Search Objects rebuild while preserving languageLookup errors until lookup succeeds', async () => {
    const f = createFixture({ withSearch: true })
    const tabRefresh = f.documents.create('q1.sql', 'SELECT * FROM orders', 'sales', bqConnId)
    const tabLookup = f.documents.create('q2.sql', 'SELECT * FROM orders', 'sales', bqConnId)

    // 1. Seed a ready index, then fail Ctrl+Shift+R (scoped refresh timeout) on tabRefresh.
    f.explorerIndex.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, status: makeStatus() } })
    expect(await f.service.refreshCache(tabRefresh.id)).toBe(true)
    f.explorerIndex.mockResolvedValueOnce({ ok: false, code: 'TIMEOUT', error: 'Dataset refresh timed out.' })
    await expect(f.service.refreshCache(tabRefresh.id)).rejects.toThrow('Dataset refresh timed out.')
    expect(f.service.availability(tabRefresh.id)).toEqual({ label: 'IntelliSense unavailable', detail: 'Dataset refresh timed out.' })

    // Switching tabs must not drop the refresh error before recovery.
    f.documents.activate(tabLookup.id)
    expect(f.service.availability(tabRefresh.id)).toEqual({ label: 'IntelliSense unavailable', detail: 'Dataset refresh timed out.' })

    // Also record a languageLookup-sourced error on tabLookup.
    f.languageLookup.mockResolvedValueOnce({ ok: false, code: 'TIMEOUT', error: 'Lookup IPC timed out.' })
    await f.completeAt(tabLookup.id, 'SELECT * FROM |')
    expect(f.service.availability(tabLookup.id)).toEqual({ label: 'IntelliSense unavailable', detail: 'Lookup IPC timed out.' })

    // 2. Subsequent Search Objects full rebuild starts and succeeds: tabRefresh flips to indexing -> IntelliSense immediately,
    // while tabLookup's languageLookup-sourced error remains until languageLookup succeeds.
    const rebuild = deferred<ApiResult<ObjectIndexResult>>()
    f.explorerIndex.mockImplementationOnce(async () => rebuild.promise)
    f.objectSearch!.build(bqConnId)
    expect(f.service.availability(tabRefresh.id)?.label).toBe('IntelliSense indexing')
    expect(f.service.availability(tabLookup.id)).toEqual({ label: 'IntelliSense unavailable', detail: 'Lookup IPC timed out.' })

    rebuild.resolve({ ok: true, value: { elapsedMs: 1, status: makeStatus({ builtAt: '2026-11-27T01:00:00Z' }) } })
    await vi.waitFor(() => expect(f.service.getSnapshot().indexes.get(`${bqConnId}:1`)).toBe('ready'))
    expect(f.service.availability(tabRefresh.id)?.label).toBe('IntelliSense')
    expect(f.service.availability(tabLookup.id)).toEqual({ label: 'IntelliSense unavailable', detail: 'Lookup IPC timed out.' })

    // Initial-build Ctrl+Shift+R failure also clears cleanly on subsequent Search Objects rebuild.
    const failedInitial = deferred<ApiResult<ObjectIndexResult>>()
    // Simulate a fresh connection whose index has no ready state yet.
    f.connections.add(
      { id: bqConnId2, providerId: 'bigquery', generation: 1, server: 'varia-beta', database: 'census', serverVersion: 'BigQuery' },
      { provider: 'bigquery', project: 'varia-beta', dataset: 'census', authentication: 'gcloud' }
    )
    const tabInitial = f.documents.create('q3.sql', 'SELECT * FROM pop', 'census', bqConnId2)
    f.explorerIndex.mockImplementationOnce(async () => failedInitial.promise)
    const initialRefresh = f.service.refreshCache(tabInitial.id)
    failedInitial.resolve({ ok: false, code: 'TIMEOUT', error: 'Initial build timed out.' })
    await expect(initialRefresh).rejects.toThrow('Initial build timed out.')
    expect(f.service.availability(tabInitial.id)).toEqual({ label: 'IntelliSense unavailable', detail: 'Initial build timed out.' })

    const recoveryBuild = deferred<ApiResult<ObjectIndexResult>>()
    f.explorerIndex.mockImplementationOnce(async () => recoveryBuild.promise)
    f.objectSearch!.build(bqConnId2)
    expect(f.service.availability(tabInitial.id)?.label).toBe('IntelliSense indexing')
    recoveryBuild.resolve({ ok: true, value: { elapsedMs: 1, status: makeStatus({ builtAt: '2026-11-27T02:00:00Z' }) } })
    await vi.waitFor(() => expect(f.service.getSnapshot().indexes.get(`${bqConnId2}:1`)).toBe('ready'))
    expect(f.service.availability(tabInitial.id)?.label).toBe('IntelliSense')

    // Next successful languageLookup clears tabLookup's lookup-sourced error.
    await f.completeAt(tabLookup.id, 'SELECT * FROM |')
    expect(f.service.availability(tabLookup.id)?.label).toBe('IntelliSense')
  })

  it('formats PR #738 project tiers and preserves Billing -> Starred -> Recent -> Discovered ordering in Monaco', async () => {
    expect(formatBigQueryProjectDetail({ name: 'p', kind: 'bqProject', tier: 'billing' })).toBe('Billing')
    expect(formatBigQueryProjectDetail({ name: 'p', kind: 'bqProject', tier: 'starred' })).toBe('★ Starred')
    expect(formatBigQueryProjectDetail({ name: 'p', kind: 'bqProject', tier: 'discovered', recent: true })).toBe('Recent')
    expect(formatBigQueryProjectDetail({ name: 'p', kind: 'bqProject', tier: 'discovered' })).toBe('Discovered')
    expect(formatBigQueryProjectDetail({ name: 'p', kind: 'bqProject', tier: 'discovered', namesOnly: true })).toBe('Discovered · Names only · memory cap')
    expect(formatBigQueryProjectDetail({ name: 'p', kind: 'bqProject', tier: 'discovered', indexing: true })).toBe('Discovered · Wave 3 indexing…')

    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer => {
            if (req.path.length === 0) {
              return {
                state: 'ready',
                path: [],
                truncated: false,
                items: [
                  { name: 'varia-alpha', kind: 'bqProject', tier: 'billing' },
                  { name: 'zzz-starred-dw', kind: 'bqProject', tier: 'starred' },
                  { name: 'mmm-recent-proj', kind: 'bqProject', tier: 'discovered', recent: true },
                  { name: 'aaa-discovered-cap', kind: 'bqProject', tier: 'discovered', namesOnly: true, detail: 'names' },
                  { name: 'aab-discovered-wave3', kind: 'bqProject', tier: 'discovered', indexing: true }
                ]
              }
            }
            return { state: 'ready', path: [...req.path], truncated: false, items: [] }
          })
        }
      })
    })
    const tab = f.documents.create('tiers.sql', '', '', bqConnId)
    const list = await f.completeAt(tab.id, 'SELECT * FROM |')
    const projectItems = list.suggestions
      .filter(s => ['varia-alpha', 'zzz-starred-dw', 'mmm-recent-proj', 'aaa-discovered-cap', 'aab-discovered-wave3'].includes(labelText(s.label)))
      .sort((a, b) => (a.sortText ?? '').localeCompare(b.sortText ?? ''))
    expect(projectItems.map(item => labelText(item.label))).toEqual([
      'varia-alpha', 'zzz-starred-dw', 'mmm-recent-proj', 'aaa-discovered-cap', 'aab-discovered-wave3'
    ])
    expect(projectItems.map(item => (item.label as Monaco.languages.CompletionItemLabel).description)).toEqual([
      'Billing', '★ Starred', 'Recent', 'Discovered · Names only · memory cap', 'Discovered · Wave 3 indexing…'
    ])
  })

  it('batches cross-project fuzzy table jump on FROM <2+ chars>, formats compact vs backticked paths, and caches growing prefixes', async () => {
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer => {
            if (req.mode === 'jump') {
              return {
                state: 'ready',
                path: [],
                truncated: false,
                items: [
                  { name: 'daily_revenue', kind: 'bqTable', tier: 'billing', project: 'varia-alpha', dataset: 'finance' },
                  { name: 'daily_revenue_v2', kind: 'bqTable', tier: 'starred', project: 'dw-shared', dataset: 'gold' },
                  { name: 'daily_rev_raw', kind: 'bqTable', tier: 'discovered', namesOnly: true, project: 'org-raw-09', dataset: 'landing' }
                ]
              }
            }
            return { state: 'ready', path: [...req.path], truncated: false, items: [] }
          })
        }
      })
    })
    // Tab with <no default dataset> (empty database string).
    const tab = f.documents.create('jump.sql', '', '', bqConnId)
    const first = await f.completeAt(tab.id, 'SELECT * FROM daily_rev|')
    // Batched into the exact same single languageLookup IPC call!
    expect(f.languageLookup).toHaveBeenCalledTimes(1)
    expect(f.languageLookup.mock.calls[0][0].requests.some(r => r.mode === 'jump' && r.prefix === 'daily_rev')).toBe(true)

    const order = monacoOrder(first.suggestions, 'daily_rev')
    expect(order.slice(0, 3)).toEqual(['daily_revenue', 'daily_revenue_v2', 'daily_rev_raw'])
    const billingHit = first.suggestions.find(s => labelText(s.label) === 'daily_revenue')!
    const starredHit = first.suggestions.find(s => labelText(s.label) === 'daily_revenue_v2')!
    const discHit = first.suggestions.find(s => labelText(s.label) === 'daily_rev_raw')!
    expect(billingHit.insertText).toBe('finance.daily_revenue')
    expect((billingHit.label as Monaco.languages.CompletionItemLabel).description).toBe('finance · Table')
    expect(starredHit.insertText).toBe('`dw-shared.gold.daily_revenue_v2`')
    expect((starredHit.label as Monaco.languages.CompletionItemLabel).description).toBe('dw-shared.gold · ★ Starred · Table')
    expect(discHit.insertText).toBe('`org-raw-09.landing.daily_rev_raw`')
    expect((discHit.label as Monaco.languages.CompletionItemLabel).description).toBe('org-raw-09.landing · Names only · Table')

    // Growing prefix `daily_revenue` hits jump cache in RAM with 0 extra IPC calls!
    const second = await f.completeAt(tab.id, 'SELECT * FROM daily_revenue|')
    expect(f.languageLookup).toHaveBeenCalledTimes(1)
    expect(second.suggestions.map(s => labelText(s.label))).toContain('daily_revenue')
    expect(second.suggestions.map(s => labelText(s.label))).toContain('daily_revenue_v2')
    expect(second.suggestions.map(s => labelText(s.label))).not.toContain('daily_rev_raw')
  })

  it('auto-hydrates namesOnly / Wave-3-pending tables on SELECT p.| when enabled and completes columns immediately', async () => {
    let hydrated = false
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer => {
            if (req.path.join('.') === 'discovered-proj.web.sessions') {
              return hydrated
                ? {
                    state: 'partial',
                    path: ['discovered-proj', 'web', 'sessions'],
                    truncated: false,
                    object: { name: 'sessions', kind: 'bqTable', detailed: true },
                    items: [
                      { name: 'session_id', kind: 'bqColumn', type: 'STRING', nullable: false },
                      { name: 'started_at', kind: 'bqColumn', type: 'TIMESTAMP', nullable: true }
                    ]
                  }
                : {
                    state: 'partial',
                    path: ['discovered-proj', 'web', 'sessions'],
                    truncated: false,
                    object: { name: 'sessions', kind: 'bqTable', detailed: false },
                    items: []
                  }
            }
            return { state: 'ready', path: [...req.path], truncated: false, items: [] }
          })
        }
      }),
      hydrate: async params => {
        hydrated = true
        return {
          ok: true,
          value: { outcomes: params.targets.map(t => ({ project: t.project, dataset: t.dataset, name: t.name, status: 'hydrated' as const })) }
        }
      },
      jitHydrateEnabled: () => true
    })

    const tab = f.documents.create('jit.sql', '', 'sales', bqConnId)
    const list = await f.completeAt(tab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p')
    expect(f.languageHydrate).toHaveBeenCalledTimes(1)
    expect(f.languageHydrate).toHaveBeenCalledWith({
      connectionId: bqConnId,
      targets: [{ project: 'discovered-proj', dataset: 'web', name: 'sessions', allowExternal: false }]
    })
    expect(list.suggestions.map(s => labelText(s.label))).toEqual(['session_id', 'started_at'])
  })

  it('shows actionable Fetch schema (free) and ★ Star project prompts in completion and hover for unstarred external projects', async () => {
    let externalHydrated = false
    const starProject = vi.fn(async () => true)
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer => {
            if (req.path.join('.') === 'bigquery-public-data.samples.shakespeare') {
              return externalHydrated
                ? {
                    state: 'partial',
                    path: ['bigquery-public-data', 'samples', 'shakespeare'],
                    truncated: false,
                    object: { name: 'shakespeare', kind: 'bqTable', detailed: true },
                    items: [{ name: 'word', kind: 'bqColumn', type: 'STRING', nullable: false }]
                  }
                : { state: 'absent', path: ['bigquery-public-data', 'samples', 'shakespeare'], truncated: false, items: [] }
            }
            return { state: 'ready', path: [...req.path], truncated: false, items: [] }
          })
        }
      }),
      hydrate: async params => {
        externalHydrated = true
        return {
          ok: true,
          value: { outcomes: params.targets.map(t => ({ project: t.project, dataset: t.dataset, name: t.name, status: 'hydrated' as const })) }
        }
      },
      jitHydrateEnabled: () => true,
      starProject
    })

    const tab = f.documents.create('public.sql', '', 'sales', bqConnId)
    // Auto-hydration MUST NOT fire automatically for unstarred external projects.
    const list = await f.completeAt(tab.id, 'SELECT s.| FROM `bigquery-public-data.samples.shakespeare` s')
    expect(f.languageHydrate).not.toHaveBeenCalled()
    expect(list.suggestions.map(s => labelText(s.label))).toEqual(['Fetch schema (free)', '★ Star bigquery-public-data'])
    expect(list.suggestions[0].command?.id).toBe(hydrateTableCommandId)
    expect(list.suggestions[1].command?.id).toBe(starProjectCommandId)

    // Hover on unstarred external table separates untrusted metadata from strictly allowlisted action links.
    const hover = await f.hoverAt(tab.id, 'SELECT * FROM `bigquery-public-data.samples.shake|speare` s')
    expect(hover).toBeTruthy()
    expect(hover!.contents).toHaveLength(2)
    expect(hover!.contents[0]).toMatchObject({ isTrusted: false, supportHtml: false })
    expect(hover!.contents[1]).toMatchObject({ isTrusted: { enabledCommands: [hydrateTableCommandId, starProjectCommandId] }, supportHtml: false })
    expect((hover!.contents[1] as { value: string }).value).toContain('Fetch schema (free)')
    expect((hover!.contents[1] as { value: string }).value).toContain('★ Star bigquery-public-data')

    // One-click Fetch schema (free) command hydrates with allowExternal: true and re-triggers suggest.
    const hydrateCmd = f.registeredCommands.get(hydrateTableCommandId)!
    hydrateCmd(undefined, bqConnId, 'bigquery-public-data', 'samples', 'shakespeare')
    await vi.waitFor(() => expect(f.languageHydrate).toHaveBeenCalledTimes(1))
    expect(f.languageHydrate).toHaveBeenCalledWith({
      connectionId: bqConnId,
      targets: [{ project: 'bigquery-public-data', dataset: 'samples', name: 'shakespeare', allowExternal: true }]
    })
    await vi.waitFor(() => expect(f.triggerCalls).toContain('editor.action.triggerSuggest'))
    const afterHydrate = await f.completeAt(tab.id, 'SELECT s.| FROM `bigquery-public-data.samples.shakespeare` s')
    expect(afterHydrate.suggestions.map(s => labelText(s.label))).toEqual(['word'])

    // One-click ★ Star command invokes starProject wired to BigQueryStarredService.
    const starCmd = f.registeredCommands.get(starProjectCommandId)!
    starCmd(undefined, bqConnId, 'bigquery-public-data')
    await vi.waitFor(() => expect(starProject).toHaveBeenCalledWith(bqConnId, 'bigquery-public-data'))
  })

  it('respects jitHydrateEnabled: false by offering manual Fetch schema (free) without auto-hydrating', async () => {
    const hydrate = vi.fn(async () => ({ ok: true as const, value: { outcomes: [] } }))
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer =>
            req.path.join('.') === 'discovered-proj.web.sessions'
              ? { state: 'partial', path: ['discovered-proj', 'web', 'sessions'], truncated: false, object: { name: 'sessions', kind: 'bqTable', detailed: false }, items: [] }
              : { state: 'ready', path: [...req.path], truncated: false, items: [] }
          )
        }
      }),
      hydrate,
      jitHydrateEnabled: () => false
    })
    const tab = f.documents.create('manual.sql', '', 'sales', bqConnId)
    const list = await f.completeAt(tab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p')
    expect(hydrate).not.toHaveBeenCalled()
    expect(list.suggestions.map(s => labelText(s.label))).toEqual(['Fetch schema (free)', '★ Star discovered-proj'])
  })

  it('preserves typed text on action items and never hijacks expression keywords when joining an external table (#1)', async () => {
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer => {
            if (req.path.join('.') === 'varia-alpha.sales.orders') {
              return {
                state: 'ready',
                path: [...req.path],
                truncated: false,
                object: { name: 'orders', kind: 'bqTable', detailed: true },
                items: [{ name: 'amount', kind: 'bqColumn', type: 'NUMERIC' }]
              }
            }
            if (req.path.join('.') === 'bigquery-public-data.samples.shakespeare') {
              return { state: 'absent', path: [...req.path], truncated: false, items: [] }
            }
            return { state: 'ready', path: [...req.path], truncated: false, items: [] }
          })
        }
      })
    })
    const tab = f.documents.create('expr.sql', '', 'sales', bqConnId)

    // 1. Typing `SELECT s.wo|` keeps Fetch schema visible on empty member site AND preserves `wo` in insertText.
    const memberTyped = await f.completeAt(tab.id, 'SELECT s.wo| FROM `bigquery-public-data.samples.shakespeare` s')
    expect(memberTyped.suggestions.map(s => labelText(s.label))).toEqual(['Fetch schema (free)', '★ Star bigquery-public-data'])
    expect(memberTyped.suggestions[0].insertText).toBe('wo')
    expect(memberTyped.suggestions[1].insertText).toBe('wo')

    // 2. Typing `SELECT MAX|` in an expression site with a joined external table MUST NOT emit Fetch schema or hijack MAX.
    const exprTyped = await f.completeAt(tab.id, 'SELECT MAX| FROM `varia-alpha.sales.orders` o JOIN `bigquery-public-data.samples.shakespeare` s ON 1=1')
    expect(exprTyped.suggestions.map(s => labelText(s.label))).not.toContain('Fetch schema (free)')
    expect(exprTyped.suggestions.map(s => labelText(s.label))).not.toContain('★ Star bigquery-public-data')
    expect(monacoOrder(exprTyped.suggestions, 'MAX')[0]).toBe('MAX')

    // 3. Empty-prefix `SELECT |` sorts action items AFTER real columns/keywords with literal filterText.
    const exprEmpty = await f.completeAt(tab.id, 'SELECT | FROM `varia-alpha.sales.orders` o JOIN `bigquery-public-data.samples.shakespeare` s ON 1=1')
    const fetchItem = exprEmpty.suggestions.find(s => labelText(s.label) === 'Fetch schema (free)')!
    const colItem = exprEmpty.suggestions.find(s => labelText(s.label) === 'amount' || labelText(s.label) === 'o.amount')!
    const kwItem = exprEmpty.suggestions.find(s => labelText(s.label) === 'MAX')!
    expect(fetchItem).toBeTruthy()
    expect(colItem).toBeTruthy()
    expect(kwItem).toBeTruthy()
    expect(fetchItem.filterText).toBe('Fetch schema (free)')
    expect((fetchItem.sortText ?? '').localeCompare(colItem.sortText ?? '')).toBeGreaterThan(0)
    expect((fetchItem.sortText ?? '').localeCompare(kwItem.sortText ?? '')).toBeGreaterThan(0)
  })

  it('invalidates LookupCache and coalesces in-flight auto-hydration even when rapid typing cancels the first completion (#2)', async () => {
    let hydrated = false
    const gate = deferred<ApiResult<LanguageHydrateResult>>()
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer => {
            if (req.path.join('.') === 'discovered-proj.web.sessions') {
              return hydrated
                ? {
                    state: 'partial',
                    path: ['discovered-proj', 'web', 'sessions'],
                    truncated: false,
                    object: { name: 'sessions', kind: 'bqTable', detailed: true },
                    items: [{ name: 'amount', kind: 'bqColumn', type: 'NUMERIC' }, { name: 'account_id', kind: 'bqColumn', type: 'STRING' }]
                  }
                : { state: 'partial', path: ['discovered-proj', 'web', 'sessions'], truncated: false, object: { name: 'sessions', kind: 'bqTable', detailed: false }, items: [] }
            }
            return { state: 'ready', path: [...req.path], truncated: false, items: [] }
          })
        }
      }),
      hydrate: async () => gate.promise,
      jitHydrateEnabled: () => true
    })
    const tab = f.documents.create('rapid.sql', '', 'sales', bqConnId)

    // Completion #1 starts auto-hydration, then gets cancelled by rapid typing.
    const cts1 = cancellationSource()
    const first = f.completeAt(tab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p', cts1.token)
    await vi.waitFor(() => expect(f.languageHydrate).toHaveBeenCalledTimes(1))
    cts1.cancel()

    // Completion #2 fires while hydrate #1 is still in flight — coalesces onto the same in-flight hydrate (no 2nd hydrate IPC!).
    const second = f.completeAt(tab.id, 'SELECT p.a| FROM `discovered-proj.web.sessions` p')
    hydrated = true
    gate.resolve({ ok: true, value: { outcomes: [{ project: 'discovered-proj', dataset: 'web', name: 'sessions', status: 'hydrated' }] } })

    expect((await first).suggestions).toEqual([])
    const secondRes = await second
    expect(f.languageHydrate).toHaveBeenCalledTimes(1)
    expect(secondRes.suggestions.map(s => labelText(s.label))).toEqual(['amount', 'account_id'])
  })

  it('trims backticked cross-project jump prefixes and skips whitespace-only short prefixes (#3)', async () => {
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer => {
            if (req.mode === 'jump') {
              return {
                state: 'ready',
                path: [],
                truncated: false,
                items: [{ name: 'daily_revenue', kind: 'bqTable', tier: 'billing', project: 'varia-alpha', dataset: 'finance' }]
              }
            }
            return { state: 'ready', path: [...req.path], truncated: false, items: [] }
          })
        }
      })
    })
    const tab = f.documents.create('trim.sql', '', '', bqConnId)

    // Auto-closed backticked ` a|` has trimmed length 1 (< minPrefixChars 2): must NOT send a jump request.
    await f.completeAt(tab.id, 'SELECT * FROM ` a|`')
    expect(f.languageLookup.mock.calls.flatMap(call => call[0].requests).some(r => r.mode === 'jump')).toBe(false)

    // Auto-closed backticked ` daily_rev |` trims to `daily_rev` before sending jump request.
    const res = await f.completeAt(tab.id, 'SELECT * FROM ` daily_rev |`')
    const jumpReq = f.languageLookup.mock.calls.flatMap(call => call[0].requests).find(r => r.mode === 'jump')
    expect(jumpReq?.prefix).toBe('daily_rev')
    expect(res.suggestions.map(s => labelText(s.label))).toContain('daily_revenue')
  })

  it('awaits a consumed batchedJump slot across overlapping completions instead of dropping jump hits (#7)', async () => {
    const firstLookupGate = deferred<ApiResult<LanguageLookupResult>>()
    const secondLookupGate = deferred<ApiResult<LanguageLookupResult>>()
    let callNum = 0
    const f = createFixture({
      lookup: async requests => {
        callNum++
        if (callNum === 1) {
          const res = await firstLookupGate.promise
          return res
        }
        return {
          ok: true,
          value: {
            index: 'ready',
            answers: requests.map((req): LanguageLookupAnswer => req.mode === 'jump'
              ? { state: 'ready', path: [], truncated: false, items: [{ name: 'daily_orders', kind: 'bqTable', tier: 'starred', project: 'dw-shared', dataset: 'gold' }] }
              : { state: 'ready', path: [...req.path], truncated: false, items: [] })
          }
        }
      }
    })
    const tab = f.documents.create('race.sql', '', '', bqConnId)
    const p1 = f.completeAt(tab.id, 'SELECT * FROM da|')
    await vi.waitFor(() => expect(f.languageLookup).toHaveBeenCalledTimes(1))
    // Second completion runs while first is still in flight; its jump slot gets resolved cleanly via the deferred promise.
    const p2 = f.completeAt(tab.id, 'SELECT * FROM dai|')
    firstLookupGate.resolve({
      ok: true,
      value: {
        index: 'ready',
        answers: f.languageLookup.mock.calls[0][0].requests.map((req): LanguageLookupAnswer => req.mode === 'jump'
          ? { state: 'ready', path: [], truncated: false, items: [{ name: 'daily_orders', kind: 'bqTable', tier: 'starred', project: 'dw-shared', dataset: 'gold' }] }
          : { state: 'ready', path: [...req.path], truncated: false, items: [] })
      }
    })
    secondLookupGate.resolve({ ok: true, value: { index: 'ready', answers: [] } })
    await p1
    const r2 = await p2
    expect(r2.suggestions.map(s => labelText(s.label))).toContain('daily_orders')
  })

  it('keeps external Fetch schema / ★ Star prompts across repeated keystrokes and hover after hydrate returns external (#8)', async () => {
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer =>
            req.path.join('.') === 'bigquery-public-data.samples.second_table'
              ? { state: 'partial', path: [...req.path], truncated: false, items: [] }
              : { state: 'ready', path: [...req.path], truncated: false, items: [] }
          )
        }
      }),
      hydrate: async params => ({
        ok: true,
        value: { outcomes: params.targets.map(t => ({ project: t.project, dataset: t.dataset, name: t.name, status: 'external' as const })) }
      }),
      jitHydrateEnabled: () => true
    })
    const tab = f.documents.create('ext2.sql', '', 'sales', bqConnId)

    const first = await f.completeAt(tab.id, 'SELECT s.| FROM `bigquery-public-data.samples.second_table` s')
    expect(f.languageHydrate).toHaveBeenCalledTimes(1)
    expect(first.suggestions.map(s => labelText(s.label))).toEqual(['Fetch schema (free)', '★ Star bigquery-public-data'])

    // Second keystroke must NOT re-call languageHydrate and MUST still show Fetch schema / ★ Star.
    const second = await f.completeAt(tab.id, 'SELECT s.w| FROM `bigquery-public-data.samples.second_table` s')
    expect(f.languageHydrate).toHaveBeenCalledTimes(1)
    expect(second.suggestions.map(s => labelText(s.label))).toEqual(['Fetch schema (free)', '★ Star bigquery-public-data'])

    // Hover also recognises the cached external status and shows the actionable card.
    const hover = await f.hoverAt(tab.id, 'SELECT * FROM `bigquery-public-data.samples.sec|ond_table` s')
    expect(hover).toBeTruthy()
    expect((hover!.contents[1] as { value: string }).value).toContain('Fetch schema (free)')
  })

  it('bounds hydrateAttempted per connection to maxNegativeEntries so long sessions never leak memory (#9)', async () => {
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer =>
            req.path.length === 3
              ? { state: 'partial', path: [...req.path], truncated: false, object: { name: req.path[2], kind: 'bqTable', detailed: false }, items: [] }
              : { state: 'ready', path: [...req.path], truncated: false, items: [] }
          )
        }
      }),
      hydrate: async params => ({
        ok: true,
        value: { outcomes: params.targets.map(t => ({ project: t.project, dataset: t.dataset, name: t.name, status: 'notFound' as const, code: 'NOT_FOUND' })) }
      }),
      jitHydrateEnabled: () => true
    })
    const tab = f.documents.create('cap.sql', '', 'sales', bqConnId)
    const cap = languageHydrateLimits.maxNegativeEntries

    await f.completeAt(tab.id, 'SELECT t.| FROM `discovered-proj.ds.tbl_0` t')
    // Repeated lookup of tbl_0 is suppressed while within cap.
    await f.completeAt(tab.id, 'SELECT t.| FROM `discovered-proj.ds.tbl_0` t')
    expect(f.languageHydrate).toHaveBeenCalledTimes(1)

    // Filling maxNegativeEntries other tables evicts tbl_0 from the bounded set.
    for (let i = 1; i <= cap; i++) {
      await f.completeAt(tab.id, `SELECT t.| FROM \`discovered-proj.ds.tbl_${i}\` t`)
    }
    expect(f.languageHydrate).toHaveBeenCalledTimes(1 + cap)

    // tbl_0 was evicted, so asking again attempts hydration once more.
    await f.completeAt(tab.id, 'SELECT t.| FROM `discovered-proj.ds.tbl_0` t')
    expect(f.languageHydrate).toHaveBeenCalledTimes(2 + cap)
  })

  it('un-records the targets explorer.index.changed says were evicted (all when truncated) and drops the caches when the index is invalidated', async () => {
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer =>
            req.path.length === 3
              ? { state: 'partial', path: [...req.path], truncated: false, object: { name: req.path[2], kind: 'bqTable', detailed: false }, items: [] }
              : { state: 'ready', path: [...req.path], truncated: false, items: [] }
          )
        }
      }),
      hydrate: async params => ({
        ok: true,
        value: { outcomes: params.targets.map(t => ({ project: t.project, dataset: t.dataset, name: t.name, status: 'notFound' as const, code: 'NOT_FOUND' })) }
      }),
      jitHydrateEnabled: () => true
    })
    const tab = f.documents.create('evicted.sql', '', 'sales', bqConnId)
    const ask = (table: string) => f.completeAt(tab.id, `SELECT t.| FROM \`discovered-proj.ds.${table}\` t`)
    await ask('tbl_0')
    await ask('tbl_1')
    await ask('tbl_0')
    expect(f.languageHydrate).toHaveBeenCalledTimes(2)
    // An eviction names tbl_0 (even in canonical/different casing): only it hydrates again.
    f.service.forgetHydrated(bqConnId, 1, [{ project: 'DISCOVERED-PROJ', dataset: 'DS', name: 'TBL_0' }])
    await ask('tbl_0')
    await ask('tbl_1')
    expect(f.languageHydrate).toHaveBeenCalledTimes(3)
    // Another generation's event (a connection since reconnected) changes nothing.
    f.service.forgetHydrated(bqConnId, 2, 'all')
    await ask('tbl_1')
    expect(f.languageHydrate).toHaveBeenCalledTimes(3)
    // A truncated eviction forgets every target of the connection.
    f.service.forgetHydrated(bqConnId, 1, 'all')
    await ask('tbl_0')
    await ask('tbl_1')
    expect(f.languageHydrate).toHaveBeenCalledTimes(5)
    // Invalidated: the lookup cache goes (a repeated completion asks the backend again), and nothing is hydrated again.
    await ask('tbl_1')
    const cached = f.languageLookup.mock.calls.length
    await ask('tbl_1')
    expect(f.languageLookup.mock.calls.length).toBe(cached)
    f.service.indexInvalidated(bqConnId, 1)
    await ask('tbl_1')
    expect(f.languageLookup.mock.calls.length).toBeGreaterThan(cached)
    expect(f.languageHydrate).toHaveBeenCalledTimes(5)
  })

  it('reports user-visible errors via reportError when one-click hydrateExternal fails (#11)', async () => {
    const reportError = vi.fn()
    const responses: Array<ApiResult<LanguageHydrateResult>> = [
      { ok: true, value: { outcomes: [{ project: 'bigquery-public-data', dataset: 'samples', name: 'shakespeare', status: 'forbidden', code: 'PERMISSION_DENIED' }] } },
      { ok: true, value: { outcomes: [{ project: 'bigquery-public-data', dataset: 'samples', name: 'shakespeare', status: 'notFound', code: 'NOT_FOUND' }] } },
      { ok: true, value: { outcomes: [{ project: 'bigquery-public-data', dataset: 'samples', name: 'shakespeare', status: 'budget', code: 'TOO_LARGE' }] } },
      { ok: true, value: { outcomes: [{ project: 'bigquery-public-data', dataset: 'samples', name: 'shakespeare', status: 'throttled', code: 'RATE_LIMIT' }] } },
      { ok: false, code: 'TIMEOUT', error: 'Hydration request timed out.' }
    ]
    let idx = 0
    const f = createFixture({
      hydrate: async () => responses[idx++],
      reportError
    })

    for (let i = 0; i < responses.length; i++) {
      expect(await f.service.hydrateExternal(bqConnId, 'bigquery-public-data', 'samples', 'shakespeare')).toBe(false)
    }
    expect(reportError).toHaveBeenCalledTimes(5)
    expect(reportError.mock.calls[0][0]).toContain('Permission denied')
    expect(reportError.mock.calls[1][0]).toContain('was not found')
    expect(reportError.mock.calls[2][0]).toContain('RAM cap')
    expect(reportError.mock.calls[3][0]).toContain('rate-limited')
    expect(reportError.mock.calls[4][0]).toBe('Hydration request timed out.')
  })

  it('wires snippets, parameter hints, @ trigger, ARRAY<STRUCT> additionalTextEdits and wildcard ordering in Monaco', async () => {
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((request): LanguageLookupAnswer => {
            const key = request.path.join('.')
            if (key === 'varia-alpha.sales') {
              return {
                state: 'ready',
                path: [...request.path],
                truncated: false,
                items: [
                  { name: 'events_20261124', kind: 'bqTable', shards: { prefix: 'events_', count: 90, first: '20260827', last: '20261124' } },
                  { name: 'orders', kind: 'bqTable' },
                  { name: 'to_cents', kind: 'bqRoutine', subtype: 'scalar', detail: '(x NUMERIC) RETURNS INT64' }
                ]
              }
            }
            if (key === 'varia-alpha.sales.orders') {
              return {
                state: 'ready',
                path: [...request.path],
                truncated: false,
                object: { name: 'orders', kind: 'bqTable', detailed: true },
                items: [
                  { name: 'id', kind: 'bqColumn', type: 'INT64', nullable: false },
                  { name: 'items', kind: 'bqColumn', type: 'ARRAY<STRUCT>', subtype: 'struct' },
                  { name: 'items.sku', kind: 'bqColumn', type: 'STRING' }
                ]
              }
            }
            return { state: 'ready', path: [...request.path], truncated: false, items: [] }
          })
        }
      })
    })
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)

    // `@` is registered as a trigger character; single `@` stays quiet while `@@` lists BigQuery system variables.
    expect(f.completionProvider().triggerCharacters).toEqual(['.', '`', '@'])
    expect((await f.completeAt(tab.id, 'SELECT @|')).suggestions).toEqual([])
    const sys = await f.completeAt(tab.id, 'SELECT @@|')
    const proj = sys.suggestions.find(s => labelText(s.label) === '@@project_id')!
    expect(proj.insertText).toBe('@@project_id')
    expect(proj.label).toEqual({ label: '@@project_id', description: 'STRING · Read-only' })

    // Non-niladic functions and routines emit ($0) snippets + triggerParameterHints; niladic and paren-ahead stay bare.
    const expr = await f.completeAt(tab.id, 'SELECT DATE_TR|')
    const dateTrunc = expr.suggestions.find(s => labelText(s.label) === 'DATE_TRUNC')!
    expect(dateTrunc.insertText).toBe('DATE_TRUNC($0)')
    expect(dateTrunc.insertTextRules).toBe(4)
    expect(dateTrunc.command).toEqual({ id: 'editor.action.triggerParameterHints', title: 'Trigger Parameter Hints' })

    const niladic = (await f.completeAt(tab.id, 'SELECT CURRENT_TIME|')).suggestions.find(s => labelText(s.label) === 'CURRENT_TIMESTAMP')!
    expect(niladic.insertText).toBe('CURRENT_TIMESTAMP')
    expect(niladic.insertTextRules).toBeUndefined()
    expect(niladic.command).toBeUndefined()

    const parenAhead = (await f.completeAt(tab.id, 'SELECT DATE_TR|(placed, DAY)')).suggestions.find(s => labelText(s.label) === 'DATE_TRUNC')!
    expect(parenAhead.insertText).toBe('DATE_TRUNC')
    expect(parenAhead.insertTextRules).toBeUndefined()
    expect(parenAhead.command).toBeUndefined()

    const backtickRoutine = (await f.completeAt(tab.id, 'CALL `varia-alpha.sales.to_c|`')).suggestions.find(s => labelText(s.label) === 'to_cents')!
    expect(backtickRoutine.insertText).toBe('to_cents`($0)')
    expect(backtickRoutine.insertTextRules).toBe(4)
    expect(backtickRoutine.command).toEqual({ id: 'editor.action.triggerParameterHints', title: 'Trigger Parameter Hints' })

    // ARRAY<STRUCT> direct member access returns UNNEST(o.items) with atomic additionalTextEdits deleting `o.items.`.
    const arrMember = await f.completeAt(tab.id, 'SELECT o.items.| FROM sales.orders o')
    expect(arrMember.suggestions).toHaveLength(1)
    expect(labelText(arrMember.suggestions[0].label)).toBe('UNNEST(o.items)')
    expect(arrMember.suggestions[0].additionalTextEdits).toEqual([
      { range: { startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 16 }, text: '' }
    ])

    // Date-sharded wildcard ranks ahead of the latest concrete shard in Monaco and exits backticks cleanly.
    const shards = await f.completeAt(tab.id, 'SELECT * FROM sales.ev|')
    expect(monacoOrder(shards.suggestions, 'ev').slice(0, 2)).toEqual(['events_*', 'events_20261124'])
    const quotedWildcard = (await f.completeAt(tab.id, 'SELECT * FROM `varia-alpha.sales.ev|`')).suggestions.find(s => labelText(s.label) === 'events_*')!
    expect(quotedWildcard.insertText).toBe('events_*`')
  })

  it('lazy-resolves BigQuery schema preview drawer on resolveCompletionItem from local LookupCache (0 BQ API calls)', async () => {
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((request): LanguageLookupAnswer => {
            const key = request.path.join('.')
            if (key === '') {
              return { state: 'ready', path: [], truncated: false, items: [{ name: 'varia-alpha', kind: 'bqProject', tier: 'billing' }] }
            }
            if (key === 'varia-alpha') {
              return { state: 'ready', path: ['varia-alpha'], truncated: false, items: [{ name: 'sales', kind: 'bqDataset', detail: 'US' }] }
            }
            if (key === 'varia-alpha.sales') {
              return {
                state: 'ready', path: ['varia-alpha', 'sales'], truncated: false,
                items: [{ name: 'orders', kind: 'bqTable' }, { name: 'daily', kind: 'bqView' }]
              }
            }
            if (key === 'varia-alpha.sales.orders') {
              return {
                state: 'ready', path: ['varia-alpha', 'sales', 'orders'], truncated: false,
                object: {
                  name: 'orders', kind: 'bqTable', detailed: true, rows: 4200, bytes: 2048,
                  partitioning: 'DAY on placed', clustering: 'customer', description: 'Orders ledger.'
                },
                items: [
                  { name: 'id', kind: 'bqColumn', type: 'INT64', nullable: false },
                  { name: 'address', kind: 'bqColumn', type: 'STRUCT', subtype: 'struct', nullable: true },
                  { name: 'address.city', kind: 'bqColumn', type: 'STRING', nullable: true },
                  { name: 'address.state', kind: 'bqColumn', type: 'STRING', nullable: true }
                ]
              }
            }
            return { state: 'absent', path: [...request.path], truncated: false, items: [] }
          })
        }
      })
    })
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    const list = await f.completeAt(tab.id, 'SELECT * FROM |')
    const orders = list.suggestions.find(s => labelText(s.label) === 'orders')!
    const salesDs = list.suggestions.find(s => labelText(s.label) === 'sales')!
    const project = list.suggestions.find(s => labelText(s.label) === 'varia-alpha')!
    const provider = f.completionProvider()

    const resolvedTable = (await provider.resolveCompletionItem!(orders, token()))!
    expect(resolvedTable.documentation).toMatchObject({ isTrusted: false, supportHtml: false })
    const tableMd = (resolvedTable.documentation as Monaco.IMarkdownString).value
    expect(tableMd).toContain('**orders** · Table · Billing')
    expect(tableMd).toContain('4,200 rows · 2.0 KiB · Partitioned by DAY on placed · Clustered by customer')
    expect(tableMd).toContain('Orders ledger\\.')
    expect(tableMd).toContain('| address | STRUCT · 2 fields: city, state |')

    const resolvedDs = (await provider.resolveCompletionItem!(salesDs, token()))!
    const dsMd = (resolvedDs.documentation as Monaco.IMarkdownString).value
    expect(dsMd).toContain('**sales** · Dataset · US · Billing')
    expect(dsMd).toContain('1 table · 1 view')

    const resolvedProj = (await provider.resolveCompletionItem!(project, token()))!
    const projMd = (resolvedProj.documentation as Monaco.IMarkdownString).value
    expect(projMd).toContain('**varia\\-alpha** · Billing project')
    expect(projMd).toContain('1 dataset')

    // Cancelled token returns the original item untouched.
    const cancel = cancellationSource()
    cancel.cancel()
    expect(await provider.resolveCompletionItem!(orders, cancel.token)).toBe(orders)

    // lookupDocument exposes cached RAM lookups for the IntelliSense popover's source health list.
    const answers = await f.service.lookupDocument(tab.id, [{ path: ['varia-alpha', 'sales', 'orders'], limit: 1 }])
    expect(answers?.[0]?.object?.name).toBe('orders')
  })

  it('bounds over-length segments, keeps passive lookup failures from poisoning tab status, and appends CTE truncation footer', async () => {
    let failNext = false
    const f = createFixture({
      lookup: async requests => {
        if (failNext) return { ok: false, code: 'BACKEND_ERROR', error: 'Transient lookup failure.' }
        return {
          ok: true,
          value: {
            index: 'ready',
            answers: requests.map(request => ({ state: 'absent', path: [...request.path], items: [], truncated: false }))
          }
        }
      }
    })
    const tab = f.documents.create('q-bounds.sql', '', 'sales', bqConnId)

    // Over-length backticked table alias (>1024 chars) never sends invalid path segments to language.lookup.
    const longTable = 't'.repeat(1030)
    const aliasList = await f.completeAt(tab.id, `SELECT | FROM \`varia-alpha.sales.${longTable}\` a`)
    const aliasItem = aliasList.suggestions.find(s => labelText(s.label) === 'a')!
    const callsBeforeAlias = f.languageLookup.mock.calls.length
    expect(await f.completionProvider().resolveCompletionItem!(aliasItem, token())).toBe(aliasItem)
    expect(f.languageLookup).toHaveBeenCalledTimes(callsBeforeAlias)
    expect(f.service.availability(tab.id)?.label).toBe('IntelliSense')

    // lookupDocument filters out >1024-char segments via boundedLookup and passive errors never poison tab errors.
    const bounded = await f.service.lookupDocument(tab.id, [{ path: ['varia-alpha', 'sales', longTable], limit: 1 }])
    expect(bounded?.[0]?.state).toBe('absent')
    expect(f.languageLookup).toHaveBeenCalledTimes(callsBeforeAlias)

    failNext = true
    expect(await f.service.lookupDocument(tab.id, [{ path: ['varia-alpha', 'sales', 'orders'], limit: 1 }])).toBeUndefined()
    expect(f.service.availability(tab.id)?.label).toBe('IntelliSense')
    failNext = false

    // CTE drawer with >40 columns appends the "and N more columns" footer.
    const cols = Array.from({ length: 45 }, (_, i) => `${i + 1} AS c${i + 1}`).join(', ')
    const cteList = await f.completeAt(tab.id, `WITH wide AS (SELECT ${cols}) SELECT * FROM |`)
    const wideItem = cteList.suggestions.find(s => labelText(s.label) === 'wide')!
    const resolvedCte = (await f.completionProvider().resolveCompletionItem!(wideItem, token()))!
    expect((resolvedCte.documentation as Monaco.IMarkdownString).value).toContain('and 5 more columns')
  })

  it('T-3c: suppresses auto-hydrate while loading, un-records error/throttled/whole-failure hydrates, and never caches loading', async () => {
    let hydrateMode: 'throttled' | 'error' | 'failWhole' | 'ok' = 'throttled'
    let lookupState: 'loading' | 'partial' = 'loading'
    const f = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((req): LanguageLookupAnswer => {
            if (req.path.join('.') === 'discovered-proj.web.sessions') {
              return {
                state: lookupState,
                path: ['discovered-proj', 'web', 'sessions'],
                truncated: false,
                object: { name: 'sessions', kind: 'bqTable', detailed: false },
                items: []
              }
            }
            return { state: 'ready', path: [...req.path], truncated: false, items: [] }
          })
        }
      }),
      hydrate: async params => {
        if (hydrateMode === 'failWhole') return { ok: false, code: 'BACKEND_ERROR', error: 'Transient failure' }
        if (hydrateMode === 'throttled' || hydrateMode === 'error') {
          return {
            ok: true,
            value: { outcomes: params.targets.map(t => ({ project: t.project, dataset: t.dataset, name: t.name, status: hydrateMode as 'throttled' | 'error' })) }
          }
        }
        return {
          ok: true,
          value: { outcomes: params.targets.map(t => ({ project: t.project, dataset: t.dataset, name: t.name, status: 'hydrated' as const })) }
        }
      },
      jitHydrateEnabled: () => true
    })
    const tab = f.documents.create('loading-hydrate.sql', '', 'sales', bqConnId)

    // 1. loading with detailed: false MUST NOT fire language.hydrate (checked BEFORE detailed === false), and stays incomplete.
    const loadingList = await f.completeAt(tab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p')
    expect(loadingList.incomplete).toBe(true)
    expect(f.languageHydrate).not.toHaveBeenCalled()

    // 2. Switch to partial (unhydrated): throttled -> un-recorded -> error -> un-recorded -> whole-request failure -> un-recorded -> ok succeeds!
    lookupState = 'partial'
    await f.completeAt(tab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p')
    expect(f.languageHydrate).toHaveBeenCalledTimes(1)
    hydrateMode = 'error'
    await f.completeAt(tab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p')
    expect(f.languageHydrate).toHaveBeenCalledTimes(2)
    hydrateMode = 'failWhole'
    await f.completeAt(tab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p')
    expect(f.languageHydrate).toHaveBeenCalledTimes(3)
    hydrateMode = 'ok'
    await f.completeAt(tab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p')
    expect(f.languageHydrate).toHaveBeenCalledTimes(4)
  })

  it('T-3c: waiting lookups use dedicated counter (max 2), send wait+requestId, cancel on token, never steal batchedJump, guard jump cacheEpoch, and report datasetLoading on F12', async () => {
    const waiters: ReturnType<typeof deferred<ApiResult<LanguageLookupResult>>>[] = []
    let blockWaits = true
    const f = createFixture({
      lookup: async requests => {
        if (blockWaits && requests.some(r => r.details)) {
          const d = deferred<ApiResult<LanguageLookupResult>>()
          waiters.push(d)
          return d.promise
        }
        return {
          ok: true,
          value: {
            index: 'ready',
            answers: requests.map((req): LanguageLookupAnswer => {
              if (req.mode === 'jump') {
                return { state: 'ready', path: [], truncated: false, items: [{ name: 'daily_rev', kind: 'bqTable', tier: 'billing', project: 'varia-alpha', dataset: 'sales' }] }
              }
              return { state: 'loading', path: [...req.path], truncated: false, items: [] }
            })
          }
        }
      }
    })
    const tab = f.documents.create('wait.sql', 'SELECT * FROM sales.orders', 'sales', bqConnId)

    // 1. Two waiting hovers occupy waitingInFlight (2), send wait+requestId, and DO NOT block completion's 4 slots!
    const c1 = cancellationSource(), c2 = cancellationSource()
    const h1 = f.hoverAt(tab.id, 'SELECT * FROM sales.ord|ers', c1.token)
    const h2 = f.hoverAt(tab.id, 'SELECT * FROM sales.ord|ers', c2.token)
    await vi.waitFor(() => expect(waiters).toHaveLength(indexCompletionLimits.waitingInFlight))
    expect(f.languageLookup.mock.calls[0][0]).toMatchObject({ wait: true, requestId: expect.any(String) })

    // 3rd waiting hover is refused by waitingInFlight cap (2), while non-waiting completion STILL succeeds!
    const h3 = await f.hoverAt(tab.id, 'SELECT * FROM sales.ord|ers')
    expect(h3).toBeNull()
    expect(waiters).toHaveLength(2)
    const compWhileWaiting = await f.completeAt(tab.id, 'SELECT * FROM daily_re|')
    expect(compWhileWaiting.suggestions.some(s => labelText(s.label) === 'daily_rev')).toBe(true)

    // Cancelling h1 sends languageCancel with its requestId.
    const req1Id = f.languageLookup.mock.calls[0][0].requestId!
    c1.cancel()
    expect(f.languageCancel).toHaveBeenCalledWith([req1Id])
    c2.cancel()
    for (const w of waiters) w.resolve({ ok: true, value: { index: 'ready', answers: [{ state: 'loading', path: ['varia-alpha', 'sales', 'orders'], items: [], truncated: false }] } })
    await Promise.all([h1, h2])

    // 2. BigQuery preview drawer sends wait+requestId, renders loading note for loading, and never caches loading.
    blockWaits = false
    const list = await f.completeAt(tab.id, 'SELECT * FROM daily_re|')
    const hit = list.suggestions.find(s => labelText(s.label) === 'daily_rev')!
    const callsBeforeDrawer = f.languageLookup.mock.calls.length
    const resolvedLoading = (await f.completionProvider().resolveCompletionItem!(hit, token()))!
    expect(f.languageLookup.mock.calls[callsBeforeDrawer][0]).toMatchObject({ wait: true, requestId: expect.any(String) })
    expect((resolvedLoading.documentation as Monaco.IMarkdownString).value).toContain('still loading this dataset')
    // Second resolve asks backend again because loading is never cached.
    await f.completionProvider().resolveCompletionItem!(hit, token())
    expect(f.languageLookup.mock.calls.length).toBe(callsBeforeDrawer + 2)

    // 3. Go To Definition reports datasetLoading (never "No definition found") when answer is loading.
    const m = f.model(tab.id)
    m.edit('SELECT * FROM sales.orders')
    await expect(f.service.definition(m.asModel(), m.getPositionAt(22) as Monaco.Position)).rejects.toThrow(definitionErrors.datasetLoading)

    // 4. keepJumpCache checks cacheEpoch: an in-flight jump that settles AFTER indexAttached is NOT kept in jumpCache.
    const jumpDeferred = deferred<ApiResult<LanguageLookupResult>>()
    f.languageLookup.mockImplementationOnce(async () => jumpDeferred.promise)
    const tabJump = f.documents.create('jump-epoch.sql', '', '', bqConnId)
    const pendingJump = f.completeAt(tabJump.id, 'SELECT * FROM alpha_ta|')
    await vi.waitFor(() => expect(f.languageLookup.mock.calls.at(-1)![0].requests.some(r => r.mode === 'jump')).toBe(true))
    // Attached clears caches & increments cacheEpoch while jump is in flight.
    f.service.indexAttached(bqConnId, 1)
    jumpDeferred.resolve({
      ok: true,
      value: {
        index: 'ready',
        answers: f.languageLookup.mock.calls.at(-1)![0].requests.map(r => r.mode === 'jump'
          ? { state: 'ready', path: [], truncated: false, items: [{ name: 'alpha_table', kind: 'bqTable', tier: 'billing', project: 'varia-alpha', dataset: 'sales' }] }
          : { state: 'ready', path: [...r.path], truncated: false, items: [] })
      }
    })
    await pendingJump
    // Next completion for the same prefix must ask backend again (stale jump was NOT cached across cacheEpoch bump).
    const callsAfterEpoch = f.languageLookup.mock.calls.length
    await f.completeAt(tabJump.id, 'SELECT * FROM alpha_ta|')
    expect(f.languageLookup.mock.calls.length).toBeGreaterThan(callsAfterEpoch)
  })

  it('T-3c R1 #3/#6/#7: cancelled waiting lookups free waitingInFlight immediately, disconnect leaves no orphan jumpCache, and stale hydrate failures do not un-record post-refresh sets', async () => {
    // 1. R1 #3: Rapidly cancelling 2 stalled preview drawers frees waitingInFlight immediately so item 3 resolves without hitting the 2-slot cap; already-cancelled token never calls languageCancel.
    const stalled: ReturnType<typeof deferred<ApiResult<LanguageLookupResult>>>[] = []
    let stallCount = 0
    const f = createFixture({
      lookup: async requests => {
        if (requests.some(r => r.details) && stallCount < 2) {
          stallCount++
          const d = deferred<ApiResult<LanguageLookupResult>>()
          stalled.push(d)
          return d.promise
        }
        return {
          ok: true,
          value: {
            index: 'ready',
            answers: requests.map((r): LanguageLookupAnswer => {
              if (r.path.length === 2) {
                return {
                  state: 'ready', path: [...r.path], truncated: false,
                  items: [{ name: 't1', kind: 'bqTable' }, { name: 't2', kind: 'bqTable' }, { name: 't3', kind: 'bqTable' }]
                }
              }
              if (r.path.length === 3) {
                return {
                  state: 'ready', path: [...r.path], truncated: false,
                  object: { name: r.path[2], kind: 'bqTable', detailed: true },
                  items: [{ name: 'id', kind: 'bqColumn', type: 'INT64' }]
                }
              }
              return { state: 'ready', path: [...r.path], truncated: false, items: [] }
            })
          }
        }
      }
    })
    const tab = f.documents.create('rapid-drawer.sql', '', 'sales', bqConnId)
    const list = await f.completeAt(tab.id, 'SELECT * FROM sales.|')
    const [t1, t2, t3] = ['t1', 't2', 't3'].map(name => list.suggestions.find(s => labelText(s.label) === name)!)
    const provider = f.completionProvider()

    const c1 = cancellationSource(), c2 = cancellationSource(), preCancelled = cancellationSource()
    preCancelled.cancel()
    expect(await provider.resolveCompletionItem!(t1, preCancelled.token)).toBe(t1)
    expect(f.languageCancel).not.toHaveBeenCalled()

    const p1 = provider.resolveCompletionItem!(t1, c1.token)
    const p2 = provider.resolveCompletionItem!(t2, c2.token)
    await vi.waitFor(() => expect(stalled).toHaveLength(2))
    c1.cancel()
    c2.cancel()
    // Cancelled resolves settle immediately without waiting on stalled IPC!
    expect(await p1).toBe(t1)
    expect(await p2).toBe(t2)
    expect(f.languageCancel).toHaveBeenCalledTimes(2)
    // Item 3 immediately acquires a waiting slot and resolves while stalled[0]/stalled[1] are still unsettled!
    const r3 = (await provider.resolveCompletionItem!(t3, token()))!
    expect((r3.documentation as Monaco.IMarkdownString).value).toContain('**t3**')
    for (const d of stalled) d.resolve({ ok: true, value: { index: 'ready', answers: [] } })

    // 2. R1 #6: Disconnecting a connection while jump is in flight (cacheEpoch === 0) leaves NO orphan jumpCaches entry.
    const jumpGate = deferred<ApiResult<LanguageLookupResult>>()
    f.languageLookup.mockImplementationOnce(async () => jumpGate.promise)
    const jumpTab = f.documents.create('disc-jump.sql', '', '', bqConnId)
    const jumpPending = f.completeAt(jumpTab.id, 'SELECT * FROM orphan_ta|')
    await vi.waitFor(() => expect(f.languageLookup.mock.calls.at(-1)![0].requests.some(r => r.mode === 'jump')).toBe(true))
    f.connections.remove(bqConnId)
    jumpGate.resolve({
      ok: true,
      value: {
        index: 'ready',
        answers: f.languageLookup.mock.calls.at(-1)![0].requests.map(r => r.mode === 'jump'
          ? { state: 'ready', path: [], truncated: false, items: [{ name: 'orphan_table', kind: 'bqTable', tier: 'billing', project: 'varia-alpha', dataset: 'sales' }] }
          : { state: 'ready', path: [...r.path], truncated: false, items: [] })
      }
    })
    await jumpPending
    expect((f.service as unknown as { jumpCaches: Map<string, unknown> }).jumpCaches.size).toBe(0)

    // 3. R1 #7: Stale hydrate failure settling after clearConnectionCaches(key, true) does NOT delete from the post-refresh attempted set.
    const firstHydrate = deferred<ApiResult<LanguageHydrateResult>>()
    const secondHydrate = deferred<ApiResult<LanguageHydrateResult>>()
    let hydCall = 0
    const f2 = createFixture({
      lookup: async requests => ({
        ok: true,
        value: {
          index: 'ready',
          answers: requests.map((r): LanguageLookupAnswer => r.path.length === 3
            ? { state: 'partial', path: [...r.path], truncated: false, object: { name: r.path[2], kind: 'bqTable', detailed: false }, items: [] }
            : { state: 'ready', path: [...r.path], truncated: false, items: [] })
        }
      }),
      hydrate: async () => (++hydCall === 1 ? firstHydrate.promise : secondHydrate.promise),
      jitHydrateEnabled: () => true
    })
    const hydTab = f2.documents.create('stale-hyd.sql', '', 'sales', bqConnId)
    const run1 = f2.completeAt(hydTab.id, 'SELECT p.| FROM `discovered-proj.web.sessions` p')
    await vi.waitFor(() => expect(f2.languageHydrate).toHaveBeenCalledTimes(1))
    // Simulate index refresh resetting hydrateAttempted while run1's hydrate is still in flight, and a post-refresh attempt populating a new Set.
    ;(f2.service as unknown as { clearConnectionCaches(key: string, reset: boolean): void }).clearConnectionCaches(`${bqConnId}:1`, true)
    const freshSet = new Set(['discovered-proj\u0000web\u0000sessions'])
    ;(f2.service as unknown as { hydrateAttempted: Map<string, Set<string>> }).hydrateAttempted.set(`${bqConnId}:1`, freshSet)
    // Now run1 fails -> MUST NOT un-record the entry in the post-refresh hydrateAttempted Set!
    firstHydrate.resolve({ ok: false, code: 'BACKEND_ERROR', error: 'stale failure' })
    await run1
    expect(freshSet.has('discovered-proj\u0000web\u0000sessions')).toBe(true)
    void secondHydrate
  })
})

describe('IndexCompletionService session temp tables', () => {
  const info = (tempTables: string[]): BigQuerySessionInfo => ({ tempTables, tempTableCount: tempTables.length, transaction: 'none' })
  /** The fixture wired as the workbench wires it: each tab's query state, its live connection and the New query tabs run setting. */
  function sessionFixture() {
    const states: Record<string, QueryState> = {}
    const setting: { mode: BigQueryMode } = { mode: 'session' }
    const f = createFixture({ sessionTempTables: id => bigQueryTabTempTables(id, f.documents, states, f.connections, setting.mode) })
    const labels = async (tabId: string, source: string) => (await f.completeAt(tabId, source)).suggestions.map(item => labelText(item.label))
    return { f, states, setting, labels }
  }

  it('lists the tab session temp tables where a table name goes, bare and after _SESSION.', async () => {
    const { f, states, labels } = sessionFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    states[tab.id] = { bigQuerySession: { connectionId: bqConnId, info: info(['tmp_orders', 'orders', 'daily', 'select']) } }

    const list = await f.completeAt(tab.id, 'SELECT * FROM |')
    const temp = list.suggestions.find(item => labelText(item.label) === 'tmp_orders')!
    const indexed = list.suggestions.find(item => labelText(item.label) === 'orders')!
    expect(temp).toMatchObject({ detail: 'Session temp table', insertText: 'tmp_orders', kind: indexed.kind })
    expect(temp.sortText?.split(':')[1]).toBe(indexed.sortText?.split(':')[1])
    // A temp table named as a default-dataset table inserts the same text, so it is listed once.
    expect(list.suggestions.filter(item => labelText(item.label) === 'orders')).toHaveLength(1)
    // So is one named as a default-dataset view.
    expect(list.suggestions.filter(item => labelText(item.label) === 'daily')).toHaveLength(1)
    // A reserved word is quoted, as any table name is.
    expect(list.suggestions.find(item => labelText(item.label) === 'select')?.insertText).toBe('`select`')
    // Inside a typed backtick the name is not quoted again; it only closes the backtick already there.
    const quoted = await f.completeAt(tab.id, 'SELECT * FROM `_SESSION.sel|`')
    expect(quoted.suggestions.find(item => labelText(item.label) === 'select')?.insertText).toBe('select`')

    expect(await labels(tab.id, 'SELECT * FROM orders o JOIN tm|')).toContain('tmp_orders')
    expect(await labels(tab.id, 'SELECT * FROM _SESSION.|')).toEqual(expect.arrayContaining(['tmp_orders', 'orders', 'select']))
    expect(await labels(tab.id, 'SELECT * FROM _session.tm|')).toEqual(['tmp_orders'])
    expect(await labels(tab.id, 'SELECT * FROM `_SESSION.tm|`')).toEqual(['tmp_orders'])
    // The typed prefix matches whatever its case, as index names do.
    expect(await labels(tab.id, 'SELECT * FROM TM|')).toContain('tmp_orders')
    expect(await labels(tab.id, 'SELECT * FROM _SESSION.Tmp_O|')).toEqual(['tmp_orders'])
    // Another qualifier names an indexed dataset or project, never the session.
    expect(await labels(tab.id, 'SELECT * FROM sales.|')).not.toContain('tmp_orders')
    // A temp table has no name parts below it: `_SESSION.<table>.` is not the session qualifier.
    expect(await labels(tab.id, 'SELECT * FROM _SESSION.tmp_orders.|')).not.toContain('tmp_orders')
    expect(await labels(tab.id, 'SELECT * FROM `_SESSION.tmp_orders.|')).not.toContain('tmp_orders')
  })

  it('keeps a session temp table named as a dataset, and drops one a CTE shadows whatever its case', async () => {
    const { f, states } = sessionFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    states[tab.id] = { bigQuerySession: { connectionId: bqConnId, info: info(['staging', 'tmp_orders']) } }
    const temps = async (source: string) => (await f.completeAt(tab.id, source)).suggestions.filter(item => item.detail === 'Session temp table').map(item => labelText(item.label))
    // The project's dataset `staging` is another object: the temp table is still listed beside it.
    expect(await temps('SELECT * FROM st|')).toEqual(['staging'])
    // BigQuery resolves a bare name to the CTE first, and CTE names ignore case.
    expect(await temps('WITH TMP_ORDERS AS (SELECT 1) SELECT * FROM |')).not.toContain('tmp_orders')
  })

  it('leaves session temp tables out of column and keyword sites', async () => {
    const { f, states, labels } = sessionFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    states[tab.id] = { bigQuerySession: { connectionId: bqConnId, info: info(['tmp_orders']) } }
    expect(await labels(tab.id, 'SELECT * FROM |')).toContain('tmp_orders')
    expect(await labels(tab.id, 'SELECT | FROM orders')).not.toContain('tmp_orders')
    expect(await labels(tab.id, 'SELECT o.| FROM orders o')).not.toContain('tmp_orders')
    expect(await labels(tab.id, 'SELECT * FROM orders |')).not.toContain('tmp_orders')
    expect(await labels(tab.id, 'SELECT * FROM orders WHERE |')).not.toContain('tmp_orders')
  })

  it('lists only the owning tab session temp tables, and drops them when the session ends or changes', async () => {
    const { f, states, setting, labels } = sessionFixture()
    const tab = f.documents.create('q1.sql', '', 'sales', bqConnId)
    const other = f.documents.create('q2.sql', '', 'sales', bqConnId)
    states[tab.id] = { bigQuerySession: { connectionId: bqConnId, info: info(['tmp_orders']) } }
    expect(await labels(tab.id, 'SELECT * FROM |')).toContain('tmp_orders')
    expect(await labels(other.id, 'SELECT * FROM |')).not.toContain('tmp_orders')

    // A later run reports the session's names again: a dropped one goes, a new one comes.
    states[tab.id] = { bigQuerySession: { connectionId: bqConnId, info: info(['tmp_totals']) } }
    expect(await labels(tab.id, 'SELECT * FROM |')).toEqual(expect.arrayContaining(['tmp_totals']))
    expect(await labels(tab.id, 'SELECT * FROM |')).not.toContain('tmp_orders')

    // A tab that runs fresh, by its own mode or by the setting it follows, has no session.
    f.documents.update(tab.id, { bigQueryMode: 'fresh' })
    expect(await labels(tab.id, 'SELECT * FROM |')).not.toContain('tmp_totals')
    f.documents.update(tab.id, { bigQueryMode: 'session' })
    setting.mode = 'fresh'
    expect(await labels(tab.id, 'SELECT * FROM |')).toContain('tmp_totals')
    f.documents.update(tab.id, { bigQueryMode: undefined })
    expect(await labels(tab.id, 'SELECT * FROM |')).not.toContain('tmp_totals')
    setting.mode = 'session'
    expect(await labels(tab.id, 'SELECT * FROM |')).toContain('tmp_totals')

    // The session belongs to the connection it was reported on: the tab moved elsewhere, or the session ended, lists none.
    f.connections.add(
      { id: bqConnId2, providerId: 'bigquery', generation: 1, server: 'varia-beta', database: 'census', serverVersion: 'BigQuery' },
      { provider: 'bigquery', project: 'varia-beta', dataset: 'census', authentication: 'gcloud' }
    )
    f.documents.update(tab.id, { connectionId: bqConnId2, database: 'census' })
    expect(await labels(tab.id, 'SELECT * FROM |')).not.toContain('tmp_totals')
    f.documents.update(tab.id, { connectionId: bqConnId, database: 'sales' })
    expect(await labels(tab.id, 'SELECT * FROM |')).toContain('tmp_totals')
    states[tab.id] = {}
    expect(await labels(tab.id, 'SELECT * FROM |')).not.toContain('tmp_totals')

    // A lost connection (the backend stopped) ends the session even while the tab's query state still holds it.
    states[tab.id] = { bigQuerySession: { connectionId: bqConnId, info: info(['tmp_totals']) } }
    expect(await labels(tab.id, 'SELECT * FROM |')).toContain('tmp_totals')
    f.connections.markLostBefore(2)
    expect(f.connections.get(bqConnId)?.lost).toBe(true)
    expect(await labels(tab.id, 'SELECT * FROM |')).not.toContain('tmp_totals')
  })
})
