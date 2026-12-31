// @vitest-environment happy-dom
// What floats over the SSIS canvases, and what keeps their content and toolbars clear of it.
import { readdirSync, readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Camera, Rect } from '../src/renderer/src/plans/geometry'
import { CANVAS_TOP_INSET, computeFitCamera, computeKeepInViewCamera, computeResetCamera, computeRevealCamera, computeRevealItemsCamera, computeRevealLineCamera, measureCanvasOverlays, MIN_READABLE_SCALE, minimapFits, needsRefit, unionRect } from '../src/renderer/src/ssis-studio/canvas/canvas-overlays'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import { contrast, hexColor } from '../src/shared/theme/color'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { CARD_BADGE_HEIGHT, CARD_FIRST_BADGE_MIDDLE, CARD_SECOND_BADGE_MIDDLE, secondBadgeFits, TASK_HEIGHT } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { buildDataFlowScene, DF_CARD_HEADER_HEIGHT, lineageDims } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import Minimap from '../src/renderer/src/ssis-studio/canvas/Minimap'
import DesignerSaveState from '../src/renderer/src/ssis-studio/canvas/DesignerSaveState'
import { toolboxFits, toolboxHasRoom } from '../src/renderer/src/ssis-studio/canvas/package-designer-session-types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => { vi.useRealTimers(); document.body.replaceChildren() })

const minimap = { width: 172, height: 148 }
const nav = { width: 150, height: 44 }
const overlays = { top: CANVAS_TOP_INSET, minimap, nav }
const onScreen = (rect: Rect, camera: Camera): Rect => ({ x: rect.x * camera.scale + camera.x, y: rect.y * camera.scale + camera.y, width: rect.width * camera.scale, height: rect.height * camera.scale })
const meets = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
const corner = (width: number, height: number): Rect => ({ x: width - minimap.width, y: height - minimap.height, ...minimap })

describe('zoom to fit and the minimap', () => {
  it('leaves content alone that does not reach the minimap', () => {
    const bounds = { x: 0, y: 0, width: 300, height: 120 }
    expect(computeFitCamera(bounds, 1200, 800, { top: CANVAS_TOP_INSET, minimap })).toEqual(computeFitCamera(bounds, 1200, 800, { top: CANVAS_TOP_INSET }))
  })

  it.each([
    ['tall content goes beside it', { x: -40, y: 10, width: 500, height: 900 }, 460, 500],
    ['wide content goes above it', { x: 0, y: 0, width: 1600, height: 260 }, 700, 460],
    ['large content still clears it', { x: 0, y: 0, width: 2000, height: 1500 }, 900, 640]
  ] as const)('%s', (_name, bounds, width, height) => {
    expect(meets(onScreen(bounds, computeFitCamera(bounds, width, height, { top: CANVAS_TOP_INSET })), corner(width, height))).toBe(_name !== 'wide content goes above it')
    const camera = computeFitCamera(bounds, width, height, { top: CANVAS_TOP_INSET, minimap })
    expect(meets(onScreen(bounds, camera), corner(width, height))).toBe(false)
  })
})

describe('zoom to fit and the zoom buttons', () => {
  const content = { x: 40, y: 40, width: 560, height: 326 }, bounds = { x: 0, y: 0, width: 640, height: 406 }
  const buttons = (height: number) => ({ x: 0, y: height - nav.height, ...nav })
  const plain = (width: number, height: number) => computeFitCamera(bounds, width, height, { top: CANVAS_TOP_INSET }, content)
  const fitted = (width: number, height: number, over = {}) => computeFitCamera(bounds, width, height, { top: CANVAS_TOP_INSET, nav, ...over }, content)

  it('moves content clear of them, and makes it smaller only where it has to', () => {
    const [low, before] = [fitted(414, 208), plain(414, 208)]
    expect(meets(onScreen(content, before), buttons(208))).toBe(true)
    expect(meets(onScreen(content, low), buttons(208))).toBe(false)
    expect(onScreen(content, low).y).toBeGreaterThanOrEqual(CANVAS_TOP_INSET)
    expect(low.scale).toBe(before.scale)
    // Its margin was over them, and nothing else.
    expect(fitted(1200, 700)).toEqual(plain(1200, 700))
    for (const [width, height] of [[605, 408], [700, 330]] as const) {
      const camera = fitted(width, height, { minimap }), shown = onScreen(content, camera)
      expect(meets(shown, buttons(height)), `${width}x${height}`).toBe(false)
      expect(meets(shown, corner(width, height)), `${width}x${height}`).toBe(false)
    }
  })

  it('stays large where they would cost most of the size', () => {
    const wide = { x: 0, y: 0, width: 360, height: 1200 }
    expect(computeFitCamera(wide, 200, 200, { top: CANVAS_TOP_INSET, nav: { width: 190, height: 120 } }, wide)).toEqual(computeFitCamera(wide, 200, 200, { top: CANVAS_TOP_INSET }, wide))
  })
})

describe('zoom to fit in a low canvas', () => {
  // Two components side by side with a run's row count above them, in the strip an open output and Data Viewer leave.
  const content = { x: 48, y: 28, width: 544, height: 88 }, bounds = { x: 0, y: -4, width: 640, height: 220 }
  const width = 760, height = 126, bar = 44

  it('keeps the content under the selection bar while it shows, and out of the zoom buttons', () => {
    const camera = computeFitCamera(bounds, width, height, { top: CANVAS_TOP_INSET, bar, nav }, content), shown = onScreen(content, camera)
    expect(shown.y).toBeGreaterThanOrEqual(bar - 1)
    expect(shown.y + shown.height).toBeLessThanOrEqual(height + 1)
    expect(meets(shown, { x: 0, y: height - nav.height, ...nav })).toBe(false)
    expect(camera.scale).toBeGreaterThanOrEqual(0.75)
    // Nothing is selected: all of the height is the diagram's.
    expect(computeFitCamera(bounds, width, height, { top: CANVAS_TOP_INSET, nav }, content).scale).toBe(1)
  })

  it('gives up some size to clear the zoom buttons, but not most of it', () => {
    const covers = (canvas: number) => meets(onScreen(content, computeFitCamera(bounds, canvas, height, { top: CANVAS_TOP_INSET, bar, nav }, content)), { x: 0, y: height - nav.height, width: nav.width - 1, height: nav.height })
    expect([600, 480, 360].map(covers)).toEqual([false, false, true])
  })

  it('keeps tall content readable and starts it under the bar', () => {
    const tall = { x: 0, y: 0, width: 260, height: 300 }
    const camera = computeFitCamera(tall, width, height, { top: CANVAS_TOP_INSET, bar }), shown = onScreen(tall, camera)
    expect(camera.scale).toBe(MIN_READABLE_SCALE)
    expect(shown.y).toBe(bar + 8)
  })

  it('goes above the zoom buttons where it would have to be too small to lie beside them', () => {
    const row = { x: 0, y: 0, width: 864, height: 88 }, size = { width: 414, height }
    const fitted = (over: object) => computeFitCamera(row, size.width, size.height, { top: CANVAS_TOP_INSET, ...over }, row)
    expect(meets(onScreen(row, fitted({ nav })), { x: 0, y: height - nav.height, ...nav })).toBe(false)
    expect(fitted({ nav }).scale).toBe(fitted({}).scale)
    // Under the selection bar there is no room above them either, and nothing is cut off for it.
    expect(fitted({ nav, bar })).toEqual(fitted({ bar }))
  })

  it('keeps the borders of the content clear of the focus ring at any zoom', () => {
    const ring = readFileSync('src/renderer/src/styles.css', 'utf8').match(/\.ssis-canvas-surface:focus-visible \{ outline: \d+px [^;]+; outline-offset: -(\d+)px; \}/)
    const reach = Number(ring?.[1])
    expect(reach).toBeGreaterThan(0)
    // Three components in a row in a narrow canvas, tall content, and a canvas that is only just not low.
    for (const [item, size] of [
      [{ x: 40, y: 40, width: 864, height: 88 }, { width: 414, height: 174 }],
      [{ x: 40, y: 40, width: 300, height: 400 }, { width: 414, height: 174 }],
      [{ x: 40, y: 40, width: 864, height: 200 }, { width: 414, height: 208 }],
      [{ x: 40, y: 40, width: 600, height: 420 }, { width: 414, height: 208 }]
    ] as const) for (const over of [{}, { nav }, { nav, bar }]) {
      const around = { x: item.x - 40, y: item.y - 40, width: item.width + 80, height: item.height + 80 }
      const shown = onScreen(item, computeFitCamera(around, size.width, size.height, { top: CANVAS_TOP_INSET, ...over }, item)), name = JSON.stringify({ item, size, over })
      if (shown.height > size.height - ('bar' in over ? bar : 0) - 16) continue
      expect(Math.min(shown.x, shown.y, size.width - shown.x - shown.width, size.height - shown.y - shown.height), name).toBeGreaterThan(reach)
    }
  })

  it('brings an item out from behind the bar', () => {
    const next = computeRevealCamera({ x: 200, y: 4, width: 228, height: 30 }, { x: 0, y: 0, scale: 1 }, { width, height }, { top: CANVAS_TOP_INSET, bar })!
    expect(next.y + 4).toBeGreaterThanOrEqual(bar)
  })
})

describe('bringing added items into view', () => {
  const view = { width: 900, height: 600 }
  const camera: Camera = { x: 0, y: 0, scale: 1 }
  const card = (x: number, y: number): Rect => ({ x, y, width: 228, height: 64 })

  it('does not move a canvas that already shows the item', () => {
    expect(computeRevealCamera(card(300, 200), camera, view, overlays)).toBeNull()
  })

  it.each([
    ['past the right edge', 880, 200], ['below', 300, 700], ['far to the left', -900, 100],
    ['under the selection bar', 300, 4], ['under the minimap', 660, 500], ['under the zoom buttons', 4, 560]
  ])('pans to an item %s without changing the zoom', (_name, x, y) => {
    const next = computeRevealCamera(card(x, y), camera, view, overlays)!
    const shown = onScreen(card(x, y), next)
    expect(next.scale).toBe(1)
    expect(shown.x).toBeGreaterThanOrEqual(0)
    expect(shown.y).toBeGreaterThanOrEqual(CANVAS_TOP_INSET)
    expect(shown.x + shown.width).toBeLessThanOrEqual(view.width)
    expect(shown.y + shown.height).toBeLessThanOrEqual(view.height)
    expect(meets(shown, corner(view.width, view.height))).toBe(false)
    expect(meets(shown, { x: 0, y: view.height - nav.height, ...nav })).toBe(false)
  })

  it('shows the start of something larger than the canvas', () => {
    const next = computeRevealCamera({ x: 2000, y: 2000, width: 3000, height: 2000 }, camera, view, overlays)!
    expect(2000 + next.x).toBeGreaterThanOrEqual(0)
    expect(2000 + next.x).toBeLessThan(view.width / 4)
    expect(2000 + next.y).toBeGreaterThanOrEqual(CANVAS_TOP_INSET)
    expect(2000 + next.y).toBeLessThan(CANVAS_TOP_INSET + 40)
  })

  it('does not push something wide out of the canvas to clear the zoom buttons', () => {
    const wide = { x: 0, y: 40, width: 540, height: 40 }
    const shown = onScreen(wide, computeRevealCamera(wide, { x: -30, y: 0, scale: 1 }, { width: 605, height: 126 }, { top: CANVAS_TOP_INSET, bar: 44, nav })!)
    expect(shown.x).toBeGreaterThanOrEqual(0)
    expect(shown.x + shown.width).toBeLessThanOrEqual(605)
  })

  it('zooms out only for what a pan would hide more of than before', () => {
    const items = [card(40, 100), card(620, 100)], before = { width: 900, height: 600 }, low = { top: CANVAS_TOP_INSET, bar: 44, nav }
    expect(computeKeepInViewCamera(items, camera, before, { width: 900, height: 500 }, low)).toBeNull()
    expect(computeKeepInViewCamera(items, camera, before, { width: 600, height: 500 }, low)!.scale).toBeLessThan(1)
    // So also where the second one was cut off a little at the edge, but not where it only just reached into the canvas.
    expect(computeKeepInViewCamera(items, { ...camera, x: 100 }, before, { width: 600, height: 500 }, low)!.scale).toBeLessThan(1)
    expect(computeKeepInViewCamera(items, { ...camera, x: 240 }, before, { width: 600, height: 500 }, low)!.scale).toBe(1)
    // Nor for one that stays cut off as it was.
    const edge = [card(-20, 100), card(300, 100)]
    expect(computeKeepInViewCamera(edge, camera, { width: 520, height: 600 }, { width: 520, height: 500 }, low)?.scale ?? 1).toBe(1)
    // The empty corner of the rectangle around the items is under the minimap, and none of them is.
    expect(computeKeepInViewCamera([card(20, 60), card(20, 500), card(640, 60)], camera, before, { width: 899, height: 600 }, { ...overlays, nav: undefined })?.scale ?? 1).toBe(1)
  })

  it('zooms out in a low canvas no further than zoom to fit', () => {
    const items = [card(40, 20), card(40, 116)], column = unionRect(items)!, low = { top: CANVAS_TOP_INSET }
    for (const height of [110, 130, 150]) {
      const next = computeKeepInViewCamera(items, camera, { width: 600, height: 400 }, { width: 600, height }, low)!
      expect(next.scale, String(height)).toBeCloseTo(computeFitCamera(column, 600, height, low, column).scale, 5)
      expect(onScreen(column, next).height, String(height)).toBeCloseTo(height - 16, 5)
    }
  })

  it('keeps both ends of a path readable in a low canvas that already cut one of them off', () => {
    const ends = [{ x: 10, y: 190, width: 180, height: 90 }, { x: 236, y: 190, width: 180, height: 90 }], now = { width: 414, height: 126 }, low = { top: CANVAS_TOP_INSET, nav }
    const next = computeKeepInViewCamera(ends, { x: 0, y: 0, scale: 1.02 }, { width: 414, height: 461 }, now, low)!
    expect(next.scale).toBeGreaterThanOrEqual(MIN_READABLE_SCALE)
    for (const end of ends) {
      const shown = onScreen(end, next)
      expect(shown.x).toBeGreaterThanOrEqual(0)
      expect(shown.y).toBeGreaterThanOrEqual(0)
      expect(shown.x + shown.width).toBeLessThanOrEqual(now.width)
      expect(shown.y + shown.height).toBeLessThanOrEqual(now.height)
      expect(meets({ ...shown, height: shown.height / 3 }, { x: 0, y: now.height - nav.height, ...nav })).toBe(false)
    }
  })

  it('shows the first of several items that do not fit, where the corner of the rectangle around them is empty', () => {
    const next = computeRevealItemsCamera([card(3000, 0), card(0, 2000)], { x: 0, y: -900, scale: 1 }, view, overlays)!
    expect(meets(onScreen(card(3000, 0), next), { x: 0, y: CANVAS_TOP_INSET, ...view })).toBe(true)
  })

  it('shows a line between two cards that do not fit together, or at least its label', () => {
    const ends = [card(0, 200), card(330, 200)], y = 232, zoomed = { x: 0, y: -400, scale: 2.5 }
    const line = [{ x: 228, y }, { x: 330, y }], label = { x: 224, y: y - 9, width: 110, height: 18 }
    const shown = (rect: Rect, camera: Camera) => { const box = onScreen(rect, camera); return box.x >= 0 && box.x + box.width <= 600 && box.y >= CANVAS_TOP_INSET && box.y + box.height <= 700 }
    const small = { width: 600, height: 700 }, near = computeRevealLineCamera(ends, line, label, zoomed, small, overlays)!
    expect([shown(label, near), near.scale]).toEqual([true, 2.5])
    // It stays where it is once the line can be seen, and both ends come first where they fit.
    expect(computeRevealLineCamera(ends, line, label, near, small, overlays)).toBeNull()
    const both = computeRevealLineCamera(ends, line, label, { x: -900, y: 0, scale: 1 }, small, overlays)!
    expect(ends.map(end => shown(end, both))).toEqual([true, true])
    // A line longer than the canvas shows its middle.
    const long = computeRevealLineCamera([card(0, 200), card(4000, 200)], [{ x: 228, y }, { x: 4000, y }], { ...label, x: 2060 }, { x: 0, y: 0, scale: 1 }, small, overlays)!
    expect(shown({ ...label, x: 2060 }, long)).toBe(true)
  })

  it('takes several items as one rectangle', () => {
    expect(unionRect([])).toBeNull()
    expect(unionRect([card(0, 0), card(300, 100)])).toEqual({ x: 0, y: 0, width: 528, height: 164 })
  })

  it('counts the minimap only while it is drawn', () => {
    document.body.innerHTML = '<div class="ssis-canvas-shell"><div id="surface"></div><div class="ssis-minimap"></div></div>'
    const shell = document.querySelector<HTMLElement>('.ssis-canvas-shell')!, map = document.querySelector<HTMLElement>('.ssis-minimap')!
    const size = (element: HTMLElement, values: Record<string, number>) => { for (const [name, value] of Object.entries(values)) Object.defineProperty(element, name, { value, configurable: true }) }
    size(shell, { clientWidth: 900, clientHeight: 600 })
    size(map, { offsetWidth: 160, offsetHeight: 136, offsetLeft: 728, offsetTop: 452 })
    const surface = document.getElementById('surface')
    expect(measureCanvasOverlays(surface).minimap).toEqual({ width: 172, height: 148 })
    size(map, { offsetWidth: 0, offsetHeight: 0, offsetLeft: 0, offsetTop: 0 })
    expect(measureCanvasOverlays(surface).minimap).toBeUndefined()
    expect(measureCanvasOverlays(surface).bar).toBeUndefined()
    const hud = document.createElement('div')
    hud.className = 'ssis-canvas-hud-top'
    shell.append(hud)
    size(hud, { offsetTop: 8, offsetHeight: 36 })
    expect(measureCanvasOverlays(surface)).toMatchObject({ top: CANVAS_TOP_INSET, bar: 44 })
  })
})

describe('keeping a fitted diagram fitted', () => {
  it('refits after a resize until the camera or the content changed', () => {
    const bounds = { x: 0, y: 0, width: 300, height: 200 }
    const fit = { width: 800, height: 600, bounds }
    expect(needsRefit(fit, bounds, 400, 600)).toBe(true)
    expect(needsRefit(fit, { ...bounds }, 800, 600)).toBe(false)
    expect(needsRefit(fit, { ...bounds, width: 500 }, 400, 600)).toBe(false)
    expect(needsRefit(undefined, bounds, 400, 600)).toBe(false)
  })
})

describe('Reset Zoom', () => {
  const view = { width: 900, height: 600 }
  const card = (x: number, y: number): Rect => ({ x, y, width: 228, height: 64 })
  const nodes = [card(100, 100), card(100, 220)], bounds = { x: 60, y: 60, width: 320, height: 264 }
  const shown = (camera: Camera, items: readonly Rect[]) => items.some(item => meets(onScreen(item, camera), { x: 0, y: CANVAS_TOP_INSET, width: view.width, height: view.height - CANVAS_TOP_INSET }))
  const reset = (camera: Camera, items: readonly Rect[] = nodes, content: Rect = bounds) => computeResetCamera(camera, view, items, content, { top: CANVAS_TOP_INSET, minimap })

  it('keeps the middle of the canvas in place while something is in view', () => {
    expect(reset({ x: 200, y: 100, scale: 0.5 })).toEqual({ x: -50, y: -100, scale: 1 })
    expect(reset({ x: 20, y: 30, scale: 1 })).toEqual({ x: 20, y: 30, scale: 1 })
    expect(reset({ x: -5_000, y: 0, scale: 2 }, [])).toMatchObject({ scale: 1 })
  })

  it('brings the content back when none of it would be in view', () => {
    const back = reset({ x: 0, y: -2_000, scale: 1 })
    expect(back).toEqual(computeFitCamera(bounds, view.width, view.height, { top: CANVAS_TOP_INSET, minimap }))
    expect(back.scale).toBe(1)
    // A sliver at the edge, or a card behind the selection bar, is not in view.
    expect(shown(reset({ x: 0, y: -260, scale: 1 }), nodes)).toBe(true)
    expect(reset({ x: 0, y: -270, scale: 1 })).toEqual(back)
  })

  it('goes to the nearest item where the middle of a large diagram is empty', () => {
    const far = [card(0, 0), card(6_000, 3_000), card(6_000, 3_100)]
    const camera = reset({ x: 9_000, y: 0, scale: 1 }, far, { x: -40, y: -40, width: 6_308, height: 3_244 })
    expect(camera.scale).toBe(1)
    expect(shown(camera, far)).toBe(true)
  })
})

describe('column lineage emphasis', () => {
  it('never fades what is selected', () => {
    const sets = { components: new Set<string>(), paths: new Set<string>(), lineageIds: new Set<string>() } as unknown as Parameters<typeof lineageDims>[0]
    expect(lineageDims(sets, false, false)).toBe(true)
    expect(lineageDims(sets, false, true)).toBe(false)
    expect(lineageDims(sets, true, false)).toBe(false)
    expect(lineageDims(null, false, false)).toBe(false)
  })

  it('never fades it in the minimap either', () => {
    const drawn: { readonly x: number; readonly alpha: number }[] = []
    const context = new Proxy({ globalAlpha: 1 } as Record<string, unknown>, {
      get: (target, key) => key === 'fillRect' ? (x: number) => { drawn.push({ x, alpha: target.globalAlpha as number }) } : target[key as string] ?? (() => {})
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never)
    const components = ['traced', 'selected', 'other'].map((id, index) => ({ id, name: id, refId: id, kind: 'Sort', role: 'Transform', displayLabel: 'Sort', componentClassId: '', inputs: [], outputs: [], columns: [], index })) as unknown as SsisDataFlowComponentDto[]
    const nodes = Object.fromEntries(components.map(({ id }, index) => [id, { x: index * 400, y: 0, width: 228, height: 64 }]))
    const host = document.createElement('div'), root = createRoot(host)
    act(() => root.render(createElement(Minimap, {
      dataFlowScene: buildDataFlowScene(components, [], { nodes, annotations: [] }), selectedNodes: new Set(['selected']), colors: {} as never, onNavigate: () => {},
      activeLineage: { highlightedComponentIds: ['traced'], highlightedPathIds: [], errorBranchPathIds: [], highlightedLineageIds: [] } as never
    })))
    act(() => root.unmount())
    // The background, the three components from left to right, and the frame of what is in view.
    const [traced, selected, other] = drawn.slice(-4, -1).sort((a, b) => a.x - b.x).map(rect => rect.alpha)
    expect(selected).toBe(traced)
    expect(other).toBeLessThan(selected!)
  })
})

const css = readFileSync('src/renderer/src/styles.css', 'utf8').replaceAll('\r\n', '\n')
const rule = (selector: string) => css.split('\n').find(line => line.startsWith(`${selector} {`)) ?? ''
/** The rules a container of this name and width adds. */
const inContainer = (condition: string) => {
  const blocks = css.split(`@container ${condition} {`).slice(1).map(text => {
    let depth = 1, end = 0
    while (depth > 0) { const char = text[end++]; if (char === '{') depth++; else if (char === '}') depth-- }
    return text.slice(0, end - 1)
  })
  return blocks.join('\n')
}

describe('the save state of a designer', () => {
  const render = (props: Partial<Parameters<typeof DesignerSaveState>[0]>) => createElement(DesignerSaveState, {
    dirty: false, dirtyLabel: 'Unsaved Data Flow', dirtyTitle: 'unsaved', cleanLabel: 'Data Flow clean', cleanTitle: 'clean', layoutSaving: false, ...props
  })

  it('says nothing about a quick layout save, reserves its width and reads one text', () => {
    vi.useFakeTimers()
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const reserved = () => [...host.querySelectorAll('[data-reserve]')].map(item => item.getAttribute('data-reserve')).sort()
    const all = ['Data Flow clean', 'Linking script…', 'Saving layout…', 'Unsaved Data Flow']
    act(() => root.render(render({})))
    expect(host.textContent).toBe('Data Flow clean')
    expect(host.querySelector('.ssis-pill.ok')).not.toBeNull()
    expect(reserved()).toEqual(all)
    act(() => root.render(render({ layoutSaving: true })))
    act(() => { vi.advanceTimersByTime(900) })
    expect(host.textContent).toBe('Data Flow clean')
    act(() => { vi.advanceTimersByTime(200) })
    expect(host.textContent).toBe('Saving layout…')
    expect(host.querySelector('.ssis-pill.neutral')).not.toBeNull()
    expect(reserved()).toEqual(all)
    act(() => root.render(render({})))
    expect(host.textContent).toBe('Data Flow clean')
    act(() => root.render(render({ dirty: true, layoutSaving: true })))
    expect(host.textContent).toBe('Unsaved Data Flow')
    expect(host.querySelector('.ssis-pill.neutral')).not.toBeNull()
    expect(reserved()).toEqual(all)
    act(() => root.render(render({ dirty: true, linking: true })))
    act(() => { vi.advanceTimersByTime(900) })
    expect(host.textContent).toBe('Unsaved Data Flow')
    act(() => { vi.advanceTimersByTime(200) })
    expect(host.textContent).toBe('Linking script…')
    act(() => root.render(render({ dirty: true })))
    expect(host.textContent).toBe('Unsaved Data Flow')
    expect([...host.querySelectorAll('[data-reserve]')].every(item => item.getAttribute('aria-hidden') === 'true')).toBe(true)
    act(() => root.unmount())
  })

  it('keeps neutral status text legible in both themes', () => {
    const status = rule('.ssis-pill.neutral')
    expect(status).toContain('background: var(--varia-statusPill-neutralBackground);')
    expect(status).toContain('color: var(--varia-statusPill-neutralForeground);')
    for (const type of ['light', 'dark'] as const) {
      const { colors } = resolveBuiltin(type)
      expect(contrast(hexColor(colors['statusPill.neutralForeground']), hexColor(colors['statusPill.neutralBackground'])), type).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('stacks the texts it reserves room for, unseen, behind the one it shows', () => {
    expect(rule('.reserved-label')).toContain('display: inline-grid;')
    expect(rule('.reserved-label')).toContain('justify-items: center;')
    expect(rule('button > [data-icon] + .reserved-label')).toContain('justify-items: start;')
    expect(rule('.reserved-label > span')).toContain('grid-area: 1 / 1;')
    expect(rule('.reserved-label > [data-reserve]')).toContain('visibility: hidden;')
    expect(rule('.reserved-label > [data-reserve]::after')).toContain('content: attr(data-reserve);')
    // A button that becomes the primary one also gets heavier, which its label leaves room for from the start.
    const weight = /font-weight: \d+;/.exec(rule('button.primary'))![0]
    expect(rule('button > .reserved-label > [data-reserve]')).toContain(weight)
    const studio = 'src/renderer/src/ssis-studio/'
    for (const [file, count] of [['canvas/DataFlowView', 1], ['canvas/PackageDesignerTab', 1], ['ProjectParamsTab', 1], ['VariablesDock', 1]] as const) {
      const toggled = readFileSync(`${studio}${file}.tsx`, 'utf8').split('<button').filter(button => /\{`ui-button\$\{\w+ \? ' primary' : ''\}`\}/.test(button) && !button.includes('isAttached'))
      expect(toggled, file).toHaveLength(count)
      for (const button of toggled) expect(button.slice(0, button.indexOf('</button>')), file).toMatch(/<Icon [^\n]+\/>\s*<ReservedLabel /)
    }
  })

  it('keeps the Data Flow picker as wide with unsaved changes as without', () => {
    expect(readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')).toMatch(/dataFlowTasks\.map\(task => <option key=\{`\$\{task\.id\}:widest`\} hidden disabled value="">\{`\$\{task\.objectName\}\$\{unsavedMark\}`\}<\/option>\)/)
  })
})

describe('designer layout rules', () => {

  it('lines up the Event Handlers bar with the Toolbox and leaves room for the Create Handler focus ring', () => {
    for (const selector of ['.ssis-toolbox-header', '.ssis-eh-bar']) {
      expect(rule(selector), selector).toContain('height: 32px;')
      expect(rule(selector), selector).toContain('border-bottom: 1px solid var(--varia-sideBarSectionHeader-border);')
    }
    const focus = rule('.ssis-eh-bar > .ssis-eh-create:focus-visible')
    expect(focus).toContain('outline-offset: 0;')
    expect(focus).toContain('border-color: var(--varia-sideBar-background);')
  })

  it('lets the Data Flow view shrink with its pane and folds its toolbar instead of scrolling it', () => {
    expect(rule('.ssis-df-view')).toContain('min-width: 0;')
    expect(rule('.ssis-df-bar')).not.toContain('overflow-x')
    expect(rule('.ssis-bar-sep:has(+ [data-overflowed])')).toContain('display: none;')
    expect(css).toContain('@container ssis-df-view (max-width: 539px)')
    const view = readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')
    const bar = view.slice(view.indexOf('const dataFlowActionControls = <>'), view.indexOf('<ToolbarOverflow />'))
    for (const label of ['Undo Data Flow', 'Toggle Column Lineage Panel', 'Toggle Data Flow Minimap']) {
      const button = bar.slice(bar.lastIndexOf('<button', bar.indexOf(`aria-label="${label}"`)), bar.indexOf(`aria-label="${label}"`))
      expect(button, label).toContain('{...overflowItem}')
    }
    const save = bar.slice(bar.lastIndexOf('<button'))
    expect(save).toContain('Save Data Flow')
    expect(save).not.toContain('overflowItem')
    // The Toolbox starts closed in a narrow designer, so the button that opens it stays.
    const toolboxAt = bar.indexOf("{...toolboxToggleProps('Data Flow Toolbox'")
    expect(toolboxAt).toBeGreaterThan(0)
    const toolbox = bar.slice(bar.lastIndexOf('<button', toolboxAt), toolboxAt)
    expect(toolbox).not.toContain('overflowItem')
  })

  it('narrows the designer, run and parameter bars by their own width and never scrolls the designer bar', () => {
    expect(rule('.ssis-designer-headers')).toContain('container: ssis-designer / inline-size;')
    expect(rule('.ssis-designer-bar')).not.toContain('overflow-x')
    expect(css).toMatch(/@container ssis-designer \(max-width: 759px\) \{\s*\.ssis-sub-tab > \.tab-label \{/)
    expect(css).not.toMatch(/@(?:media|container)[^{]*\{\s*\.ssis-port-target-(?:prefix|label)/)
    expect(rule('.ssis-params-tab')).toContain('container: ssis-params / inline-size;')
    // In half a window the run bar keeps its icons.
    expect(inContainer('ssis-designer (max-width: 439px)')).toMatch(/\.ssis-run-package > span:not\(\.codicon\) \{ position: absolute;/)
    expect(inContainer('ssis-designer (max-width: 299px)')).toContain('.ssis-designer-bar > .ssis-bar-sep')
    expect(inContainer('ssis-designer (max-width: 299px)')).toContain('.ssis-studio-run-bar { padding-inline: var(--varia-space-1); }')
    // The timer is there from the start: with every button folded it gives way before More Actions does, whatever the width.
    expect(css).toMatch(/\.ssis-studio-run-bar:not\([^{]*\{[^@]*& > \.ssis-run-timer \{ flex-shrink: 10000; min-width: 0; overflow: hidden; \}/)
    expect(readFileSync('src/renderer/src/ssis-studio/RunBar.tsx', 'utf8')).toMatch(/\{\.\.\.overflowFigure\}\s*className="ssis-run-timer"/)
    expect(inContainer('ssis-designer (max-width: 239px)')).toMatch(/\[aria-label="Toggle SSIS Toolbox"\] \{ display: none; \}\s*\.ssis-bar-spacer \{ min-width: 0; \}\s*\.ssis-studio-run-bar > \.ssis-run-status-chip:not\(\.ssis-attach-chip\) \{ position: absolute;/)
    expect(toolboxHasRoom(239)).toBe(false)
  })

  it('centers the empty view of the Output and Timeline tabs in the height of the panel', () => {
    expect(rule('.ssis-exec-output-body:has(> .empty-state)')).toContain('display: flex; flex-direction: column;')
    expect(rule('.ssis-gantt-dock > .empty-state')).toMatch(/flex: 1;.*justify-content: safe center;/)
  })

  it('keeps More Actions in the Data Flow bar of the narrowest half', () => {
    const narrow = inContainer('ssis-df-view (max-width: 299px)')
    expect(narrow).toContain('.ssis-df-bar { padding: 0 var(--varia-space-1); }')
    expect(narrow).toContain('.ssis-df-bar > .ssis-bar-sep { display: none; }')
    expect(narrow).toContain('.ssis-df-task-picker { min-width: 64px; }')
  })

  it('folds the parameter bar into More Actions instead of scrolling it', () => {
    const source = readFileSync('src/renderer/src/ssis-studio/ProjectParamsTab.tsx', 'utf8')
    const bar = source.slice(source.indexOf('aria-label="Project Parameters toolbar"'))
    expect(bar.slice(0, bar.indexOf('\n    </div>'))).toMatch(/<ToolbarOverflow \/>\s*$/)
    const button = (text: string) => bar.slice(bar.lastIndexOf('<button', bar.indexOf(text)), bar.indexOf(text))
    for (const text of ['title="Reload Project.params"', '<span>Env Matrix</span>']) expect(button(text), text).toContain('{...overflowItem}')
    for (const text of ['title="Add Parameter"', "'Save Changes' : 'Saved'}"]) expect(button(text), text).not.toContain('overflowItem')
    expect(rule('.ssis-params-tab > .ssis-studio-toolbar')).toContain('overflow-x: visible;')
    expect(inContainer('ssis-params (max-width: 639px)')).toMatch(/\.ssis-params-add-label, \.ssis-params-tab \.reserved-label \{ position: absolute;/)
    expect(inContainer('ssis-params (max-width: 419px)')).toContain('flex-wrap: wrap;')
  })

  it('keeps the bars of the Output, Problems and Timeline tabs and of the Data Viewers one row of one height', () => {
    const row = rule('.ssis-exec-log-toolbar, .ssis-problems-toolbar, .ssis-gantt-summary, .ssis-dv-bar')
    expect(row).toContain('flex-wrap: nowrap;')
    expect(row).toMatch(/[^-]height: 34px;/)
    expect(row).not.toContain('overflow')
    // Name, bar and the actions that fold; what is not listed never does.
    for (const [file, bar, folding] of [
      ['ExecutionOutputLog', 'ssis-exec-log-toolbar', ['Expand All Groups', 'Collapse All Groups', 'Copy Visible Execution Output', 'Clear Execution Output']],
      ['ProblemsPanel', 'ssis-problems-toolbar', ["'Validate'}", 'Re-lint', 'Clear Live Validation Results']],
      ['ExecutionTimelineDock', 'ssis-gantt-summary', ['aria-label="Critical Path"', 'aria-label="Heat Map"', 'aria-label="Import SSISDB Run"', 'aria-label="Clear Performance Telemetry"']],
      ['DataViewerPanel', 'ssis-dv-bar', ['>Next Buffer<', '>Detach<', 'Find in Data Viewer"', '>Transpose<', "'Export'}"]]
    ] as const) {
      const source = readFileSync(`src/renderer/src/ssis-studio/${file}.tsx`, 'utf8'), from = source.indexOf(`className="${bar}"`)
      const body = source.slice(from, source.indexOf('\n    </div>', from))
      expect(body.slice(0, body.indexOf('>')), bar).toContain('role="toolbar"')
      expect(body, bar).toContain('<ToolbarOverflow />')
      const buttons = body.split('<button').slice(1).filter(button => /\{\.\.\.overflow(Main)?Item\}/.test(button))
      expect(buttons.length, bar).toBe(folding.length)
      for (const [index, text] of folding.entries()) expect(buttons[index], text).toContain(text)
    }
  })

  it('keeps every filter, row count and time label of those bars whole in a narrow pane', () => {
    expect(rule('.ssis-bar-choice[data-overflowed] + .ssis-bar-choice-list')).toContain('display: inline-block;')
    for (const [file, count] of [['ExecutionOutputLog', 2], ['ProblemsPanel', 2]] as const) expect(readFileSync(`src/renderer/src/ssis-studio/${file}.tsx`, 'utf8').match(/<BarChoice /g), file).toHaveLength(count)
    expect(rule('.ssis-dv-tabs .ssis-sub-tab-count')).toContain('flex: none;')
    // Separators, the spacer, the title of the Data Viewers and the label of Pause give their room before a button folds.
    // A style that took them away only once every button is folded would leave a gap with room for a button.
    expect(rule(':is(.ssis-exec-log-toolbar, .ssis-problems-toolbar, .ssis-dv-bar) > .ssis-bar-spacer')).toContain('min-width: 0;')
    for (const [file, count] of [['ExecutionOutputLog', 1], ['ProblemsPanel', 1], ['DataViewerPanel', 3], ['RunBar', 1]] as const) {
      const separators = readFileSync(`src/renderer/src/ssis-studio/${file}.tsx`, 'utf8').match(/<span [^>]*className="ssis-bar-sep"/g)!
      expect(separators, file).toHaveLength(count)
      for (const separator of separators) expect(separator, file).toMatch(/\{\.\.\.overflow(?:Label\(\d\)|LastLabel)\}/)
    }
    for (const bar of ['ssis-dv-bar', 'ssis-exec-log-toolbar', 'ssis-problems-toolbar', 'ssis-studio-run-bar']) {
      for (const [, body] of css.matchAll(new RegExp(`\\n[^\\n{]*\\.${bar}[^\\n{]*:not\\(:has\\(\\[data-overflow-item\\]:not[^\\n{]*\\{([^]*?)\\n\\}`, 'g'))) expect(body, bar).not.toMatch(/display: none|position: absolute/)
    }
    const viewers = readFileSync('src/renderer/src/ssis-studio/DataViewerPanel.tsx', 'utf8')
    expect(viewers).toContain("<span {...overflowLabel(2)}><ReservedLabel text={isPaused ? 'Resume' : 'Pause'}")
    // The title goes for a viewer's buttons only: a bar without a viewer has none, folded or not.
    expect(viewers).toContain('<strong {...(activeEntry ? overflowLabel(1) : {})}>Data Viewers</strong>')
    expect(css.match(/[^\n{}]*\.ssis-dv-title(?: > strong)?\b[^{}]*\{[^}]*display: none/g)).toEqual([expect.stringContaining('.ssis-dv-bar:has([data-overflow-item]) > .ssis-dv-title {')])
    // The row counts grow while rows arrive, and give way before anything else does.
    expect(rule('.ssis-dv-bar > .ssis-dv-metrics')).toContain('flex-shrink: 10000;')
    expect(css).toContain('\n.ssis-dv-panel {\n  container: ssis-dv / inline-size;')
    expect(inContainer('ssis-dv (max-width: 319px)')).toMatch(/\.ssis-pill\[role="status"\] > \.reserved-label \{ position: absolute;/)
    expect(rule('.ssis-dv-tab-name')).toContain('min-width: 0;')
    // Beside the panel's tabs the package name gives way, then the process id, and then the tabs' names, before the button that hides the panel.
    expect(rule('.ssis-exec-output-pkg')).toContain('flex-shrink: 10000; min-width: 0;')
    expect(rule('.ssis-exec-meta-pid')).toContain('min-width: 0; overflow: hidden; text-overflow: ellipsis;')
    expect(inContainer('ssis-dock-head (max-width: 539px)')).toContain('.ssis-exec-meta-pid { display: none; }')
    expect(inContainer('ssis-dock-head (max-width: 479px)')).toContain('.ssis-dock-tab > .tab-label { position: absolute;')
    // The question of an export has its format choice and buttons below the text, which wrap before any is cut off.
    expect(rule('.state-chip-popover.ssis-dv-export-popover')).toContain('width: min(440px, calc(100vw - 16px));')
    expect(rule('.ssis-dv-export-actions')).toMatch(/grid-column: 1 \/ -1;.*flex-wrap: wrap;.*justify-content: flex-end;/)
    const choices = viewers.slice(viewers.indexOf('className="ssis-dv-export-actions"'))
    for (const text of ['<Segmented ', 'Choose File &amp; Export', '<span>Cancel</span>']) expect(choices.slice(0, choices.indexOf('</div>')), text).toContain(text)
    // The iteration of a loop gives way instead of folding a button when it appears.
    expect(rule('.ssis-dv-bar > .ssis-dv-iteration')).toContain('flex-shrink: 1;')
    // The end label is right-aligned at 100%, so the label at 75% must not reach it: two labels in a quarter of the axis.
    // Labels of up to six characters ("0.75ms", "461ms") have that room sooner than longer ones ("12m 30s").
    expect(inContainer('ssis-gantt-ruler (max-width: 359px)')).toContain('.ssis-gantt-tick:nth-child(4) { display: none; }')
    expect(inContainer('ssis-gantt-ruler (max-width: 439px)')).toContain('.has-long-ticks > .ssis-gantt-tick:nth-child(4) { display: none; }')
    expect(inContainer('ssis-gantt-ruler (max-width: 259px)')).toContain('.ssis-gantt-tick:nth-child(2) { display: none; }')
  })

  it('changes no button of the Timeline bar during a run, and moves no row for its note', () => {
    const source = readFileSync('src/renderer/src/ssis-studio/ExecutionTimelineDock.tsx', 'utf8')
    const bar = source.slice(source.indexOf('className="ssis-gantt-summary"'), source.indexOf('className="ssis-gantt-ruler-row"'))
    expect(bar).toContain('<ReservedLabel text={snapshot.statusLabel} options={allRunStatusLabels} />')
    // All that comes, goes or grows is a figure, which gives way before a button does, whatever else is folded.
    const conditional = bar.slice(0, bar.indexOf('ssis-bar-spacer')).split(/&& <span\s+/).slice(1)
    expect(conditional).toHaveLength(2)
    for (const part of conditional) expect(part.startsWith('{...overflowFigure}')).toBe(true)
    expect(bar.match(/\{\.\.\.overflowFigure\}\s*className="(?:ssis-pill warn )?ssis-gantt-kpi"/g)).toHaveLength(5)
    expect(css).toMatch(/\n\.ssis-gantt-summary \{\n  & > \.ssis-gantt-kpi \{ flex-shrink: 1; min-width: 0; \}/)
    expect(rule('.ssis-gantt-kpi strong.is-duration')).toContain('min-width: 7ch;')
    expect(rule('.ssis-gantt-share')).toContain('min-width: 14ch;')
    expect(css).toContain('\n.ssis-gantt-dock {\n  container: ssis-gantt / inline-size;')
    for (const [width, label] of [[1099, 'wide'], [559, 'filter']] as const) expect(inContainer(`ssis-gantt (max-width: ${width}px)`)).toContain(`.ssis-gantt-${label}-label { display: none; }`)
    // At 1024x700 the panel is 486 wide, where the critical path's length fits only without these. They stay to be read out,
    // as does a figure that finds no room.
    expect(inContainer('ssis-gantt (max-width: 559px)')).toMatch(/\.ssis-gantt-source-label, \.ssis-gantt-figure-label \{ position: absolute; [^}]*clip-path: inset\(50%\)/)
    expect(bar.match(/className="ssis-gantt-figure-label"/g)).toHaveLength(3)
    expect(rule(':is(.ssis-gantt-kpi, .ssis-run-timer, .ssis-problem-config-pill, .ssis-run-status-chip > span)[data-overflowed]')).toMatch(/display: inline !important; position: absolute; [^}]*clip-path: inset\(50%\)/)
    expect(source.indexOf('ssis-gantt-warning-strip')).toBeGreaterThan(source.indexOf('className="ssis-gantt-rows"'))
  })

  it('starts a run without folding a button of the Run Bar', () => {
    const source = readFileSync('src/renderer/src/ssis-studio/RunBar.tsx', 'utf8')
    const at = (text: string) => { const index = source.indexOf(text); expect(index, text).toBeGreaterThan(0); return index }
    const selected = at('>Run Selected<'), stop = at('ssis-stop-btn')
    expect(source.slice(selected, stop).match(/<button/g)).toHaveLength(1)
    expect(stop).toBeLessThan(at('text="Pause at Start"'))
    // A label that turns bold when its button is pressed has the room for that.
    const toggles = source.split('<button').slice(1).map(part => part.slice(0, part.indexOf('</button>'))).filter(part => part.includes('aria-pressed=') && part.includes('ssis-run-btn'))
    expect(toggles).toHaveLength(5)
    for (const toggle of toggles) expect(toggle).toContain('<ReservedLabel ')
    const weight = (selector: string) => /font-weight: (\d+);/.exec(rule(selector))?.[1]
    expect(weight('.ssis-run-btn.is-pressed')).toBe('600')
    // So does Pause in the Data Viewers bar, which becomes the primary button as Resume.
    expect(weight(':is(.ssis-run-btn, .ssis-dv-pause) > span > .reserved-label > [data-reserve]')).toBe(weight('.ssis-run-btn.is-pressed'))
    expect(weight('button.primary')).toBe(weight('.ssis-run-btn.is-pressed'))
    // Nor does a count that comes or goes take any: the one in the bar and the one on the tab, of the output and of the problems. Nor does the Timeline tab's dot.
    expect(source.match(/<CornerCount /g)).toHaveLength(4)
    const tabs = source.slice(at('aria-label="Bottom dock views"'))
    expect(tabs.slice(0, tabs.indexOf('</div>'))).not.toContain('ssis-sub-tab-count')
    expect(source).not.toMatch(/ssis-sub-tab-count is-(?:err|warn|live)/)
    expect(rule('.ssis-corner-count')).toContain('position: absolute;')
    expect(rule('.ssis-corner-count')).toContain('top: -3px; right: -3px;')
    expect(rule('.ssis-run-btn.ssis-run-counted')).toContain('padding-inline-end: 26px;')
    expect(toggles.filter(button => button.includes('<CornerCount ')).map(button => button.includes('ssis-run-counted'))).toEqual([true, true])
    expect(rule('.ssis-run-btn, .ssis-dock-tab')).toContain('position: relative;')
    expect(source).toContain('<span {...overflowLastLabel}><ReservedLabel text={chip.label} options={allRunStatusLabels} /></span>')
    expect(readFileSync('src/renderer/src/ssis-studio/AttachDebuggerBanner.tsx', 'utf8')).toContain('<span {...overflowLastLabel}><ReservedLabel text={ssisRunStatusLabels.paused}')
    // The time is shorter once the run is over: 95ms after 00:00.0.
    expect(rule('.ssis-run-timer > :where(span):last-child')).toContain('min-width: 7ch;')
    // Paused is a button with a border, and as wide as the chip it replaces.
    expect(rule('.ssis-run-status-chip')).toContain('padding: 0 8px;')
    expect(rule('.ssis-attach-chip')).toContain('padding: 0 calc(var(--varia-space-2) - 1px);')
  })

  it('takes the labels of the Run Bar before it folds a button, Run Selected, Stop and the target last', () => {
    const source = readFileSync('src/renderer/src/ssis-studio/RunBar.tsx', 'utf8')
    const step = (label: string) => Number(new RegExp(`overflowLabel\\((\\d)\\)[^>]*>(?:<ReservedLabel text=)?(?:"|(?=\{))?${label}`).exec(source)?.[1])
    expect(['Import SSISDB', 'Problems', 'Output', 'Target:'].map(step)).toEqual([1, 1, 1, 1])
    expect(['Restart Windows Host', 'Pause at Start', 'Heat Map', 'Timeline'].map(step)).toEqual([2, 2, 2, 2])
    expect(['Run Selected', 'Stop', '\\{targetDisplayLabel', '\\{portabilityBadge.label'].map(step)).toEqual([3, 3, 3, 4])
    // Also where the badge has no count to stand in for its label (100% Native): its dot stays, and its width stays stable while checking.
    expect(source).toContain('<span {...overflowLabel(4)} className="ssis-port-badge-label"><ReservedLabel text={portabilityBadge.label} options={[\'Portability\', \'Checking…\', \'100% Native\']} /></span>')
    expect(source).toContain('<span className="ssis-port-badge-glyph" aria-hidden="true">')
    expect(css).toMatch(/\.ssis-port-badge-glyph\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;/s)
    // No button folds while it, or one that stays, still has its label, and none looks like another without it.
    const labeled = source.slice(source.indexOf('aria-label="Local SSIS execution controls"'), source.indexOf('<ToolbarOverflow />')).split('<button').slice(1).filter(part => part.includes('{...overflowItem}'))
    expect(labeled).toHaveLength(9)
    for (const button of labeled) expect(button).toMatch(/<span \{\.\.\.overflowLabel\(/)
    const icons = labeled.map(button => /<Icon name=(?:"([\w-]+)"|\{validating \? 'loading' : '([\w-]+)')/.exec(button)?.slice(1).find(Boolean))
    expect(icons).toContain('debug-restart')
    expect(new Set([...icons, 'play', 'debug-stop']).size).toBe(11)
    // A button without its label still says what it does.
    for (const button of source.split('<button').slice(1).map(part => part.slice(0, part.indexOf('</button>'))).filter(part => part.includes('overflowLabel('))) expect(button).toContain('aria-label=')
    expect(css).toMatch(/\.ssis-port-target-label\[data-overflowed\] \+ \.ssis-port-target-label-compact,\s*\.ssis-port-badge-label\[data-overflowed\] \+ \.ssis-port-badge-compact-count \{ display: inline; \}/)
  })

  it('draws a canceled execution output group in neutral foreground to match Run Bar and canvas, keeping warning log lines amber', () => {
    expect(rule('.ssis-exec-group.is-cancelled')).toContain('border-left: 2px solid var(--varia-descriptionForeground);')
    expect(rule('.ssis-exec-group-status.is-cancelled')).toContain('color: var(--varia-descriptionForeground);')
    expect(rule('.ssis-exec-log-row.is-warning')).toContain('border-left-color: var(--varia-warningForeground);')
  })

  it('gives the validation chip the room of its longest text, or of its icon where that does not fit, whatever it says', () => {
    expect(rule('.ssis-problem-status')).toContain('flex: 1 0 auto;')
    expect(rule('.ssis-problem-status')).toContain('min-width: 28px;')
    expect(rule('.ssis-problem-status-room')).toContain('visibility: hidden;')
    expect(rule('.state-chip-trigger.ssis-problem-status-chip')).toContain('min-width: 28px;')
    expect(rule('.ssis-problems-toolbar:not(:has(> .ssis-bar-choice:not([data-overflowed]))) > .ssis-exec-search-box')).toContain('min-width: calc(96px - 28px - 6px);')
    expect(rule('.ssis-problem-status:has(> .ssis-problem-status-room[data-overflowed]) .ssis-problem-status-text')).toContain('display: none;')
  })

  it('reserves extra height for the Data Flow toolbar when Data Viewers and Output are open', () => {
    const designer = readFileSync('src/renderer/src/ssis-studio/canvas/PackageDesignerTab.tsx', 'utf8')
    expect(designer).toContain('export const SSIS_DATA_FLOW_MIN_BODY_HEIGHT = 260')
    expect(designer).toContain('minPrimaryBesidePanes(designerMetrics.height, bottomDockOverhead, SSIS_DATA_FLOW_MIN_BODY_HEIGHT, SSIS_DESIGNER_MIN_BODY_HEIGHT, bottomDockSpecs)')
    expect(designer).toContain('useFlexPanes(designerMetrics.height, bottomDockOverhead, bottomDockMinPrimaryHeight, bottomDockSpecs)')
  })

  it('leaves a gap between the state and Heat Map badges of a box, and puts them side by side in a low one', () => {
    const gap = CARD_SECOND_BADGE_MIDDLE - CARD_FIRST_BADGE_MIDDLE - CARD_BADGE_HEIGHT
    expect(gap).toBeGreaterThanOrEqual(4)
    // Clear of the heat meter along the bottom of the box and of a component's header.
    for (const meter of [TASK_HEIGHT - 5, DF_CARD_HEADER_HEIGHT - 4]) expect(CARD_SECOND_BADGE_MIDDLE + CARD_BADGE_HEIGHT / 2).toBeLessThan(meter)
    expect([44, TASK_HEIGHT].map(secondBadgeFits)).toEqual([false, true])
    const engine = readFileSync('src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts', 'utf8')
    expect(engine.match(/const bh = CARD_BADGE_HEIGHT/g)).toHaveLength(2)
    expect(engine.match(/node\.y \+ CARD_SECOND_BADGE_MIDDLE/g)).toHaveLength(2)
  })

  it('wraps the text of the connection cards of a remote host', () => {
    expect(css.match(/\n\.ssis-rhost-mode-card \{([^}]*)\}/)?.[1]).toMatch(/min-width: 0;[^]*white-space: normal;/)
  })

  it('keeps the traced column and the button that ends the trace on a small canvas', () => {
    expect(rule('.ssis-df-lineage-hud-col, .ssis-df-lineage-hud-type')).toMatch(/min-width: 0;.*text-overflow: ellipsis; white-space: nowrap;/)
    expect(rule('.ssis-df-lineage-hud > .ssis-pill, .ssis-df-lineage-hud > .ssis-hud-btn')).toContain('flex: none;')
    expect(inContainer('(max-width: 439px)')).toContain('.ssis-df-lineage-hud > .ssis-df-lineage-hud-label, .ssis-df-lineage-hud > .ssis-df-lineage-hud-type { display: none; }')
    expect(inContainer('(max-width: 339px)')).toContain('.ssis-df-lineage-hud > .ssis-df-lineage-hud-hops { display: none; }')
    expect(readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')).toMatch(/ssis-df-lineage-hud-col" title=\{`\$\{activeTrace\.columnName\} \$\{activeTrace\.formattedType\}`\}/)
  })

  it('fits the zoom buttons in the narrowest canvas', () => {
    expect(inContainer('(max-width: 239px)')).toContain('.ssis-canvas-hud-bl > .ssis-hud-zoom-pct { display: none; }')
  })

  it('keeps the selection bar on one row, cutting the kind first', () => {
    expect(rule('.ssis-selection-hud')).toContain('flex-wrap: nowrap;')
    expect(rule('.ssis-sel-title')).toContain('flex: none;')
    expect(css).toContain('.ssis-selection-hud:not(:has([data-overflow-item]:not([data-overflowed]))) > .ssis-sel-title')
    expect(rule('.ssis-selection-hud > .ssis-sel-kind')).toContain('flex-shrink: 10000;')
    expect(rule('.ssis-sel-kind')).toContain('text-overflow: ellipsis; white-space: nowrap;')
    for (const file of ['PackageDesignerTab', 'DataFlowView']) {
      const view = readFileSync(`src/renderer/src/ssis-studio/canvas/${file}.tsx`, 'utf8')
      const huds = view.split('className="ssis-selection-hud').slice(1)
      expect(huds.length, file).toBeGreaterThan(0)
      for (const hud of huds) {
        expect(hud.slice(0, hud.indexOf('>')), file).toContain('data-overflow-toolbar=""')
        expect(hud, file).toContain('<ToolbarOverflow')
      }
      const kinds = [...view.matchAll(/<strong className="ssis-sel-title"(?: aria-live="polite")? title=(.*)>.*<\/strong>\n\s*<span className="ssis-sel-kind"( \{\.\.\.overflowText\})?>/g)]
      expect(kinds.length, file).toBe(view.split('"ssis-sel-kind"').length - 1)
      // A kind with room for less than a word goes, and the tooltip of the name still has it.
      for (const [, title, goes] of kinds) {
        expect(title, file).toMatch(/^\{`\$\{.+\} \(.+\)`\}$/)
        expect(goes, file).toBeTruthy()
      }
    }
  })

  it('keeps the names in a narrow Toolbox and connection tray readable and on one line', () => {
    const oneLine = /min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/
    expect(rule('.ssis-toolbox')).toContain('container: ssis-toolbox / inline-size;')
    expect(rule('.ssis-toolbox-title')).toContain('flex: none; white-space: nowrap;')
    expect(rule('.ssis-toolbox-cat > [data-icon], .ssis-toolbox-count')).toContain('flex: none;')
    expect(rule('.ssis-toolbox-cat > :where(span):not([data-icon], .ssis-toolbox-count)')).toMatch(oneLine)
    expect(rule('.ssis-toolbox-ext-note > .ui-button')).toContain('max-width: 100%;')
    expect(rule('.ssis-toolbox-ext-note > .ui-button > span:not(.codicon)')).toContain('text-overflow: ellipsis;')
    const toolbox = inContainer('ssis-toolbox (max-width: 199px)')
    for (const part of ['.ssis-toolbox-hint', '.ssis-toolbox-subhint', '.ssis-toolbox-vendor-badge', '.ssis-toolbox-role-badge']) expect(toolbox, part).toContain(part)
    expect(toolbox).toContain('{ display: none; }')
    expect(css).toContain('.ssis-conn-tray-bar { container: ssis-conn-tray / inline-size; }')
    expect(inContainer('ssis-conn-tray (max-width: 299px)')).toContain('.ssis-conn-tray-project { display: none; }')
    expect(inContainer('ssis-conn-tray (max-width: 519px)')).toContain('.ssis-conn-tray-actions > .ssis-tray-btn > span:not(.codicon) { position: absolute; width: 1px;')
    expect(rule('.ssis-conn-tray-title')).toContain('min-width: 0;')
    expect(rule('.ssis-conn-tray-actions')).toContain('flex: none;')
  })

  it('starts the Toolbox closed only where it would take most of the canvas', () => {
    expect([undefined, 415, 599, 600, 1200].map(width => toolboxFits(width))).toEqual([true, false, false, true, true])
    expect([undefined, 243, 399, 400].map(width => toolboxHasRoom(width))).toEqual([true, false, false, true])
  })

  it('gives names and values in the grids the room they need at the default pane widths', () => {
    const grid = readFileSync('src/renderer/src/ssis-studio/properties/ssis-properties.css', 'utf8').replaceAll('\r\n', '\n')
    const block = (selector: string) => grid.slice(grid.indexOf(`\n${selector} {`), grid.indexOf('}', grid.indexOf(`\n${selector} {`)))
    // Every value starts at one line: a list has padding of its own, and text to read has the border of a field.
    expect(grid.slice(grid.indexOf('\n.ssis-props-input,\n.ssis-props-select {'))).toContain('\n.ssis-props-select {\n  padding-inline-start: 0;\n}')
    for (const selector of ['.ssis-props-input,\n.ssis-props-select', '.ssis-props-readonly']) {
      expect(block(selector), selector).toContain('padding: 0 var(--varia-space-1);')
      expect(block(selector), selector).toContain('border: 1px solid transparent;')
    }
    // A value being typed ends before the button over it, and a button that cannot be used is not drawn over a name.
    expect(block('.ssis-props-row:is(:hover, :focus-within, .is-focused) .ssis-props-input:not(:last-child)')).toContain('padding-inline-end: 24px;')
    expect(block('.ssis-props-fx-btn:not(.has-expr):disabled')).toContain('display: none;')
    // Half of a 332 px pane, and never less than the names had.
    expect(block('.ssis-props-row-main')).toContain('grid-template-columns: max(120px, 44%, min(164px, 50%)) minmax(0, 1fr);')
    // A package has the longest one, which needs about 190 px in bold.
    expect(block('.ssis-props-root.has-long-names .ssis-props-row-main')).toContain('grid-template-columns: max(120px, 44%, min(196px, 60%)) minmax(0, 1fr);')
    // Neither the mark of a changed value nor the button for an expression takes room from the name.
    expect(block('.ssis-props-key')).toContain('position: relative;')
    for (const selector of ['.ssis-props-mod-dot', '.ssis-props-fx-btn:not(.has-expr)']) expect(block(selector), selector).toContain('position: absolute;')
    // Nor does the button that resets a value from the value, and unseen it takes no clicks.
    expect(block('.ssis-props-val')).toContain('position: relative;')
    expect(block('.ssis-props-action-btn')).toMatch(/position: absolute;[\s\S]*opacity: 0;\n {2}pointer-events: none;/)
    expect(block('.ssis-props-select + .ssis-props-action-btn')).toContain('inset-inline-end: 24px;')
    // Text of several lines grows over the rows below it; at rest it ends in an ellipsis where it is cut.
    for (const selector of ['.ssis-props-input,\n.ssis-props-select', '.ssis-props-picker-select']) expect(block(selector), selector).toContain('text-overflow: ellipsis;')
    for (const selector of ['.ssis-props-textarea', '.ssis-props-lines']) expect(block(selector), selector).toMatch(/overflow: hidden;[\s\S]*text-overflow: ellipsis;/)
    expect(block('.ssis-props-lines:has(+ :focus)')).toContain('display: none;')
    expect(block('.ssis-props-textarea:focus')).toContain('position: absolute;')
    const share = (column: string) => Number(/width: ([\d.]+)%/.exec(rule(`.ssis-col-var-${column}`))![1])
    expect(share('scope')).toBeGreaterThanOrEqual(18.5)
    expect(share('expr')).toBeGreaterThanOrEqual(18)
    // At the width where the table starts to scroll, Design Value still shows a date; the default pane needs no scrolling.
    const narrowest = Number(/min-width: (\d+)px/.exec(rule('.ssis-studio-grid.ssis-vars-grid'))![1])
    expect(narrowest).toBeLessThanOrEqual(830)
    expect(narrowest * (1 - ['name', 'scope', 'expr', 'preview'].reduce((sum, column) => sum + share(column), 0) / 100) - 96 - 60).toBeGreaterThanOrEqual(98)
    expect(narrowest * share('expr') / 100).toBeGreaterThanOrEqual(147)
    expect(rule('.ssis-grid-select')).toContain('text-overflow: ellipsis;')
    // The level itself says enough where the words before it would cut it.
    expect(css).toContain('@container ssis-params (max-width: 879px) { .ssis-protection-kind { display: none; } }')
  })

  it('ends the lists in narrow bars in an ellipsis, and names their choice in a tooltip', () => {
    // On the rule itself: Chromium does not draw an ellipsis that only a container query adds to a list already on screen.
    for (const selector of ['.ssis-compact-select', '.ssis-eh-field > select', '.ssis-df-task-picker select']) expect(rule(selector), selector).toContain('text-overflow: ellipsis;')
    expect(css).not.toMatch(/^ +[^{\n]*select[^{\n]*\{[^}\n]*text-overflow/m)
    // Every list these rules draw, wherever it is: the class of the list itself, or of the label around it.
    const untitled: string[] = [], titled: string[] = []
    for (const file of readdirSync('src/renderer/src/ssis-studio', { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.tsx'))) {
      const parts = readFileSync(`src/renderer/src/ssis-studio/${file}`, 'utf8').split('<select')
      parts.slice(1).forEach((list, index) => {
        const props = list.slice(0, list.indexOf('<option')), before = parts[index]!
        const label = before.slice(Math.max(0, before.lastIndexOf('<label')))
        if (!/ssis-compact-select|ssis-props-picker-select/.test(props) && !/^<label className="ssis-(eh-field|df-task-picker)"(?![\s\S]*<\/label>)/.test(label)) return
        (props.includes('title={') ? titled : untitled).push(/aria-label="([^"]+)"/.exec(props)?.[1] ?? file)
      })
    }
    expect(untitled).toEqual([])
    expect(titled).toEqual(expect.arrayContaining(['Target SQL Server Connection', 'Filter by Solution', 'Filter Variables by Scope', 'Active Data Flow Task', 'Event Handler Type', 'Inspected SSIS Object']))
  })

  it('gives the expression preview one height', () => {
    expect(rule('.ssis-expr-live-main, .ssis-expr-overrides')).toContain('height: 118px;')
  })

  // Plain fields drew the ring two pixels outside themselves, and boxes around a field only recoloured their border.
  it('shows the focus of every field in an SSIS editor as the shared field does', () => {
    const ring = 'outline: var(--varia-space-0) solid var(--varia-focusBorder);'
    const inset = 'outline-offset: calc(-1 * var(--varia-space-0));'
    expect(rule('.ui-field:focus-visible, .ui-button:focus-visible')).toContain(`${ring} ${inset}`)
    expect(rule('.ssis-expr-editor-box:focus-within, .ssis-ed-monaco-box:focus-within')).toContain(`${ring} ${inset}`)
    const grid = readFileSync('src/renderer/src/ssis-studio/properties/ssis-properties.css', 'utf8')
    expect(grid.replace(/\r/g, '')).toContain(`.ssis-props-input:focus-visible,\n.ssis-props-select:focus-visible,\n.ssis-props-add-input:focus-visible {\n  ${ring}\n  ${inset}\n}`)
    const editor = readFileSync('src/renderer/src/ssis-studio/ConnectionManagerEditor.tsx', 'utf8')
    const fields = editor.split(/(?=<(?:input|select|textarea)\s)/).slice(1).map(text => text.slice(0, 160)).filter(text => !/type="checkbox"/.test(text))
    expect(fields.length).toBeGreaterThan(20)
    expect(fields.filter(text => !/className="[^"]*\bui-field\b/.test(text))).toEqual([])
  })

  // The dialog's own field rules made the rows with a list taller there than the rows with text.
  it('leaves the property grid its own field sizes inside a dialog', () => {
    const dialogFields = css.split('\n').filter(line => /^\.connection-modal (input|select)\S*:where\(/.test(line))
    expect(dialogFields).toHaveLength(2)
    expect(dialogFields.find(line => line.startsWith('.connection-modal input'))).toContain(':where(:not(.ui-field, [type="radio"], [class^="ssis-props-"]))')
    expect(dialogFields.find(line => line.startsWith('.connection-modal select'))).toContain(':where(:not(.ui-field, [class^="ssis-props-"]))')
  })

  it('keeps red in the Timeline for failures, not for the critical path of a run that succeeded', () => {
    const red = /error|critical(Back|Fore)/
    const blocks = [...css.matchAll(/^([^{}\n]*\.ssis-gantt-(?:bar|kpi|crit-tag|delta)\b[^{}\n]*) \{([^}]*)\}/gm)]
    expect(blocks.length).toBeGreaterThan(8)
    expect(blocks.filter(([, , body]) => red.test(body!)).map(([, selector]) => selector)).toEqual(['.ssis-gantt-bar.is-failed'])
    // A failed bar on the critical path stays red: its rule comes later.
    expect(css.indexOf('\n.ssis-gantt-bar.is-failed {')).toBeGreaterThan(css.indexOf('\n.ssis-gantt-bar.is-critical {'))
  })

  it('hides the minimap where it would cover the zoom buttons', () => {
    expect(rule('.ssis-canvas-shell')).toContain('container-type: size;')
    const hiddenAt = (axis: string) => Number(new RegExp(`@container \\(max-${axis}: (\\d+)px\\) \\{ \\.ssis-minimap \\{ display: none; \\} \\}`).exec(css)![1])
    const width = hiddenAt('width'), height = hiddenAt('height')
    // The toggle in the toolbar goes by the same sizes.
    // A canvas left short by a pane belongs to the diagram.
    expect(height).toBeGreaterThanOrEqual(319)
    expect([minimapFits({ width, height: 900 }), minimapFits({ width: 900, height }), minimapFits({ width: width + 1, height: height + 1 })]).toEqual([false, false, true])
  })
})
