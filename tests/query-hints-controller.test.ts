// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Emitter, EventBus } from '../src/renderer/src/core/events'
import type { VariaApi } from '../src/shared/contracts'
import { DescribeOutputService } from '../src/renderer/src/languages/DescribeOutputService'
import { QueryHintController } from '../src/renderer/src/editor/QueryHintController'
import * as previewActions from '../src/renderer/src/editor/query-hint-cte'
import { queryHintActions } from '../src/renderer/src/editor/query-hint-actions'
import type { CommandArgs } from '../src/renderer/src/core/types'
import type { QueryRunEvidence } from '../src/renderer/src/services/query-run-evidence'
import type { BigQueryEstimateEvidence } from '../src/renderer/src/services/bigquery-estimate-evidence'
import { HintCacheBudget } from '../src/renderer/src/languages/HintCacheBudget'
import { queryHintViews } from '../src/renderer/src/editor/query-hint-target'
import { monacoEscapeContextKeys, peekCardContextKey } from '../src/renderer/src/languages/EditorPeekService'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { queryHintGraphSchema } from '../src/shared/query-hints/facts'
import type { QueryHintId } from '../src/shared/query-hints/catalog'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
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

function fixture(prefs: Partial<SettingsValues> = {}, revision = 1, connected = false, limit?: number, sample = { text, graph }) {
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
  const connectionId = connected ? crypto.randomUUID() : undefined
  const doc = { id: tab, connectionId, provider: 'sqlserver', multiMode: undefined as string | undefined, kind: undefined as string | undefined }
  const group = { id: 'group', active: tab, hidden: false }
  const workspace = { ...signal(), hidden: false, sqlHidden: { hidden: (): boolean => workspace.hidden } }
  const documents = {
    ...signal(), getSnapshot: () => ({ activeId: group.active }),
    get: (id: string) => id === tab ? doc : undefined, getModel: () => model, activeEditors: () => [editor, other]
  }
  const queries = {
    ...signal(), running: undefined as string | undefined, version: 0, sessionLocation: () => undefined,
    canExecute: () => !!connectionId, execute: vi.fn(),
    getSnapshot: () => ({ [tab]: { running: queries.running && { kind: queries.running } } }), executionVersion: (): number => queries.version
  }
  const events = new EventBus()
  let values: SettingsValues = { ...defaultSettings, 'textEditor.queryHints.typingPause': 100, ...prefs }
  const settings = {
    ...signal(), openDialog: vi.fn(), get: (key: keyof SettingsValues) => values[key],
    getSnapshot: () => ({ revision, values }),
    set(changes: Partial<SettingsValues>) { revision++; values = { ...values, ...changes }; settings.notify() }
  }
  const queryHints = vi.fn(async (source: typeof model, _ids: readonly QueryHintId[], _signal: AbortSignal) =>
    ({
      ..._ids.includes('run') && { attachSequence: 1, executions: [{ kind: 'select' as const, verifiedRead: false, span: { start: 0, end: sample.text.length } }] },
      ...sample.graph, provider: doc.provider === 'bigquery' ? 'bigquery' as const : 'sqlserver' as const, version: source.getVersionId(),
      items: sample.graph.items.map(item => {
        if (item.kind === 'scope' && _ids.includes('describeSchema')) return { ...item, describeCandidate: true as const }
        if (item.kind === 'output' && doc.provider === 'bigquery') return { ...item, type: { value: { base: 'NUMERIC' }, evidence: 'index' as const } }
        return item
      })
    }))
  const sqlLanguage = {
    ...signal(), queryHints, isForegroundBusy: () => false, onForegroundChange: () => () => {},
    hintBinding: () => ({ documentId: tab, context: { providerId: doc.provider, connectionId }, generation: 1, key: doc.provider, epoch: 1 })
  }
  const evidenceChanged = new Emitter<string>()
  const runChanged = signal()
  let run: QueryRunEvidence | undefined
  const runs = {
    evidence: () => run, optionsChanged: vi.fn(),
    executionContext: () => connectionId && { current: () => true, request: { session: 'initial', schema: false } },
    subscribe: (listener: (id: string) => void) => runChanged.subscribe(() => listener(tab))
  }
  const publishRun = (next?: QueryRunEvidence) => { run = next; runChanged.notify() }
  let evidence: BigQueryEstimateEvidence = { id: 1, kind: 'document', span: { start: 0, end: text.length },
    bytesProcessed: 5 * 2 ** 30, contextEpoch: 'e'.repeat(32) }
  const publishSchema = (schema: BigQueryEstimateEvidence['schema']) => {
    evidence = { ...evidence, schema }
    evidenceChanged.emit(tab)
  }
  const bigQueryCost = {
    hintBudget: new HintCacheBudget(limit), hintEvidence: () => evidence, thresholdFor: () => 1,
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
  const execute = vi.fn(async (_id: string, args: CommandArgs) => {
    if (queryHintActions.valid(args)) await queryHintActions.accept(args)
  })
  const resolvePositioned = vi.fn(async () => ({
    dialect: doc.provider, found: true, effectiveSql: text, preambleRanges: [], notes: [], summary: '',
    primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: text.length + 1 },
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
  const controller = new QueryHintController({
    execution, notifications: { notify: vi.fn() },
    bigQueryCost, describeOutput, runs, commands: () => ({ execute }),
    monaco, quickInput, settings, documents, events, queries, workspace, sqlLanguage,
    editorGroups: { ...signal(), groupOf: () => group }, panes: { ...signal(), getSnapshot: () => ({ editor: true }) },
    backend, connections,
    objectSearch, editorPeek: { cancelHover: vi.fn() }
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
  return { controller, slot, editor, other, focus, model, queries, queryHints, settings, doc, group, documents, workspace, events, quickInput,
    bigQueryCost, evidenceChanged, execute, send, publishRun, publishSchema, resolvePositioned }
}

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

function traceFixture(prefs: Partial<SettingsValues> = {}) {
  const setup = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.trace.mode': 'always', ...prefs
  }, 1, false, undefined, { text: insert, graph: traceGraph })
  setup.editor.setPosition({ lineNumber: 1, column: 15 })
  setup.slot.setVisible(true)
  const highlights = (owner = setup.editor) =>
    owner.getLineDecorations(1)?.filter(d => d.options.className?.includes('query-hint-trace-'))
  return { ...setup, highlights }
}

function cteSample() {
  const text = 'WITH c AS (SELECT 1 AS n) SELECT n FROM c'
  const span = { start: 5, end: text.indexOf(')') + 1 }
  return { text, graph: { ...graph, items: [], ctePreviews: [{
    name: 'c', identifier: { start: 5, end: 6 }, span, statement: { start: 0, end: text.length },
    definitions: [span], verifiedDependencies: false
  }] } }
}

it('offers CTE inspection only at a visible definition and revokes its keyboard command on change', async () => {
  const sample = cteSample()
  const { slot, controller, editor, model, queryHints, settings } = fixture({
    'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.ctePreview.rows': 13
  }, 1, false, undefined, sample)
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
  }, 1, true, undefined, sample)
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

describe('column trace in Monaco', () => {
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
  it.each(['sqlserver', 'bigquery'] as const)('keeps %s Run review distinct from metadata actions and checks the live selection', async provider => {
    const { slot, controller, doc, documents, editor, quickInput, queryHints, send, queries, execute, resolvePositioned } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.run.mode': 'always',
      'textEditor.queryHints.run.readsOnly': false, 'textEditor.queryHints.describeSchema.mode': 'always',
      'textEditor.queryHints.estimateDetails.mode': 'always', 'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, true)
    doc.provider = provider
    slot.setVisible(true)
    await tick()
    expect(queryHints.mock.calls[0][1]).toEqual(provider === 'sqlserver' ? ['describeSchema', 'run'] : ['ordinal', 'run'])
    const chooseRun = () => {
      expect(controller.inspect(tab)).toBe(true)
      const labels = quickInput.getSnapshot().rows.map(row => row.item.label)
      expect(labels).toContain(provider === 'sqlserver' ? 'Describe schema…' : 'View estimate')
      const run = labels.indexOf('Run this statement')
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

  it('prefers exact run metadata while preserving independent BigQuery estimates and timing', async () => {
    const { slot, controller, doc, settings, quickInput, publishRun, publishSchema, queryHints, send } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.duration.mode': 'always', 'textEditor.queryHints.estimateDetails.mode': 'always',
      'textEditor.queryHints.resultSchema': true, 'textEditor.queryHints.estimatedSchema': true,
      'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, true)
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
    expect(await labels()).toEqual(['STRING', 'View estimate'])
    const run: QueryRunEvidence = {
      queryId: 'one', provider: 'bigquery', kind: 'select', span: { start: 0, end: text.length },
      completedAt: Date.now(), elapsedMs: 42, truncated: false, schema: [{ name: 'a', type: 'INT64' }]
    }
    publishRun(run)
    expect(await labels()).toEqual(['42 ms', 'INT64', 'View estimate'])
    publishRun({ ...run, schema: [{ type: 'INT64' }, { type: 'DATE' }] })
    expect(await labels()).toEqual(['42 ms', 'STRING', 'View estimate'])
    publishRun(run)
    settings.set({ 'textEditor.queryHints.resultSchema': false })
    expect(await labels()).toEqual(['42 ms', 'STRING', 'View estimate'])
    settings.set({ 'textEditor.queryHints.estimatedSchema': false })
    expect(await labels()).toEqual(['42 ms', 'NUMERIC', 'View estimate'])
    expect(queryHints).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps cost-only grouping support and an owned estimate action across unrelated preferences', async () => {
    const { controller, slot, doc, settings, quickInput, queryHints, evidenceChanged, bigQueryCost, execute } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.outputType.mode': 'always',
      'textEditor.queryHints.estimateDetails.mode': 'always', 'textEditor.queryHints.estimatedSchema': false,
      'textEditor.googleSql.dryRunDiagnostics': true
    }, 1, true)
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
    const index = quickInput.getSnapshot().rows.findIndex(r => r.item.label === 'View estimate')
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

  it('rejects a stale estimate action as soon as its selection scope is lost', async () => {
    const { slot, controller, doc, editor, quickInput, execute } = fixture({
      'textEditor.queryHints.defaultMode': 'off', 'textEditor.queryHints.estimateDetails.mode': 'always',
      'textEditor.queryHints.estimateDetails.scope': 'selection', 'textEditor.googleSql.dryRunDiagnostics': true
    })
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

  it('keeps Describe dormant until explicitly approved, then reconciles inline evidence only with the owning editor', async () => {
    const { slot, controller, queryHints, execute, send, quickInput, settings, editor, model } = fixture({
      'textEditor.queryHints.defaultMode': 'always', 'textEditor.queryHints.describeSchema.inline': true
    }, 1, true)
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
    const pick = labels().indexOf('Describe schema…')
    expect(pick).toBeGreaterThanOrEqual(0)
    quickInput.accept(pick)
    expect(execute).toHaveBeenCalledWith('editor.activateQueryHint', { tabId: tab }, 'toolbar')
    expect(quickInput.getSnapshot().title).toBe('Describe output schema')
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
    }, 1, true)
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
    }, 1, true, 1024)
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
    expect(bigQueryCost.hintBudget.retain({}, { fields: 'x'.repeat(980) }, vi.fn())).toBe(true)
    await tick()
    expect(quickInput.visible).toBe(false)
    expect(queryHintViews.has(editor)).toBe(false)
    expect(queryHints).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
  })

  it('offers Describe at the end of a SELECT before a newline and leaves the following blank line alone', async () => {
    const { slot, controller, editor, model, quickInput, send } = fixture({
      'textEditor.queryHints.defaultMode': 'statement', 'textEditor.queryHints.describeSchema.mode': 'statement'
    }, 1, true)
    model.setValue(text + '\n')
    editor.setPosition({ lineNumber: 1, column: text.length + 1 })
    slot.setVisible(true)
    await tick()
    expect(controller.inspect(tab)).toBe(true)
    expect(quickInput.getSnapshot().rows.map(row => row.item.label)).toEqual(expect.arrayContaining(['Describe schema…', 'tinyint']))
    quickInput.hide('cancel')
    editor.setPosition({ lineNumber: 2, column: 1 })
    await tick()
    expect(controller.inspect(tab)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not schedule a provider call from mode changes or selection and revokes a pending consent on mute or hide', async () => {
    const { slot, controller, queryHints, send, quickInput, editor, settings } = fixture(onDemand, 1, true)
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
    expect(queryHints.mock.calls[0][1]).toEqual(['ctePreview', 'insertTarget', 'lineage', 'nullability', 'outputType', 'setMapping', 'trace'])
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
      ...onDemand, 'textEditor.queryHints.typingPause': 5000, 'textEditor.queryHints.ordinal.mode': 'always'
    })
    slot.setVisible(true)
    await tick(100)
    expect(queryHints.mock.calls[0][1]).toEqual(['ordinal'])
    controller.toggleReveal(tab)
    await tick(100)
    expect(queryHints.mock.calls[1][1]).toEqual(['ctePreview', 'insertTarget', 'lineage', 'nullability', 'ordinal', 'outputType', 'setMapping', 'trace'])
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
    settings.set({ 'textEditor.queryHints.outputType.casing': 'upper', 'textEditor.queryHints.outputType.scope': 'selection' })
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
    expect(quickInput.getSnapshot().rows[0].item.description).toBe('[INT64]')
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
    for (const key of [peekCardContextKey, ...monacoEscapeContextKeys]) {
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

  it('retires session-dependent facts immediately but ignores unrelated query progress', async () => {
    const { slot, editor, events, queries, queryHints, controller } = fixture({ 'textEditor.queryHints.defaultMode': 'always' })
    slot.setVisible(true)
    await tick()
    expect(queryHintViews.has(editor)).toBe(true)
    queries.notify()
    await tick()
    expect(queryHints).toHaveBeenCalledOnce()
    queries.version++
    queries.notify()
    expect(queryHintViews.has(editor)).toBe(false)
    events.emit({ type: 'query.finished', queryId: 'run', tabId: tab })
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(2)
    events.emit({ type: 'session.ended', tabId: tab })
    expect(queryHintViews.has(editor)).toBe(false)
    controller.dispose()
    await tick()
    expect(queryHints).toHaveBeenCalledTimes(2)
  })
})
