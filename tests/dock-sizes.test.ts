// @vitest-environment happy-dom
import { createDockview, type DockviewApi, type SerializedDockview } from 'dockview-react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeReturnLocation } from '../src/renderer/src/dock/dock-chrome'
import { arrangeDock, dockAxis, dockLanding, dockLayout, fitDock, holdDockSizes, holdSavedWidths, keepDockSizes, sizeNow, widthToKeep, type DockPane } from '../src/renderer/src/dock/dock-sizes'
import type { Rect } from '../src/renderer/src/docking-guides'

type Side = 'left' | 'right' | 'top' | 'bottom'
/** A line of panes with their lengths; a line inside one runs across it. Tabs share a pane: 'a+b'. */
type Layout = readonly (readonly [pane: string | Layout, size: number])[]

const sides = ['left', 'right', 'top', 'bottom'] as const
const least: Record<string, readonly [number, number]> = { editor: [320, 180], explorer: [200, 100], properties: [260, 100], variables: [200, 160], search: [200, 160] }
const docks: { dispose(): void }[] = []
afterEach(() => { while (docks.length) docks.pop()!.dispose() })

/** A real Dockview of that size, whose panes have the workbench's least sizes. */
function dock(layout: Layout, width = 1440, height = 636): DockviewApi {
  const api = createDockview(document.createElement('div'), { proportionalLayout: false, createComponent: () => ({ element: document.createElement('div'), init: () => {} }) } as Parameters<typeof createDockview>[1])
  docks.push(api)
  api.layout(width, height)
  const views: string[] = []
  const node = ([pane, size]: Layout[number]): object => typeof pane === 'string'
    ? (views.push(...pane.split('+')), { type: 'leaf', size, data: { id: pane, views: pane.split('+'), activeView: pane.split('+')[0] } })
    : { type: 'branch', size, data: pane.map(node) }
  const root = { type: 'branch', size: height, data: layout.map(node) }
  const panels = Object.fromEntries(views.map(id => [id, { id, contentComponent: 'pane', title: id, minimumWidth: least[id]![0], minimumHeight: least[id]![1] }]))
  api.fromJSON({ grid: { root, width, height, orientation: 'HORIZONTAL' }, panels } as unknown as SerializedDockview)
  api.layout(width, height)
  return api
}

/** Where Dockview has each pane, from the sizes along its own lines. */
function boxes(api: DockviewApi): Record<string, Rect> {
  type Node = SerializedDockview['grid']['root']
  const found: Record<string, Rect> = {}, { root, orientation } = api.toJSON().grid
  const walk = (node: Node, box: Rect, across: boolean): void => {
    if (node.type === 'leaf') { for (const id of (node.data as { views: string[] }).views) found[id] = box; return }
    let at = 0
    for (const child of node.data as Node[]) {
      const size = child.size!
      walk(child, across ? { ...box, x: box.x + at, width: size } : { ...box, y: box.y + at, height: size }, !across)
      at += size
    }
    expect(at, 'a line fills its place').toBe(across ? box.width : box.height)
  }
  walk(root, { x: 0, y: 0, width: api.width, height: api.height }, orientation === 'HORIZONTAL')
  return found
}

const asked = (id: string, axis: string): number | undefined => axis === 'width' ? ({ explorer: 278, properties: 332, editor: 830 } as Record<string, number>)[id] : ({ variables: 240, search: 240 } as Record<string, number>)[id]
/** Drags the pane `id` to that side of `target`'s group, or of the whole dock; the preview the compass showed, and what came of it. */
function drop(api: DockviewApi, id: string, side: Side, target?: string) {
  const asks = (axis: 'width' | 'height') => axis === dockAxis(side) ? asked(id, axis) : undefined
  const panel = api.getPanel(id)!, onto = target === undefined ? undefined : api.getPanel(target)!.group
  const preview = dockLanding(api, [id], side, asks, { width: 0, height: 0 }, onto), settle = holdDockSizes(api, [id])
  const group = onto ?? api.addGroup({ direction: side === 'top' ? 'above' : side === 'bottom' ? 'below' : side })
  panel.api.moveTo({ group, position: onto ? side : 'center' })
  settle(asks)
  return { preview, after: boxes(api) }
}

const beside: Layout = [['explorer', 278], ['editor', 830], ['properties', 332]]
const under: Layout = [['explorer', 278], [[['editor', 396], ['variables', 240]], 830], ['properties', 332]]
const layouts: Record<string, Layout> = {
  beside, under,
  stacked: [[[['explorer', 236], ['search', 400]], 278], [[['editor', 396], ['variables', 240]], 830], ['properties', 332]],
  row: [['explorer', 278], [[['editor', 396], [[['variables', 415], ['search', 415]], 240]], 830], ['properties', 332]],
  tabbed: [['explorer', 278], ['editor', 830], ['properties+variables', 332]],
  'no editor': [['explorer', 278], ['properties', 1162]]
}

describe('dock pane sizes', () => {
  it.each(Object.keys(layouts))('lands every pane where the compass showed it, on each side of each other pane and of the dock: %s', name => {
    const all = Object.keys(boxes(dock(layouts[name]!)))
    for (const [width, height] of [[1440, 636], [1180, 560]] as const) for (const id of all) for (const target of [...all.filter(other => other !== id), undefined]) for (const side of sides) {
      const { preview, after } = drop(dock(layouts[name]!, width, height), id, side, target)
      expect(after[id], `${id} ${side} of ${target ?? 'the dock'} at ${width}`).toEqual(preview)
      for (const [pane, box] of Object.entries(after)) expect([pane, box.width >= least[pane]![0], box.height >= least[pane]![1]]).toEqual([pane, true, true])
    }
  })

  it('gives a pane docked on a side pane its size, and the editor gives and takes the room', () => {
    const size = (box: Rect | undefined) => [box?.width, box?.height]
    const below = drop(dock([['explorer', 278], [[['editor', 396], ['search', 240]], 830], ['properties', 332]]), 'search', 'bottom', 'properties').after
    expect([size(below.search), size(below.properties), size(below.explorer), size(below.editor)]).toEqual([[332, 240], [332, 396], [278, 636], [830, 636]])
    // The column keeps the width of the pane it began as.
    const column = drop(dock(beside), 'properties', 'bottom', 'explorer').after
    expect([size(column.explorer), column.properties!.width, column.editor!.width]).toEqual([[278, 318], 278, 1162])
    const row = drop(dock(under), 'properties', 'right', 'variables').after
    expect([size(row.properties), size(row.variables), size(row.explorer), size(row.editor)]).toEqual([[332, 240], [830, 240], [278, 636], [1162, 396]])
    // Wider than the pane it is dropped on, it takes the rest from the editor.
    const narrow = drop(dock(beside), 'properties', 'left', 'explorer')
    expect(narrow.preview).toEqual({ x: 0, y: 0, width: 332, height: 636 })
    expect([narrow.after.explorer, narrow.after.editor!.width]).toEqual([{ x: 332, y: 0, width: 278, height: 636 }, 830])
  })

  it('gives the room of a closed pane to the editor, also where its column is split, and takes it back', () => {
    const api = dock([['explorer', 278], [[['editor', 396], ['search', 240]], 414], ['properties', 332]], 1024)
    keepDockSizes(api, ['explorer'], () => api.getPanel('explorer')!.api.close())
    expect([boxes(api).editor!.width, boxes(api).search!.width, boxes(api).properties!.width]).toEqual([692, 692, 332])
    keepDockSizes(api, ['explorer'], () => {
      const panel = api.addPanel({ id: 'explorer', component: 'pane', minimumWidth: 200, minimumHeight: 100, position: { referencePanel: 'editor', direction: 'left' } })
      panel.group.api.moveTo({ position: 'left' })
    }, axis => axis === 'width' ? 278 : undefined)
    expect(Object.entries(boxes(api)).map(([id, box]) => [id, box.width]).sort()).toEqual([['editor', 414], ['explorer', 278], ['properties', 332], ['search', 414]])
  })

  it('fits every pane into a dock narrower than their least widths, and gives each the width it had back with the room', () => {
    for (const layout of [beside, under]) {
      const api = dock(layout)
      fitDock(api)
      const resize = (width: number) => { api.layout(width, 636); fitDock(api) }
      for (const width of [711, 494, 711]) {
        resize(width)
        // `boxes` checks that they fill the dock.
        const { explorer, editor, properties } = boxes(api)
        for (const [box, own] of [[explorer!, 200], [editor!, 320], [properties!, 260]] as const) expect(Math.abs(box.width - own * width / 780)).toBeLessThan(3)
      }
      resize(1440)
      expect(['explorer', 'editor', 'properties'].map(id => api.getPanel(id)!.group.minimumWidth)).toEqual([200, 320, 260])
      expect(['explorer', 'editor', 'properties'].map(id => boxes(api)[id]!.width)).toEqual([278, 830, 332])
    }
  })

  it('keeps the widths the user gave the panes through every width of the dock, one of them set in a narrow one too', () => {
    const api = dock(beside), widths = () => ['explorer', 'editor', 'properties'].map(id => boxes(api)[id]!.width)
    fitDock(api)
    // The shell may hear of a width before Dockview or after it.
    const before = (width: number) => { fitDock(api, width); api.layout(width, 636) }, after = (width: number) => { api.layout(width, 636); fitDock(api) }
    for (const resize of [before, after]) {
      const seen = [1200, 1000, 833, 694, 833, 1000, 1200, 1440].map(width => { resize(width); return widths() })
      expect(seen[0]).toEqual([278, 590, 332])
      expect(seen[2]![1]).toBe(320)
      expect(seen.slice(4)).toEqual([seen[2], seen[1], seen[0], [278, 830, 332]])
    }
    after(833)
    // What a drag of the line between Object Explorer and the editor does.
    for (const [id, width] of [['explorer', 220], ['editor', 353]] as const) api.getPanel(id)!.group.api.setSize({ width })
    fitDock(api)
    // What Object Explorer gives up goes to Properties first, which has less than the user gave it.
    expect(widths()).toEqual([220, 320, 293])
    after(694)
    after(1440)
    expect(widths()).toEqual([220, 888, 332])
  })

  it('lays the dock out once for each new size, and not again for what Dockview reports of it', () => {
    const api = dock(beside), layout = vi.spyOn(api, 'layout'), sized = vi.spyOn(api, 'toJSON')
    const calls = (work: () => void) => { layout.mockClear(); sized.mockClear(); work(); return [layout.mock.calls.length, sized.mock.calls.length] }
    fitDock(api)
    // Wide, squeezed and below the least widths; the new height goes with the width.
    for (const width of [1400, 1200, 833, 694, 1440]) {
      expect(calls(() => fitDock(api, width, 600)), `at ${width}`).toEqual([1, 1])
      expect([api.width, api.height]).toEqual([width, 600])
      expect(calls(() => fitDock(api)), `reported at ${width}`).toEqual([0, 0])
    }
    // Dockview laid it out first, and no least width changes with it.
    api.layout(1300, 600)
    expect(calls(() => fitDock(api))).toEqual([0, 1])
    expect(boxes(api).properties!.width).toBe(332)
  })

  it('gives a pane that only made way for another its own width back, but not one whose own line was dragged', () => {
    const wide: Layout = [['explorer', 278], ['editor', 822], ['properties', 600]]
    const column: Layout = [['explorer', 278], ['editor', 822], [[['properties', 300], ['variables', 336]], 600]]
    for (const [layout, last] of [[wide, 'properties'], [column, 'variables']] as const) {
      const api = dock(layout, 1700), widths = () => ['explorer', 'editor', last].map(id => boxes(api)[id]!.width)
      // What Dockview reports once the pointer lets go of a line.
      const drag = (sizes: Record<string, number>) => { for (const [id, width] of Object.entries(sizes)) api.getPanel(id)!.group.api.setSize({ width }); fitDock(api) }
      const resize = (width: number) => { api.layout(width, 636); fitDock(api) }
      fitDock(api)
      resize(1024)
      expect(widths()).toEqual([278, 320, 426])
      // The line beside Object Explorer, to the right: the editor has nothing left to give.
      drag({ explorer: 330, editor: 320 })
      expect(widths()).toEqual([330, 320, 374])
      resize(1700)
      expect(widths()).toEqual([330, 770, 600])
      resize(1024)
      expect(widths()).toEqual([330, 320, 374])
      // And back, which gives the room to the editor alone.
      drag({ explorer: 300, editor: 350 })
      resize(1700)
      expect(widths()).toEqual([300, 800, 600])
      resize(1024)
      // The line beside the last pane, to the right and then to the left past the editor.
      drag({ explorer: 300, editor: 424 })
      expect(widths()).toEqual([300, 424, 300])
      resize(1700)
      expect(widths()).toEqual([300, 1100, 300])
      resize(1024)
      drag({ explorer: 220, editor: 320 })
      expect(widths()).toEqual([220, 320, 484])
      resize(1700)
      expect(widths()).toEqual([300, 916, 484])
    }
  })

  it('gives a pane its own width back when the drag that pushed it is undone, and leaves none to jump on the next resize or restart', () => {
    const wide: Layout = [['explorer', 278], ['editor', 822], ['properties', 600]]
    const both: Layout = [['explorer', 278], ['search', 400], ['editor', 422], ['properties', 600]]
    const split: Layout = [['explorer', 278], [[[[['editor', 522], ['search', 300]], 396], ['variables', 240]], 822], ['properties', 600]]
    type Drag = Record<string, number>
    const cases: readonly (readonly [Layout, readonly (readonly [Drag, Drag])[]])[] = [
      [wide, [
        [{ explorer: 1000, editor: 320, properties: 380 }, { explorer: 1000, editor: 320, properties: 380 }],
        [{ explorer: 278, editor: 1042, properties: 380 }, { explorer: 278, editor: 822, properties: 600 }]
      ]],
      [both, [
        [{ explorer: 278, search: 200, editor: 320, properties: 902 }, { explorer: 278, search: 200, editor: 320, properties: 902 }],
        [{ explorer: 278, search: 200, editor: 822, properties: 400 }, { explorer: 278, search: 400, editor: 622, properties: 400 }]
      ]],
      [split, [
        [{ explorer: 700, properties: 420, editor: 320, search: 260 }, { explorer: 700, properties: 420, editor: 320, search: 260 }],
        [{ explorer: 278, properties: 420, editor: 742, search: 260 }, { explorer: 278, properties: 600, editor: 522, search: 300 }]
      ]]
    ]
    for (const [layout, drags] of cases) {
      const api = dock(layout, 1700)
      fitDock(api)
      for (const [to, settled] of drags) {
        const widths = (of = api) => Object.fromEntries(Object.keys(to).map(id => [id, boxes(of)[id]!.width]))
        // Twice, so that the panes set first keep what they were given.
        for (const [id, width] of [...Object.entries(to), ...Object.entries(to)]) api.getPanel(id)!.group.api.setSize({ width })
        expect(widths()).toEqual(to)
        fitDock(api)
        expect(widths()).toEqual(settled)
        for (const width of [1698, 1702, 1700]) {
          api.layout(width, 636)
          fitDock(api)
          for (const [id, now] of Object.entries(widths())) expect(Math.abs(now - settled[id]!), `${id} at ${width}`).toBeLessThanOrEqual(2)
        }
        expect(widths()).toEqual(settled)
        const saved = dockLayout(api), restored = dock(layout, 1700)
        restored.fromJSON(saved)
        restored.layout(1700, 636)
        holdSavedWidths(restored, saved)
        fitDock(restored)
        expect(widths(restored)).toEqual(settled)
        for (const of of [api, restored]) { of.layout(2600, 636); fitDock(of) }
        expect(widths(restored)).toEqual(widths())
        api.layout(1700, 636)
        fitDock(api)
      }
    }
  })

  it('lands a pane where the compass showed it, also where the move gives a squeezed one its own width back', () => {
    for (const target of ['explorer', 'variables']) {
      const api = dock(under)
      fitDock(api)
      api.layout(833, 636)
      fitDock(api)
      expect(boxes(api).explorer!.width).toBeLessThan(278)
      const { preview, after } = drop(api, 'properties', 'bottom', target)
      expect(after.properties).toEqual(preview)
      expect(after.explorer!.width).toBe(278)
      fitDock(api)
      expect(boxes(api)).toEqual(after)
    }
  })

  it('remembers the width the user gave a pane when it closes in a dock too narrow for it, and the room the editor had', () => {
    for (const id of ['explorer', 'editor', 'properties']) for (const reopenAt of [868, 1440]) {
      const api = dock(beside), group = () => api.getPanel(id)!.group
      fitDock(api)
      expect(widthToKeep(api, group())).toEqual({ size: group().api.width, total: 1440 })
      const resize = (width: number) => { api.layout(width, 636); fitDock(api) }
      resize(868)
      const kept = widthToKeep(api, group())
      expect(sizeNow(kept, 1440)).toBe({ explorer: 278, editor: 830, properties: 332 }[id])
      keepDockSizes(api, [id], () => api.getPanel(id)!.api.close())
      resize(reopenAt)
      const [referencePanel, direction] = id === 'explorer' ? ['editor', 'left'] as const : id === 'editor' ? ['explorer', 'right'] as const : ['editor', 'right'] as const
      keepDockSizes(api, [id], () => { api.addPanel({ id, component: 'pane', minimumWidth: least[id]![0], minimumHeight: least[id]![1], position: { referencePanel, direction } }) }, axis => axis === 'width' ? sizeNow(kept, api.width) : undefined)
      resize(1440)
      if (id !== 'editor') expect([id, reopenAt, ...['explorer', 'editor', 'properties'].map(pane => boxes(api)[pane]!.width)]).toEqual([id, reopenAt, 278, 830, 332])
    }
  })

  it('saves the widths the user gave the panes from a dock too narrow for them, and a layout loaded into one keeps them', () => {
    for (const [name, layout] of Object.entries(layouts)) {
      const api = dock(layout), whole = boxes(api), ids = Object.keys(whole).filter(id => id !== 'editor')
      fitDock(api)
      expect(dockLayout(api), name).toEqual(api.toJSON())
      for (const width of [833, 694]) {
        api.layout(width, 636)
        fitDock(api)
        const saved = dockLayout(api), small = dock(layout, width)
        small.fromJSON(saved)
        small.layout(width, 636)
        holdSavedWidths(small, saved)
        fitDock(small)
        small.layout(1440, 636)
        fitDock(small)
        const back = boxes(small)
        for (const id of ['explorer', 'properties'].filter(id => ids.includes(id))) expect([name, width, id, back[id]!.width]).toEqual([name, width, id, whole[id]!.width])
      }
    }
  })

  it('gives the room of a wider dock to the same pane after a restart in a narrow one, also without the editor', () => {
    const line: Layout = [['explorer', 278], ['search', 500], ['properties', 662]]
    const column: Layout = [['explorer', 278], ['search', 500], [[['properties', 396], ['variables', 240]], 662]]
    for (const layout of [line, column]) for (const width of [833, 900, 1100]) {
      const api = dock(layout), widths = (of: DockviewApi) => ['explorer', 'search', 'properties'].map(id => boxes(of)[id]!.width)
      const resize = (of: DockviewApi, to: number) => { of.layout(to, 636); fitDock(of) }
      fitDock(api)
      resize(api, width)
      const saved = dockLayout(api), restored = dock(layout, width)
      restored.fromJSON(saved)
      restored.layout(width, 636)
      holdSavedWidths(restored, saved)
      fitDock(restored)
      for (const to of [width, 1200, 1440, 2600]) {
        for (const of of [api, restored]) resize(of, to)
        expect(widths(restored), `${width} to ${to}`).toEqual(widths(api))
      }
      expect(widths(restored)).toEqual([278, 500, 1822])
    }
  })

  it('keeps every size when a drop or a refused move leaves the panes where they are', () => {
    for (const [name, layout] of Object.entries(layouts)) {
      const api = dock(layout), before = boxes(api)
      for (const { id } of api.panels) {
        const panel = api.getPanel(id)!
        // Its tab dropped back on its own header, on a free part of it, and a pop out that ends before anything closes.
        keepDockSizes(api, [id], () => panel.api.moveTo({ group: panel.group, position: 'center', index: 0 }))
        expect(boxes(api), `${id} on its own header: ${name}`).toEqual(before)
        keepDockSizes(api, [id], () => {})
        expect(boxes(api), `${id} left alone: ${name}`).toEqual(before)
      }
    }
  })

  it('keeps the editor wide when it is the one that is moved', () => {
    const { after } = drop(dock(beside), 'editor', 'bottom', 'explorer')
    expect([after.editor!.width, after.explorer!.width, after.properties!.width]).toEqual([1108, 1108, 332])
  })

  it('without the editor gives the room to the longest pane, and in a dock too small takes it from the newcomer first', () => {
    const pane = (width: number, least = 100): DockPane => ({ size: { width, height: 600 }, minimum: { width: least, height: 100 } })
    const line = { axis: 'width', children: ['a', 'b', 'c'] } as const
    const widths = (panes: Record<string, DockPane>, width: number, room?: string) => [...arrangeDock(line, new Map(Object.entries(panes)), { width, height: 600 }, room).values()].map(box => box.width)
    expect(widths({ a: pane(300), b: pane(500), c: pane(200) }, 1200)).toEqual([300, 700, 200])
    expect(widths({ a: pane(300), b: pane(500), c: pane(200) }, 1200, 'c')).toEqual([300, 500, 400])
    const moved: DockPane = { minimum: { width: 200, height: 100 }, wanted: () => 400 }
    expect(widths({ a: pane(300, 250), b: pane(500, 320), c: moved }, 900)).toEqual([300, 320, 280])
    expect(widths({ a: pane(300, 250), b: pane(500, 320), c: moved }, 780)).toEqual([260, 320, 200])
    // One that asks for nothing shares with the pane that gives the room.
    expect(widths({ a: pane(300), b: pane(600), c: { ...moved, wanted: () => undefined } }, 900)).toEqual([300, 300, 300])
  })
  it('restores a small pane at its size and one that had most of the dock with the room it has now', () => {
    expect(sizeNow({ size: 278, total: 1440 }, 1000)).toBe(278)
    expect(sizeNow({ size: 1162, total: 1440 }, 1000)).toBe(722)
  })
  it('takes a pane back to the workspace\'s edge only from along the whole of it', () => {
    type Box = readonly [x: number, y: number, right: number, bottom: number]
    const box = ([x, y, right, bottom]: Box) => ({ getBoundingClientRect: () => ({ x, y, right, bottom, width: right - x, height: bottom - y }) })
    const from = (id: string, ids: readonly string[], ...groups: readonly { readonly panes: readonly string[]; readonly at: Box }[]) => {
      const panels = groups.flatMap(({ panes, at }) => {
        const group = { element: box(at), panels: [] as unknown[] }
        group.panels = panes.map(pane => ({ id: pane, group, api: { location: { type: 'grid' } } }))
        return group.panels as { id: string }[]
      })
      const api = { panels, getPanel: (pane: string) => panels.find(panel => panel.id === pane) } as unknown as DockviewApi
      const { reference, position, edge } = computeReturnLocation(api, box([0, 0, 1440, 800]) as unknown as HTMLElement, id, ids)!
      return { reference, position, edge }
    }
    const explorer = { panes: ['explorer'], at: [0, 0, 278, 800] as Box }, editor = { panes: ['editor'], at: [278, 0, 1108, 800] as Box }, properties = { panes: ['properties'], at: [1108, 0, 1440, 800] as Box }
    expect(from('explorer', ['explorer'], explorer, editor, properties)).toEqual({ reference: 'editor', position: 'left', edge: true })
    expect(from('properties', ['properties'], explorer, editor, properties)).toEqual({ reference: 'editor', position: 'right', edge: true })
    // Between two others it is as tall as the workspace, but on no side of it: at the edge it would change places.
    expect(from('editor', ['editor'], explorer, editor, properties).edge).toBe(false)
    // At the edge, but only part of the way along it.
    const lower = { panes: ['search'], at: [0, 500, 278, 800] as Box }
    expect(from('search', ['search'], { panes: ['explorer'], at: [0, 0, 278, 500] }, lower, { panes: ['editor'], at: [278, 0, 1440, 800] })).toEqual({ reference: expect.any(String), position: expect.any(String), edge: false })
    // Alone it has nothing to go back beside; tabbed, it goes back among its tabs, unless they leave with it.
    expect(from('explorer', ['explorer'], { panes: ['explorer'], at: [0, 0, 1440, 800] }).reference).toBeUndefined()
    const both = { panes: ['explorer', 'results'], at: [0, 0, 278, 800] as Box }
    expect(from('explorer', ['explorer'], both, editor)).toMatchObject({ reference: 'results', position: 'center' })
    expect(from('explorer', ['explorer', 'results'], both, editor)).toMatchObject({ reference: 'editor', position: 'left' })
  })
  it('knows which way each side splits', () => {
    expect(['left', 'right', 'above', 'below', 'top', 'bottom', 'within', undefined].map(dockAxis)).toEqual(['width', 'width', 'height', 'height', 'height', 'height', undefined, undefined])
  })
})
