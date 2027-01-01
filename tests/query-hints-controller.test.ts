// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Emitter, EventBus } from '../src/renderer/src/core/events'
import type { VariaApi } from '../src/shared/contracts'
import { DescribeOutputService } from '../src/renderer/src/languages/DescribeOutputService'
import type { CommandArgs } from '../src/renderer/src/core/types'
import type { EditorPeekService } from '../src/renderer/src/languages/EditorPeekService'
import { editorContribution } from '../src/renderer/src/contributions/editor'
import { QueryHintController } from '../src/renderer/src/editor/QueryHintController'
import * as previewActions from '../src/renderer/src/editor/query-hint-cte'
import { queryHintActions } from '../src/renderer/src/editor/query-hint-actions'
import type { QueryRunEvidence } from '../src/renderer/src/services/query-run-evidence'
import type { BigQueryEstimateEvidence } from '../src/renderer/src/services/bigquery-estimate-evidence'
import { HintCacheBudget } from '../src/renderer/src/languages/HintCacheBudget'
import { queryHintViews } from '../src/renderer/src/editor/query-hint-target'
import { monacoEscapeContextKeys, peekCardContextKey } from '../src/renderer/src/languages/EditorPeekService'
import { MenuController } from '../src/renderer/src/menus/MenuController'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { resolveHotStars, type QueryHintStar } from '../src/renderer/src/editor/query-hint-stars'
import { findStarsInQuery } from '../src/shared/completion/expand-star'
import { WildcardHints } from '../src/renderer/src/editor/query-hint-wildcards'
import { previousWelcomeQueryText, welcomeQueryText } from '../src/renderer/src/services/documents'
import { languageLimits } from '../src/shared/language-service'
import { queryHintGraphSchema } from '../src/shared/query-hints/facts'
import { activeHintIds, supportsHint } from '../src/shared/settings/query-hints'
import { isRunHint } from '../src/renderer/src/editor/query-hint-runs'
import type { QueryHintId } from '../src/shared/query-hints/catalog'
import type { QueryHintsResult } from '../src/shared/query-hints/ipc'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import { deferred } from './fixtures/documents'
import { loadMonaco, type LoadedMonaco } from './fixtures/monaco-runtime'

let monaco: LoadedMonaco['monaco']
beforeAll(async () => { monaco = (await loadMonaco()).monaco }, 120_000)

const text = 'SELECT a FROM dbo.t'
const graph = queryHintGraphSchema(text).parse({
  provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
  items: [
    { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true },
    { kind: 'output', form: 'column', id: 1, ordinal: 1, scope: 0, span: { start: 7, end: 8 },
      type: { value: { base: 'tinyint' }, evidence: 'index' } }
  ]
})
const tab: string = crypto.randomUUID()
const tick = (ms = 150) => vi.advanceTimersByTimeAsync(ms)
const onDemand = { 'textEditor.queryHints.defaultMode': 'onDemand' } as const

function signal() {
  const changed = new Emitter<void>()
  return {
    subscribe(listener: () => void) {
      const handle = changed.subscribe(listener)
      return () => handle.dispose()
    },
    notify() { changed.emit() }
  }
}

function fixture(prefs: Partial<SettingsValues> = {}, revision = 1, sample: {
  text: string; graph: typeof graph; connected?: boolean; limit?: number; hygiene?: unknown
  parameters?: ConstructorParameters<typeof QueryHintController>[0]['parameters']
} = { text, graph }, fixedId?: string) {
  const root = document.createElement('div')
  document.body.append(root)
  const model = monaco.editor.createModel(sample.text, 'sql')
  const create = () => {
    const host = document.createElement('div')
    root.append(host)
    return monaco.editor.create(host, { model, dimension: { width: 640, height: 200 }, overviewRulerLanes: 0, minimap: { enabled: false } })
  }
  const editor = create(), other = create()
  const focus = vi.spyOn(editor, 'hasTextFocus').mockReturnValue(true)
  vi.spyOn(other, 'hasTextFocus').mockReturnValue(false)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => window.setTimeout(() => callback(0), 16))
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => window.clearTimeout(id))

  const quickInput = new QuickInputService({ capture: () => null, restore: vi.fn() })
  const connected = sample.connected ?? (fixedId !== undefined || sample.graph.items.some(i => i.kind === 'source' && i.object))
  const connectionId = connected ? fixedId ?? crypto.randomUUID() : undefined
  const doc = { id: tab, connectionId, provider: 'sqlserver', multiMode: undefined as string | undefined, kind: undefined as string | undefined }
  const group = { id: 'group', active: tab, hidden: false }
  const workspace = { ...signal(), hidden: false, sqlHidden: { hidden: (): boolean => workspace.hidden } }
  const documents = {
    ...signal(), getSnapshot: () => ({ activeId: group.active }),
    get: (id: string) => id === tab ? doc : undefined, getModel: () => model, activeEditors: () => [editor, other]
  }
  const queries = {
    ...signal(), running: undefined as string | undefined, gated: false, version: 0, sessionLocation: () => undefined, namesChanged: false, sessionNamesChanged: (): boolean => queries.namesChanged,
    canExecute: () => !!connectionId, execute: vi.fn(),
    getSnapshot: () => ({ [tab]: { running: queries.running && { kind: queries.running, gated: queries.gated || undefined } } }), executionVersion: (): number => queries.version
  }
  const events = new EventBus()
  let values: SettingsValues = { ...defaultSettings, 'textEditor.queryHints.typingPause': 100, ...prefs }
  const settings = {
    ...signal(), openDialog: vi.fn(), get: (key: keyof SettingsValues) => values[key],
    getSnapshot: () => ({ revision, values }),
    set(changes: Partial<SettingsValues>) { revision++; values = { ...values, ...changes }; settings.notify() }
  }
  const queryHints = vi.fn(async (source: typeof model, _ids: readonly QueryHintId[], _signal: AbortSignal):
    Promise<QueryHintsResult | 'preempted' | undefined> =>
    ({
      ..._ids.includes('run') && { attachSequence: 1, executions: [{ kind: 'select' as const, verifiedRead: false, span: { start: 0, end: sample.text.length } }] },
      ...sample.graph, provider: doc.provider === 'bigquery' ? 'bigquery' : 'sqlserver', version: source.getVersionId(),
      items: sample.graph.items.map(item => {
        if (item.kind === 'scope' && _ids.includes('describeSchema')) return { ...item, describeCandidate: true as const }
        if (item.kind === 'output' && sample.graph === graph && doc.provider === 'bigquery')
          return { ...item, type: { value: { base: 'NUMERIC' }, evidence: 'index' as const } }
        return item
      })
    }))
  const execute = vi.fn(async (id: string, args: CommandArgs) => {
    expect(id).toBe('editor.activateQueryHint')
    expect(queryHintActions.valid(args)).toBe(true)
    await queryHintActions.accept(args)
    expect(queryHintActions.valid(args)).toBe(false)
  })
  const peek = vi.fn<EditorPeekService['run']>(async () => true)
  const sqlLanguage = {
    ...signal(), queryHints, isForegroundBusy: () => false, onForegroundChange: () => () => {},
    waitForDocumentClose: () => undefined,
    hintBinding: () => ({ documentId: tab, context: { providerId: doc.provider, connectionId }, generation: connectionId ? 1 : undefined, key: doc.provider, epoch: 1 })
  }
  const evidenceChanged = new Emitter<string>()
  const runChanged = signal()
  let run: QueryRunEvidence | undefined
  const notify = vi.fn()
  const openRun = async (_id: string, _query: string, allowed: () => boolean, _index?: number) => allowed()
  const runs = {
    unverifiedSession: vi.fn(() => false),
    evidence: () => run, optionsChanged: vi.fn(), invalidate: vi.fn(),
    openHistory: vi.fn(async (_tab: string, _queryId: string, allowed: () => boolean) => allowed()),
    executionContext: () => connectionId && { current: () => true, request: { session: 'initial', schema: false } },
    current: (id: string, query: string) => id === tab && query === run?.queryId,
    openJob: vi.fn(openRun), openJobPlan: vi.fn(openRun), openGrid: vi.fn(openRun),
    subscribe: (listener: (id: string) => void) => runChanged.subscribe(() => listener(tab))
  }
  const publishRun = (next?: QueryRunEvidence) => { run = next; runChanged.notify() }
  let evidence: BigQueryEstimateEvidence = { id: 1, kind: 'document', span: { start: 0, end: sample.text.length },
    bytesProcessed: 5 * 2 ** 30, contextEpoch: 'e'.repeat(32) }
  const publishSchema = (schema: BigQueryEstimateEvidence['schema']) => {
    evidence = { ...evidence, schema }
    evidenceChanged.emit(tab)
  }
  const bigQueryCost = {
    hintBudget: new HintCacheBudget(sample.limit), hintEvidence: () => evidence, thresholdFor: () => 1,
    holdStatementEstimate: vi.fn(() => vi.fn()),
    invalidateHintEvidence: vi.fn(), reconcileHintOptions: vi.fn(),
    subscribeHintEvidence: (listener: (id: string) => void) => {
      const sub = evidenceChanged.subscribe(listener)
      return () => sub.dispose()
    }
  }
  const backend = { ...signal(), getSnapshot: () => ({ state: { status: 'ready', generation: 1 } }) }
  const connections = {
    ...signal(), isLive: () => connected, isLiveSqlServer: () => connected,
    get: () => ({ id: connectionId, database: 'Sales', server: 'Example', generation: 1, options: { project: 'sales-demo' } })
  }
  const send = vi.fn<VariaApi['languageDescribeOutput']>(async request => ({ ok: true, value: {
    version: request.version, status: 'available', statement: { start: 0, end: text.length },
    columns: [{ ordinal: 1, name: 'a', span: { start: 7, end: 8 }, type: { base: 'varchar', capacity: { size: 64, unit: 'bytes' } } }]
  } }))
  const objectSearch = { ...signal(), getSnapshot: () => ({ indexes: {} }) }
  const describeOutput = new DescribeOutputService({
    documents, queries, connections, settings, sqlLanguage, backend, objectSearch, quickInput,
    notifications: { notify: vi.fn() }, api: { languageDescribeOutput: send, languageCancel: vi.fn() }
  } as unknown as ConstructorParameters<typeof DescribeOutputService>[0], bigQueryCost.hintBudget)
  const resolvePositioned = vi.fn(async () => ({
    dialect: doc.provider, found: true, effectiveSql: sample.text, preambleRanges: [], notes: [], summary: '',
    primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: sample.text.length + 1 },
    lineMap: [{ effectiveStartLine: 1, sourceStartLine: 1, lineCount: 1 }]
  }))
  const execution = {
    statementPreview: () => ({ resolvePositioned }),
    sqlFormatting: { maybeFormatOnExecute: async () => 'unchanged' },
    api: { classifySafety: async () => ({ ok: true, value: {
      dialect: doc.provider, readOnlySafe: true, hasSyntaxErrors: false, statements: [
        { readOnlyAllowed: true, category: 'readOnly', kind: 'SELECT', batchNumber: 1, startLine: 1, startColumn: 1 }
      ]
    } }) }
  }
  const resolveStars = vi.fn((source: typeof model, graph: QueryHintsResult, _editor: typeof editor, current: () => boolean,
    eligible: (star: QueryHintStar['star']) => boolean) =>
    resolveHotStars(graph, findStarsInQuery(source.getValue(), graph.provider), {}, source.getValueLength(), 200, current, undefined, eligible))
  const controller = new QueryHintController({
    hygiene: sample.hygiene, parameters: sample.parameters,
    execution,
    sqlQuickFixes: { resolveQueryHintStars: resolveStars },
    bigQueryCost, describeOutput, runs, notifications: { notify }, commands: () => ({ execute }),
    monaco, quickInput, settings, documents, events, queries, workspace, sqlLanguage,
    editorGroups: { ...signal(), groupOf: () => group }, panes: { ...signal(), getSnapshot: () => ({ editor: true }) },
    backend, connections,
    objectSearch, editorPeek: { cancelHover: vi.fn(), run: peek }
  } as unknown as ConstructorParameters<typeof QueryHintController>[0])
  const slot = controller.bindEditor(editor)
  onTestFinished(() => {
    controller.dispose()
    evidenceChanged.dispose()
    events.dispose()
    quickInput.dispose()
    editor.dispose()
    other.dispose()
    model.dispose()
    root.remove()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })
  return { controller, slot, editor, other, focus, model, queries, queryHints, execute, send, describeOutput, peek, runs, notify,
    bigQueryCost, evidenceChanged, resolveStars, resolvePositioned, publishRun, publishSchema, settings, doc, group, documents, workspace, events, quickInput }
}

// Quick Find can take text focus inside Monaco without blurring its widget or moving the caret.
function simulateFindFocus(f: ReturnType<typeof fixture>) {
  const textBlur = new Emitter<void>()
  vi.spyOn(f.editor, 'onDidBlurEditorText').mockImplementationOnce(listener => textBlur.subscribe(listener))
  f.controller.bindEditor(f.editor).setVisible(true)
  return () => {
    f.focus.mockReturnValue(false)
    textBlur.emit()
    f.focus.mockReturnValue(true)
  }
}

const cte = 'WITH c AS (SELECT 1 AS n)\r\nSELECT a.n FROM c a JOIN c b ON a.n = b.n'
const cteGraph = queryHintGraphSchema(cte).parse({
  provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [],
  items: [
    { kind: 'scope', id: 0, span: { start: 0, end: cte.length } },
    { kind: 'scope', id: 1, parent: 0, span: { start: 5, end: cte.indexOf('\r') }, identifier: { start: 5, end: 6 },
      declaration: 'c', declarationKind: 'cte', columnsComplete: true, referencesComplete: true },
    { kind: 'output', id: 2, scope: 1, ordinal: 1, name: { value: 'n', evidence: 'syntax' },
      span: { start: 18, end: 19 }, type: { value: { base: 'int' }, evidence: 'inferred' } },
    ...['c a', 'c b'].map((site, i) => ({ kind: 'source', id: i + 3, scope: 0,
      span: { start: cte.indexOf(site), end: cte.indexOf(site) + 1 }, usage: 'read', definitionId: 1 }))
  ]
})

describe('inspecting query hints in Monaco', () => {
  it('keeps the one-use grant out of serialized command arguments and checks eligibility after observers run', async () => {
    const run = vi.fn()
    let current = true
    await queryHintActions.execute({
      async execute(_, args) {
        expect(args).toEqual({ tabId: tab })
        expect(queryHintActions.valid(args)).toBe(true)
        await queryHintActions.accept({ ...args })
        expect(queryHintActions.valid(args)).toBe(true)
        current = false
        await queryHintActions.accept(args)
        current = true
        expect(queryHintActions.valid(args)).toBe(false)
        await queryHintActions.accept(args)
        return true
      }
    }, tab, () => current, run)
    expect(run).not.toHaveBeenCalled()
  })

  it('retires the navigation list on target change and rejects selection changes before the next paint', async () => {
    const { editor, slot, controller, quickInput, execute, queries } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteReferences.mode': 'always'
    }, 1, { text: cte, graph: cteGraph })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    editor.setSelection(new monaco.Selection(1, 2, 1, 1))
    quickInput.accept(0)
    expect(execute).not.toHaveBeenCalled()
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    expect(quickInput.getSnapshot().rows).toHaveLength(2)
    const session = quickInput.getSnapshot().session
    queries.version++
    queries.notify()
    expect(quickInput.visible).toBe(false)
    quickInput.accept(1, session)
    expect(editor.getPosition()).toEqual({ lineNumber: 1, column: 1 })
    expect(execute).toHaveBeenCalledOnce()
  })

  it.each(['label', 'reference'])('retires the %s before repaint when trace stays active and reveal ends', async step => {
    const sql = cte + ';\r\nSELECT 1'
    const combined = queryHintGraphSchema(sql).parse({ ...cteGraph, items: [...cteGraph.items,
      { kind: 'scope', id: 5, span: { start: sql.lastIndexOf('SELECT'), end: sql.length }, returnsRows: true }
    ] })
    const { slot, controller, editor, quickInput, execute, queryHints } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteReferences.mode': 'statement',
      'textEditor.queryHints.trace.mode': 'always', 'textEditor.queryHints.trace.trigger': 'caret',
      'textEditor.queryHints.ctePreview.mode': 'off'
    }, 1, { text: sql, graph: combined })
    const origin = { lineNumber: 3, column: 1 }
    editor.setPosition(origin)
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    controller.toggleReveal(tab)
    expect(controller.inspect(tab)).toBe(true)
    if (step === 'reference') quickInput.accept(0)
    expect(quickInput.getSnapshot().rows).toHaveLength(step === 'label' ? 1 : 2)
    const { session } = quickInput.getSnapshot()
    controller.toggleReveal(tab)
    quickInput.accept(0, session)
    expect(execute).toHaveBeenCalledTimes(step === 'label' ? 0 : 1)
    expect(editor.getPosition()).toEqual(origin)
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it('reveals the chosen UTF-16 reference, retires the list on edit and never requests another lookup', async () => {
    const { editor, slot, controller, quickInput, model, queryHints, execute } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteReferences.mode': 'always'
    }, 1, { text: cte, graph: cteGraph })
    slot.setVisible(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(['cteReferences'])
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['c · 2 references'])
    quickInput.accept(0)
    expect(execute).toHaveBeenCalledOnce()
    expect(quickInput.getSnapshot().rows).toHaveLength(2)
    quickInput.accept(1)
    expect(model.getOffsetAt(editor.getSelection()!.getStartPosition())).toBe(cte.indexOf('c b'))
    expect(model.getValueInRange(editor.getSelection()!)).toBe('c')
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    const old = quickInput.getSnapshot().session
    model.setValue('SELECT 1')
    expect(quickInput.visible).toBe(false)
    quickInput.accept(0, old)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  const partial = queryHintGraphSchema(cte).parse({
    ...cteGraph, isIncomplete: true, reasons: ['unresolved'],
    items: cteGraph.items.map(item => item.kind === 'scope' ? { ...item, referencesComplete: undefined } : item)
  })

  function limitedScript(repeats = 1, capped = true) {
    const prefix = (text + ';\n').repeat(repeats)
    const sql = prefix + text
    const shift = (index: number) => {
      const start = index * (text.length + 2)
      return graph.items.map(item => ({
        ...item, id: item.id + index * 2, ...item.kind === 'output' && { scope: index * 2 },
        span: { start: start + item.span.start, end: start + item.span.end }
      }))
    }
    const initial = queryHintGraphSchema(sql).parse({
      ...graph, isIncomplete: capped, reasons: capped ? ['budget'] : [],
      items: Array.from({ length: repeats }, (_, i) => shift(i)).flat()
    })
    const focused = queryHintGraphSchema(sql).parse({ ...graph, items: shift(repeats) })
    const f = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'statement',
      'textEditor.queryHints.maxItems': 100
    }, 1, { text: sql, graph: initial })
    f.slot.setVisible(true)
    f.editor.setPosition({ lineNumber: repeats + 1, column: 8 })
    return { ...f, focused, start: prefix.length + 7 }
  }

  it('inspects a missing statement only on demand and restores earlier hints without another request', async () => {
    const f = limitedScript()
    await tick()
    expect(f.queryHints).toHaveBeenCalledOnce()
    f.queryHints.mockResolvedValueOnce({ ...f.focused, version: f.model.getVersionId() })
    expect(f.controller.inspect(tab)).toBe(true)
    expect(f.controller.inspect(tab)).toBe(true)
    await tick()
    expect(f.queryHints).toHaveBeenCalledTimes(2)
    expect(f.queryHints).toHaveBeenLastCalledWith(f.model, ['outputType'], expect.anything(), { start: f.start, end: f.start + 1 })
    expect(f.quickInput.getSnapshot().rows.map(row => row.item.label).join()).toContain('tinyint')
    f.quickInput.hide('cancel')
    f.controller.blur()
    expect(f.controller.inspect(tab)).toBe(true)
    expect(f.quickInput.visible).toBe(true)
    expect(f.queryHints).toHaveBeenCalledTimes(2)
    f.quickInput.hide('cancel')
    f.editor.setPosition({ lineNumber: 1, column: 8 })
    await tick()
    expect(f.controller.inspect(tab)).toBe(true)
    expect(f.quickInput.getSnapshot().rows.map(row => row.item.label).join()).toContain('tinyint')
    expect(f.queryHints).toHaveBeenCalledTimes(2)
  })

  it.each(['open', 'blur', 'escape', 'sibling'])('takes focus once for inspection from Results and respects later focus changes (%s)', async change => {
    const f = limitedScript()
    const sibling = f.controller.bindEditor(f.other)
    sibling.setVisible(true)
    await tick()
    f.focus.mockReturnValue(false)
    const restore = vi.spyOn(f.editor, 'focus').mockImplementation(() => { f.focus.mockReturnValue(true) })
    const held = deferred<QueryHintsResult>()
    f.queryHints.mockReturnValueOnce(held.promise)
    expect(f.controller.inspect(tab)).toBe(true)
    expect(restore).toHaveBeenCalledOnce()
    expect(f.queryHints).toHaveBeenCalledTimes(2)
    if (change === 'blur') f.controller.blur()
    if (change === 'escape') f.controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    if (change === 'sibling') {
      f.focus.mockReturnValue(false)
      vi.mocked(f.other.hasTextFocus).mockReturnValue(true)
    }
    held.resolve({ ...f.focused, version: f.model.getVersionId() })
    await tick()
    expect(f.quickInput.visible).toBe(change === 'open')
    if (change !== 'open') expect(restore).toHaveBeenCalledOnce()
    sibling.dispose()
  })

  it.each(['escape', 'blur', 'selection', 'find'])('retires pending inspection on %s even if the provider replies later', async change => {
    const f = limitedScript()
    const find = change === 'find' ? simulateFindFocus(f) : undefined
    await tick()
    const held = deferred<QueryHintsResult>()
    const missing = vi.fn()
    f.queryHints.mockReturnValueOnce(held.promise)
    expect(f.controller.inspect(tab, missing)).toBe(true)
    const signal = f.queryHints.mock.calls[1][2]
    expect(signal.aborted).toBe(false)
    find?.()
    if (change === 'escape') f.controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    if (change === 'blur') f.controller.blur()
    if (change === 'selection') f.editor.setSelection({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 8 })
    expect(signal.aborted).toBe(true)
    const reply = { ...f.focused, version: f.model.getVersionId() }
    held.resolve(reply)
    await tick()
    expect(f.quickInput.visible).toBe(false)
    expect(missing).not.toHaveBeenCalled()
    expect(f.queryHints).toHaveBeenCalledTimes(2)
    // A later explicit retry at the same caret must request a fresh slice.
    f.queryHints.mockResolvedValueOnce(reply)
    expect(f.controller.inspect(tab)).toBe(true)
    expect(f.queryHints).toHaveBeenCalledTimes(3)
    await tick()
    expect(f.quickInput.visible).toBe(true)
  })

  it.each(['ready', 'empty', 'escape'])('waits for focused wildcard resolution before inspecting (%s)', async result => {
    const sql = 'SELECT * FROM (SELECT 1 AS n) d'
    const star: QueryHintStar['star'] = { kind: 'star', id: 1, scope: 0, source: 2, span: { start: 7, end: 8 } }
    const sample = queryHintGraphSchema(sql).parse({
      provider: 'sqlserver', isIncomplete: true, reasons: ['unknownWidth'], edges: [], items: [
        { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true }, star,
        { kind: 'source', id: 2, scope: 0, span: { start: 14, end: sql.length }, local: true }
      ]
    })
    const f = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.starPreview.mode': 'always'
    }, 1, { text: sql, graph: { ...sample, items: [], reasons: ['budget'] } })
    vi.spyOn(f.editor, 'getVisibleRanges').mockReturnValue([f.model.getFullModelRange()])
    f.slot.setVisible(true)
    await tick()
    const missing = vi.fn()
    let settle!: (sites: QueryHintStar[]) => void
    f.resolveStars.mockReturnValueOnce(new Promise(resolve => { settle = resolve }))
    f.queryHints.mockResolvedValueOnce({ ...sample, version: f.model.getVersionId() })
    expect(f.controller.inspect(tab, missing)).toBe(true)
    await tick()
    expect(f.quickInput.visible).toBe(false)
    expect(missing).not.toHaveBeenCalled()
    expect(f.controller.inspect(tab, missing)).toBe(true)
    expect(missing).not.toHaveBeenCalled()
    if (result === 'escape') f.controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    settle(result === 'empty' ? [] : [{ star, qualified: false, columns: [{ name: 'n', sql: 'd.n' }] }])
    await tick()
    expect(f.quickInput.visible).toBe(result === 'ready')
    expect(missing).toHaveBeenCalledTimes(result === 'empty' ? 1 : 0)
    expect(f.queryHints).toHaveBeenCalledTimes(2)
    if (result === 'escape') {
      f.queryHints.mockResolvedValueOnce({ ...sample, version: f.model.getVersionId() })
      expect(f.controller.inspect(tab)).toBe(true)
      expect(f.queryHints).toHaveBeenCalledTimes(3)
      await tick()
    }
  })

  it.each(['caret', 'edit', 'mute', 'blur', 'restore', 'escape'])('does not reopen a displaced inspection after %s', async change => {
    const f = limitedScript()
    await tick()
    const missing = vi.fn()
    f.queryHints.mockResolvedValueOnce({ ...f.focused, version: f.model.getVersionId() })
    expect(f.controller.inspect(tab, missing)).toBe(true)
    if (change === 'caret') f.editor.setPosition({ lineNumber: 1, column: 8 })
    if (change === 'edit') f.model.setValue('SELECT 0')
    if (change === 'mute') f.controller.toggleMute(tab)
    if (change === 'blur') f.focus.mockReturnValue(false)
    if (change === 'restore') f.controller.blur()
    if (change === 'escape') f.controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    await tick()
    expect(f.quickInput.visible).toBe(false)
    expect(missing).not.toHaveBeenCalled()
  })

  it('explains the local item limit without bypassing the preference', async () => {
    const f = limitedScript(51, false)
    const missing = vi.fn()
    await tick()
    expect(f.controller.inspect(tab, missing)).toBe(false)
    expect(missing).toHaveBeenCalledWith(expect.stringContaining('Maximum Items to Display'))
    expect(f.queryHints).toHaveBeenCalledOnce()
  })

  it('explains an empty inspector without carrying the reason across an edit', async () => {
    const f = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteReferences.mode': 'always'
    }, 1, { text: cte, graph: partial })
    const { command, reportWarning } = hintCommands(f)
    const { run } = command('editor.inspectQueryHints')
    f.slot.setVisible(true)
    await tick()
    run()
    expect(reportWarning).toHaveBeenCalledExactlyOnceWith('Some hints are hidden because the editor could not resolve every reference.')
    expect(f.quickInput.visible).toBe(false)
    f.model.setValue('SELECT 1')
    run()
    expect(reportWarning).toHaveBeenLastCalledWith('There are no visible hints to inspect. Try Show Query Hints Now or check Query Hints in Options.')
    expect(f.queryHints).toHaveBeenCalledOnce()
  })

  it('UI-662 explains why a changed SQL session prevents after-run hints alongside visible hints', async () => {
    const { slot, controller, quickInput, runs } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteReferences.mode': 'always'
    }, 1, { text: cte, graph: cteGraph })
    slot.setVisible(true)
    await tick()
    runs.unverifiedSession.mockReturnValue(true)
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().message?.text).toMatch(/after-run hints.*SQL session.*new tab/i)
  })

  it('explains an incomplete reference list without hiding a proven schema or exposing source text', async () => {
    const { slot, controller, quickInput } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteSchema.mode': 'always',
      'textEditor.queryHints.cteReferences.mode': 'always'
    }, 1, { text: cte, graph: partial })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().message).toEqual({
      severity: 'info', text: 'Some hints are hidden because the editor could not resolve every reference.'
    })
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['c · View Schema'])
    quickInput.accept(0)
    expect(quickInput.getSnapshot().message).toBeUndefined()
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['1. n · int'])
  })

  it('keeps the chosen schema action when projection labels push a lower priority reference list past the cap', async () => {
    const prefix = cte + ';\r\nSELECT '
    const sql = prefix + Array(50).fill('1').join(', ')
    const combined = queryHintGraphSchema(sql).parse({
      ...cteGraph, items: [...cteGraph.items,
        { kind: 'scope', id: 5, span: { start: sql.lastIndexOf('SELECT'), end: sql.length }, returnsRows: true },
        ...Array.from({ length: 50 }, (_, i) => ({
          kind: 'output', id: 6 + i, scope: 5, ordinal: 1 + i, form: 'literal',
          span: { start: prefix.length + 3 * i, end: prefix.length + 3 * i + 1 },
          type: { value: { base: 'int' }, evidence: 'inferred' }, nullable: { value: false, evidence: 'inferred' }
        }))
      ]
    })
    const { slot, controller, quickInput } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.maxItems': 100,
      'textEditor.queryHints.outputType.mode': 'always', 'textEditor.queryHints.nullability.mode': 'always',
      'textEditor.queryHints.nullability.states': 'both',
      'textEditor.queryHints.cteReferences.mode': 'always', 'textEditor.queryHints.cteReferences.priority': 0,
      'textEditor.queryHints.cteSchema.mode': 'always', 'textEditor.queryHints.cteSchema.priority': 100
    }, 1, { text: sql, graph: combined })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    const rows = quickInput.getSnapshot().rows.map(row => row.item.label)
    expect(rows).toHaveLength(100)
    expect(rows).not.toContain('c · 2 references')
    expect(rows[0]).toBe('c · View Schema')
    quickInput.accept(0)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['1. n · int'])
  })

  it('preserves the schema list across editor reflow when the visible wildcard sites are unchanged', async () => {
    const sql = cte.replace('a.n', '*  ')
    const start = sql.indexOf('*')
    const wildcard = queryHintGraphSchema(sql).parse({
      ...cteGraph, isIncomplete: true, reasons: ['unknownWidth'],
      items: [...cteGraph.items, { kind: 'star', id: 5, scope: 0, span: { start, end: start + 1 } }]
    })
    const { slot, editor, controller, quickInput } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteSchema.mode': 'always',
      'textEditor.queryHints.starCount.mode': 'always'
    }, 1, { text: sql, graph: wildcard })
    const ranges = vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([new monaco.Range(1, 1, 2, 25)])
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    const session = quickInput.getSnapshot().session
    ranges.mockClear()
    editor.layout({ width: 740, height: 210 })
    await tick()
    expect(ranges).toHaveBeenCalled()
    expect(quickInput.getSnapshot()).toMatchObject({ session, visible: true, rows: [{ item: { label: '1. n · int' } }] })
  })

  it('keeps schema type detail independent from the projection label and from reference navigation', async () => {
    const { slot, controller, quickInput, queryHints, settings, execute } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteSchema.mode': 'always'
    }, 1, { text: cte, graph: cteGraph })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['1. n · int'])
    settings.set({ 'textEditor.queryHints.cteSchema.typeDetail': false })
    expect(quickInput.visible).toBe(false)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['1. n'])
    settings.set({ 'textEditor.queryHints.cteSchema.mode': 'off', 'textEditor.queryHints.cteReferences.mode': 'always',
      'textEditor.queryHints.cteReferences.list': false })
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    expect(quickInput.visible).toBe(false)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(queryHints.mock.calls.map(call => call[1])).toEqual([['cteSchema'], ['cteReferences']])
  })

  it.each(['sqlserver', 'bigquery'] as const)('grants %s Peek the original path and position, with no passive action', async provider => {
    const path = [provider === 'sqlserver' ? 'Sales' : 'sales-one', 'dbo', 't']
    const sample = queryHintGraphSchema(text).parse({ ...graph, provider, items: [...graph.items,
      { kind: 'source', id: 2, scope: 0, usage: 'read', name: { value: 't', evidence: 'syntax' },
        span: { start: 14, end: 15 }, object: { path, kind: 'table' } }] })
    const { editor, slot, model, controller, quickInput, peek, queryHints, execute, doc } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.objectPeek.mode': 'always'
    }, 1, { text, graph: sample })
    doc.provider = provider
    const reveal = vi.spyOn(editor, 'revealPositionInCenterIfOutsideViewport')
    const caret = editor.getPosition()
    slot.setVisible(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(['objectPeek'])
    expect(peek).not.toHaveBeenCalled()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    expect(execute).toHaveBeenCalledOnce()
    expect(peek).toHaveBeenCalledOnce()
    const [mode, place, , current, node] = peek.mock.calls[0]
    expect(mode).toBe('card')
    expect(place.editor).toBe(editor)
    expect(place.model).toBe(model)
    expect(place.position).toEqual(model.getPositionAt(14))
    expect(reveal).toHaveBeenCalledWith(place.position)
    expect(editor.getPosition()).toEqual(caret)
    expect(node?.ref).toMatchObject({ object: provider === 'sqlserver'
      ? { kind: 'table', database: path[0], schema: path[1], name: path[2] }
      : { kind: 'bqTable', project: path[0], dataset: path[1], name: path[2] } })
    expect(current?.()).toBe(true)
    controller.toggleMute(tab)
    expect(current?.()).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
    expect(controller.setMode(tab, 'objectIndexes', 'always')).toBe(provider === 'sqlserver')
  })
})

const insert = 'INSERT INTO t(a) SELECT b'
const traceGraph = queryHintGraphSchema(insert).parse({
  provider: 'sqlserver', isIncomplete: false, reasons: [],
  items: [
    { kind: 'scope', id: 0, span: { start: 0, end: insert.length }, destination: ['t'] },
    { kind: 'target', id: 1, ordinal: 1, scope: 0, span: { start: 14, end: 15 }, name: { value: 'a', evidence: 'syntax' } },
    { kind: 'output', id: 2, ordinal: 1, scope: 0, span: { start: 24, end: 25 }, name: { value: 'b', evidence: 'syntax' } }
  ],
  edges: [{ from: 2, to: 1, kind: 'assigns', evidence: 'syntax' }]
})

function traceFixture(prefs: Partial<SettingsValues> = {}, limit?: number) {
  const setup = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.trace.mode': 'always',
    'textEditor.queryHints.ctePreview.mode': 'off', ...prefs
  }, 1, { text: insert, graph: traceGraph, limit })
  setup.editor.setPosition({ lineNumber: 1, column: 15 })
  setup.slot.setVisible(true)
  const highlights = (owner = setup.editor) =>
    owner.getLineDecorations(1)?.filter(d => d.options.className?.includes('query-hint-trace-'))
  return { ...setup, highlights }
}

function cteSample(extraSources = '') {
  const text = 'WITH c AS (SELECT 1 AS n) SELECT n FROM c' + extraSources
  const span = { start: 5, end: text.indexOf(')') + 1 }
  return { text, graph: { ...graph, items: [], ctePreviews: [{
    name: 'c', identifier: { start: 5, end: 6 }, span, statement: { start: 0, end: text.length },
    definitions: [span], verifiedDependencies: false
  }] } }
}

it.each([' ', '\t', ''])('keeps the CTE preview at a statement boundary only before whitespace (separator %j)', async separator => {
  const first = cteSample(';')
  const { slot, editor, controller, quickInput } = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.ctePreview.mode': 'statement'
  }, 1, { ...first, text: first.text + separator + 'SELECT 2' })
  slot.setVisible(true)
  await tick()
  expect(controller.inspect(tab)).toBe(true)
  expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['Preview CTE c · up to 100 rows'])
  quickInput.hide('cancel')
  editor.setPosition({ lineNumber: 1, column: first.text.length + 1 })
  await tick()
  expect(controller.inspect(tab)).toBe(separator !== '')
})

async function runAndPreviewFixture() {
  const sample = cteSample()
  sample.graph.ctePreviews[0].verifiedDependencies = true
  const setup = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.ctePreview.mode': 'always',
    'textEditor.queryHints.run.mode': 'always', 'textEditor.queryHints.run.readsOnly': false
  }, 1, { ...sample, connected: true })
  const { slot, controller, editor, doc, queries, quickInput } = setup
  Object.assign(doc, { database: 'Sales' })
  Object.assign(queries, { canRunCte: () => true })
  editor.setPosition({ lineNumber: 1, column: 12 })
  slot.setVisible(true)
  await tick()
  const chooseRun = () => {
    expect(controller.inspect(tab)).toBe(true)
    const run = quickInput.getSnapshot().rows.findIndex(row => row.item.label === 'Run This Statement')
    expect(run).toBeGreaterThanOrEqual(0)
    quickInput.accept(run)
  }
  return { ...setup, chooseRun }
}

async function runWithHistoryFixture() {
  const setup = await runAndPreviewFixture()
  const { settings, publishRun, model, controller, quickInput } = setup
  settings.set({ 'environment.queryHistory.enabled': true, 'textEditor.queryHints.viewHistory.mode': 'always' })
  publishRun({ queryId: 'one', provider: 'sqlserver', kind: 'select', span: { start: 0, end: model.getValueLength() },
    completedAt: Date.now(), elapsedMs: 42, historyId: crypto.randomUUID(), truncated: false })
  await tick()
  const chooseHistory = () => {
    expect(controller.inspect(tab)).toBe(true)
    const index = quickInput.getSnapshot().rows.findIndex(row => row.item.label === 'View in Query History')
    expect(index).toBeGreaterThanOrEqual(0)
    quickInput.accept(index)
  }
  return { ...setup, chooseHistory }
}

it.each(['Run', 'Preview CTE'])('keeps a delayed history reply from interrupting a newer %s review', async next => {
  const { controller, runs, notify, queries, chooseRun, chooseHistory } = await runWithHistoryFixture()
  const pending = deferred<void>()
  runs.openHistory.mockImplementationOnce(async (_id, _query, allowed) => {
    await pending.promise
    return allowed()
  })
  chooseHistory()
  expect(runs.openHistory.mock.calls[0][2]()).toBe(true)
  const review = next === 'Run' ? chooseRun() : controller.previewCte(tab)
  await tick()
  const prompt = controller.runReview.getSnapshot()!
  expect(prompt.action).toBe(next === 'Run' ? 'Run Statement' : 'Run Preview')
  pending.resolve()
  await expect(runs.openHistory.mock.results[0].value).resolves.toBe(false)
  await tick()
  expect(controller.runReview.getSnapshot()).toBe(prompt)
  expect(notify).not.toHaveBeenCalled()
  controller.runReview.cancel()
  await review
  expect(queries.execute).not.toHaveBeenCalled()
})

it('retires an older Run resolution when a history lookup starts without switching tabs', async () => {
  const { controller, runs, queries, chooseRun, chooseHistory, resolvePositioned } = await runWithHistoryFixture()
  const resolve = resolvePositioned.getMockImplementation()!
  const pending = deferred<void>()
  resolvePositioned.mockImplementationOnce(async () => { await pending.promise; return resolve() })
  chooseRun()
  await tick()
  expect(resolvePositioned).toHaveBeenCalledOnce()
  chooseHistory()
  pending.resolve()
  await tick()
  expect(runs.openHistory.mock.calls[0][2]()).toBe(true)
  expect(controller.runReview.getSnapshot()).toBeUndefined()
  expect(queries.execute).not.toHaveBeenCalled()
})

it.each(['unchanged', 'reveal', 'hold', 'Run', 'Preview CTE'])('rechecks a delayed Check BigQuery Plan before navigating (%s)', async next => {
  const sample = cteSample()
  const review = next === 'Run' || next === 'Preview CTE'
  const { controller, slot, doc, editor, runs, publishRun, quickInput, queries, notify } = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.viewPlan.mode': review ? 'always' : 'onDemand',
    'textEditor.queryHints.duration.mode': 'always', 'textEditor.queryHints.hold': 'ctrlAlt',
    'textEditor.queryHints.run.mode': next === 'Run' ? 'always' : 'off', 'textEditor.queryHints.run.readsOnly': false,
    'textEditor.queryHints.ctePreview.mode': next === 'Preview CTE' ? 'always' : 'off'
  }, 1, { ...sample, connected: true })
  doc.provider = 'bigquery'
  editor.setPosition({ lineNumber: 1, column: 12 })
  slot.setVisible(true)
  publishRun({ queryId: 'one', provider: 'bigquery', kind: 'select', span: { start: 0, end: sample.text.length },
    completedAt: Date.now(), elapsedMs: 42, truncated: false, planStatement: 'SELECT',
    job: { connectionId: doc.connectionId!, project: 'sales-demo', location: 'US', jobId: 'job' } })
  const hold = new KeyboardEvent('keydown', { key: 'Alt', altKey: true, ctrlKey: true })
  vi.spyOn(hold, 'getModifierState').mockImplementation(key => key === 'Alt' || key === 'Control')
  if (next === 'hold') controller.handleKeyDown(hold)
  else if (!review) controller.toggleReveal(tab)
  await tick(450)
  const choose = (label: string) => {
    expect(controller.inspect(tab)).toBe(true)
    const index = quickInput.getSnapshot().rows.findIndex(row => row.item.label === label)
    expect(index).toBeGreaterThanOrEqual(0)
    quickInput.accept(index)
  }
  const pending = deferred<void>(), navigate = vi.fn()
  runs.openJobPlan.mockImplementationOnce(async (_tab, _query, allowed) => {
    await pending.promise
    if (!allowed()) return false
    navigate()
    return true
  })
  choose('Check BigQuery Plan')
  expect(runs.openJobPlan.mock.calls[0][2]()).toBe(true)
  if (review) {
    choose(next === 'Run' ? 'Run This Statement' : 'Preview CTE c · up to 100 rows')
    await tick()
    expect(controller.runReview.getSnapshot()?.title).toBe(next === 'Run' ? 'Review SELECT' : 'Preview CTE c')
    expect(runs.openJobPlan.mock.calls[0][2]()).toBe(false)
    controller.runReview.cancel()
  } else if (next === 'hold') {
    controller.handleKeyUp(new KeyboardEvent('keyup', { key: 'Alt' }))
    expect(controller.isRevealed(tab)).toBe(false)
    controller.handleKeyDown(hold)
  } else if (next === 'reveal') {
    controller.toggleReveal(tab)
    expect(controller.isRevealed(tab)).toBe(false)
    controller.toggleReveal(tab)
  }
  await tick(450)
  // The same receipt, caret and visibility have returned, even after cancelling a newer review.
  expect(controller.isRevealed(tab)).toBe(!review)
  expect(controller.runReview.getSnapshot()).toBeUndefined()
  pending.resolve()
  await expect(runs.openJobPlan.mock.results[0].value).resolves.toBe(next === 'unchanged')
  await tick()
  expect(navigate).toHaveBeenCalledTimes(next === 'unchanged' ? 1 : 0)
  expect(queries.execute).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()
})

it('retires a resolving Run even when a newer Preview CTE is cancelled at the same caret', async () => {
  const { controller, queries, resolvePositioned, chooseRun } = await runAndPreviewFixture()
  const resolve = resolvePositioned.getMockImplementation()!
  const pending = deferred<void>()
  resolvePositioned.mockImplementationOnce(async () => { await pending.promise; return resolve() })
  chooseRun()
  await tick()
  expect(resolvePositioned).toHaveBeenCalledOnce()
  const preview = controller.previewCte(tab)
  expect(controller.runReview.getSnapshot()?.title).toBe('Preview CTE c')
  controller.runReview.cancel()
  await preview
  pending.resolve()
  await tick()
  expect(controller.runReview.getSnapshot()).toBeUndefined()
  expect(queries.execute).not.toHaveBeenCalled()
})

it.each(['Run', 'Preview CTE'])('retires the %s dispatch grant as soon as the other action starts', async first => {
  const { controller, queries, chooseRun } = await runAndPreviewFixture()
  const pending = deferred<void>(), current = vi.fn()
  queries.execute.mockImplementationOnce(async (_id, _preview, _rerun, args) => {
    queries.version++
    queries.notify()
    current(args.lens.current())
    await pending.promise
    current(args.lens.current())
  })
  const preview = () => controller.previewCte(tab)
  const runFirst = first === 'Run'
  const firstReview = runFirst ? chooseRun() : preview()
  await tick()
  const request = controller.runReview.getSnapshot()!
  expect(request.action).toBe(runFirst ? 'Run Statement' : 'Run Preview')
  controller.runReview.answer(request, true)
  await tick()
  expect(current.mock.calls).toEqual([[true]])
  const secondReview = runFirst ? preview() : chooseRun()
  await tick()
  expect(controller.runReview.getSnapshot()?.action).toBe(runFirst ? 'Run Preview' : 'Run Statement')
  controller.runReview.cancel()
  pending.resolve()
  await tick()
  await Promise.all([firstReview, secondReview])
  expect(current.mock.calls).toEqual([[true], [false]])
  expect(queries.execute).toHaveBeenCalledOnce()
})

it('offers CTE inspection only at a visible definition and revokes its keyboard command on change', async () => {
  const sample = cteSample()
  const { slot, controller, editor, model, queryHints, settings } = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.ctePreview.rows': 13
  }, 1, sample)
  slot.setVisible(true)
  editor.setPosition({ lineNumber: 1, column: 12 })
  await tick()
  expect(queryHints).not.toHaveBeenCalled()
  expect(controller.canPreviewCte(tab)).toBe(false)
  controller.toggleReveal(tab)
  await tick()
  expect(queryHints.mock.calls[0][1]).toEqual(['ctePreview'])
  expect(controller.canPreviewCte(tab)).toBe(true)
  const preview = vi.spyOn(previewActions, 'reviewCte')
  const ask = vi.spyOn(controller.runReview, 'ask').mockResolvedValue(false)
  await controller.previewCte(tab)
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Preview CTE c', sql: 'WITH\nc AS (SELECT 1 AS n)\nSELECT TOP (13) * FROM [c];' }))
  expect(ask.mock.calls[0][0].action).toBeUndefined()
  const owns = preview.mock.calls[0][9]
  expect(owns(0)).toBe(true)
  controller.setMode(tab, 'ctePreview', 'off')
  controller.restoreModes(tab)
  await tick()
  expect(owns(0)).toBe(false)
  editor.setPosition({ lineNumber: 1, column: sample.text.length })
  await tick()
  expect(controller.canPreviewCte(tab)).toBe(false)
  editor.setPosition({ lineNumber: 1, column: 12 })
  await tick()
  expect(controller.canPreviewCte(tab)).toBe(true)
  settings.set({ 'textEditor.queryHints.ctePreview.mode': 'off' })
  expect(controller.canPreviewCte(tab)).toBe(false)
  model.setValue('SELECT 2')
  await controller.previewCte(tab)
  expect(ask).toHaveBeenCalledOnce()
})

it('checks the live CTE selection before the next paint without blocking on a pending Describe refresh', async () => {
  const sample = cteSample()
  const { slot, controller, editor, documents, queries } = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.ctePreview.mode': 'always',
    'textEditor.queryHints.describeSchema.mode': 'always'
  }, 1, { ...sample, connected: true })
  editor.setPosition({ lineNumber: 1, column: 12 })
  slot.setVisible(true)
  await tick()
  const ask = vi.spyOn(controller.runReview, 'ask').mockResolvedValue(false)
  documents.notify()
  expect(controller.canPreviewCte(tab)).toBe(true)
  await controller.previewCte(tab)
  editor.setPosition({ lineNumber: 1, column: sample.text.length })
  expect(controller.canPreviewCte(tab)).toBe(false)
  await controller.previewCte(tab)
  expect(ask).toHaveBeenCalledOnce()
  expect(queries.execute).not.toHaveBeenCalled()
})

it('releases a transient CTE review with its editor and cannot cancel a later review', async () => {
  const { slot, controller, editor, queries } = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.ctePreview.mode': 'always'
  }, 1, cteSample())
  editor.setPosition({ lineNumber: 1, column: 12 })
  slot.setVisible(true)
  await tick()
  const first = controller.previewCte(tab)
  const old = controller.runReview.getSnapshot()!
  expect(old.title).toBe('Preview CTE c')
  slot.setVisible(false)
  expect(controller.runReview.getSnapshot()).toBeUndefined()
  slot.setVisible(true)
  await tick()
  const second = controller.previewCte(tab)
  const live = controller.runReview.getSnapshot()!
  expect(live).toBeDefined()
  controller.runReview.answer(old, true)
  expect(controller.runReview.getSnapshot()).toBe(live)
  controller.runReview.cancel()
  await Promise.all([first, second])
  expect(queries.execute).not.toHaveBeenCalled()
})

it('keeps the keyboard preview tied to its retained action when Peek and CTE labels compete for space', async () => {
  const names = Array.from({ length: 50 }, (_, i) => 't' + i)
  const sample = cteSample(names.map(name => ', dbo.' + name).join(''))
  const sql = sample.text
  const objects = queryHintGraphSchema(sql).parse({ ...graph, items: [
    { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
    ...names.map((name, i) => {
      const start = sql.indexOf('dbo.' + name)
      return { kind: 'source', id: i + 1, scope: 0, usage: 'read', name: { value: name, evidence: 'syntax' },
        span: { start, end: start + 4 + name.length }, object: { path: ['Sales', 'dbo', name], kind: 'table' } }
    })
  ] })
  const { slot, controller, editor, settings, peek, queries } = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.maxItems': 100,
    'textEditor.queryHints.objectKind.mode': 'always', 'textEditor.queryHints.objectPeek.mode': 'always',
    'textEditor.queryHints.ctePreview.mode': 'always', 'textEditor.queryHints.ctePreview.priority': 100
  }, 1, { text: sql, graph: { ...sample.graph, ...objects } })
  editor.setPosition({ lineNumber: 1, column: 12 })
  slot.setVisible(true)
  await tick()
  const ask = vi.spyOn(controller.runReview, 'ask').mockResolvedValue(false)
  expect(controller.canPreviewCte(tab)).toBe(true)
  await controller.previewCte(tab)
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Preview CTE c' }))
  settings.set({ 'textEditor.queryHints.ctePreview.priority': 0 })
  await tick()
  expect(controller.canPreviewCte(tab)).toBe(false)
  await controller.previewCte(tab)
  expect(ask).toHaveBeenCalledOnce()
  expect(peek).not.toHaveBeenCalled()
  expect(queries.execute).not.toHaveBeenCalled()
})

function hintCommands({ controller, documents }: Pick<ReturnType<typeof fixture>, 'controller' | 'documents'>) {
  const reportWarning = vi.fn()
  type Command = { run(): void; when(): boolean }
  const specs = new Map<string, Command>()
  const commands = { reportWarning, register(id: string, spec: Command) {
    specs.set(id, spec)
    return { dispose() {} }
  } }
  const registration = editorContribution({ commands, documents, queryHints: controller } as unknown as Parameters<typeof editorContribution>[0])
  onTestFinished(() => registration.dispose())
  return { reportWarning, command: (id: string) => specs.get(id)! }
}

describe('column trace in Monaco', () => {
  it.each(['open', 'lost focus', 'blur and return'])('inspects a command-only trace from Results on the first invocation (%s)', async change => {
    const f = traceFixture({ 'textEditor.queryHints.trace.trigger': 'command' })
    await tick()
    f.focus.mockReturnValue(false)
    const restore = vi.spyOn(f.editor, 'focus').mockImplementation(() => { f.focus.mockReturnValue(true) })
    const held = deferred<QueryHintsResult>()
    f.queryHints.mockReturnValueOnce(held.promise)
    const { command, reportWarning } = hintCommands(f)
    const inspect = command('editor.inspectQueryTrace')
    expect(inspect.when()).toBe(true)
    inspect.run()
    expect(restore).toHaveBeenCalledOnce()
    await tick()
    expect(f.queryHints).toHaveBeenCalledOnce()
    expect(f.quickInput.visible).toBe(false)
    if (change !== 'open') f.focus.mockReturnValue(false)
    if (change === 'blur and return') {
      f.controller.blur()
      f.focus.mockReturnValue(true)
    }
    held.resolve({ ...traceGraph, version: f.model.getVersionId() })
    await tick()
    expect(reportWarning).not.toHaveBeenCalled()
    expect(f.quickInput.visible).toBe(change === 'open')
    if (change === 'open') expect(f.quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['Destination 1 · a', 'Output 1 · b'])
    else expect(restore).toHaveBeenCalledOnce()
  })

  it.each(['linked', 'unlinked'])('retires late %s trace feedback when a newer command palette is canceled', async outcome => {
    const f = traceFixture({ 'textEditor.queryHints.trace.trigger': 'command' })
    const held = deferred<QueryHintsResult>()
    f.queryHints.mockReturnValueOnce(held.promise)
    const restore = vi.spyOn(f.editor, 'focus')
    const { command, reportWarning } = hintCommands(f)
    const inspect = command('editor.inspectQueryTrace')
    const palette = () => f.quickInput.show({
      purpose: 'commands', ariaLabel: 'Command Palette', placeholder: 'Commands', noun: 'commands',
      items: [{ id: 'inspect', label: 'Inspect Column Trace' }], onDidAccept: () => inspect.run()
    })
    palette()
    f.quickInput.accept(0)
    await tick()
    expect(f.queryHints).toHaveBeenCalledOnce()
    f.focus.mockReturnValue(false)
    palette()
    f.quickInput.hide('cancel')
    f.focus.mockReturnValue(true)
    const linked = outcome === 'linked'
    held.resolve({ ...traceGraph, version: f.model.getVersionId(), edges: linked ? traceGraph.edges : [] })
    await tick()
    expect(f.quickInput.visible).toBe(false)
    expect(reportWarning).not.toHaveBeenCalled()
    expect(f.controller.hasTrace(tab)).toBe(linked)
    palette()
    f.quickInput.accept(0)
    expect(f.quickInput.visible).toBe(linked)
    expect(reportWarning).toHaveBeenCalledTimes(linked ? 0 : 1)
    expect(restore).not.toHaveBeenCalled()
    expect(f.queryHints).toHaveBeenCalledOnce()
  })

  it.each(['linked', 'unlinked', 'regular command'])('retires only pending inspection feedback on text blur inside Monaco (%s)', async outcome => {
    const f = traceFixture({ 'textEditor.queryHints.trace.trigger': 'command' })
    const find = simulateFindFocus(f)
    const held = deferred<QueryHintsResult>()
    f.queryHints.mockReturnValueOnce(held.promise)
    const { command, reportWarning } = hintCommands(f)
    const regular = outcome === 'regular command'
    f.controller.toggleReveal(tab)
    command(regular ? 'editor.traceQueryColumn' : 'editor.inspectQueryTrace').run()
    await tick()
    expect(f.queryHints).toHaveBeenCalledOnce()
    find()
    const linked = outcome === 'linked'
    held.resolve({ ...traceGraph, version: f.model.getVersionId(), edges: linked ? traceGraph.edges : [] })
    await tick()
    expect(f.quickInput.visible).toBe(false)
    expect(reportWarning).toHaveBeenCalledTimes(regular ? 1 : 0)
    expect(f.controller.hasTrace(tab)).toBe(linked)
    expect(f.controller.isRevealed(tab)).toBe(true)
  })

  it.each(['cold', 'warm'])('does not inspect a %s trace if restoring editor focus changes the selection', async state => {
    const f = traceFixture({ 'textEditor.queryHints.trace.trigger': 'command' })
    if (state === 'warm') {
      expect(f.controller.trace(tab)).toBe(true)
      await tick()
      expect(f.controller.hasTrace(tab)).toBe(true)
    }
    f.focus.mockReturnValue(false)
    vi.spyOn(f.editor, 'focus').mockImplementation(() => {
      f.focus.mockReturnValue(true)
      f.editor.setPosition({ lineNumber: 1, column: 25 })
    })
    expect(f.controller.inspectTrace(tab)).toBe(false)
    await tick()
    expect(f.queryHints).toHaveBeenCalledTimes(state === 'warm' ? 1 : 0)
    expect(f.quickInput.visible).toBe(false)
  })

  it('issues a single command-only request, steps in both directions and restores the exact origin selection', async () => {
    const { editor, model, queryHints, controller, quickInput, highlights, other } = traceFixture({
      'textEditor.queryHints.trace.mode': 'onDemand', 'textEditor.queryHints.trace.trigger': 'command',
      'textEditor.queryHints.trace.style': 'outline', 'textEditor.queryHints.trace.detail': 'detailed'
    })
    const version = model.getVersionId()
    const origin = new monaco.Selection(1, 16, 1, 15)
    editor.setSelection(origin)
    await tick()
    expect(queryHints).not.toHaveBeenCalled()
    expect(controller.inspectTrace(tab)).toBe(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(['trace'])
    expect(highlights()?.map(d => d.options.className)).toEqual(['query-hint-trace-outline query-hint-trace-origin', 'query-hint-trace-outline'])
    expect(highlights(other)).toHaveLength(0)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['Destination 1 · a', 'Output 1 · b'])
    expect(quickInput.getSnapshot().rows[1].item.description).toContain('Hop 1')
    quickInput.accept(1)
    await tick()
    expect(editor.getPosition()?.column).toBe(25)
    expect(controller.canStepTrace(tab)).toBe(true)
    expect(controller.stepTrace(tab, -1)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    expect(controller.stepTrace(tab, 1)).toBe(true)
    await tick()
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    expect(model.getVersionId()).toBe(version)
    expect(queryHints).toHaveBeenCalledOnce()
    editor.setPosition({ lineNumber: 1, column: 25 })
    await tick()
    expect(highlights()).toHaveLength(0)
  })

  function crossStatementTrace() {
    const first = 'CREATE TABLE #t(n int);'
    const sql = first + '\n'.repeat(40) + 'SELECT n FROM #t'
    const start = sql.indexOf('SELECT')
    const at = (start: number, length = 1) => ({ start, end: start + length })
    const page = queryHintGraphSchema(sql).parse({
      ...graph, items: [
        { kind: 'scope', id: 0, declarationKind: 'temp', declaration: '#t', identifier: at(first.indexOf('#t'), 2), span: at(0, first.length) },
        { kind: 'output', id: 1, scope: 0, ordinal: 1, name: { value: 'n', evidence: 'syntax' }, span: at(first.indexOf('(') + 1) },
        { kind: 'scope', id: 2, returnsRows: true, span: { start, end: sql.length } },
        { kind: 'output', id: 3, scope: 2, ordinal: 1, form: 'column', span: at(start + 7), relation: 4,
          origin: ['#t', 'n'], type: { value: { base: 'int' }, evidence: 'syntax' } },
        { kind: 'source', id: 4, scope: 2, usage: 'read', definitionId: 0, span: at(sql.lastIndexOf('#t'), 2) }
      ], edges: [{ kind: 'contributes', from: 1, to: 3, evidence: 'syntax' }]
    })
    return { sql, page, focus: at(start + 7) }
  }

  it.each(['ready', 'move', 'escape'])('recovers an inspected projection when a command first enables trace (%s)', async outcome => {
    const { sql, page, focus } = crossStatementTrace()
    const capped = { ...graph, isIncomplete: true, reasons: ['budget'], items: [] } satisfies typeof graph
    const { controller, slot, editor, queryHints, quickInput, model } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.trace.mode': 'always', 'textEditor.queryHints.trace.trigger': 'command'
    }, 1, { text: sql, graph: capped })
    const version = model.getVersionId(), origin = model.getPositionAt(focus.start)
    editor.setPosition(origin)
    slot.setVisible(true)
    await tick()
    queryHints.mockResolvedValueOnce({ ...page, version, edges: [] })
    expect(controller.inspect(tab)).toBe(true)
    await tick()
    expect(queryHints).toHaveBeenLastCalledWith(model, ['outputType'], expect.anything(), focus)
    expect(quickInput.visible).toBe(true)
    quickInput.hide('cancel')
    const missing = vi.fn(), held = deferred<QueryHintsResult>()
    queryHints.mockResolvedValueOnce({ ...capped, version }).mockReturnValueOnce(held.promise)
    expect(controller.trace(tab, missing)).toBe(true)
    await tick()
    expect(queryHints).toHaveBeenLastCalledWith(model, ['outputType', 'trace'], expect.anything(), focus)
    if (outcome === 'ready') expect(controller.trace(tab, missing)).toBe(true)
    if (outcome === 'move') editor.setPosition({ lineNumber: 2, column: 1 })
    if (outcome === 'escape') controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(queryHints.mock.calls[3][2].aborted).toBe(outcome !== 'ready')
    held.resolve({ ...page, version })
    await tick()
    expect(missing).not.toHaveBeenCalled()
    // Escape also retires explicit trace demand and requests the regular graph.
    expect(queryHints).toHaveBeenCalledTimes(outcome === 'escape' ? 5 : 4)
    expect(controller.stepTrace(tab, 1)).toBe(outcome === 'ready')
    if (outcome === 'ready') {
      expect(editor.getPosition()?.lineNumber).toBe(1)
      expect(controller.returnTrace(tab)).toBe(true)
      expect(editor.getPosition()).toEqual(origin)
    }
  })

  it.each(['escape', 'move', 'edit'])('keeps a focused trace through an offscreen definition and retires it on %s', async exit => {
    const { sql, page } = crossStatementTrace()
    const { controller, slot, editor, queryHints, quickInput, model } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.trace.mode': 'always', 'textEditor.queryHints.trace.pin': exit !== 'move'
    }, 1, { text: sql, graph: { ...graph, isIncomplete: true, reasons: ['budget'], items: [] } })
    const origin = new monaco.Selection(41, 9, 41, 8)
    editor.setSelection(origin)
    slot.setVisible(true)
    await tick()
    queryHints.mockResolvedValueOnce({ ...page, version: model.getVersionId() })
    expect(controller.inspect(tab)).toBe(true)
    await tick()
    expect(quickInput.visible).toBe(true)
    quickInput.hide('cancel')
    expect(controller.trace(tab)).toBe(true)
    const reveal = vi.spyOn(editor, 'revealRangeInCenterIfOutsideViewport')
    expect(controller.stepTrace(tab, 1)).toBe(true)
    await tick()
    expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ startLineNumber: 1 }))
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    expect(controller.inspectTrace(tab)).toBe(true)
    quickInput.accept(1)
    await tick()
    expect(editor.getPosition()?.lineNumber).toBe(1)
    expect(controller.canStepTrace(tab)).toBe(true)
    expect(queryHints).toHaveBeenCalledTimes(2)
    if (exit === 'escape') controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    if (exit === 'move') editor.setPosition({ lineNumber: 2, column: 1 })
    if (exit === 'edit') model.setValue('SELECT 0')
    expect(controller.returnTrace(tab)).toBe(false)
    if (exit !== 'edit') {
      editor.setSelection(origin)
      expect(controller.inspect(tab)).toBe(true)
      expect(queryHints).toHaveBeenCalledTimes(3)
      await tick()
    }
  })

  it('inspects a focused trace definition without replacing its page for a missing Run action', async () => {
    const { sql, page, focus } = crossStatementTrace()
    const capped = { ...graph, isIncomplete: true, reasons: ['budget'], items: [] } satisfies typeof graph
    const { controller, slot, editor, queryHints, quickInput, model } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.tempSchema.mode': 'always', 'textEditor.queryHints.tempSchema.atDeclaration': true,
      'textEditor.queryHints.trace.mode': 'always', 'textEditor.queryHints.trace.pin': false,
      'textEditor.queryHints.run.mode': 'always'
    }, 1, { text: sql, graph: capped, connected: true })
    const full = { ...capped, version: model.getVersionId(), attachSequence: 1 }
    const focused = { ...full, ...queryHintGraphSchema(sql).parse({
      ...page, isIncomplete: true, reasons: ['budget'],
      items: page.items.map(item => item.id === 0 ? { ...item, columnsComplete: true } : item)
    }) }
    queryHints.mockResolvedValueOnce(full).mockResolvedValueOnce(focused)
    const origin = model.getPositionAt(focus.start)
    editor.setPosition(origin)
    slot.setVisible(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toContain('run')
    expect(controller.inspect(tab)).toBe(true)
    await tick()
    expect(quickInput.visible).toBe(true)
    quickInput.hide('cancel')
    expect(controller.trace(tab)).toBe(true)
    expect(controller.stepTrace(tab, 1)).toBe(true)
    await tick()
    expect(editor.getPosition()?.lineNumber).toBe(1)
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().rows.some(row => row.item.label.includes('View Schema'))).toBe(true)
    expect(queryHints).toHaveBeenCalledTimes(2)
    quickInput.hide('cancel')
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getPosition()).toEqual(origin)

    // Moving there by hand releases the page. The next request starts from the whole graph.
    const target = page.items[1].span
    editor.setPosition(model.getPositionAt(target.start))
    await tick()
    queryHints.mockResolvedValueOnce({ ...focused, items: focused.items.slice(0, 2), edges: [] })
    expect(controller.inspect(tab)).toBe(true)
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(3)
    expect(queryHints).toHaveBeenLastCalledWith(model, expect.anything(), expect.anything(), target)
    expect(quickInput.getSnapshot().rows.some(row => row.item.label.includes('View Schema'))).toBe(true)
  })

  it.each([true, false])('recovers a command trace after inspecting a Run supplement only if the new graph loses the statement (%s)', async missing => {
    // More than 100 Run links. At 501 statements adding the two operands per output also exceeds 2,000 nodes.
    const statement = 'SELECT 1+2 AS total;'
    const sql = statement + ('\n' + statement).repeat(missing ? 500 : 100)
    const span = { start: 0, end: statement.length }
    const projection = queryHintGraphSchema(sql).parse({ ...graph, items: [
      { kind: 'scope', id: 0, span, returnsRows: true },
      { kind: 'output', id: 1, ordinal: 1, scope: 0, form: 'expression', span: { start: 7, end: 10 },
        type: { value: { base: 'int' }, evidence: 'inferred' } }
    ] })
    const { editor, model, controller, slot, queryHints, quickInput } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.run.mode': 'statement', 'textEditor.queryHints.trace.mode': 'always',
      'textEditor.queryHints.trace.trigger': 'command'
    }, 1, { text: sql, graph: projection, connected: true })
    const full: QueryHintsResult = { ...projection, attachSequence: 1, version: model.getVersionId(), reasons: ['budget'], isIncomplete: true }
    const page: QueryHintsResult = { ...full, reasons: [], isIncomplete: false, executions: [{ span, kind: 'select', verifiedRead: true }] }
    const traced = queryHintGraphSchema(sql).parse({ ...projection,
      items: [...projection.items, ...[7, 9].map((start, i) => ({
        kind: 'expression', id: i + 2, scope: 0, sourceFree: true, span: { start, end: start + 1 }
      }))],
      edges: [2, 3].map(from => ({ kind: 'contributes', from, to: 1, evidence: 'syntax' }))
    })
    queryHints.mockResolvedValueOnce(full).mockResolvedValueOnce(page)
      .mockResolvedValueOnce(missing ? { ...full, items: [] } : { ...full, items: traced.items, edges: traced.edges })
      .mockResolvedValueOnce({ ...page, ...traced })
    editor.setPosition(model.getPositionAt(8))
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    await tick()
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toContain('Run This Statement')
    quickInput.hide('cancel')
    const failed = vi.fn()
    expect(controller.trace(tab, failed)).toBe(true)
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(missing ? 4 : 3)
    if (missing) expect(queryHints).toHaveBeenLastCalledWith(model, ['outputType', 'run', 'trace'], expect.anything(), { start: 8, end: 9 })
    expect(failed).not.toHaveBeenCalled()
    expect(controller.stepTrace(tab, 1)).toBe(true)
  })

  it('preserves the unpinned command hop when focused inspection adds just a Run action', async () => {
    const statement = insert + ' FROM dbo.S;', sql = statement + '\nSELECT 1;'.repeat(100)
    const span = { start: 0, end: statement.length }
    const linked = queryHintGraphSchema(sql).parse({
      ...traceGraph, items: [{ ...traceGraph.items[0], span }, ...traceGraph.items.slice(1)]
    })
    const { slot, model, editor, controller, queryHints, quickInput } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.trace.mode': 'always',
      'textEditor.queryHints.trace.trigger': 'command', 'textEditor.queryHints.trace.pin': false,
      'textEditor.queryHints.run.mode': 'statement', 'textEditor.queryHints.run.readsOnly': false
    }, 1, { text: sql, graph: linked, connected: true })
    const full = { ...linked, version: model.getVersionId(), attachSequence: 1 }
    queryHints.mockResolvedValueOnce({ ...full, isIncomplete: true, reasons: ['budget'] })
      .mockResolvedValueOnce({ ...full, items: [...linked.items], edges: [...linked.edges],
        executions: [{ span, kind: 'insert', verifiedRead: false }] })
    const origin = new monaco.Selection(1, 16, 1, 15)
    editor.setSelection(origin)
    slot.setVisible(true)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    await tick()
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['Run This Statement'])
    quickInput.hide('cancel')
    expect(editor.getPosition()?.column).toBe(25)
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    expect(queryHints).toHaveBeenCalledTimes(2)
  })

  it('keeps a pinned trace and its original selection across reveals and appearance changes', async () => {
    const { editor, controller, highlights, queryHints, settings } = traceFixture({
      'textEditor.queryHints.ctePreview.mode': 'off',
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command'
    })
    const origin = new monaco.Selection(1, 16, 1, 15)
    editor.setSelection(origin)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    settings.set({ 'textEditor.queryHints.outputType.appearance.darkColor': '#C5A4FF' })
    await tick()
    expect(highlights()).toHaveLength(2)
    expect(controller.canStepTrace(tab)).toBe(true)
    settings.set({ 'textEditor.queryHints.appearance.align': 'editor' })
    await tick()
    expect(highlights()).toHaveLength(2)
    expect(editor.getPosition()?.column).toBe(25)
    for (let n = 0; n < 2; n++) {
      expect(controller.toggleReveal(tab)).toBe(true)
      await tick()
      expect(highlights()).toHaveLength(2)
      expect(controller.canStepTrace(tab)).toBe(true)
      expect(editor.getPosition()?.column).toBe(25)
    }
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    expect(queryHints).toHaveBeenCalledOnce()
    settings.set({ 'textEditor.queryHints.trace.mode': 'off', 'textEditor.googleSql.dryRunDiagnostics': true })
    expect(highlights()).toHaveLength(0)
  })

  it('keeps a SQL Server command trace and its return selection across BigQuery estimate preferences', async () => {
    const { editor, controller, settings, highlights, queryHints } = traceFixture({
      'textEditor.queryHints.trace.trigger': 'command', 'textEditor.queryHints.trace.mode': 'onDemand'
    })
    const origin = new monaco.Selection(1, 16, 1, 15)
    editor.setSelection(origin)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    for (const change of [
      { 'queryExecution.bigQuery.showCost': 'bytes' },
      { 'queryExecution.bigQuery.costThreshold': 42 },
      { 'textEditor.googleSql.dryRunDiagnostics': false }
    ] as const) {
      settings.set(change)
      await tick()
      expect(highlights()).toHaveLength(2)
      expect(controller.canStepTrace(tab)).toBe(true)
      expect(editor.getPosition()?.column).toBe(25)
    }
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    expect(queryHints).toHaveBeenCalledOnce()
    settings.set({ 'textEditor.queryHints.trace.mode': 'off', 'textEditor.googleSql.dryRunDiagnostics': true })
    expect(highlights()).toHaveLength(0)
  })

  it('rejects blank, welcome and oversized text at invocation without reading text for menu state', async () => {
    const { controller, queryHints, model } = traceFixture({ 'textEditor.queryHints.trace.trigger': 'command' })
    const read = vi.spyOn(model, 'getValue')
    for (const sql of ['', ' \r\n ', welcomeQueryText, previousWelcomeQueryText.replaceAll('\n', '\r\n')]) {
      model.setValue(sql)
      read.mockClear()
      expect(controller.canTrace(tab)).toBe(true)
      expect(read).not.toHaveBeenCalled()
      expect(controller.trace(tab)).toBe(false)
      expect(controller.inspectTrace(tab)).toBe(false)
      expect(controller.clearTrace(tab)).toBe(false)
    }
    model.setValue(insert)
    vi.spyOn(model, 'getValueLength').mockReturnValue(languageLimits.documentCharacters + 1)
    read.mockClear()
    expect(controller.trace(tab)).toBe(false)
    expect(controller.inspectTrace(tab)).toBe(false)
    expect(read).not.toHaveBeenCalled()
    await tick()
    expect(queryHints).not.toHaveBeenCalled()
  })

  it.each(['missing', 'failed', 'preempted'])('allows a new explicit request after %s analysis without looping', async outcome => {
    const { controller, queryHints, quickInput } = traceFixture({ 'textEditor.queryHints.trace.trigger': 'command' })
    if (outcome === 'preempted') queryHints.mockResolvedValueOnce('preempted').mockResolvedValueOnce('preempted')
    else if (outcome === 'failed') queryHints.mockRejectedValueOnce(new Error('unavailable'))
    else queryHints.mockResolvedValueOnce(undefined)
    expect(controller.inspectTrace(tab)).toBe(true)
    await tick(2000)
    const attempts = outcome === 'preempted' ? 2 : 1
    expect(queryHints).toHaveBeenCalledTimes(attempts)
    expect(quickInput.visible).toBe(false)
    expect(controller.inspectTrace(tab)).toBe(true)
    await tick(50)
    expect(controller.inspectTrace(tab)).toBe(true)
    await tick(70)
    expect(queryHints).toHaveBeenCalledTimes(attempts + 1)
    expect(quickInput.visible).toBe(true)
  })

  it.each(['extra cursor', 'move and return'])('cancels pending inspection after a transient %s', async change => {
    const { controller, editor, quickInput, highlights, queryHints } = traceFixture({ 'textEditor.queryHints.trace.trigger': 'command' })
    const origin = new monaco.Selection(1, 15, 1, 15)
    expect(controller.inspectTrace(tab)).toBe(true)
    if (change === 'extra cursor') {
      editor.setSelections([origin, new monaco.Selection(1, 25, 1, 25)])
      await tick()
    } else editor.setPosition({ lineNumber: 1, column: 25 })
    editor.setSelection(origin)
    await tick()
    expect(quickInput.visible).toBe(false)
    expect(highlights()).toHaveLength(0)
    expect(controller.inspectTrace(tab)).toBe(true)
    expect(quickInput.visible).toBe(true)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it.each(['editor.traceQueryColumn', 'editor.inspectQueryTrace'])('reports an unlinked %s equally on a fresh and cached analysis', async name => {
    const sql = 'SELECT 1'
    const { slot, editor, controller, documents, queryHints } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.trace.mode': 'always',
      'textEditor.queryHints.trace.trigger': 'command'
    }, 1, { text: sql, graph: queryHintGraphSchema(sql).parse({
      provider: 'sqlserver', isIncomplete: false, reasons: [], edges: [], items: [
        { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
        { kind: 'output', form: 'literal', id: 1, ordinal: 1, scope: 0, span: { start: 7, end: 8 } }
      ]
    }) })
    editor.setPosition({ lineNumber: 1, column: 8 })
    slot.setVisible(true)
    const { command, reportWarning } = hintCommands({ controller, documents })
    const { run } = command(name)
    run()
    expect(reportWarning).not.toHaveBeenCalled()
    await tick()
    expect(reportWarning).toHaveBeenCalledOnce()
    run()
    expect(reportWarning).toHaveBeenCalledTimes(2)
    expect(reportWarning.mock.calls[1]).toEqual(reportWarning.mock.calls[0])
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it.each(['editor.traceQueryColumn', 'editor.inspectQueryTrace'])('reports an ambiguous %s after the cached wildcard enters view', async name => {
    const sql = 'SELECT * FROM (SELECT 1 AS x, 2 AS y) d'
    const star = sql.indexOf('*')
    const { slot, editor, controller, documents, queryHints, resolveStars } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.trace.mode': 'always',
      'textEditor.queryHints.trace.trigger': 'caret'
    }, 1, { text: sql, graph: queryHintGraphSchema(sql).parse({
      provider: 'sqlserver', isIncomplete: true, reasons: ['unknownWidth'], edges: [], items: [
        { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
        { kind: 'star', id: 1, scope: 0, span: { start: star, end: star + 1 }, source: 2 },
        { kind: 'source', id: 2, scope: 0, name: { value: 'd', evidence: 'syntax' }, local: true,
          span: { start: sql.indexOf('(SELECT'), end: sql.length } }
      ]
    }) })
    const ranges = vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([])
    editor.setPosition({ lineNumber: 1, column: star + 1 })
    slot.setVisible(true)
    await tick()
    expect(resolveStars).not.toHaveBeenCalled()
    ranges.mockReturnValue([new monaco.Range(1, 1, 1, sql.length + 1)])
    const { command, reportWarning } = hintCommands({ controller, documents })
    const { run } = command(name)
    run()
    expect(resolveStars).toHaveBeenCalledOnce()
    expect(reportWarning).not.toHaveBeenCalled()
    await tick()
    expect(reportWarning).toHaveBeenCalledOnce()
    run()
    expect(reportWarning).toHaveBeenCalledTimes(2)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it.each(['caret', 'focus', 'picker', 'edit'])('withholds a deferred no-links warning after a change to %s', async change => {
    const { slot, controller, editor, focus, quickInput, model } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.trace.mode': 'always',
      'textEditor.queryHints.trace.trigger': 'command'
    })
    editor.setPosition({ lineNumber: 1, column: 8 })
    slot.setVisible(true)
    const missing = vi.fn()
    expect(controller.inspectTrace(tab, missing)).toBe(true)
    if (change === 'caret') editor.setPosition({ lineNumber: 1, column: 1 })
    if (change === 'focus') focus.mockReturnValue(false)
    if (change === 'picker') controller.chooseMode(tab)
    if (change === 'edit') model.setValue(text + ' ')
    await tick()
    quickInput.hide('cancel')
    focus.mockReturnValue(true)
    editor.setPosition({ lineNumber: 1, column: 8 })
    await tick()
    expect(missing).not.toHaveBeenCalled()
  })

  it('keeps an explicit pinned trace and its original selection across temporary label reveals', async () => {
    const { editor, controller, highlights, queryHints } = traceFixture({
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command',
      'textEditor.queryHints.outputType.mode': 'onDemand'
    })
    const origin = new monaco.Selection(1, 16, 1, 15)
    editor.setSelection(origin)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    for (let n = 0; n < 2; n++) {
      expect(controller.toggleReveal(tab)).toBe(true)
      expect(highlights()).toHaveLength(0)
      expect(controller.returnTrace(tab)).toBe(false)
      await tick()
      expect(highlights()).toHaveLength(2)
      expect(controller.canStepTrace(tab)).toBe(true)
      expect(editor.getPosition()?.column).toBe(25)
    }
    expect(queryHints.mock.calls.map(call => call[1])).toEqual([['trace'], ['outputType', 'trace'], ['trace']])
    expect(controller.stepTrace(tab, -1)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    expect(controller.stepTrace(tab, 1)).toBe(true)
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
  })

  it('keeps a pinned command and its origin when run evidence changes or expires', async () => {
    const { editor, controller, highlights, queryHints, publishRun } = traceFixture({
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command',
      'textEditor.queryHints.duration.mode': 'always'
    })
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    const run: QueryRunEvidence = {
      queryId: 'dml', provider: 'sqlserver', kind: 'dml', span: { start: 0, end: insert.length },
      completedAt: Date.now(), elapsedMs: 42, truncated: false
    }
    for (const next of [run, { ...run, affectedRows: 3 }, undefined]) {
      publishRun(next)
      expect(highlights()).toHaveLength(2)
      await tick()
      expect(controller.canStepTrace(tab)).toBe(true)
      expect(editor.getPosition()?.column).toBe(25)
    }
    expect(queryHints).toHaveBeenCalledOnce()
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getPosition()?.column).toBe(15)
  })

  it('keeps the same pinned trace without a new request when reveal uses the same families', async () => {
    const { controller, editor, highlights, queryHints } = traceFixture({
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command'
    })
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    controller.toggleReveal(tab)
    expect(highlights()).toHaveLength(2)
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    expect(controller.returnTrace(tab)).toBe(true)
    expect(editor.getPosition()?.column).toBe(15)
  })

  it('retains a pin across unrelated provider, presentation and tab overrides', async () => {
    const { editor, controller, settings, queryHints, highlights } = traceFixture({
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command'
    })
    const origin = new monaco.Selection(1, 16, 1, 15)
    editor.setSelection(origin)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    settings.set({ 'textEditor.queryHints.outputType.bigquery.mode': 'always' })
    expect(controller.canStepTrace(tab)).toBe(true)
    await tick()
    settings.set({ 'textEditor.queryHints.appearance.style': 'plain', 'textEditor.queryHints.trace.bigquery.mode': 'off' })
    expect(highlights()).toHaveLength(2)
    await tick()
    expect(controller.setMode(tab, 'trace', 'always')).toBe(true)
    expect(controller.canStepTrace(tab)).toBe(true)
    expect(queryHints).toHaveBeenCalledOnce()
    controller.setMode(tab, 'outputType', 'always')
    expect(highlights()).toHaveLength(0)
    await tick()
    expect(highlights()).toHaveLength(2)
    expect(editor.getPosition()?.column).toBe(25)
    controller.restoreModes(tab)
    await tick()
    expect(controller.stepTrace(tab, -1)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    expect(queryHints.mock.calls.map(call => call[1])).toEqual([['trace'], ['outputType', 'trace'], ['trace']])
  })

  it.each(['trace settings', 'disabled', 'mute'])('clears a pinned command when changing %s', async change => {
    const { controller, highlights, settings } = traceFixture({
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command'
    })
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    if (change === 'trace settings') settings.set({ 'textEditor.queryHints.trace.direction': 'inputs' })
    if (change === 'disabled') controller.setMode(tab, 'trace', 'off')
    if (change === 'mute') controller.toggleMute(tab)
    expect(highlights()).toHaveLength(0)
    await tick()
    expect(controller.returnTrace(tab)).toBe(false)
  })

  it('does not restore a pin onto a different editor sharing the same model', async () => {
    const { controller, other, focus, highlights } = traceFixture({
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command',
      'textEditor.queryHints.outputType.mode': 'onDemand'
    })
    const sibling = controller.bindEditor(other)
    sibling.setVisible(true)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    controller.toggleReveal(tab)
    focus.mockReturnValue(false)
    vi.mocked(other.hasTextFocus).mockReturnValue(true)
    await tick()
    expect(highlights()).toHaveLength(0)
    expect(highlights(other)).toHaveLength(0)
    expect(controller.returnTrace(tab)).toBe(false)
    sibling.dispose()
  })

  it.each(['clear', 'edit', 'rebind'] as const)('drops a suspended pin after %s, even if the cancelled analysis returns', async action => {
    const { editor, model, controller, highlights, queryHints, queries, documents } = traceFixture({
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command',
      'textEditor.queryHints.outputType.mode': 'onDemand'
    })
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    const version = model.getVersionId()
    let resume!: () => void
    const blocked = new Promise<void>(resolve => { resume = resolve })
    queryHints.mockImplementationOnce(async () => {
      await blocked
      return { ...traceGraph, version }
    })
    controller.toggleReveal(tab)
    await tick()
    const signal = queryHints.mock.calls[1][2]
    expect(signal.aborted).toBe(false)
    expect(highlights()).toHaveLength(0)
    if (action === 'clear') {
      const { command } = hintCommands({ controller, documents })
      expect(command('editor.returnQueryTrace').when()).toBe(false)
      const clear = command('editor.clearQueryTrace')
      expect(clear.when()).toBe(true)
      clear.run()
      expect(clear.when()).toBe(false)
    } else if (action === 'edit') model.setValue(insert + ' ')
    else { queries.version++; queries.notify() }
    expect(signal.aborted).toBe(true)
    resume()
    await tick()
    if (!controller.isRevealed(tab)) controller.toggleReveal(tab)
    await tick()
    expect(controller.hasTrace(tab)).toBe(false)
    expect(controller.returnTrace(tab)).toBe(false)
    expect(highlights()).toHaveLength(0)
    if (action !== 'edit') expect(editor.getPosition()?.column).toBe(25)
  })

  it('requires the same origin and hop in the replacement graph before restoring a pin', async () => {
    const { model, controller, highlights, queryHints } = traceFixture({
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command',
      'textEditor.queryHints.outputType.mode': 'onDemand'
    })
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    queryHints.mockResolvedValueOnce({
      ...traceGraph, version: model.getVersionId(),
      items: traceGraph.items.map(item => item.kind === 'output' ? { ...item, span: { start: 17, end: 25 } } : item)
    })
    controller.toggleReveal(tab)
    await tick()
    expect(highlights()).toHaveLength(0)
    expect(controller.returnTrace(tab)).toBe(false)
    controller.toggleReveal(tab)
    await tick()
    expect(controller.hasTrace(tab)).toBe(false)
  })

  it('reuses a visible wildcard after restyling and verifies it again when it returns to view', async () => {
    const sql = insert + ';\nSELECT * FROM (SELECT 1 AS x) d'
    const start = sql.indexOf('(SELECT')
    const star = sql.indexOf('*')
    const graph = queryHintGraphSchema(sql).parse({
      ...traceGraph, isIncomplete: true, reasons: ['unknownWidth'], items: [
        ...traceGraph.items,
        { kind: 'scope', id: 3, span: { start: insert.length + 2, end: sql.length }, returnsRows: true },
        { kind: 'star', id: 4, scope: 3, source: 5, span: { start: star, end: star + 1 } },
        { kind: 'source', id: 5, scope: 3, name: { value: 'd', evidence: 'syntax' }, local: true, span: { start, end: sql.length } }
      ]
    })
    const { editor, controller, slot, model, queryHints, resolveStars, settings } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.trace.mode': 'onDemand',
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command'
    }, 1, { text: sql, graph })
    const origin = new monaco.Selection(1, 16, 1, 15)
    const ranges = vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([new monaco.Range(1, 1, 1, 26)])
    editor.setSelection(origin)
    slot.setVisible(true)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    expect(resolveStars).not.toHaveBeenCalled()
    ranges.mockReturnValue([new monaco.Range(1, 1, 2, 30)])
    await tick()
    expect(resolveStars).toHaveBeenCalledOnce()
    settings.set({ 'textEditor.queryHints.appearance.style': 'plain' })
    await tick()
    expect(resolveStars).toHaveBeenCalledOnce()
    expect(controller.stepTrace(tab, -1)).toBe(true)
    expect(editor.getSelection()).toEqual(origin)
    ranges.mockReturnValue([new monaco.Range(1, 1, 1, 26)])
    await tick()
    expect(controller.hasTrace(tab)).toBe(true)
    expect(queryHints).toHaveBeenCalledOnce()
    let finish!: (sites: readonly QueryHintStar[]) => void
    resolveStars.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    ranges.mockReturnValue([new monaco.Range(1, 1, 2, 30)])
    expect(controller.stepTrace(tab, 1)).toBe(true)
    await tick()
    expect(controller.hasTrace(tab)).toBe(false)
    expect(resolveStars).toHaveBeenCalledTimes(2)
    model.setValue(sql + ' ')
    finish([])
    await tick()
    expect(controller.returnTrace(tab)).toBe(false)
  })

  it('does not revive a pinned route after the wildcard hop loses its visible proof', async () => {
    const sql = 'INSERT INTO t(a) SELECT * FROM (SELECT 1 AS x) d'
    const star = sql.indexOf('*')
    const graph = queryHintGraphSchema(sql).parse({
      provider: 'sqlserver', isIncomplete: true, reasons: ['unknownWidth'], edges: [], items: [
        { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, destination: ['t'] },
        traceGraph.items[1],
        { kind: 'scope', id: 2, parent: 0, span: { start: sql.indexOf('SELECT'), end: sql.length }, wildcardMatch: 'position' },
        { kind: 'star', id: 3, scope: 2, source: 4, span: { start: star, end: star + 1 } },
        { kind: 'source', id: 4, scope: 2, name: { value: 'd', evidence: 'syntax' }, local: true,
          span: { start: sql.indexOf('(SELECT'), end: sql.length } }
      ]
    })
    const { editor, controller, slot, resolveStars } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.trace.mode': 'onDemand',
      'textEditor.queryHints.trace.pin': true, 'textEditor.queryHints.trace.trigger': 'command'
    }, 1, { text: sql, graph })
    const visible = [new monaco.Range(1, 1, 1, sql.length + 1)]
    const ranges = vi.spyOn(editor, 'getVisibleRanges').mockReturnValue(visible)
    editor.setPosition({ lineNumber: 1, column: 15 })
    slot.setVisible(true)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, 1)).toBe(true)
    expect(editor.getPosition()?.column).toBe(star + 1)
    ranges.mockReturnValue([])
    await tick()
    expect(controller.hasTrace(tab)).toBe(false)
    ranges.mockReturnValue(visible)
    editor.setPosition({ lineNumber: 1, column: 15 })
    await tick()
    expect(resolveStars).toHaveBeenCalledTimes(2)
    expect(controller.returnTrace(tab)).toBe(false)
  })

  it('pins until edit and leaves Escape to Peek, selections and the current picker', async () => {
    const { editor, controller, highlights, model, quickInput } = traceFixture({ 'textEditor.queryHints.trace.pin': true })
    await tick()
    const escape = () => controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    const peek = editor.createContextKey<boolean>('variaPeekCard', true)
    peek.set(true)
    escape()
    expect(controller.hasTrace(tab)).toBe(true)
    peek.set(false)
    editor.setSelection(new monaco.Selection(1, 2, 1, 4))
    await tick()
    escape()
    expect(highlights()).toHaveLength(2)
    editor.setPosition({ lineNumber: 1, column: 15 })
    controller.inspectTrace(tab)
    escape()
    expect(quickInput.visible).toBe(true)
    quickInput.hide('cancel')
    escape()
    await tick()
    expect(highlights()).toHaveLength(0)
    editor.setPosition({ lineNumber: 1, column: 25 })
    await tick()
    expect(controller.inspectTrace(tab)).toBe(true)
    const session = quickInput.getSnapshot().session
    model.setValue(insert + ' ')
    expect(quickInput.visible).toBe(false)
    quickInput.accept(1, session)
    expect(controller.returnTrace(tab)).toBe(false)
    expect(highlights()).toHaveLength(0)
  })

  it.each(['matching links', 'changed hop', 'evicted', 'rebound', 'other owner'])('rechecks the live pin on cold metadata attachment with %s', async outcome => {
    const connectionId = crypto.randomUUID()
    const sql = insert + ' FROM dbo.S'
    const linked = queryHintGraphSchema(sql).parse({
      ...traceGraph,
      items: [
        { ...traceGraph.items[0], span: { start: 0, end: sql.length } }, ...traceGraph.items.slice(1),
        { kind: 'source', id: 3, scope: 0, span: { start: sql.indexOf('dbo.S'), end: sql.length }, name: { value: 'S', evidence: 'syntax' } }
      ],
      edges: [...traceGraph.edges, { from: 3, to: 2, kind: 'contributes', evidence: 'syntax' }]
    })
    const { controller, model, editor, other, focus, slot, queryHints, queries } = fixture({
      'textEditor.queryHints.outputType.mode': 'always', 'textEditor.queryHints.trace.trigger': 'command',
      'textEditor.queryHints.trace.pin': true
    }, 1, { text: sql, graph: linked }, connectionId)
    const version = model.getVersionId()
    queryHints.mockResolvedValueOnce({
      ...linked, version, attachSequence: 1, isIncomplete: true, reasons: ['incompleteMetadata'], coldDatabases: ['Sales'], coldCount: 1
    })
    const refreshed = { ...linked, version, attachSequence: 2 }
    queryHints.mockResolvedValueOnce(outcome === 'changed hop' ? { ...refreshed, edges: traceGraph.edges } : refreshed)
    const sibling = controller.bindEditor(other)
    const origin = new monaco.Selection(1, 16, 1, 15)
    editor.setSelection(origin)
    slot.setVisible(true)
    sibling.setVisible(true)
    expect(controller.trace(tab)).toBe(true)
    await tick()
    expect(controller.stepTrace(tab, -1)).toBe(true)
    expect(editor.getPosition()?.column).toBe(sql.indexOf('dbo.S') + 1)
    const connection = { connectionId, generation: 1 }
    controller.indexChanged({ ...connection, reason: 'attached', databases: ['Sales'], sequence: 2 })
    if (outcome === 'other owner') {
      focus.mockReturnValue(false)
      vi.mocked(other.hasTextFocus).mockReturnValue(true)
    }
    await tick(100)
    expect(queryHints).toHaveBeenCalledTimes(2)
    expect(controller.hasTrace(tab)).toBe(false)
    // A same-version invalidation can arrive between the replacement and its first paint.
    if (outcome === 'evicted') controller.indexChanged({ ...connection, reason: 'evicted', targets: [], truncated: true, sequence: 3 })
    if (outcome === 'rebound') { queries.version++; queries.notify() }
    focus.mockReturnValue(true)
    vi.mocked(other.hasTextFocus).mockReturnValue(false)
    await tick()
    if (outcome === 'matching links') {
      expect(controller.stepTrace(tab, -1)).toBe(true)
      expect(editor.getPosition()?.column).toBe(25)
      expect(controller.returnTrace(tab)).toBe(true)
      expect(editor.getSelection()).toEqual(origin)
    } else {
      expect(controller.hasTrace(tab)).toBe(false)
      expect(controller.returnTrace(tab)).toBe(false)
    }
    sibling.dispose()
  })

  it('requires one selection in selection mode and disables stepping without disabling inspection', async () => {
    const { editor, slot, controller, highlights, queryHints, quickInput } = traceFixture({
      'textEditor.queryHints.trace.trigger': 'selection', 'textEditor.queryHints.trace.scope': 'selection',
      'textEditor.queryHints.trace.navigation': false
    })
    await tick()
    expect(controller.canTrace(tab)).toBe(false)
    expect(highlights()).toHaveLength(0)
    editor.setSelection(new monaco.Selection(1, 15, 1, 16))
    await tick()
    expect(highlights()).toHaveLength(2)
    expect(controller.canStepTrace(tab)).toBe(false)
    expect(controller.stepTrace(tab, 1)).toBe(false)
    expect(controller.inspectTrace(tab)).toBe(true)
    quickInput.accept(1)
    expect(controller.returnTrace(tab)).toBe(true)
    editor.setSelections([new monaco.Selection(1, 15, 1, 16), new monaco.Selection(1, 25, 1, 26)])
    expect(controller.hasTrace(tab)).toBe(false)
    await tick()
    expect(highlights()).toHaveLength(0)
    expect(queryHints).toHaveBeenCalledOnce()
    slot.setVisible(false)
    expect(controller.canTrace(tab)).toBe(false)
  })

  it('does not request disabled traces or open a late inspector for a moved caret or muted editor', async () => {
    const { controller, editor, queryHints, quickInput, highlights } = traceFixture({
      'textEditor.queryHints.trace.trigger': 'command', 'textEditor.queryHints.trace.mode': 'off'
    })
    expect(controller.inspectTrace(tab)).toBe(false)
    await tick()
    expect(queryHints).not.toHaveBeenCalled()
    controller.setMode(tab, 'trace', 'always')
    expect(controller.inspectTrace(tab)).toBe(true)
    editor.setPosition({ lineNumber: 1, column: 25 })
    await tick()
    expect(quickInput.visible).toBe(false)
    expect(highlights()).toHaveLength(0)
    expect(controller.trace(tab)).toBe(true)
    expect(highlights()).toHaveLength(2)
    controller.toggleMute(tab)
    expect(controller.trace(tab)).toBe(false)
    expect(highlights()).toHaveLength(0)
    expect(queryHints).toHaveBeenCalledOnce()
  })
})

describe('editor query hints', () => {
  const bigCte = queryHintGraphSchema(cte).parse({
    ...cteGraph, provider: 'bigquery', items: cteGraph.items.map(item => item.kind === 'output'
      ? { ...item, type: { value: { base: 'INT64' }, evidence: 'inferred' } } : item)
  })

  it('keeps the schema picker open when unrelated cost markers arrive or clear in the same tab', async () => {
    const states = new Map<string, { hints: { code: string }[] }>()
    const hygiene = { ...signal(), getSnapshot: () => new Map(states), editableStars: () => [] }
    const { slot, doc, controller, quickInput, queryHints } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.starAction.mode': 'always',
      'textEditor.queryHints.cteSchema.mode': 'always'
    }, 1, { text: cte, graph: bigCte, connected: true, hygiene })
    doc.provider = 'bigquery'
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['1. n · INT64'])
    const session = quickInput.getSnapshot().session
    states.set(tab, { hints: [{ code: 'unfiltered-partition' }] })
    hygiene.notify()
    await tick()
    expect(quickInput.visible).toBe(true)
    states.clear()
    hygiene.notify()
    await tick()
    expect(quickInput.visible).toBe(true)
    expect(quickInput.getSnapshot().session).toBe(session)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it.each(['bare disabled', 'outside statement', 'already offered'] as const)(
    'keeps the schema picker open when a wide-table shortcut cannot appear (%s)', async reason => {
      const sql = cte + ';\r\nSELECT * FROM proj.ds.W'
      const start = sql.indexOf('*'), span = { start, end: start + 1 }
      const starSite = { start: sql.lastIndexOf('SELECT'), end: sql.length, qualified: false, usesDefaults: false }
      const sample = queryHintGraphSchema(sql).parse({ ...bigCte, isIncomplete: true, reasons: ['unknownWidth'], items: [
        ...bigCte.items, { kind: 'scope', id: 5, span: { start: starSite.start, end: sql.length }, returnsRows: true },
        { kind: 'star', id: 6, scope: 5, span, source: 7 },
        { kind: 'source', id: 7, scope: 5, span: { start: sql.indexOf('proj'), end: sql.length } }
      ] })
      const star = sample.items[6]
      if (star.kind !== 'star') throw new Error('Expected a wildcard')
      const hint = { span, starSite }
      const states = new Map<string, { hints: typeof hint[] }>()
      const hygiene = { ...signal(), getSnapshot: () => new Map(states), editableStars: () => states.get(tab)?.hints ?? [] }
      const { slot, doc, editor, model, controller, quickInput, queryHints, resolveStars } = fixture({
        'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteSchema.mode': 'always',
        'textEditor.queryHints.starAction.mode': reason === 'outside statement' ? 'statement' : 'always',
        'textEditor.queryHints.starAction.bare': reason !== 'bare disabled'
      }, 1, { text: sql, graph: sample, connected: true, hygiene })
      doc.provider = 'bigquery'
      vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([model.getFullModelRange()])
      if (reason === 'already offered') resolveStars.mockResolvedValue([
        { star, qualified: false, columns: [{ name: 'n', sql: 'n' }], invoke: async () => {} }
      ])
      slot.setVisible(true)
      await tick()
      expect(controller.inspect(tab)).toBe(true)
      const rows = quickInput.getSnapshot().rows
      expect(rows.filter(row => row.item.label.startsWith('Expand *'))).toHaveLength(reason === 'already offered' ? 1 : 0)
      quickInput.accept(rows.findIndex(row => row.item.label.includes('View Schema')))
      expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['1. n · INT64'])
      const session = quickInput.getSnapshot().session
      states.set(tab, { hints: [hint] })
      hygiene.notify()
      await tick()
      expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session })
      states.clear()
      hygiene.notify()
      await tick()
      expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session })
      expect(queryHints).toHaveBeenCalledOnce()
    })

  it.each(['partial graph', 'preview only'] as const)('adds and removes the only available expansion (%s)', async shape => {
    const sql = 'SELECT * FROM proj.ds.W'
    const span = { start: 7, end: 8 }, statement = { start: 0, end: sql.length }
    const hint = { span, starSite: { ...statement, qualified: false, usesDefaults: false } }
    const states = new Map<string, { hints: typeof hint[] }>()
    const hygiene = { ...signal(), getSnapshot: () => new Map(states), editableStars: () => states.get(tab)?.hints ?? [] }
    const partial = shape === 'partial graph'
    const sample = queryHintGraphSchema(sql).parse({ provider: 'bigquery', isIncomplete: true, edges: [],
      reasons: [partial ? 'unsupported' : 'unknownWidth'], items: partial ? [] : [
        { kind: 'scope', id: 0, span: statement, returnsRows: true },
        { kind: 'star', id: 1, scope: 0, span, source: 2 },
        { kind: 'source', id: 2, scope: 0, span: { start: 14, end: sql.length } }
      ] })
    const { slot, doc, editor, model, controller, quickInput, queryHints, resolveStars } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.starPreview.mode': 'always',
      'textEditor.queryHints.starAction.mode': 'always', 'textEditor.queryHints.starAction.detail': 'detailed'
    }, 1, { text: sql, graph: sample, connected: true, hygiene })
    doc.provider = 'bigquery'
    vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([model.getFullModelRange()])
    const star = sample.items[1]
    if (star?.kind === 'star') resolveStars.mockResolvedValue([{ star, qualified: false, columns: [{ name: 'n', sql: 'n' }] }])
    slot.setVisible(true)
    await tick()
    states.set(tab, { hints: [hint] })
    hygiene.notify()
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    const rows = quickInput.getSnapshot().rows.map(row => row.item.label)
    expect(rows.filter(label => label.startsWith('Expand *'))).toEqual(['Expand * · wide table'])
    quickInput.hide('blur')
    states.clear()
    hygiene.notify()
    await tick()
    expect(controller.inspect(tab)).toBe(!partial)
    if (!partial) expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(['Preview Columns'])
    expect(queryHints).toHaveBeenCalledOnce()
    expect(resolveStars).toHaveBeenCalledTimes(partial ? 0 : 1)
  })

  it('keeps an active wide-table action across another tab’s advisory update and retires it on owner changes', async () => {
    const sql = 'SELECT * FROM t'
    const hint = { span: { start: 7, end: 8 }, starSite: { start: 0, end: sql.length, qualified: false, usesDefaults: true } }
    const sample = queryHintGraphSchema(sql).parse({ provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: [], items: [
      { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
      { kind: 'star', id: 1, scope: 0, span: hint.span, source: 2 },
      { kind: 'source', id: 2, scope: 0, span: { start: 14, end: sql.length } }
    ] })
    let states = new Map([[tab, { hints: [hint] }]])
    let authorized: (() => boolean) | undefined
    const hygiene = {
      ...signal(), getSnapshot: () => states, editableStars: () => states.get(tab)?.hints ?? [],
      expandStarHint: (_id: string, _hint: unknown, current: () => boolean) => { authorized = current }
    }
    const { slot, doc, model, editor, controller, queryHints, quickInput, resolveStars, queries } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.starAction.mode': 'always'
    }, 1, { text: sql, graph: sample, connected: true, hygiene })
    doc.provider = 'bigquery'
    vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([model.getFullModelRange()])
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual([expect.stringContaining('Expand *')])
    expect(quickInput.getSnapshot().rows[0].item).toMatchObject({ item: { kind: 'starAction' } })
    states = new Map(states).set('other', { hints: [hint] })
    hygiene.notify()
    await tick()
    expect(quickInput.visible).toBe(true)
    quickInput.accept(0)
    await tick()
    expect(authorized?.()).toBe(true)
    states = new Map(states)
    states.delete('other')
    hygiene.notify()
    await tick()
    expect(authorized?.()).toBe(true)
    states = new Map()
    hygiene.notify()
    expect(authorized?.()).toBe(false)
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
    expect(resolveStars).toHaveBeenCalledOnce()
    // A run holds the action until it ends, unless it can introduce a session-local table with the same unqualified name.
    queries.running = 'query'
    queries.notify()
    states = new Map([[tab, { hints: [hint] }]])
    hygiene.notify()
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    queries.running = undefined
    queries.notify()
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.hide('cancel')
    queries.namesChanged = true
    queries.notify()
    await tick()
    expect(controller.inspect(tab)).toBe(false)
  })

  it.each(['sqlserver', 'bigquery'] as const)('keeps Smart Run on the current %s statement until reveal', async provider => {
    const first = 'SELECT 1;'
    const sql = first + '\nSELECT 2;'
    const local = { ...graph, items: [], executions: [
      { kind: 'select' as const, verifiedRead: true, span: { start: 0, end: first.length } },
      { kind: 'select' as const, verifiedRead: true, span: { start: first.length + 1, end: sql.length } }
    ] }
    const { slot, controller, doc, editor, quickInput, settings, queryHints, queries } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'smart',
      'textEditor.queryHints.describeSchema.mode': 'off', 'textEditor.queryHints.ctePreview.mode': 'off'
    }, 1, { text: sql, graph: local, connected: true })
    doc.provider = provider
    const expectLines = async (...lines: number[]) => {
      await tick()
      expect(controller.inspect(tab)).toBe(true)
      expect(quickInput.getSnapshot().rows.map(row => row.item.description)).toEqual(
        lines.map(line => expect.stringContaining('Line ' + line + ', column 1')))
      quickInput.hide('cancel')
    }
    slot.setVisible(true)
    await expectLines(1)
    editor.setPosition({ lineNumber: 2, column: 3 })
    await expectLines(2)
    controller.toggleReveal(tab)
    await expectLines(1, 2)
    controller.toggleReveal(tab)
    await expectLines(2)
    expect(queryHints).toHaveBeenCalledOnce()
    settings.set({ 'textEditor.queryHints.run.mode': 'always' })
    await expectLines(1, 2)
    settings.set({ 'textEditor.queryHints.run.scope': 'statement' })
    await expectLines(2)
    expect(queries.execute).not.toHaveBeenCalled()
  })

  it('does not offer the previous statement at the start of an adjacent unsupported statement', async () => {
    const first = 'SELECT 1;'
    const local = { ...graph, items: [], executions: [{ kind: 'select', span: { start: 0, end: first.length }, verifiedRead: true }] }
    const { slot, controller, quickInput, editor } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'statement'
    }, 1, { text: first + 'SET NOCOUNT ON', graph: local, connected: true })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.hide('cancel')
    editor.setPosition({ lineNumber: 1, column: first.length + 1 })
    await tick()
    expect(controller.inspect(tab)).toBe(false)
  })

  it('keeps the BigQuery run grant valid through its own reservation and rejects a later execution', async () => {
    const { slot, doc, controller, quickInput, queries } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'always',
      'textEditor.queryHints.run.readsOnly': false
    }, 1, { text, graph, connected: true })
    doc.provider = 'bigquery'
    let current: (() => boolean) | undefined
    queries.execute.mockImplementationOnce((_id, _preview, _attach, request) => {
      queries.version++
      queries.running = 'query'
      queries.notify()
      current = request.lens.current
    })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(quickInput.getSnapshot().rows.findIndex(row => row.item.label === 'Run This Statement'))
    await tick()
    const review = controller.runReview.getSnapshot()
    if (!review) throw new Error('Expected Run review')
    controller.runReview.answer(review, true)
    await tick()
    expect(current?.()).toBe(true)
    queries.version++
    expect(current?.()).toBe(false)
  })

  it('keeps a pending wide expansion across a Last Run repaint but retires it on a policy or selection change', async () => {
    const sql = 'SELECT * FROM proj.ds.A'
    const span = { start: 0, end: sql.length }
    const hint = { span: { start: 7, end: 8 }, starSite: { ...span, qualified: false, usesDefaults: false } }
    const sample = queryHintGraphSchema(sql).parse({ provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: [], items: [
      { kind: 'scope', id: 0, span, returnsRows: true },
      { kind: 'star', id: 1, scope: 0, span: hint.span }
    ] })
    const grants: (() => boolean)[] = []
    const hygiene = {
      ...signal(), getSnapshot: () => new Map([[tab, { hints: [hint] }]]), editableStars: () => [hint],
      expandStarHint: (_id: string, _hint: unknown, current: () => boolean) => { grants.push(current) }
    }
    const { slot, doc, controller, editor, model, quickInput, publishRun, settings, resolveStars } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.starAction.mode': 'always',
      'textEditor.queryHints.lastRun.mode': 'always', 'textEditor.queryHints.lastRun.relative': true
    }, 1, { text: sql, graph: sample, connected: true, hygiene })
    doc.provider = 'bigquery'
    vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([model.getFullModelRange()])
    publishRun({ queryId: 'captured', provider: 'bigquery', kind: 'select', span,
      completedAt: Date.now() - 59_000, elapsedMs: 42, truncated: false })
    slot.setVisible(true)
    await tick()
    const choose = (time: string) => {
      expect(controller.inspect(tab)).toBe(true)
      const rows = quickInput.getSnapshot().rows
      expect(rows.some(row => row.item.label.includes(time))).toBe(true)
      quickInput.accept(rows.findIndex(row => row.item.label.startsWith('Expand *')))
    }
    expect(resolveStars).not.toHaveBeenCalled() // The advisory is independent of any linked projection.
    choose('just now')
    expect(grants[0]()).toBe(true)
    await tick(1100)
    expect(grants[0]()).toBe(true)
    choose('1 minute ago')
    controller.setMode(tab, 'starAction', 'statement')
    controller.restoreModes(tab)
    expect(grants[0]()).toBe(false)
    expect(grants[1]()).toBe(false)
    await tick()
    choose('1 minute ago')
    const initial = editor.getPosition()!
    editor.setPosition({ lineNumber: 1, column: 2 })
    expect(grants[2]()).toBe(false)
    editor.setPosition(initial)
    expect(grants[2]()).toBe(false)
    await tick()
    expect(grants[2]()).toBe(false)
    choose('1 minute ago')
    expect(grants[3]()).toBe(true)
    settings.set({ 'textEditor.queryHints.starAction.bare': false })
    expect(grants[3]()).toBe(false)
  })

  it('restores Run when a document task finishes without moving the caret or requesting new facts', async () => {
    const { slot, controller, documents, queries, queryHints, quickInput } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'always',
      'textEditor.queryHints.run.readsOnly': false
    }, 1, { text, graph, connected: true })
    let busy = true
    queries.canExecute = () => !busy
    slot.setVisible(true)
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    expect(controller.inspect(tab)).toBe(false)
    for (const next of [false, true, false]) {
      busy = next
      documents.notify()
      await tick()
      expect(controller.inspect(tab)).toBe(!busy)
      if (!busy) quickInput.hide('cancel')
    }
    expect(queryHints).toHaveBeenCalledOnce()
    expect(queries.execute).not.toHaveBeenCalled()
  })

  it('keeps approval through its own dispatch revision, then retires it on editor reuse', async () => {
    const { slot, controller, quickInput, queries } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'always',
      'textEditor.queryHints.run.readsOnly': false
    }, 1, { text, graph, connected: true })
    slot.setVisible(true)
    await tick()
    const current = vi.fn()
    queries.execute.mockImplementationOnce(async (_id, _preview, _rerun, args) => {
      queries.version++
      queries.notify()
      current(args.lens.current())
      slot.setVisible(false)
      slot.setVisible(true)
      current(args.lens.current())
    })
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    await tick()
    controller.runReview.answer(controller.runReview.getSnapshot()!, true)
    await tick()
    expect(current.mock.calls).toEqual([[true], [false]])
  })

  it.each(['park', 'tab', 'cursor', 'edit', 'settings'])('retires a stale Run review immediately on %s', async change => {
    const { slot, controller, quickInput, group, documents, editor, model, settings, queries } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'always',
      'textEditor.queryHints.run.readsOnly': false
    }, 1, { text, graph, connected: true })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(0)
    await tick()
    const review = controller.runReview.getSnapshot()!
    expect(review?.sql).toBe(text)
    if (change === 'park') { slot.setVisible(false); slot.setVisible(true) }
    if (change === 'tab') { group.active = 'other'; documents.notify(); group.active = tab; documents.notify() }
    if (change === 'cursor') editor.setPosition({ lineNumber: 1, column: 2 })
    if (change === 'edit') model.setValue(text + ' ')
    if (change === 'settings') settings.set({ 'textEditor.queryHints.run.readsOnly': true })
    expect(controller.runReview.getSnapshot()).toBeUndefined()
    controller.runReview.answer(review, true)
    await tick()
    expect(queries.execute).not.toHaveBeenCalled()
  })

  it.each(['same', 'sibling'])('does not reopen an older Run review after cancelling a newer gesture in the %s editor', async source => {
    const { slot, controller, quickInput, resolvePositioned, queries, other, focus } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'always',
      'textEditor.queryHints.run.readsOnly': false
    }, 1, { text, graph, connected: true })
    slot.setVisible(true)
    await tick()
    const resolve = resolvePositioned.getMockImplementation()!
    let resume!: () => void
    const pending = new Promise<void>(done => { resume = done })
    resolvePositioned.mockImplementationOnce(async () => { await pending; return resolve() })
    for (let i = 0; i < 2; i++) {
      if (i && source === 'sibling') {
        controller.bindEditor(other).setVisible(true)
        focus.mockReturnValue(false)
        vi.mocked(other.hasTextFocus).mockReturnValue(true)
        await tick()
      }
      expect(controller.inspect(tab)).toBe(true)
      quickInput.accept(0)
      await tick()
    }
    expect(resolvePositioned).toHaveBeenCalledTimes(2)
    expect(controller.runReview.getSnapshot()?.sql).toBe(text)
    controller.runReview.cancel()
    resume()
    await tick()
    expect(controller.runReview.getSnapshot()).toBeUndefined()
    expect(queries.execute).not.toHaveBeenCalled()
  })

  it.each(['sqlserver', 'bigquery'] as const)('keeps %s Run review distinct from metadata actions and checks the live selection', async provider => {
    const { slot, controller, doc, documents, editor, quickInput, queryHints, send, queries, execute, resolvePositioned } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'always',
      'textEditor.queryHints.run.readsOnly': false, 'textEditor.queryHints.describeSchema.mode': 'always',
      'textEditor.queryHints.estimateDetails.mode': 'always', 'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, { text, graph, connected: true })
    doc.provider = provider
    slot.setVisible(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(provider === 'sqlserver' ? ['describeSchema', 'run'] : ['ordinal', 'run'])
    const chooseRun = () => {
      expect(controller.inspect(tab)).toBe(true)
      const labels = quickInput.getSnapshot().rows.map(row => row.item.label)
      expect(labels).toContain(provider === 'sqlserver' ? 'Describe Schema…' : 'View Estimate')
      const run = labels.indexOf('Run This Statement')
      expect(run).toBeGreaterThanOrEqual(0)
      // An availability refresh can be queued even when the document hasn't changed.
      documents.notify()
      quickInput.accept(run)
    }
    chooseRun()
    await tick()
    expect(controller.runReview.getSnapshot()).toMatchObject({ sql: text, title: 'Review SELECT' })
    controller.runReview.cancel()
    await tick()
    execute.mockImplementationOnce(async (_id, args) => {
      editor.setPosition({ lineNumber: 1, column: 4 })
      await queryHintActions.accept(args)
    })
    chooseRun()
    await tick()
    expect(resolvePositioned).toHaveBeenCalledOnce()
    expect(controller.runReview.getSnapshot()).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    expect(queries.execute).not.toHaveBeenCalled()
  })

  it('repaints GoogleSQL after direct edits, undo and redo advance the parameter revision on the model', async () => {
    let revision = 1
    const parameters = {
      parameterRevision: () => revision,
      onDidChangeParameters: () => ({ dispose() {} }),
      describeHintParameters: () => ({ verified: new Set<number>() })
    }
    const { slot, model, doc, queryHints, editor } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.googleSql.dryRunDiagnostics': false
    }, 1, { text, graph, parameters })
    doc.provider = 'bigquery'
    // The owner changes the revision on the model event. Only value edits emit a separate notification.
    const owner = model.onDidChangeContent(() => { revision++ })
    onTestFinished(() => owner.dispose())
    slot.setVisible(true)
    await tick()
    expect(queryHintViews.has(editor)).toBe(true)
    const refreshed = async (expected: string) => {
      expect(model.getValue()).toBe(expected)
      expect(queryHintViews.has(editor)).toBe(false)
      await tick()
      expect(queryHintViews.has(editor)).toBe(true)
      expect(queryHints).toHaveBeenCalledTimes(revision)
    }
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: text + ' ' }], () => null)
    model.pushStackElement()
    await refreshed(text + ' ')
    await model.undo()
    await refreshed(text)
    await model.redo()
    await refreshed(text + ' ')
  })

  it('retires both BigQuery views immediately and waits one typing pause after the last parameter edit', async () => {
    const changed = new Emitter<string>()
    let revision = 1
    const parameters = {
      parameterRevision: () => revision,
      onDidChangeParameters: (listener: (id: string) => void) => changed.subscribe(listener),
      describeHintParameters: () => ({ verified: new Set<number>() })
    }
    const sql = text + ' WHERE a = @p'
    const filtered = { ...graph, items: graph.items.map(item =>
      item.kind === 'scope' ? { ...item, span: { start: 0, end: sql.length } } : item) }
    const { slot, controller, doc, queryHints, editor, other, runs } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.typingPause': 3000
    }, 1, { text: sql, graph: filtered, connected: true, parameters })
    doc.provider = 'bigquery'
    const sibling = controller.bindEditor(other)
    slot.setVisible(true)
    sibling.setVisible(true)
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    expect(queryHintViews.has(editor)).toBe(true)
    expect(queryHintViews.has(other)).toBe(true)
    revision++
    changed.emit(tab)
    expect(runs.invalidate).toHaveBeenCalledWith(tab)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(queryHintViews.has(other)).toBe(false)
    await tick(200)
    revision++
    changed.emit(tab)
    await tick(2999)
    expect(queryHints).toHaveBeenCalledOnce()
    await tick(1)
    expect(queryHints).toHaveBeenCalledTimes(2)
    await tick()
    expect(queryHintViews.has(editor)).toBe(true)
    expect(queryHintViews.has(other)).toBe(true)
    sibling.dispose()
    changed.dispose()
  })

  it('skips cost-only analysis while disconnected and keeps explicitly enabled offline ordinals', async () => {
    const { controller, slot, doc, model, settings, queryHints } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.scanBytes.mode': 'always',
      'textEditor.googleSql.dryRunDiagnostics': true
    })
    doc.provider = 'bigquery'
    slot.setVisible(true)
    await tick()
    expect(controller.estimateOptions(tab)).toEqual({ enabled: false, schema: false })
    model.setValue(text + ' ')
    await tick()
    expect(queryHints).not.toHaveBeenCalled()
    settings.set({ 'textEditor.queryHints.ordinal.mode': 'always' })
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    expect(queryHints.mock.calls[0][1]).toEqual(['ordinal'])
    expect(controller.inspect(tab)).toBe(false)
  })

  it('refreshes connected BigQuery labels and reconciles estimate demand without reloading an unchanged graph', async () => {
    const { controller, slot, doc, settings, queryHints, quickInput, bigQueryCost } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.scanCost.mode': 'always',
      'textEditor.queryHints.estimateDetails.mode': 'always', 'textEditor.queryHints.scanCost.thresholdOnly': true,
      'textEditor.googleSql.dryRunDiagnostics': true, 'queryExecution.bigQuery.costThreshold': 1
    }, 1, { text, graph, connected: true })
    doc.provider = 'bigquery'
    bigQueryCost.thresholdFor = () => settings.getSnapshot().values['queryExecution.bigQuery.costThreshold']
    slot.setVisible(true)
    const labels = async () => {
      await tick()
      expect(controller.inspect(tab)).toBe(true)
      const rows = quickInput.getSnapshot().rows.map(row => row.item.label)
      quickInput.hide('cancel')
      return rows
    }
    expect(await labels()).toEqual(['Estimated $0.03 on demand', 'View Estimate'])
    settings.set({ 'queryExecution.bigQuery.costThreshold': 10 })
    expect(await labels()).toEqual(['View Estimate'])
    settings.set({ 'queryExecution.bigQuery.costThreshold': 1 })
    expect(await labels()).toContain('Estimated $0.03 on demand')
    settings.set({ 'queryExecution.bigQuery.showCost': 'bytes' })
    expect(await labels()).toEqual(['View Estimate'])
    settings.set({ 'textEditor.googleSql.dryRunDiagnostics': false })
    expect(controller.estimateOptions(tab).enabled).toBe(false)
    expect(controller.inspect(tab)).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
    settings.set({ 'textEditor.googleSql.dryRunDiagnostics': true })
    expect(await labels()).toEqual(['View Estimate'])
    expect(queryHints.mock.calls.map(call => call[1])).toEqual([['ordinal'], ['ordinal']])
  })

  it('renews local hints after an execution attempt that publishes no query snapshot', async () => {
    const { controller, queries, publishRun, slot, quickInput } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always'
    })
    slot.setVisible(true)
    await tick()
    for (let n = 0; n < 2; n++) {
      queries.version++
      publishRun(undefined)
      await tick()
      expect(controller.inspect(tab)).toBe(true)
      expect(quickInput.getSnapshot().rows).toHaveLength(1)
      quickInput.hide('cancel')
    }
  })

  it.each([true, false])('offers a retry only while the history receipt still exists, expired=%s', async expired => {
    const { slot, controller, quickInput, publishRun, runs, notify } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.viewHistory.mode': 'always',
      'textEditor.queryHints.duration.mode': 'always', 'environment.queryHistory.enabled': true
    }, 1, { text, graph, connected: true })
    const run: QueryRunEvidence = {
      queryId: 'one', provider: 'sqlserver', kind: 'select', span: { start: 0, end: text.length },
      completedAt: Date.now(), elapsedMs: 42, historyId: crypto.randomUUID(), truncated: false
    }
    slot.setVisible(true)
    publishRun(run)
    await tick()
    runs.openHistory.mockImplementationOnce(async () => {
      if (expired) publishRun({ ...run, historyId: undefined })
      return false
    })
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(quickInput.getSnapshot().rows.findIndex(row => row.item.label === 'View in Query History'))
    await tick()
    expect(runs.openHistory).toHaveBeenCalledOnce()
    expect(runs.current(tab, run.queryId)).toBe(true)
    expect(notify).toHaveBeenCalledTimes(expired ? 0 : 1)
    if (!expired) expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Try again') }))
  })

  it.each(['reveal', 'hold', 'override', 'caret'])('never revives a pending BigQuery job link after restoring the %s', async change => {
    const { slot, controller, doc, editor, quickInput, publishRun, runs, notify } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.viewJob.mode': 'onDemand',
      'textEditor.queryHints.duration.mode': 'always', 'textEditor.queryHints.hold': 'ctrlAlt'
    }, 1, { text, graph, connected: true })
    doc.provider = 'bigquery'
    slot.setVisible(true)
    publishRun({
      queryId: 'one', provider: 'bigquery', kind: 'select', span: { start: 0, end: text.length },
      completedAt: Date.now(), elapsedMs: 42, truncated: false,
      job: { connectionId: doc.connectionId!, project: 'project', location: 'US', jobId: 'job' }
    })
    const hold = new KeyboardEvent('keydown', { key: 'Alt', altKey: true, ctrlKey: true })
    vi.spyOn(hold, 'getModifierState').mockImplementation(key => key === 'Alt' || key === 'Control')
    if (change === 'hold') controller.handleKeyDown(hold)
    else controller.toggleReveal(tab)
    await tick(450)
    const pending = deferred<void>()
    runs.openJob.mockImplementationOnce(async (_id, _query, allowed) => {
      await pending.promise
      return allowed()
    })
    const chooseJob = () => {
      expect(controller.inspect(tab)).toBe(true)
      const index = quickInput.getSnapshot().rows.findIndex(row => row.item.label === 'View BigQuery Job')
      expect(index).toBeGreaterThanOrEqual(0)
      quickInput.accept(index)
    }
    chooseJob()
    expect(runs.openJob.mock.calls[0][2]()).toBe(true)
    if (change === 'hold') {
      controller.handleKeyUp(new KeyboardEvent('keyup', { key: 'Alt' }))
      controller.handleKeyDown(hold)
    } else if (change === 'reveal') {
      controller.toggleReveal(tab)
      controller.toggleReveal(tab)
    } else if (change === 'override') {
      controller.setMode(tab, 'viewJob', 'off')
      controller.restoreModes(tab)
    } else {
      const before = editor.getPosition()!
      editor.setPosition({ lineNumber: 1, column: 2 })
      editor.setPosition(before)
    }
    await tick(450)
    expect(controller.isRevealed(tab)).toBe(true)
    pending.resolve()
    await expect(runs.openJob.mock.results[0].value).resolves.toBe(false)
    await tick()
    expect(notify).not.toHaveBeenCalled()
    chooseJob()
    expect(runs.openJob.mock.calls[1][2]()).toBe(true)
  })

  it.each(['View Retained Results', 'View BigQuery Job'])('supersedes a delayed BigQuery job reveal without stale feedback after %s', async next => {
    const { slot, controller, doc, quickInput, publishRun, runs, notify } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.viewJob.mode': 'always',
      'textEditor.queryHints.viewResults.mode': 'always'
    }, 1, { text, graph, connected: true })
    doc.provider = 'bigquery'
    slot.setVisible(true)
    publishRun({
      queryId: 'one', provider: 'bigquery', kind: 'select', span: { start: 0, end: text.length },
      completedAt: Date.now(), elapsedMs: 42, truncated: false,
      grid: { entryKey: 'e1', generation: 1, resultId: 1 },
      job: { connectionId: doc.connectionId!, project: 'project', location: 'US', jobId: 'job' }
    })
    await tick()
    const activate = (label: string) => {
      expect(controller.inspect(tab)).toBe(true)
      const index = quickInput.getSnapshot().rows.findIndex(row => row.item.label === label)
      expect(index).toBeGreaterThanOrEqual(0)
      quickInput.accept(index)
    }
    const pending = deferred<void>()
    runs.openJob.mockImplementationOnce(async (_id, _query, allowed) => {
      await pending.promise
      // Job History already rejects an older job reveal, but a grid reveal keeps the tab active.
      return next === 'View Retained Results' && allowed()
    })
    activate('View BigQuery Job')
    const first = runs.openJob.mock.calls[0][2]
    expect(first()).toBe(true)
    activate(next)
    const latest = next === 'View Retained Results' ? runs.openGrid.mock.calls[0][2] : runs.openJob.mock.calls[1][2]
    pending.resolve()
    await tick()
    expect(first()).toBe(false)
    expect(latest()).toBe(true)
    expect(notify).not.toHaveBeenCalled()
  })

  it('prefers exact run metadata while preserving independent BigQuery estimates and timing', async () => {
    const { slot, controller, doc, settings, quickInput, publishRun, publishSchema, queryHints, send } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.duration.mode': 'always', 'textEditor.queryHints.estimateDetails.mode': 'always',
      'textEditor.queryHints.resultSchema': true, 'textEditor.queryHints.estimatedSchema': true,
      'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, { text, graph, connected: true })
    doc.provider = 'bigquery'
    slot.setVisible(true)
    const labels = async () => {
      await tick()
      expect(controller.inspect(tab)).toBe(true)
      const items = quickInput.getSnapshot().rows.map(row => row.item.label)
      quickInput.hide('cancel')
      return items.sort()
    }
    publishSchema([{ name: 'a', type: 'STRING', mode: 'REQUIRED' }])
    expect(await labels()).toEqual(['STRING', 'View Estimate'])
    const run: QueryRunEvidence = {
      queryId: 'one', provider: 'bigquery', kind: 'select', span: { start: 0, end: text.length },
      completedAt: Date.now(), elapsedMs: 42, truncated: false, schema: [{ name: 'a', type: 'INT64' }]
    }
    publishRun(run)
    expect(await labels()).toEqual(['Elapsed 42 ms', 'INT64', 'View Estimate'])
    publishRun({ ...run, schema: [{ name: 'a', nullable: true }] })
    expect(await labels()).toEqual(['Elapsed 42 ms', 'STRING', 'View Estimate'])
    publishRun({ ...run, schema: [{ type: 'INT64' }, { type: 'DATE' }] })
    expect(await labels()).toEqual(['Elapsed 42 ms', 'STRING', 'View Estimate'])
    publishRun(run)
    settings.set({ 'textEditor.queryHints.resultSchema': false })
    expect(await labels()).toEqual(['Elapsed 42 ms', 'STRING', 'View Estimate'])
    settings.set({ 'textEditor.queryHints.estimatedSchema': false })
    expect(await labels()).toEqual(['Elapsed 42 ms', 'NUMERIC', 'View Estimate'])
    expect(queryHints).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps cost-only grouping support and an owned estimate action across unrelated preferences', async () => {
    const { controller, slot, doc, settings, quickInput, queryHints, evidenceChanged, bigQueryCost, execute } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.estimateDetails.mode': 'always', 'textEditor.queryHints.estimatedSchema': false,
      'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, { text, graph, connected: true })
    doc.provider = 'bigquery'
    slot.setVisible(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(['ordinal', 'outputType'])
    expect(controller.estimateOptions(tab)).toEqual({ enabled: true, schema: false })
    expect(controller.chooseMode(tab)).toBe(true)
    const picker = quickInput.getSnapshot().session
    evidenceChanged.emit(tab)
    await tick()
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session: picker })
    quickInput.hide('cancel')
    controller.indexChanged({ generation: 1, connectionId: doc.connectionId!, sequence: 1, reason: 'attached', datasets: [] })
    controller.indexChanged({ generation: 2, connectionId: doc.connectionId!, sequence: 2, reason: 'invalidated' })
    expect(bigQueryCost.invalidateHintEvidence).not.toHaveBeenCalled()
    settings.set({ 'queryExecution.bigQuery.costPrompt': false })
    expect(controller.inspect(tab)).toBe(true)
    const index = quickInput.getSnapshot().rows.findIndex(r => r.item.label === 'View Estimate')
    expect(index).toBeGreaterThanOrEqual(0)
    quickInput.accept(index)
    await tick()
    expect(execute).toHaveBeenCalledWith('editor.activateQueryHint', { tabId: tab }, 'toolbar')
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, title: 'BigQuery estimate' })
    expect(quickInput.getSnapshot().rows).toHaveLength(2)
    expect(queryHintActions.valid(execute.mock.calls[0][1])).toBe(false)
    controller.indexChanged({ generation: 1, connectionId: doc.connectionId!, sequence: 2, reason: 'invalidated' })
    expect(bigQueryCost.invalidateHintEvidence).toHaveBeenCalledWith(tab)
    controller.setMode(tab, 'estimateDetails', 'off')
    expect(quickInput.visible).toBe(false)
    await tick()
    expect(queryHints.mock.calls[1][1]).toEqual(['outputType'])
  })

  it('keeps local reference navigation across a dry-run repaint but retires it with the analysis', async () => {
    const sample = queryHintGraphSchema(cte).parse({ ...cteGraph, provider: 'bigquery',
      items: cteGraph.items.map(item => item.kind === 'scope' && item.id === 0 ? { ...item, returnsRows: true } : item) })
    const { slot, controller, doc, editor, model, quickInput, queryHints, evidenceChanged } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteReferences.mode': 'always',
      'textEditor.queryHints.estimateDetails.mode': 'always', 'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, { text: cte, graph: sample, connected: true })
    doc.provider = 'bigquery'
    slot.setVisible(true)
    const inspect = async () => {
      await tick()
      expect(controller.inspect(tab)).toBe(true)
      quickInput.accept(quickInput.getSnapshot().rows.findIndex(row => row.item.label === 'c · 2 references'))
      expect(quickInput.getSnapshot().title).toBe('References · c')
      const session = quickInput.getSnapshot().session
      evidenceChanged.emit(tab)
      await tick()
      expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session })
      return session
    }
    quickInput.accept(1, await inspect())
    expect(model.getOffsetAt(editor.getSelection()!.getStartPosition())).toBe(cte.indexOf('c b'))
    const stale = await inspect()
    model.setValue('SELECT 1')
    expect(quickInput.visible).toBe(false)
    quickInput.accept(1, stale)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it('hands the preview from the hint inspector to estimate details and releases it on scope loss', async () => {
    const { slot, controller, doc, editor, model, quickInput, bigQueryCost } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.estimateDetails.mode': 'always',
      'textEditor.queryHints.estimateDetails.scope': 'selection', 'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, { text, graph, connected: true })
    doc.provider = 'bigquery'
    const statement = { ...bigQueryCost.hintEvidence(), kind: 'statement' as const }
    bigQueryCost.hintEvidence = () => statement
    const list = vi.fn(), details = vi.fn()
    bigQueryCost.holdStatementEstimate.mockReturnValueOnce(list).mockReturnValueOnce(details)
    slot.setVisible(true)
    editor.setSelection({ startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 })
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(bigQueryCost.holdStatementEstimate).toHaveBeenCalledExactlyOnceWith(tab, model, statement)
    quickInput.accept(0)
    expect(bigQueryCost.holdStatementEstimate).toHaveBeenCalledTimes(2)
    expect(list).not.toHaveBeenCalled()
    await tick()
    expect(list).toHaveBeenCalledOnce()
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, title: 'BigQuery estimate' })
    expect(details).not.toHaveBeenCalled()
    editor.setPosition({ lineNumber: 1, column: 2 })
    await tick()
    expect(quickInput.visible).toBe(false)
    expect(details).toHaveBeenCalledOnce()
  })

  it('rejects a stale estimate action as soon as its selection scope is lost', async () => {
    const { slot, controller, doc, editor, quickInput, execute } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.estimateDetails.mode': 'always',
      'textEditor.queryHints.estimateDetails.scope': 'selection', 'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, { text, graph, connected: true })
    doc.provider = 'bigquery'
    slot.setVisible(true)
    editor.setSelection({ startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 })
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    editor.setPosition({ lineNumber: 1, column: 2 })
    quickInput.accept(0)
    expect(execute).not.toHaveBeenCalled()
    expect(quickInput.visible).toBe(false)
  })

  it('remaps Run, history, estimate and Peek after trimming a combined BigQuery list by priority', async () => {
    const names = Array.from({ length: 50 }, (_, i) => 't' + i)
    const sql = 'SELECT 1 FROM ' + names.map(name => 'dbo.' + name).join(', ')
    const sample = queryHintGraphSchema(sql).parse({ ...graph, provider: 'bigquery', items: [
      { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
      { kind: 'output', id: 1, scope: 0, ordinal: 1, form: 'literal', span: { start: 7, end: 8 } },
      ...names.map((name, i) => {
        const start = sql.indexOf('dbo.' + name)
        return { kind: 'source', id: i + 2, scope: 0, usage: 'read', name: { value: name, evidence: 'syntax' },
          span: { start, end: start + 4 + name.length }, object: { path: ['sales-one', 'dbo', name], kind: 'table' } }
      })
    ] })
    const { slot, controller, doc, quickInput, peek, queryHints, queries, resolvePositioned, publishRun, runs } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.maxItems': 100,
      'environment.queryHistory.enabled': true, 'textEditor.queryHints.viewHistory.mode': 'always', 'textEditor.queryHints.viewHistory.priority': 98,
      'textEditor.queryHints.run.mode': 'always', 'textEditor.queryHints.run.readsOnly': false, 'textEditor.queryHints.run.priority': 99,
      'textEditor.queryHints.objectKind.mode': 'always', 'textEditor.queryHints.objectPeek.mode': 'always',
      'textEditor.queryHints.estimateDetails.mode': 'always', 'textEditor.queryHints.estimateDetails.priority': 100,
      'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, { text: sql, graph: sample })
    doc.provider = 'bigquery'
    publishRun({ queryId: 'captured', provider: 'bigquery', kind: 'select', span: { start: 0, end: sql.length },
      completedAt: Date.now(), elapsedMs: 42, truncated: false, historyId: crypto.randomUUID() })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    const rows = () => quickInput.getSnapshot().rows
    expect(rows()).toHaveLength(100)
    quickInput.accept(rows().findIndex(row => row.item.label === 'View Estimate'))
    expect(quickInput.getSnapshot().title).toBe('BigQuery estimate')
    expect(peek).not.toHaveBeenCalled()
    quickInput.hide('cancel')
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(rows().findIndex(row => row.item.label === 'View in Query History'))
    expect(runs.openHistory).toHaveBeenCalledWith(tab, 'captured', expect.any(Function))
    expect(peek).not.toHaveBeenCalled()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(rows().findIndex(row => row.item.label.startsWith('Peek')))
    expect(peek).toHaveBeenCalledOnce()
    expect(peek.mock.calls[0][4]?.ref).toMatchObject({ object: { kind: 'bqTable', name: 't0' } })
    expect(resolvePositioned).not.toHaveBeenCalled()
    expect(queryHints).toHaveBeenCalledOnce()
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(rows().findIndex(row => row.item.label === 'Run This Statement'))
    await tick()
    const review = controller.runReview.getSnapshot()!
    expect(review).toMatchObject({ title: 'Review SELECT', sql })
    // Restoring Run after hiding it cannot reinstate an earlier review's permission.
    controller.setMode(tab, 'run', 'off')
    controller.restoreModes(tab)
    controller.runReview.answer(review, true)
    await tick()
    expect(queries.execute).not.toHaveBeenCalled()
    expect(peek).toHaveBeenCalledOnce()
  })

  it.each(['sqlserver', 'bigquery'] as const)('keeps the accepted %s history click through a late graph and label refresh', async provider => {
    const { slot, controller, doc, editor, documents, evidenceChanged, queryHints, publishRun, runs } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.describeSchema.mode': 'always', 'textEditor.queryHints.viewHistory.mode': 'always',
      'environment.queryHistory.enabled': true
    }, 1, { text, graph, connected: true })
    doc.provider = provider
    publishRun({ queryId: 'captured', provider, kind: 'select', span: { start: 0, end: text.length },
      completedAt: Date.now(), elapsedMs: 42, truncated: false, historyId: crypto.randomUUID() })
    slot.setVisible(true)
    await tick(50)
    expect(queryHints).not.toHaveBeenCalled()
    const click = () => {
      const buttons = editor.getContainerDomNode().querySelectorAll<HTMLButtonElement>('.query-hint-action')
      const history = Array.from(buttons).filter(button => button.textContent === 'View in Query History')
      expect(history).toHaveLength(1)
      history[0].click()
    }
    // The history service checks the permission again after both list and detail reads.
    let finish!: () => void
    runs.openHistory.mockImplementationOnce(async (_tab, _query, current) => {
      await new Promise<void>(resolve => { finish = resolve })
      return current()
    })
    click()
    expect(runs.openHistory).toHaveBeenCalledExactlyOnceWith(tab, 'captured', expect.any(Function))
    const allowed = runs.openHistory.mock.calls[0][2]
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    expect(allowed()).toBe(true)
    if (provider === 'bigquery') evidenceChanged.emit(tab)
    else documents.notify() // Queue Describe availability without changing the editor.
    expect(allowed()).toBe(true)
    await tick()
    finish()
    await expect(runs.openHistory.mock.results[0].value).resolves.toBe(true)
    documents.notify()
    click()
    expect(runs.openHistory).toHaveBeenCalledTimes(2)
    editor.setPosition({ lineNumber: 1, column: 2 })
    expect(runs.openHistory.mock.calls[1][2]()).toBe(false)
    await tick()
    click()
    controller.toggleReveal(tab)
    expect(runs.openHistory.mock.calls[2][2]()).toBe(false)
  })

  it.each([
    { jobLabel: 'Script · View BigQuery Job', part: undefined, cancel: false },
    { jobLabel: 'Result 1 · View BigQuery Job', part: 0, cancel: true }
  ])('supersedes a pending $jobLabel when the script results picker opens', async ({ jobLabel, part, cancel }) => {
    const sql = 'SELECT 10;\r\nSELECT 20;'
    const provider = 'bigquery' as const
    const sample = queryHintGraphSchema(sql).parse({ provider, items: [], edges: [], isIncomplete: false, reasons: [] })
    const { slot, controller, doc, quickInput, publishRun, runs, notify } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.viewJob.mode': 'always',
      'textEditor.queryHints.viewJob.children': true, 'textEditor.queryHints.viewJob.showJobId': false,
      'textEditor.queryHints.viewResults.mode': 'always', 'textEditor.queryHints.viewResults.includeBatch': true
    }, 1, { text: sql, graph: sample, connected: true })
    doc.provider = provider
    const identity = { queryId: 'batch', provider, truncated: false }
    const ref = { connectionId: doc.connectionId!, project: 'sales-demo', location: 'US' }
    slot.setVisible(true)
    publishRun({ ...identity, kind: 'batch', span: { start: 0, end: sql.length }, completedAt: Date.now(), elapsedMs: 63,
      job: { ...ref, jobId: 'parent', script: true },
      parts: [0, sql.lastIndexOf('SELECT')].map((start, index) => ({
        ...identity, index, kind: 'select', span: { start, end: start + 10 },
        job: { ...ref, jobId: 'child_' + index, parentJobId: 'parent' },
        grid: { entryKey: 'grid-' + index, generation: 1, resultId: index + 1 }
      })) })
    await tick()
    const activate = (label: string) => {
      expect(controller.inspect(tab)).toBe(true)
      const index = quickInput.getSnapshot().rows.findIndex(row => row.item.label === label)
      expect(index).toBeGreaterThanOrEqual(0)
      quickInput.accept(index)
    }
    let finish!: () => void
    runs.openJob.mockImplementationOnce(async (_id, _query, allowed) => {
      await new Promise<void>(resolve => { finish = resolve })
      return allowed()
    })
    activate(jobLabel)
    const first = runs.openJob.mock.calls[0]
    expect(first[3]).toBe(part)
    expect(first[2]()).toBe(true)
    activate('Script · View Retained Results (2)')
    const { session, rows } = quickInput.getSnapshot()
    expect(rows.map(row => row.item.label)).toEqual(['Result 1', 'Result 2'])
    // The picker owns the new click immediately, even if the user later presses Escape.
    expect(first[2]()).toBe(false)
    if (cancel) quickInput.hide('cancel')
    finish()
    await expect(runs.openJob.mock.results[0].value).resolves.toBe(false)
    await tick()
    expect(notify).not.toHaveBeenCalled()
    expect(runs.openGrid).not.toHaveBeenCalled()
    if (cancel) {
      expect(quickInput.visible).toBe(false)
      return
    }
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session })
    quickInput.accept(1, session)
    expect(runs.openGrid).toHaveBeenCalledWith(tab, 'batch', expect.any(Function), 1)
    await expect(runs.openGrid.mock.results[0].value).resolves.toBe(true)
  })

  it.each(['sqlserver', 'bigquery'] as const)('keeps the %s result picker tied to the run through graph and history updates', async provider => {
    const sql = 'SELECT 10;\r\nSELECT 20;'
    const sample = queryHintGraphSchema(sql).parse({ provider, items: [], edges: [], isIncomplete: false, reasons: [] })
    const { slot, controller, doc, editor, quickInput, queryHints, publishRun, runs, settings, evidenceChanged } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.viewResults.mode': 'always', 'textEditor.queryHints.viewResults.includeBatch': true,
      'environment.queryHistory.enabled': true, 'textEditor.queryHints.viewHistory.mode': 'always',
      'textEditor.queryHints.viewHistory.includeBatch': true
    }, 1, { text: sql, graph: sample })
    doc.provider = provider
    const identity = { queryId: 'batch', provider, truncated: false }
    const batch: QueryRunEvidence = { ...identity, kind: 'batch', span: { start: 0, end: sql.length }, completedAt: Date.now(), elapsedMs: 63,
      parts: [0, sql.lastIndexOf('SELECT')].map((start, index) => ({
        ...identity, index, kind: 'select', span: { start, end: start + 10 },
        grid: { entryKey: 'grid-' + index, generation: 1, resultId: index + 1 }
      })) }
    publishRun(batch)
    // On return from history, retained links are present before the first language response.
    slot.setVisible(true)
    await tick(50)
    expect(queryHints).not.toHaveBeenCalled()
    const open = () => {
      expect(controller.inspect(tab)).toBe(true)
      const label = (provider === 'sqlserver' ? 'Batch' : 'Script') + ' · View Retained Results (2)'
      quickInput.accept(quickInput.getSnapshot().rows.findIndex(r => r.item.label === label))
      expect(quickInput.getSnapshot().rows.map(r => r.item.label)).toEqual(['Result 1', 'Result 2'])
      return quickInput.getSnapshot().session
    }
    const session = open()
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session })
    if (provider === 'bigquery') evidenceChanged.emit(tab)
    // Recording finishes after the picker opens. It adds a receipt but keeps every grid.
    publishRun({ ...batch, historyId: crypto.randomUUID() })
    await tick()
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session })
    quickInput.accept(1)
    expect(runs.openGrid).toHaveBeenCalledWith(tab, 'batch', expect.any(Function), 1)
    await expect(runs.openGrid.mock.results[0].value).resolves.toBe(true)
    await tick()
    const superseded = open()
    const next = { ...batch, queryId: 'new-run' }
    publishRun(next)
    expect(quickInput.visible).toBe(false)
    await tick()
    const replacement = open()
    quickInput.accept(1, superseded)
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session: replacement })
    expect(runs.openGrid).toHaveBeenCalledOnce()
    publishRun({ ...next, parts: next.parts?.map(part => ({ ...part, grid: { ...part.grid!, entryKey: 'new-' + part.index } })) })
    expect(quickInput.visible).toBe(false)
    await tick()
    const previous = editor.getPosition()!
    const retired = open()
    editor.setPosition({ lineNumber: 2, column: 1 })
    editor.setPosition(previous)
    expect(quickInput.visible).toBe(false)
    await tick()
    const fresh = open()
    quickInput.accept(1, retired)
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, session: fresh })
    settings.set({ 'textEditor.queryHints.viewResults.includeBatch': false })
    expect(quickInput.visible).toBe(false)
    expect(runs.openGrid).toHaveBeenCalledOnce()
  })

  it('reuses split layout reservations on font changes and releases them on hide, edit and disposal', async () => {
    const { slot, controller, editor, other, model, queryHints, bigQueryCost } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always'
    })
    const reserve = vi.spyOn(bigQueryCost.hintBudget, 'reserveLayout')
    const release = vi.spyOn(bigQueryCost.hintBudget, 'release')
    const sibling = controller.bindEditor(other)
    slot.setVisible(true)
    sibling.setVisible(true)
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    expect(reserve).toHaveBeenCalledTimes(2)
    const [[first, size], [second, otherSize]] = reserve.mock.calls
    expect(size).toBeGreaterThan(0)
    expect(otherSize).toBe(size)
    expect(first).not.toBe(second)
    editor.updateOptions({ fontSize: 18 })
    await tick()
    expect(reserve).toHaveBeenCalledTimes(2)
    slot.setVisible(false)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(queryHintViews.has(other)).toBe(true)
    expect(release.mock.calls.filter(([key]) => key === first || key === second)).toHaveLength(1)
    model.setValue(text + ' ')
    expect(release.mock.calls.some(([key]) => key === first)).toBe(true)
    expect(release.mock.calls.some(([key]) => key === second)).toBe(true)
    await tick(300)
    const [latest] = reserve.mock.calls.at(-1)!
    expect(latest).not.toBe(first)
    expect(latest).not.toBe(second)
    sibling.dispose()
    expect(release.mock.calls.some(([key]) => key === latest)).toBe(true)
  })

  it.each([false, true])('keeps pending caret work when only the layout is evicted (pinned %s)', async pin => {
    const limit = 4096
    const { editor, controller, highlights, queryHints, bigQueryCost } = traceFixture({
      'textEditor.queryHints.insertTarget.mode': 'always', 'textEditor.queryHints.trace.pin': pin
    }, limit)
    const budget = bigQueryCost.hintBudget
    const retained = vi.spyOn(budget, 'retain')
    await tick()
    expect(highlights()).toHaveLength(2)
    expect(queryHintViews.has(editor)).toBe(true)
    editor.setPosition({ lineNumber: 1, column: 1 })
    // Displace only the labels between selection change and the scheduled trace update.
    const [owner, result] = retained.mock.calls[0]
    const graphBytes = new TextEncoder().encode(JSON.stringify(result)).length
    budget.touch(owner)
    const pad = 'x'.repeat(limit - graphBytes - JSON.stringify({ pad: '' }).length)
    expect(budget.retain({}, { pad }, vi.fn())).toBe(true)
    expect(queryHintViews.has(editor)).toBe(false)
    await tick()
    expect(highlights()).toHaveLength(pin ? 2 : 0)
    expect(controller.hasTrace(tab)).toBe(pin)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it('evicts an inspector before its graph and retries a refused layout without a new analysis', async () => {
    const limit = 4096
    const { slot, controller, editor, queryHints, execute, quickInput, bigQueryCost } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.cteReferences.mode': 'always'
    }, 1, { text: cte, graph: cteGraph, limit })
    const budget = bigQueryCost.hintBudget, pressure = {}, displaced = vi.fn()
    const retained = vi.spyOn(budget, 'retain')
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    const session = quickInput.getSnapshot().session
    const [owner, result] = retained.mock.calls[0]
    const graphBytes = new TextEncoder().encode(JSON.stringify(result)).length
    budget.touch(owner)
    const pad = 'x'.repeat(limit - graphBytes - JSON.stringify({ pad: '' }).length)
    expect(budget.retain(pressure, { pad }, displaced)).toBe(true)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(quickInput.visible).toBe(false)
    quickInput.accept(0, session)
    expect(execute).not.toHaveBeenCalled()
    const missing = vi.fn()
    expect(controller.inspect(tab, missing)).toBe(false)
    expect(missing).toHaveBeenCalledWith(expect.stringContaining('cache is full'))
    expect(displaced).not.toHaveBeenCalled()
    budget.release(pressure)
    expect(controller.inspect(tab)).toBe(true)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it('preserves a resolved wildcard on estimate refresh and evicts its mapping with the local graph', async () => {
    const sql = 'SELECT * FROM (SELECT 1 AS n) d'
    const sample = queryHintGraphSchema(sql).parse({ provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: [], items: [
      { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
      { kind: 'star', id: 1, scope: 0, span: { start: 7, end: 8 }, source: 2 },
      { kind: 'source', id: 2, scope: 0, span: { start: 14, end: sql.length }, local: true }
    ] })
    const star = sample.items[1]
    if (star.kind !== 'star') throw new Error('Expected a wildcard')
    const { slot, controller, doc, editor, model, quickInput, resolveStars, bigQueryCost, evidenceChanged, queryHints } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.starPreview.mode': 'always',
      'textEditor.queryHints.lineage.mode': 'always', 'textEditor.queryHints.estimateDetails.mode': 'always',
      'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, { text: sql, graph: sample, connected: true, limit: 4096 })
    doc.provider = 'bigquery'
    vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([model.getFullModelRange()])
    resolveStars.mockResolvedValue([{ star, qualified: false, columns: [{ name: 'n', sql: 'd.n' }] }])
    const retain = vi.spyOn(bigQueryCost.hintBudget, 'retain')
    slot.setVisible(true)
    await tick()
    expect(retain.mock.calls[1][1]).toMatchObject({ additions: { items: [{ kind: 'output', ordinal: 1 }] } })
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(quickInput.getSnapshot().rows.findIndex(row => row.item.label === 'View Estimate'))
    expect(quickInput.getSnapshot().title).toBe('BigQuery estimate')
    evidenceChanged.emit(tab)
    expect(quickInput.visible).toBe(false)
    await tick()
    expect(resolveStars).toHaveBeenCalledOnce()
    expect(controller.inspect(tab)).toBe(true)
    quickInput.accept(quickInput.getSnapshot().rows.findIndex(row => row.item.label === 'Preview Columns'))
    expect(quickInput.getSnapshot().title).toBe('Preview columns')
    expect(bigQueryCost.hintBudget.retain({}, { other: 'x'.repeat(4048) }, vi.fn())).toBe(true)
    await tick()
    expect(quickInput.visible).toBe(false)
    expect(controller.inspect(tab)).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it('keeps Peek independent from consent and shares the local graph budget with approved metadata', async () => {
    const sample = queryHintGraphSchema(text).parse({ ...graph, items: [...graph.items,
      { kind: 'source', id: 2, scope: 0, usage: 'read', name: { value: 't', evidence: 'syntax' },
        span: { start: 18, end: 19 }, object: { path: ['Sales', 'dbo', 't'], kind: 'table' } }] })
    const { slot, controller, peek, send, quickInput, describeOutput, queryHints } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.objectPeek.mode': 'always',
      'textEditor.queryHints.describeSchema.mode': 'always', 'textEditor.queryHints.describeSchema.inline': true,
      'textEditor.queryHints.outputType.mode': 'always'
    }, 1, { text, graph: sample })
    const retained = vi.spyOn(describeOutput.hintBudget, 'retain')
    const labels = () => quickInput.getSnapshot().rows.map(row => row.item.label)
    slot.setVisible(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(['describeSchema', 'objectPeek', 'outputType'])
    expect(controller.inspect(tab)).toBe(true)
    expect(labels().some(label => label.startsWith('Peek'))).toBe(true)
    quickInput.accept(labels().indexOf('Describe Schema…'))
    expect(quickInput.getSnapshot().title).toMatch(/^Describe Output Schema: /)
    expect(send).not.toHaveBeenCalled()
    expect(peek).not.toHaveBeenCalled()
    quickInput.accept(1)
    await tick()
    expect(send).toHaveBeenCalledOnce()
    expect(retained.mock.calls.map(([, result]) => result)).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'sqlserver' }), expect.objectContaining({ status: 'available' })
    ]))
    quickInput.hide('cancel')
    expect(controller.inspect(tab)).toBe(true)
    expect(labels()).toContain('varchar(64)')
    quickInput.accept(labels().findIndex(label => label.startsWith('Peek')))
    expect(peek).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
  })

  it('keeps Describe dormant until explicitly approved, then reconciles inline evidence only with the owning editor', async () => {
    const { slot, controller, queryHints, execute, send, quickInput, settings, editor, model } = fixture({
      'textEditor.queryHints.defaultMode': 'always', 'textEditor.queryHints.describeSchema.inline': true
    }, 1, { text, graph, connected: true })
    slot.setVisible(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).not.toContain('describeSchema')
    expect(controller.canDescribe(tab)).toBe(true)
    controller.toggleReveal(tab)
    await tick()
    expect(queryHints.mock.calls[1][1]).toContain('describeSchema')
    expect(send).not.toHaveBeenCalled()
    expect(controller.inspect(tab)).toBe(true)
    const labels = () => quickInput.getSnapshot().rows.map(row => row.item.label)
    const pick = labels().indexOf('Describe Schema…')
    expect(pick).toBeGreaterThanOrEqual(0)
    quickInput.accept(pick)
    expect(execute).toHaveBeenCalledWith('editor.activateQueryHint', { tabId: tab }, 'toolbar')
    expect(quickInput.getSnapshot().title).toMatch(/^Describe Output Schema: /)
    expect(send).not.toHaveBeenCalled()
    quickInput.accept(1)
    await tick()
    expect(send).toHaveBeenCalledOnce()
    expect(quickInput.getSnapshot().title).toBe('SQL Server output schema')
    quickInput.accept()
    expect(editor.getPosition()?.column).toBe(8)
    expect(controller.inspect(tab)).toBe(true)
    expect(labels()).toContain('varchar(64)')
    expect(labels()).not.toContain('tinyint')
    quickInput.hide('cancel')
    expect(model.getValue()).toBe(text)
    settings.set({ 'textEditor.queryHints.describedSchema': false })
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(labels()).toContain('tinyint')
    expect(labels()).not.toContain('varchar(64)')
    quickInput.hide('cancel')
    expect(controller.canDescribe(tab)).toBe(true)
    const explicit = controller.describe(tab)
    quickInput.accept(1)
    await explicit
    quickInput.hide('cancel')
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(labels()).toContain('tinyint')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('presents an approved schema across display changes without sending again, and drops it on Off', async () => {
    const { slot, controller, send, quickInput, settings } = fixture({
      'textEditor.queryHints.defaultMode': 'always', 'textEditor.queryHints.describeSchema.inline': false
    }, 1, { text, graph, connected: true })
    slot.setVisible(true)
    await tick()
    const pending = controller.describe(tab)
    quickInput.accept(1)
    await pending
    quickInput.hide('cancel')
    const labels = async () => {
      await tick()
      expect(controller.inspect(tab)).toBe(true)
      const labels = quickInput.getSnapshot().rows.map(row => row.item.label)
      quickInput.hide('cancel')
      return labels
    }
    expect(await labels()).toContain('tinyint')
    settings.set({ 'textEditor.queryHints.describeSchema.inline': true })
    expect(await labels()).toContain('varchar(64)')
    settings.set({ 'textEditor.queryHints.outputType.casing': 'upper' })
    expect(await labels()).toContain('VARCHAR(64)')
    settings.set({ 'textEditor.queryHints.describedSchema': false })
    expect(await labels()).toContain('TINYINT')
    settings.set({ 'textEditor.queryHints.describedSchema': true })
    expect(await labels()).toContain('VARCHAR(64)')
    controller.setMode(tab, 'describeSchema', 'off')
    controller.restoreModes(tab)
    expect(await labels()).toContain('TINYINT')
    expect(send).toHaveBeenCalledOnce()
  })

  it('shares one cache budget across local graphs, approved descriptions and estimates', async () => {
    const { slot, controller, quickInput, send, queryHints, bigQueryCost, editor } = fixture({
      'textEditor.queryHints.defaultMode': 'always', 'textEditor.queryHints.describeSchema.inline': true
    }, 1, { text, graph, connected: true, limit: 4096 })
    const retain = vi.spyOn(bigQueryCost.hintBudget, 'retain')
    slot.setVisible(true)
    await tick()
    expect(retain.mock.calls[0][1]).toMatchObject({ provider: 'sqlserver' })
    const pending = controller.describe(tab)
    quickInput.accept(1)
    await pending
    await tick()
    expect(retain.mock.calls[1][1]).toMatchObject({ status: 'available' })
    expect(quickInput.getSnapshot().title).toBe('SQL Server output schema')
    expect(queryHintViews.has(editor)).toBe(true)
    // Another tab's estimate displaces both the graph and the schema inspector.
    expect(bigQueryCost.hintBudget.retain({}, { fields: 'x'.repeat(4052) }, vi.fn())).toBe(true)
    await tick()
    expect(quickInput.visible).toBe(false)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
  })

  it('offers Describe at the end of a SELECT before a newline and leaves the following blank line alone', async () => {
    const { slot, controller, editor, model, quickInput, send } = fixture({
      'textEditor.queryHints.defaultMode': 'statement', 'textEditor.queryHints.describeSchema.mode': 'statement'
    }, 1, { text, graph, connected: true })
    model.setValue(text + '\n')
    editor.setPosition({ lineNumber: 1, column: text.length + 1 })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(expect.arrayContaining(['Describe Schema…', 'tinyint']))
    quickInput.hide('cancel')
    editor.setPosition({ lineNumber: 2, column: 1 })
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not schedule a provider call from mode changes or selection and revokes a pending consent on mute or hide', async () => {
    const { slot, controller, queryHints, send, quickInput, editor, settings } = fixture(onDemand, 1, { text, graph, connected: true })
    slot.setVisible(true)
    await tick()
    expect(queryHints).not.toHaveBeenCalled()
    const pending = controller.describe(tab)
    const session = quickInput.getSnapshot().session
    expect(quickInput.visible).toBe(true)
    controller.toggleMute(tab)
    expect(quickInput.visible).toBe(false)
    quickInput.accept(1, session)
    await pending
    expect(controller.canDescribe(tab)).toBe(false)
    controller.toggleMute(tab)
    const second = controller.describe(tab)
    slot.setVisible(false)
    await second
    expect(quickInput.visible).toBe(false)
    slot.setVisible(true)
    editor.setSelection(new monaco.Selection(1, 1, 1, 8))
    expect(controller.canDescribe(tab)).toBe(false)
    editor.setPosition({ lineNumber: 1, column: 1 })
    expect(controller.canDescribe(tab)).toBe(true)
    controller.setMode(tab, 'describeSchema', 'off')
    expect(controller.canDescribe(tab)).toBe(false)
    await controller.describe(tab)
    controller.restoreModes(tab)
    settings.set({ 'textEditor.queryHints.enabled': false })
    expect(controller.canDescribe(tab)).toBe(false)
    await tick()
    expect(send).not.toHaveBeenCalled()
    expect(queryHints).not.toHaveBeenCalled()
  })

  it('revokes a pending wildcard edit and closes its preview on presentation changes with trace active', async () => {
    const text = 'SELECT * FROM t'
    const star: QueryHintStar['star'] = { kind: 'star', id: 1, scope: 0, source: 2, span: { start: 7, end: 8 } }
    const graph = queryHintGraphSchema(text).parse({
      provider: 'sqlserver', isIncomplete: true, reasons: ['unknownWidth'], edges: [], items: [
        { kind: 'scope', id: 0, span: { start: 0, end: text.length }, returnsRows: true }, star,
        { kind: 'source', id: 2, scope: 0, span: { start: 14, end: 15 }, local: true }
      ]
    })
    const render = vi.spyOn(WildcardHints.prototype, 'labels')
    const { editor, slot, queryHints, resolveStars, settings, quickInput } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.starPreview.mode': 'always',
      'textEditor.queryHints.starAction.mode': 'always', 'textEditor.queryHints.trace.mode': 'always'
    }, 1, { text, graph })
    vi.spyOn(editor, 'getVisibleRanges').mockReturnValue([new monaco.Range(1, 1, 1, text.length + 1)])
    const columns = Array.from({ length: 201 }, (_, i) => ({ name: 'c' + i, sql: 'c' + i }))
    let confirm: (() => boolean) | undefined
    resolveStars.mockImplementation(async (_, facts, _editor, current) => [{
      star: facts.items[1] as QueryHintStar['star'], columns, qualified: false, invoke: async () => { confirm = current }
    }])
    slot.setVisible(true)
    await tick()
    const [preview, expand] = render.mock.calls.at(-1)![4]
    await expand()
    expect(confirm?.()).toBe(true)
    settings.set({ 'textEditor.queryHints.starAction.bare': false })
    expect(confirm?.()).toBe(false)
    await preview()
    expect(quickInput.visible).toBe(false)
    await tick()
    await render.mock.calls.at(-1)![4][0]()
    expect(quickInput.visible).toBe(true)
    settings.set({ 'textEditor.queryHints.starPreview.typeDetail': false })
    expect(quickInput.visible).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it('requires loaded settings and an ordinary visible editor, and revokes the proof fixture and preview owners', async () => {
    const { slot, controller, doc, group, documents, model, queryHints, queries, settings, workspace } = fixture({}, 0)
    slot.setVisible(true)
    await tick()
    slot.setVisible(false)
    settings.set({})
    await tick()
    doc.kind = 'xml'
    slot.setVisible(true)
    await tick()
    doc.kind = undefined
    doc.multiMode = 'same'
    documents.notify()
    await tick()
    doc.multiMode = 'cross'
    documents.notify()
    await tick()
    doc.multiMode = undefined
    group.hidden = true
    documents.notify()
    await tick()
    group.hidden = false
    workspace.hidden = true
    workspace.notify()
    await tick()
    workspace.hidden = false
    queries.running = 'preview'
    queries.notify()
    await tick()
    queries.running = undefined
    const proof = controller.suspendFixture(model)
    await tick()
    expect(queryHints).not.toHaveBeenCalled()
    expect(controller.toggleReveal(tab)).toBe(false)
    proof.dispose()
    await tick(99)
    expect(queryHints).not.toHaveBeenCalled()
    await tick(1)
    expect(queryHints).toHaveBeenCalledOnce()
    slot.dispose()
    expect(controller.available(tab)).toBe(false)
  })

  it('makes no request for Off or On demand until a scoped reveal or explicit override, and honors master and mute', async () => {
    const { slot, controller, queryHints, settings, editor } = fixture({ ...onDemand, 'textEditor.queryHints.ordinal.mode': 'off' })
    slot.setVisible(true)
    await tick()
    expect(queryHints).not.toHaveBeenCalled()
    expect(controller.toggleReveal(tab)).toBe(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(activeHintIds.filter(id =>
      supportsHint(id, 'sqlserver') && !isRunHint(id) && id !== 'run' && id !== 'ordinal' && id !== 'describeSchema').sort())
    expect(queryHintViews.has(editor)).toBe(true)
    expect(controller.toggleMute(tab)).toBe(true)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(controller.toggleReveal(tab)).toBe(false)
    expect(controller.configure(tab, 'outputType')).toBe(true)
    expect(settings.openDialog).toHaveBeenCalledWith(undefined, 'textEditor.queryHints.outputType.mode')
    controller.toggleMute(tab)
    settings.set({ 'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.ctePreview.mode': 'off' })
    controller.toggleReveal(tab)
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    expect(controller.setMode(tab, 'outputType', 'always')).toBe(true)
    await tick()
    expect(queryHints.mock.calls[1][1]).toEqual(['outputType'])
    settings.set({ 'textEditor.queryHints.enabled': false })
    expect(queryHintViews.has(editor)).toBe(false)
    expect(controller.inspect(tab)).toBe(false)
    expect(controller.setMode(tab, 'ordinal', 'always')).toBe(false)
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(2)
  })

  it('requests each conversion family on its own and withholds both while local inference is disabled', async () => {
    const { slot, queryHints, settings } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.narrowing.mode': 'always',
      'textEditor.queryHints.localInference': false
    })
    slot.setVisible(true)
    await tick()
    expect(queryHints).not.toHaveBeenCalled()
    settings.set({ 'textEditor.queryHints.localInference': true })
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(['narrowing'])
    settings.set({ 'textEditor.queryHints.narrowing.mode': 'off', 'textEditor.queryHints.implicitConversion.mode': 'always' })
    await tick()
    expect(queryHints.mock.calls[1][1]).toEqual(['implicitConversion'])
    settings.set({ 'textEditor.queryHints.localInference': false })
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(2)
  })

  it('clears stale labels immediately and waits from the last edit using the saved pause or the minimum', async () => {
    const wait = 'textEditor.queryHints.appearance.hideEditing'
    const { slot, model, editor, settings, queryHints } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.typingPause': 750
    })
    slot.setVisible(true)
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    const editTwice = async (pause: number) => {
      const before = queryHints.mock.calls.length
      expect(queryHintViews.has(editor)).toBe(true)
      model.setValue(text + ' ')
      expect(queryHintViews.has(editor)).toBe(false)
      await tick(50)
      model.setValue(text)
      await tick(pause - 1)
      expect(queryHints).toHaveBeenCalledTimes(before)
      expect(queryHintViews.has(editor)).toBe(false)
      await tick(1)
      expect(queryHints).toHaveBeenCalledTimes(before + 1)
      await tick(20)
      expect(queryHintViews.has(editor)).toBe(true)
    }
    await editTwice(750)
    settings.set({ [wait]: false })
    await editTwice(100)
    settings.set({ [wait]: true })
    await editTwice(750)
    settings.set({ 'textEditor.queryHints.enabled': false, [wait]: false })
    model.setValue(text + ' ')
    await tick(1000)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(queryHints).toHaveBeenCalledTimes(4)
  })

  it('retimes pending analysis without refreshing valid hints when the typing preference changes', async () => {
    const wait = 'textEditor.queryHints.appearance.hideEditing'
    const { slot, model, editor, settings, queryHints } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.typingPause': 1000
    })
    slot.setVisible(true)
    await tick()
    model.setValue(text + ' ')
    await tick(200)
    settings.set({ [wait]: false })
    await tick(100)
    expect(queryHints).toHaveBeenCalledTimes(2)
    await tick(20)
    settings.set({ [wait]: true })
    expect(queryHintViews.has(editor)).toBe(true)
    await tick(1100)
    expect(queryHints).toHaveBeenCalledTimes(2)
  })

  it('reveals idle On demand SQL promptly but waits out edits made without a watch', async () => {
    const { slot, controller, queryHints, model } = fixture({ ...onDemand, 'textEditor.queryHints.typingPause': 5000 })
    slot.setVisible(true)
    controller.toggleReveal(tab)
    await tick(100)
    expect(queryHints).toHaveBeenCalledOnce()
    controller.toggleReveal(tab)
    model.setValue(text + ' ')
    await tick(1500)
    controller.toggleReveal(tab)
    await tick(3499)
    expect(queryHints).toHaveBeenCalledOnce()
    await tick(1)
    expect(queryHints).toHaveBeenCalledTimes(2)
  })

  it('updates idle demand promptly in both directions without bypassing the typing pause for a watched model', async () => {
    const { slot, controller, queryHints, model } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.typingPause': 5000,
      'textEditor.queryHints.ordinal.mode': 'always', 'textEditor.queryHints.outputType.mode': 'onDemand',
      'textEditor.queryHints.nullability.mode': 'onDemand'
    })
    slot.setVisible(true)
    await tick(100)
    expect(queryHints.mock.calls[0][1]).toEqual(['ordinal'])
    controller.toggleReveal(tab)
    await tick(100)
    expect(queryHints.mock.calls[1][1]).toEqual(['ctePreview', 'nullability', 'ordinal', 'outputType'])
    controller.toggleReveal(tab)
    await tick(100)
    expect(queryHints.mock.calls[2][1]).toEqual(['ordinal'])
    model.setValue(text + ' ')
    await tick(2000)
    controller.toggleReveal(tab)
    await tick(2999)
    expect(queryHints).toHaveBeenCalledTimes(3)
    await tick(1)
    expect(queryHints).toHaveBeenCalledTimes(4)
  })

  it('keeps on-demand hints available to their own context menu, then rechecks focus on close', async () => {
    const { controller, editor, quickInput, focus, slot, queryHints } = fixture(onDemand)
    let surface = document
    const menus = new MenuController({ menubar: () => [], menubarRect: () => undefined, activate() {}, closed() {} })
    const tracking = controller.trackMenus({ controller: menus, surfaceDocument: () => surface })
    const button = document.createElement('button')
    document.body.append(button)
    onTestFinished(() => { tracking.dispose(); menus.dispose(); button.remove() })
    slot.setVisible(true)
    const open = async (tabId = tab) => {
      focus.mockReturnValue(true)
      editor.focus()
      controller.toggleReveal(tab)
      await tick()
      expect(controller.isRevealed(tab)).toBe(true)
      menus.openContext([{
        kind: 'command', key: 'inspect', id: 'editor.inspectQueryHints', title: 'Inspect Query Hints', enabled: true,
        mnemonic: 0, args: { target: { kind: 'editor', tabId } }
      }], { kind: 'point', x: 0, y: 0 }, { keyboard: true, label: 'Editor' })
      focus.mockReturnValue(false)
      button.focus()
      await tick()
    }
    await open()
    expect(controller.isRevealed(tab)).toBe(true)
    menus.close('activate')
    expect(controller.inspect(tab)).toBe(true)
    await tick()
    expect(quickInput.getSnapshot().rows[0].item.label).toBe('tinyint')
    expect(queryHints).toHaveBeenCalledOnce()
    quickInput.hide('cancel')
    await tick()
    expect(controller.isRevealed(tab)).toBe(false)
    await open()
    menus.close('focus')
    await tick()
    expect(controller.isRevealed(tab)).toBe(false)
    await open('different-tab')
    expect(controller.isRevealed(tab)).toBe(false)
    menus.close('focus')
    surface = document.implementation.createHTMLDocument()
    await open()
    expect(controller.isRevealed(tab)).toBe(false)
  })
  it('keeps injected labels in place when caret movement renews the Run action and clears them on edit', async () => {
    const { slot, editor, queryHints, execute } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.run.mode': 'always', 'textEditor.queryHints.run.readsOnly': false
    }, 1, { text, graph, connected: true })
    slot.setVisible(true)
    await tick()
    const host = editor.getContainerDomNode(), model = editor.getModel()!
    const run = () => host.querySelector<HTMLButtonElement>('.query-hint-action')
    const original = run(), actions = host.querySelector('.query-hint-actions')
    const inline = () => model.getAllDecorations().filter(d => d.options.after?.inlineClassName?.includes('query-hint-inline'))
    expect(original?.textContent).toContain('Run')
    expect(inline()).toHaveLength(1)
    const before = inline()[0].id
    const paints: string[][] = []
    const listener = model.onDidChangeDecorations(() => paints.push(inline().map(d => d.id)))
    for (const column of [5, 12, 14, 4]) {
      editor.setPosition({ lineNumber: 1, column })
      await tick(32)
      expect(host.querySelector('.query-hint-actions')).toBe(actions)
      expect(inline().map(d => d.id)).toEqual([before])
    }
    listener.dispose()
    expect(paints.every(ids => ids.length === 1 && ids[0] === before)).toBe(true)
    expect(queryHints).toHaveBeenCalledOnce()
    expect(run()).not.toBe(original)
    original!.click()
    expect(execute).not.toHaveBeenCalled()
    model.setValue(text + ' ')
    expect(inline()).toHaveLength(0)
    expect(run()).toBeNull()
  })

  it('preserves the same inspector and decorations when a caret move does not change any labels', async () => {
    const { controller, slot, editor, queryHints, quickInput } = fixture({ 'textEditor.queryHints.defaultMode': 'always' })
    slot.setVisible(true)
    await tick()
    const view = queryHintViews.get(editor)
    expect(view).toBeDefined()
    editor.setPosition({ lineNumber: 1, column: 12 })
    await tick()
    expect(queryHintViews.get(editor)).toBe(view)
    expect(controller.inspect(tab)).toBe(true)
    editor.setPosition({ lineNumber: 1, column: 13 })
    await tick()
    expect(quickInput.visible).toBe(true)
    expect(queryHints).toHaveBeenCalledOnce()
  })

  it('uses cached facts for smart caret, selection and appearance changes, including keyboard inspection', async () => {
    const { controller, slot, editor, settings, queryHints, quickInput } = fixture()
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    editor.setPosition({ lineNumber: 1, column: 8 })
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().rows[0].item.label).toBe('tinyint')
    quickInput.hide('cancel')
    settings.set({ 'textEditor.queryHints.outputType.casing': 'upper', 'textEditor.queryHints.outputType.scope': 'selection',
      'textEditor.queryHints.appearance.style': 'plain' })
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    editor.setSelection({ startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9 })
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().rows[0].item.label).toBe('TINYINT')
    expect(queryHints).toHaveBeenCalledOnce()
    slot.setVisible(false)
    expect(quickInput.visible).toBe(false)
    expect(queryHintViews.has(editor)).toBe(false)
  })

  it('shares one analysis while retaining editor-specific reveal, ownership and retirement', async () => {
    // Keep both editors on the same analysis even after the revealing editor goes away.
    const { controller, slot, editor, other, queryHints } = fixture({ 'textEditor.queryHints.ctePreview.mode': 'off' })
    const sibling = controller.bindEditor(other)
    slot.setVisible(true)
    sibling.setVisible(true)
    controller.toggleReveal(tab)
    await tick()
    expect(queryHintViews.has(editor)).toBe(true)
    expect(queryHintViews.has(other)).toBe(false)
    other.setPosition({ lineNumber: 1, column: 8 })
    await tick()
    const view = queryHintViews.get(other)
    expect(view).toBeDefined()
    slot.setVisible(false)
    expect(controller.isRevealed(tab)).toBe(false)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(queryHintViews.get(other)).toBe(view)
    expect(queryHints).toHaveBeenCalledOnce()
    sibling.dispose()
    expect(queryHintViews.has(other)).toBe(false)
  })

  it('keeps mode picks scoped to the current tab and revision and drops temporary choices on dialect change', () => {
    const { controller, slot, quickInput, doc, model, settings, documents } = fixture(onDemand)
    slot.setVisible(true)
    expect(controller.configure(tab, 'scanBytes')).toBe(false)
    expect(controller.setMode(tab, 'scanCost', 'always')).toBe(false)
    expect(controller.chooseMode(tab, 'off')).toBe(true)
    expect(quickInput.getSnapshot().rows.map(row => row.item.id)).not.toContain('estimateDetails')
    quickInput.accept(0)
    expect(controller.mode(tab, 'outputType')).toBe('off')
    expect(controller.restoreModes(tab)).toBe(true)
    expect(controller.mode(tab, 'outputType')).toBe('inherit')
    expect(controller.chooseMode(tab)).toBe(true)
    quickInput.accept(0)
    quickInput.accept(quickInput.getSnapshot().rows.findIndex(row => row.item.id === 'always'))
    expect(controller.mode(tab, 'outputType')).toBe('always')
    controller.configure(tab)
    const session = quickInput.getSnapshot().session
    model.setValue(text + ' ')
    expect(quickInput.visible).toBe(false)
    quickInput.accept(0, session)
    expect(settings.openDialog).not.toHaveBeenCalled()
    controller.toggleMute(tab)
    doc.provider = 'bigquery'
    documents.notify()
    expect(controller.mode(tab, 'outputType')).toBe('inherit')
    expect(controller.isMuted(tab)).toBe(false)
    expect(controller.configure(tab)).toBe(true)
    expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toContain('estimateDetails')
    expect(quickInput.getSnapshot().rows[0].item.description).toBe('INT64')
    expect(quickInput.getSnapshot().rows.map(row => row.item.id)).not.toContain('describeSchema')
    expect(controller.configure(tab, 'describeSchema')).toBe(false)
    expect(controller.setMode(tab, 'describeSchema', 'always')).toBe(false)
  })

  it('lets selections, secondary cursors, Peek and Monaco widgets use Escape before ending a reveal', () => {
    const { slot, controller, editor } = fixture(onDemand)
    slot.setVisible(true)
    controller.toggleReveal(tab)
    const escape = (options: KeyboardEventInit = {}) => controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape', ...options }))
    editor.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 })
    escape()
    expect(controller.isRevealed(tab)).toBe(true)
    editor.setSelections([1, 4].map(column => new monaco.Selection(1, column, 1, column)))
    escape()
    expect(controller.isRevealed(tab)).toBe(true)
    editor.setPosition({ lineNumber: 1, column: 1 })
    for (const key of [peekCardContextKey, 'editorHoverVisible', ...monacoEscapeContextKeys]) {
      const context = editor.createContextKey<boolean>(key, false)
      context.set(true)
      escape()
      expect(controller.isRevealed(tab), key).toBe(true)
      context.reset()
    }
    escape({ shiftKey: true })
    escape({ isComposing: true })
    expect(controller.isRevealed(tab)).toBe(true)
    escape()
    expect(controller.isRevealed(tab)).toBe(false)
  })

  it('keeps the execution chord, AltGraph and typed Alt shortcuts separate from hold, and releases without consuming keys', async () => {
    const { controller, slot, queryHints, focus, settings } = fixture({ ...onDemand, 'textEditor.queryHints.typingPause': 5000 })
    slot.setVisible(true)
    const hold = new KeyboardEvent('keydown', { key: 'Alt', altKey: true, ctrlKey: true, cancelable: true })
    // happy-dom treats every Alt as AltGraph. Simulate a keyboard with a separate Alt key.
    vi.spyOn(hold, 'getModifierState').mockImplementation(key => key === 'Alt' || key === 'Control')
    controller.handleKeyDown(hold)
    await tick(450)
    settings.set({ 'textEditor.queryHints.hold': 'ctrlAlt' })
    controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true, ctrlKey: true }))
    await tick(450)
    const altGraph = new KeyboardEvent('keydown', { key: 'Alt', ctrlKey: true, altKey: true })
    vi.spyOn(altGraph, 'getModifierState').mockReturnValue(true)
    controller.handleKeyDown(altGraph)
    await tick(450)
    controller.handleKeyDown(hold)
    controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, altKey: true }))
    await tick(450)
    expect(queryHints).not.toHaveBeenCalled()
    controller.handleKeyDown(hold)
    await tick(450)
    expect(controller.isRevealed(tab)).toBe(true)
    expect(hold.defaultPrevented).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
    controller.handleKeyUp(new KeyboardEvent('keyup', { key: 'Alt' }))
    expect(controller.isRevealed(tab)).toBe(false)
    controller.toggleReveal(tab)
    controller.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(controller.isRevealed(tab)).toBe(false)
    controller.toggleReveal(tab)
    focus.mockReturnValue(false)
    controller.blur()
    expect(controller.isRevealed(tab)).toBe(false)
  })

  it('tears down in-flight analysis on mute and ignores late completion, even after unmute', async () => {
    const { slot, controller, editor, model, queryHints } = fixture(onDemand)
    let resume!: () => void
    const blocked = new Promise<void>(resolve => { resume = resolve })
    queryHints.mockImplementationOnce(async () => {
      await blocked
      return { ...graph, version: model.getVersionId() }
    })
    slot.setVisible(true)
    controller.toggleReveal(tab)
    await tick()
    const signal = queryHints.mock.calls[0][2]
    expect(signal.aborted).toBe(false)
    controller.toggleMute(tab)
    expect(signal.aborted).toBe(true)
    controller.toggleMute(tab)
    resume()
    await tick()
    expect(queryHintViews.has(editor)).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
    controller.toggleReveal(tab)
    await tick()
    expect(queryHintViews.has(editor)).toBe(true)
    model.setValue(text + ' ')
    expect(controller.isRevealed(tab)).toBe(false)
    expect(queryHintViews.has(editor)).toBe(false)
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(2)
  })

  describe('the text during a run', () => {
    const typed = { 'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.duration.mode': 'always' } as const
    type Finished = Extract<QueryRunEvidence, { readonly completedAt: number }>
    const finished: Finished = { queryId: 'one', provider: 'sqlserver', kind: 'select', span: { start: 0, end: text.length },
      completedAt: 0, elapsedMs: 42, truncated: false }

    // Every change of the injected text.
    function watched(f: ReturnType<typeof fixture>) {
      const inline = () => f.model.getAllDecorations().filter(d => d.options.after?.inlineClassName?.includes('query-hint-inline'))
      const labels = () => inline().map(d => d.options.after!.content.replaceAll('\u00a0', ' ').trim())
      const paints: string[][] = []
      let last = ''
      const listener = f.model.onDidChangeDecorations(() => {
        const next = JSON.stringify([inline().map(d => d.id), labels()])
        if (next !== last) paints.push(labels())
        last = next
      })
      onTestFinished(() => listener.dispose())
      const actions = () => Array.from(f.editor.getContainerDomNode().querySelectorAll('.query-hint-actions button'), b => b.textContent)
      const start = (kind = 'query') => {
        f.queries.version++
        f.publishRun()
        f.queries.running = kind
        f.queries.notify()
      }
      const finish = (run?: Finished) => {
        f.queries.running = undefined
        f.queries.notify()
        if (run) f.publishRun({ ...run, completedAt: Date.now() })
        f.events.emit({ type: 'query.finished', queryId: 'one', tabId: tab })
      }
      return { labels, paints, actions, start, finish }
    }

    it('keeps the labels painted from the start of a run until its facts and evidence replace them', async () => {
      const f = fixture(typed), { labels, paints, actions, start, finish } = watched(f)
      f.slot.setVisible(true)
      f.publishRun({ ...finished, completedAt: Date.now() })
      await tick()
      expect(labels()).toEqual(['tinyint'])
      expect(actions()).toEqual(['Elapsed 42 ms'])
      paints.length = 0

      start()
      expect(labels()).toEqual(['tinyint'])
      expect(actions()).toEqual([])
      expect(f.controller.inspect(tab)).toBe(false)
      await tick()
      expect(f.queryHints).toHaveBeenCalledTimes(2)
      expect(f.controller.inspect(tab)).toBe(true)
      f.quickInput.hide('cancel')

      finish({ ...finished, elapsedMs: 51 })
      await tick(32)
      expect(labels()).toEqual(['tinyint'])
      await tick()
      expect(actions()).toEqual(['Elapsed 51 ms'])
      expect(paints).toEqual([])

      f.queryHints.mockImplementationOnce(async source => ({ ...graph, version: source.getVersionId(),
        items: graph.items.map(item => item.kind === 'output' ? { ...item, type: { value: { base: 'bigint' }, evidence: 'index' as const } } : item) }))
      start()
      await tick()
      expect(paints).toEqual([['bigint']])
      f.model.setValue(text + ' ')
      expect(labels()).toEqual([])
    })

    it('keeps them while an index refresh has the same SQL analyzed again', async () => {
      const connectionId = crypto.randomUUID()
      const f = fixture(typed, 1, undefined, connectionId), { labels, paints } = watched(f)
      f.slot.setVisible(true)
      await tick()
      expect(labels()).toEqual(['tinyint'])
      paints.length = 0
      f.controller.indexChanged({ connectionId, generation: 1, sequence: 1, reason: 'invalidated' })
      expect(f.controller.inspect(tab)).toBe(false)
      await tick()
      expect(f.queryHints).toHaveBeenCalledTimes(2)
      expect(f.controller.inspect(tab)).toBe(true)
      expect(paints).toEqual([])
    })

    it('keeps them through a preview, which has no hints of its own, and drops them with the target or the tab', async () => {
      const f = fixture(typed), { labels, paints, start, finish } = watched(f)
      f.slot.setVisible(true)
      await tick()
      paints.length = 0
      start('preview')
      await tick(5000)
      expect(labels()).toEqual(['tinyint'])
      finish()
      await tick()
      expect(paints).toEqual([])
      expect(f.controller.inspect(tab)).toBe(true)
      f.quickInput.hide('cancel')

      start('preview')
      f.doc.provider = 'bigquery'
      f.queries.notify()
      expect(labels()).toEqual([])
      f.doc.provider = 'sqlserver'
      finish()
      await tick()
      expect(labels()).toEqual(['tinyint'])
      start()
      f.group.active = 'another'
      f.queries.notify()
      expect(labels()).toEqual([])
    })

    it.each(['failed', 'empty', 'muted'])('drops them when no new facts will come (%s)', async outcome => {
      const f = fixture(typed), { labels, start } = watched(f)
      f.slot.setVisible(true)
      await tick()
      if (outcome === 'failed') f.queryHints.mockRejectedValueOnce(new Error('Test failure'))
      if (outcome === 'empty') f.queryHints.mockResolvedValueOnce({ ...graph, version: f.model.getVersionId(), items: [] })
      start()
      expect(labels()).toEqual(['tinyint'])
      if (outcome === 'muted') {
        f.controller.toggleMute(tab)
        expect(labels()).toEqual([])
      }
      await tick()
      expect(labels()).toEqual([])
    })

    it('keeps types known from the last run while the query runs again, and drops them if it fails', async () => {
      const f = fixture(typed), { labels, paints, start, finish } = watched(f)
      f.slot.setVisible(true)
      f.publishRun({ ...finished, schema: [{ name: 'a', type: 'date' }] })
      await tick()
      expect(labels()).toEqual(['date'])
      paints.length = 0
      start()
      await tick(5000)
      expect(f.controller.inspect(tab)).toBe(true)
      f.quickInput.hide('cancel')
      finish({ ...finished, schema: [{ name: 'a', type: 'date' }] })
      await tick()
      expect(paints).toEqual([])
      start()
      await tick()
      finish()
      await tick()
      expect(paints.at(-1)).toEqual(['tinyint'])
    })

    it('keeps them through a BigQuery run, whose SQL is known less well until it ends, and swaps them once then', async () => {
      const f = fixture(typed), { labels, paints, start, finish } = watched(f)
      f.doc.provider = 'bigquery'
      f.slot.setVisible(true)
      await tick()
      expect(labels()).toEqual(['NUMERIC'])
      paints.length = 0
      const poor = async (source: { getVersionId(): number }) => ({ ...graph, provider: 'bigquery' as const, version: source.getVersionId(), isIncomplete: true, reasons: ['unresolved' as const],
        items: graph.items.map(item => item.kind === 'output' ? { ...item, type: undefined } : item) })
      f.queryHints.mockImplementationOnce(poor)
      start()
      await tick(5000)
      expect(f.queryHints).toHaveBeenCalledTimes(2)
      expect(labels()).toEqual(['NUMERIC'])
      // A move of the caret paints nothing of them either.
      f.editor.setPosition({ lineNumber: 1, column: 3 })
      await tick()
      finish()
      await tick()
      expect(f.queryHints).toHaveBeenCalledTimes(3)
      expect(labels()).toEqual(['NUMERIC'])
      expect(paints).toEqual([])

      // No facts at all while it runs: the same.
      f.queryHints.mockRejectedValueOnce(new Error('Test failure'))
      start()
      await tick(5000)
      expect(labels()).toEqual(['NUMERIC'])
      finish()
      await tick()
      expect(paints).toEqual([])
      // Nor any after it: they go.
      f.queryHints.mockRejectedValueOnce(new Error('Test failure')).mockRejectedValueOnce(new Error('Test failure'))
      start()
      await tick()
      expect(labels()).toEqual(['NUMERIC'])
      finish()
      await tick()
      expect(labels()).toEqual([])
      f.events.emit({ type: 'session.ended', tabId: tab })
      await tick()
      expect(labels()).toEqual(['NUMERIC'])

      // What is known in full comes back with its actions at once, and a run that never got as far as query.finished holds nothing.
      f.queryHints.mockImplementationOnce(poor)
      start()
      await tick()
      expect(labels()).toEqual(['NUMERIC'])
      f.queries.running = undefined
      f.queries.notify()
      await tick()
      expect(labels()).toEqual([])
    })

    it.each([true, false])('takes the wide-table action away and brings it back once in a BigQuery run (labels within the text: %s)', async inline => {
      const sql = 'SELECT a, * FROM proj.ds.W'
      const span = { start: 10, end: 11 }, hint = { span, starSite: { start: 0, end: sql.length, qualified: false, usesDefaults: false } }
      const sample = queryHintGraphSchema(sql).parse({ provider: 'bigquery', isIncomplete: true, reasons: ['unknownWidth'], edges: [], items: [
        { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
        ...inline ? [{ kind: 'output', form: 'column', id: 3, ordinal: 1, scope: 0, span: { start: 7, end: 8 }, type: { value: { base: 'INT64' }, evidence: 'index' } }] : [],
        { kind: 'star', id: 1, scope: 0, span, source: 2 },
        { kind: 'source', id: 2, scope: 0, span: { start: 17, end: sql.length } }
      ] })
      const hygiene = { ...signal(), getSnapshot: () => new Map([[tab, { hints: [hint] }]]), editableStars: () => [hint] }
      const f = fixture({ ...typed, 'textEditor.queryHints.starAction.mode': 'always', 'textEditor.queryHints.starAction.detail': 'detailed' },
        1, { text: sql, graph: sample, connected: true, hygiene })
      f.doc.provider = 'bigquery'
      vi.spyOn(f.editor, 'getVisibleRanges').mockReturnValue([f.model.getFullModelRange()])
      const { labels, actions, start, finish } = watched(f)
      f.slot.setVisible(true)
      await tick()
      const wide = ['Expand * · wide table'], text = inline ? ['INT64'] : []
      expect(actions()).toEqual(wide)
      expect(labels()).toEqual(text)
      const seen: boolean[] = []
      const frames = async (count: number) => {
        for (let i = 0; i < count; i++) {
          await tick(16)
          const shown = actions().length > 0
          if (seen.at(-1) !== shown) seen.push(shown)
          expect(labels()).toEqual(text)
        }
      }
      // The checks before the job take longer than the analysis, and so does the job.
      f.queries.gated = true
      start()
      await frames(30)
      f.queries.gated = false
      f.queries.notify()
      await frames(30)
      f.editor.setPosition({ lineNumber: 1, column: 3 })
      await frames(5)
      expect(seen).toEqual([false])
      finish()
      await frames(30)
      expect(seen).toEqual([false, true])
      expect(actions()).toEqual(wide)

      // A run stopped at its prompt sends nothing, so no analysis follows.
      const asked = f.queryHints.mock.calls.length
      f.queries.gated = true
      start()
      await frames(30)
      f.queries.running = undefined
      f.queries.notify()
      await frames(30)
      expect(seen).toEqual([false, true, false, true])
      expect(f.queryHints).toHaveBeenCalledTimes(asked + 1)
    })

    it('waits for the wildcards of the new facts before it swaps the labels', async () => {
      const sql = 'SELECT * FROM (SELECT 1 AS n, 2 AS m) d'
      const sample = queryHintGraphSchema(sql).parse({ ...graph, isIncomplete: true, reasons: ['unknownWidth'], items: [
        { kind: 'scope', id: 0, span: { start: 0, end: sql.length }, returnsRows: true },
        { kind: 'star', id: 1, scope: 0, span: { start: 7, end: 8 }, source: 2 },
        { kind: 'source', id: 2, scope: 0, span: { start: 14, end: sql.length }, local: true }
      ] })
      const star = sample.items[1]
      if (star.kind !== 'star') throw new Error('Expected a wildcard')
      const f = fixture({ ...typed, 'textEditor.queryHints.starCount.mode': 'always' }, 1, { text: sql, graph: sample })
      vi.spyOn(f.editor, 'getVisibleRanges').mockReturnValue([f.model.getFullModelRange()])
      const { labels, paints, start } = watched(f)
      const sites = [{ star, qualified: false, columns: ['n', 'm'].map(name => ({ name, sql: 'd.' + name })) }]
      f.resolveStars.mockResolvedValue(sites)
      f.slot.setVisible(true)
      await tick()
      expect(labels()).toEqual(['2 columns'])
      paints.length = 0
      const held = deferred<typeof sites>()
      f.resolveStars.mockReturnValueOnce(held.promise)
      start()
      await tick()
      f.queries.notify()
      await tick()
      expect(f.resolveStars).toHaveBeenCalledTimes(2)
      held.resolve(sites)
      await tick()
      expect(f.controller.inspect(tab)).toBe(true)
      expect(labels()).toEqual(['2 columns'])
      expect(paints).toEqual([])
    })
  })

  it('retires session-dependent facts immediately but ignores unrelated query progress', async () => {
    const { slot, editor, events, queries, queryHints, controller, quickInput } = fixture({ 'textEditor.queryHints.defaultMode': 'always' })
    slot.setVisible(true)
    await tick()
    expect(queryHintViews.has(editor)).toBe(true)
    queries.notify()
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    queries.version++
    queries.notify()
    expect(controller.inspect(tab)).toBe(false)
    events.emit({ type: 'query.finished', queryId: 'run', tabId: tab })
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(2)
    expect(controller.inspect(tab)).toBe(true)
    quickInput.hide('cancel')
    events.emit({ type: 'session.ended', tabId: tab })
    expect(controller.inspect(tab)).toBe(false)
    controller.dispose()
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(2)
  })
})
