import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { forwardIndexChanged } from '../src/main/index-changed'
import { clearSavedIndexes, clearSavedIndexesPrompt } from '../src/main/index-store-clear'
import { indexChangedEventSchema } from '../src/main/validation'
import { BackendError } from '../src/main/backend/errors'
import { searchContribution } from '../src/renderer/src/contributions/search'
import { CommandService } from '../src/renderer/src/core/commands'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { listenIndexChanged, type IndexChangedListeners } from '../src/renderer/src/search/index-changed'
import { indexChangedMaxItems, type BackendState, type IndexChangedEvent, type VariaApi } from '../src/shared/contracts'

const ipc = vi.hoisted(() => ({ exposed: undefined as unknown, renderer: undefined as unknown }))
vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  const renderer = new Emitter()
  ipc.renderer = renderer
  return {
    contextBridge: { exposeInMainWorld: (_name: string, api: unknown) => { ipc.exposed = api } },
    ipcRenderer: Object.assign(renderer, { invoke: vi.fn(), send: vi.fn() }),
    webUtils: { getPathForFile: () => '' }
  }
})
vi.stubGlobal('window', { addEventListener: () => {}, postMessage: () => {} })

const id = '11111111-1111-4111-8111-111111111111'
const event = (fields: Record<string, unknown>) => ({ type: 'explorer.index.changed', connectionId: id, sequence: 3, ...fields })
const ready = (generation: number): BackendState => ({ status: 'ready', generation, pid: 1, runtime: '11', platform: 'win32' })

describe('explorer.index.changed: the schema main parses', () => {
  it('accepts each reason with its own lists, bounded, and nothing else', () => {
    expect(indexChangedEventSchema.safeParse(event({ reason: 'invalidated' })).success).toBe(true)
    expect(indexChangedEventSchema.safeParse(event({ reason: 'attached' })).success).toBe(true)
    expect(indexChangedEventSchema.safeParse(event({ reason: 'attached', databases: ['Sales', ' x'], truncated: true })).success).toBe(true)
    expect(indexChangedEventSchema.safeParse(event({ reason: 'attached', datasets: [{ project: 'varia-alpha', dataset: 'sales' }] })).success).toBe(true)
    expect(indexChangedEventSchema.safeParse(event({ reason: 'evicted', targets: [{ project: 'bigquery-public-data', dataset: 'samples', name: 'shakespeare' }] })).success).toBe(true)
    expect(indexChangedEventSchema.safeParse(event({ reason: 'evicted', targets: [], truncated: true })).success).toBe(true)
    expect(indexChangedEventSchema.safeParse(event({ reason: 'attached', databases: Array.from({ length: indexChangedMaxItems }, (_, i) => 'db' + i) })).success).toBe(true)
  })
  it('refuses unknown reasons and fields, lists of another reason, unbounded lists and names, and a bad id or sequence', () => {
    const refused = [
      event({ reason: 'loaded' }),
      event({ reason: 'invalidated', databases: ['Sales'] }),
      event({ reason: 'invalidated', truncated: true }),
      event({ reason: 'invalidated', path: 'C:\\profile' }),
      event({ reason: 'attached', targets: [] }),
      event({ reason: 'evicted' }),
      event({ reason: 'evicted', targets: [], databases: ['Sales'] }),
      event({ reason: 'evicted', targets: [], truncated: false }),
      event({ reason: 'evicted', targets: [{ project: 'p', dataset: 'd', name: 't', kind: 'table' }] }),
      event({ reason: 'attached', databases: Array.from({ length: indexChangedMaxItems + 1 }, (_, i) => 'db' + i) }),
      event({ reason: 'attached', databases: [''] }),
      event({ reason: 'attached', databases: ['d'.repeat(129)] }),
      event({ reason: 'attached', datasets: [{ project: 'p'.repeat(129), dataset: 'd' }] }),
      event({ reason: 'evicted', targets: [{ project: 'p', dataset: 'd'.repeat(1025), name: 't' }] }),
      event({ reason: 'evicted', targets: [{ project: 'p', dataset: 'd', name: 'n'.repeat(1025) }] }),
      { ...event({ reason: 'invalidated' }), connectionId: 'not-a-uuid' },
      { ...event({ reason: 'invalidated' }), sequence: -1 },
      { ...event({ reason: 'invalidated' }), sequence: 1.5 },
      { ...event({ reason: 'invalidated' }), type: 'explorer.index.memory' }
    ]
    for (const value of refused) expect(indexChangedEventSchema.safeParse(value).success, JSON.stringify(value).slice(0, 120)).toBe(false)
  })
})

describe('explorer.index.changed in main', () => {
  const harness = (state: BackendState = ready(4)) => {
    const sent: IndexChangedEvent[] = []
    return { sent, forward: { state: () => state, send: (value: IndexChangedEvent) => { sent.push(value) } } }
  }
  it('sends a valid event to the page stamped with its generation, only its known fields', () => {
    const { sent, forward } = harness()
    expect(forwardIndexChanged(event({ reason: 'evicted', targets: [{ project: 'p', dataset: 'd', name: 't' }], truncated: true }), 4, forward)).toBe(true)
    expect(forwardIndexChanged(event({ reason: 'attached', databases: ['Sales'], datasets: [{ project: 'p', dataset: 'd' }] }), 4, forward)).toBe(true)
    expect(forwardIndexChanged(event({ reason: 'invalidated' }), 4, forward)).toBe(true)
    expect(sent).toEqual([
      { connectionId: id, generation: 4, sequence: 3, reason: 'evicted', targets: [{ project: 'p', dataset: 'd', name: 't' }], truncated: true },
      { connectionId: id, generation: 4, sequence: 3, reason: 'attached', databases: ['Sales'], datasets: [{ project: 'p', dataset: 'd' }] },
      { connectionId: id, generation: 4, sequence: 3, reason: 'invalidated' }
    ])
    expect(sent[2]).not.toHaveProperty('type')
  })
  it('drops an event of another backend generation, of a backend restarting or stopped, and one that fails the schema', () => {
    for (const state of [ready(5), { status: 'restarting', generation: 4, retryInMs: 100 }, { status: 'stopped' }, { status: 'failed', reason: 'spawn', message: 'x', details: '' }] as BackendState[]) {
      const { sent, forward } = harness(state)
      expect(forwardIndexChanged(event({ reason: 'invalidated' }), 4, forward)).toBe(true)
      expect(sent).toEqual([])
    }
    const { sent, forward } = harness({ status: 'unresponsive', generation: 4, silentMs: 10 })
    expect(forwardIndexChanged(event({ reason: 'invalidated', extra: 1 }), 4, forward)).toBe(true)
    expect(sent).toEqual([])
    expect(forwardIndexChanged(event({ reason: 'invalidated' }), 4, forward)).toBe(true)
    expect(sent).toHaveLength(1)
  })
  it('leaves every other global event to the memory branch', () => {
    const { sent, forward } = harness()
    for (const other of [{ type: 'results.memory', usedBytes: 1, globalBytes: 2, seq: 1 }, { type: 'explorer.index.memory', usedBytes: 1, globalBytes: 2, seq: 1 }, null, 'x', 3]) {
      expect(forwardIndexChanged(other, 4, forward)).toBe(false)
    }
    expect(sent).toEqual([])
  })
  it('sends on a channel of its own to the main window, ahead of the memory events and never through the results port', () => {
    const main = readFileSync('src/main/index.ts', 'utf8')
    const branch = main.slice(main.indexOf('onGlobalEvent: (event, generation) => {'), main.indexOf('...liveness'))
    expect(branch).toContain("if (forwardIndexChanged(event, generation, { state: () => backend.state, send: changed => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:index-changed', changed) } })) return")
    expect(branch.indexOf('forwardIndexChanged')).toBeLessThan(branch.indexOf('memoryEventSchema'))
    expect(main.match(/varia:index-changed/g)).toHaveLength(1)
  })
})

describe('preload onIndexChanged', () => {
  it('delivers varia:index-changed to the page until unsubscribed', async () => {
    await import('../src/preload/index')
    const api = ipc.exposed as VariaApi, renderer = ipc.renderer as EventEmitter
    const seen: IndexChangedEvent[] = []
    const unsubscribe = api.onIndexChanged(value => seen.push(value))
    const value: IndexChangedEvent = { connectionId: id, generation: 2, sequence: 1, reason: 'invalidated' }
    renderer.emit('varia:index-changed', {}, value)
    expect(seen).toEqual([value])
    unsubscribe()
    renderer.emit('varia:index-changed', {}, value)
    expect(seen).toHaveLength(1)
    expect(renderer.listenerCount('varia:index-changed')).toBe(0)
  })
})

describe('explorer.index.changed in the renderer', () => {
  const harness = (connections: Record<string, { generation: number; lost?: true }>) => {
    let listener: ((value: IndexChangedEvent) => void) | undefined
    const o = {
      api: { onIndexChanged: vi.fn((callback: (value: IndexChangedEvent) => void) => { listener = callback; return () => { listener = undefined } }) },
      connections: { get: (connectionId: string) => connections[connectionId] ? { id: connectionId, ...connections[connectionId] } : undefined },
      completion: { forgetHydrated: vi.fn(), indexInvalidated: vi.fn(), indexAttached: vi.fn() },
      sqlLanguage: { indexInvalidated: vi.fn(), indexAttached: vi.fn() },
      sqlDiagnostics: { indexAttached: vi.fn() },
      queryHints: { indexChanged: vi.fn() },
      search: { rebuildInvalidated: vi.fn(() => true) }
    }
    const subscription = listenIndexChanged(o as unknown as IndexChangedListeners)
    return { ...o, subscription, emit: (value: IndexChangedEvent) => listener?.(value), listening: () => !!listener }
  }
  it('un-records the evicted targets, or all of them when the event is truncated', () => {
    const f = harness({ [id]: { generation: 2 } })
    const targets = [{ project: 'p', dataset: 'd', name: 't' }]
    f.emit({ connectionId: id, generation: 2, sequence: 1, reason: 'evicted', targets })
    f.emit({ connectionId: id, generation: 2, sequence: 1, reason: 'evicted', targets, truncated: true })
    expect(f.completion.forgetHydrated.mock.calls).toEqual([[id, 2, targets], [id, 2, 'all']])
    expect(f.queryHints.indexChanged).toHaveBeenCalledTimes(2)
    expect(f.completion.indexInvalidated).not.toHaveBeenCalled()
    expect(f.search.rebuildInvalidated).not.toHaveBeenCalled()
  })
  it('clears both engines\' lookup caches and the jump cache on invalidated, and asks Search Objects to rebuild', () => {
    const f = harness({ [id]: { generation: 2 } })
    f.emit({ connectionId: id, generation: 2, sequence: 0, reason: 'invalidated' })
    expect(f.completion.indexInvalidated).toHaveBeenCalledWith(id, 2)
    expect(f.sqlLanguage.indexInvalidated).toHaveBeenCalledWith(id)
    expect(f.queryHints.indexChanged).toHaveBeenCalledWith({ connectionId: id, generation: 2, sequence: 0, reason: 'invalidated' })
    expect(f.search.rebuildInvalidated).toHaveBeenCalledWith(id)
    expect(f.search.rebuildInvalidated).toHaveBeenCalledTimes(1)
  })
  it('clears both lookup caches and notifies SQL diagnostics on attached, ignores stale/lost/gone events, and stops on dispose', () => {
    const lost = '22222222-2222-4222-8222-222222222222', gone = '33333333-3333-4333-8333-333333333333'
    const f = harness({ [id]: { generation: 2 }, [lost]: { generation: 1, lost: true } })
    f.emit({ connectionId: id, generation: 2, sequence: 4, reason: 'attached', databases: ['Sales'] })
    expect(f.completion.indexAttached).toHaveBeenCalledWith(id, 2)
    expect(f.sqlLanguage.indexAttached).toHaveBeenCalledWith(id)
    expect(f.sqlDiagnostics.indexAttached).toHaveBeenCalledWith(id, 2, 4, ['Sales'], false)
    expect(f.completion.forgetHydrated).not.toHaveBeenCalled()
    expect(f.search.rebuildInvalidated).not.toHaveBeenCalled()
    f.emit({ connectionId: id, generation: 1, sequence: 0, reason: 'invalidated' })
    f.emit({ connectionId: lost, generation: 1, sequence: 0, reason: 'invalidated' })
    f.emit({ connectionId: gone, generation: 2, sequence: 0, reason: 'evicted', targets: [], truncated: true })
    expect(f.queryHints.indexChanged.mock.calls).toEqual([[{ connectionId: id, generation: 2, sequence: 4, reason: 'attached', databases: ['Sales'] }]])
    for (const fn of [f.completion.forgetHydrated, f.completion.indexInvalidated, f.sqlLanguage.indexInvalidated, f.search.rebuildInvalidated]) expect(fn).not.toHaveBeenCalled()
    f.subscription.dispose()
    expect(f.listening()).toBe(false)
  })
})

describe('Clear Saved Search Indexes asks first', () => {
  it('says what Clear costs, with Cancel as the default and as Escape', () => {
    expect(clearSavedIndexesPrompt).toMatchObject({
      type: 'warning', title: 'Clear Saved Search Indexes', message: 'Clear the saved search indexes?',
      detail: 'Saved indexes are deleted. Indexes in memory are rebuilt from the server, as on a first connect; a large BigQuery project makes many calls.',
      buttons: ['Clear', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true
    })
  })
  it('clears only after the user confirms, and passes a backend failure on', async () => {
    const clear = vi.fn(async () => ({ files: 2, bytes: 10, kept: 0 }))
    expect(await clearSavedIndexes({ confirm: async () => false, clear })).toBeNull()
    expect(clear).not.toHaveBeenCalled()
    expect(await clearSavedIndexes({ confirm: async () => true, clear })).toEqual({ files: 2, bytes: 10, kept: 0 })
    expect(clear).toHaveBeenCalledTimes(1)
    await expect(clearSavedIndexes({ confirm: async () => true, clear: async () => { throw new BackendError('BACKEND_UNAVAILABLE', 'The SQL backend is restarting.') } })).rejects.toMatchObject({ code: 'BACKEND_UNAVAILABLE' })
    const main = readFileSync('src/main/index.ts', 'utf8')
    expect(main).toContain("confirm: async () => (await pageDialog((window, signal) => dialog.showMessageBox(window, { ...clearSavedIndexesPrompt, buttons: [...clearSavedIndexesPrompt.buttons], signal }), { response: 1, checkboxChecked: false }, true)).response === 0,")
  })
  it('says nothing in the workbench when the user cancels', async () => {
    const commands = new CommandService(), notifications = new NotificationService()
    const api = { writeClipboardText: vi.fn<VariaApi['writeClipboardText']>(), clearSavedSearchIndexes: vi.fn<VariaApi['clearSavedSearchIndexes']>(async () => ({ ok: true, value: null })) }
    const contribution = searchContribution({ commands, notifications } as never, api)
    expect(await commands.execute('explorer.clearSavedIndexes', undefined, 'palette')).toBe(true)
    expect(api.clearSavedSearchIndexes).toHaveBeenCalledTimes(1)
    expect(commands.getSnapshot().error).toBeFalsy()
    expect(notifications.getSnapshot().visible).toEqual([])
    contribution.dispose()
    notifications.dispose()
  })
})
