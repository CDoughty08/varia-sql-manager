import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { validateRequest, validateResult } from '../src/main/validation'
import { cancellableRequests } from '../src/main/backend/renderer-requests'
import { methodPolicies, methodProviders, optionsAllow, requestProvider } from '../src/shared/ipc/methods'
import { describeLimits, type DescribeOutputRequest, type DescribedSchema } from '../src/shared/query-hints/describe'
import { Emitter } from '../src/renderer/src/core/events'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { HintCacheBudget } from '../src/renderer/src/languages/HintCacheBudget'
import { DescribeOutputService, type DescribeOwner } from '../src/renderer/src/languages/DescribeOutputService'
import type { VariaApi } from '../src/shared/contracts'

const method = 'language.describeOutput'
const connectionId = crypto.randomUUID(), id = crypto.randomUUID()
const text = "SELECT N'📦' AS cargo, 42"
const request: DescribeOutputRequest = {
  requestId: crypto.randomUUID(), version: 1, sessionId: id, connectionId,
  generation: 1, bindingRevision: 0, database: 'Inventory', text
}
const schema: DescribedSchema = {
  version: 1, status: 'available', statement: { start: 0, end: text.length },
  columns: [
    { ordinal: 1, span: { start: 7, end: 12 }, name: 'cargo', type: { base: 'nvarchar', capacity: { size: 2, unit: 'utf16' } }, nullable: true },
    { ordinal: 2, span: { start: text.length - 2, end: text.length }, type: { base: 'int' }, nullable: false }
  ]
}

describe('Describe output schema IPC', () => {
  it('only sends to a known SQL Server handle through the sender-owned cancellation lane', () => {
    expect(methodProviders(method)).toEqual(['sqlserver'])
    expect(methodPolicies[method]).toMatchObject({ kind: 'unary', lane: 'metadata', deadlineMs: 15000 })
    expect(requestProvider(method, request, handle => handle === connectionId ? 'bigquery' : undefined)).toBe('bigquery')
    expect(optionsAllow(method, 'bigquery', request)).toBe(false)
    expect(optionsAllow(method, undefined, request)).toBe(false)
    expect(optionsAllow(method, 'sqlserver', request)).toBe(true)
    const channels = { explorer: 0, scripting: 0, actions: 0, ssis: 0, activity: 0, connections: 0, language: 1 }
    expect(cancellableRequests(method, channels, undefined, request.requestId)).toBe(1)
    expect(cancellableRequests(method, channels)).toBeUndefined()
  })

  it('rejects forged command shapes, invalid bindings and unbounded text', () => {
    expect(validateRequest(method, request)).toEqual(request)
    for (const patch of [
      { requestId: undefined }, { sessionId: 'not-a-tab' }, { connectionId: null }, { providerId: 'bigquery' },
      { generation: 0 }, { bindingRevision: -1 }, { version: 0 }, { database: 'x'.repeat(129) }, { database: 'a\nb' },
      { text: '' }, { text: 'SELECT 1\0' }, { text: '\ud800' }, { text: 'x'.repeat(describeLimits.characters + 1) },
      { commandText: 'EXEC dbo.proc' }, { executionFallback: true }, { owner: 'approved' }
    ]) expect(() => validateRequest(method, { ...request, ...patch })).toThrow()
  })

  it('matches the exact UTF-16 document and verifies bounded names, types, visible ordinals and spans', () => {
    expect(validateResult(method, schema, request)).toEqual(schema)
    expect(validateResult(method, { version: 1, status: 'unavailable' }, request)).toEqual({ version: 1, status: 'unavailable' })
    for (const patch of [
      { version: 2 }, { status: 'unavailable' }, { extra: 'sql' }, { statement: { start: 0, end: 19 } },
      { columns: [] }, { columns: Array(129).fill(schema.columns[0]) }, { columns: [...schema.columns].reverse() }
    ]) expect(() => validateResult(method, { ...schema, ...patch }, request)).toThrow()
    for (const patch of [
      { span: { start: 7, end: 10 } }, { span: { start: 7, end: text.length } }, { type: { base: 'money', precision: 90 } },
      { type: { base: 'nvarchar', capacity: { size: 2, unit: 'bytes' } } }, { name: 'bad\u202ename' },
      { type: { base: 'decimal', precision: 2, scale: 4 } }, { type: { base: 'myType' } }, { hidden: true }
    ]) expect(() => validateResult(method, { ...schema, columns: [{ ...schema.columns[0], ...patch }, schema.columns[1]] }, request)).toThrow()
  })
})

function fixture(budget = new HintCacheBudget(), source = text) {
  const quickInput = new QuickInputService({ capture: () => null, restore: vi.fn() })
  const describe = vi.fn<VariaApi['languageDescribeOutput']>(async () => ({ ok: true, value: schema }))
  const cancel = vi.fn<VariaApi['languageCancel']>(async () => ({ ok: true, value: { cancelled: 1 } }))
  const waitForDocumentClose = vi.fn<(id: string, signal: AbortSignal) => Promise<boolean> | undefined>()
  const state = {
    owner: true, live: true, generation: 1, epoch: 0, revision: 1, bindingRevision: 0, version: 1, enabled: true, selected: false, activeId: id,
    provider: 'sqlserver', query: {} as object, multiMode: undefined as string | undefined, database: request.database, server: 'Example'
  }
  const signal = new Emitter<void>()
  const store = { subscribe(f: () => void) { const sub = signal.subscribe(f); return () => sub.dispose() } }
  const changes = new Emitter<void>(), cursor = new Emitter<void>()
  const event = (f: () => void) => changes.subscribe(f)
  const model = {
    isDisposed: () => false, getVersionId: () => state.version, getValue: vi.fn(() => source), getValueLength: () => source.length,
    getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }), onWillDispose: event, onDidChangeContent: event
  }
  const editor = {
    getSelections: () => [{ isEmpty: () => !state.selected }], getModel: () => model,
    onDidChangeCursorSelection: (f: () => void) => cursor.subscribe(f), onWillChangeModel: event, onDidDispose: event,
    setPosition: vi.fn(), revealPositionInCenterIfOutsideViewport: vi.fn(), focus: vi.fn()
  }
  const owner: DescribeOwner = { editor: editor as unknown as DescribeOwner['editor'], id, current: () => state.owner }
  const notifications = { notify: vi.fn() }
  const indexes: Record<string, { requestId?: string, status?: { builtAt: string, stale?: number, staleMark?: number } }> = {}
  const indexSignal = new Emitter<void>()
  const service = new DescribeOutputService({
    objectSearch: {
      getSnapshot: () => ({ indexes }),
      subscribe(f: () => void) { const sub = indexSignal.subscribe(f); return () => sub.dispose() }
    },
    api: { languageDescribeOutput: describe, languageCancel: cancel }, quickInput, notifications,
    settings: { ...store, getSnapshot: () => ({ revision: state.revision, values: { 'textEditor.queryHints.enabled': state.enabled } }) },
    documents: {
      ...store, get: () => ({ ...state, id, connectionId }), getSnapshot: () => state, getModel: () => model, activeEditors: () => [editor]
    },
    backend: { ...store, getSnapshot: () => ({ state: { status: 'ready', generation: state.generation } }) },
    queries: { ...store, executionVersion: () => 0, getSnapshot: () => ({ [id]: state.query }) },
    connections: {
      ...store, isLiveSqlServer: () => state.live, get: () => ({ id: connectionId, generation: 1, server: state.server, database: request.database, bindingRevision: state.bindingRevision })
    },
    sqlLanguage: { ...store, waitForDocumentClose, hintBinding: () => ({
      key: 'key', epoch: state.epoch, documentId: id, generation: 1,
      context: { providerId: 'sqlserver', connectionId, database: state.database }
    }) }
  } as unknown as ConstructorParameters<typeof DescribeOutputService>[0], budget)
  onTestFinished(() => { service.dispose(); quickInput.dispose(); signal.dispose(); changes.dispose(); cursor.dispose(); indexSignal.dispose() })
  return { service, state, quickInput, describe, cancel, owner, editor, model, signal, cursor, changes, notifications, indexes, indexSignal, waitForDocumentClose }
}

describe('explicit SQL Server schema requests', () => {
  it('does not even read text before approval and only exposes first-output metadata for the owning editor', async () => {
    const { service, state, quickInput, describe, owner, model, editor, signal } = fixture()
    expect(service.available(owner)).toBe(true)
    expect(service.evidence(owner)).toBeUndefined()
    const first = service.describe(owner)
    expect(quickInput.getSnapshot().activeIndex).toBe(0)
    expect(quickInput.getSnapshot().rows[1].item.description).toContain('Inventory')
    // Filtering can leave Send as the only, active choice, so what it sends must still be on screen.
    quickInput.filter('se')
    expect(quickInput.getSnapshot()).toMatchObject({ title: 'Describe output schema: send the entire document, including literals, for metadata only?', activeIndex: 0 })
    expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['send'])
    quickInput.filter('')
    quickInput.accept()
    await first
    expect(model.getValue).not.toHaveBeenCalled()
    expect(describe).not.toHaveBeenCalled()
    const second = service.describe(owner)
    quickInput.accept(1)
    await second
    expect(describe).toHaveBeenCalledOnce()
    expect(describe.mock.calls[0][0]).toEqual({ ...request, requestId: expect.any(String) })
    expect(service.evidence(owner)).toEqual(schema)
    expect(JSON.stringify(service.evidence(owner))).not.toContain(text)
    expect(service.evidence({ ...owner, id: crypto.randomUUID() })).toBeUndefined()
    expect(quickInput.getSnapshot().rows[0].item.description).toBe('nvarchar(2) · May be null')
    quickInput.accept(1)
    expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 1, column: text.length - 1 })
    state.epoch++
    signal.emit()
    expect(service.evidence(owner)).toBeUndefined()
    expect(describe).toHaveBeenCalledOnce()
  })

  it('keeps a long alias searchable and exposes clipped type and nullability in the row tooltip', async () => {
    const name = 'W'.repeat(124) + 'tail'
    const expression = 'CAST(1 AS tinyint)'
    const sql = 'SELECT ' + expression + ' AS [' + name + ']'
    const { service, quickInput, owner, describe } = fixture(undefined, sql)
    describe.mockResolvedValueOnce({ ok: true, value: {
      status: 'available', version: 1, statement: { start: 0, end: sql.length },
      columns: [{ ordinal: 1, span: { start: 7, end: 7 + expression.length }, name, type: { base: 'tinyint' }, nullable: false }]
    } })
    const pending = service.describe(owner)
    quickInput.accept(1)
    await pending
    quickInput.filter('tail')
    expect(quickInput.getSnapshot().rows[0].item).toMatchObject({
      label: '1 · ' + name, description: 'tinyint · Not null', tooltip: '1 · ' + name + ' · tinyint · Not null'
    })
  })

  it('keeps the full server and database visible through filtering and keyboard selection before consent', async () => {
    const { service, state, quickInput, owner, describe } = fixture()
    state.server = 's'.repeat(252) + '\\sql'
    state.database = 'd'.repeat(128)
    const pending = service.describe(owner)
    const target = 'Server "' + state.server + '" · Database "' + state.database + '"'
    expect(quickInput.getSnapshot().activeIndex).toBe(0)
    expect(quickInput.getSnapshot().message?.text).toBe(target)
    quickInput.move('next')
    quickInput.filter('Send')
    expect(quickInput.getSnapshot().message?.text).toBe(target)
    expect(quickInput.getSnapshot().rows[0].item.ariaLabel).toContain(target)
    quickInput.hide('cancel')
    await pending
    expect(describe).not.toHaveBeenCalled()
  })

  it('keeps significant spaces visible during approval and sends the unchanged database name', async () => {
    const { service, state, quickInput, owner, describe } = fixture()
    state.database = 'Sales  QA'
    const pending = service.describe(owner)
    quickInput.filter('Send')
    const view = quickInput.getSnapshot()
    expect(view.message?.text).toBe('Server "Example" · Database "Sales\u00a0\u00a0QA"')
    expect(view.rows[0].item.tooltip).toContain('"Sales  QA"')
    quickInput.accept(0)
    await pending
    expect(describe).toHaveBeenCalledExactlyOnceWith({ ...request, database: state.database, requestId: expect.any(String) })
  })

  it.each([
    { reason: 'blank', invalid: '  \r\n ' }, { reason: 'invalid', invalid: "SELECT N'secret'\0" }
  ])('reports a $reason document after consent without disclosing its contents', async ({ invalid }) => {
    const { service, quickInput, owner, model, describe, notifications } = fixture()
    model.getValue.mockReturnValue(invalid)
    const pending = service.describe(owner)
    expect(model.getValue).not.toHaveBeenCalled()
    quickInput.accept(1)
    await pending
    expect(describe).not.toHaveBeenCalled()
    expect(notifications.notify).toHaveBeenCalledExactlyOnceWith({
      severity: 'warning', message: 'No text was sent. Enter one SELECT statement and remove any invalid characters.'
    })
    expect(service.evidence(owner)).toBeUndefined()
  })

  it('rechecks the backend binding revision and allows fresh consent after a binding change', async () => {
    const { service, state, quickInput, owner, describe, signal } = fixture()
    const stale = service.describe(owner)
    state.bindingRevision = 7
    signal.emit()
    expect(quickInput.visible).toBe(false)
    await stale
    expect(describe).not.toHaveBeenCalled()
    const fresh = service.describe(owner)
    quickInput.accept(1)
    await fresh
    expect(describe).toHaveBeenCalledExactlyOnceWith({ ...request, bindingRevision: 7, requestId: expect.any(String) })
    expect(service.evidence(owner)).toEqual(schema)
  })

  it.each([true, false])('waits for old document cleanup before reading or sending text (still current: %s)', async current => {
    const { service, state, owner, model, quickInput, describe, waitForDocumentClose } = fixture()
    let finish!: (ready: boolean) => void
    waitForDocumentClose.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = service.describe(owner)
    quickInput.accept(1)
    await Promise.resolve()
    expect(waitForDocumentClose.mock.calls[0][0]).toBe(owner.id)
    expect(model.getValue).not.toHaveBeenCalled()
    expect(describe).not.toHaveBeenCalled()
    if (!current) state.epoch++
    finish(true)
    await pending
    expect(model.getValue).toHaveBeenCalledTimes(current ? 1 : 0)
    expect(describe).toHaveBeenCalledTimes(current ? 1 : 0)
    expect(service.evidence(owner)).toEqual(current ? schema : undefined)
  })

  it('retires consent and retained schemas when the same index snapshot becomes stale again', async () => {
    const { service, quickInput, owner, describe, indexes, indexSignal } = fixture()
    const status = { builtAt: '2026-01-01T00:00:00Z', stale: 1, staleMark: 2 }
    indexes[connectionId] = { status }
    const pending = service.describe(owner)
    indexes[connectionId] = { status: { ...status, staleMark: 3 } }
    indexSignal.emit()
    expect(quickInput.visible).toBe(false)
    await pending
    expect(describe).not.toHaveBeenCalled()
    const approved = service.describe(owner)
    quickInput.accept(1)
    await approved
    expect(service.evidence(owner)).toEqual(schema)
    indexes[connectionId] = { status: { ...status, stale: 2, staleMark: 3 } }
    indexSignal.emit()
    expect(service.evidence(owner)).toBeUndefined()
  })

  it('drops only the affected schema on a rebuild and cancels a description racing a new index snapshot', async () => {
    const { service, quickInput, owner, describe, indexes, indexSignal, cancel } = fixture()
    const first = service.describe(owner)
    quickInput.accept(1)
    await first
    indexes[crypto.randomUUID()] = { requestId: crypto.randomUUID() }
    indexSignal.emit()
    expect(service.evidence(owner)).toEqual(schema)
    indexes[connectionId] = { requestId: crypto.randomUUID() }
    indexSignal.emit()
    expect(service.evidence(owner)).toBeUndefined()
    expect(quickInput.visible).toBe(false)
    let complete!: (answer: Awaited<ReturnType<VariaApi['languageDescribeOutput']>>) => void
    describe.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const pending = service.describe(owner)
    quickInput.accept(1)
    await Promise.resolve()
    indexes[connectionId] = { ...indexes[connectionId], status: { builtAt: '2026-01-01T00:00:00Z' } }
    indexSignal.emit()
    expect(cancel).toHaveBeenCalledWith([describe.mock.calls[1][0].requestId])
    complete({ ok: true, value: schema })
    await pending
    expect(service.evidence(owner)).toBeUndefined()
    expect(quickInput.visible).toBe(false)
  })

  it('keeps the new schema when evicting a graph synchronously repaints a second graph', async () => {
    const budget = new HintCacheBudget(new TextEncoder().encode(JSON.stringify(schema)).length)
    const { service, owner, quickInput } = fixture(budget)
    const second = {}, evicted = vi.fn()
    expect(budget.retain({}, { items: [1] }, () => budget.touch(second))).toBe(true)
    expect(budget.retain(second, { items: [2] }, evicted)).toBe(true)
    const pending = service.describe(owner)
    quickInput.accept(1)
    await pending
    expect(evicted).toHaveBeenCalledOnce()
    expect(service.evidence(owner)).toEqual(schema)
    expect(quickInput.visible).toBe(true)
  })

  it('closes the schema inspector and discards evidence when the graph budget evicts it', async () => {
    const budget = new HintCacheBudget(512)
    const { service, owner, quickInput, describe } = fixture(budget)
    const pending = service.describe(owner)
    quickInput.accept(1)
    await pending
    expect(service.evidence(owner)).toEqual(schema)
    expect(quickInput.visible).toBe(true)
    expect(budget.retain({}, { items: 'x'.repeat(470) }, vi.fn())).toBe(true)
    expect(service.evidence(owner)).toBeUndefined()
    expect(quickInput.visible).toBe(false)
    expect(describe).toHaveBeenCalledOnce()
  })

  it('fails closed for disconnected, stale, non-query, multi-target, selected, busy or stateful tabs', async () => {
    const { service, state, quickInput, describe, owner } = fixture()
    const initial = { ...state }
    for (const patch of [
      { owner: false }, { live: false }, { provider: 'bigquery' }, { enabled: false }, { activeId: 'other' }, { selected: true },
      { multiMode: 'same' }, { query: { running: {} } }, { query: { session: {} } }, { query: { transaction: {} } },
      { generation: 2 }, { revision: 0 }, { kind: 'xml' }
    ]) {
      Object.assign(state, initial, patch)
      expect(service.available(owner)).toBe(false)
      await service.describe(owner)
      expect(quickInput.visible).toBe(false)
    }
    expect(describe).not.toHaveBeenCalled()
  })

  it('rechecks connection, settings, revision and cursor on approval, before the document can leave', async () => {
    const { service, state, quickInput, describe, owner, cursor } = fixture()
    const initial = { ...state }
    for (const patch of [{ live: false }, { database: 'Two' }, { version: 2 }, { revision: 2 }, { epoch: 1 }, { owner: false }, {}]) {
      Object.assign(state, initial)
      const pending = service.describe(owner)
      quickInput.accept(1)
      Object.assign(state, patch)
      if (!Object.keys(patch).length) cursor.emit()
      await pending
    }
    expect(describe).not.toHaveBeenCalled()
  })

  it('cancels on edit, rejects late completions and never forwards provider errors to the UI', async () => {
    const { service, quickInput, describe, cancel, owner, changes, notifications } = fixture()
    let complete!: (answer: Awaited<ReturnType<VariaApi['languageDescribeOutput']>>) => void
    describe.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const pending = service.describe(owner)
    quickInput.accept(1)
    await Promise.resolve()
    changes.emit()
    expect(cancel).toHaveBeenCalledWith([describe.mock.calls[0][0].requestId])
    complete({ ok: true, value: schema })
    await pending
    expect(service.evidence(owner)).toBeUndefined()
    expect(quickInput.visible).toBe(false)
    describe.mockResolvedValueOnce({ ok: false, error: 'SECRET' })
    const failed = service.describe(owner)
    quickInput.accept(1)
    await failed
    expect(notifications.notify).toHaveBeenCalledOnce()
    expect(JSON.stringify(notifications.notify.mock.calls)).not.toContain('SECRET')
    expect(service.evidence(owner)).toBeUndefined()
  })
})
