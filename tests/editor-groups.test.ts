// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDockview, type IContentRenderer, type SerializedDockview } from 'dockview-react'
import { captureEditorGroups, editorGroupLimits, editorGroupsLayoutSchema, layoutViews, parseWindowGroupId, remapEditorGroups, restoreEditorGroups, windowGroupId, type EditorGroupsLayout } from '../src/shared/editor-groups'
import { EditorGroupService, type EditorGroupHost, type EditorGroupSnapshot } from '../src/renderer/src/services/editor-groups'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

function mountDockview(layout: SerializedDockview, width: number, height: number) {
  const element = document.createElement('div')
  document.body.append(element)
  const api = createDockview(element, {
    disableFloatingGroups: true,
    createComponent: (): IContentRenderer => ({ element: document.createElement('div'), init() {} }),
    createTabComponent: () => ({ element: document.createElement('div'), init() {} })
  })
  cleanups.push(() => { api.dispose(); element.remove() })
  api.fromJSON(layout)
  api.layout(width, height)
  return api
}

const leaf = (views: number[], active?: number) => ({ type: 'leaf' as const, views, ...active !== undefined ? { active } : {} })
const split = (...children: EditorGroupsLayout['root'][]) => ({ type: 'branch' as const, children })
const layout = (root: EditorGroupsLayout['root'], extra: Partial<EditorGroupsLayout> = {}): EditorGroupsLayout => ({ root, orientation: 'HORIZONTAL', width: 800, height: 600, ...extra })

describe('the kept editor groups layout', () => {
  it('accepts requested shelf heights beyond the kept tab count and rejects invalid or unknown row fields', () => {
    const withRows = (tabRows: unknown) => layout(split({ ...leaf([0]), tabRows } as never))
    expect(editorGroupsLayoutSchema.safeParse(withRows({ pinned: 3, unpinned: 120 })).success).toBe(true)
    expect(editorGroupsLayoutSchema.safeParse(withRows({ pinned: 1, unpinned: Number.MAX_SAFE_INTEGER })).success).toBe(true)
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '3']) {
      expect(editorGroupsLayoutSchema.safeParse(withRows({ pinned: 1, unpinned: value })).success, String(value)).toBe(false)
    }
    expect(editorGroupsLayoutSchema.safeParse(withRows({ pinned: 1, unpinned: 2, other: 3 })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(withRows({ pinned: 1 })).success).toBe(false)
  })

  it('accepts groups of distinct documents and refuses duplicates, missing actives, a leaf root and too many groups', () => {
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0, 1], 1), leaf([2])), { activeGroup: 1 })).success).toBe(true)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0, 1]), leaf([1])))).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0], 3)))).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(leaf([0]))).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0]), leaf([1])), { activeGroup: 2 })).success).toBe(false)
    const many = split(...Array.from({ length: editorGroupLimits.groups + 1 }, (_, index) => leaf([index])))
    expect(editorGroupsLayoutSchema.safeParse(layout(many)).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([editorGroupLimits.documents])))).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse({ ...layout(split(leaf([0]))), extra: 1 }).success).toBe(false)
    // Legacy floating groups count toward limits and document uniqueness while accepted for migration.
    const floating = [{ root: leaf([0]), position: { left: 10, top: 10, width: 300, height: 200 } }]
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { floating })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([1])), { floating, activeGroup: 1 })).success).toBe(true)
  })

  it('moves documents to their new places, dropping empty groups and collapsing splits left with one child', () => {
    const kept = layout(split(leaf([0, 1], 1), split(leaf([2]), leaf([3], 3))), { activeGroup: 2 })
    expect(layoutViews(kept)).toEqual([0, 1, 2, 3])
    // Document 2 went: its split keeps one group, which takes the split's place; the active group follows document 3.
    expect(remapEditorGroups(kept, place => place === 2 ? undefined : place)).toEqual(layout(split(leaf([0, 1], 1), leaf([3], 3)), { activeGroup: 1 }))
    // Only the nested split is left: it becomes the root, turned the other way.
    expect(remapEditorGroups(kept, place => place >= 2 ? place - 2 : undefined)).toEqual(layout(split(leaf([0]), leaf([1], 1)), { orientation: 'VERTICAL', activeGroup: 1 }))
    // The active group's document went: the first group is active, and a group whose shown document went shows none.
    expect(remapEditorGroups(kept, place => place === 3 || place === 1 ? undefined : place)).toEqual(layout(split(leaf([0]), leaf([2])), { activeGroup: 0 }))
    expect(remapEditorGroups(kept, () => undefined)).toBeUndefined()
  })

  it('round-trips Dockview layouts, naming documents by place and leaving out what has no place', () => {
    const json = {
      grid: { orientation: 'HORIZONTAL', width: 800, height: 600, root: { type: 'branch', data: [
        { type: 'leaf', size: 400, data: { id: '1', views: ['a', 'designer', 'b'], activeView: 'b' } },
        { type: 'leaf', size: 200, data: { id: '2', views: ['c'], activeView: 'c' } },
        { type: 'leaf', size: 0, data: { id: '3', views: ['designer2'] } },
        { type: 'leaf', size: 200, data: { id: '4', views: ['d'], activeView: 'd' } }
      ] } },
      panels: {}, activeGroup: '4'
    } as unknown as SerializedDockview
    const places: Record<string, number> = { a: 0, b: 1, c: 2, d: 3 }
    const captured = captureEditorGroups(json, id => places[id])!
    expect(captured).toEqual({
      root: { type: 'branch', children: [{ type: 'leaf', views: [0, 1], active: 1, size: 400 }, { type: 'leaf', views: [2], active: 2, size: 200 }, { type: 'leaf', views: [3], active: 3, size: 200 }] },
      orientation: 'HORIZONTAL', width: 800, height: 600,
      activeGroup: 2
    })
    expect(captured).not.toHaveProperty('floating')
    expect(editorGroupsLayoutSchema.safeParse(captured).success).toBe(true)
    const ids = ['x', 'y', 'z', 'w']
    const restored = restoreEditorGroups(captured, place => ids[place], id => ({ id, title: id })) as unknown as { grid: { root: { data: { data: unknown }[] } }; panels: Record<string, unknown>; activeGroup: string }
    expect(restored.grid.root.data.map(node => node.data)).toEqual([{ id: 'g1', views: ['x', 'y'], activeView: 'y' }, { id: 'g2', views: ['z'], activeView: 'z' }, { id: 'g3', views: ['w'], activeView: 'w' }])
    expect(restored).not.toHaveProperty('floatingGroups')
    expect(restored.activeGroup).toBe('g3')
    expect(Object.keys(restored.panels)).toEqual(['x', 'y', 'z', 'w'])
    // A place whose document did not reopen is left out with its group.
    const partial = restoreEditorGroups(captured, place => place === 2 ? undefined : ids[place], id => ({ id })) as unknown as { grid: { root: { data: { data: { views: string[] } }[] } } }
    expect(partial.grid.root.data.map(node => node.data.views)).toEqual([['x', 'y'], ['w']])
    expect(restoreEditorGroups(captured, () => undefined, id => ({ id }))).toBeUndefined()
  })

  it('folds legacy floating editor groups into the grid on remap and restore without emitting floatingGroups', () => {
    const pos = { left: 20, top: 30, width: 300, height: 200 }
    // All-floating legacy session (empty grid root + 2 floating groups): folds into root.children, preserves activeGroup.
    const allFloating: EditorGroupsLayout = {
      root: { type: 'branch', children: [] }, orientation: 'HORIZONTAL', width: 800, height: 600,
      floating: [{ root: leaf([0], 0), position: pos }, { root: leaf([1], 1), position: { ...pos, left: 60, top: 70 } }],
      activeGroup: 1
    }
    expect(layoutViews(allFloating)).toEqual([0, 1])
    const remappedAll = remapEditorGroups(allFloating, v => v)!
    expect(remappedAll).toEqual({ root: split(leaf([0], 0), leaf([1], 1)), orientation: 'HORIZONTAL', width: 800, height: 600, activeGroup: 1 })
    expect(remappedAll).not.toHaveProperty('floating')
    const restoredAll = restoreEditorGroups(allFloating, place => ['x', 'y'][place], id => ({ id })) as unknown as { grid: { root: { data: { data: { id: string; views: string[] } }[] } }; activeGroup: string }
    expect(restoredAll.grid.root.data.map(node => node.data.views)).toEqual([['x'], ['y']])
    expect(restoredAll.activeGroup).toBe('g2')
    expect(restoredAll).not.toHaveProperty('floatingGroups')

    // All-floating split with opposite orientation: single-branch root unwraps and flips orientation.
    const oppositeOnly: EditorGroupsLayout = {
      root: { type: 'branch', children: [] }, orientation: 'HORIZONTAL', width: 800, height: 600,
      floating: [{ root: split(leaf([0], 0), leaf([1], 1)), orientation: 'VERTICAL', position: pos }],
      activeGroup: 1
    }
    expect(remapEditorGroups(oppositeOnly, v => v)).toEqual({
      root: split(leaf([0], 0), leaf([1], 1)), orientation: 'VERTICAL', width: 800, height: 600, activeGroup: 1
    })

    // Mixed grid + same-orientation split floating + opposite-orientation split floating + tabRows + size stripping.
    const mixed: EditorGroupsLayout = {
      root: split(leaf([0], 0)), orientation: 'HORIZONTAL', width: 800, height: 600,
      floating: [
        { root: { ...split(leaf([1], 1), leaf([2], 2)), size: 450 }, orientation: 'HORIZONTAL', position: pos },
        { root: { ...split({ ...leaf([3], 3), tabRows: { pinned: 2, unpinned: 4 } }, leaf([4], 4)), size: 500 }, orientation: 'VERTICAL', position: pos }
      ],
      activeGroup: 3
    }
    const remappedMixed = remapEditorGroups(mixed, v => v)!
    expect(remappedMixed).toEqual({
      root: split(leaf([0], 0), leaf([1], 1), leaf([2], 2), split({ ...leaf([3], 3), tabRows: { pinned: 2, unpinned: 4 } }, leaf([4], 4))),
      orientation: 'HORIZONTAL', width: 800, height: 600, activeGroup: 3
    })
    const rows = vi.fn()
    const restoredMixed = restoreEditorGroups(mixed, place => ['a', 'b', 'c', 'd', 'e'][place], id => ({ id }), rows) as unknown as Record<string, unknown>
    expect(restoredMixed).not.toHaveProperty('floatingGroups')
    expect(rows).toHaveBeenCalledWith('g4', { pinned: 2, unpinned: 4 })

    // Single-branch collapse when map drops siblings: surviving leaf drops item.root.size; nested branch unwraps & flips orientation.
    const collapsedLeaf: EditorGroupsLayout = {
      root: split(leaf([0], 0)), orientation: 'HORIZONTAL', width: 800, height: 600,
      floating: [{ root: { ...split(leaf([1], 1), leaf([2], 2)), size: 400 }, orientation: 'VERTICAL', position: pos }],
      activeGroup: 2
    }
    expect(remapEditorGroups(collapsedLeaf, place => place === 1 ? undefined : place === 2 ? 1 : place)).toEqual({
      root: split(leaf([0], 0), leaf([1], 1)), orientation: 'HORIZONTAL', width: 800, height: 600, activeGroup: 1
    })

    const nestedCollapse: EditorGroupsLayout = {
      root: split(leaf([0], 0)), orientation: 'HORIZONTAL', width: 800, height: 600,
      floating: [{ root: { ...split(leaf([1], 1), split(leaf([2], 2), leaf([3], 3))), size: 400 }, orientation: 'VERTICAL', position: pos }],
      activeGroup: 3
    }
    // Dropping leaf 1 leaves [split(2, 3)] whose orientation flips VERTICAL -> HORIZONTAL, splicing [2, 3] into root.
    expect(remapEditorGroups(nestedCollapse, place => place === 1 ? undefined : place > 1 ? place - 1 : place)).toEqual({
      root: split(leaf([0], 0), leaf([1], 1), leaf([2], 2)), orientation: 'HORIZONTAL', width: 800, height: 600, activeGroup: 2
    })
    // Dropping grid leaf 0 before active floating group shifts activeGroup; dropping active floating group falls back to 0.
    expect(remapEditorGroups(nestedCollapse, place => place === 0 ? undefined : place - 1)?.activeGroup).toBe(2)
    expect(remapEditorGroups(nestedCollapse, place => place === 3 ? undefined : place)?.activeGroup).toBe(0)
    expect(remapEditorGroups(nestedCollapse, () => undefined)).toBeUndefined()
  })

  it('restores migrated and nested unsized layouts into real Dockview with finite positive group sizes and clean round-trip', () => {
    const pos = { left: 20, top: 30, width: 300, height: 200 }
    const panel = (id: string) => ({ id, contentComponent: 'document', tabComponent: 'document', title: id, renderer: 'onlyWhenVisible' as const })
    const assertFiniteGroups = (restored: SerializedDockview, names: string[], expectedCount: number, expectedActive: number) => {
      const api = mountDockview(restored, 800, 600)
      expect(api.groups).toHaveLength(expectedCount)
      for (const group of api.groups) {
        expect(Number.isFinite(group.api.width) && group.api.width > 0, `${group.id} width`).toBe(true)
        expect(Number.isFinite(group.api.height) && group.api.height > 0, `${group.id} height`).toBe(true)
      }
      const json = api.toJSON()
      expect((json as unknown as { floatingGroups?: unknown[] }).floatingGroups ?? []).toEqual([])
      const recaptured = captureEditorGroups(json, id => {
        const idx = names.indexOf(id)
        return idx >= 0 ? idx : undefined
      })!
      expect(recaptured).toBeDefined()
      expect(editorGroupsLayoutSchema.safeParse(recaptured).success).toBe(true)
      expect(recaptured.activeGroup).toBe(expectedActive)
      return api
    }

    // 1. Mixed fixture (grid + same-orientation floating split + opposite-orientation unsized floating split).
    const mixed: EditorGroupsLayout = {
      root: split(leaf([0], 0)), orientation: 'HORIZONTAL', width: 800, height: 600,
      floating: [
        { root: { ...split(leaf([1], 1), leaf([2], 2)), size: 450 }, orientation: 'HORIZONTAL', position: pos },
        { root: { ...split({ ...leaf([3], 3), tabRows: { pinned: 2, unpinned: 4 } }, leaf([4], 4)), size: 500 }, orientation: 'VERTICAL', position: pos }
      ],
      activeGroup: 3
    }
    const mixedNames = ['a', 'b', 'c', 'd', 'e']
    const mixedApi = assertFiniteGroups(restoreEditorGroups(mixed, place => mixedNames[place], panel)!, mixedNames, 5, 3)
    expect(mixedApi.activeGroup?.id).toBe('g4')

    // 2. Complex nested unsized branch (parent root lacks size and deeper nested leaves lack size).
    const nestedUnsized: EditorGroupsLayout = layout(split(leaf([0]), { ...split(leaf([1]), split(leaf([2]), leaf([3]))), size: 500 }), { activeGroup: 2 })
    assertFiniteGroups(restoreEditorGroups(nestedUnsized, place => ['a', 'b', 'c', 'd'][place], panel)!, ['a', 'b', 'c', 'd'], 4, 2)

    // 3. Partial map dropping a grid leaf before an opposite-orientation floating split whose leaves lack size.
    const partialFloating: EditorGroupsLayout = {
      root: split(leaf([0], 0), leaf([1], 1)), orientation: 'HORIZONTAL', width: 800, height: 600,
      floating: [{ root: { ...split(leaf([2], 2), leaf([3], 3)), size: 300 }, orientation: 'VERTICAL', position: pos }],
      activeGroup: 2
    }
    const partialMap = [undefined, 'b', 'c', 'd']
    const partialApi = assertFiniteGroups(restoreEditorGroups(partialFloating, place => partialMap[place], panel)!, ['b', 'c', 'd'], 3, 1)
    expect(partialApi.activeGroup?.id).toBe('g2')

    // 4. Partial map dropping all grid leaves before an opposite-orientation floating split (unwraps & flips orientation).
    const onlyFloatingMap = [undefined, undefined, 'c', 'd']
    const onlyFloatingApi = assertFiniteGroups(restoreEditorGroups(partialFloating, place => onlyFloatingMap[place], panel)!, ['c', 'd'], 2, 0)
    expect(onlyFloatingApi.activeGroup?.id).toBe('g1')

    // 5. Zero-dimension saved grid resolves to positive fallback dimensions matching its sized children.
    const zeroGrid: EditorGroupsLayout = { root: split(leaf([0], 0), leaf([1], 1)), orientation: 'HORIZONTAL', width: 0, height: 0, activeGroup: 0 }
    const restoredZero = restoreEditorGroups(zeroGrid, place => ['a', 'b'][place], panel)!
    expect(restoredZero.grid.width).toBe(800)
    expect(restoredZero.grid.height).toBe(600)
    assertFiniteGroups(restoredZero, ['a', 'b'], 2, 0)
  })

  it('round-trips requested shelf heights through renamed groups and pruning', () => {
    const json = {
      grid: { orientation: 'HORIZONTAL', width: 800, height: 600, root: { type: 'branch', data: [
        { type: 'leaf', data: { id: 'old-grid', views: ['a'], activeView: 'a' } },
        { type: 'leaf', data: { id: 'old-default', views: ['b'], activeView: 'b' } },
        { type: 'leaf', data: { id: 'old-split', views: ['c'], activeView: 'c' } }
      ] } },
      panels: {}, activeGroup: 'old-split'
    } as unknown as SerializedDockview
    const preferences: Record<string, { pinned: number; unpinned: number }> = {
      'old-grid': { pinned: 2, unpinned: 80 }, 'old-default': { pinned: 1, unpinned: 1 }, 'old-split': { pinned: 7, unpinned: 3 }
    }
    const captured = captureEditorGroups(json, id => ({ a: 0, b: 1, c: 2 } as Record<string, number>)[id], group => preferences[group])!
    expect(captured.root).toEqual(split({ ...leaf([0], 0), tabRows: preferences['old-grid'] }, leaf([1], 1), { ...leaf([2], 2), tabRows: preferences['old-split'] }))
    const restoredRows = vi.fn()
    restoreEditorGroups(captured, place => ['x', 'y', 'z'][place], id => ({ id }), restoredRows)
    expect(restoredRows.mock.calls).toEqual([
      ['g1', preferences['old-grid']], ['g2', { pinned: 1, unpinned: 1 }], ['g3', preferences['old-split']]
    ])
    const pruned = remapEditorGroups(captured, place => place === 1 ? undefined : place)!
    expect(pruned.root).toEqual(split({ ...leaf([0], 0), tabRows: preferences['old-grid'] }, { ...leaf([2], 2), tabRows: preferences['old-split'] }))
    restoredRows.mockClear()
    restoreEditorGroups(captured, place => place === 1 ? undefined : ['x', 'y', 'z'][place], id => ({ id }), restoredRows)
    expect(restoredRows.mock.calls).toEqual([['g1', preferences['old-grid']], ['g2', preferences['old-split']]])
  })
})

function service() {
  const documents = { list: ['a', 'b', 'c'], active: 'b' }
  const docs = {
    getSnapshot: () => ({ documents: documents.list.map(id => ({ id })), activeId: documents.active }) as never,
    move: vi.fn((id: string, index: number) => { documents.list.splice(documents.list.indexOf(id), 1); documents.list.splice(index, 0, id); return true }),
    get: (_id: string) => undefined
  }
  const host: EditorGroupHost = { move: vi.fn(), focusGroup: vi.fn(), join: vi.fn(), capture: vi.fn(() => layout(split(leaf([0]), leaf([1])))), restore: vi.fn(), focusedDocument: vi.fn(() => 'c'), focusTab: vi.fn() }
  return { groups: new EditorGroupService(docs), docs, documents, host }
}
const twoGroups: EditorGroupSnapshot = { groups: [{ id: 'g1', documents: ['a', 'b'], active: 'b' }, { id: 'g2', documents: ['c'], active: 'c' }], activeGroup: 'g1' }

describe('the editor group service', () => {
  it('enables row actions in each direction using the requested tab’s own shelf', () => {
    const { groups, docs } = service(), adjust = vi.fn(), canAdjust = vi.fn((pinned: boolean, delta: 1 | -1) => pinned ? delta === -1 : delta === 1)
    vi.spyOn(docs, 'get').mockImplementation(id => id === 'a' ? { id, pinned: true } as never : id === 'b' ? { id } as never : undefined)
    groups.update(twoGroups)
    groups.registerTabRows('g1', adjust, canAdjust)
    expect(groups.canChangeTabRows('a')).toBe(true)
    expect(groups.canChangeTabRows('a', -1)).toBe(true)
    expect(groups.canChangeTabRows('a', 1)).toBe(false)
    expect(groups.canChangeTabRows('b', -1)).toBe(false)
    expect(groups.canChangeTabRows('b', 1)).toBe(true)
    expect(groups.canChangeTabRows('gone', 1)).toBe(false)
  })

  it('keeps each group’s requested heights, publishes real changes, and gives new groups the default', () => {
    const { groups } = service(), changed = vi.fn()
    groups.subscribe(changed)
    expect(groups.getTabRows('new')).toEqual({ pinned: 1, unpinned: 1 })
    groups.setTabRows('g1', { pinned: 3, unpinned: 80 })
    groups.setTabRows('g2', { pinned: 1, unpinned: 2 })
    groups.setTabRows('g1', { pinned: 3, unpinned: 80 })
    expect(changed).toHaveBeenCalledTimes(2)
    expect(groups.getTabRows('g1')).toEqual({ pinned: 3, unpinned: 80 })
    expect(groups.getTabRows('g2')).toEqual({ pinned: 1, unpinned: 2 })
    groups.forgetTabRows('g1')
    expect(groups.getTabRows('g1')).toEqual({ pinned: 1, unpinned: 1 })
    expect(groups.getTabRows('g2')).toEqual({ pinned: 1, unpinned: 2 })
    groups.setTabRows('g2', { pinned: 1, unpinned: 1 })
    groups.setTabRows('invalid', { pinned: Infinity, unpinned: -1 })
    expect(groups.getTabRows('invalid')).toEqual({ pinned: 1, unpinned: 1 })
    groups.dispose()
    expect(groups.getTabRows('g2')).toEqual({ pinned: 1, unpinned: 1 })
  })

  it('captures a single group when it has requested shelf heights and omits an ordinary single group', () => {
    const { groups, host } = service()
    const json = { grid: { orientation: 'HORIZONTAL', width: 800, height: 600, root: { type: 'branch', data: [{ type: 'leaf', data: { id: 'g1', views: ['a', 'b'], activeView: 'b' } }] } }, panels: {}, activeGroup: 'g1' } as unknown as SerializedDockview
    vi.mocked(host.capture).mockImplementation(place => captureEditorGroups(json, place, group => groups.getTabRows(group)))
    groups.attach(host)
    groups.update({ groups: [twoGroups.groups[0]], activeGroup: 'g1' })
    const place = (id: string) => ['a', 'b'].indexOf(id)
    expect(groups.capture(place)).toBeUndefined()
    groups.setTabRows('g1', { pinned: 2, unpinned: 80 })
    const captured = groups.capture(place)!
    expect(captured.root).toEqual(split({ ...leaf([0, 1], 1), tabRows: { pinned: 2, unpinned: 80 } }))
    expect(editorGroupsLayoutSchema.safeParse(captured).success).toBe(true)
    groups.setTabRows('g1', { pinned: 1, unpinned: 1 })
    expect(groups.capture(place)).toBeUndefined()
  })

  it('replaces old group preferences atomically when a restored layout reuses their ids', () => {
    const { groups } = service()
    groups.setTabRows('g1', { pinned: 5, unpinned: 8 })
    groups.setTabRows('old-float', { pinned: 2, unpinned: 4 })
    const changed = vi.fn(() => [groups.getTabRows('g1'), groups.getTabRows('g2')])
    groups.subscribe(changed)
    groups.restoreTabRows(new Map([['g1', { pinned: 1, unpinned: 1 }], ['g2', { pinned: 3, unpinned: 80 }]]))
    expect(changed).toHaveBeenCalledTimes(1)
    expect(changed.mock.results[0].value).toEqual([{ pinned: 1, unpinned: 1 }, { pinned: 3, unpinned: 80 }])
    expect(groups.getTabRows('old-float')).toEqual({ pinned: 1, unpinned: 1 })
    groups.restoreTabRows(new Map())
    expect(groups.getTabRows('g2')).toEqual({ pinned: 1, unpinned: 1 })
  })

  it('changes the requested document shelf and forgets disposed or replaced row layouts', () => {
    const { groups, docs } = service(), first = vi.fn(), second = vi.fn(), replacement = vi.fn()
    vi.spyOn(docs, 'get').mockImplementation(id => id === 'a' ? { id, pinned: true } as never : id === 'b' || id === 'c' ? { id } as never : undefined)
    groups.update(twoGroups)
    expect(groups.canChangeTabRows('a')).toBe(false)
    const registration = groups.registerTabRows('g1', first)
    groups.registerTabRows('g2', second)
    expect(groups.canChangeTabRows('a')).toBe(true)
    groups.changeTabRows('a', 1)
    groups.changeTabRows('b', -1)
    groups.changeTabRows('c', 1)
    expect(first.mock.calls).toEqual([[true, 1], [false, -1]])
    expect(second.mock.calls).toEqual([[false, 1]])
    expect(groups.canChangeTabRows('gone')).toBe(false)
    groups.changeTabRows('gone', 1)
    const latest = groups.registerTabRows('g1', replacement)
    registration.dispose()
    groups.changeTabRows('a', -1)
    expect(replacement).toHaveBeenCalledExactlyOnceWith(true, -1)
    latest.dispose()
    expect(groups.canChangeTabRows('a')).toBe(false)
    groups.dispose()
    expect(groups.canChangeTabRows('c')).toBe(false)
  })

  it('treats every document as one group without an editor area, moving along DocumentService\'s order', () => {
    const { groups, docs, documents } = service()
    expect(groups.count).toBe(1)
    expect(groups.groupOf('c')?.documents).toEqual(['a', 'b', 'c'])
    expect(groups.canMoveInGroup('a', -1)).toBe(false)
    groups.moveInGroup('a', 1)
    expect(docs.move).toHaveBeenCalledWith('a', 1)
    expect(documents.list).toEqual(['b', 'a', 'c'])
    // Splits and moves between groups need the editor area.
    expect(groups.canSplit('a')).toBe(false)
    expect(groups.canMoveToGroup('a', 1)).toBe(false)
    expect(groups.capture(() => 0)).toBeUndefined()
  })

  it('asks the editor area for splits, moves between groups, focus and join', () => {
    const { groups, host } = service()
    groups.attach(host)
    groups.update(twoGroups)
    expect(groups.count).toBe(2)
    groups.moveInGroup('a', 1)
    expect(host.move).toHaveBeenLastCalledWith('a', { group: 'g1', index: 1 })
    expect(groups.canSplit('c')).toBe(false)
    groups.split('b', 'down')
    expect(host.move).toHaveBeenLastCalledWith('b', { split: 'down', beside: 'g1' })
    groups.moveToGroup('b', 1)
    expect(host.move).toHaveBeenLastCalledWith('b', { group: 'g2' })
    expect(groups.canMoveToGroup('a', -1)).toBe(false)
    groups.moveToGroup('c', -1)
    expect(host.move).toHaveBeenLastCalledWith('c', { group: 'g1' })
    // Past the last group, into a new one on the right, but only when its own group keeps a tab.
    expect(groups.canMoveToGroup('c', 1)).toBe(false)
    groups.focusGroup(-1)
    expect(host.focusGroup).toHaveBeenLastCalledWith('g2')
    groups.join()
    expect(host.join).toHaveBeenCalledTimes(1)
    expect(groups.capture(() => 0)).toEqual(layout(split(leaf([0]), leaf([1]))))
  })

  it('names the next tab in its group as a closing one\'s successor', () => {
    const { groups, host } = service()
    // Without an editor area there are no groups to hand over within, and no tab has focus.
    expect(groups.successor('b')).toBeUndefined()
    expect(groups.focusedDocument()).toBeUndefined()
    groups.attach(host)
    groups.update(twoGroups)
    // The editor area says which tab has focus, which keys on a tab act on.
    expect(groups.focusedDocument()).toBe('c')
    expect(groups.successor('a')).toBe('b')
    expect(groups.successor('b')).toBe('a')
    expect(groups.successor('c')).toBeUndefined()
  })

  it('focuses an open document tab through its editor area and ignores a document that is gone', () => {
    const { groups, host, docs } = service()
    const get = vi.spyOn(docs, 'get').mockReturnValue({ id: 'a' } as never)
    groups.focusTab('a')
    expect(host.focusTab).not.toHaveBeenCalled()
    const attached = groups.attach(host)
    groups.focusTab('a')
    expect(host.focusTab).toHaveBeenCalledExactlyOnceWith('a')
    get.mockReturnValue(undefined)
    groups.focusTab('gone')
    expect(host.focusTab).toHaveBeenCalledTimes(1)
    attached.dispose()
    get.mockReturnValue({ id: 'a' } as never)
    groups.focusTab('a')
    expect(host.focusTab).toHaveBeenCalledTimes(1)
  })

  it('publishes only real changes, restores once the editor area attaches, and forgets the area when it goes', () => {
    const { groups, host } = service()
    const listener = vi.fn()
    groups.subscribe(listener)
    groups.restore(layout(split(leaf([0]), leaf([1]))), () => 'a')
    expect(host.restore).not.toHaveBeenCalled()
    const attached = groups.attach(host)
    expect(host.restore).toHaveBeenCalledTimes(1)
    groups.update(twoGroups)
    groups.update({ ...twoGroups, groups: twoGroups.groups.map(group => ({ ...group, documents: [...group.documents] })) })
    expect(listener).toHaveBeenCalledTimes(1)
    attached.dispose()
    expect(groups.getSnapshot().groups).toEqual([])
    expect(groups.canSplit('a')).toBe(false)
  })

  it('qualifies group ids by window and handles multi-window popout operations and guards', () => {
    expect(windowGroupId(undefined, '1')).toBe('main:1')
    expect(windowGroupId('win-1', '2')).toBe('win-1:2')
    expect(parseWindowGroupId('main:1')).toEqual({ localId: '1' })
    expect(parseWindowGroupId('win-1:2')).toEqual({ windowId: 'win-1', localId: '2' })
    expect(parseWindowGroupId(':2')).toEqual({ localId: '2' })
    expect(parseWindowGroupId('bare')).toEqual({ localId: 'bare' })

    const documents = { list: ['a', 'b', 'c', 'd', 'custom'] }
    const kinds = new Map<string, string>([['a', 'sql'], ['b', 'sql'], ['c', 'sql'], ['d', 'sql'], ['custom', 'tableDesigner']])
    const docs = {
      getSnapshot: () => ({ documents: documents.list.map(id => ({ id, kind: kinds.get(id) ?? 'sql' })), activeId: 'a', busy: false }),
      get: (id: string) => documents.list.includes(id) ? { id, kind: kinds.get(id) ?? 'sql' } : undefined,
      move: vi.fn(),
      subscribe: () => () => {}
    }
    const groups = new EditorGroupService(docs as never)
    const host: EditorGroupHost = {
      move: vi.fn(), focusGroup: vi.fn(), focusTab: vi.fn(), focusedDocument: () => 'a', join: vi.fn(), moveAllToMain: vi.fn(),
      capture: () => undefined, restore: vi.fn()
    }
    groups.attach(host)
    const multiWindow: EditorGroupSnapshot = {
      groups: [
        { id: 'main:1', documents: ['a', 'custom'], active: 'a' },
        { id: 'win-1:1', windowId: 'win-1', documents: ['b'], active: 'b' },
        { id: 'win-1:2', windowId: 'win-1', documents: ['c'], active: 'c' },
        { id: 'win-2:1', windowId: 'win-2', documents: ['d'], active: 'd' }
      ],
      activeGroup: 'win-1:1'
    }
    groups.update(multiWindow)

    expect(groups.windowOf('a')).toBeUndefined()
    expect(groups.windowOf('b')).toBe('win-1')
    expect(groups.isPoppedOut('a')).toBe(false)
    expect(groups.isPoppedOut('b')).toBe(true)
    expect(groups.windowCount()).toBe(2)
    expect(groups.groupsInWindow('win-1').map(group => group.id)).toEqual(['win-1:1', 'win-1:2'])

    // Text documents in Main or multi-tab popouts can pop out; custom documents and sole-tab popouts cannot.
    expect(groups.canPopOut('a')).toBe(true)
    expect(groups.canPopOut('custom')).toBe(false)
    expect(groups.canPopOut('a', { wholeGroup: true })).toBe(false)
    expect(groups.canPopOut('b')).toBe(true)
    expect(groups.canPopOut('d')).toBe(false)

    groups.popOut('a')
    expect(host.move).toHaveBeenLastCalledWith('a', { popOut: true })
    groups.moveToMainWindow('b')
    expect(host.move).toHaveBeenLastCalledWith('b', { moveToMain: true })
    groups.moveToWindow('a', 'win-1', { group: 'win-1:2', position: 'right' })
    expect(host.move).toHaveBeenLastCalledWith('a', { moveToWindow: 'win-1', group: 'win-1:2', position: 'right' })
    const callsBeforeCustom = (host.move as ReturnType<typeof vi.fn>).mock.calls.length
    groups.moveToWindow('custom', 'win-1')
    groups.moveToMainWindow('a')
    expect((host.move as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeCustom)
    groups.moveAllToMainWindow()
    expect(host.moveAllToMain).toHaveBeenCalledTimes(1)

    // Custom documents never traverse into popout groups via Move to Next/Previous Group.
    expect(groups.canMoveToGroup('custom', 1)).toBe(true) // splits right in Main (2 tabs in main:1)
    groups.moveToGroup('custom', 1)
    expect(host.move).toHaveBeenLastCalledWith('custom', { split: 'right', beside: 'main:1' })
    // Text documents traverse across windows.
    groups.moveToGroup('a', 1)
    expect(host.move).toHaveBeenLastCalledWith('a', { group: 'win-1:1' })

    // Join is scoped to the active window and passes that windowId to host.join.
    expect(groups.canJoin()).toBe(true) // win-1 has 2 groups
    groups.join()
    expect(host.join).toHaveBeenLastCalledWith('win-1')
    groups.update({ ...multiWindow, activeGroup: 'win-2:1' })
    expect(groups.canJoin()).toBe(false) // win-2 has 1 group
    groups.update({ ...multiWindow, activeGroup: 'main:1' })
    expect(groups.canJoin()).toBe(false) // main has 1 group

    // 64-total-group cap blocks splitting and net-new-group popOut even when per-window group count < 16.
    const totalCapped = Array.from({ length: editorGroupLimits.maxTotalGroups }, (_, i) => ({
      id: i === 0 ? 'main:1' : `w${Math.floor(i / 8)}:${i}`,
      windowId: i === 0 ? undefined : `w${Math.floor(i / 8)}`,
      documents: i === 0 ? ['a', 'b'] : [`d${i}`],
      active: i === 0 ? 'a' : `d${i}`
    }))
    groups.update({ groups: totalCapped, activeGroup: 'main:1' })
    expect(groups.canSplit('a')).toBe(false)
    expect(groups.canPopOut('a')).toBe(false)
    expect(groups.canPopOut('a', { wholeGroup: true })).toBe(true)

    // Closing the sole tab of a split group in a popout prefers its sibling split in the same popout window.
    groups.update(multiWindow)
    expect(groups.successor('b')).toBe('c')
    expect(groups.successor('c')).toBe('b')
    // Closing the sole tab of a popout window returns undefined so DocumentsService falls back.
    expect(groups.successor('d')).toBeUndefined()

    // Per-window split cap: 16 groups in Main do not block splitting inside win-1.
    const fullMainGroups = Array.from({ length: editorGroupLimits.groups }, (_, i) => ({ id: `main:${i + 1}`, documents: i === 0 ? ['a', 'custom'] : [`m${i}`], active: i === 0 ? 'a' : `m${i}` }))
    groups.update({ groups: [...fullMainGroups, { id: 'win-1:1', windowId: 'win-1', documents: ['b', 'c'], active: 'b' }], activeGroup: 'win-1:1' })
    expect(groups.canSplit('a')).toBe(false)
    expect(groups.canSplit('b')).toBe(true)

    // 16 popout windows hit the cap.
    const maxedPopouts = Array.from({ length: editorGroupLimits.windows }, (_, i) => ({ id: `w${i}:1`, windowId: `w${i}`, documents: [`d${i}`], active: `d${i}` }))
    groups.update({ groups: [{ id: 'main:1', documents: ['a'], active: 'a' }, ...maxedPopouts], activeGroup: 'main:1' })
    expect(groups.canPopOut('a')).toBe(false)

    // withTargetGroup scopes pendingTargetGroup and cleans up on throw.
    expect(groups.pendingTargetGroup()).toBeUndefined()
    expect(groups.withTargetGroup('win-1:2', () => groups.pendingTargetGroup())).toBe('win-1:2')
    expect(groups.pendingTargetGroup()).toBeUndefined()
    expect(() => groups.withTargetGroup('win-1:2', () => { throw new Error('boom') })).toThrow('boom')
    expect(groups.pendingTargetGroup()).toBeUndefined()
  })
})
