// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import * as searchShared from '../src/shared/explorer/search'
import type { ObjectSearchHit } from '../src/shared/explorer/search'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { ObjectSearchSnapshot } from '../src/renderer/src/search/ObjectSearchService'
import SearchPanel from '../src/renderer/src/search/SearchPanel'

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
})
