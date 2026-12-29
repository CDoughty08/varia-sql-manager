// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DockviewGroupPanel } from 'dockview-react'
import { domFocusAdapter, returnFocusTo } from '../src/renderer/src/core/focus'
import { GestureService } from '../src/renderer/src/core/gestures'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { QueryTab } from '../src/renderer/src/documents'
import TabShelves, { TabShelfLayout, type ShelfFeedback, type ShelfState, type ShelfTabItem } from '../src/renderer/src/editor-groups/TabShelves'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class TestStore<T> extends SnapshotStore<T> {
  set(value: T): void { this.publish(value) }
}

const frames = new Map<number, FrameRequestCallback>()
const observers: { notify(): void; disconnect: ReturnType<typeof vi.fn> }[] = []
const layouts: TabShelfLayout<QueryTab & ShelfTabItem>[] = []
let nextFrame = 0

function flushFrames(): void {
  const pending = [...frames.values()]
  frames.clear()
  for (const callback of pending) callback(performance.now())
}

function fixture(pinnedCount = 6, unpinnedCount = 6, restoredRows = { pinned: 1, unpinned: 1 }) {
  const tabs: QueryTab[] = [
    ...Array.from({ length: pinnedCount }, (_, index) => ({ id: `p${index + 1}`, name: `Pinned ${index + 1}`, pinned: true, dirty: false, savedVersionId: 1, database: '' })),
    ...Array.from({ length: unpinnedCount }, (_, index) => ({ id: `q${index + 1}`, name: `Query ${index + 1}`, dirty: false, savedVersionId: 1, database: '' }))
  ]
  const documents = new TestStore(tabs), tabRename = new TestStore({ id: '' }), theme = new TestStore(0)
  const element = document.createElement('div'), header = document.createElement('div'), list = document.createElement('div'), content = document.createElement('div')
  const size = { width: 570, height: 864 }
  header.className = 'dv-tabs-and-actions-container'
  element.append(header, content)
  header.append(list)
  list.style.setProperty('--varia-documentTab', '36px')
  Object.defineProperty(list, 'clientWidth', { configurable: true, get: () => size.width })
  Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => size.height })
  list.getBoundingClientRect = () => new DOMRect(20, 100, size.width, parseFloat(list.style.height) || 36)
  const nodes = new Map(tabs.map(tab => {
    const node = document.createElement('div'), content = document.createElement('div')
    node.className = 'dv-tab'
    node.tabIndex = -1
    node.setAttribute('role', 'tab')
    content.dataset.tabId = tab.id
    node.append(content)
    list.append(node)
    return [tab.id, node] as const
  }))
  document.body.append(element)
  const activeListeners = new Set<() => void>()
  const panels = tabs.map(tab => ({ id: tab.id }))
  const group = {
    id: 'g1',
    element, header: { element: header }, model: { tabsListElement: list }, panels,
    activePanel: panels[0], relayout: vi.fn(),
    api: { onDidActivePanelChange: (listener: () => void) => {
      activeListeners.add(listener)
      return { dispose: () => activeListeners.delete(listener) }
    } }
  }
  const keybindings = { controlWheelGesture: 1 as number | undefined }
  const storedRows = { ...restoredRows }
  const rowListeners = new Set<() => void>()
  const editorGroups = {
    getTabRows: vi.fn((_group: string) => ({ ...storedRows })),
    setTabRows: vi.fn((_group: string, rows: { pinned: number; unpinned: number }) => { Object.assign(storedRows, rows); rowListeners.forEach(listener => listener()) }),
    subscribe: vi.fn((listener: () => void) => { rowListeners.add(listener); return () => rowListeners.delete(listener) }),
    registerTabRows: vi.fn((_group: string, _adjust: (pinned: boolean, delta: 1 | -1) => void, _canAdjust?: (pinned: boolean, delta: 1 | -1) => boolean) => ({ dispose: vi.fn() }))
  }
  const workbench = {
    editorGroups,
    documents: { get: (id: string) => documents.getSnapshot().find(tab => tab.id === id), subscribe: documents.subscribe },
    tabRename, theme, keybindings, gestures: new GestureService('win32')
  } as unknown as Workbench
  const changed = vi.fn<(shelves: ShelfState<QueryTab & ShelfTabItem>[]) => void>()
  const feedback = vi.fn<(value: ShelfFeedback | undefined) => void>()
  const layout = new TabShelfLayout<QueryTab & ShelfTabItem>(group as unknown as DockviewGroupPanel, workbench, changed, feedback)
  layouts.push(layout)
  const shelves = () => changed.mock.lastCall![0]
  const shelf = (pinned: boolean) => shelves().find(value => value.pinned === pinned)!
  const visible = (pinned: boolean) => tabs.filter(tab => !!tab.pinned === pinned && !nodes.get(tab.id)!.hasAttribute('data-tab-overflow')).map(tab => tab.id)
  const wheel = (y: number, deltaY: number, options: WheelEventInit = {}, target: HTMLElement = list) => {
    const input = { bubbles: true, cancelable: true, ctrlKey: true, clientX: 40, clientY: 100 + y, deltaY, ...options }
    const event = new WheelEvent('wheel', input)
    // Happy DOM's WheelEvent omits the MouseEvent fields that Chromium supplies.
    Object.defineProperties(event, {
      ctrlKey: { value: input.ctrlKey }, clientX: { value: input.clientX }, clientY: { value: input.clientY }
    })
    target.dispatchEvent(event)
    return event
  }
  return {
    tabs, documents, tabRename, theme, element, list, header, content, nodes, group, keybindings, editorGroups, storedRows, layout, changed, feedback, size, shelves, shelf, visible, wheel,
    activate(id: string) {
      group.activePanel = panels.find(panel => panel.id === id)!
      activeListeners.forEach(listener => listener())
    },
    resize(width: number, height: number) {
      size.width = width
      size.height = height
      observers.forEach(observer => observer.notify())
      flushFrames()
    }
  }
}

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  vi.stubGlobal('ResizeObserver', class {
    readonly disconnect = vi.fn()
    constructor(notify: () => void) { observers.push({ notify, disconnect: this.disconnect }) }
    observe(): void {}
  })
})

afterEach(() => {
  layouts.splice(0).forEach(layout => layout.dispose())
  frames.clear()
  observers.length = 0
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('editor group tab shelves', () => {
  it('uses the tightened 196 px cell width target and 40 px default compact tab height', () => {
    const view = fixture(0, 4)
    view.list.style.removeProperty('--varia-documentTab')
    view.resize(784, 864)
    expect(view.shelf(false).cellWidth).toBe(196)
    expect(view.shelf(false).height).toBe(40)
    expect(view.nodes.get('q1')!.style.width).toBe('196px')
    expect(view.nodes.get('q1')!.style.height).toBe('40px')
  })

  it('uses the two-line document height for both shelves and every tab slot, independently of toolbar height', () => {
    const view = fixture()
    view.list.style.setProperty('--varia-documentTab', '44px')
    view.list.style.setProperty('--varia-bar', '36px')
    view.layout.refresh()
    expect(view.shelves().map(shelf => [shelf.top, shelf.height])).toEqual([[0, 44], [44, 44]])
    expect(view.nodes.get('q1')!.style.height).toBe('44px')
    expect(view.nodes.get('q1')!.style.top).toBe('44px')
    view.wheel(20, 40)
    expect(view.shelves().map(shelf => [shelf.top, shelf.height])).toEqual([[0, 88], [88, 44]])
    expect(view.nodes.get('q1')!.style.top).toBe('88px')
  })
  it('adds and removes rows independently over pinned and unpinned tabs, while ordinary wheel input only scrolls', () => {
    const view = fixture()
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    expect(view.wheel(18, 40).defaultPrevented).toBe(true)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([2, 1])
    view.wheel(90, 40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([2, 2])
    view.wheel(90, -40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([2, 1])
    view.wheel(18, -40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    expect(view.wheel(18, 80, { ctrlKey: false }).defaultPrevented).toBe(true)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
  })

  it('accumulates high-resolution wheel input and normalizes line and page deltas', () => {
    const view = fixture()
    for (let count = 0; count < 3; count++) view.wheel(18, 10)
    expect(view.shelf(true).rows).toBe(1)
    view.wheel(18, 10)
    expect(view.shelf(true).rows).toBe(2)
    view.wheel(18, -2, { deltaMode: 1 })
    expect(view.shelf(true).rows).toBe(1)
    view.wheel(18, 1, { deltaMode: 2 })
    expect(view.shelf(true).rows).toBe(2)
    expect(view.shelf(false).rows).toBe(1)
  })

  it('starts the ring of a tab after the divider over its edge, and gives the header the line under the pinned shelf', () => {
    const view = fixture(2, 6), inset = (side: string) => view.tabs.flatMap(tab => { const value = view.nodes.get(tab.id)!.style.getPropertyValue(`--tab-ring-${side}`); return value ? [`${tab.id} ${value}`] : [] })
    const line = () => [view.header.hasAttribute('data-shelf-line'), view.header.style.getPropertyValue('--tab-shelf-line')]
    // The editor groups' dock is a panel of the window's, and either can have a divider at the strip's edge.
    const [panels, editors] = ['outer', 'inner'].map(() => document.createElement('div'))
    panels.className = editors.className = 'dv-shell'
    document.body.append(panels)
    panels.append(editors)
    editors.append(view.element)
    view.header.getBoundingClientRect = () => new DOMRect(278, 100, 570, 72)
    const at = (...sashes: readonly [HTMLElement, DOMRect][]) => {
      document.querySelectorAll('.dv-sash').forEach(sash => sash.remove())
      for (const [dock, box] of sashes) {
        const sash = document.createElement('div')
        sash.className = 'dv-sash'
        sash.getBoundingClientRect = () => box
        dock.prepend(sash)
      }
      view.layout.refresh()
      return [inset('left'), inset('top')]
    }
    const beside = new DOMRect(276, 40, 4, 800), above = new DOMRect(278, 98, 570, 4)
    expect(at([panels, beside])).toEqual([['p1 2px', 'q1 2px'], []])
    expect(at([editors, beside], [editors, above])).toEqual([['p1 2px', 'q1 2px'], ['p1 2px', 'p2 2px']])
    // At the window's edges, and with dividers elsewhere only.
    expect(at([panels, new DOMRect(846, 40, 4, 800)], [editors, new DOMRect(278, 400, 570, 4)])).toEqual([[], []])
    expect(line()).toEqual([true, '35px'])
    // Scrolled to its end, a row's first whole tab can start a pixel in, with only the rest of it under the divider.
    view.resize(571, 864)
    view.activate('q6')
    expect(at([panels, beside])).toEqual([['p1 2px', 'q5 1px'], []])
    view.resize(570, 864)
    view.activate('p1')
    view.layout.setRows(false, 3)
    expect(at([panels, beside], [panels, above])).toEqual([['p1 2px', 'q1 2px', 'q3 2px', 'q5 2px'], ['p1 2px', 'p2 2px']])
    // A header taller than its group scrolls, and the line with it.
    view.resize(570, 72)
    view.activate('q6')
    expect([inset('top'), line()]).toEqual([['q3 2px', 'q4 2px'], [false, '-37px']])
    // One whose foot is the pinned shelf's has the line of the foot only.
    view.resize(570, 36)
    view.activate('p1')
    expect(line()).toEqual([false, '35px'])
    expect(fixture(0, 2).header.hasAttribute('data-shelf-line')).toBe(false)
  })

  it('scrolls every one-row tab horizontally without affecting the other shelf or native tab order', () => {
    const view = fixture(6, 32), original = [...view.list.children]
    expect(view.shelves().map(shelf => shelf.hidden.length)).toEqual([0, 0])
    expect(view.visible(false)).toHaveLength(32)
    const pinnedLeft = view.nodes.get('p1')!.style.left
    expect(view.wheel(54, 0, { ctrlKey: false, deltaX: 285 }).defaultPrevented).toBe(true)
    expect(view.nodes.get('q1')!.style.left).toBe('-285px')
    expect(view.nodes.get('p1')!.style.left).toBe(pinnedLeft)
    view.wheel(54, 0, { ctrlKey: false, deltaX: 1_000_000 })
    const last = view.nodes.get('q32')!
    expect(parseFloat(last.style.left) + parseFloat(last.style.width)).toBe(view.size.width)
    view.wheel(54, 0, { ctrlKey: false, deltaX: 1_000_000 })
    expect(parseFloat(last.style.left) + parseFloat(last.style.width)).toBe(view.size.width)
    view.wheel(54, 0, { ctrlKey: false, deltaX: -1_000_000 })
    expect(view.nodes.get('q1')!.style.left).toBe('0px')
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    expect([...view.list.children]).toEqual(original)
    for (const node of view.nodes.values()) expect(node.parentElement).toBe(view.list)
  })

  it('scrolls an activated, focused or renamed one-row tab into view without swapping slots', () => {
    const view = fixture(0, 32)
    const onScreen = (id: string) => {
      const node = view.nodes.get(id)!, left = parseFloat(node.style.left)
      expect(left).toBeGreaterThanOrEqual(0)
      expect(left + parseFloat(node.style.width)).toBeLessThanOrEqual(view.size.width)
    }
    view.activate('q32')
    onScreen('q32')
    view.resize(338, 864)
    onScreen('q32')
    view.resize(570, 864)
    view.nodes.get('q1')!.focus({ preventScroll: true })
    onScreen('q1')
    view.tabRename.set({ id: 'q20' })
    onScreen('q20')
    expect(view.shelf(false).hidden).toEqual([])
    expect(view.group.panels.map(panel => panel.id)).toEqual(view.tabs.map(tab => tab.id))
    expect(parseFloat(view.nodes.get('q21')!.style.left) - parseFloat(view.nodes.get('q20')!.style.left)).toBe(285)
  })

  it.each([false, true])('reveals an inactive one-row shelf\'s focused tab without selecting it (pinned: %s)', pinned => {
    const view = fixture(12, 12), active = pinned ? 'q1' : 'p1', focused = pinned ? 'p12' : 'q12'
    view.activate(active)
    const node = view.nodes.get(focused)!
    expect(parseFloat(node.style.left)).toBeGreaterThan(view.size.width)
    // Menus return focus to their context tab without choosing its document.
    node.focus({ preventScroll: true })
    expect(document.activeElement).toBe(node)
    expect(view.group.activePanel.id).toBe(active)
    expect(parseFloat(node.style.left)).toBeGreaterThanOrEqual(0)
    expect(parseFloat(node.style.left) + parseFloat(node.style.width)).toBeLessThanOrEqual(view.size.width)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
  })

  it.each([false, true])('keeps the inactive shelf\'s focused tab visible when its stack shrinks to one row (pinned: %s)', pinned => {
    const view = fixture(12, 12), active = pinned ? 'q1' : 'p1', focused = pinned ? 'p12' : 'q12'
    view.activate(active)
    view.layout.setRows(pinned, 4)
    const node = view.nodes.get(focused)!
    node.focus({ preventScroll: true })
    for (const rows of [3, 2, 1]) {
      view.layout.setRows(pinned, rows)
      expect(view.shelf(pinned).rows).toBe(rows)
      expect(document.activeElement).toBe(node)
      expect(view.group.activePanel.id).toBe(active)
    }
    expect(parseFloat(node.style.left)).toBeGreaterThanOrEqual(0)
    expect(parseFloat(node.style.left) + parseFloat(node.style.width)).toBeLessThanOrEqual(view.size.width)
  })

  it.each([false, true])('reveals a partially clipped tab after its pointer press ends (already active: %s)', async alreadyActive => {
    const view = fixture(0, 32), source = view.nodes.get('q3')!
    if (alreadyActive) {
      view.activate('q3')
      source.focus({ preventScroll: true })
      view.wheel(18, 0, { ctrlKey: false, deltaX: -100 })
    } else view.wheel(18, 0, { ctrlKey: false, deltaX: 100 })
    const pressedLeft = source.style.left
    expect(parseFloat(source.style.left) + parseFloat(source.style.width)).toBeGreaterThan(view.size.width)
    source.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, isPrimary: true }))
    source.focus({ preventScroll: true })
    view.activate('q3')
    // A press must not move native drag targets before Dockview finishes its release handlers.
    expect(source.style.left).toBe(pressedLeft)
    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, isPrimary: true }))
    expect(source.style.left).toBe(pressedLeft)
    await vi.waitFor(() => {
      flushFrames()
      expect(parseFloat(source.style.left)).toBeGreaterThanOrEqual(0)
      expect(parseFloat(source.style.left) + parseFloat(source.style.width)).toBeLessThanOrEqual(view.size.width)
    })
    expect(document.activeElement).toBe(source)
    expect(view.group.activePanel.id).toBe('q3')
  })

  it('reserves the final multirow cell for the exact number of omitted tabs', () => {
    const view = fixture(0, 32)
    view.layout.setRows(false, 3)
    expect(view.visible(false)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5'])
    expect(view.shelf(false).hidden.map(tab => tab.id)).toEqual(view.tabs.slice(5).map(tab => tab.id))
    expect(view.shelf(false).hidden).toHaveLength(27)
    view.activate('q32')
    expect(view.visible(false)).toEqual(['q1', 'q2', 'q3', 'q4', 'q32'])
    expect(view.shelf(false).hidden).toHaveLength(27)
    expect(new Set([...view.visible(false), ...view.shelf(false).hidden.map(tab => tab.id)]).size).toBe(32)
    view.layout.setRows(false, 1)
    expect(view.visible(false)).toHaveLength(32)
    expect(view.shelf(false).hidden).toEqual([])
    const selected = view.nodes.get('q32')!
    expect(parseFloat(selected.style.left)).toBeGreaterThanOrEqual(0)
    expect(parseFloat(selected.style.left) + parseFloat(selected.style.width)).toBeLessThanOrEqual(view.size.width)
  })

  it('keeps overflow reachable in a narrow one-column stack and removes it once every tab fits', () => {
    const view = fixture(0, 6)
    view.resize(100, 864)
    view.layout.setRows(false, 2)
    expect(view.visible(false)).toEqual(['q1'])
    expect(view.shelf(false).hidden).toHaveLength(5)
    view.activate('q6')
    expect(view.visible(false)).toEqual(['q6'])
    view.resize(1392, 864)
    expect(view.shelf(false).rows).toBe(1)
    expect(view.shelf(false).hidden).toEqual([])
  })

  it('expands the unpinned stack independently when there is only one pinned tab', () => {
    const view = fixture(1, 32)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    view.wheel(54, 40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 2])
    view.wheel(54, 40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 3])
    view.wheel(54, -40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 2])
  })

  it.each([false, true])('expands every tab in a short group without limiting the other shelf (stack pinned: %s)', pinned => {
    const view = pinned ? fixture(32, 1) : fixture(1, 32)
    view.resize(570, 72)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    for (let row = 2; row <= 16; row++) view.wheel(pinned ? 18 : 54, 40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual(pinned ? [16, 1] : [1, 16])
    expect(view.shelves().reduce((height, shelf) => height + shelf.height, 0)).toBe(612)
    expect(parseFloat(view.header.style.height)).toBe(72)
    expect(view.shelf(pinned).hidden).toEqual([])
    expect(view.shelf(pinned).limit).toBe(16)
    view.wheel(pinned ? 18 : 54, 40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual(pinned ? [16, 1] : [1, 16])
  })

  it('keeps both requested stack heights when their header is taller than the editor group', () => {
    const view = fixture(32, 32)
    view.layout.setRows(true, 12)
    view.layout.setRows(false, 16)
    view.resize(570, 72)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([12, 16])
    expect(view.shelves().reduce((height, shelf) => height + shelf.height, 0)).toBe(1008)
    expect(parseFloat(view.header.style.height)).toBe(72)
    expect(view.shelf(false).hidden).toEqual([])
    view.resize(570, 864)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([12, 16])
  })

  it('scrolls a full-height stack vertically so every expanded tab remains reachable', () => {
    const view = fixture(0, 32)
    view.resize(338, 72)
    view.layout.setRows(false, 32)
    expect(view.shelf(false).rows).toBe(32)
    expect(view.shelf(false).hidden).toEqual([])
    expect(parseFloat(view.header.style.height)).toBe(72)
    expect(view.wheel(18, 1_000_000, { ctrlKey: false }).defaultPrevented).toBe(true)
    expect(view.shelf(false).scrollTop).toBe(1080)
    const last = view.nodes.get('q32')!
    expect(parseFloat(last.style.top)).toBeGreaterThanOrEqual(0)
    expect(parseFloat(last.style.top) + parseFloat(last.style.height)).toBeLessThanOrEqual(72)
    view.wheel(18, -1_000_000, { ctrlKey: false })
    expect(view.shelf(false).scrollTop).toBe(0)
    expect(view.nodes.get('q1')!.style.top).toBe('0px')
    expect(view.shelf(false).rows).toBe(32)
  })

  it.each([
    ['horizontal', 120, 1, 0, -120],
    ['vertical', 1, 120, 120, 0]
  ] as const)('uses the dominant %s trackpad axis over a one-row shelf beside an oversized stack', (_axis, deltaX, deltaY, scrollTop, left) => {
    const view = fixture(6, 32)
    view.resize(338, 72)
    view.layout.setRows(false, 32)
    expect(view.wheel(18, deltaY, { ctrlKey: false, deltaX }).defaultPrevented).toBe(true)
    expect(view.shelf(true).scrollTop).toBe(scrollTop)
    expect(parseFloat(view.nodes.get('p1')!.style.left)).toBe(left)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 32])
  })

  it('scrolls selected, focused and renamed tabs into a tall stack viewport', () => {
    const view = fixture(0, 32)
    view.resize(338, 72)
    view.layout.setRows(false, 32)
    const onScreen = (id: string) => {
      const node = view.nodes.get(id)!, top = parseFloat(node.style.top)
      expect(top).toBeGreaterThanOrEqual(0)
      expect(top + parseFloat(node.style.height)).toBeLessThanOrEqual(72)
    }
    view.activate('q32')
    onScreen('q32')
    view.nodes.get('q1')!.focus({ preventScroll: true })
    onScreen('q1')
    view.tabRename.set({ id: 'q20' })
    onScreen('q20')
  })

  it('keeps the selected row visible when a tall stack viewport shrinks without changing width', () => {
    const view = fixture(0, 32)
    view.resize(338, 216)
    view.layout.setRows(false, 32)
    view.activate('q32')
    const selected = view.nodes.get('q32')!
    expect(parseFloat(selected.style.top) + parseFloat(selected.style.height)).toBeLessThanOrEqual(216)
    view.resize(338, 72)
    expect(view.shelf(false).rows).toBe(32)
    expect(parseFloat(selected.style.top)).toBeGreaterThanOrEqual(0)
    expect(parseFloat(selected.style.top) + parseFloat(selected.style.height)).toBeLessThanOrEqual(72)
  })

  it('keeps a focused inactive tab visible when a tab move changes its row', () => {
    const view = fixture(0, 32)
    view.resize(338, 72)
    view.layout.setRows(false, 32)
    const focused = view.nodes.get('q3')!
    focused.focus({ preventScroll: true })
    expect(view.group.activePanel.id).toBe('q1')
    expect(parseFloat(focused.style.top) + parseFloat(focused.style.height)).toBeLessThanOrEqual(72)
    const index = view.group.panels.findIndex(panel => panel.id === 'q3')
    view.group.panels.splice(index + 1, 0, view.group.panels.splice(index, 1)[0])
    view.documents.set([...view.tabs])
    flushFrames()
    expect(document.activeElement).toBe(focused)
    expect(parseFloat(focused.style.top)).toBeGreaterThanOrEqual(0)
    expect(parseFloat(focused.style.top) + parseFloat(focused.style.height)).toBeLessThanOrEqual(72)
  })

  it('keeps a focused inactive tab visible when a move crosses a one-row horizontal viewport', () => {
    const view = fixture(0, 32), focused = view.nodes.get('q3')!
    focused.focus({ preventScroll: true })
    expect(view.group.activePanel.id).toBe('q1')
    expect(parseFloat(focused.style.left) + parseFloat(focused.style.width)).toBeLessThanOrEqual(view.size.width)
    const index = view.group.panels.findIndex(panel => panel.id === 'q3')
    view.group.panels.splice(index + 1, 0, view.group.panels.splice(index, 1)[0])
    view.documents.set([...view.tabs])
    flushFrames()
    expect(document.activeElement).toBe(focused)
    expect(parseFloat(focused.style.left)).toBeGreaterThanOrEqual(0)
    expect(parseFloat(focused.style.left) + parseFloat(focused.style.width)).toBeLessThanOrEqual(view.size.width)
  })

  it('restores both saved heights and keeps the requested values when tabs fit fewer rows', () => {
    const view = fixture(32, 32, { pinned: 4, unpinned: 7 })
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([4, 7])
    expect(view.editorGroups.getTabRows).toHaveBeenCalledWith('g1')
    expect(view.editorGroups.setTabRows).not.toHaveBeenCalled()
    view.resize(7424, 72)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    expect(view.storedRows).toEqual({ pinned: 4, unpinned: 7 })
    view.layout.setRows(false, 2)
    expect(view.editorGroups.setTabRows).not.toHaveBeenCalled()
    view.resize(570, 72)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([4, 7])
    view.documents.set(view.tabs.filter(tab => tab.id === 'p1' || tab.id === 'q1'))
    flushFrames()
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    expect(view.storedRows).toEqual({ pinned: 4, unpinned: 7 })
    view.documents.set(view.tabs)
    flushFrames()
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([4, 7])
  })

  it('saves wheel and context-menu height changes and reports directional menu availability', () => {
    const view = fixture(1, 32)
    const [, adjust, canAdjust] = view.editorGroups.registerTabRows.mock.calls[0]
    expect(canAdjust).toBeTypeOf('function')
    expect(canAdjust!(true, 1)).toBe(false)
    expect(canAdjust!(true, -1)).toBe(false)
    expect(canAdjust!(false, 1)).toBe(true)
    expect(canAdjust!(false, -1)).toBe(false)
    view.wheel(54, 40)
    expect(view.storedRows).toEqual({ pinned: 1, unpinned: 2 })
    expect(view.editorGroups.setTabRows).toHaveBeenLastCalledWith('g1', { pinned: 1, unpinned: 2 })
    adjust(false, 1)
    expect(view.storedRows).toEqual({ pinned: 1, unpinned: 3 })
    expect(canAdjust!(false, -1)).toBe(true)
    view.layout.setRows(false, 16)
    expect(canAdjust!(false, 1)).toBe(false)
    expect(canAdjust!(false, -1)).toBe(true)
  })

  it('applies restored preferences published after the layout is registered', () => {
    const view = fixture(32, 32)
    view.editorGroups.setTabRows('g1', { pinned: 3, unpinned: 5 })
    flushFrames()
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([3, 5])
  })

  it('briefly reports row changes and restarts the dismissal timer after the latest gesture', () => {
    vi.useFakeTimers()
    const view = fixture(0, 6)
    view.wheel(18, 40)
    expect(view.feedback).toHaveBeenLastCalledWith(expect.objectContaining({ pinned: false, message: '2 rows' }))
    vi.advanceTimersByTime(1000)
    view.wheel(18, 40)
    expect(view.feedback).toHaveBeenLastCalledWith(expect.objectContaining({ pinned: false, message: '3 rows' }))
    vi.advanceTimersByTime(1000)
    expect(view.feedback).toHaveBeenLastCalledWith(expect.objectContaining({ message: '3 rows' }))
    vi.advanceTimersByTime(400)
    expect(view.feedback).toHaveBeenLastCalledWith(undefined)
  })

  it('explains natural tab-count bounds and clears the feedback timer on disposal', () => {
    vi.useFakeTimers()
    const view = fixture(1, 6)
    view.wheel(18, 40)
    expect(view.feedback).toHaveBeenLastCalledWith(expect.objectContaining({ pinned: true, message: 'All tabs fit in one row' }))
    view.wheel(18, -40)
    expect(view.feedback).toHaveBeenLastCalledWith(expect.objectContaining({ pinned: true, message: 'Minimum stack height · 1 row' }))
    view.layout.setRows(false, 3)
    view.layout.setRows(false, 4)
    expect(view.feedback).toHaveBeenLastCalledWith(expect.objectContaining({ pinned: false, message: 'All tabs fit · 3 rows' }))
    view.layout.dispose()
    const reports = view.feedback.mock.calls.length
    vi.advanceTimersByTime(2000)
    expect(view.feedback).toHaveBeenCalledTimes(reports)
  })

  it.each([
    ['vertical', 120, { ctrlKey: false }],
    ['horizontal', 0, { ctrlKey: false, deltaX: 120 }],
    ['Control', 120, { ctrlKey: true }]
  ] as const)('leaves %s wheel input inside an overflow list to that list', (_name, delta, options) => {
    const view = fixture(32, 32)
    view.layout.setRows(true, 2)
    const popup = document.createElement('div'), choice = document.createElement('button')
    popup.className = 'query-shelf-overflow'
    popup.setAttribute('popover', 'auto')
    popup.append(choice)
    view.list.append(popup)
    // The upper shelf's top-layer list overlaps the lower single-row shelf. A cached Control gesture must not own it.
    view.wheel(90, -40)
    const before = [...view.nodes.values()].map(node => [node.style.left, node.style.top])
    expect(view.wheel(90, delta, options, choice).defaultPrevented).toBe(false)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([2, 1])
    expect([...view.nodes.values()].map(node => [node.style.left, node.style.top])).toEqual(before)
  })

  it('retargets a stationary Ctrl-wheel gesture after pin membership changes', () => {
    const view = fixture(6, 32)
    view.layout.setRows(true, 2)
    view.wheel(54, -40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    view.documents.set(view.tabs.map((tab, index) => index < 5 ? { ...tab, pinned: false } : tab))
    flushFrames()
    expect(view.wheel(54, 40).defaultPrevented).toBe(true)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 2])
  })

  it('keeps row counts local to the editor group receiving the wheel event', () => {
    const first = fixture(), second = fixture()
    first.wheel(18, 40)
    expect(first.shelves().map(shelf => shelf.rows)).toEqual([2, 1])
    expect(second.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    second.wheel(54, 40)
    expect(first.shelves().map(shelf => shelf.rows)).toEqual([2, 1])
    expect(second.shelves().map(shelf => shelf.rows)).toEqual([1, 2])
  })

  it('caps rows only when every tab fits and restores the requested rows after a width change', () => {
    const view = fixture()
    view.layout.setRows(true, 100)
    view.layout.setRows(false, 100)
    expect(view.shelves().map(shelf => [shelf.rows, shelf.limit])).toEqual([[3, 3], [3, 3]])
    expect(view.header.style.height).toBe('216px')
    view.resize(570, 288)
    expect(view.shelves().map(shelf => [shelf.rows, shelf.limit])).toEqual([[3, 3], [3, 3]])
    expect(view.list.style.height).toBe('216px')
    view.resize(1034, 864)
    expect(view.shelves().map(shelf => [shelf.rows, shelf.limit])).toEqual([[2, 2], [2, 2]])
    view.resize(570, 864)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([3, 3])
    view.resize(570, 72)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([3, 3])
    expect(view.header.style.height).toBe('72px')
    expect(view.group.relayout).toHaveBeenCalled()
  })

  it('uses the whole shelf width for tabs, including narrow groups', () => {
    const view = fixture()
    for (const width of [240, 337, 338, 100]) {
      view.resize(width, 864)
      expect(view.nodes.get('p1')!.style.left).toBe('0px')
      expect(view.nodes.get('p1')!.style.width).toBe(`${width}px`)
      expect(view.shelves().every(shelf => shelf.hidden.length === 0)).toBe(true)
    }
    view.resize(240, 864)
    expect(view.nodes.get('p1')!.style.width).toBe('240px')
    view.layout.setRows(true, 2)
    view.layout.setRows(false, 3)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([2, 3])
  })

  it('keeps the selected and renamed tabs visible without reordering or reparenting native tabs', () => {
    const view = fixture()
    view.layout.setRows(true, 2)
    const order = view.group.panels.map(panel => panel.id), nativeOrder = [...view.list.children]
    view.activate('p5')
    view.tabRename.set({ id: 'p6' })
    expect(view.visible(true)).toEqual(['p1', 'p5', 'p6'])
    expect(view.shelf(true).hidden.map(tab => tab.id)).toEqual(['p2', 'p3', 'p4'])
    expect(view.group.panels.map(panel => panel.id)).toEqual(order)
    expect([...view.list.children]).toEqual(nativeOrder)
    for (const node of view.nodes.values()) expect(node.parentElement).toBe(view.list)
    expect(view.nodes.get('p5')!.style.left).toBe('285px')
    expect(view.nodes.get('p6')!.style.left).toBe('0px')
    expect(view.list.classList.contains('dv-tabs-container--wrap')).toBe(true)
  })

  it('prioritizes the selected tab over stale focus and the rename box over selection in a one-column group', () => {
    const view = fixture()
    view.resize(338, 864)
    view.layout.setRows(true, 2)
    view.nodes.get('p1')!.focus()
    view.activate('p5')
    expect(view.visible(true)).toEqual(['p5'])
    view.tabRename.set({ id: 'p6' })
    expect(view.visible(true)).toEqual(['p6'])
    expect(view.group.panels.map(panel => panel.id)).toEqual(view.tabs.map(tab => tab.id))
  })

  it('keeps a promoted drag destination in place while the native pointer press activates the source tab', async () => {
    const view = fixture()
    view.resize(338, 864)
    view.layout.setRows(true, 3)
    view.activate('p6')
    const source = view.nodes.get('p1')!, destination = view.nodes.get('p6')!
    const targetPosition = [destination.style.left, destination.style.top]
    expect(view.visible(true)).toEqual(['p1', 'p6'])
    source.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, isPrimary: true }))
    // Dockview activates a pressed tab before its native drag begins.
    view.activate('p1')
    view.documents.set([...view.tabs])
    flushFrames()
    expect(view.visible(true)).toEqual(['p1', 'p6'])
    expect([destination.style.left, destination.style.top]).toEqual(targetPosition)
    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, isPrimary: true }))
    // The native drop handler still sees the same target until the release event finishes.
    expect(view.visible(true)).toEqual(['p1', 'p6'])
    await Promise.resolve()
    flushFrames()
    // Chromium may run a microtask checkpoint between native pointerup listeners, before the drop has committed.
    expect(view.visible(true)).toEqual(['p1', 'p6'])
    await vi.waitFor(() => { flushFrames(); expect(view.visible(true)).toEqual(['p1', 'p2']) })
    expect(view.group.panels.map(panel => panel.id)).toEqual(view.tabs.map(tab => tab.id))
  })

  it.each(['pointercancel', 'blur'])('releases the pinned drag layout after %s', async release => {
    const view = fixture()
    view.resize(338, 864)
    view.layout.setRows(true, 3)
    view.activate('p6')
    view.nodes.get('p1')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, isPrimary: true }))
    view.activate('p1')
    expect(view.visible(true)).toEqual(['p1', 'p6'])
    if (release === 'blur') {
      const owner = view.list.ownerDocument.defaultView!, event = new Event('blur')
      // Match Chromium's window-blur target identity for the shared helper's window-only blur guard.
      Object.defineProperty(event, 'target', { value: owner })
      owner.dispatchEvent(event)
    }
    else document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, isPrimary: true }))
    await Promise.resolve()
    flushFrames()
    expect(view.visible(true)).toEqual(['p1', 'p6'])
    await vi.waitFor(() => { flushFrames(); expect(view.visible(true)).toEqual(['p1', 'p2']) })
    view.activate('p5')
    expect(view.visible(true)).toEqual(['p1', 'p5'])
  })

  it('keeps normal selection promotion available after a secondary tab press', () => {
    const view = fixture()
    view.resize(338, 864)
    view.layout.setRows(true, 3)
    view.activate('p6')
    view.nodes.get('p1')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2, pointerId: 1, isPrimary: true }))
    view.activate('p1')
    expect(view.visible(true)).toEqual(['p1', 'p2'])
  })

  it('keeps a stationary wheel gesture on its original shelf until Control is released and pressed again', () => {
    const view = fixture()
    view.layout.setRows(true, 3)
    view.layout.setRows(false, 3)
    // The pointer begins in the third pinned row. After it collapses, the unpinned shelf moves under that same point.
    view.wheel(90, -40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([2, 3])
    view.wheel(90, -40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 3])
    view.keybindings.controlWheelGesture = (view.keybindings.controlWheelGesture ?? 0) + 1
    view.wheel(90, -40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 2])
  })

  it('retargets the wheel to the section under the pointer when it moves', () => {
    const view = fixture()
    view.layout.setRows(true, 3)
    view.layout.setRows(false, 3)
    view.wheel(90, -40)
    view.wheel(90, -40, { clientX: 41 })
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([2, 2])
  })

  it('continues collapsing a single shelf after the stationary pointer is over the editor content', () => {
    const view = fixture(6, 0)
    view.layout.setRows(true, 3)
    view.wheel(90, -40)
    expect(view.shelf(true).rows).toBe(2)
    expect(view.wheel(90, -40, {}, view.content).defaultPrevented).toBe(true)
    expect(view.shelf(true).rows).toBe(1)
    view.keybindings.controlWheelGesture = (view.keybindings.controlWheelGesture ?? 0) + 1
    expect(view.wheel(90, 40, {}, view.content).defaultPrevented).toBe(false)
    expect(view.shelf(true).rows).toBe(1)
  })

  it('continues collapsing the lower shelf outside the header and gives editor wheel input back when the pointer moves', () => {
    const view = fixture()
    view.layout.setRows(false, 3)
    view.wheel(126, -40)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 2])
    expect(view.wheel(126, -40, {}, view.content).defaultPrevented).toBe(true)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
    expect(view.wheel(127, 40, {}, view.content).defaultPrevented).toBe(false)
    expect(view.shelves().map(shelf => shelf.rows)).toEqual([1, 1])
  })

  it('keeps overflow rectangles below every visible header row so native wrapped drag targets exclude them', () => {
    const view = fixture()
    view.resize(338, 864)
    view.layout.setRows(true, 3)
    view.activate('p6')
    expect(view.visible(true)).toEqual(['p1', 'p6'])
    for (const node of view.nodes.values()) {
      if (node.hasAttribute('data-tab-overflow')) expect(parseFloat(node.style.top)).toBeGreaterThan(view.size.height)
      else expect(parseFloat(node.style.top)).toBeLessThan(parseFloat(view.list.style.height))
    }
    view.resize(570, 288)
    for (const node of view.nodes.values()) {
      if (node.hasAttribute('data-tab-overflow')) expect(parseFloat(node.style.top)).toBeGreaterThan(view.size.height)
    }
  })

  it('keeps omitted native drag rectangles below the entire content of an oversized stack', () => {
    const view = fixture(32, 32)
    view.resize(338, 72)
    view.layout.setRows(true, 20)
    view.layout.setRows(false, 18)
    const contentHeight = view.shelves().reduce((height, shelf) => height + shelf.height, 0)
    expect(contentHeight).toBe(1368)
    expect(parseFloat(view.header.style.height)).toBe(72)
    for (const node of view.nodes.values()) {
      if (node.hasAttribute('data-tab-overflow')) expect(parseFloat(node.style.top)).toBeGreaterThan(contentHeight)
    }
  })

  it('promotes an overflow tab reached by native focus and prevents native scroll from displacing the shelf', () => {
    const view = fixture(), overflow = view.nodes.get('p6')!
    view.resize(338, 864)
    view.layout.setRows(true, 3)
    expect(overflow.hasAttribute('data-tab-overflow')).toBe(true)
    expect(parseFloat(overflow.style.left)).toBeGreaterThan(view.size.width)
    overflow.focus()
    expect(document.activeElement).toBe(overflow)
    expect(view.visible(true)).toEqual(['p1', 'p6'])
    expect(overflow.hasAttribute('data-tab-overflow')).toBe(false)
    expect(overflow.parentElement).toBe(view.list)
    view.list.scrollLeft = 900
    view.list.scrollTop = 60
    view.list.dispatchEvent(new Event('scroll'))
    expect([view.list.scrollLeft, view.list.scrollTop]).toEqual([0, 0])
  })

  it('disconnects its subscriptions, queued layout and native listeners when its group goes away', () => {
    const view = fixture()
    view.documents.set([...view.tabs])
    expect(frames.size).toBe(1)
    view.layout.dispose()
    expect(frames.size).toBe(0)
    expect(observers[0].disconnect).toHaveBeenCalledOnce()
    const updates = view.changed.mock.calls.length
    view.activate('p6')
    view.documents.set([])
    view.tabRename.set({ id: 'p5' })
    view.theme.set(1)
    flushFrames()
    expect(view.wheel(18, 40).defaultPrevented).toBe(false)
    expect(view.changed).toHaveBeenCalledTimes(updates)
  })

  it('re-emits shelf state when a hidden tab changes multiMode, enabled target count, or file path', () => {
    const view = fixture(0, 6)
    view.resize(570, 864)
    view.layout.setRows(false, 2)
    expect(view.shelf(false).hidden.map(tab => tab.id)).toEqual(['q4', 'q5', 'q6'])

    const updateHidden = (patch: Partial<QueryTab>) => {
      const next = view.documents.getSnapshot().map(tab => tab.id === 'q6' ? { ...tab, ...patch } : tab)
      view.documents.set(next)
      flushFrames()
    }

    let calls = view.changed.mock.calls.length
    // Change to same-engine multi-server with 2 enabled targets.
    updateHidden({
      multiMode: 'same',
      multiTargets: [
        { connectionId: 's1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 's2', provider: 'sqlserver', database: 'master', enabled: true }
      ]
    })
    expect(view.changed).toHaveBeenCalledTimes(++calls)

    // Toggle a target off (enabled count 2 -> 1).
    updateHidden({
      multiTargets: [
        { connectionId: 's1', provider: 'sqlserver', database: 'master', enabled: true },
        { connectionId: 's2', provider: 'sqlserver', database: 'master', enabled: false }
      ]
    })
    expect(view.changed).toHaveBeenCalledTimes(++calls)

    // Switch multiMode same -> cross.
    updateHidden({ multiMode: 'cross' })
    expect(view.changed).toHaveBeenCalledTimes(++calls)

    // Update file path on hidden tab.
    updateHidden({ file: { id: 'f1', name: 'audit.sql', path: 'C:/queries/audit.sql', encoding: 'utf8', readOnly: false } })
    expect(view.changed).toHaveBeenCalledTimes(++calls)
    expect(view.shelf(false).hidden.find(tab => tab.id === 'q6')?.file?.path).toBe('C:/queries/audit.sql')
  })

  it('formats singular and plural target counts cleanly in overflow tooltips (1 target vs 0/2 targets)', async () => {
    const view = fixture(0, 6, { pinned: 1, unpinned: 2 })
    // Dispose the fixture's standalone layout before mounting TabShelves on the same group.
    view.layout.dispose()
    view.documents.set(view.tabs.map(tab => {
      if (tab.id === 'q4') {
        return {
          ...tab,
          multiMode: 'same',
          multiTargets: [
            { connectionId: 's1', provider: 'sqlserver', database: 'master', enabled: true },
            { connectionId: 's2', provider: 'sqlserver', database: 'master', enabled: false }
          ]
        }
      }
      if (tab.id === 'q5') {
        return {
          ...tab,
          multiMode: 'same',
          multiTargets: [
            { connectionId: 's1', provider: 'sqlserver', database: 'master', enabled: true },
            { connectionId: 's2', provider: 'sqlserver', database: 'master', enabled: true }
          ]
        }
      }
      if (tab.id === 'q6') {
        return {
          ...tab,
          multiMode: 'same',
          multiTargets: [
            { connectionId: 's1', provider: 'sqlserver', database: 'master', enabled: false }
          ]
        }
      }
      return tab
    }))

    const workbench = {
      editorGroups: view.editorGroups,
      documents: { get: (id: string) => view.documents.getSnapshot().find(tab => tab.id === id), subscribe: view.documents.subscribe },
      tabRename: view.tabRename,
      theme: view.theme,
      keybindings: view.keybindings,
      gestures: new GestureService('win32')
    } as unknown as Workbench

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const origHidePopover = HTMLElement.prototype.hidePopover
    HTMLElement.prototype.hidePopover = vi.fn()
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench, children: createElement(TabShelves, { group: view.group as unknown as DockviewGroupPanel }) }))
      })
      const overflowButtons = [...view.list.querySelectorAll<HTMLButtonElement>('.query-shelf-overflow button')]
      expect(overflowButtons.map(button => [button.textContent, button.title])).toEqual([
        ['Query 4', 'Query 4 · 1 target'],
        ['Query 5', 'Query 5 · 2 targets'],
        ['Query 6', 'Query 6 · 0 targets']
      ])
    } finally {
      HTMLElement.prototype.hidePopover = origHidePopover
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('counts the tabs scrolled out of a one-row strip beside it, in a slot that is there either way, and lists them', async () => {
    const view = fixture(0, 3)
    const show = vi.fn()
    view.group.panels.forEach(panel => Object.assign(panel, { api: { setActive: () => show(panel.id) } }))
    const workbench = {
      editorGroups: view.editorGroups, documents: { get: (id: string) => view.documents.getSnapshot().find(tab => tab.id === id), subscribe: view.documents.subscribe },
      tabRename: view.tabRename, theme: view.theme, keybindings: view.keybindings, gestures: new GestureService('win32')
    } as unknown as Workbench
    const host = document.createElement('div'), root = createRoot(host), hidePopover = HTMLElement.prototype.hidePopover
    document.body.append(host)
    HTMLElement.prototype.hidePopover = vi.fn()
    try {
      const render = () => act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(TabShelves, { group: view.group as unknown as DockviewGroupPanel }) })) })
      await render()
      act(() => { view.resize(588, 864) })
      expect(host.querySelectorAll('.tab-strip-more')).toHaveLength(1)
      expect(host.querySelector('.tab-strip-more > button')).toBeNull()
      // Two of the three fit; the one shown is the first.
      act(() => { view.resize(392, 864) })
      const more = host.querySelector<HTMLButtonElement>('.tab-strip-more > button')!, list = host.querySelector('.tab-strip-more [popover]')!
      expect([more.textContent, more.getAttribute('aria-label'), more.getAttribute('popovertarget')]).toEqual(['1', 'Show 1 tab out of view', list.id])
      const listed = [...list.querySelectorAll('button')]
      expect(listed.map(button => button.textContent)).toEqual(['Query 3'])
      act(() => { listed[0]!.click() })
      expect(show).toHaveBeenCalledExactlyOnceWith('q3')
      // The last tab shown puts the first out of view; a second row shows them all but its own "N more".
      act(() => { view.activate('q3'); flushFrames() })
      expect([...list.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Query 1'])
      act(() => { view.wheel(5, 100); flushFrames() })
      expect(host.querySelector('.tab-strip-more > button')).toBeNull()
    } finally {
      HTMLElement.prototype.hidePopover = hidePopover
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('gives the keyboard to the shown tab when the count or list row that had it goes', async () => {
    const view = fixture(0, 4)
    const workbench = {
      editorGroups: view.editorGroups, documents: { get: (id: string) => view.documents.getSnapshot().find(tab => tab.id === id), subscribe: view.documents.subscribe },
      tabRename: view.tabRename, theme: view.theme, keybindings: view.keybindings, gestures: new GestureService('win32')
    } as unknown as Workbench
    const host = document.createElement('div'), root = createRoot(host), hidePopover = HTMLElement.prototype.hidePopover
    document.body.append(host)
    HTMLElement.prototype.hidePopover = vi.fn()
    try {
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(TabShelves, { group: view.group as unknown as DockviewGroupPanel }) })) })
      const shown = view.nodes.get('q1')!, count = () => host.querySelector<HTMLButtonElement>('.tab-strip-more > button')!, list = host.querySelector<HTMLElement>('.tab-strip-more [popover]')!
      const rows = () => [...list.querySelectorAll<HTMLButtonElement>('button')]
      act(() => { view.resize(392, 864) })
      count().focus()
      // It stays while the count does.
      act(() => { view.resize(588, 864) })
      expect([document.activeElement, count().textContent]).toEqual([count(), '1'])
      act(() => { view.resize(784, 864) })
      expect([document.activeElement, count()]).toEqual([shown, null])

      const matches = list.matches.bind(list)
      let open = true
      list.matches = ((selector: string) => selector === ':popover-open' ? open : matches(selector)) as typeof list.matches
      act(() => { view.resize(392, 864) })
      expect(rows().map(row => row.textContent)).toEqual(['Query 3', 'Query 4'])
      rows()[0]!.focus()
      // The next row takes over in a list that still has some.
      act(() => { view.resize(588, 864) })
      expect([document.activeElement, document.activeElement!.textContent]).toEqual([rows()[0], 'Query 4'])
      open = false
      act(() => { view.resize(784, 864) })
      expect([document.activeElement, rows()]).toEqual([shown, []])

      // A shelf's own "… N more" does the same.
      act(() => { view.resize(392, 864); view.wheel(5, 100); flushFrames(); view.resize(196, 864) })
      const more = view.list.querySelector<HTMLButtonElement>('.query-shelf-more')!
      more.focus()
      act(() => { view.resize(784, 864) })
      expect([document.activeElement, view.list.querySelector('.query-shelf-more')]).toEqual([shown, null])
      // Focus elsewhere is left alone.
      act(() => { view.resize(392, 864) })
      const outside = document.createElement('input')
      document.body.append(outside)
      outside.focus()
      act(() => { view.resize(784, 864) })
      expect(document.activeElement).toBe(outside)
    } finally {
      HTMLElement.prototype.hidePopover = hidePopover
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('gives a lone tab the count\'s place in a narrow group, and draws the strip\'s line to the group\'s edge', () => {
    const count = (tabs: number, width: number) => {
      const view = fixture(0, tabs)
      Object.defineProperty(view.element, 'clientWidth', { value: width })
      view.layout.refresh()
      return view.header.style.getPropertyValue('--tab-count-width')
    }
    // One tab is never out of view, so its name gets the room; the place comes back evenly as the group widens.
    expect([150, 240, 260, 280, 600].map(width => count(1, width))).toEqual(['0px', '0px', '20px', '40px', '40px'])
    expect(count(2, 150)).toBe('40px')
    const styles = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(styles).toMatch(/\.tab-strip-more \{[^}]*width: var\(--tab-count-width, 40px\)/)
    // Under the count and the group's buttons, which are not part of a shelf, at the bottom of a strip of any height, and as
    // borders: forced colors drop a shadow or gradient. Before the tabs, or a line would cover the foot of a tab's bar and ring.
    expect(styles).toMatch(/\.query-shelves-header::before \{[^}]*inset: 0; border-bottom: 1px solid var\(--varia-documentTabs-border\)/)
    expect(styles).toMatch(/\.query-shelves-header\[data-shelf-line\]::before \{ top: var\(--tab-shelf-line\); border-top: 1px solid var\(--varia-documentTabs-border\)/)
    expect(styles).not.toMatch(/\.query-shelves-header[^{]*::after/)
    // A shelf stands among the tabs, over those before it, so it draws no line of its own.
    expect(styles).not.toMatch(/\.query-shelf \{[^}]*border/)
    expect(styles).not.toMatch(/\.query-shelves-header[^{]*\{[^}]*(box-shadow|gradient)/)
  })

  it('marks the tabs in the last row of each shelf, which stand on its line', () => {
    const foot = (view: ReturnType<typeof fixture>) => view.tabs.filter(tab => view.nodes.get(tab.id)!.hasAttribute('data-shelf-foot')).map(tab => tab.id)
    // Two columns; a taller shelf's last slot is its list of hidden tabs.
    const view = fixture(3, 6, { pinned: 1, unpinned: 2 })
    expect(foot(view)).toEqual(['p1', 'p2', 'p3', 'q3'])
    view.editorGroups.setTabRows('g1', { pinned: 2, unpinned: 1 })
    flushFrames()
    expect(foot(view)).toEqual(['p3', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6'])
  })

  it('keeps each hidden tab\'s marks in the list, and moves through the list with the arrow keys', async () => {
    const view = fixture(0, 5, { pinned: 1, unpinned: 2 })
    view.layout.dispose()
    const doc = (index: number, extra: object = {}) => ({ id: `q${index}`, name: `Query ${index}.sql`, dirty: false, pinned: false, icon: 'query-tsql' as const, iconLabel: 'Query', tooltip: `Query ${index}.sql`, canPin: true, canRename: false, canPopOut: true, ...extra })
    const store = new TestStore({ documents: [1, 2, 3, 4, 5].map(index => doc(index, index === 4 ? { dirty: true, readOnly: true, dialect: 'tsql' } : {})), activeId: 'q1' })
    const adapter = {
      workspace: 'sql' as const, overflowNoun: 'query', editorGroups: view.editorGroups, store, get: (id: string) => store.getSnapshot().documents.find(item => item.id === id),
      useTabMarks: (id: string) => id === 'q4' ? { environment: 'Production', run: 'Executing' } : {}
    }
    const workbench = { editorGroups: view.editorGroups, documents: { get: () => undefined, subscribe: () => () => {} }, tabRename: view.tabRename, theme: view.theme, keybindings: view.keybindings, gestures: new GestureService('win32') } as unknown as Workbench
    const host = document.createElement('div'), root = createRoot(host), hidePopover = HTMLElement.prototype.hidePopover
    document.body.append(host)
    HTMLElement.prototype.hidePopover = vi.fn()
    try {
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(TabShelves, { group: view.group as unknown as DockviewGroupPanel, adapter }) })) })
      const opener = view.list.querySelector<HTMLButtonElement>('[data-shelf-controls="unpinned"] .query-shelf-more')!
      const list = view.list.querySelector<HTMLElement>('[data-shelf-controls="unpinned"] .query-shelf-overflow')!
      const rows = () => [...list.querySelectorAll<HTMLButtonElement>('button')], row = (name: string) => rows().find(item => item.getAttribute('aria-label') === name)!
      expect(rows().length).toBeGreaterThan(1)
      expect(row('Query 4.sql').getAttribute('aria-description')).toBe('Query. Production environment. Read-only. Executing. Unsaved changes')
      expect(['.tab-icon', '.tab-readonly', '.tab-running', '.environment-tag', '.dirty-dot'].map(mark => !!row('Query 4.sql').querySelector(mark))).toEqual([true, true, true, true, true])
      expect(row('Query 5.sql').getAttribute('aria-description')).toBe('Query')
      expect(row('Query 5.sql').querySelector('.tab-readonly, .tab-running, .environment-tag, .dirty-dot')).toBeNull()
      // A mark that changes while the tab is out of view changes in the list too.
      await act(async () => { store.set({ ...store.getSnapshot(), documents: store.getSnapshot().documents.map(item => item.id === 'q5' ? { ...item, dirty: true } : item) }); flushFrames() })
      expect(row('Query 5.sql').querySelector('.dirty-dot')).not.toBeNull()

      const matches = list.matches.bind(list)
      let open = false
      list.matches = ((selector: string) => selector === ':popover-open' ? open : matches(selector)) as typeof list.matches
      Object.defineProperty(opener, 'popoverTargetElement', { configurable: true, get: () => list })
      opener.addEventListener('click', () => { open = !open })
      const press = (key: string, extra: KeyboardEventInit = {}) => { const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }); act(() => { document.activeElement!.dispatchEvent(event) }); return event.defaultPrevented }
      const last = rows().length - 1, at = () => rows().indexOf(document.activeElement as HTMLButtonElement)
      opener.focus()
      expect([press('ArrowDown'), open, at()]).toEqual([true, true, 0])
      const walk = (['ArrowDown', 'End', 'ArrowDown', 'ArrowUp', 'Home'] as const).map(key => { press(key); return at() })
      expect(walk).toEqual([1, last, 0, last, 0])
      expect(press('ArrowDown', { ctrlKey: true })).toBe(false)
      // From the button of an open list, Up goes to its last tab without closing it.
      opener.focus()
      expect([press('ArrowUp'), open, at()]).toEqual([true, true, last])

      // The other workspace covers the list's while it is open: it would be open again on return.
      const layer = document.createElement('div'), hide = vi.mocked(HTMLElement.prototype.hidePopover), toggle = (newState: string) => list.dispatchEvent(Object.assign(new Event('beforetoggle'), { newState }))
      layer.className = 'workspace-layer'
      view.list.replaceWith(layer)
      layer.append(view.list)
      const cover = async (hidden: boolean) => { layer.setAttribute('data-workspace-hidden', String(hidden)); await new Promise(resolve => { setTimeout(resolve) }); return hide.mock.contexts.splice(0) }
      hide.mockClear()
      toggle('open')
      expect(await cover(true)).toEqual([list])
      toggle('closed')
      await cover(false)
      expect(await cover(true)).toEqual([])
    } finally {
      HTMLElement.prototype.hidePopover = hidePopover
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('batches geometric reads before style writes in refresh() and ignores inner tab mutations (dirty dots / spinners)', () => {
    const view = fixture(4, 6)
    view.resize(338, 288)
    view.layout.setRows(true, 1)
    view.layout.setRows(false, 2)
    // Spy on clientHeight reads vs style.left/top writes during a full refresh with both visible and overflow tabs.
    const events: string[] = []
    const origHeightDesc = Object.getOwnPropertyDescriptor(view.group.element, 'clientHeight')
    Object.defineProperty(view.group.element, 'clientHeight', {
      configurable: true,
      get: () => { events.push('read:clientHeight'); return view.size.height }
    })
    const trackedNodes = [...view.nodes.values()]
    const spies = trackedNodes.map(node => vi.spyOn(node, 'toggleAttribute').mockImplementation((name, force) => {
      events.push('write:attr')
      return Element.prototype.toggleAttribute.call(node, name, force)
    }))
    try {
      view.layout.refresh()
      const firstWrite = events.findIndex(e => e.startsWith('write:'))
      const lastRead = events.findLastIndex(e => e.startsWith('read:'))
      expect(firstWrite).toBeGreaterThan(0)
      expect(lastRead).toBeLessThan(firstWrite)
      expect(events.filter(e => e === 'read:clientHeight')).toHaveLength(1)
    } finally {
      spies.forEach(s => s.mockRestore())
      if (origHeightDesc) Object.defineProperty(view.group.element, 'clientHeight', origHeightDesc)
    }

    // Mutating inner tab elements (e.g., dirty dot or spinner span inside [data-tab-id]) does not schedule a layout refresh.
    frames.clear()
    const tabContent = view.nodes.get('p1')!.querySelector<HTMLElement>('[data-tab-id]')!
    const dirtyDot = document.createElement('span')
    dirtyDot.className = 'dirty-dot'
    tabContent.append(dirtyDot)
    dirtyDot.remove()
    // Allow MutationObserver microtasks to deliver.
    return Promise.resolve().then(() => {
      expect(frames.size).toBe(0)
      // Adding a new .dv-tab child directly under the list DOES schedule a single rAF layout refresh.
      const added = document.createElement('div')
      added.className = 'dv-tab'
      view.list.append(added)
      return Promise.resolve().then(() => {
        expect(frames.size).toBe(1)
        added.remove()
        flushFrames()
      })
    })
  })

  it('prefixes overflow popover IDs by workspace and uses adapter overflowNoun, overflowKey, and tooltip', async () => {
    const view = fixture(2, 6, { pinned: 2, unpinned: 2 })
    view.layout.dispose()

    const ssisDocs = new TestStore({
      documents: [
        ...Array.from({ length: 2 }, (_, i) => ({
          id: `p${i + 1}`,
          name: `PinnedPkg${i + 1}.dtsx`,
          dirty: false,
          pinned: true,
          icon: 'file' as const,
          iconLabel: 'SSIS Package',
          tooltip: `Solution A · PinnedPkg${i + 1}.dtsx`,
          overflowKey: `p:${i + 1}:v1`,
          canPin: true,
          canRename: false,
          canPopOut: true
        })),
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `q${i + 1}`,
          name: `Pkg${i + 1}.dtsx`,
          dirty: false,
          pinned: false,
          icon: 'file' as const,
          iconLabel: 'SSIS Package',
          tooltip: `Solution A · Pkg${i + 1}.dtsx`,
          overflowKey: `u:${i + 1}:v1`,
          canPin: true,
          canRename: false,
          canPopOut: true
        }))
      ],
      activeId: 'q1'
    })
    const adapter = {
      workspace: 'ssis' as const,
      overflowNoun: 'SSIS',
      editorGroups: view.editorGroups,
      store: ssisDocs,
      get: (id: string) => ssisDocs.getSnapshot().documents.find(doc => doc.id === id)
    }
    const workbench = {
      editorGroups: view.editorGroups,
      documents: { get: () => undefined, subscribe: () => () => {} },
      tabRename: view.tabRename,
      theme: view.theme,
      keybindings: view.keybindings,
      gestures: new GestureService('win32')
    } as unknown as Workbench

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const origHidePopover = HTMLElement.prototype.hidePopover
    HTMLElement.prototype.hidePopover = vi.fn()
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench,
          children: createElement(TabShelves, { group: view.group as unknown as DockviewGroupPanel, adapter })
        }))
      })
      const unpinnedMore = view.list.querySelector<HTMLButtonElement>('[data-shelf-controls="unpinned"] .query-shelf-more')!
      const unpinnedPopover = view.list.querySelector<HTMLDivElement>('[data-shelf-controls="unpinned"] .query-shelf-overflow')!
      expect(unpinnedMore.getAttribute('aria-label')).toBe('Show 3 more SSIS tabs')
      expect(unpinnedMore.getAttribute('popovertarget')).toBe('tab-overflow-ssis-g1-SSIS')
      expect(unpinnedPopover.id).toBe('tab-overflow-ssis-g1-SSIS')
      expect(unpinnedPopover.getAttribute('aria-label')).toBe('More SSIS tabs')
      const buttons = [...unpinnedPopover.querySelectorAll<HTMLButtonElement>('button')]
      expect(buttons.map(btn => [btn.textContent, btn.title])).toEqual([
        ['Pkg4.dtsx', 'Solution A · Pkg4.dtsx'],
        ['Pkg5.dtsx', 'Solution A · Pkg5.dtsx'],
        ['Pkg6.dtsx', 'Solution A · Pkg6.dtsx']
      ])

      // Updating overflowKey + tooltip re-emits overflow button tooltip cleanly without SQL fields.
      await act(async () => {
        const snap = ssisDocs.getSnapshot()
        ssisDocs.set({
          ...snap,
          documents: snap.documents.map(doc => doc.id === 'q6'
            ? { ...doc, tooltip: 'Solution B · Pkg6.dtsx', overflowKey: 'u:6:v2' }
            : doc)
        })
        flushFrames()
      })
      const updated = [...unpinnedPopover.querySelectorAll<HTMLButtonElement>('button')]
      expect(updated[2].title).toBe('Solution B · Pkg6.dtsx')
    } finally {
      HTMLElement.prototype.hidePopover = origHidePopover
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('keeps single-row document tabs wide up to 252 px when widening the window, shared across shelves, and holds width while pointer stays over strip after close (UI-303)', () => {
    const view = fixture(0, 4)
    // At 1440 px (~1008 px strip) and 1920 px (~1448 px strip), 4 tabs stay 252 px instead of shrinking to 206 px.
    view.resize(1008, 864)
    expect(view.shelf(false).cellWidth).toBe(252)
    expect(view.nodes.get('q1')!.style.width).toBe('252px')
    view.resize(1448, 864)
    expect(view.shelf(false).cellWidth).toBe(252)
    expect(view.nodes.get('q1')!.style.width).toBe('252px')

    // Six tabs in 1448 px share the free space (241 px each) rather than dropping to 7-column 206 px width.
    const mixed = fixture(2, 6)
    mixed.resize(1448, 864)
    expect(mixed.shelf(true).cellWidth).toBe(241)
    expect(mixed.shelf(false).cellWidth).toBe(241)
    expect(mixed.nodes.get('p1')!.style.width).toBe('241px')
    expect(mixed.nodes.get('q1')!.style.width).toBe('241px')

    // Closing a tab while the pointer is inside the strip holds tab widths stable until the pointer leaves.
    mixed.list.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false }))
    const removed = mixed.tabs.pop()!
    mixed.group.panels.pop()
    mixed.nodes.get(removed.id)!.remove()
    mixed.documents.set([...mixed.tabs])
    flushFrames()
    expect(mixed.shelf(false).cellWidth).toBe(241)
    expect(mixed.nodes.get('q1')!.style.width).toBe('241px')

    // Leaving the strip releases the hold and widens the remaining 5 tabs to 252 px.
    mixed.list.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false }))
    expect(mixed.shelf(false).cellWidth).toBe(252)
    expect(mixed.nodes.get('p1')!.style.width).toBe('252px')
    expect(mixed.nodes.get('q1')!.style.width).toBe('252px')
  })

  it('never makes tabs narrower as the strip widens while they fit in one row', () => {
    for (let count = 1; count <= 6; count++) {
      const view = fixture(0, count)
      let last = 0
      // Another column fits at each multiple of 196, so these are the widths on both sides of every step.
      for (const width of Array.from({ length: 35 }, (_, step) => step * 49).flatMap(at => [at - 1, at]).filter(at => at >= count * 196)) {
        view.resize(width, 864)
        const { cellWidth } = view.shelf(false)
        if (cellWidth < last || cellWidth > 252 || cellWidth * count > width) throw new Error(`${count} tabs: ${last} px, then ${cellWidth} px at ${width} px`)
        last = cellWidth
      }
      expect(last).toBe(252)
    }
    // A strip narrower than one tab holds it whole.
    const narrow = fixture(0, 1)
    narrow.resize(150, 864)
    expect(narrow.shelf(false).cellWidth).toBe(150)
  })

  describe('as tabs close and open', () => {
    const strip = (width: number, count: number, rows = 1) => {
      const view = fixture(0, count, { pinned: 1, unpinned: rows })
      view.resize(width, 864)
      const drawn = () => { flushFrames(); flushFrames(); return view.shelf(false).cellWidth }
      const box = (id: string) => { const { left, top, width } = view.nodes.get(id)!.style; return [parseFloat(left), parseFloat(top), parseFloat(width)] as const }
      return {
        view, drawn, box,
        ids: () => view.tabs.map(tab => tab.id),
        /** The tabs in view with their Close, left to right in each row. */
        shown: () => view.tabs.map(tab => tab.id).filter(id => { const [left, , wide] = box(id); return !view.nodes.get(id)!.hasAttribute('data-tab-overflow') && left + wide >= 24 && left + wide <= width + 1 }),
        /** The tab whose Close, the last 24 px of it, is at this place. */
        closeAt: (x: number, y: number) => view.tabs.map(tab => tab.id).find(id => { const [left, top, wide] = box(id); return !view.nodes.get(id)!.hasAttribute('data-tab-overflow') && top === y && x > left + wide - 24 && x < left + wide }),
        pointer: (type: 'pointerenter' | 'pointerleave') => { view.list.dispatchEvent(new PointerEvent(type)); return drawn() },
        /** Closes a tab as the workbench does: its panel goes at once and another tab becomes the active one, then a frame is drawn. */
        close: (id = view.tabs.at(-1)!.id, next?: string) => {
          const index = view.tabs.findIndex(tab => tab.id === id)
          view.tabs.splice(index, 1)
          view.group.panels.splice(index, 1)
          view.nodes.get(id)!.remove()
          view.nodes.delete(id)
          view.documents.set([...view.tabs])
          if (next) view.activate(next)
          return drawn()
        },
        open: () => {
          const id = `q${view.tabs.length + 1}`, node = document.createElement('div'), content = document.createElement('div')
          node.className = 'dv-tab'
          content.dataset.tabId = id
          node.append(content)
          view.list.append(node)
          view.nodes.set(id, node)
          view.group.panels.push({ id })
          view.tabs.push({ id, name: id, dirty: false, savedVersionId: 1, database: '' })
          view.documents.set([...view.tabs])
          view.activate(id)
          return drawn()
        }
      }
    }
    const strips = [[380, 380], [385, 385], [587, 293], [600, 200], [770, 256]] as const

    it.each(strips)('fills a %i px strip with whole tabs while they overflow, in one row and stacked', (width, wide) => {
      for (const rows of [1, 2, 3]) {
        const { view, box, shown, drawn } = strip(width, 12, rows), columns = Math.floor(width / 196)
        view.activate('q1')
        expect(drawn()).toBe(wide)
        expect(width - columns * wide).toBeLessThan(columns)
        expect(shown().slice(0, columns).map(id => box(id)[0])).toEqual(Array.from({ length: columns }, (_, index) => index * wide))
      }
    })

    it.each(strips)('brings the next Close under the pointer as tabs close from the left: a %i px strip', (width, wide) => {
      for (const rows of [1, 2]) for (const slot of Array.from({ length: Math.floor(width / 196) }, (_, index) => index)) {
        const { view, box, shown, pointer, close, closeAt, ids } = strip(width, 7, rows)
        view.activate('q1')
        pointer('pointerenter')
        const first = shown()[slot]!, [left, top] = box(first), at = left + wide - 12
        for (let current: string | undefined = first; current && ids().length > 1;) {
          const index = ids().indexOf(current), others = shown().filter(id => ids().indexOf(id) < index).map(id => [id, box(id)[0]])
          const next = rows === 1 ? ids()[index + 1] : undefined
          expect(close(current, ids().filter(id => id !== current)[0])).toBe(wide)
          if (rows === 1 && next) {
            expect(box(next)[0]).toBe(left)
            expect(closeAt(at, top)).toBe(next)
            expect(others.map(([id]) => [id, box(id as string)[0]])).toEqual(others)
          }
          // Stacked, a tab is in the place while there are as many as places up to it.
          if (rows > 1 && ids().length > slot) expect(closeAt(at, top)).toBeDefined()
          if (rows === 1 && !next) break
          current = closeAt(at, top)
        }
      }
    })

    it.each(strips)('brings the previous Close under the pointer as the last tab of a scrolled row closes: a %i px strip', (width, wide) => {
      const { box, pointer, close, view, ids, drawn } = strip(width, 6), columns = Math.floor(width / 196)
      view.activate('q6')
      pointer('pointerenter')
      const left = box('q6')[0]
      while (ids().length > columns) {
        expect(close(undefined, 'q1')).toBe(wide)
        // Tabs are whole pixels wide, so a full row can be a pixel or two short of the strip.
        expect(Math.abs(box(ids().at(-1)!)[0] - left)).toBeLessThan(columns)
      }
      // The active tab was left out of view until now, and the rest fits.
      pointer('pointerleave')
      expect(drawn()).toBe(Math.min(252, Math.floor(width / columns)))
      expect(box('q1')[0]).toBe(0)
    })

    it.each([587, 600, 770])('keeps the scroll position while a tab to the right can take the place of the closed one: a %i px strip', width => {
      const { view, box, shown, pointer, close, closeAt, ids } = strip(width, 7)
      view.activate('q7')
      pointer('pointerenter')
      // The row is scrolled to its end, so what closes here leaves room after the last tab.
      const first = shown()[0]!, [left, top, wide] = box(first)
      for (let current = first; current !== 'q7';) {
        const next = ids()[ids().indexOf(current) + 1]!
        expect(close(current)).toBe(wide)
        view.layout.refresh()
        expect(box(next)[0]).toBe(left)
        expect(closeAt(left + wide - 12, top)).toBe(next)
        current = next
      }
      // Nothing is left to its right: the tabs before it come back in, a whole one at its place.
      close('q7', 'q1')
      expect(box(ids().at(-1)!)[0]).toBe(left)
      pointer('pointerleave')
      expect(box('q1')[0]).toBe(0)
    })

    it('moves nothing for a tab that closes out of view, nor to show the tab that becomes the active one, until the pointer leaves', () => {
      const { view, box, pointer, close, drawn } = strip(587, 8)
      view.activate('q6')
      pointer('pointerenter')
      const places = () => ['q5', 'q6'].map(id => box(id)[0])
      const before = places()
      expect(before).toEqual([1, 294])
      close('q2')
      expect(places()).toEqual(before)
      close('q7', 'q1')
      expect(places()).toEqual(before)
      view.layout.refresh()
      expect(places()).toEqual(before)
      // Nor does the keyboard that leaves a tab for the editor.
      view.nodes.get('q6')!.focus({ preventScroll: true })
      expect(places()).toEqual(before)
      view.nodes.get('q6')!.blur()
      view.layout.refresh()
      expect(places()).toEqual(before)
      // Choosing a tab from the keyboard still brings it into view.
      view.activate('q3')
      expect(box('q3')[0]).toBe(0)
      close('q4', 'q1')
      expect(box('q3')[0]).toBe(0)
      pointer('pointerleave')
      expect(drawn()).toBe(293)
      expect(box('q1')[0]).toBe(0)
    })

    it('stays where it was scrolled when the keyboard leaves a tab out of view for the first close', () => {
      const { view, box, pointer, close, drawn } = strip(587, 8)
      view.activate('q1')
      view.nodes.get('q1')!.focus({ preventScroll: true })
      pointer('pointerenter')
      view.wheel(10, 0, { ctrlKey: false, deltaX: 100_000 })
      const places = () => ['q6', 'q7', 'q8'].map(id => box(id)[0]), before = places()
      expect(before.slice(1)).toEqual([1, 294])
      // The close gives the keyboard to the editor first, and the tab goes once its session has ended.
      view.nodes.get('q1')!.blur()
      view.layout.refresh()
      drawn()
      expect(places()).toEqual(before)
      close('q7')
      expect([box('q6')[0], box('q8')[0]]).toEqual([before[0], before[1]])
      // The keyboard on a tab out of view still brings it in.
      view.nodes.get('q2')!.focus({ preventScroll: true })
      expect(box('q2')[0]).toBe(0)
    })

    it('stays on the rows it was scrolled to when the keyboard leaves a tab above them', () => {
      const { view, box, drawn } = strip(600, 12, 4)
      view.size.height = 72
      view.activate('q1')
      view.nodes.get('q1')!.focus({ preventScroll: true })
      drawn()
      view.wheel(10, 1000, { ctrlKey: false })
      const top = box('q12')[1]
      expect(box('q1')[1]).toBeLessThan(0)
      view.nodes.get('q1')!.blur()
      view.layout.refresh()
      expect(box('q12')[1]).toBe(top)
    })

    describe.each([['one row', 1], ['stacked rows', 4]] as const)('when the keyboard comes back to a tab out of view, in %s', (_name, rows) => {
      const scrolledAway = () => {
        const shelf = strip(600, 12, rows), { view, box } = shelf, axis = rows === 1 ? 0 : 1
        if (rows > 1) view.size.height = 72
        view.activate('q1')
        view.nodes.get('q1')!.focus({ preventScroll: true })
        shelf.drawn()
        view.wheel(10, 0, { ctrlKey: false, deltaX: rows === 1 ? 100_000 : 0, deltaY: rows === 1 ? 0 : 1000 })
        expect(box('q1')[axis]).toBeLessThan(0)
        const outside = document.createElement('button')
        document.body.append(outside)
        return { ...shelf, outside, places: () => ['q1', 'q10', 'q11', 'q12'].map(id => box(id)[axis]) }
      }
      const press = (target: HTMLElement, key: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))

      // Menus and the quick input give focus back in the one way, dialogs in the other.
      const ways = {
        menu: (tab: HTMLElement) => domFocusAdapter({ getSnapshot: () => ({ documents: [], activeId: '' }), focusActive: () => {} } as unknown as Parameters<typeof domFocusAdapter>[0]).restore(tab),
        dialog: (tab: HTMLElement) => returnFocusTo(tab)
      }
      it.each([['menu', false], ['menu', true], ['dialog', false], ['dialog', true]] as const)('stays where it was scrolled when a %s gives it back (layout refreshed meanwhile: %s)', (way, refreshed) => {
        const { view, places, outside, drawn } = scrolledAway(), before = places()
        outside.focus()
        if (refreshed) view.layout.refresh()
        press(outside, 'ArrowDown')
        press(outside, 'Escape')
        ways[way](view.nodes.get('q1')!)
        drawn()
        expect(places()).toEqual(before)
      })

      describe.each(['menu', 'dialog'] as const)('from a %s, while the OS has not focused the window', way => {
        const late = (between: (outside: HTMLElement, q1: HTMLElement) => void) => {
          const shelf = scrolledAway(), { view, places, outside, drawn } = shelf, before = places(), q1 = view.nodes.get('q1')!
          outside.focus()
          view.layout.refresh()
          vi.spyOn(document, 'hasFocus').mockReturnValue(false)
          // Chromium makes it the active element at once and sends `focusin` when the window gets the focus.
          const hold = (event: Event) => { event.stopImmediatePropagation() }
          window.addEventListener('focusin', hold, true)
          ways[way](q1)
          window.removeEventListener('focusin', hold, true)
          vi.mocked(document.hasFocus).mockRestore()
          expect(document.activeElement).toBe(q1)
          between(outside, q1)
          if (document.activeElement === q1) q1.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
          else q1.focus({ preventScroll: true })
          drawn()
          return { before, after: places() }
        }
        it('stays where it was scrolled when the focus arrives', () => {
          const { before, after } = late(() => {})
          expect(after).toEqual(before)
        })
        it.each([
          ['input came first', (outside: HTMLElement) => { press(outside, 'a') }],
          ['the focus went elsewhere first', (outside: HTMLElement) => { outside.focus() }]
        ] as const)('counts as any other focus when %s', (_what, between) => {
          expect(late(between).after[0]).toBe(0)
        })
      })

      describe('after the user was in another window', () => {
        // Chromium sends the active element `focusout`, and `focusin` once the window has the focus again.
        const send = (tab: HTMLElement, type: 'focusin' | 'focusout', relatedTarget?: HTMLElement) => { tab.dispatchEvent(new FocusEvent(type, { bubbles: true, relatedTarget })) }
        it('stays where it was scrolled, so a click that comes back lands on what was under the pointer', () => {
          const { view, places, drawn } = scrolledAway(), before = places(), q1 = view.nodes.get('q1')!
          for (let time = 0; time < 2; time++) {
            send(q1, 'focusout')
            send(q1, 'focusin')
            drawn()
            expect(places()).toEqual(before)
          }
        })
        it('shows the tab that the user then moves to from elsewhere', () => {
          const { view, places, outside, drawn } = scrolledAway(), q1 = view.nodes.get('q1')!
          send(q1, 'focusout')
          send(q1, 'focusin', outside)
          drawn()
          expect(places()[0]).toBe(0)
        })
      })

      it.each([false, true])('shows the tab the user moves it to with Tab (layout refreshed meanwhile: %s)', refreshed => {
        const { view, places, outside, drawn } = scrolledAway()
        press(view.nodes.get('q1')!, 'Tab')
        outside.focus()
        if (refreshed) view.layout.refresh()
        press(outside, 'Tab')
        view.nodes.get('q1')!.focus({ preventScroll: true })
        drawn()
        expect(places()[0]).toBe(0)
      })
    })

    describe.each([['one row', 1], ['stacked rows', 4]] as const)('when a command moves the active tab with the pointer on the strip, in %s', (_name, rows) => {
      /** Moves a tab as Dockview does: out, the tab beside it active for the moment, and in again. */
      const move = (view: ReturnType<typeof strip>['view'], id: string, to: number) => {
        const { panels } = view.group, active = view.group.activePanel.id, from = panels.findIndex(panel => panel.id === id), [panel] = panels.splice(from, 1)
        view.activate(active === id ? panels[Math.max(0, from - 1)].id : active)
        panels.splice(to, 0, panel)
        view.activate(active)
      }
      const start = () => {
        const shelf = strip(600, 12, rows), { view, box, pointer, drawn } = shelf, axis = rows === 1 ? 0 : 1
        if (rows > 1) view.size.height = 72
        view.activate('q12')
        pointer('pointerenter')
        return { ...shelf, at: (id: string) => box(id)[axis], away: (delta: number) => { view.wheel(10, 0, { ctrlKey: false, deltaX: rows === 1 ? delta : 0, deltaY: rows === 1 ? 0 : delta }); drawn() } }
      }

      it.each([false, true])('shows it in its new place, frame by frame and in one frame (%s)', atOnce => {
        const { view, at, drawn } = start()
        for (let to = 10; to >= 0; to--) {
          move(view, 'q12', to)
          if (!atOnce) drawn()
          expect(at('q12')).toBeGreaterThanOrEqual(0)
        }
        drawn()
        expect(at('q12')).toBe(0)
      })

      it('shows it also after a close held the strip, whose widths still wait for the pointer to leave', () => {
        const { view, at, away, close, pointer, drawn, ids } = start()
        close('q11')
        away(-100_000)
        // To the end already: one place to the left.
        move(view, 'q12', ids().length - 2)
        const wide = drawn()
        expect(at('q12')).toBeGreaterThan(rows === 1 ? 300 : 0)
        expect(wide).toBe(200)
        expect(at('q12')).toBeLessThan(rows === 1 ? 600 : 72)
        away(100_000)
        const before = at('q10')
        pointer('pointerleave')
        expect(at('q10')).toBe(before)
      })

      it('shows the active tab when another one with the keyboard changes places too', () => {
        const { view, at, away, drawn } = start()
        view.nodes.get('q11')!.focus({ preventScroll: true })
        away(100_000)
        move(view, 'q12', 0)
        drawn()
        expect(at('q12')).toBe(0)
      })
    })

    describe.each([['one row', 1], ['stacked rows', 4]] as const)('when another tab changes places, in %s', (_name, rows) => {
      const axis = rows === 1 ? 0 : 1
      const start = (active: string) => {
        const shelf = strip(600, 12, rows), { view, box, pointer, drawn } = shelf
        if (rows > 1) view.size.height = 72
        view.activate(active)
        pointer('pointerenter')
        const put = (id: string, to: number, pinned?: boolean) => {
          const at = view.tabs.findIndex(tab => tab.id === id), [tab] = view.tabs.splice(at, 1), [panel] = view.group.panels.splice(at, 1)
          if (pinned !== undefined) Object.assign(tab, { pinned })
          // Dockview takes the tab out before it puts it in again, and the strip can be laid out in between.
          view.layout.refresh()
          view.tabs.splice(to, 0, tab)
          view.group.panels.splice(to, 0, panel)
          view.documents.set([...view.tabs])
          view.layout.refresh()
          drawn()
        }
        const scroll = (delta: number) => { view.wheel(10, 0, { ctrlKey: false, deltaX: rows === 1 ? delta : 0, deltaY: rows === 1 ? 0 : delta }); drawn() }
        return { ...shelf, put, scroll, at: (id: string) => box(id)[axis] }
      }

      it('leaves the strip where it was scrolled when another tab is pinned, unpinned or moved past the active one', () => {
        const { put, scroll, at } = start('q1')
        scroll(100_000)
        const from = at('q1'), end = at('q12')
        expect(from).toBeLessThan(0)
        put('q7', 0, true)
        expect(at('q1')).toBeLessThan(0)
        expect(at('q12')).toBeLessThanOrEqual(end + 36)
        put('q7', 0, false)
        expect(at('q1')).toBeLessThan(0)
        put('q9', 0)
        expect(at('q1')).toBeLessThan(0)
      })

      it('keeps the active tab in view when another tab is moved before it', () => {
        const { put, at } = start('q3')
        put('q9', 0)
        expect(at('q3')).toBeGreaterThanOrEqual(0)
        expect(at('q3')).toBeLessThanOrEqual(rows === 1 ? 400 : 36)
      })

      it('shows the active tab when it is pinned or unpinned itself', () => {
        const { put, scroll, at } = start('q1')
        put('q12', 0, true)
        scroll(100_000)
        put('q1', 1, true)
        expect(at('q1')).toBe(rows === 1 ? 200 : 0)
        put('q1', 1, false)
        expect(at('q1')).toBeGreaterThanOrEqual(0)
        expect(at('q1')).toBeLessThan(rows === 1 ? 600 : 72)
      })
    })

    it('keeps the active tab of a stack in view when unpinning another tab puts its row lower', () => {
      const view = fixture(2, 30, { pinned: 1, unpinned: 9 })
      view.resize(600, 250)
      const top = () => parseFloat(view.nodes.get('q15')!.style.top), height = () => parseFloat(view.list.style.height)
      view.activate('q15')
      flushFrames()
      view.wheel(10, -9999, { ctrlKey: false })
      flushFrames()
      expect(top() + 36).toBeLessThanOrEqual(height())
      Object.assign(view.tabs[1], { pinned: false })
      view.documents.set([...view.tabs])
      flushFrames()
      expect(top()).toBeGreaterThanOrEqual(0)
      expect(top() + 36).toBeLessThanOrEqual(height())
    })

    it('leaves nothing held after a move, so the tabs take their natural width at once', () => {
      const { view, pointer, drawn } = strip(799, 4)
      view.activate('q4')
      pointer('pointerenter')
      const [panel] = view.group.panels.splice(3, 1)
      view.activate('q3')
      view.group.panels.splice(0, 0, panel)
      view.activate('q4')
      expect(drawn()).toBe(199)
      // Three are left in the row, and a held row would keep the width of four.
      Object.assign(view.tabs.find(tab => tab.id === 'q4')!, { pinned: true })
      view.documents.set([...view.tabs])
      expect(drawn()).toBe(252)
    })

    it.each([['another tab became the active one', true], ['the strip was only scrolled', false]])('shows a tab that had the keyboard before when a script or a screen reader focuses it again after %s', (_since, another) => {
      const { view, box } = strip(600, 8), editor = document.createElement('button')
      document.body.append(editor)
      view.activate('q1')
      view.nodes.get('q1')!.focus({ preventScroll: true })
      if (!another) view.wheel(10, 0, { ctrlKey: false, deltaX: 100_000 })
      editor.focus()
      if (another) view.activate('q8')
      expect(box('q1')[0]).toBe(-1000)
      view.nodes.get('q1')!.focus({ preventScroll: true })
      expect(box('q1')[0]).toBe(0)
    })

    it('holds from the press on a Close, before the tab is gone', () => {
      const { view, box, pointer, close, drawn } = strip(587, 8)
      view.activate('q8')
      view.tabRename.set({ id: 'q8' })
      pointer('pointerenter')
      const button = document.createElement('button')
      button.className = 'tab-close'
      view.nodes.get('q7')!.append(button)
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      view.wheel(10, 0, { ctrlKey: false, deltaX: -100_000 })
      const before = box('q2')[0]
      // The press ends a rename before the tab is gone, which would bring the active tab into view.
      view.tabRename.set({ id: '' })
      drawn()
      expect(box('q2')[0]).toBe(before)
      close('q7')
      expect(box('q2')[0]).toBe(before)
    })

    it('scrolls back with the wheel to tabs out of view on the left while the rest would fit', () => {
      const { view, box, pointer, close, ids } = strip(600, 5)
      view.activate('q5')
      pointer('pointerenter')
      close('q3')
      close('q4')
      expect(ids().map(id => box(id)[0])).toEqual([-400, -200, 0])
      // There is nothing further to the right.
      view.wheel(10, 0, { ctrlKey: false, deltaX: 100 })
      expect(box('q5')[0]).toBe(0)
      expect(view.wheel(10, 0, { ctrlKey: false, deltaX: -200 }).defaultPrevented).toBe(true)
      expect(box('q1')[0]).toBe(-200)
      view.wheel(10, 0, { ctrlKey: false, deltaX: -1000 })
      expect(ids().map(id => box(id)[0])).toEqual([0, 200, 400])
      expect(view.wheel(10, 0, { ctrlKey: false, deltaX: -100 }).defaultPrevented).toBe(false)
    })

    it('lets go of width and scroll position when the strip is resized', () => {
      const { view, box, pointer, close, drawn } = strip(587, 4)
      view.activate('q2')
      pointer('pointerenter')
      close('q2', 'q1')
      close('q3', 'q1')
      expect(drawn()).toBe(293)
      view.resize(590, 864)
      expect([drawn(), box('q1')[0], box('q4')[0]]).toEqual([252, 0, 252])
    })

    it('keeps the width the last opened tab left, not the wider one before it', () => {
      const { pointer, close, open } = strip(1448, 4)
      expect(pointer('pointerenter')).toBe(252)
      expect([open(), open(), open()]).toEqual([252, 241, 206])
      expect([close(), close()]).toEqual([206, 206])
      expect(pointer('pointerleave')).toBe(252)
    })

    it('keeps every width as tabs close under the pointer, and widens the others for a new tab only when it no longer fits, in a strip of any width', () => {
      for (let width = 147; width <= 1568; width += 49) for (const at of [width - 1, width]) for (const inside of [false, true]) {
        const { pointer, close, open } = strip(at, 9), columns = Math.max(1, Math.floor(at / 196)), full = Math.floor(at / columns)
        let last = pointer(inside ? 'pointerenter' : 'pointerleave')
        const step = (what: string, count: number, now: number, ok: boolean) => {
          if (!ok || count > columns && now !== full) throw new Error(`${what} ${count} at ${at} px, pointer ${inside ? 'inside' : 'outside'}: ${last} px, then ${now} px`)
          last = now
        }
        const closeAll = () => { for (let count = 8; count; count--) { const now = close(); step('closing to', count, now, inside ? now === last : now === (count > columns ? full : Math.min(252, Math.floor(at / count)))) } }
        closeAll()
        for (let count = 2; count <= 9; count++) { const now = open(); step('opening', count, now, now <= last || count === columns + 1) }
        // Again, after the ones just opened set the width.
        closeAll()
        layouts.splice(0).forEach(layout => layout.dispose())
        observers.length = 0
        document.body.replaceChildren()
      }
    })

    it('keeps the width when the last tab but one leaves the strip the room of the count, and lets go when the window is resized', () => {
      const { view, box, pointer, close, drawn } = strip(200, 2)
      view.activate('q2')
      expect(pointer('pointerenter')).toBe(200)
      view.size.width = 240
      expect(close('q2', 'q1')).toBe(200)
      view.layout.refresh()
      expect([drawn(), box('q1')[0]]).toEqual([200, 0])
      view.resize(245, 864)
      expect(drawn()).toBe(245)
    })
  })
})
