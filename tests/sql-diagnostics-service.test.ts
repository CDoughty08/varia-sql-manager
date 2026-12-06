import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as Monaco from 'monaco-editor'
import type { LanguageDiagnosticResult } from '../src/shared/language-service'
import type { ConnectionInfo } from '../src/shared/contracts'
import type { BackendSnapshot } from '../src/renderer/src/services/backend'
import type { SqlLanguageService } from '../src/renderer/src/languages/SqlLanguageService'
import { SqlDiagnosticsService, sqlDiagnosticDebounceMs, sqlDiagnosticOwner } from '../src/renderer/src/languages/SqlDiagnosticsService'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { isWelcomeQuery, previousWelcomeQueryText, welcomeQueryText } from '../src/renderer/src/services/documents'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { deferred, documentFixture } from './fixtures/documents'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.useRealTimers() })
const error = { range: { start: { line: 0, character: 7 }, end: { line: 0, character: 14 } }, message: 'Invalid column.', severity: 1, code: 'SQL207', source: 'sqlserver' }
const warning = { ...error, message: 'A provider warning.', severity: 2 }
class Backend extends SnapshotStore<BackendSnapshot> { set(state: BackendSnapshot['state']) { this.publish({ state }) } }
function fixture() {
  vi.useFakeTimers()
  const docs = documentFixture(), connections = new ConnectionService(), languageListeners = new Set<() => void>(), settingListeners = new Set<() => void>()
  const original = docs.documents.getModel.bind(docs.documents)
  docs.documents.getModel = id => {
    const model = original(id)
    if (!model) return
    const test = docs.model(id)
    return Object.assign(model, { getLanguageId: () => test.language, isDisposed: () => test.disposed })
  }
  let enabled = true, epoch = 0
  const foreground = new Set<string>()
  let snapshot: ReturnType<SqlLanguageService['getSnapshot']> = { checking: false,
    status: { providers: [{ id: 'sqlserver', configured: true, completion: true, hover: true, refresh: true, diagnostics: true }] }, documentErrors: new Map(), activities: new Map() }
  const language = {
    diagnostics: vi.fn<SqlLanguageService['diagnostics']>(async model => ({ version: model.getVersionId(), items: [error, warning], isIncomplete: false })),
    diagnosticsEpoch: () => epoch, isForegroundBusy: (id: string) => foreground.has(id), getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { languageListeners.add(listener); return () => languageListeners.delete(listener) },
    availability: () => ({ label: 'IntelliSense', detail: 'SQL language service unavailable.' })
  }
  const setModelMarkers = vi.fn(), monaco = { editor: { setModelMarkers }, MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 } } as unknown as typeof Monaco
  const backend = new Backend({ state: { status: 'ready', generation: 1, pid: 1, runtime: 'test', platform: 'test' } })
  const service = new SqlDiagnosticsService(monaco, language, docs.documents, connections,
    { enabled: () => enabled, subscribe: listener => { settingListeners.add(listener); return () => settingListeners.delete(listener) } }, backend)
  const notifyLanguage = () => languageListeners.forEach(listener => listener())
  const markers = (id: string) => setModelMarkers.mock.calls.filter(call => call[0] === docs.documents.getModel(id)).at(-1)?.[2] ?? []
  const addConnection = (id: string, generation = 1) => connections.add(
    { id, providerId: 'sqlserver', generation, server: id, database: 'master', serverVersion: 'test' } satisfies ConnectionInfo,
    { server: id, database: 'master', authentication: 'windows', trustServerCertificate: false })
  cleanups.push(() => { service.dispose(); docs.documents.dispose(); connections.dispose() })
  return { ...docs, connections, language, setModelMarkers, markers, backend, service, addConnection,
    setEnabled: (value: boolean) => { enabled = value; settingListeners.forEach(listener => listener()) },
    replaceLanguage: (value: typeof snapshot) => { snapshot = value; notifyLanguage() },
    setForeground: (id: string, busy: boolean) => { if (busy) foreground.add(id); else foreground.delete(id); notifyLanguage() },
    refresh: (refreshing: boolean) => { if (refreshing) epoch++; snapshot = { ...snapshot, activities: refreshing ? new Map([[docs.documents.active!.id, 'refreshing']]) : new Map() }; notifyLanguage() },
    tick: () => vi.advanceTimersByTimeAsync(sqlDiagnosticDebounceMs) }
}

describe('versioned SQL diagnostics markers', () => {
  // A first launch opened the welcome query and analysed it half a second later, which started a SQL Tools process
  // (about 110 MB of working set, for a minute) to report nothing.
  it('does not analyse the untouched welcome query, with either line ending, and analyses its first edit', async () => {
    const f = fixture(), tab = f.documents.create('SQLQuery1.sql', welcomeQueryText, 'master')
    const windows = f.documents.create('SQLQuery2.sql', welcomeQueryText.replace(/\n/g, '\r\n'), 'master')
    await f.tick()
    expect(f.language.diagnostics).not.toHaveBeenCalled()
    expect(f.service.getSnapshot().documents.get(tab.id)).toEqual({ phase: 'ready', errors: 0, warnings: 0 })
    expect(f.service.getSnapshot().documents.get(windows.id)).toEqual({ phase: 'ready', errors: 0, warnings: 0 })
    f.model(tab.id).edit(welcomeQueryText + 'SELECT Missing')
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    expect(f.markers(tab.id)).toHaveLength(2)
  })
  it('names the welcome query\'s result, and still skips the welcome query a hot exit kept from before it did', async () => {
    expect(welcomeQueryText).toContain('/* #Name="Sample Query" */\nSELECT\n')
    expect(isWelcomeQuery(welcomeQueryText.replace(/\n/g, '\r\n'))).toBe(true)
    expect(isWelcomeQuery(welcomeQueryText.replace('Sample Query', 'Sample query'))).toBe(false)
    expect(isWelcomeQuery(welcomeQueryText + '\n')).toBe(false)
    const f = fixture(), restored = f.documents.create('SQLQuery1.sql', previousWelcomeQueryText.replace(/\n/g, '\r\n'), 'master')
    await f.tick()
    expect(f.language.diagnostics).not.toHaveBeenCalled()
    expect(f.service.getSnapshot().documents.get(restored.id)).toEqual({ phase: 'ready', errors: 0, warnings: 0 })
  })
  it('yields held analysis to foreground requests and rechecks when they finish', async () => {
    const f = fixture(), tab = f.documents.create('foreground.sql', 'SELECT Missing', 'master'), old = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(old.promise)
    await f.tick()
    const token = f.language.diagnostics.mock.calls[0][1]
    f.setForeground(tab.id, true)
    expect(token.isCancellationRequested).toBe(true)
    expect(f.service.status(tab.id)?.label).toBe('SQL analysis paused')
    old.resolve({ version: 1, items: [error], isIncomplete: false })
    await f.tick()
    expect(f.markers(tab.id)).toEqual([])
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    f.setForeground(tab.id, false)
    expect(f.service.status(tab.id)?.label).toBe('Checking SQL')
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tab.id)).toHaveLength(2)
  })
  it('preserves valid markers through foreground scheduling and edits while busy until recheck completes', async () => {
    const f = fixture(), tab = f.documents.create('foreground.sql', 'SELECT Missing', 'master')
    await f.tick()
    const markers = f.markers(tab.id), writes = f.setModelMarkers.mock.calls.length
    f.setForeground(tab.id, true)
    expect(f.markers(tab.id)).toBe(markers)
    expect(f.setModelMarkers).toHaveBeenCalledTimes(writes)
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')
    expect(f.service.getSnapshot().documents.get(tab.id)).toMatchObject({ errors: 1, warnings: 1 })
    f.setForeground(tab.id, false)
    expect(f.markers(tab.id)).toBe(markers)
    expect(f.setModelMarkers).toHaveBeenCalledTimes(writes)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')
    f.setForeground(tab.id, true)
    f.model(tab.id).edit('SELECT Corrected')
    // H27: markers stay visible (no blank squiggle flicker) until the post-foreground check returns new results.
    expect(f.markers(tab.id)).toBe(markers)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    f.language.diagnostics.mockResolvedValueOnce({ version: 2, items: [], isIncomplete: false })
    f.setForeground(tab.id, false)
    await f.tick()
    expect(f.markers(tab.id)).toEqual([])
    expect(f.service.status(tab.id)?.label).toBe('SQL: no issues')
  })
  it('debounces edits and maps severities, UTF-16 ranges and literal messages into its own marker owner', async () => {
    const f = fixture(), tab = f.documents.create('query.sql', 'SELECT Missing', 'master')
    f.model(tab.id).edit('SELECT Missing1'); f.model(tab.id).edit('SELECT Missing2')
    await vi.advanceTimersByTimeAsync(sqlDiagnosticDebounceMs - 1)
    expect(f.language.diagnostics).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    expect(f.markers(tab.id)).toEqual([
      expect.objectContaining({ startLineNumber: 1, startColumn: 8, endColumn: 15, severity: 8, code: 'SQL207', modelVersionId: 3 }),
      expect.objectContaining({ message: warning.message, severity: 4 })
    ])
    expect(f.setModelMarkers.mock.calls.every(call => call[1] === sqlDiagnosticOwner)).toBe(true)
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')
  })
  it('H27: preserves markers and ready status during typing debounce, ignores older responses, and does not reset debounce on transient foreground activity', async () => {
    const f = fixture(), tab = f.documents.create('query.sql', 'SELECT Missing', 'master')
    await f.tick()
    const initialMarkers = f.markers(tab.id)
    expect(initialMarkers).toHaveLength(2)
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')

    // Keystrokes keep existing squiggles and status badge intact during debounce without flickering blank or "Checking SQL".
    const writesBeforeEdit = f.setModelMarkers.mock.calls.length
    f.model(tab.id).edit('SELECT Missing2')
    expect(f.markers(tab.id)).toBe(initialMarkers)
    expect(f.setModelMarkers).toHaveBeenCalledTimes(writesBeforeEdit)
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')

    // Transient hover/completion starting and finishing mid-debounce must NOT reset the 500ms edit debounce timer.
    await vi.advanceTimersByTimeAsync(sqlDiagnosticDebounceMs - 100)
    f.setForeground(tab.id, true)
    await vi.advanceTimersByTimeAsync(50)
    f.setForeground(tab.id, false)
    f.language.diagnostics.mockResolvedValueOnce({ version: 2, items: [], isIncomplete: false })
    await vi.advanceTimersByTimeAsync(50)
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tab.id)).toEqual([])
    expect(f.service.status(tab.id)?.label).toBe('SQL: no issues')

    // Editing to blank clears markers immediately, and stale responses from an earlier version are never applied.
    f.model(tab.id).edit('SELECT Missing3')
    await f.tick()
    expect(f.markers(tab.id)).toHaveLength(2)
    const old = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(old.promise)
    f.model(tab.id).edit('SELECT Missing4')
    await f.tick()
    f.model(tab.id).edit('   ')
    expect(f.markers(tab.id)).toEqual([])
    expect(f.service.status(tab.id)?.label).toBe('SQL: no issues')
    old.resolve({ version: 4, items: [error], isIncomplete: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.markers(tab.id)).toEqual([])

    // Clearing to blank while foreground hover/completion is active must clear stale markers and settle to ready immediately.
    f.model(tab.id).edit('SELECT Missing5')
    await f.tick()
    expect(f.markers(tab.id)).toHaveLength(2)
    f.setForeground(tab.id, true)
    f.model(tab.id).edit('   ')
    expect(f.markers(tab.id)).toEqual([])
    expect(f.service.status(tab.id)?.label).toBe('SQL: no issues')
    expect(f.service.getSnapshot().documents.get(tab.id)).toEqual({ phase: 'ready', errors: 0, warnings: 0 })
    f.setForeground(tab.id, false)

    // After an edit aborts an in-flight RPC and arms a fresh debounce timer, a foreground transition before
    // the aborted promise's finally microtask settles must NOT interrupt the fresh debounce timer or flash paused.
    f.model(tab.id).edit('SELECT Missing6')
    await f.tick()
    expect(f.markers(tab.id)).toHaveLength(2)
    const inflight = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(inflight.promise)
    f.model(tab.id).edit('SELECT Missing7')
    await f.tick()
    const callsBeforeRace = f.language.diagnostics.mock.calls.length
    f.model(tab.id).edit('SELECT Missing8') // aborts inflight, arms fresh 500ms timer while entry.running is still truthy
    f.setForeground(tab.id, true)
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')
    f.setForeground(tab.id, false)
    inflight.resolve(undefined)
    f.language.diagnostics.mockResolvedValueOnce({ version: f.model(tab.id).getVersionId(), items: [], isIncomplete: false })
    await vi.advanceTimersByTimeAsync(sqlDiagnosticDebounceMs)
    expect(f.language.diagnostics).toHaveBeenCalledTimes(callsBeforeRace + 1)
    expect(f.markers(tab.id)).toEqual([])
    expect(f.service.status(tab.id)?.label).toBe('SQL: no issues')
  })
  it('rejects wrong-version diagnostics and invalid ranges instead of drawing stale or out-of-document markers', async () => {
    const f = fixture(), tab = f.documents.create('query.sql', 'SELECT Missing', 'master')
    f.language.diagnostics.mockResolvedValueOnce({ version: 2, items: [error], isIncomplete: false })
    await f.tick()
    expect(f.markers(tab.id)).toEqual([])
    expect(f.service.status(tab.id)?.label).toBe('SQL analysis unavailable')
    f.model(tab.id).edit('SELECT MissingX')
    f.language.diagnostics.mockResolvedValueOnce({ version: 2, items: [warning,
      { ...error, range: { start: { line: 7, character: 0 }, end: { line: 7, character: 1 } } }], isIncomplete: false })
    await f.tick()
    expect(f.markers(tab.id)).toHaveLength(1)
    expect(f.service.getSnapshot().documents.get(tab.id)?.isIncomplete).toBe(true)
  })
  it('keeps two model results separate when responses arrive in reverse order', async () => {
    const f = fixture(), a = f.documents.create('a.sql', 'SELECT MissingA', 'master'), b = f.documents.create('b.sql', 'SELECT MissingB', 'master')
    const workA = deferred<LanguageDiagnosticResult | undefined>(), workB = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockImplementation(model => model === f.documents.getModel(a.id) ? workA.promise : workB.promise)
    await f.tick()
    workB.resolve({ version: 1, items: [warning], isIncomplete: false }); await vi.advanceTimersByTimeAsync(0)
    workA.resolve({ version: 1, items: [error], isIncomplete: false }); await vi.advanceTimersByTimeAsync(0)
    expect(f.markers(a.id)[0].severity).toBe(8)
    expect(f.markers(b.id)[0].severity).toBe(4)
  })
  it('bounds concurrency and coalesces queued edits instead of issuing one request per keystroke', async () => {
    const f = fixture(), tabs = Array.from({ length: 4 }, (_, at) => f.documents.create(`${at}.sql`, 'SELECT Missing', 'master'))
    const first = deferred<LanguageDiagnosticResult | undefined>(), second = deferred<LanguageDiagnosticResult | undefined>(), third = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    f.model(tabs[2].id).edit('SELECT NewColumn'); f.model(tabs[2].id).edit('SELECT NewestColumn')
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    first.resolve({ version: 1, items: [], isIncomplete: false }); await vi.advanceTimersByTimeAsync(0)
    expect(f.language.diagnostics).toHaveBeenCalledTimes(3)
    expect((f.language.diagnostics.mock.calls[2][0]).getValue()).toBe('SELECT NewestColumn')
    second.resolve({ version: 1, items: [], isIncomplete: false }); third.resolve({ version: 3, items: [], isIncomplete: false }); await vi.advanceTimersByTimeAsync(0)
  })
  it('clears on disable and rechecks on enable without editing SQL', async () => {
    const f = fixture(), tab = f.documents.create('query.sql', 'SELECT Missing', 'master')
    await f.tick(); expect(f.markers(tab.id)).toHaveLength(2)
    f.setEnabled(false)
    expect(f.markers(tab.id)).toEqual([])
    await f.tick(); expect(f.language.diagnostics).toHaveBeenCalledOnce()
    expect(f.service.status(tab.id)?.label).toBe('SQL analysis paused')
    f.setEnabled(true); await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
  })
  it('clears while refreshing and rechecks the unchanged query after refresh', async () => {
    const f = fixture(), tab = f.documents.create('query.sql', 'SELECT Missing', 'master')
    await f.tick(); f.refresh(true)
    expect(f.markers(tab.id)).toEqual([])
    await f.tick(); expect(f.language.diagnostics).toHaveBeenCalledOnce()
    f.refresh(false); await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
  })
  it('does not invalidate ready markers on unrelated backend health updates in the same generation', async () => {
    const f = fixture(), tab = f.documents.create('query.sql', 'SELECT Missing', 'master')
    await f.tick()
    f.backend.set({ status: 'ready', generation: 1, pid: 2, runtime: 'test', platform: 'test' })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    expect(f.markers(tab.id)).toHaveLength(2)
  })
  it('suppresses pending results after close or disposal and removes only its own markers', async () => {
    const f = fixture(), tab = f.documents.create('query.sql', 'SELECT Missing', 'master'), work = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(work.promise)
    await f.tick(); f.service.dispose()
    work.resolve({ version: 1, items: [error], isIncomplete: false }); await vi.advanceTimersByTimeAsync(0)
    expect(f.markers(tab.id)).toEqual([])
    expect(f.service.getSnapshot().documents.has(tab.id)).toBe(false)
  })
  it('cancels a closed document, clears its owned markers, and never writes to its disposed model again', async () => {
    const f = fixture(), tab = f.documents.create('closed.sql', 'SELECT Missing', 'master')
    await f.tick()
    const model = f.documents.getModel(tab.id)!, work = deferred<LanguageDiagnosticResult | undefined>()
    f.model(tab.id).edit('SELECT MissingX')
    f.language.diagnostics.mockReturnValueOnce(work.promise)
    await f.tick()
    const token = f.language.diagnostics.mock.calls.at(-1)![1]
    await f.documents.close(tab.id)
    expect(token.isCancellationRequested).toBe(true)
    expect(f.service.status(tab.id)).toBeUndefined()
    expect(f.setModelMarkers.mock.calls.filter(call => call[0] === model).at(-1)?.[2]).toEqual([])
    const writes = f.setModelMarkers.mock.calls.length
    work.resolve({ version: 2, items: [error], isIncomplete: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.setModelMarkers).toHaveBeenCalledTimes(writes)
    expect(f.service.getSnapshot().documents.has(tab.id)).toBe(false)
  })
  it('drops a same-version result after its database changes away and back, then rechecks the current context', async () => {
    const f = fixture(), tab = f.documents.create('database.sql', 'SELECT Missing', 'master'), work = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(work.promise)
    await f.tick()
    const oldToken = f.language.diagnostics.mock.calls[0][1]
    f.documents.update(tab.id, { database: 'other' }); f.documents.update(tab.id, { database: 'master' })
    expect(oldToken.isCancellationRequested).toBe(true)
    work.resolve({ version: 1, items: [error], isIncomplete: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.markers(tab.id)).toEqual([])
    f.language.diagnostics.mockResolvedValueOnce({ version: 1, items: [], isIncomplete: false })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.service.status(tab.id)?.label).toBe('SQL: no issues')
  })
  it('pauses on connection loss and clears pending results before checking a reconnected query', async () => {
    const f = fixture(); f.addConnection('original')
    const tab = f.documents.create('connection.sql', 'SELECT Missing', 'master', 'original'), work = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(work.promise)
    await f.tick()
    f.connections.markLostBefore(2)
    expect(f.language.diagnostics.mock.calls[0][1].isCancellationRequested).toBe(true)
    expect(f.service.status(tab.id)?.label).toBe('SQL analysis paused')
    work.resolve({ version: 1, items: [error], isIncomplete: false })
    await f.tick()
    expect(f.markers(tab.id)).toEqual([])
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    f.addConnection('reconnected', 2); f.documents.update(tab.id, { connectionId: 'reconnected' })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tab.id)).toHaveLength(2)
  })
  it('drops results from a lost backend generation and resumes unchanged SQL when the backend becomes ready', async () => {
    const f = fixture(), tab = f.documents.create('generation.sql', 'SELECT Missing', 'master'), work = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(work.promise)
    await f.tick()
    f.backend.set({ status: 'starting', generation: 2 })
    expect(f.language.diagnostics.mock.calls[0][1].isCancellationRequested).toBe(true)
    expect(f.service.status(tab.id)?.label).toBe('SQL analysis paused')
    work.resolve({ version: 1, items: [error], isIncomplete: false })
    await f.tick()
    expect(f.markers(tab.id)).toEqual([])
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    f.backend.set({ status: 'ready', generation: 2, pid: 2, runtime: 'test', platform: 'test' })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tab.id)).toHaveLength(2)
  })
  it.each(['disable', 'refresh'] as const)('ignores a pending same-version result during %s and rechecks when it ends', async pause => {
    const f = fixture(), tab = f.documents.create('pending.sql', 'SELECT Missing', 'master'), work = deferred<LanguageDiagnosticResult | undefined>()
    f.language.diagnostics.mockReturnValueOnce(work.promise)
    await f.tick()
    if (pause === 'disable') f.setEnabled(false); else f.refresh(true)
    expect(f.language.diagnostics.mock.calls[0][1].isCancellationRequested).toBe(true)
    work.resolve({ version: 1, items: [error], isIncomplete: false })
    await f.tick()
    expect(f.markers(tab.id)).toEqual([])
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    expect(f.service.status(tab.id)?.label).toBe('SQL analysis paused')
    if (pause === 'disable') f.setEnabled(true); else f.refresh(false)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tab.id)).toHaveLength(2)
  })
  it('tracks at most 128 documents, includes the active overflow document, and releases evicted model work', async () => {
    const f = fixture(), tabs = Array.from({ length: 129 }, (_, at) => f.documents.create(`${at}.sql`, 'SELECT Missing', 'master'))
    await f.tick()
    expect(f.service.getSnapshot().documents.size).toBe(128)
    expect(f.language.diagnostics).toHaveBeenCalledTimes(128)
    expect(f.service.status(tabs[128].id)?.label).toBe('SQL: 1 error, 1 warning')
    expect(f.service.status(tabs[127].id)).toBeUndefined()
    f.documents.activate(tabs[127].id)
    await f.tick()
    expect(f.service.getSnapshot().documents.size).toBe(128)
    expect(f.service.status(tabs[127].id)?.label).toBe('SQL: 1 error, 1 warning')
    expect(f.service.status(tabs[128].id)).toBeUndefined()
    expect(f.markers(tabs[128].id)).toEqual([])
    expect(f.language.diagnostics).toHaveBeenCalledTimes(129)
    f.model(tabs[128].id).edit('SELECT Untracked')
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(129)
  })
  it('leaves large documents and non-SQL models without diagnostics requests', async () => {
    const f = fixture(), tab = f.documents.create('large.sql', 'x'.repeat(250_001), 'master')
    f.documents.openText({ name: 'value.xml', text: '<value/>', kind: 'xml' })
    await f.tick()
    expect(f.language.diagnostics).not.toHaveBeenCalled()
    expect(f.service.status(tab.id)?.label).toBe('SQL analysis paused')
  })
  // Each keystroke read the whole query (up to the analysis limit) only to see whether it was blank or the welcome query.
  it('never reads the whole query on a keystroke, and still leaves blank queries unanalysed', async () => {
    const f = fixture(), calls: string[] = [], wrapped = new Map<string, Monaco.editor.ITextModel>(), inner = f.documents.getModel.bind(f.documents)
    // Records only the service's own calls: the test model's methods run on the model itself, not through the proxy.
    f.documents.getModel = id => {
      const model = inner(id)
      if (!model) return
      let proxy = wrapped.get(id)
      if (!proxy) wrapped.set(id, proxy = new Proxy(model, { get: (target, key) => {
        const value: unknown = Reflect.get(target, key)
        return typeof value === 'function' ? (...args: unknown[]) => { calls.push(String(key)); return value.apply(target, args) } : value
      } }))
      return proxy
    }
    const text = 'SELECT 1\n'.repeat(1_000), tab = f.documents.create('query.sql', text, 'master')
    await f.tick()
    calls.length = 0
    for (let at = 1; at <= 20; at++) f.model(tab.id).edit(text + 'x'.repeat(at))
    expect(calls).not.toContain('getValue')
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    const blanks = ['', '   \n\t\n', ' \r\n  \r\n'].map((value, index) => f.documents.create(`blank${index}.sql`, value, 'master'))
    blanks.push(f.documents.create('cleared.sql', 'SELECT 1', 'master'))
    f.model(blanks[3].id).edit('\n\n')
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    for (const blank of blanks) expect(f.service.getSnapshot().documents.get(blank.id)).toEqual({ phase: 'ready', errors: 0, warnings: 0 })
  })
  it('reports provider failures without claiming the query has no issues and retries on the next edit', async () => {
    const f = fixture(), tab = f.documents.create('query.sql', 'SELECT Missing', 'master')
    f.language.diagnostics.mockRejectedValueOnce(new Error('Metadata unavailable.'))
    await f.tick()
    expect(f.service.status(tab.id)).toEqual({ label: 'SQL analysis unavailable', detail: 'Metadata unavailable.' })
    f.model(tab.id).edit('SELECT MissingX'); await f.tick()
    expect(f.markers(tab.id)).toHaveLength(2)
  })
  it('R4 D1 #2: status() returns undefined when Cross-Engine Split focuses the GoogleSQL secondary pane and restores T-SQL status on primary pane', async () => {
    const f = fixture()
    f.addConnection('sql-1')
    const tab = f.documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT Missing',
      bigQuerySql: 'SELECT 2',
      targets: [
        { targetId: 't-sql', connectionId: 'sql-1', database: 'master', enabled: true, provider: 'sqlserver' },
        { targetId: 't-bq', connectionId: 'bq-1', database: 'analytics', enabled: true, provider: 'bigquery' }
      ]
    })
    await f.tick()
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')

    // Focusing secondary GoogleSQL pane makes documentProvider return 'bigquery' -> status() must return undefined.
    f.documents.setActivePane(tab.id, 'secondary')
    expect(f.service.status(tab.id)).toBeUndefined()

    // Returning to primary T-SQL pane restores T-SQL diagnostics status.
    f.documents.setActivePane(tab.id, 'primary')
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')
  })
  it('runs live diagnostics on Microsoft Entra ID connections without pausing', async () => {
    const f = fixture()
    f.connections.add(
      { id: 'entra-1', providerId: 'sqlserver', generation: 1, server: 'contoso.database.windows.net', database: 'SalesDB', serverVersion: '16.0', principalId: 'entra:t:u' } satisfies ConnectionInfo,
      { server: 'contoso.database.windows.net', database: 'SalesDB', authentication: 'entraMfa', trustServerCertificate: false })
    const tab = f.documents.create('entra.sql', 'SELECT Missing FROM dbo.Orders', 'SalesDB', 'entra-1')
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledOnce()
    expect(f.markers(tab.id)).toHaveLength(2)
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error, 1 warning')
  })
  it('re-runs diagnostics automatically when a connection Search Objects index finishes building or refreshes', async () => {
    const f = fixture()
    f.addConnection('conn-1')
    type IndexSnap = { readonly indexes: Record<string, { readonly connectionId: string; readonly requestId?: string; readonly status?: { readonly state: 'none' | 'building' | 'ready'; readonly databases: number; readonly indexed: number; readonly objects: number; readonly modules: number; readonly cut: number; readonly skipped: readonly unknown[]; readonly definitions: boolean; readonly builtAt?: string } }> }
    class TestIndexStore extends SnapshotStore<IndexSnap> { set(next: IndexSnap) { this.publish(next) } }
    const indexStore = new TestIndexStore({
      indexes: { 'conn-1': { connectionId: 'conn-1', requestId: 'build-1' } }
    })
    f.service.bindIndexState(indexStore as never)
    const tab = f.documents.create('indexed.sql', 'SELECT Missing FROM dbo.Orders', 'master', 'conn-1')
    f.language.diagnostics.mockResolvedValueOnce({ version: 1, items: [], isIncomplete: false })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(1)
    expect(f.service.status(tab.id)?.label).toBe('SQL: no issues')

    // Index finishes building -> SqlDiagnosticsService automatically re-runs diagnostics to upgrade to catalog binding.
    f.language.diagnostics.mockResolvedValueOnce({ version: 1, items: [error], isIncomplete: false })
    const readyStatus = { state: 'ready' as const, databases: 1, indexed: 1, objects: 42, modules: 0, cut: 0, skipped: [], definitions: true, builtAt: '2026-11-28T05:00:00Z' }
    indexStore.set({
      indexes: { 'conn-1': { connectionId: 'conn-1', status: readyStatus } }
    })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tab.id)).toHaveLength(1)
    expect(f.service.status(tab.id)?.label).toBe('SQL: 1 error')

    // Progress ticks and starting/cancelling/failing a refresh on a ready index preserve active markers with zero re-runs.
    indexStore.set({
      indexes: { 'conn-1': { connectionId: 'conn-1', requestId: 'refresh-1', status: readyStatus } }
    })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tab.id)).toHaveLength(1)

    // Refresh cancelled or failed (requestId cleared, status unchanged) -> still zero re-runs and markers preserved.
    indexStore.set({
      indexes: { 'conn-1': { connectionId: 'conn-1', status: readyStatus } }
    })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tab.id)).toHaveLength(1)

    // Refresh completes with updated builtAt/objects -> re-runs exactly once.
    f.language.diagnostics.mockResolvedValueOnce({ version: 1, items: [], isIncomplete: false })
    indexStore.set({
      indexes: { 'conn-1': { connectionId: 'conn-1', status: { ...readyStatus, objects: 43, builtAt: '2026-11-28T05:05:00Z' } } }
    })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(3)
    expect(f.markers(tab.id)).toEqual([])
    expect(f.service.status(tab.id)?.label).toBe('SQL: no issues')
  })

  it('T-3c: re-runs only tabs with matching cold DBs past attachSequence, caps per version/DB/activation and coldCount when truncated, preserves markers, and re-runs once on activation', async () => {
    const f = fixture()
    f.addConnection('conn-1')
    const tabA = f.documents.create('coldA.sql', 'SELECT Missing FROM DbA.dbo.T', 'DbA', 'conn-1')
    const tabB = f.documents.create('warmB.sql', 'SELECT 1', 'DbWarm', 'conn-1')
    f.documents.activate(tabA.id)

    f.language.diagnostics.mockImplementation(async model => {
      if (model === f.model(tabA.id).asModel()) {
        return { version: model.getVersionId(), items: [error], isIncomplete: true, coldDatabases: ['DbA', 'DbB'], coldTruncated: false, coldCount: 2, attachSequence: 5 }
      }
      return { version: model.getVersionId(), items: [], isIncomplete: false, attachSequence: 5 }
    })
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)
    expect(f.markers(tabA.id)).toHaveLength(1)

    // Sequence <= attachSequence (5) or unrelated DB ('DbOther') -> 0 re-runs!
    f.service.indexAttached('conn-1', 1, 5, ['DbA'], false)
    f.service.indexAttached('conn-1', 1, 6, ['DbOther'], false)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(2)

    // Matching DB ('DbA') at sequence 7 -> re-runs tabA ONLY (not tabB), preserving markers while checking!
    f.service.indexAttached('conn-1', 1, 7, ['DbA'], false)
    expect(f.markers(tabA.id)).toHaveLength(1)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(3)

    // Same DB ('DbA') attached again on same version & activation (e.g. re-evicted) -> capped, 0 re-runs (no loop)!
    f.service.indexAttached('conn-1', 1, 8, ['DbA'], false)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(3)

    // Second cold DB ('DbB') attached at sequence 9 -> re-runs once!
    f.service.indexAttached('conn-1', 1, 9, ['DbB'], false)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(4)

    // Switching to tabB (no cold DBs) does NOT re-run tabB; switching BACK to tabA (had cold DBs) re-runs tabA once (preserving markers) and resets per-activation cap!
    f.documents.activate(tabB.id)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(4)

    f.documents.activate(tabA.id)
    expect(f.markers(tabA.id)).toHaveLength(1)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(5)

    // After activation reset, 'DbA' can trigger one re-run again, and a truncated event is capped by coldCount (2).
    f.service.indexAttached('conn-1', 1, 10, ['DbA'], false)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(6)
    f.service.indexAttached('conn-1', 1, 11, [], true)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(7)
    // Past coldCount (2 total: 1 named + 1 truncated) -> capped!
    f.service.indexAttached('conn-1', 1, 12, [], true)
    await f.tick()
    expect(f.language.diagnostics).toHaveBeenCalledTimes(7)
  })

  it('T-3c R1 #2: replays attach events that arrive while diagnostics is in flight and re-runs when an inactive tab activates mid-pass', async () => {
    const f = fixture()
    f.addConnection('conn-1')
    const tabA = f.documents.create('inflight-attach.sql', 'SELECT Missing FROM DbA.dbo.T', 'DbA', 'conn-1')
    const tabB = f.documents.create('inactive-activate.sql', 'SELECT Missing FROM DbB.dbo.T', 'DbB', 'conn-1')
    f.documents.activate(tabA.id)

    // (a) Attach event for DbA arrives BEFORE tabA's diagnostics() promise resolves!
    const diagA = deferred<{ version: number; items: (typeof error)[]; isIncomplete: boolean; coldDatabases?: string[]; coldCount?: number; attachSequence?: number }>()
    const diagB = deferred<{ version: number; items: (typeof error)[]; isIncomplete: boolean; coldDatabases?: string[]; coldCount?: number; attachSequence?: number }>()
    let aCalls = 0
    let bCalls = 0
    f.language.diagnostics.mockImplementation(async model => {
      if (model === f.model(tabA.id).asModel()) {
        aCalls++
        if (aCalls === 1) return diagA.promise
        return { version: model.getVersionId(), items: [error], isIncomplete: false, attachSequence: 11 }
      }
      bCalls++
      if (bCalls === 1) return diagB.promise
      return { version: model.getVersionId(), items: [error], isIncomplete: false, attachSequence: 11 }
    })

    // Fire debounce so both tabA (active) and tabB (inactive) enter diagnostics() in flight.
    await vi.advanceTimersByTimeAsync(sqlDiagnosticDebounceMs + 10)
    expect(aCalls).toBe(1)
    expect(bCalls).toBe(1)

    // Attach event seq=11 for DbA arrives WHILE tabA's pass (attachSequence=10) is still in flight!
    f.service.indexAttached('conn-1', 1, 11, ['DbA'], false)
    // User switches to tabB WHILE tabB's inactive pass is still in flight!
    f.documents.activate(tabB.id)

    // Now both in-flight passes resolve reporting cold databases.
    diagA.resolve({ version: f.model(tabA.id).getVersionId(), items: [], isIncomplete: true, coldDatabases: ['DbA'], coldCount: 1, attachSequence: 10 })
    diagB.resolve({ version: f.model(tabB.id).getVersionId(), items: [], isIncomplete: true, coldDatabases: ['DbB'], coldCount: 1, attachSequence: 10 })
    await f.tick()

    // Both tabA (replayed attach event) and tabB (activated mid-pass) automatically re-ran!
    expect(aCalls).toBe(2)
    expect(bCalls).toBe(2)

    // R2 #5(a): Multiple truncated attach events arriving during one in-flight pass charge attachRerunTruncatedCount at most once.
    const tabC = f.documents.create('trunc-replay.sql', 'SELECT Missing FROM DbC.dbo.T', 'DbC', 'conn-1')
    f.documents.activate(tabC.id)
    const diagC = deferred<{ version: number; items: (typeof error)[]; isIncomplete: boolean; coldDatabases?: string[]; coldTruncated?: boolean; coldCount?: number; attachSequence?: number }>()
    let cCalls = 0
    f.language.diagnostics.mockImplementation(async model => {
      if (model === f.model(tabC.id).asModel()) {
        cCalls++
        if (cCalls === 1) return diagC.promise
        return { version: model.getVersionId(), items: [], isIncomplete: true, coldDatabases: ['DbC'], coldTruncated: true, coldCount: 2, attachSequence: 20 }
      }
      return { version: model.getVersionId(), items: [], isIncomplete: false, attachSequence: 20 }
    })
    await vi.advanceTimersByTimeAsync(sqlDiagnosticDebounceMs + 10)
    expect(cCalls).toBe(1)
    // Three truncated attaches arrive while pass 1 is in flight -> should charge only 1 of coldCount=2!
    f.service.indexAttached('conn-1', 1, 21, [], true)
    f.service.indexAttached('conn-1', 1, 22, [], true)
    f.service.indexAttached('conn-1', 1, 23, [], true)
    diagC.resolve({ version: f.model(tabC.id).getVersionId(), items: [], isIncomplete: true, coldDatabases: ['DbC'], coldTruncated: true, coldCount: 2, attachSequence: 20 })
    await f.tick()
    expect(cCalls).toBe(2)
    // One more truncated attach at seq 24 still fits in coldCount=2 (wasn't prematurely exhausted by the 3 buffered events)!
    f.service.indexAttached('conn-1', 1, 24, [], true)
    await f.tick()
    expect(cCalls).toBe(3)
  })
})
