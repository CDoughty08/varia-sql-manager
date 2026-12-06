// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import * as searchShared from '../src/shared/explorer/search'
import type { ObjectSearchHit } from '../src/shared/explorer/search'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { hitKey, serverHitKey, type ObjectSearchSnapshot } from '../src/renderer/src/search/ObjectSearchService'
import SearchPanel, { pageFromLogical, searchVirtualThreshold, sliceVirtualWindow } from '../src/renderer/src/search/SearchPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(clean => clean()); vi.restoreAllMocks() })

const sampleHits: readonly ObjectSearchHit[] = Array.from({ length: 5 }, (_, index) => ({
  object: { kind: 'table', database: 'AppData', schema: 'dbo', name: `Orders_${index}` },
  folder: 'tables',
  label: `dbo.Orders_${index}`,
  match: [4, 6] as const
}))

class FakeSearchStore extends SnapshotStore<ObjectSearchSnapshot> {
  pick = vi.fn()
  setQuery = vi.fn((id: string, patch: Record<string, unknown>) => {
    const current = this.getSnapshot()
    const doc = current.documents[id]
    if (!doc) return
    this.publish({ ...current, documents: { ...current.documents, [id]: { ...doc, ...patch } } })
  })
  markInteracted = vi.fn()
  listFocused = vi.fn()
  toggleGroup = vi.fn()
  setPaneSize = vi.fn()
  search = vi.fn(async () => {})
  build = vi.fn()
  open = vi.fn()
  step = vi.fn(async () => undefined)
  stopColdSearch = vi.fn()
  jumpToHitKey = vi.fn()
  update(next: ObjectSearchSnapshot) { this.publish(next) }
}

describe('SearchPanel render isolation and HitRow memoization', () => {
  it('skips re-rendering unchanged hit rows on keystrokes and index progress, and ignores unrelated tabs/servers', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const indexStatus = { state: 'ready' as const, objects: 50, modules: 5, databases: 1, indexed: 1, definitions: true, cut: 0, skipped: [] }
    const objectSearch = new FakeSearchStore({
      documents: {
        s1: {
          id: 's1', connectionId: 'c1', text: 'Orders', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false,
          asked: { text: 'Orders', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false },
          result: { hits: sampleHits, total: sampleHits.length, partial: false, elapsedMs: 3, index: indexStatus },
          current: 0
        },
        s2: {
          id: 's2', connectionId: 'c2', text: 'Other', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false
        }
      },
      indexes: {
        c1: { connectionId: 'c1', requestId: 'req-1', done: 1, total: 5, objects: 10, status: indexStatus },
        c2: { connectionId: 'c2', requestId: 'req-2', done: 1, total: 5, objects: 10, status: indexStatus }
      },
      paneFocus: 0
    })
    const connections = new SnapshotStore([
      { id: 'c1', server: 'srv-1', displayName: 'srv-1', database: 'master', options: { server: 'srv-1', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false },
      { id: 'c2', server: 'srv-2', displayName: 'srv-2', database: 'master', options: { server: 'srv-2', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false }
    ])
    const searchDetails = Object.assign(new SnapshotStore({ hidden: true, size: 0.35 }), { show: vi.fn(), setHidden: vi.fn(), setSize: vi.fn() })
    const workbench = {
      objectSearch,
      connections: Object.assign(connections, {
        get: (id: string) => connections.getSnapshot().find(item => item.id === id),
        live: () => connections.getSnapshot(),
        isLive: () => true
      }),
      explorer: {},
      commands: { execute: vi.fn(), reportError: vi.fn() },
      platform: 'win32',
      searchDetails,
      menuTargets: { register: vi.fn() }
    } as unknown as Workbench

    const labelSpy = vi.spyOn(searchShared, 'searchHitLabel')
    let panelRenders = 0
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(Profiler, {
          id: 'search-panel',
          onRender: () => { panelRenders++ },
          children: createElement(SearchPanel, { searchId: 's1', layout: 'tab' })
        })
      }))
    })
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    expect(host.querySelectorAll('[data-hit]')).toHaveLength(5)
    expect(labelSpy.mock.calls.length).toBeGreaterThanOrEqual(5)
    labelSpy.mockClear()
    const rendersAfterMount = panelRenders

    // 1. Typing in s1 updates the input without re-rendering any unchanged SearchHitRow.
    await act(async () => { objectSearch.setQuery('s1', { text: 'Orders_1' }) })
    expect(panelRenders).toBeGreaterThan(rendersAfterMount)
    expect(labelSpy).toHaveBeenCalledTimes(0)

    // 2. Index progress tick on c1 updates the index line without re-rendering any unchanged SearchHitRow.
    const rendersBeforeProgress = panelRenders
    await act(async () => {
      const snap = objectSearch.getSnapshot()
      objectSearch.update({ ...snap, indexes: { ...snap.indexes, c1: { ...snap.indexes.c1, done: 3, objects: 30 } } })
    })
    expect(panelRenders).toBeGreaterThan(rendersBeforeProgress)
    expect(labelSpy).toHaveBeenCalledTimes(0)

    // 3. Unrelated search tab edit (s2) and unrelated server index tick (c2) do not re-render SearchPanel at all.
    const rendersBeforeUnrelated = panelRenders
    await act(async () => { objectSearch.setQuery('s2', { text: 'Different' }) })
    await act(async () => {
      const snap = objectSearch.getSnapshot()
      objectSearch.update({ ...snap, indexes: { ...snap.indexes, c2: { ...snap.indexes.c2, done: 4, objects: 40 } } })
    })
    expect(panelRenders).toBe(rendersBeforeUnrelated)
    expect(labelSpy).toHaveBeenCalledTimes(0)
  })

  it('H37: precomputed searchKindBadge and delimiter hitKey/serverHitKey match all kinds and distinguish edge cases without JSON.stringify', () => {
    for (const kind of [...searchShared.searchKinds, ...searchShared.bigQuerySearchKinds]) {
      const badge = searchShared.searchKindBadge(kind)
      expect(badge).not.toBe(searchShared.unknownKindBadge)
      expect(badge.letters.length).toBeGreaterThan(0)
      // Precomputed Map returns the exact same frozen reference on repeated lookups.
      expect(searchShared.searchKindBadge(kind)).toBe(badge)
    }
    expect(searchShared.searchKindBadge('bqTable:snapshot')).toBe(searchShared.unknownKindBadge)
    expect(searchShared.searchKindBadge('unknownKind')).toBe(searchShared.unknownKindBadge)

    const a: ObjectSearchHit = { object: { kind: 'column', database: 'App', schema: 'dbo', name: 'Id', parent: { kind: 'table', schema: 'dbo', name: 'Orders' } }, folder: 'columns', label: 'dbo.Orders.Id' }
    const b: ObjectSearchHit = { object: { kind: 'column', database: 'App', schema: 'dbo', name: 'Id', parent: { kind: 'view', schema: 'dbo', name: 'Orders' } }, folder: 'columns', label: 'dbo.Orders.Id' }
    const emptySchema: ObjectSearchHit = { object: { kind: 'table', database: 'App', schema: '', name: 'T' }, folder: 'tables', label: 'T' }
    const undefSchema: ObjectSearchHit = { object: { kind: 'table', database: 'App', name: 'T' }, folder: 'tables', label: 'T' }
    expect(hitKey(a)).not.toBe(hitKey(b))
    expect(hitKey(emptySchema)).not.toBe(hitKey(undefSchema))
    expect(serverHitKey('c1', a)).not.toBe(serverHitKey('c2', a))
    expect(hitKey(a)).toBe(hitKey(a))
  })

  it('H37: virtualizes large All-Servers hit lists, navigates with zero querySelectorAll calls, and preserves focus across off-screen scrolls', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const indexStatus = { state: 'ready' as const, objects: 2000, modules: 100, databases: 4, indexed: 4, definitions: true, cut: 0, skipped: [] }
    const makeHits = (prefix: string, count: number): ObjectSearchHit[] => Array.from({ length: count }, (_, i) => ({
      object: { kind: 'table', database: 'AppData', schema: 'dbo', name: `${prefix}_Table_${i}` },
      folder: 'tables',
      label: `dbo.${prefix}_Table_${i}`,
      match: [4, 5] as const
    }))
    const servers = [
      { connectionId: 'c1', label: 'srv-1', result: { hits: makeHits('S1', 500), total: 500, partial: false, elapsedMs: 5, index: indexStatus } },
      { connectionId: 'c2', label: 'srv-2', result: { hits: makeHits('S2', 500), total: 500, partial: false, elapsedMs: 5, index: indexStatus } }
    ]
    const mergedHits = servers.flatMap(s => s.result.hits)
    const objectSearch = new FakeSearchStore({
      documents: {
        s1: {
          id: 's1', connectionId: 'c1', allServers: true, text: 'Table', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false,
          asked: { text: 'Table', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false },
          servers,
          result: { hits: mergedHits, total: mergedHits.length, partial: false, elapsedMs: 5, index: indexStatus },
          current: 0
        }
      },
      indexes: {
        c1: { connectionId: 'c1', done: 4, total: 4, objects: 1000, status: indexStatus },
        c2: { connectionId: 'c2', done: 4, total: 4, objects: 1000, status: indexStatus }
      },
      paneFocus: 0
    })
    objectSearch.pick.mockImplementation((id: string, index: number) => {
      const snap = objectSearch.getSnapshot()
      objectSearch.update({ ...snap, documents: { ...snap.documents, [id]: { ...snap.documents[id]!, current: index } } })
    })
    const connections = new SnapshotStore([
      { id: 'c1', server: 'srv-1', displayName: 'srv-1', database: 'master', options: { server: 'srv-1', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false },
      { id: 'c2', server: 'srv-2', displayName: 'srv-2', database: 'master', options: { server: 'srv-2', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false }
    ])
    const searchDetails = Object.assign(new SnapshotStore({ hidden: true, size: 0.35 }), { show: vi.fn(), setHidden: vi.fn(), setSize: vi.fn() })
    const workbench = {
      objectSearch,
      theme: Object.assign(new SnapshotStore({ type: 'dark' }), { accent: (c: string | undefined) => c }),
      connections: Object.assign(connections, { get: (id: string) => connections.getSnapshot().find(item => item.id === id), live: () => connections.getSnapshot(), isLive: () => true }),
      explorer: {},
      commands: { execute: vi.fn(), reportError: vi.fn() },
      platform: 'win32',
      searchDetails,
      menuTargets: { register: vi.fn() }
    } as unknown as Workbench

    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SearchPanel, { searchId: 's1', layout: 'tab' }) }))
    })
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    // 1,000 hits (> searchVirtualThreshold) virtualizes to only visible window + overscan (<< 100 rows mounted).
    expect(mergedHits.length).toBeGreaterThan(searchVirtualThreshold)
    const mountedInitial = host.querySelectorAll('[data-hit]').length
    expect(mountedInitial).toBeGreaterThan(0)
    expect(mountedInitial).toBeLessThan(80)

    // Keyboard navigation runs with zero querySelectorAll sweeps on the list container, and End jumps to hit 999 across virtualized groups.
    const listEl = host.querySelector<HTMLElement>('[data-search-hits]')!
    const qsaSpy = vi.spyOn(listEl, 'querySelectorAll')
    const firstHit = host.querySelector<HTMLElement>('[data-hit][data-index="0"]')!
    await act(async () => { firstHit.focus() })
    await act(async () => {
      firstHit.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    expect(objectSearch.getSnapshot().documents.s1?.current).toBe(1)
    expect((document.activeElement as HTMLElement)?.dataset.index).toBe('1')
    expect(qsaSpy).not.toHaveBeenCalled()

    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    expect(objectSearch.getSnapshot().documents.s1?.current).toBe(999)
    expect((document.activeElement as HTMLElement)?.dataset.index).toBe('999')
    expect(host.querySelectorAll('[data-hit]').length).toBeLessThan(80)
    expect(qsaSpy).not.toHaveBeenCalled()

    // Pure window slicing & pageFromLogical helpers preserve total height and pin off-screen focused rows.
    const items = Array.from({ length: 200 }, (_, i) => ({ top: i * 28, height: 28 }))
    const win = sliceVirtualWindow(items, 200 * 28, 0, 2800, 3400, 5, 0)
    expect(win.pinnedBefore).toBe(0)
    expect(win.first).toBeGreaterThan(80)
    expect(win.topPad + 28 + (win.last - win.first) * 28 + win.bottomPad).toBe(200 * 28)
    expect(pageFromLogical(items, 0, 1, 0, 280)).toBe(9)
    expect(pageFromLogical(items, 9, 1, 0, 280)).toBe(18)
  })

  it('M25: ArrowDown from the search input reaches collapsed server group headers in All-Servers mode', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const indexStatus = { state: 'ready' as const, objects: 10, modules: 0, databases: 1, indexed: 1, definitions: true, cut: 0, skipped: [] }
    const hitA: ObjectSearchHit = { object: { kind: 'table', database: 'App', schema: 'dbo', name: 'OrdersA' }, folder: 'tables', label: 'dbo.OrdersA' }
    const hitB: ObjectSearchHit = { object: { kind: 'table', database: 'App', schema: 'dbo', name: 'OrdersB' }, folder: 'tables', label: 'dbo.OrdersB' }
    const objectSearch = new FakeSearchStore({
      documents: {
        s1: {
          id: 's1', connectionId: 'c1', allServers: true, text: 'Orders', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false,
          asked: { text: 'Orders', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false },
          collapsed: ['c1', 'c2'],
          servers: [
            { connectionId: 'c1', label: 'srv-a', result: { hits: [hitA], total: 1, partial: false, elapsedMs: 1, index: indexStatus } },
            { connectionId: 'c2', label: 'srv-b', result: { hits: [hitB], total: 1, partial: false, elapsedMs: 1, index: indexStatus } }
          ],
          result: { hits: [hitA, hitB], total: 2, partial: false, elapsedMs: 1, index: indexStatus }
        }
      },
      indexes: {
        c1: { connectionId: 'c1', done: 1, total: 1, objects: 10, status: indexStatus },
        c2: { connectionId: 'c2', done: 1, total: 1, objects: 10, status: indexStatus }
      },
      paneFocus: 0
    })
    const connections = new SnapshotStore([
      { id: 'c1', server: 'srv-a', displayName: 'srv-a', database: 'master', options: { server: 'srv-a', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false },
      { id: 'c2', server: 'srv-b', displayName: 'srv-b', database: 'master', options: { server: 'srv-b', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false }
    ])
    const searchDetails = Object.assign(new SnapshotStore({ hidden: true, size: 0.35 }), { show: vi.fn(), setHidden: vi.fn(), setSize: vi.fn() })
    const workbench = {
      objectSearch,
      theme: Object.assign(new SnapshotStore({ type: 'dark' }), { accent: (c: string | undefined) => c }),
      connections: Object.assign(connections, { get: (id: string) => connections.getSnapshot().find(item => item.id === id), live: () => connections.getSnapshot(), isLive: () => true }),
      explorer: {},
      commands: { execute: vi.fn(), reportError: vi.fn() },
      platform: 'win32',
      searchDetails,
      menuTargets: { register: vi.fn() }
    } as unknown as Workbench

    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SearchPanel, { searchId: 's1', layout: 'tab' }) }))
    })
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    expect(host.querySelectorAll('[data-hit]')).toHaveLength(0)
    const input = host.querySelector<HTMLInputElement>('[data-object-search-focus]')!
    await act(async () => { input.focus() })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    expect((document.activeElement as HTMLElement)?.dataset.groupHead).toBe('c1')

    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    expect((document.activeElement as HTMLElement)?.dataset.groupHead).toBe('c2')

    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    expect(objectSearch.toggleGroup).toHaveBeenCalledWith('s1', 'c2')
  })
})
