// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import * as searchShared from '../src/shared/explorer/search'
import type { ObjectSearchHit } from '../src/shared/explorer/search'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { hitKey, mergeAnswers, serverHitKey, type ObjectSearchSnapshot } from '../src/renderer/src/search/ObjectSearchService'
import SearchPanel, { captureLogicalAnchor, pageFromLogical, searchVirtualThreshold, sliceVirtualWindow, slowAnswerMs } from '../src/renderer/src/search/SearchPanel'
import { stylesheetRules } from './fixtures/css-rules'
import { selectorParts } from './fixtures/css-cascade'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(clean => clean()); vi.restoreAllMocks(); vi.useRealTimers() })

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

/** A panel over two connected servers whose search document starts empty. */
function searchPanel() {
  const onChromeMouseDown = vi.fn()
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  const indexStatus = { state: 'ready' as const, objects: 50, modules: 5, databases: 1, indexed: 1, definitions: true, cut: 0, skipped: [] }
  const asked = { text: 'Orders', scope: 'all' as const, types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true }
  const objectSearch = new FakeSearchStore({
    documents: { s1: { ...asked, id: 's1', connectionId: 'c1', text: '' } }, paneFocus: 0,
    indexes: Object.fromEntries(['c1', 'c2'].map(connectionId => [connectionId, { connectionId, done: 1, total: 1, objects: 50, status: indexStatus }]))
  })
  const connections = new SnapshotStore(['c1', 'c2'].map((id, index) => ({
    id, server: `srv-${index + 1}`, displayName: `srv-${index + 1}`, database: 'master', options: { server: `srv-${index + 1}`, database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false
  })))
  const workbench = {
    objectSearch, explorer: {}, commands: { execute: vi.fn(), reportError: vi.fn() }, platform: 'win32', menuTargets: { register: vi.fn() },
    theme: Object.assign(new SnapshotStore({ type: 'dark' }), { accent: (color: string | undefined) => color }),
    connections: Object.assign(connections, { get: (id: string) => connections.getSnapshot().find(item => item.id === id), live: () => connections.getSnapshot(), isLive: () => true }),
    searchDetails: Object.assign(new SnapshotStore({ hidden: true, size: 0.35 }), { show: vi.fn(), setHidden: vi.fn(), setSize: vi.fn() })
  } as unknown as Workbench
  const render = (layout: 'tab' | 'pane') => act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SearchPanel, { searchId: 's1', layout, onChromeMouseDown }) })) })
  return { host, objectSearch, asked, indexStatus, render, onChromeMouseDown }
}

describe('SearchPanel render isolation and HitRow memoization', () => {
  it('skips re-rendering unchanged hit rows on keystrokes and index progress, and ignores unrelated tabs/servers', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const indexStatus = { state: 'ready' as const, objects: 50, modules: 5, databases: 1, indexed: 1, definitions: true, cut: 0, skipped: [] }
    const objectSearch = new FakeSearchStore({
      documents: {
        s1: {
          id: 's1', connectionId: 'c1', text: 'Orders', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true,
          asked: { text: 'Orders', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true },
          result: { hits: sampleHits, total: sampleHits.length, partial: false, elapsedMs: 3, index: indexStatus },
          current: 0
        },
        s2: {
          id: 's2', connectionId: 'c2', text: 'Other', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true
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
          id: 's1', connectionId: 'c1', allServers: true, text: 'Table', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true,
          asked: { text: 'Table', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true },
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
          id: 's1', connectionId: 'c1', allServers: true, text: 'Orders', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true,
          asked: { text: 'Orders', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true },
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

    // With the groups open, the first ↓ from the box selects the hit it reaches, as every later arrow does, so its details show.
    objectSearch.pick.mockImplementation((id: string, index: number) => {
      const now = objectSearch.getSnapshot()
      objectSearch.update({ ...now, documents: { ...now.documents, [id]: { ...now.documents[id]!, current: index } } })
    })
    await act(async () => {
      const now = objectSearch.getSnapshot()
      objectSearch.update({ ...now, documents: { ...now.documents, s1: { ...now.documents.s1!, collapsed: [] } } })
    })
    await act(async () => { input.focus() })
    searchDetails.show.mockClear()
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
    expect([(document.activeElement as HTMLElement).dataset.index, document.activeElement?.getAttribute('aria-selected')]).toEqual(['0', 'true'])
    expect(searchDetails.show).toHaveBeenLastCalledWith('s1', 'c1', hitA)
  })

  it('H37 Round-1 regressions: resets scrollTop across 0-hit EmptyState, avoids insertBefore on focused pinned rows, clears stale pendingFocus, and uses 0-DOM logical scroll anchoring across large insertions', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const indexStatus = { state: 'ready' as const, objects: 2000, modules: 0, databases: 2, indexed: 2, definitions: true, cut: 0, skipped: [] }
    const makeHits = (prefix: string, count: number): ObjectSearchHit[] => Array.from({ length: count }, (_, i) => ({
      object: { kind: 'table', database: 'AppData', schema: 'dbo', name: `${prefix}_${i}` },
      folder: 'tables',
      label: `dbo.${prefix}_${i}`,
      match: [4, prefix.length] as const
    }))
    const hitsA = makeHits('First', 1000)
    const hitsB = makeHits('Second', 1000)
    const objectSearch = new FakeSearchStore({
      documents: {
        s1: {
          id: 's1', connectionId: 'c1', text: 'First', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true,
          asked: { text: 'First', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true },
          result: { hits: hitsA, total: hitsA.length, partial: false, elapsedMs: 3, index: indexStatus },
          current: 0
        }
      },
      indexes: { c1: { connectionId: 'c1', done: 2, total: 2, objects: 2000, status: indexStatus } },
      paneFocus: 0
    })
    objectSearch.pick.mockImplementation((id: string, index: number) => {
      const snap = objectSearch.getSnapshot()
      objectSearch.update({ ...snap, documents: { ...snap.documents, [id]: { ...snap.documents[id]!, current: index } } })
    })
    const connections = new SnapshotStore([
      { id: 'c1', server: 'srv-1', displayName: 'srv-1', database: 'master', options: { server: 'srv-1', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false }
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

    // Finding 2 + 4: Focus hit 0, spy on ul.insertBefore & querySelectorAll, then scroll past win.first (scrollTop = 5000).
    // Focused <li> must NOT be moved via insertBefore, activeElement stays on hit 0, and scroll triggers 0 querySelectorAll calls.
    const listEl = host.querySelector<HTMLElement>('[data-search-hits]')!
    const hit0 = host.querySelector<HTMLElement>('[data-hit][data-index="0"]')!
    const hit0Li = hit0.parentElement!
    await act(async () => { hit0.focus() })
    const qsaSpy = vi.spyOn(listEl, 'querySelectorAll')
    const movedNodes: Node[] = []
    const origInsertBefore = listEl.insertBefore.bind(listEl)
    const insertSpy = vi.spyOn(listEl, 'insertBefore').mockImplementation((node, child) => {
      movedNodes.push(node)
      return origInsertBefore(node, child)
    })
    await act(async () => {
      listEl.scrollTop = 5000
      listEl.dispatchEvent(new Event('scroll'))
    })
    expect(movedNodes).not.toContain(hit0Li)
    expect(document.activeElement).toBe(hit0)
    expect(qsaSpy).not.toHaveBeenCalled()
    insertSpy.mockRestore()
    qsaSpy.mockRestore()

    // Finding 4: Streaming 50 rows inserted above the scrolled viewport preserves logical scroll anchor (shifts scrollTop by +50*28).
    const prepended = [...makeHits('Inserted', 50), ...hitsA]
    await act(async () => {
      const snap = objectSearch.getSnapshot()
      objectSearch.update({
        ...snap,
        documents: {
          ...snap.documents,
          s1: {
            ...snap.documents.s1!,
            result: { hits: prepended, total: prepended.length, partial: false, elapsedMs: 4, index: indexStatus },
            current: 50
          }
        }
      })
    })
    expect(listEl.scrollTop).toBe(5000 + 50 * 28)

    // Finding 1 + 3: Transition 1,000 scrolled hits -> 0-hit EmptyState -> new 1,000-hit query resets scrollTop to 0 and renders hit 0 (no blank spacer).
    const input = host.querySelector<HTMLInputElement>('[data-object-search-focus]')!
    await act(async () => {
      const snap = objectSearch.getSnapshot()
      objectSearch.update({
        ...snap,
        documents: {
          ...snap.documents,
          s1: {
            ...snap.documents.s1!,
            text: 'None',
            asked: { text: 'None', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true },
            result: { hits: [], total: 0, partial: false, elapsedMs: 1, index: indexStatus },
            current: undefined
          }
        }
      })
    })
    expect(host.querySelector('[data-search-hits]')).toBeNull()

    await act(async () => { input.focus() })
    await act(async () => {
      const snap = objectSearch.getSnapshot()
      objectSearch.update({
        ...snap,
        documents: {
          ...snap.documents,
          s1: {
            ...snap.documents.s1!,
            text: 'Second',
            asked: { text: 'Second', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true },
            result: { hits: hitsB, total: hitsB.length, partial: false, elapsedMs: 2, index: indexStatus },
            current: 0
          }
        }
      })
    })
    const freshHit0 = host.querySelector<HTMLElement>('[data-hit][data-index="0"]')
    expect(freshHit0).not.toBeNull()
    const padTop = host.querySelector<HTMLElement>('[data-search-hits] > li[aria-hidden="true"]')
    expect(padTop?.style.height).toBe('0px')
    // Focus stays on the search input (no stale pendingFocus hijack).
    expect(document.activeElement).toBe(input)

    // Unit checks for sliceVirtualWindow off-screen below + captureLogicalAnchor.
    const items = Array.from({ length: 100 }, (_, i) => ({ top: i * 28, height: 28 }))
    const belowWin = sliceVirtualWindow(items, 2800, 5000, 0, 600, 10, 4)
    expect(belowWin).toEqual({ first: 0, last: 0, topPad: 0, bottomPad: 2800 - 28, pinnedAfter: 4 })
    const anchors = items.map((item, i) => ({ key: `k${i}`, top: item.top, height: item.height }))
    expect(captureLogicalAnchor(anchors, 0)).toBeNull()
    expect(captureLogicalAnchor(anchors, 300)).toEqual({ key: 'k10', offset: -20 })
  })

  it('H20: preserves scroll anchor when unmeasured overscan rows above the viewport measure taller during upward scroll, and renders Clear button in tab mode', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const indexStatus = { state: 'ready' as const, objects: 200, modules: 200, databases: 1, indexed: 1, definitions: true, cut: 0, skipped: [] }
    // Every hit has a definition line (estimated 46 px in tab mode); simulated actual DOM height is 70 px (+24 px per row).
    const hits: ObjectSearchHit[] = Array.from({ length: 120 }, (_, i) => ({
      object: { kind: 'procedure', database: 'AppData', schema: 'dbo', name: `Proc_${i}` },
      folder: 'storedProcedures',
      label: `dbo.Proc_${i}`,
      match: [4, 4] as const,
      definition: { line: 1, column: 1, preview: `SELECT ${i}`, range: [0, 6] as const, before: false, after: false, matches: 1, cut: false }
    }))
    const objectSearch = new FakeSearchStore({
      documents: {
        s1: {
          id: 's1', connectionId: 'c1', text: 'Proc', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true,
          asked: { text: 'Proc', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true },
          result: { hits, total: hits.length, partial: false, elapsedMs: 3, index: indexStatus },
          current: 0
        }
      },
      indexes: { c1: { connectionId: 'c1', done: 1, total: 1, objects: 200, status: indexStatus } },
      paneFocus: 0
    })
    const connections = new SnapshotStore([
      { id: 'c1', server: 'srv-1', displayName: 'srv-1', database: 'master', options: { server: 'srv-1', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false }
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

    // Simulate real rendered row height of 70 px (vs 46 px estimate) for all hit <li> rows once mounted.
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.classList?.contains('object-search-hit') ? 70 : 0 }
    })
    cleanups.push(() => {
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight)
      else Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight')
    })

    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SearchPanel, { searchId: 's1', layout: 'tab' }) }))
    })
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    // 1. Inline Clear button renders in full tab mode when text is non-empty, matches toggle sizing, clears text, and refocuses input.
    const clearBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')
    expect(clearBtn).not.toBeNull()

    // 2. Scroll down past the initial measured window (rows ~0..23 measured at 70 px; rows 24..119 unmeasured at 46 px).
    const listEl = host.querySelector<HTMLElement>('[data-search-hits]')!
    Object.defineProperty(listEl, 'clientHeight', { value: 460, configurable: true })
    await act(async () => {
      listEl.scrollTop = 3600
      listEl.dispatchEvent(new Event('scroll'))
    })
    // Now scroll UP into unmeasured rows above the viewport: overscan rows above the anchor measure at 70 px instead of 46 px.
    // The scroll anchor must shift listEl.scrollTop by the exact height delta above the viewport (no downward visual jump).
    const scrollTarget = 2600
    await act(async () => {
      listEl.scrollTop = scrollTarget
      listEl.dispatchEvent(new Event('scroll'))
    })
    // Unmeasured overscan rows above the viewport grew from 46 px -> 70 px (+24 px each), so scrollTop must have adjusted upward.
    expect(listEl.scrollTop).toBeGreaterThan(scrollTarget)
    expect((listEl.scrollTop - scrollTarget) % 24).toBe(0)

    // Clicking Clear search clears the query text and returns focus to the input.
    const input = host.querySelector<HTMLInputElement>('[data-object-search-focus]')!
    await act(async () => { clearBtn!.click() })
    expect(objectSearch.getSnapshot().documents.s1?.text).toBe('')
    expect(document.activeElement).toBe(input)
    expect(host.querySelector('button[aria-label="Clear search"]')).toBeNull()
  })

  it('renders Ignore Object Declaration toggle in tab mode and checkbox in pane options, disabling it in Names scope', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const indexStatus = { state: 'ready' as const, objects: 10, modules: 2, databases: 1, indexed: 1, definitions: true, cut: 0, skipped: [] }
    const objectSearch = new FakeSearchStore({
      documents: {
        s1: {
          id: 's1', connectionId: 'c1', text: 'Sales', scope: 'all', types: [], caseSensitive: false, wholeWord: false, regex: false, fuzzy: false, ignoreDeclaration: true,
          result: { hits: [], total: 0, partial: false, elapsedMs: 1, index: indexStatus }
        }
      },
      indexes: { c1: { connectionId: 'c1', done: 1, total: 1, objects: 10, status: indexStatus } },
      paneFocus: 0
    })
    const connections = new SnapshotStore([
      { id: 'c1', server: 'srv-1', displayName: 'srv-1', database: 'master', options: { server: 'srv-1', database: 'master', authentication: 'sql', trustServerCertificate: false }, lost: false }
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
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    // 1. Tab layout: toggle button defaults pressed and enabled in 'all' scope; clicking toggles ignoreDeclaration to false.
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SearchPanel, { searchId: 's1', layout: 'tab' }) }))
    })
    const tabToggle = host.querySelector<HTMLButtonElement>('button[aria-label="Ignore Object Declaration"]')
    expect(tabToggle).not.toBeNull()
    expect(tabToggle?.getAttribute('aria-pressed')).toBe('true')
    expect(tabToggle?.disabled).toBe(false)
    await act(async () => { tabToggle!.click() })
    expect(objectSearch.getSnapshot().documents.s1?.ignoreDeclaration).toBe(false)
    expect(tabToggle?.getAttribute('aria-pressed')).toBe('false')

    // Switching scope to 'names' disables the toggle while preserving its underlying boolean state.
    await act(async () => { objectSearch.setQuery('s1', { scope: 'names', ignoreDeclaration: true }) })
    expect(tabToggle?.disabled).toBe(true)
    expect(tabToggle?.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { objectSearch.setQuery('s1', { scope: 'definitions' }) })
    expect(tabToggle?.disabled).toBe(false)
    expect(tabToggle?.getAttribute('aria-pressed')).toBe('true')

    // 2. Pane layout: Search options button is NOT marked active for default ignoreDeclaration=true,
    //    becomes active when unchecked in definitions/all scope, and is disabled in names scope.
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SearchPanel, { searchId: 's1', layout: 'pane' }) }))
    })
    const optionsBtn = host.querySelector<HTMLButtonElement>('button[aria-label^="Search options"]')
    expect(optionsBtn?.getAttribute('aria-label')).toBe('Search options')
    const checkbox = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      .find(el => el.parentElement?.textContent?.includes('Ignore Object Declaration'))
    expect(checkbox).toBeDefined()
    expect(checkbox?.checked).toBe(true)
    expect(checkbox?.disabled).toBe(false)
    await act(async () => { checkbox!.click() })
    expect(objectSearch.getSnapshot().documents.s1?.ignoreDeclaration).toBe(false)
    expect(host.querySelector<HTMLButtonElement>('button[aria-label^="Search options"]')?.getAttribute('aria-label')).toBe('Search options: active')
    await act(async () => { objectSearch.setQuery('s1', { scope: 'names' }) })
    expect(checkbox?.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('button[aria-label^="Search options"]')?.getAttribute('aria-label')).toBe('Search options')

    // 3. The pane searches the server of the tree's selection: with a second server connected, its summary says which.
    await act(async () => { objectSearch.setQuery('s1', { asked: { text: 'Sales' } }) })
    const summary = () => host.querySelector('.object-search-pane-status .object-search-summary')!
    expect(summary().textContent).toBe('0 results · 1 database')
    const [first] = connections.getSnapshot(), connect = (servers: ReturnType<typeof connections.getSnapshot>) => (connections as unknown as { publish(servers: unknown): void }).publish(servers)
    await act(async () => { connect([{ ...first, server: 'PROD-SQLCLUSTER-EU-WEST-01.corp.contoso.local', displayName: '' }, { ...first, id: 'c2', server: 'srv-2', displayName: 'srv-2' }]) })
    const server = summary().querySelector('.object-search-scope-server')!
    expect([server.getAttribute('title'), server.querySelector('.visually-hidden')!.textContent, server.querySelector('.middle-ellipsis')!.getAttribute('aria-hidden')]).toEqual(['PROD-SQLCLUSTER-EU-WEST-01.corp.contoso.local', 'PROD-SQLCLUSTER-EU-WEST-01', 'true'])
    expect(summary().querySelector('.object-search-scope-summary')!.textContent).toBe(' · 0 results · 1 database')
    expect((summary() as HTMLElement).style.getPropertyValue('--kept-end')).toBe('8')
    await act(async () => { connect([{ ...first, displayName: 'Staging warehouse' }, { ...first, id: 'c2', server: 'srv-2', displayName: 'srv-2' }]) })
    expect([summary().textContent, summary().querySelector('.object-search-scope-server')!.getAttribute('title')]).toEqual(['Staging warehouse · 0 results · 1 database', 'Staging warehouse\nsrv-1'])
    // A custom name reads from its start, so only its end is cut.
    expect(summary().querySelector('.middle-ellipsis')).toBeNull()
    // What is wrong with the query is no server's.
    const answered = objectSearch.getSnapshot().documents.s1!.result!
    await act(async () => { objectSearch.setQuery('s1', { result: { ...answered, problem: 'The regular expression is not valid.' } }) })
    expect(summary().textContent).toBe('The regular expression is not valid.')
    await act(async () => { objectSearch.setQuery('s1', { result: answered }) })
    // Two hosts of one name in two domains: the whole address, or neither could be told from the other.
    await act(async () => { connect([{ ...first, server: 'db01.east.contoso.com', displayName: '' }, { ...first, id: 'c2', server: 'db01.west.contoso.com', displayName: '' }]) })
    expect(summary().textContent).toBe('db01.east.contoso.com · 0 results · 1 database')
  })

  it('opens Object Explorer\'s band with the first answer, or after a second to say it is searching', async () => {
    vi.useFakeTimers()
    const { host, objectSearch, asked, indexStatus, render } = searchPanel()
    await render('pane')
    const open = () => [!!host.querySelector('.object-search-pane-filters'), !!host.querySelector('[data-search-hits]')], put = (patch: object) => act(async () => { objectSearch.setQuery('s1', patch as Record<string, unknown>) })
    const answer = { asked, requestId: undefined, result: { hits: sampleHits, total: 5, partial: false, elapsedMs: 1, index: indexStatus } }
    await put({ text: 'Orders' })
    await put({ requestId: 'r1' })
    expect(open()).toEqual([false, false])
    await put(answer)
    expect(open()).toEqual([true, true])
    await put({ text: '', result: undefined })
    expect(open()).toEqual([false, false])
    await put({ text: 'Orders', requestId: 'r2' })
    await act(async () => { vi.advanceTimersByTime(slowAnswerMs - 1) })
    expect(open()[0]).toBe(false)
    const band = host.querySelector<HTMLElement>('.object-search')!
    const held = () => band.style.getPropertyValue('--search-band-height')
    vi.spyOn(band, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 280, 300))
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(open()[0]).toBe(true)
    expect(host.querySelector('.object-search-pane-status [role="status"]')!.textContent).toBe('srv-1 · Searching…')
    // Another server selected in the tree: the band stays open, its filters the same elements, at the height it had.
    await put(answer)
    const filters = host.querySelector('.object-search-pane-filters')
    const other = { connectionId: 'c2', result: undefined, asked: undefined, requestId: 'r3' }
    await put(other)
    await put({ requestId: 'r4' })
    expect([open(), host.querySelector('.object-search-pane-filters') === filters, held()]).toEqual([[true, true], true, '300px'])
    await put({ ...answer, connectionId: 'c2' })
    expect([open(), held()]).toEqual([[true, true], '300px'])
    // A band sized with its splitter keeps that size; one that showed an error stays open while it is asked again.
    await act(async () => { objectSearch.update({ ...objectSearch.getSnapshot(), paneSize: 0.4 }) })
    await put(other)
    expect([open()[0], band.style.height, band.hasAttribute('data-sized'), held()]).toEqual([true, '40%', true, ''])
    const splitter = host.querySelector<HTMLElement>('[aria-label="Resize search results"]')!
    const enter = (shiftKey: boolean) => splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true }))
    expect(enter(true)).toBe(true)
    expect(objectSearch.setPaneSize).not.toHaveBeenCalled()
    expect(enter(false)).toBe(false)
    expect(objectSearch.setPaneSize).toHaveBeenCalledWith(undefined)
    await put({ requestId: undefined, error: 'The search failed.' })
    await put({ requestId: 'r5', error: undefined })
    expect([open()[0], host.querySelector('.object-search-pane-filters') === filters]).toEqual([true, true])
    // Emptied, it closes, and the next text waits for its first answer again.
    await put({ text: '', requestId: undefined })
    await put({ text: 'Orders', requestId: 'r6' })
    expect([open()[0], band.style.height]).toEqual([false, ''])
    // The status line keeps its room while it is empty, so the button after it stays at the row's end.
    expect(stylesheetRules().filter(({ selector, declarations }) => /object-search-summary:empty$/.test(selector) && declarations.some(({ property }) => property === 'display'))).toEqual([])
  })

  it('keeps mouse presses on inline hits out of the handler that returns header clicks to the tree', async () => {
    const { host, objectSearch, asked, indexStatus, render, onChromeMouseDown } = searchPanel()
    await render('pane')
    await act(async () => {
      objectSearch.setQuery('s1', { text: asked.text, asked, result: { hits: sampleHits, total: 5, partial: false, elapsedMs: 1, index: indexStatus } })
    })
    const press = (selector: string) => host.querySelector(selector)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    press('[data-hit] .object-search-name')
    expect(onChromeMouseDown).not.toHaveBeenCalled()
    press('.object-search-bar')
    expect(onChromeMouseDown).toHaveBeenCalledOnce()
  })

  it('scrolls only the list for Enter in the box and reveals the hit itself when focus follows ArrowDown', async () => {
    const { host, objectSearch, asked, indexStatus, render } = searchPanel()
    await render('pane')
    await act(async () => {
      objectSearch.setQuery('s1', { text: asked.text, asked, result: { hits: sampleHits, total: 5, partial: false, elapsedMs: 1, index: indexStatus } })
    })
    const box = host.querySelector<HTMLInputElement>('[data-object-search-focus]')!
    const hit = host.querySelector<HTMLElement>('[data-hit]')!
    const reveal = vi.spyOn(hit, 'scrollIntoView')
    objectSearch.step.mockImplementation(async () => {
      objectSearch.setQuery('s1', { current: 0 })
      return undefined
    })
    const press = (key: string) => act(async () => { box.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
    box.focus()
    await press('Enter')
    expect(document.activeElement).toBe(box)
    expect(reveal).toHaveBeenLastCalledWith({ block: 'nearest', container: 'nearest' })
    await press('ArrowDown')
    expect(document.activeElement).toBe(hit)
    expect(reveal).toHaveBeenLastCalledWith({ block: 'nearest' })
  })

  it('keeps the tallest inline answer through shorter or empty answers, until a fit or a new search', async () => {
    const resized = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly run: () => void) {}
      observe(element: Element) { resized.set(element, this.run) }
      disconnect() { for (const [element, run] of resized) if (run === this.run) resized.delete(element) }
    })
    cleanups.push(() => vi.unstubAllGlobals())
    const { host, objectSearch, asked, indexStatus, render } = searchPanel()
    await render('pane')
    const band = host.querySelector<HTMLElement>('.object-search')!
    let height = 195
    vi.spyOn(band, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 280, height))
    const held = () => band.style.getPropertyValue('--search-band-height')
    const answer = (text: string, total: number) => act(async () => {
      objectSearch.setQuery('s1', { text, asked: { ...asked, text }, result: { hits: sampleHits.slice(0, total), total, partial: false, elapsedMs: 1, index: indexStatus } })
    })
    await answer('Orders_0', 1)
    expect(held()).toBe('195px')
    height = 330.5
    await answer('Orders', 5)
    resized.get(band)!()
    expect(held()).toBe('330.5px')
    // A shorter pane can squeeze the band without losing the height it reached in a taller one.
    height = 160
    resized.get(band)!()
    await answer('Orders_1', 1)
    await answer('Orders_11', 0)
    expect(host.textContent).toContain('No objects match')
    expect(held()).toBe('330.5px')
    await act(async () => { host.querySelector<HTMLElement>('[role="separator"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(held()).toBe('160px')
    await act(async () => { objectSearch.setQuery('s1', { text: '', result: undefined }) })
    expect([held(), resized.has(band)]).toEqual(['', false])
    height = 180
    await answer('Orders_2', 1)
    expect(held()).toBe('180px')
    await render('tab')
    expect([held(), resized.has(band)]).toEqual(['', false])
  })

  it('draws the focus ring around the whole row, as its fill, not around the option inside it', () => {
    const declared = (selector: string, property: string) => stylesheetRules().filter(rule => rule.at.length === 0 && selectorParts(rule.selector).includes(selector)).flatMap(rule => rule.declarations).filter(value => value.property === property).map(({ value }) => value)
    const row = '.object-search-hit:has(> .object-search-open:focus-visible)'
    expect([declared('.object-search-open:focus-visible', 'outline'), declared(row, 'outline'), declared(row, 'outline-offset')]).toEqual([['none'], ['2px solid var(--varia-focusBorder)'], ['-2px']])
  })

  it('says once, on the box, that a regular expression searched on every server is not valid', async () => {
    const { host, objectSearch, asked, indexStatus, render } = searchPanel()
    const problem = 'The regular expression is not valid.', invalid = { hits: [], total: 0, partial: false, elapsedMs: 1, index: indexStatus, problem }
    const servers = ['c1', 'c2'].map((connectionId, index) => ({ connectionId, label: `srv-${index + 1}`, result: invalid }))
    await render('tab')
    const input = () => host.querySelector('[data-object-search-focus]')!, put = (patch: object) => act(async () => { objectSearch.setQuery('s1', patch as Record<string, unknown>) })
    await put({ text: '([', regex: true, allServers: true, asked: { ...asked, text: '([', regex: true }, servers, result: invalid })
    expect(host.textContent!.split(problem)).toHaveLength(2)
    expect([host.querySelectorAll('[data-group-head]').length, input().getAttribute('aria-invalid')]).toEqual([0, 'true'])
    // Nor while another server has yet to answer.
    await put({ servers: [servers[0], { connectionId: 'c2', label: 'srv-2', pending: true }] })
    expect(host.querySelector('.object-search-summary')!.textContent).toBe(problem)
    // Corrected, the text is not marked for the last answer: while its search is on its way, and when that fails.
    await put({ text: 'Orders', requestId: 'r2' })
    expect(input().hasAttribute('aria-invalid')).toBe(false)
    await put({ requestId: undefined, error: 'No server is connected.' })
    expect([input().hasAttribute('aria-invalid'), host.querySelector('.object-search-summary')!.textContent]).toEqual([false, 'No server is connected.'])
    await put({ text: '([', error: undefined })
    expect(input().getAttribute('aria-invalid')).toBe('true')
    // Nor is the same text once it is no longer a regular expression.
    await put({ regex: false })
    expect(input().hasAttribute('aria-invalid')).toBe(false)
    await put({ regex: true })
    const right = { ...invalid, problem: undefined }
    await put({ text: 'x', asked: { ...asked, text: 'x', regex: true }, servers: servers.map(server => ({ ...server, result: right })), result: right })
    expect(input().hasAttribute('aria-invalid')).toBe(false)
  })

  it('keeps every server\'s group when a valid regular expression took too long on one, and does not call the box invalid', async () => {
    const { host, objectSearch, asked, indexStatus, render } = searchPanel()
    const problem = 'The regular expression took too long on one definition.', slow = { hits: [], total: 0, partial: true, elapsedMs: 1, index: indexStatus, problem, timedOut: true as const }
    const query = { text: '(a+)+$', regex: true }, put = (patch: object) => act(async () => { objectSearch.setQuery('s1', patch as Record<string, unknown>) })
    const first = { connectionId: 'c1', label: 'srv-1', result: slow }, invalid = () => host.querySelector('[data-object-search-focus]')!.hasAttribute('aria-invalid')
    const notes = () => [...host.querySelectorAll('.object-search-group-note')].map(note => note.textContent), summary = () => host.querySelector('.object-search-summary')!.textContent
    await render('tab')
    const search = (second: object) => {
      const servers = [first, { connectionId: 'c2', label: 'srv-2', ...second }]
      return put({ ...query, allServers: true, asked: { ...asked, ...query }, servers, result: mergeAnswers(servers) })
    }
    await search({ error: 'The connection was lost.' })
    expect([notes(), invalid()]).toEqual([[problem, 'The connection was lost.'], false])
    expect(summary()).toContain('srv-1 could not be searched · srv-2 could not be searched')
    await search({ pending: true })
    expect([notes(), invalid()]).toEqual([[problem, 'searching…'], false])
    expect(summary()).toContain('srv-1 could not be searched · srv-2 searching…')
    // Nor does a server without a match hide it behind "No objects match".
    await search({ result: { ...slow, partial: false, problem: undefined, timedOut: undefined } })
    expect([notes(), invalid()]).toEqual([[problem, '0 results'], false])
    // One server, in Object Explorer's band: said of that server.
    await put({ allServers: false, servers: undefined, result: slow })
    await render('pane')
    expect([summary(), invalid()]).toEqual([`srv-1 · ${problem}`, false])
  })
})
