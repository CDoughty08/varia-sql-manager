// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDockview, type IContentRenderer, type SerializedDockview } from 'dockview-react'
import { captureEditorGroups, editorGroupLimits, editorGroupsLayoutSchema, layoutViews, parseWindowGroupId, remapEditorGroups, restoreEditorGroups, restoreEditorLayout, windowGroupId, type EditorGroupsLayout, type EditorPopoutWindow } from '../src/shared/editor-groups'
import { groupColumns, groupMinimumWidth } from '../src/renderer/src/editor-groups/layout-bounds'
import { EditorGroupService, mainWindowDocument, type EditorGroupHost, type EditorGroupSnapshot } from '../src/renderer/src/services/editor-groups'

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

describe('the document the main window shows', () => {
  const main = (id: string, active: string, activeInWindow = false) => ({ id, documents: [active], active, activeInWindow })
  const popped = { id: 'pop:1', documents: ['b'], active: 'b', windowId: 'pop', activeInWindow: true }
  it('is the active document, or its own while a query window is active', () => {
    expect(mainWindowDocument({ groups: [main('main:1', 'a', true)], activeGroup: 'main:1' }, 'custom')).toBe('custom')
    const split = [main('main:1', 'a'), main('main:2', 'c', true), popped]
    expect(mainWindowDocument({ groups: split, activeGroup: 'pop:1' }, 'b')).toBe('c')
    expect(mainWindowDocument({ groups: split, activeGroup: 'main:1' }, 'a')).toBe('a')
    expect(mainWindowDocument({ groups: [popped], activeGroup: 'pop:1' }, 'b')).toBe('')
  })
})

describe('the least width of an editor group', () => {
  it('counts the groups side by side, also through nested splits', () => {
    const documents = Array.from({ length: 5 }, (_, index) => `doc-${index}`)
    const columns = (root: EditorGroupsLayout['root'], orientation: 'HORIZONTAL' | 'VERTICAL') => {
      const restored = restoreEditorLayout(layout(root, { orientation }), place => documents[place], id => ({ id, contentComponent: 'document' }))!
      return groupColumns(mountDockview(restored.main!, 1200, 800).toJSON())
    }
    expect(columns(split(leaf([0])), 'HORIZONTAL')).toBe(1)
    expect(columns(split(leaf([0]), leaf([1]), leaf([2])), 'HORIZONTAL')).toBe(3)
    expect(columns(split(leaf([0]), leaf([1]), leaf([2])), 'VERTICAL')).toBe(1)
    // A column of two beside a column whose lower half is split again.
    expect(columns(split(split(leaf([0]), leaf([1])), split(leaf([2]), split(leaf([3]), leaf([4])))), 'HORIZONTAL')).toBe(3)
  })

  it('leaves room for a tab name beside the strip\'s buttons, and slack to move the dividers in a pane too narrow for that', () => {
    expect(groupMinimumWidth(1160, 2)).toBe(240)
    // The least window beside Object Explorer, or the whole of it: every number of groups down to Dockview's minimum can move.
    for (const [pane, columns] of [[746, 3], [746, 4], [1024, 4], [1024, 5]] as const) {
      const least = groupMinimumWidth(pane, columns)
      expect(least).toBeGreaterThan(100)
      expect(pane - least * columns, `${columns} groups in ${pane}px`).toBeGreaterThan(100)
    }
    expect(groupMinimumWidth(200, 4)).toBe(100)
  })
})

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

  it('validates multi-window OS query popout layouts and rejects duplicates, cap breaches, and invalid bounds', () => {
    const winA = '11111111-1111-4111-8111-111111111111'
    const winB = '22222222-2222-4222-8222-222222222222'
    const bounds = { x: 120, y: 80, width: 760, height: 560 }
    const popWin = (id: string, root: EditorGroupsLayout['root'], extra: Partial<EditorPopoutWindow> = {}): EditorPopoutWindow => ({
      id, root, orientation: 'HORIZONTAL', width: 760, height: 560, bounds, ...extra
    })
    // Valid multi-window layout with Main + 2 OS query windows (one nested split, one with tabRows).
    const valid = layout(split(leaf([0], 0)), {
      windows: [
        popWin(winA, split({ ...leaf([1, 2], 2), tabRows: { pinned: 2, unpinned: 3 } }, leaf([3], 3)), { activeGroup: 1 }),
        popWin(winB, split(leaf([4], 4)), { activeGroup: 0 })
      ],
      activeGroup: 2
    })
    expect(editorGroupsLayoutSchema.safeParse(valid).success).toBe(true)
    expect(layoutViews(valid)).toEqual([0, 1, 2, 3, 4])

    // All-popped-out layout (empty Main root) is valid when windows is non-empty, rejected when empty.
    expect(editorGroupsLayoutSchema.safeParse(layout(split(), { windows: [popWin(winA, split(leaf([0], 0)))], activeGroup: 0 })).success).toBe(true)
    expect(editorGroupsLayoutSchema.safeParse(layout(split())).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(), { windows: [] })).success).toBe(false)

    // Duplicate window IDs (including case-variant hex UUIDs), non-UUID ID, leaf root, empty window root, bad per-window/global activeGroup.
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([1]))), popWin(winA, split(leaf([2])))] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin('11111111-1111-4111-8111-11111111111a', split(leaf([1]))), popWin('11111111-1111-4111-8111-11111111111A', split(leaf([2])))] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin('not-a-uuid', split(leaf([1])))] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, leaf([1]))] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split())] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([1]), split()))] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([1])), { activeGroup: 1 })] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([1])), { activeGroup: -1 })] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([1])))], activeGroup: 2 })).success).toBe(false)
    // Mixing legacy floating groups (even empty floating: []) and OS query windows is rejected, as is an empty windows array.
    const legacyFloating = [{ root: leaf([1]), position: { left: 10, top: 10, width: 300, height: 200 } }]
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { floating: legacyFloating, windows: [popWin(winA, split(leaf([2])))] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { floating: [], windows: [popWin(winA, split(leaf([2])))] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [] })).success).toBe(false)
    // Strict extra fields on EditorPopoutWindow and EditorPopoutBounds are rejected.
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [{ ...popWin(winA, split(leaf([1]))), extra: 1 } as never] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([1])), { bounds: { ...bounds, extra: 1 } as never })] })).success).toBe(false)

    // Duplicate document places across Main + window and across two windows.
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([0])))] })).success).toBe(false)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([1]))), popWin(winB, split(leaf([1])))] })).success).toBe(false)

    // Bounds limits (integers only; minWidth 420, minHeight 280, maxSize 16000, coordinate +/-32000).
    for (const badBounds of [
      { ...bounds, width: 419 },
      { ...bounds, height: 279 },
      { ...bounds, width: 16_001 },
      { ...bounds, height: 16_001 },
      { ...bounds, x: 32_001 },
      { ...bounds, x: -32_001 },
      { ...bounds, y: 32_001 },
      { ...bounds, y: -32_001 },
      { ...bounds, x: 100.5 },
      { ...bounds, y: 80.25 },
      { ...bounds, width: 760.5 },
      { ...bounds, height: Number.NaN }
    ]) {
      expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, split(leaf([1])), { bounds: badBounds })] })).success).toBe(false)
    }

    // Per-window > 16 groups rejected; exact 16 windows allowed and > 16 windows rejected; depth > 8 rejected.
    const seventeenInOne = popWin(winA, split(...Array.from({ length: 17 }, (_, i) => leaf([i + 1]))))
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [seventeenInOne] })).success).toBe(false)
    const sixteenWindows = Array.from({ length: 16 }, (_, i) => popWin(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, split(leaf([i]))))
    expect(editorGroupsLayoutSchema.safeParse(layout(split(), { windows: sixteenWindows, activeGroup: 15 })).success).toBe(true)
    const seventeenWindows = [...sixteenWindows, popWin('00000000-0000-4000-8000-000000000016', split(leaf([16])))]
    expect(editorGroupsLayoutSchema.safeParse(layout(split(), { windows: seventeenWindows })).success).toBe(false)
    let deep: EditorGroupsLayout['root'] = leaf([1])
    for (let d = 0; d < editorGroupLimits.depth + 1; d++) deep = split(deep)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: [popWin(winA, deep)] })).success).toBe(false)
    // Total nodes > 128 across Main + windows (even with <= 64 leaves and depth <= 8) is rejected.
    const chain = (view: number) => split(split(split(split(split(split(leaf([view])))))))
    const overNodeBudget = Array.from({ length: 16 }, (_, w) =>
      popWin(`00000000-0000-4000-8000-${String(w).padStart(12, '0')}`, split(chain(w * 2), chain(w * 2 + 1)))
    )
    expect(editorGroupsLayoutSchema.safeParse(layout(split(), { windows: overNodeBudget })).success).toBe(false)

    // 4 windows x 16 groups = 64 total groups is allowed (with empty Main), and 1 Main + 63 window groups = 64 is allowed; 65 is rejected.
    const fourFullWindows = Array.from({ length: 4 }, (_, w) =>
      popWin(`00000000-0000-4000-8000-${String(w).padStart(12, '0')}`, split(...Array.from({ length: 16 }, (_, g) => leaf([w * 16 + g]))))
    )
    expect(editorGroupsLayoutSchema.safeParse(layout(split(), { windows: fourFullWindows, activeGroup: 63 })).success).toBe(true)
    const sixtyThreeWindowGroups = [
      ...fourFullWindows.slice(0, 3),
      popWin('00000000-0000-4000-8000-000000000003', split(...Array.from({ length: 15 }, (_, g) => leaf([48 + g]))))
    ]
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([63])), { windows: sixtyThreeWindowGroups, activeGroup: 63 })).success).toBe(true)
    expect(editorGroupsLayoutSchema.safeParse(layout(split(leaf([0])), { windows: fourFullWindows })).success).toBe(false)
  })

  it('remaps and restores multi-window split trees, per-window tabRows, orientation unwraps, and all-popped-out layouts', () => {
    const winA = '11111111-1111-4111-8111-111111111111'
    const winB = '22222222-2222-4222-8222-222222222222'
    const boundsA = { x: 100, y: 60, width: 760, height: 560 }
    const boundsB = { x: 900, y: 80, width: 640, height: 480 }
    const multi: EditorGroupsLayout = {
      root: split(leaf([0], 0)),
      orientation: 'HORIZONTAL',
      width: 800,
      height: 600,
      windows: [
        {
          id: winA,
          root: split(leaf([1], 1), split({ ...leaf([2], 2), tabRows: { pinned: 2, unpinned: 3 } }, leaf([3], 3))),
          orientation: 'HORIZONTAL',
          width: 760,
          height: 560,
          activeGroup: 2,
          bounds: boundsA
        },
        {
          id: winB,
          root: split(leaf([4], 4)),
          orientation: 'HORIZONTAL',
          width: 640,
          height: 480,
          activeGroup: 0,
          bounds: boundsB
        }
      ],
      activeGroup: 3
    }

    // Dropping doc 1 unwraps winA's nested split and flips its orientation HORIZONTAL -> VERTICAL; dropping doc 4 drops winB.
    const remapped = remapEditorGroups(multi, place => place === 1 || place === 4 ? undefined : place)!
    expect(remapped.windows).toHaveLength(1)
    expect(remapped.windows![0]).toMatchObject({
      id: winA,
      orientation: 'VERTICAL',
      activeGroup: 1,
      bounds: boundsA
    })
    expect(remapped.activeGroup).toBe(2)

    // restoreEditorLayout restores Main + winA + winB into real Dockview instances with finite positive sizes & per-window tabRows.
    const names = ['main-q', 'a1', 'a2', 'a3', 'b1']
    const rows = vi.fn()
    const panel = (id: string) => ({ id, contentComponent: 'document', tabComponent: 'document', title: id, renderer: 'onlyWhenVisible' as const })
    const restored = restoreEditorLayout(multi, place => names[place], panel, rows)!
    expect(restored.main).toBeDefined()
    expect(restored.windows).toHaveLength(2)
    expect(restored.activeWindowId).toBe(winA)
    expect(restored.activeDocumentId).toBe('a3')
    expect(restored.windows[0].bounds).toEqual(boundsA)
    expect(restored.windows[0].documents).toEqual(['a1', 'a2', 'a3'])
    expect(restored.windows[0].active).toBe('a3')
    expect(rows).toHaveBeenCalledWith(winA, 'g2', { pinned: 2, unpinned: 3 })
    const winApi = mountDockview(restored.windows[0].json, 760, 560)
    expect(winApi.groups).toHaveLength(3)
    for (const group of winApi.groups) {
      expect(Number.isFinite(group.api.width) && group.api.width > 0).toBe(true)
      expect(Number.isFinite(group.api.height) && group.api.height > 0).toBe(true)
    }

    // All-popped-out restore (dropping Main's sole doc 0) yields main: undefined while keeping both OS query windows.
    const allPopped = restoreEditorLayout(multi, place => place === 0 ? undefined : names[place], panel)!
    expect(allPopped.main).toBeUndefined()
    expect(allPopped.windows).toHaveLength(2)
    expect(allPopped.activeWindowId).toBe(winA)
    expect(allPopped.activeDocumentId).toBe('a3')
    expect(restoreEditorGroups({ ...multi, root: split(), activeGroup: 0 }, place => names[place], panel)).toBeUndefined()
    expect(remapEditorGroups(multi, () => undefined)).toBeUndefined()

    // Dropping Main's active group (global activeGroup = 0) when winA has activeGroup = 2 aligns global activeGroup with winA.activeGroup.
    const mainActiveMulti: EditorGroupsLayout = { ...multi, activeGroup: 0 }
    const droppedMain = restoreEditorLayout(mainActiveMulti, place => place === 0 ? undefined : names[place], panel)!
    expect(droppedMain.activeWindowId).toBe(winA)
    expect(droppedMain.activeDocumentId).toBe('a3')
    expect(droppedMain.windows[0].active).toBe('a3')
    expect(droppedMain.windows[0].json.activeGroup).toBe('g3')

    // Dropping all popout documents while Main survives omits `windows` completely (no empty array) and re-passes schema validation.
    const mainOnly = remapEditorGroups(multi, place => place === 0 ? 0 : undefined)!
    expect(mainOnly.windows).toBeUndefined()
    expect(editorGroupsLayoutSchema.safeParse(mainOnly).success).toBe(true)

    // captureEditorGroups sanitizes invalid grid dimensions, node sizes, and orientation.
    const dirtyJson = {
      grid: { orientation: 'BOGUS', width: -50, height: 99_999, root: { type: 'branch', size: Number.NaN, data: [{ type: 'leaf', size: -10, data: { id: 'g1', views: ['a'], activeView: 'a' } }] } },
      panels: {}, activeGroup: 'g1'
    } as unknown as SerializedDockview
    const sanitized = captureEditorGroups(dirtyJson, id => id === 'a' ? 0 : undefined)!
    expect(sanitized).toMatchObject({ orientation: 'HORIZONTAL', width: 0, height: 32_000 })
    expect(editorGroupsLayoutSchema.safeParse(sanitized).success).toBe(true)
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

  it('keeps a pending split on a quick restart, remapping skipped and no longer kept tabs without consuming the layout', () => {
    const { groups, host } = service()
    const saved = layout(split(leaf([0, 1], 1), leaf([2, 3], 2)), { activeGroup: 1 })
    const id = (index: number) => ['a', undefined, 'b', 'c'][index]
    groups.restore(saved, id)
    expect(groups.capture(key => key === 'a' ? 1 : key === 'b' ? 0 : undefined))
      .toMatchObject(layout(split(leaf([1]), leaf([0], 0)), { activeGroup: 1 }))
    groups.attach(host)
    expect(host.restore).toHaveBeenCalledExactlyOnceWith(saved, id)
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

  it('captures layouts with OS query windows even when Main has 0 or 1 groups and forwards close-flow hooks', () => {
    const { groups, host } = service()
    const prepareClose = vi.fn(), closeCancelled = vi.fn()
    const popoutWin: EditorPopoutWindow = {
      id: '11111111-1111-4111-8111-111111111111',
      root: split(leaf([0], 0)),
      orientation: 'HORIZONTAL',
      width: 760,
      height: 560,
      activeGroup: 0,
      bounds: { x: 100, y: 80, width: 760, height: 560 }
    }
    const allPoppedLayout: EditorGroupsLayout = layout(split(), { windows: [popoutWin], activeGroup: 0 })
    const extendedHost: EditorGroupHost = { ...host, capture: vi.fn(() => allPoppedLayout), prepareClose, closeCancelled }

    // Safe no-ops while detached.
    groups.prepareClose()
    groups.closeCancelled()
    expect(prepareClose).not.toHaveBeenCalled()
    expect(closeCancelled).not.toHaveBeenCalled()

    groups.attach(extendedHost)
    // Even with Main empty (0 groups in root) and default tabRows, capture() preserves the layout because windows is non-empty.
    expect(groups.capture(id => id === 'a' ? 0 : undefined)).toEqual(allPoppedLayout)
    // 1 default Main group + non-empty windows also preserves the layout; 1 default Main group without windows returns undefined.
    const oneMainOneWin: EditorGroupsLayout = layout(split(leaf([0], 0)), { windows: [{ ...popoutWin, root: split(leaf([1], 1)) }], activeGroup: 0 })
    vi.mocked(extendedHost.capture).mockReturnValueOnce(oneMainOneWin)
    expect(groups.capture(id => id === 'a' ? 0 : id === 'b' ? 1 : undefined)).toEqual(oneMainOneWin)
    vi.mocked(extendedHost.capture).mockReturnValueOnce(layout(split(leaf([0], 0))))
    expect(groups.capture(id => id === 'a' ? 0 : undefined)).toBeUndefined()

    groups.prepareClose()
    groups.closeCancelled()
    expect(prepareClose).toHaveBeenCalledTimes(1)
    expect(closeCancelled).toHaveBeenCalledTimes(1)
  })

  it('accepts generic EditorGroupDocuments with custom canPopOut and enforces global editor popout window cap', () => {
    const docs = [
      { id: 'pkg-1', pinned: false },
      { id: 'pkg-2', pinned: false },
      { id: 'locked-1', pinned: false }
    ]
    let globalWindows = 0
    const groups = new EditorGroupService(
      {
        getSnapshot: () => ({ documents: docs, activeId: 'pkg-1' }),
        get: id => docs.find(item => item.id === id),
        move: () => {},
        canPopOut: id => id !== 'locked-1'
      },
      { globalEditorWindowCount: () => globalWindows }
    )
    const host: EditorGroupHost = {
      move: vi.fn(),
      focusGroup: vi.fn(),
      join: vi.fn(),
      capture: vi.fn(() => undefined),
      restore: vi.fn(),
      focusedDocument: vi.fn(() => undefined),
      focusTab: vi.fn()
    }
    groups.attach(host)
    groups.update({
      groups: [
        { id: 'main:1', documents: ['pkg-1', 'locked-1'], active: 'pkg-1' },
        { id: 'win-1:1', windowId: 'win-1', documents: ['pkg-2'], active: 'pkg-2' }
      ],
      activeGroup: 'main:1'
    })

    // Custom canPopOut controls both popOut and cross-window move eligibility.
    expect(groups.canPopOut('pkg-1')).toBe(true)
    expect(groups.canPopOut('locked-1')).toBe(false)
    expect(groups.canPopOut('pkg-1', { wholeGroup: true })).toBe(false)
    expect(groups.canMoveToGroup('locked-1', 1)).toBe(true) // splits in Main instead of moving to popout
    groups.moveToWindow('locked-1', 'win-1')
    expect(host.move).not.toHaveBeenCalled()

    // Global 16-window cap across workspaces blocks popping out even when this workspace only has 1 popout.
    globalWindows = editorGroupLimits.windows - 1
    expect(groups.globalWindowCount()).toBe(editorGroupLimits.windows - 1)
    expect(groups.canPopOut('pkg-1')).toBe(true)
    globalWindows = editorGroupLimits.windows
    expect(groups.globalWindowCount()).toBe(editorGroupLimits.windows)
    expect(groups.canPopOut('pkg-1')).toBe(false)
    groups.popOut('pkg-1')
    expect(host.move).not.toHaveBeenCalled()
    groups.dispose()
  })
})
