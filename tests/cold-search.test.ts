import { describe, expect, it, vi } from 'vitest'
import { methodPolicies } from '../src/shared/ipc/methods'
import { objectSearchLimits, objectSearchSurfaceSchema, type ObjectSearchHit, type ObjectSearchMoreResult, type ObjectSearchResult } from '../src/shared/explorer/search'
import { requestSchemas } from '../src/main/validation'
import { cancellableRequests } from '../src/main/backend/renderer-requests'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { ObjectSearchService, applyColdBatch, mergeOnDiskKind, quickSearchId, explorerSearchId, searchSurfaceOf, serverGroups, serverHitKey } from '../src/renderer/src/search/ObjectSearchService'
import { allServersSummary, changedDatabaseSummary, onDiskNote } from '../src/renderer/src/search/SearchPanel'
import { applyScrollAnchor, captureScrollAnchor, computeScrollAnchorDelta } from '../src/renderer/src/search/scroll-anchor'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import type { SettingKey, SettingValue } from '../src/shared/settings/catalog'

const connA = '11111111-1111-4111-8111-111111111111'
const connB = '22222222-2222-4222-8222-222222222222'
const searchId1 = '33333333-3333-4333-8333-333333333333'
const searchId2 = '44444444-4444-4444-8444-444444444444'

const readyIndex = { state: 'ready' as const, databases: 2, indexed: 2, objects: 10, modules: 4, cut: 0, skipped: [], definitions: true }

function makeHit(name: string, opts: Partial<ObjectSearchHit> = {}): ObjectSearchHit {
  return {
    object: { kind: 'procedure', database: 'SalesDb', schema: 'dbo', name },
    folder: 'storedProcedures',
    label: `dbo.${name}`,
    ...opts
  }
}

function makeConnection(id: string, displayName: string): LiveConnection {
  return {
    id,
    server: displayName,
    displayName,
    state: 'connected',
    database: 'master',
    options: { provider: 'sqlserver', server: displayName, database: 'master', authMode: 'sql', encrypt: true, trustServerCertificate: true }
  } as unknown as LiveConnection
}

class FakeConnections extends SnapshotStore<readonly LiveConnection[]> {
  constructor(initial: readonly LiveConnection[]) { super(initial) }
  get(id: string) { return this.getSnapshot().find(c => c.id === id) }
  set(next: readonly LiveConnection[]) { this.publish(next) }
}

function createHarness(initialConnections: readonly LiveConnection[]) {
  const connections = new FakeConnections(initialConnections)
  const docs = new Map<string, { id: string; connectionId?: string; targetId?: string }>()
  let docSeq = 0
  let idSeq = 0
  const searchCalls: Record<string, unknown>[] = []
  const moreCalls: { connectionId: string; searchId: string }[] = []
  const closeCalls: { connectionId: string; searchId: string }[] = []

  const searchHandlers = new Map<string, () => Promise<{ ok: true; value: ObjectSearchResult }>>()
  const moreQueues = new Map<string, Array<() => Promise<{ ok: true; value: ObjectSearchMoreResult }>>>()

  const api = {
    explorerIndex: vi.fn().mockResolvedValue({ ok: true, value: { status: readyIndex, elapsedMs: 1 } }),
    explorerSearch: vi.fn(async (params: Record<string, unknown>) => {
      searchCalls.push(params)
      const handler = searchHandlers.get(String(params.connectionId))
      if (handler) return handler()
      return { ok: true as const, value: { hits: [], total: 0, partial: false, elapsedMs: 1, index: readyIndex } }
    }),
    explorerSearchMore: vi.fn(async (params: { connectionId: string; searchId: string }) => {
      moreCalls.push(params)
      const queue = moreQueues.get(params.searchId)
      const next = queue?.shift()
      if (next) return next()
      return { ok: true as const, value: { hits: [], patches: [], totalAdded: 0, done: true, partial: false, unitsDone: 1, unitsTotal: 1, elapsedMs: 5 } }
    }),
    explorerSearchClose: vi.fn(async (params: { connectionId: string; searchId: string }) => {
      closeCalls.push(params)
      return { ok: true as const, value: { closed: true } }
    }),
    explorerCancel: vi.fn().mockResolvedValue({ ok: true, value: { cancelled: 0 } }),
    onExplorerIndexProgress: () => () => {}
  }

  const documents = {
    openCustom: (_kind: string, _title: string, connectionId?: string) => {
      const id = `doc-${++docSeq}`
      const doc = { id, connectionId }
      docs.set(id, doc)
      return doc as never
    },
    registerProvider: () => ({ dispose: () => {} }),
    get: (id: string) => docs.get(id) as never,
    activate: () => {},
    getSnapshot: () => ({ documents: [...docs.values()], activeId: undefined }) as never,
    update: (id: string, patch: { connectionId?: string; targetId?: string }) => {
      const prev = docs.get(id)
      if (prev) docs.set(id, { ...prev, ...patch })
    }
  }

  const settings = {
    get: <K extends SettingKey>(key: K): SettingValue<K> => (key === 'objectExplorer.search.indexOnConnect' ? false : true) as SettingValue<K>
  }

  const service = new ObjectSearchService({
    api: api as never,
    documents: documents as never,
    connections: connections as never,
    settings,
    newId: () => `req-${++idSeq}`
  })

  return { service, connections, api, searchCalls, moreCalls, closeCalls, searchHandlers, moreQueues }
}

describe('Lane T-5 cold search IPC & routing', () => {
  it('pins explorer.search.more and explorer.search.close lanes, deadlines, providers, and cancellable exclusions', () => {
    expect(methodPolicies['explorer.search.more']).toMatchObject({ kind: 'unary', lane: 'explorer', deadlineMs: objectSearchLimits.coldMoreDeadlineMs, providers: ['sqlserver', 'bigquery'] })
    expect(methodPolicies['explorer.search.close']).toMatchObject({ kind: 'unary', lane: 'control', providers: ['sqlserver', 'bigquery'] })
    const channels = { explorer: 'explorer', scripting: 'scripting', actions: 'actions', ssis: 'ssis', activity: 'activity', connections: 'connections' }
    expect(cancellableRequests('explorer.search', channels)).toBe('explorer')
    expect(cancellableRequests('explorer.search.more', channels)).toBeUndefined()
    expect(cancellableRequests('explorer.search.close', channels)).toBeUndefined()
  })

  it('validates surface parameter strictly (<= 48 chars) and explorer.search.more/close schemas', () => {
    expect(objectSearchSurfaceSchema.safeParse('quick').success).toBe(true)
    expect(objectSearchSurfaceSchema.safeParse('explorer').success).toBe(true)
    expect(objectSearchSurfaceSchema.safeParse('tab:abc-123').success).toBe(true)
    expect(objectSearchSurfaceSchema.safeParse(`tab:${'x'.repeat(44)}`).success).toBe(true)
    expect(objectSearchSurfaceSchema.safeParse(`tab:${'x'.repeat(45)}`).success).toBe(false)
    expect(objectSearchSurfaceSchema.safeParse('tab:').success).toBe(false)
    expect(objectSearchSurfaceSchema.safeParse('other').success).toBe(false)
    expect(objectSearchSurfaceSchema.safeParse('').success).toBe(false)

    expect(requestSchemas['explorer.search.more'].safeParse({ connectionId: connA, searchId: searchId1 }).success).toBe(true)
    expect(requestSchemas['explorer.search.more'].safeParse({ connectionId: connA, searchId: 'bad' }).success).toBe(false)
    expect(requestSchemas['explorer.search.more'].safeParse({ connectionId: connA, searchId: searchId1, extra: 1 }).success).toBe(false)

    expect(requestSchemas['explorer.search.close'].safeParse({ connectionId: connA, searchId: searchId1 }).success).toBe(true)
    expect(requestSchemas['explorer.search.close'].safeParse({ connectionId: 'bad', searchId: searchId1 }).success).toBe(false)
  })

  it('maps document ids to <= 48 char surface tags', () => {
    expect(searchSurfaceOf(quickSearchId)).toBe('quick')
    expect(searchSurfaceOf(explorerSearchId)).toBe('explorer')
    expect(searchSurfaceOf('tab-1')).toBe('tab:tab-1')
    expect(searchSurfaceOf('a'.repeat(100)).length).toBe(48)
  })
})

describe('Lane T-5 cold batch application, patches, exact matches, and scroll anchoring', () => {
  it('patches hot rows in place by (unit, stamp, entry) without adding to total and drops unmatched patches', () => {
    const hotHit = makeHit('GetInvoice', { patchKey: { unit: 'SalesDb', stamp: 7, entry: 3 } })
    const initial: ObjectSearchResult = { hits: [hotHit], total: 1, partial: false, elapsedMs: 4, index: readyIndex }
    const batch: ObjectSearchMoreResult = {
      hits: [makeHit('RebuildLedger')],
      patches: [
        { key: { unit: 'SalesDb', stamp: 7, entry: 3 }, definition: { line: 12, column: 1, preview: 'SELECT Invoice', range: [7, 7], before: false, after: false, matches: 1, cut: false } },
        // Replaced read (stamp 8 != 7) and unsent row (entry 99) must be silently dropped!
        { key: { unit: 'SalesDb', stamp: 8, entry: 3 }, definition: { line: 1, column: 1, preview: 'stale', range: [0, 5], before: false, after: false, matches: 1, cut: false } },
        { key: { unit: 'SalesDb', stamp: 7, entry: 99 }, definition: { line: 2, column: 1, preview: 'unsent', range: [0, 6], before: false, after: false, matches: 1, cut: false } }
      ],
      totalAdded: 1,
      done: true,
      partial: false,
      unitsDone: 2,
      unitsTotal: 2,
      elapsedMs: 18
    }

    const applied = applyColdBatch(initial, 1, batch, connA, false)
    expect(applied.result.total).toBe(2) // 1 hot + 1 cold (patch never adds to total!)
    expect(applied.result.hits).toHaveLength(2)
    expect(applied.result.hits[0]!.definition?.preview).toBe('SELECT Invoice')
    expect(applied.result.hits[1]!.object.name).toBe('RebuildLedger')
    expect(applied.coldStart).toBe(1)
  })

  it('applies patches to cold rows emitted in the same batch', () => {
    const initial: ObjectSearchResult = { hits: [], total: 0, partial: false, elapsedMs: 1, index: readyIndex }
    const batch: ObjectSearchMoreResult = {
      hits: [makeHit('StubOnlyProc', { patchKey: { unit: 'StubDb', stamp: 4, entry: 1 } })],
      patches: [
        { key: { unit: 'StubDb', stamp: 4, entry: 1 }, definition: { line: 9, column: 1, preview: 'SELECT StubNeedle', range: [7, 10], before: false, after: false, matches: 1, cut: false } }
      ],
      totalAdded: 1,
      done: true,
      partial: false,
      unitsDone: 1,
      unitsTotal: 1,
      elapsedMs: 6
    }

    const applied = applyColdBatch(initial, 0, batch, connA, false)
    expect(applied.result.hits).toHaveLength(1)
    expect(applied.result.hits[0]!.definition?.preview).toBe('SELECT StubNeedle')
  })

  it('patches hits accurately via O(H) Map lookup even with colons in unit names and large batches', () => {
    const unitA = 'proj:db:1', unitB = 'proj:db:2'
    const existingHits = [
      makeHit('ProcA', { patchKey: { unit: unitA, stamp: 10, entry: 1 } }),
      makeHit('ProcB', { patchKey: { unit: unitB, stamp: 10, entry: 1 } }),
      makeHit('ProcNoPatch')
    ]
    const initial: ObjectSearchResult = { hits: existingHits, total: 3, partial: false, elapsedMs: 2, index: readyIndex }
    const batch: ObjectSearchMoreResult = {
      hits: [],
      patches: [
        { key: { unit: unitB, stamp: 10, entry: 1 }, definition: { line: 4, column: 1, preview: 'MATCH B', range: [0, 7], before: false, after: false, matches: 1, cut: false } },
        { key: { unit: unitA, stamp: 10, entry: 1 }, definition: { line: 2, column: 1, preview: 'MATCH A', range: [0, 7], before: false, after: false, matches: 1, cut: false } },
        { key: { unit: 'proj:db:1', stamp: 10, entry: 99 }, definition: { line: 9, column: 1, preview: 'MISS', range: [0, 4], before: false, after: false, matches: 1, cut: false } }
      ],
      totalAdded: 0,
      done: true,
      partial: false,
      unitsDone: 2,
      unitsTotal: 2,
      elapsedMs: 5
    }
    const applied = applyColdBatch(initial, 3, batch, connA, true)
    expect(applied.result.hits[0]!.definition?.preview).toBe('MATCH A')
    expect(applied.result.hits[1]!.definition?.preview).toBe('MATCH B')
    expect(applied.result.hits[2]!.definition).toBeUndefined()
  })

  it('promotes exact cold match to top before interaction, and lands at top of On disk with status link after interaction', () => {
    const hotHit = makeHit('InvoiceHelper')
    const initial: ObjectSearchResult = { hits: [hotHit], total: 1, partial: false, elapsedMs: 2, index: readyIndex }
    const batch: ObjectSearchMoreResult = {
      hits: [makeHit('InvoiceBody'), makeHit('Invoice', { exact: true })],
      patches: [],
      totalAdded: 2,
      done: true,
      partial: false,
      unitsDone: 1,
      unitsTotal: 1,
      elapsedMs: 10
    }

    const before = applyColdBatch(initial, 1, batch, connA, false)
    expect(before.result.hits.map(h => h.object.name)).toEqual(['Invoice', 'InvoiceHelper', 'InvoiceBody'])
    expect(before.coldStart).toBe(2)
    expect(before.exactOnDisk).toBeUndefined()

    const after = applyColdBatch(initial, 1, batch, connA, true)
    expect(after.result.hits.map(h => h.object.name)).toEqual(['InvoiceHelper', 'Invoice', 'InvoiceBody'])
    expect(after.coldStart).toBe(1)
    expect(after.exactOnDisk).toEqual({ connectionId: connA, key: serverHitKey(connA, makeHit('Invoice')), label: 'dbo.Invoice' })
  })

  it('computes scroll anchor delta accurately and skips sticky group headers when anchoring', () => {
    expect(computeScrollAnchorDelta(120, 192)).toBe(72)
    expect(computeScrollAnchorDelta(120, 120.2)).toBe(0)
    expect(computeScrollAnchorDelta(120, 96)).toBe(-24)

    // Mock DOM with a sticky group header pinned at container top (0..24) and a leaf row below it (24..48).
    let rowTop = 24
    const makeEl = (key: string, sticky: boolean, getTop: () => number, height = 24) => ({
      dataset: { anchorKey: key },
      style: { position: sticky ? 'sticky' : '' },
      getBoundingClientRect: () => ({ top: getTop(), bottom: getTop() + height })
    })
    const stickyHead = makeEl('group:srvB', true, () => 0)
    const leafRow = makeEl('row:srvB:hit1', false, () => rowTop)
    const container = {
      scrollTop: 400,
      clientTop: 0,
      ownerDocument: { defaultView: { getComputedStyle: (el: { style: { position: string } }) => ({ position: el.style.position }) } },
      getBoundingClientRect: () => ({ top: 0 }),
      querySelectorAll: () => [stickyHead, leafRow]
    } as unknown as HTMLElement

    const anchor = captureScrollAnchor(container)
    expect(anchor).toEqual({ key: 'row:srvB:hit1', offset: 24 })

    // Simulate Server A's On disk subgroup growing by +240 px above the viewport (shifting leafRow from 24 to 264 while stickyHead stays at 0).
    rowTop = 264
    const delta = applyScrollAnchor(container, anchor)
    expect(delta).toBe(240)
    expect(container.scrollTop).toBe(640)
  })

  it('formats D15 on-disk notes and merges onDisk kinds by priority', () => {
    expect(onDiskNote('definitions')).toBe('Some definitions are on disk. Search Objects searches them.')
    expect(onDiskNote('columns')).toBe('Some columns are on disk. Search Objects searches them.')
    expect(onDiskNote('objects')).toBe('Some objects are on disk. Search Objects searches them.')
    expect(mergeOnDiskKind(['definitions', 'columns'])).toBe('columns')
    expect(mergeOnDiskKind(['definitions', 'objects', 'columns'])).toBe('objects')
    expect(mergeOnDiskKind([undefined, undefined])).toBeUndefined()
  })
})

describe('Lane T-5 ObjectSearchService cold streaming & lifecycle', () => {
  it('keeps a repeated change distinct from a deadline without retrying an unchanged mark', async () => {
    const h = createHarness([makeConnection(connA, 'Sales')])
    h.service.build(connA)
    await vi.waitFor(() => expect(h.service.getSnapshot().indexes[connA]?.status).toBeDefined())
    h.api.explorerIndex.mockClear()
    h.searchHandlers.set(connA, async () => ({ ok: true, value: {
      hits: [], total: 0, partial: false, elapsedMs: 1, index: readyIndex,
      cold: { searchId: searchId1, unitsDone: 0, unitsTotal: 2, done: false }
    } }))
    const changed = async () => ({ ok: true as const, value: {
      hits: [], patches: [], totalAdded: 0, done: true, partial: false, unitsDone: 2, unitsTotal: 2,
      elapsedMs: 2, changedDatabases: 2, staleMark: 8
    } })
    h.moreQueues.set(searchId1, [changed, changed])
    try {
      const id = h.service.open(connA, 'Orders')!
      await vi.waitFor(() => expect(h.moreCalls).toHaveLength(2))
      expect(h.api.explorerIndex).toHaveBeenCalledTimes(1)
      const { documents, indexes } = h.service.getSnapshot()
      expect(documents[id]?.result).toMatchObject({ changedDatabases: 2, partial: false })
      expect(changedDatabaseSummary(2, indexes[connA])).toContain('refresh the index')
      expect(changedDatabaseSummary(2, { ...indexes[connA]!, requestId: 'running' })).toContain('2 databases changed · reading them again')
    } finally {
      h.service.dispose()
    }
  })

  it('checks the older connection once when a saved database changes and reruns only its search', async () => {
    const h = createHarness([makeConnection(connA, 'Sales'), makeConnection(connB, 'Master')])
    h.service.build(connA)
    h.service.build(connB)
    await vi.waitFor(() => expect(h.service.getSnapshot().indexes[connB]?.status?.state).toBe('ready'))
    h.api.explorerIndex.mockClear()
    let finish!: () => void
    h.api.explorerIndex.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: { status: readyIndex, elapsedMs: 2 } })
    }))
    const updated = { hits: [makeHit('Invoice'), makeHit('InvoiceId')], total: 2, partial: false, elapsedMs: 2, index: readyIndex }
    h.searchHandlers.set(connA, async () => ({ ok: true, value: updated }))
    h.searchHandlers.set(connB, async () => ({ ok: true, value: {
      ...updated, hits: [makeHit('Invoice')], total: 1,
      cold: { searchId: searchId1, unitsDone: 0, unitsTotal: 1, done: false }
    } }))
    h.moreQueues.set(searchId1, [async () => ({ ok: true, value: {
      hits: [], patches: [], totalAdded: 0, done: true, partial: false, unitsDone: 1, unitsTotal: 1,
      elapsedMs: 5, changedDatabases: 1, staleMark: 7
    } })])
    try {
      const id = h.service.open(undefined, 'Invoice', true)!
      await vi.waitFor(() => expect(h.api.explorerIndex).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId: connB, stale: true })))
      const { documents, indexes } = h.service.getSnapshot()
      const summary = allServersSummary(documents[id]!, indexes)
      expect(summary).toContain('1 database changed')
      expect(summary).toContain('reading it again')
      expect(summary).not.toContain('narrow')
      h.searchHandlers.set(connB, async () => ({ ok: true, value: updated }))
      finish()
      await vi.waitFor(() => expect(h.service.getSnapshot().documents[id]?.result?.total).toBe(4))
      expect(h.searchCalls.filter(call => call.connectionId === connA)).toHaveLength(1)
      expect(h.searchCalls.filter(call => call.connectionId === connB)).toHaveLength(2)
      expect(h.service.getSnapshot().documents[id]?.result?.changedDatabases).toBeUndefined()
    } finally {
      h.service.dispose()
    }
  })

  it('streams cold batches sequentially, preserves selection by serverHitKey, and jumps to exactOnDisk link', async () => {
    const h = createHarness([makeConnection(connA, 'SQL-1')])
    let releaseSecond!: () => void
    const secondReady = new Promise<void>(resolve => { releaseSecond = resolve })

    h.searchHandlers.set(connA, async () => ({
      ok: true,
      value: {
        hits: [makeHit('InvoiceHelper', { patchKey: { unit: 'SalesDb', stamp: 1, entry: 2 } })],
        total: 1,
        partial: false,
        elapsedMs: 3,
        index: readyIndex,
        cold: { searchId: searchId1, unitsDone: 0, unitsTotal: 2, done: false }
      }
    }))
    h.moreQueues.set(searchId1, [
      async () => ({
        ok: true,
        value: {
          hits: [makeHit('ColdBody')],
          patches: [{ key: { unit: 'SalesDb', stamp: 1, entry: 2 }, definition: { line: 4, column: 1, preview: 'Invoice match', range: [0, 7], before: false, after: false, matches: 1, cut: false } }],
          totalAdded: 1,
          done: false,
          partial: false,
          unitsDone: 1,
          unitsTotal: 2,
          elapsedMs: 12
        }
      }),
      async () => {
        await secondReady
        return {
          ok: true,
          value: {
            hits: [makeHit('Invoice', { exact: true })],
            patches: [],
            totalAdded: 1,
            done: true,
            partial: false,
            unitsDone: 2,
            unitsTotal: 2,
            elapsedMs: 25
          }
        }
      }
    ])

    const tabId = h.service.open(connA, 'Invoice')!
    await vi.waitFor(() => expect(h.service.getSnapshot().documents[tabId]?.result?.hits.length).toBe(2))
    expect(h.searchCalls[0]?.surface).toBe(`tab:${tabId}`)
    expect(h.service.getSnapshot().documents[tabId]?.coldScanning).toBe(true)
    expect(h.service.getSnapshot().documents[tabId]?.result?.hits[0]?.definition?.preview).toBe('Invoice match')

    // User interacts by selecting ColdBody (index 1).
    h.service.pick(tabId, 1)
    expect(h.service.getSnapshot().documents[tabId]?.interacted).toBe(true)

    // Exact match arrives AFTER interaction: lands at top of On disk (index 1), shifting ColdBody to index 2; selection MUST follow ColdBody!
    releaseSecond()
    await vi.waitFor(() => expect(h.service.getSnapshot().documents[tabId]?.coldScanning).toBe(false))
    const doc = h.service.getSnapshot().documents[tabId]!
    expect(doc.result?.hits.map(hit => hit.object.name)).toEqual(['InvoiceHelper', 'Invoice', 'ColdBody'])
    expect(doc.current).toBe(2) // followed ColdBody by serverHitKey!
    expect(doc.exactOnDisk?.label).toBe('dbo.Invoice')

    // Clicking the Exact match on disk status link selects index 1 and bumps jumpSeq even on re-click.
    h.service.jumpToHitKey(tabId, doc.exactOnDisk!.key)
    const afterJump1 = h.service.getSnapshot().documents[tabId]!
    expect(afterJump1.current).toBe(1)
    expect(afterJump1.jumpSeq).toBe(1)
    h.service.jumpToHitKey(tabId, doc.exactOnDisk!.key)
    expect(h.service.getSnapshot().documents[tabId]?.jumpSeq).toBe(2)
    h.service.dispose()
  })

  it('closes live cold scans on tab close, Stop, invalidated, and disconnect', async () => {
    const h = createHarness([makeConnection(connA, 'SQL-1')])
    const neverResolve = () => new Promise<{ ok: true; value: ObjectSearchMoreResult }>(() => {})
    h.searchHandlers.set(connA, async () => ({
      ok: true,
      value: { hits: [], total: 0, partial: false, elapsedMs: 1, index: readyIndex, cold: { searchId: searchId1, unitsDone: 0, unitsTotal: 3, done: false } }
    }))

    // 1. Tab close calls explorer.search.close.
    h.moreQueues.set(searchId1, [neverResolve])
    const tab1 = h.service.open(connA, 'foo')!
    await vi.waitFor(() => expect(h.moreCalls.length).toBe(1))
    h.service.closed(tab1)
    expect(h.closeCalls).toEqual([{ connectionId: connA, searchId: searchId1 }])

    // 2. Stop calls explorer.search.close and marks partial while keeping hits.
    h.closeCalls.length = 0
    h.moreQueues.set(searchId1, [neverResolve])
    const tab2 = h.service.open(connA, 'bar')!
    await vi.waitFor(() => expect(h.service.getSnapshot().documents[tab2]?.coldScanning).toBe(true))
    h.service.stopColdSearch(tab2)
    expect(h.closeCalls).toEqual([{ connectionId: connA, searchId: searchId1 }])
    expect(h.service.getSnapshot().documents[tab2]?.coldScanning).toBe(false)
    expect(h.service.getSnapshot().documents[tab2]?.result?.partial).toBe(true)

    // 3. invalidated (rebuildInvalidated) closes live cold scans even when no rebuild starts.
    h.closeCalls.length = 0
    h.moreQueues.set(searchId1, [neverResolve])
    h.service.setQuery(tab2, { text: 'baz' })
    await h.service.search(tab2)
    await vi.waitFor(() => expect(h.service.getSnapshot().documents[tab2]?.coldScanning).toBe(true))
    expect(h.service.rebuildInvalidated(connA)).toBe(false)
    expect(h.closeCalls).toEqual([{ connectionId: connA, searchId: searchId1 }])
    expect(h.service.getSnapshot().documents[tab2]?.coldScanning).toBe(false)

    // 4. Disconnect closes live cold scans.
    h.closeCalls.length = 0
    h.moreQueues.set(searchId1, [neverResolve])
    await h.service.search(tab2)
    await vi.waitFor(() => expect(h.service.getSnapshot().documents[tab2]?.coldScanning).toBe(true))
    h.connections.set([])
    expect(h.closeCalls).toEqual([{ connectionId: connA, searchId: searchId1 }])
    h.service.dispose()
  })

  it('streams per-server On disk subgroups under All servers and widens open() to take the full query (D15)', async () => {
    const h = createHarness([makeConnection(connA, 'SQL-A'), makeConnection(connB, 'SQL-B')])
    h.searchHandlers.set(connA, async () => ({
      ok: true,
      value: { hits: [makeHit('HotA')], total: 1, partial: false, elapsedMs: 2, index: readyIndex, cold: { searchId: searchId1, unitsDone: 0, unitsTotal: 1, done: false } }
    }))
    h.searchHandlers.set(connB, async () => ({
      ok: true,
      value: { hits: [makeHit('HotB')], total: 1, partial: false, elapsedMs: 3, index: readyIndex, cold: { searchId: searchId2, unitsDone: 0, unitsTotal: 1, done: false } }
    }))
    h.moreQueues.set(searchId1, [async () => ({
      ok: true,
      value: { hits: [makeHit('ColdA')], patches: [], totalAdded: 1, done: true, partial: false, unitsDone: 1, unitsTotal: 1, elapsedMs: 9 }
    })])
    h.moreQueues.set(searchId2, [async () => ({
      ok: true,
      value: { hits: [makeHit('ColdB')], patches: [], totalAdded: 1, done: true, partial: false, unitsDone: 1, unitsTotal: 1, elapsedMs: 11 }
    })])

    const tabId = h.service.open(undefined, 'needle', true, undefined, false, {
      scope: 'definitions', types: ['procedures', 'views'], caseSensitive: true, wholeWord: true, regex: true
    })!
    const initial = h.service.getSnapshot().documents[tabId]!
    expect(initial.scope).toBe('definitions')
    expect(initial.types).toEqual(['procedures', 'views'])
    expect(initial.caseSensitive).toBe(true)
    expect(initial.wholeWord).toBe(true)
    expect(initial.regex).toBe(true)

    await vi.waitFor(() => {
      const doc = h.service.getSnapshot().documents[tabId]
      expect(doc?.coldScanning).toBe(false)
      expect(doc?.result?.total).toBe(4)
    })
    const groups = serverGroups(h.service.getSnapshot().documents[tabId]!)
    expect(groups).toHaveLength(2)
    expect(groups[0]!.coldStart).toBe(1)
    expect(groups[0]!.hits.map(hit => hit.object.name)).toEqual(['HotA', 'ColdA'])
    expect(groups[1]!.coldStart).toBe(1)
    expect(groups[1]!.hits.map(hit => hit.object.name)).toEqual(['HotB', 'ColdB'])
    h.service.dispose()
  })

  it('keeps untouched server cold scan alive on partial All servers refresh and never resurrects stopped cold scans via fanout land', async () => {
    const h = createHarness([makeConnection(connA, 'SQL-A')])
    let releaseColdA!: () => void
    const coldAReady = new Promise<void>(resolve => { releaseColdA = resolve })

    h.searchHandlers.set(connA, async () => ({
      ok: true,
      value: { hits: [makeHit('HotA')], total: 1, partial: false, elapsedMs: 2, index: readyIndex, cold: { searchId: searchId1, unitsDone: 0, unitsTotal: 1, done: false } }
    }))
    h.moreQueues.set(searchId1, [async () => {
      await coldAReady
      return { ok: true, value: { hits: [makeHit('ColdA')], patches: [], totalAdded: 1, done: true, partial: false, unitsDone: 1, unitsTotal: 1, elapsedMs: 10 } }
    }])

    const tabId = h.service.open(undefined, 'needle', true)!
    await vi.waitFor(() => expect(h.moreCalls.length).toBe(1))

    // Server B connects while Server A's cold scan is still streaming: partial refresh only asks B!
    let resolveSearchB!: (res: { ok: true; value: ObjectSearchResult }) => void
    h.searchHandlers.set(connB, () => new Promise(resolve => { resolveSearchB = resolve }))
    h.connections.set([makeConnection(connA, 'SQL-A'), makeConnection(connB, 'SQL-B')])
    await vi.waitFor(() => expect(h.searchCalls.filter(c => c.connectionId === connB).length).toBe(1))

    // Release A's cold batch while B is still pending: A's cold scan MUST finish and NOT be dropped by B's token!
    releaseColdA()
    await vi.waitFor(() => {
      const groupA = serverGroups(h.service.getSnapshot().documents[tabId]!).find(g => g.connectionId === connA)
      expect(groupA?.coldScanning).toBe(false)
      expect(groupA?.hits.map(hit => hit.object.name)).toEqual(['HotA', 'ColdA'])
    })
    expect(h.closeCalls).toEqual([])

    // Now Stop while B is still pending, then let B land with a cold state: B's cold scan must close immediately and NOT resurrect coldScanning!
    h.service.stopColdSearch(tabId)
    resolveSearchB({
      ok: true,
      value: { hits: [makeHit('HotB')], total: 1, partial: false, elapsedMs: 4, index: readyIndex, cold: { searchId: searchId2, unitsDone: 0, unitsTotal: 2, done: false } }
    })
    await vi.waitFor(() => expect(serverGroups(h.service.getSnapshot().documents[tabId]!).find(g => g.connectionId === connB)?.pending).toBeFalsy())
    expect(h.service.getSnapshot().documents[tabId]?.coldScanning).toBe(false)
    expect(h.closeCalls).toEqual([{ connectionId: connB, searchId: searchId2 }])
    h.service.dispose()
  })

  it('closes cold search handles returned on discarded in-flight explorer.search responses', async () => {
    const h = createHarness([makeConnection(connA, 'SQL-A')])
    let resolveFirst!: (res: { ok: true; value: ObjectSearchResult }) => void
    let callCount = 0
    h.searchHandlers.set(connA, () => {
      callCount++
      if (callCount === 1) return new Promise(resolve => { resolveFirst = resolve })
      return Promise.resolve({ ok: true, value: { hits: [makeHit('Second')], total: 1, partial: false, elapsedMs: 1, index: readyIndex } })
    })

    const tabId = h.service.open(connA, 'first')!
    await vi.waitFor(() => expect(callCount).toBe(1))
    // Supersede the first search before its hot response arrives.
    h.service.setQuery(tabId, { text: 'second' })
    await h.service.search(tabId)

    // First hot response arrives late with a live cold searchId: MUST immediately close it on the backend!
    resolveFirst({
      ok: true,
      value: { hits: [], total: 0, partial: false, elapsedMs: 2, index: readyIndex, cold: { searchId: searchId1, unitsDone: 0, unitsTotal: 2, done: false } }
    })
    await vi.waitFor(() => expect(h.closeCalls).toEqual([{ connectionId: connA, searchId: searchId1 }]))
    h.service.dispose()
  })

  it('clears stale per-server coldScanning on full All servers re-search and disconnect, and preserves untouched exactOnDisk on partial refresh', async () => {
    const h = createHarness([makeConnection(connA, 'SQL-A')])
    let releaseColdA!: () => void
    const coldAReady = new Promise<void>(resolve => { releaseColdA = resolve })
    let callsA = 0
    h.searchHandlers.set(connA, () => {
      callsA++
      if (callsA === 1) {
        return Promise.resolve({
          ok: true as const,
          value: { hits: [makeHit('HotA')], total: 1, partial: false, elapsedMs: 1, index: readyIndex, cold: { searchId: searchId1, unitsDone: 0, unitsTotal: 2, done: false } }
        })
      }
      // Second full search stays in flight.
      return new Promise(() => {})
    })
    h.moreQueues.set(searchId1, [async () => {
      await coldAReady
      return { ok: true, value: { hits: [makeHit('Needle', { exact: true })], patches: [], totalAdded: 1, done: false, partial: false, unitsDone: 1, unitsTotal: 2, elapsedMs: 5 } }
    }, () => new Promise(() => {})])

    const tabId = h.service.open(undefined, 'Needle', true)!
    await vi.waitFor(() => expect(h.moreCalls.length).toBe(1))
    h.service.pick(tabId, 0)
    releaseColdA()
    await vi.waitFor(() => expect(h.service.getSnapshot().documents[tabId]?.exactOnDisk?.connectionId).toBe(connA))

    // Partial refresh when Server B connects must preserve Server A's exactOnDisk link.
    h.searchHandlers.set(connB, async () => ({
      ok: true,
      value: { hits: [makeHit('HotB')], total: 1, partial: false, elapsedMs: 1, index: readyIndex }
    }))
    h.connections.set([makeConnection(connA, 'SQL-A'), makeConnection(connB, 'SQL-B')])
    await vi.waitFor(() => expect(h.service.getSnapshot().documents[tabId]?.servers?.length).toBe(2))
    expect(h.service.getSnapshot().documents[tabId]?.exactOnDisk?.connectionId).toBe(connA)
    expect(h.service.getSnapshot().documents[tabId]?.servers?.[0]?.coldScanning).toBe(true)

    // Starting a new full All servers search must immediately clear coldScanning on every server while in flight.
    h.service.setQuery(tabId, { text: 'OtherQuery' })
    void h.service.search(tabId)
    const inFlight = h.service.getSnapshot().documents[tabId]!
    expect(inFlight.coldScanning).toBe(false)
    expect(inFlight.servers?.some(s => s.coldScanning)).toBe(false)

    // Disconnecting all servers while that search is in flight must never leave coldScanning stuck true.
    h.connections.set([])
    const disconnected = h.service.getSnapshot().documents[tabId]!
    expect(disconnected.coldScanning).toBe(false)
    expect(disconnected.servers?.some(s => s.coldScanning)).toBe(false)
    h.service.dispose()
  })
})
