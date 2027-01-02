// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { Window as HappyWindow } from 'happy-dom'
import { layoutPlans } from '../src/renderer/src/plans/layout'
import { largePlan } from './fixtures/plans/large'
import type { PlanStatement } from '../src/shared/plans'
import { windows } from '../src/renderer/src/core/windows'

const measured = vi.hoisted(() => ({ text: vi.fn((value: string) => ({ width: value.length * 7 })), number: vi.fn((value: number | null | undefined) => value == null ? 'Unavailable' : String(value)) }))
vi.mock('../src/renderer/src/plans/diagnostics', async original => ({ ...await original<typeof import('../src/renderer/src/plans/diagnostics')>(), formatPlanMetric: measured.number }))
// init: a pending initialization. limit: the advertised WebGL size limit. allocatable: what the browser really allocates.
const gpu = vi.hoisted(() => ({ init: undefined as Promise<void> | undefined, limit: 0, allocatable: 0, texts: new Set<{ render(): void }>() }))
vi.mock('pixi.js/unsafe-eval', () => ({}))
vi.mock('pixi.js', async original => {
  // The real reference-counted text cache, without rasterizing: happy-dom has no canvas or WebGL.
  const { AbstractTextSystem } = await original<typeof import('pixi.js')>()
  class TextSystem extends AbstractTextSystem {
    override getTexture() { return {} as ReturnType<InstanceType<typeof AbstractTextSystem>['getTexture']> }
    override returnTexture() {}
  }
  let styles = 0, system: TextSystem
  class Container { position = { set() {} }; scale = { set() {} }; addChild() {} }
  class Graphics extends Container {
    context = this; visible = true
    clear() { return this } rect() { return this } roundRect() { return this } fill() { return this } stroke() { return this }
    moveTo() { return this } lineTo() { return this } save() { return this } translate() { return this } path() { return this } restore() { return this }
  }
  class TextStyle { fill = ''; styleKey = `style${styles++}`; constructor(_options: unknown) {} destroy() {} }
  class Text extends Container {
    text = ''; style: TextStyle; visible = true; private rasterResolution: number | null = null; roundPixels: boolean
    _resolution: number | null = null; _autoResolution = false; private currentKey = ''
    get resolution() { return this.rasterResolution }
    set resolution(value: number | null) { this.rasterResolution = this._resolution = value }
    get styleKey() { return `${this.text}:${this.style.styleKey}:${this._resolution}` }
    constructor(options: { style: TextStyle; roundPixels: boolean }) { super(); this.style = options.style; this.roundPixels = options.roundPixels; gpu.texts.add(this) }
    // Pixi's CanvasTextPipe exchanges the managed texture whenever a visible label's key changes.
    render() {
      if (!this.visible || this.currentKey === this.styleKey) return
      system.decreaseReferenceCount(this.currentKey)
      system.getManagedTexture(this as never)
      this.currentKey = this.styleKey
    }
    destroy() { gpu.texts.delete(this); system.decreaseReferenceCount(this.currentKey) }
  }
  class Application {
    stage = new Container(); canvas = document.createElement('canvas')
    renderer = (canvas => {
      const size = (pixels: number) => Math.max(1, Math.min(pixels, gpu.allocatable || gpu.limit))
      const renderer = { resolution: 1, canvasText: system = new TextSystem({ resolution: 1 } as never, false),
        gl: gpu.limit ? { MAX_RENDERBUFFER_SIZE: 1, MAX_TEXTURE_SIZE: 2, MAX_VIEWPORT_DIMS: 3, isContextLost: () => false,
          getParameter: (name: number) => name === 3 ? [gpu.limit, gpu.limit] : gpu.limit,
          get drawingBufferWidth() { return size(canvas.width) }, get drawingBufferHeight() { return size(canvas.height) } } : undefined,
        resize(width: number, height: number, resolution: number) { renderer.resolution = resolution; canvas.width = Math.round(width * resolution); canvas.height = Math.round(height * resolution) } }
      return renderer
    })(this.canvas)
    init() { return gpu.init ?? Promise.resolve() }
    render() { for (const text of gpu.texts) text.render() }
    destroy() {}
  }
  return { Application, Container, Graphics, GraphicsPath: class {}, Text, TextStyle, CanvasTextMetrics: { measureText: measured.text }, TexturePool: { clear() {} } }
})

vi.mock('../src/renderer/src/core/windows', () => ({ observeResize: () => ({ dispose() {} }), observeIntersection: () => ({ dispose() {} }),
  windowOf: (node: Node) => node.ownerDocument?.defaultView ?? window, windows: { onDidAdopt: vi.fn(() => ({ dispose() {} })) } }))
import { PlanCanvas, minimapRoom, minimapSize } from '../src/renderer/src/plans/PlanCanvas'
import { fit, fitStatement, namedOperatorScale, openingFit, statementToOpen, union, viewport, type PlanCamera, type Rect } from '../src/renderer/src/plans/geometry'

it('restores a linked camera during initialization without emitting camera changes', async () => {
  const root = document.createElement('div'), changed = vi.fn(), frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const canvas = new PlanCanvas({ root, statements: [], layout: layoutPlans([largePlan(2)]),
    colors: { background: '#000000', card: '#000000', text: '#ffffff', muted: '#aaaaaa', border: '#777777', accent: '#8888ff', warning: '#ffff00', overview: '#666666' },
    select() {}, cameraChanged: changed, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  try {
    // Even a remote camera equal to the initial camera must prevent the default Fit.
    canvas.restoreCamera({ x: 0, y: 0, scale: 1 })
    await Promise.resolve()
    expect(canvas.getCamera()).toEqual({ x: 0, y: 0, scale: 1 })
    const remote = { x: 80, y: -20, scale: 0.7 }
    canvas.restoreCamera(remote)
    remote.x = 100
    expect(canvas.getCamera()).toEqual({ x: 80, y: -20, scale: 0.7 })
    canvas.restoreCamera({ x: NaN, y: 0, scale: 1 })
    expect(canvas.getCamera()).toEqual({ x: 80, y: -20, scale: 0.7 })
    expect(changed).not.toHaveBeenCalled()
    canvas.pan(10, 20)
    expect(changed).toHaveBeenCalledExactlyOnceWith({ x: 90, y: 0, scale: 0.7 })
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('allocates and measures row-flow labels only for visible label bounds, including counter updates', async () => {
  const input = largePlan(10_000, 'wide'), layout = layoutPlans([input]), root = document.createElement('div')
  Object.defineProperty(root, 'clientWidth', { value: 600 }); Object.defineProperty(root, 'clientHeight', { value: 400 })
  document.body.append(root)
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const statement: PlanStatement = { id: input.id, text: '', type: 'SELECT', estimatedCost: null, warnings: [], nodes: input.nodes.map((node, i) => ({ ...node,
    nodeId: String(i), physicalOp: 'Constant Scan', logicalOp: 'Constant Scan', object: '', warnings: [], properties: [], estimatedRows: i + 1,
    actualRows: null, estimatedCost: null, elapsedMs: null, cpuMs: null, executions: null })) }
  const canvas = new PlanCanvas({ root, statements: [statement], layout, camera: { x: 0, y: 200 - layout.nodes[0].y, scale: 1 },
    colors: { background: '#000000', card: '#000000', text: '#ffffff', muted: '#aaaaaa', border: '#777777', accent: '#8888ff', warning: '#ffff00', overview: '#666666' },
    rowFlow: true, minimap: true, select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const rendering = canvas as unknown as { draw(): void; pool: { stats: { active: number }; active: Map<string, unknown> } }
  try {
    await Promise.resolve()
    rendering.draw()
    expect(rendering.pool.stats.active).toBeLessThan(64)
    expect(measured.text.mock.calls.length).toBeLessThan(200)
    expect(measured.number.mock.calls.length).toBeLessThan(64)
    measured.text.mockClear()
    measured.number.mockClear()
    canvas.update([{ ...statement, nodes: statement.nodes.map((node, i) => ({ ...node, actualRows: i * 3 })) }])
    rendering.draw()
    expect(rendering.pool.stats.active).toBeLessThan(64)
    expect(measured.text.mock.calls.length).toBeLessThan(200)
    expect(measured.number.mock.calls.length).toBeLessThan(64)
    // An edge just below the viewport can still have a visible label above it.
    const end = layout.edges[0].points.at(-1)!
    canvas.setCamera({ x: 0, y: 400 - end.y + 6, scale: 1 })
    rendering.draw()
    expect(rendering.pool.active.has('flow:' + layout.edges[0].childId)).toBe(true)
  } finally { canvas.dispose(); root.remove(); frames.mockRestore() }
})

it.each([1, 1.25, 2, 3])('rasterizes visible labels at their displayed pixel size on a %s× display', async ratio => {
  const pixelRatio = vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(ratio)
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), input = largePlan(2), layout = layoutPlans([input])
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  const statement: PlanStatement = { id: input.id, text: '', type: 'SELECT', estimatedCost: null, warnings: [], nodes: input.nodes.map(node => ({ ...node,
    nodeId: node.id, physicalOp: 'Index Seek', logicalOp: 'Index Seek', object: 'dbo.Orders', warnings: [], properties: [], estimatedRows: 10,
    actualRows: null, estimatedCost: null, elapsedMs: null, cpuMs: null, executions: null })) }
  const canvas = new PlanCanvas({ root, statements: [statement], layout, camera: { x: 0, y: 0, scale: 1 },
    colors: { background: '#000000', card: '#000000', text: '#ffffff', muted: '#aaaaaa', border: '#777777', accent: '#8888ff', warning: '#ffff00', overview: '#666666' },
    rowFlow: true, select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const rendering = canvas as unknown as {
    draw(): void; app: { renderer: { resolution: number } }
    pool: { active: Map<string, { resolution: number; roundPixels: boolean }> }
  }
  try {
    await Promise.resolve()
    expect(rendering.app.renderer.resolution).toBe(ratio)
    for (const scale of [0.35, 0.55, 0.75, 1, 1.2, 2, 3, 1]) {
      canvas.setCamera({ x: 0.25, y: 0.5, scale })
      rendering.draw()
      const labels = [...rendering.pool.active.values()]
      expect(labels.length).toBeGreaterThan(0)
      for (const label of labels) {
        expect(label.resolution).toBeCloseTo(Math.max(0.25, Math.min(4, ratio * scale)))
        expect(label.roundPixels).toBe(true)
      }
      // Panning and counter frames must reuse the existing rasters.
      const assignments = vi.spyOn(labels[0], 'resolution', 'set')
      canvas.pan(0.3, 0.6)
      canvas.update([statement])
      rendering.draw()
      expect([...rendering.pool.active.values()]).toContain(labels[0])
      expect(assignments).not.toHaveBeenCalled()
      assignments.mockRestore()
    }
  } finally { canvas.dispose(); frames.mockRestore(); pixelRatio.mockRestore() }
})

it('updates DPI without a size change, moves the watch into a popout, and removes it on disposal', async () => {
  const root = document.createElement('div'), popout = new HappyWindow()
  document.body.append(root)
  const target = popout as unknown as Window, targetDocument = target.document
  const pixelRatio = vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1)
  const targetRatio = vi.spyOn(target, 'devicePixelRatio', 'get').mockReturnValue(3)
  const queries: EventTarget[] = [], targetQueries: EventTarget[] = []
  const query = (list: EventTarget[]) => { const value = new EventTarget(); list.push(value); return value as MediaQueryList }
  const media = vi.spyOn(window, 'matchMedia').mockImplementation(() => query(queries))
  const targetMedia = vi.spyOn(target, 'matchMedia').mockImplementation(() => query(targetQueries))
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const targetFrames = vi.spyOn(target, 'requestAnimationFrame').mockReturnValue(2)
  const canvas = new PlanCanvas({ root, statements: [], layout: layoutPlans([]), camera: { x: 0, y: 0, scale: 1 },
    colors: { background: '#000000', card: '#000000', text: '#ffffff', muted: '#aaaaaa', border: '#777777', accent: '#8888ff', warning: '#ffff00', overview: '#666666' },
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const rendering = canvas as unknown as { app: { renderer: { resolution: number } } }
  let disposed = false
  try {
    await Promise.resolve()
    pixelRatio.mockReturnValue(1.5)
    queries[0].dispatchEvent(new Event('change'))
    expect(rendering.app.renderer.resolution).toBe(1.5)
    expect(media).toHaveBeenLastCalledWith('(resolution: 1.5dppx)')
    const oldQuery = queries.at(-1)!
    const removeOld = vi.spyOn(oldQuery, 'removeEventListener')
    targetDocument.body.append(root)
    vi.mocked(windows.onDidAdopt).mock.calls.at(-1)![0]()
    expect(removeOld).toHaveBeenCalledWith('change', expect.any(Function))
    expect(rendering.app.renderer.resolution).toBe(3)
    expect(targetMedia).toHaveBeenLastCalledWith('(resolution: 3dppx)')
    const removeTarget = vi.spyOn(targetQueries.at(-1)!, 'removeEventListener')
    canvas.dispose()
    disposed = true
    expect(removeTarget).toHaveBeenCalledWith('change', expect.any(Function))
  } finally {
    if (!disposed) canvas.dispose()
    root.remove(); await popout.happyDOM.close()
    frames.mockRestore(); targetFrames.mockRestore(); media.mockRestore(); targetMedia.mockRestore(); pixelRatio.mockRestore(); targetRatio.mockRestore()
  }
})

const colors = { background: '#000000', card: '#000000', text: '#ffffff', muted: '#aaaaaa', border: '#777777', accent: '#8888ff', warning: '#ffff00', overview: '#666666' }
const seeks = (input: ReturnType<typeof largePlan>): PlanStatement => ({ id: input.id, text: '', type: 'SELECT', estimatedCost: null, warnings: [], nodes: input.nodes.map(node => ({ ...node,
  nodeId: node.id, physicalOp: 'Index Seek', logicalOp: 'Index Seek', object: 'dbo.Orders', warnings: [], properties: [], estimatedRows: 10,
  actualRows: null, estimatedCost: null, elapsedMs: null, cpuMs: null, executions: null })) })

it('keeps an explicit camera requested while Pixi initializes instead of the default Fit', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const start = () => {
    let initialized!: () => void
    const pending = gpu.init = new Promise<void>(resolve => { initialized = resolve })
    const root = document.createElement('div'), changed = vi.fn()
    Object.defineProperty(root, 'clientWidth', { value: 600 }); Object.defineProperty(root, 'clientHeight', { value: 400 })
    const canvas = new PlanCanvas({ root, statements: [], layout: layoutPlans([largePlan(200)]), colors,
      select() {}, cameraChanged: changed, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
    return { canvas, changed, async finish() { initialized(); await pending; await Promise.resolve() } }
  }
  try {
    const early = start()
    early.canvas.setCamera({ x: 50, y: 40, scale: 2 })
    await early.finish()
    expect(early.canvas.getCamera()).toEqual({ x: 50, y: 40, scale: 2 })
    expect(early.changed).toHaveBeenCalledExactlyOnceWith({ x: 50, y: 40, scale: 2 })
    early.canvas.dispose()
    // A request equal to the default camera is still a request.
    const same = start()
    same.canvas.setCamera({ x: 0, y: 0, scale: 1 })
    await same.finish()
    expect(same.canvas.getCamera()).toEqual({ x: 0, y: 0, scale: 1 })
    same.canvas.dispose()
    // Without a request, and after one that derives from the still unmeasured viewport, the plan is fitted.
    for (const unmeasured of [(_canvas: PlanCanvas) => {}, (canvas: PlanCanvas) => canvas.zoom(2), (canvas: PlanCanvas) => canvas.setCamera({ x: NaN, y: 0, scale: 1 })]) {
      const fitted = start()
      unmeasured(fitted.canvas)
      await fitted.finish()
      expect(fitted.canvas.getCamera().scale).toBeLessThan(1)
      fitted.canvas.dispose()
    }
  } finally { gpu.init = undefined; frames.mockRestore() }
})

it('releases retired text cache keys over a long zoom session and keeps shared textures while panning', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), layout = layoutPlans([largePlan(2)]), statement = seeks(largePlan(2))
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  const canvas = new PlanCanvas({ root, statements: [statement], layout, camera: { x: 0, y: 0, scale: 1 }, colors,
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const rendering = canvas as unknown as { draw(): void; pool: { active: Map<string, { styleKey: string }> }
    app: { renderer: { canvasText: { _activeTextures: Record<string, { texture: unknown; usageCount: number } | null>; getReferenceCount(key: string): number } } } }
  const cache = () => rendering.app.renderer.canvasText._activeTextures
  try {
    await Promise.resolve()
    rendering.draw()
    expect(rendering.pool.active.size).toBe(5)
    // Both operators have the same name and object, so each pair of labels shares one texture.
    expect(Object.keys(cache()).length).toBe(3)
    for (let step = 1; step <= 2000; step++) {
      canvas.setCamera({ x: 0, y: 0, scale: 1 + step * 0.000001 })
      rendering.draw()
    }
    expect(Object.keys(cache()).length).toBe(3)
    expect(Object.values(cache()).every(Boolean)).toBe(true)
    const operator = rendering.pool.active.get(layout.nodes[0].id + ':op')!.styleKey
    expect(operator.endsWith(':' + (1 + 2000 * 0.000001))).toBe(true)
    expect(rendering.app.renderer.canvasText.getReferenceCount(operator)).toBe(2)
    const textures = Object.entries(cache()).map(([key, entry]) => [key, entry!.texture] as const)
    canvas.pan(0.3, 0.6)
    canvas.update([statement])
    rendering.draw()
    expect(Object.keys(cache()).length).toBe(3)
    for (const [key, texture] of textures) expect(cache()[key]!.texture).toBe(texture)
    // A live counter retires its previous text on every frame.
    for (let rows = 1; rows <= 200; rows++) {
      canvas.update([{ ...statement, nodes: statement.nodes.map(node => ({ ...node, object: '', actualRows: rows })) }])
      rendering.draw()
    }
    expect(Object.keys(cache()).length).toBe(3)
    expect(Object.values(cache()).every(Boolean)).toBe(true)
  } finally { canvas.dispose(); frames.mockRestore() }
  expect(gpu.texts.size).toBe(0)
})

it('lowers the effective resolution to the device drawing-buffer limit and falls back when it still cannot be allocated', async () => {
  const pixelRatio = vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3)
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const queries: EventTarget[] = []
  const media = vi.spyOn(window, 'matchMedia').mockImplementation(() => { const value = new EventTarget(); queries.push(value); return value as MediaQueryList })
  const root = document.createElement('div'), layout = layoutPlans([largePlan(2)])
  const size = { width: 1200, height: 20 }
  Object.defineProperty(root, 'clientWidth', { get: () => size.width }); Object.defineProperty(root, 'clientHeight', { get: () => size.height })
  const failed = vi.fn()
  gpu.limit = 16384
  const canvas = new PlanCanvas({ root, statements: [seeks(largePlan(2))], layout, camera: { x: 0, y: -layout.bounds.y, scale: 1 }, colors,
    select() {}, cameraChanged() {}, hover() {}, failed })
  const rendering = canvas as unknown as { draw(): void; resize(): void; pool: { active: Map<string, { resolution: number }> }
    app: { canvas: HTMLCanvasElement; renderer: { resolution: number; gl: { drawingBufferWidth: number; drawingBufferHeight: number } } } }
  const backing = () => ({ resolution: rendering.app.renderer.resolution, requested: rendering.app.canvas.width, actual: rendering.app.renderer.gl.drawingBufferWidth })
  try {
    await Promise.resolve()
    // Full DPI while the backing store fits.
    expect(backing()).toEqual({ resolution: 3, requested: 3600, actual: 3600 })
    size.width = 5500
    rendering.resize()
    expect(backing()).toEqual({ resolution: 16384 / 5500, requested: 16384, actual: 16384 })
    rendering.draw()
    const labels = [...rendering.pool.active.values()]
    expect(labels.length).toBeGreaterThan(0)
    for (const label of labels) expect(label.resolution).toBe(16384 / 5500)
    // A lower display DPI fits again; returning to 3x is limited again.
    pixelRatio.mockReturnValue(2)
    queries.at(-1)!.dispatchEvent(new Event('change'))
    expect(backing()).toEqual({ resolution: 2, requested: 11000, actual: 11000 })
    pixelRatio.mockReturnValue(3)
    queries.at(-1)!.dispatchEvent(new Event('change'))
    expect(backing()).toEqual({ resolution: 16384 / 5500, requested: 16384, actual: 16384 })
    // The browser can allocate less than it advertises; the actual drawing buffer decides.
    gpu.allocatable = 8192
    rendering.resize()
    expect(backing()).toEqual({ resolution: 8192 / 5500, requested: 8192, actual: 8192 })
    // A collapsed root below 50% zoom rounds to a 0-pixel canvas; its 1-pixel drawing buffer is not a failure.
    pixelRatio.mockReturnValue(0.4)
    size.width = size.height = 0
    rendering.resize()
    expect(backing()).toEqual({ resolution: 0.4, requested: 0, actual: 1 })
    expect(failed).not.toHaveBeenCalled()
    pixelRatio.mockReturnValue(3)
    size.width = 5500; size.height = 20
    // A buffer that never matches the request, and one that cannot be allocated at all, both use the fallback.
    Object.defineProperty(rendering.app.renderer.gl, 'drawingBufferWidth', { configurable: true, get: () => rendering.app.canvas.width - 1 })
    rendering.resize()
    expect(failed).toHaveBeenCalledOnce()
    Object.defineProperty(rendering.app.renderer.gl, 'drawingBufferWidth', { value: 0 })
    rendering.resize()
    expect(failed).toHaveBeenCalledTimes(2)
  } finally { gpu.limit = gpu.allocatable = 0; canvas.dispose(); frames.mockRestore(); media.mockRestore(); pixelRatio.mockRestore() }
})

it('swaps layouts in place via setLayout without tearing down Pixi or losing camera, and refreshes overview and hover state', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div')
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  const makeStatement = (id: string, op: string): PlanStatement => ({
    id, text: '', type: 'SELECT', estimatedCost: null, warnings: [],
    nodes: [{ id: `${id}:0`, parentId: null, nodeId: '0', physicalOp: op, logicalOp: op, object: '', warnings: [], properties: [],
      estimatedRows: 1, actualRows: null, estimatedCost: null, elapsedMs: null, cpuMs: null, executions: null }]
  })
  const firstStatement = makeStatement('s1', 'Index Scan')
  const secondStatement = makeStatement('s2', 'Hash Match')
  const layout1 = layoutPlans([firstStatement])
  const layout2 = layoutPlans([firstStatement, secondStatement])
  const hovered = vi.fn()
  const canvas = new PlanCanvas({ root, statements: [firstStatement], layout: layout1, camera: { x: 12, y: 24, scale: 1 },
    colors: { background: '#000000', card: '#000000', text: '#ffffff', muted: '#aaaaaa', border: '#777777', accent: '#8888ff', warning: '#ffff00', overview: '#666666' },
    minimap: true, minimapInUse: () => true, select() {}, cameraChanged() {}, hover: hovered, failed: () => { throw new Error('Canvas initialization failed') } })
  const rendering = canvas as unknown as {
    draw(): void; hovered?: unknown; overviewDirty: boolean
    pool: { active: Map<string, { text: string }> }
    app: { destroy: ReturnType<typeof vi.fn> }
  }
  const destroySpy = vi.spyOn(rendering.app, 'destroy')
  try {
    await Promise.resolve()
    rendering.draw()
    expect(rendering.overviewDirty).toBe(false)
    expect(rendering.pool.active.has('s1:0:op')).toBe(true)
    expect(rendering.pool.active.has('s2:0:op')).toBe(false)

    // Hover the first operator (stays at the same position when a second statement appends below it).
    rendering.hovered = layout1.nodes[0]
    canvas.setLayout(layout2, [firstStatement, secondStatement])
    expect(destroySpy).not.toHaveBeenCalled()
    expect(canvas.getCamera()).toEqual({ x: 12, y: 24, scale: 1 })
    expect(rendering.overviewDirty).toBe(true)
    expect(rendering.hovered).toEqual(layout2.nodes[0])
    expect(hovered).not.toHaveBeenCalledWith(undefined)

    rendering.draw()
    expect(rendering.pool.active.has('s1:0:op')).toBe(true)
    expect(rendering.pool.active.has('s2:0:op')).toBe(true)

    // Removing the hovered operator from the layout dismisses hover cleanly.
    const layoutOnlySecond = layoutPlans([secondStatement])
    canvas.setLayout(layoutOnlySecond, [secondStatement])
    expect(rendering.hovered).toBeUndefined()
    expect(hovered).toHaveBeenCalledWith(undefined)
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('retains static base geometry across pan, zoom, hover and select, and switches to batched LOD below 0.15', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div')
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  const input = largePlan(12)
  const layout = layoutPlans([input])
  const statement: PlanStatement = {
    id: input.id, text: '', type: 'SELECT', estimatedCost: null, warnings: [],
    nodes: input.nodes.map((node, index) => ({
      ...node, nodeId: String(index), physicalOp: 'Index Seek', logicalOp: 'Index Seek', object: 'dbo.Orders',
      warnings: [], properties: [], estimatedRows: 100, actualRows: 100, estimatedCost: null, elapsedMs: null, cpuMs: null, executions: 1
    }))
  }
  const canvas = new PlanCanvas({
    root, statements: [statement], layout, camera: { x: 0, y: 0, scale: 1 }, colors, rowFlow: true,
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') }
  })
  interface SpyGraphics { visible: boolean; clear(): unknown; fill(): unknown; stroke(): unknown; rect(): unknown; roundRect(): unknown; moveTo(): unknown }
  const rendering = canvas as unknown as {
    draw(): void; hoverNode(node: unknown): void; dismissHover(): void
    edges: SpyGraphics; cards: SpyGraphics; cardIcons: SpyGraphics; lodEdges: SpyGraphics; lodCards: SpyGraphics; overlay: SpyGraphics
  }
  try {
    await Promise.resolve()
    const edgesClear = vi.spyOn(rendering.edges, 'clear')
    const cardsClear = vi.spyOn(rendering.cards, 'clear')
    const iconsClear = vi.spyOn(rendering.cardIcons, 'clear')
    const overlayClear = vi.spyOn(rendering.overlay, 'clear')
    const lodCardsFill = vi.spyOn(rendering.lodCards, 'fill')
    const lodEdgesStroke = vi.spyOn(rendering.lodEdges, 'stroke')

    // Initial draw builds detailed static geometry once.
    rendering.draw()
    expect(edgesClear).toHaveBeenCalledTimes(1)
    expect(cardsClear).toHaveBeenCalledTimes(1)
    expect(iconsClear).toHaveBeenCalledTimes(1)
    expect(overlayClear).toHaveBeenCalledTimes(1)
    expect(rendering.edges.visible).toBe(true)
    expect(rendering.cards.visible).toBe(true)
    expect(rendering.cardIcons.visible).toBe(true)
    expect(rendering.lodEdges.visible).toBe(false)
    expect(rendering.lodCards.visible).toBe(false)

    // Panning, zooming within normal range, hovering and selecting never rebuild base geometry.
    canvas.pan(40, -20)
    rendering.draw()
    canvas.setCamera({ x: 10, y: 10, scale: 0.5 })
    rendering.draw()
    canvas.setCamera({ x: 10, y: 10, scale: 0.25 })
    rendering.draw()
    expect(rendering.cardIcons.visible).toBe(false)
    expect(edgesClear).toHaveBeenCalledTimes(1)
    expect(cardsClear).toHaveBeenCalledTimes(1)
    expect(iconsClear).toHaveBeenCalledTimes(1)
    // Only the outlines follow the zoom below 100%, to keep their size on the screen.
    expect(overlayClear).toHaveBeenCalledTimes(3)

    canvas.select(layout.nodes[0].id)
    rendering.draw()
    rendering.hoverNode(layout.nodes[1])
    rendering.draw()
    rendering.dismissHover()
    rendering.draw()
    expect(edgesClear).toHaveBeenCalledTimes(1)
    expect(cardsClear).toHaveBeenCalledTimes(1)
    expect(iconsClear).toHaveBeenCalledTimes(1)
    expect(overlayClear).toHaveBeenCalledTimes(6)

    // Counter update with unchanged quantized edge width does not rebuild edges or cards.
    canvas.update([{ ...statement, nodes: statement.nodes.map(node => ({ ...node, actualRows: 101 })) }])
    rendering.draw()
    expect(edgesClear).toHaveBeenCalledTimes(1)
    expect(cardsClear).toHaveBeenCalledTimes(1)

    // Counter update with large row jump changes quantized edge width -> rebuilds edges only, not cards.
    canvas.update([{ ...statement, nodes: statement.nodes.map(node => ({ ...node, actualRows: 1_000_000 })) }])
    rendering.draw()
    expect(edgesClear).toHaveBeenCalledTimes(2)
    expect(cardsClear).toHaveBeenCalledTimes(1)

    // Toggling rowFlow rebuilds edges only, not cards.
    canvas.preferences(false, false, new Set())
    rendering.draw()
    expect(edgesClear).toHaveBeenCalledTimes(3)
    expect(cardsClear).toHaveBeenCalledTimes(1)

    // Live activity change updates overlay only, not base geometry.
    canvas.update([{ ...statement, nodes: statement.nodes.map((node, index) => ({ ...node, liveActivity: index === 2 })) }])
    rendering.draw()
    expect(edgesClear).toHaveBeenCalledTimes(3)
    expect(cardsClear).toHaveBeenCalledTimes(1)
    expect(overlayClear).toHaveBeenCalledTimes(7)

    // Theme color change rebuilds base geometry.
    canvas.colors({ ...colors, card: '#111111' })
    rendering.draw()
    expect(edgesClear).toHaveBeenCalledTimes(4)
    expect(cardsClear).toHaveBeenCalledTimes(2)

    // Below 0.15 scale, switches to simplified batched LOD (single fill for all cards, single stroke for all edges).
    canvas.setCamera({ x: 0, y: 0, scale: 0.1 })
    rendering.draw()
    expect(rendering.edges.visible).toBe(false)
    expect(rendering.cards.visible).toBe(false)
    expect(rendering.cardIcons.visible).toBe(false)
    expect(rendering.lodEdges.visible).toBe(true)
    expect(rendering.lodCards.visible).toBe(true)
    expect(lodCardsFill).toHaveBeenCalledTimes(1)
    expect(lodEdgesStroke).toHaveBeenCalledTimes(1)

    // Panning in LOD does not rebuild LOD layers.
    canvas.pan(25, 15)
    rendering.draw()
    expect(lodCardsFill).toHaveBeenCalledTimes(1)
    expect(lodEdgesStroke).toHaveBeenCalledTimes(1)
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('renders compact Est. cost: n% labels on operator cards and batch share on statement headings when costs are available', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div')
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  const stmt1: PlanStatement = {
    id: 's1', text: 'SELECT 1', type: 'SELECT', estimatedCost: 1.0, warnings: ['PlanAffectingConvert'],
    nodes: [
      { id: 's1:0', parentId: null, nodeId: '0', physicalOp: 'Hash Match', logicalOp: 'Inner Join', object: '', warnings: [], properties: [], estimatedRows: 100, actualRows: null, estimatedCost: 1.0, elapsedMs: null, cpuMs: null, executions: null },
      { id: 's1:1', parentId: 's1:0', nodeId: '1', physicalOp: 'Index Scan', logicalOp: 'Index Scan', object: 'dbo.Orders', warnings: [], properties: [], estimatedRows: 100, actualRows: null, estimatedCost: 0.75, elapsedMs: null, cpuMs: null, executions: null }
    ]
  }
  const stmt2: PlanStatement = {
    id: 's2', text: 'SELECT 2', type: 'SELECT', estimatedCost: 3.0, warnings: [],
    nodes: [
      { id: 's2:0', parentId: null, nodeId: '0', physicalOp: 'Table Scan', logicalOp: 'Table Scan', object: 'dbo.Items', warnings: [], properties: [], estimatedRows: 10, actualRows: null, estimatedCost: 3.0, elapsedMs: null, cpuMs: null, executions: null }
    ]
  }
  const layout = layoutPlans([stmt1, stmt2])
  const canvas = new PlanCanvas({
    root, statements: [stmt1, stmt2], layout, camera: { x: 0, y: 0, scale: 1 }, colors,
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') }
  })
  const rendering = canvas as unknown as { draw(): void; pool: { active: Map<string, { text: string }> } }
  try {
    await Promise.resolve()
    rendering.draw()
    expect(rendering.pool.active.get('s1:0:cost')?.text).toBe('Est. cost: 25%')
    expect(rendering.pool.active.get('s1:1:cost')?.text).toBe('Est. cost: 75%')
    expect(rendering.pool.active.get('section:s1')?.text).toContain('Est. 25% of batch')
    expect(rendering.pool.active.get('section:s1')?.text).toContain('Statement 1 · 1 warning')
    expect(rendering.pool.active.get('section:s2')?.text).toContain('Est. 75%')
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('H26: quantizes label textResolution during interactive wheel zoom and re-rasterizes at exact resolution after zoom settles', async () => {
  vi.useFakeTimers()
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), input = largePlan(2), layout = layoutPlans([input]), statement = seeks(input)
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) })
  const canvas = new PlanCanvas({
    root, statements: [statement], layout, camera: { x: 0, y: 0, scale: 1 }, colors,
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') }
  })
  const rendering = canvas as unknown as {
    draw(): void
    pool: { active: Map<string, { resolution: number }> }
  }
  try {
    await Promise.resolve()
    rendering.draw()
    const opKey = layout.nodes[0].id + ':op'
    expect(rendering.pool.active.get(opKey)?.resolution).toBe(1)

    // Ten tiny ctrl-wheel zoom ticks stay inside the 1.0 bucket instead of changing label resolution on every tick.
    const seenResolutions = new Set<number>()
    for (let i = 0; i < 10; i++) {
      const ev = Object.assign(new Event('wheel', { cancelable: true }), { deltaY: -2, deltaX: 0, deltaMode: 0, ctrlKey: true, metaKey: false, shiftKey: false, clientX: 600, clientY: 400 })
      root.dispatchEvent(ev)
      rendering.draw()
      seenResolutions.add(rendering.pool.active.get(opKey)!.resolution)
    }
    const settledScale = canvas.getCamera().scale
    expect(settledScale).toBeGreaterThan(1.05)
    expect(settledScale).toBeLessThan(1.25)
    // Bucket stays at 1.0 during active zoom.
    expect([...seenResolutions]).toEqual([1])

    // Once zoom settles (150ms), label resolution snaps cleanly to the exact displayed resolution.
    vi.advanceTimersByTime(150)
    rendering.draw()
    expect(rendering.pool.active.get(opKey)?.resolution).toBeCloseTo(settledScale)
  } finally {
    canvas.dispose()
    frames.mockRestore()
    vi.useRealTimers()
  }
})

it('M1: dims non-matching operator labels and highlights matching operators when setFilter is active, and restores on clear', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), input = largePlan(2), layout = layoutPlans([input]), statement = seeks(input)
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  const canvas = new PlanCanvas({
    root, statements: [statement], layout, camera: { x: 0, y: 0, scale: 1 }, colors,
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') }
  })
  const rendering = canvas as unknown as {
    draw(): void
    pool: { active: Map<string, { alpha: number }> }
  }
  try {
    await Promise.resolve()
    rendering.draw()
    const [first, second] = layout.nodes
    expect(rendering.pool.active.get(first.id + ':op')?.alpha).toBe(1)
    expect(rendering.pool.active.get(second.id + ':op')?.alpha).toBe(1)

    canvas.setFilter(new Set([first.id]))
    rendering.draw()
    expect(rendering.pool.active.get(first.id + ':op')?.alpha).toBe(1)
    expect(rendering.pool.active.get(second.id + ':op')?.alpha).toBeLessThan(0.5)

    canvas.setFilter(undefined)
    rendering.draw()
    expect(rendering.pool.active.get(first.id + ':op')?.alpha).toBe(1)
    expect(rendering.pool.active.get(second.id + ':op')?.alpha).toBe(1)
  } finally {
    canvas.dispose()
    frames.mockRestore()
  }
})

it('fits the plan again as its pane is resized, until it is panned or zoomed', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), changed = vi.fn(), statements = [seeks(largePlan(20)), { ...seeks(largePlan(6)), id: 'b' }], layout = layoutPlans(statements)
  let width = 600, height = 100
  Object.defineProperty(root, 'clientWidth', { get: () => width }); Object.defineProperty(root, 'clientHeight', { get: () => height })
  const canvas = new PlanCanvas({ root, statements, layout, colors, select() {}, cameraChanged: changed, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const resize = (nextWidth: number, nextHeight: number) => { width = nextWidth; height = nextHeight; canvas.resize() }
  try {
    await Promise.resolve(); await Promise.resolve()
    canvas.fit()
    expect(canvas.getCamera()).toEqual({ ...fit(layout.bounds, 600, 100), fitted: 'batch' })
    changed.mockClear()
    resize(900, 500)
    expect(canvas.getCamera()).toEqual({ ...fit(layout.bounds, 900, 500), fitted: 'batch' })
    // The person did not move it, which a comparison has to know.
    expect(changed).toHaveBeenCalledExactlyOnceWith(canvas.getCamera(), true)
    // A fitted statement stays that statement.
    canvas.fit(1)
    resize(700, 300)
    expect(canvas.getCamera()).toEqual({ ...fit(layout.statements[1], 700, 300), fitted: { id: 'b', text: statements[1].text } })
    canvas.pan(10, 0)
    const panned = canvas.getCamera()
    expect(panned.fitted).toBeUndefined()
    changed.mockClear()
    // Moved by hand, the plan keeps its scale and the point in the middle; a linked viewer is told only its size changed.
    resize(900, 500)
    expect(canvas.getCamera()).toEqual({ scale: panned.scale, x: panned.x + 100, y: panned.y + 100 })
    expect(changed).toHaveBeenCalledExactlyOnceWith(canvas.getCamera(), true)
    canvas.fit()
    canvas.zoom(1.5)
    const scale = canvas.getCamera().scale
    resize(600, 100)
    expect(canvas.getCamera().scale).toBe(scale)
    // The minimap and two fingers move it by hand too.
    canvas.fit()
    canvas.navigateMinimap(0, 0)
    expect(canvas.getCamera().fitted).toBeUndefined()
    canvas.fit()
    root.setPointerCapture = () => {}
    const touch = (type: string, pointerId: number, clientX: number) => root.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX, clientY: 50, button: 0, buttons: 1, pointerType: 'touch' }))
    touch('pointerdown', 1, 100); touch('pointerdown', 2, 200)
    expect(canvas.getCamera().fitted).toBe('batch')
    touch('pointermove', 2, 240)
    expect(canvas.getCamera().scale).toBeGreaterThan(fit(layout.bounds, 600, 100).scale)
    expect(canvas.getCamera().fitted).toBeUndefined()
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('reveals an operator chosen before the first canvas measurement, clear of the minimap', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), statements = [seeks(largePlan(50, 'chain'))], layout = layoutPlans(statements)
  const width = 400, height = 165, node = layout.nodes.at(-1)!
  Object.defineProperty(root, 'clientWidth', { value: width }); Object.defineProperty(root, 'clientHeight', { value: height })
  const canvas = new PlanCanvas({ root, statements, layout, colors, minimap: true, openingTarget: () => statementToOpen(layout, 0),
    camera: { ...fit(layout.bounds, width, height), fitted: 'batch' }, select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  try {
    canvas.select(node.id, true)
    await Promise.resolve(); await Promise.resolve()
    const { x, y, scale } = canvas.getCamera()
    expect(scale).toBeGreaterThanOrEqual(0.5)
    expect(x + node.x * scale).toBeGreaterThanOrEqual(0)
    expect(x + (node.x + node.width) * scale).toBeLessThan(width - minimapSize.width - minimapSize.margin)
    expect(y + (node.y + node.height / 2) * scale).toBeCloseTo(height / 2)
  } finally { canvas.dispose(); frames.mockRestore() }
})

it.each([5, 7, 9])('opens a %i-level statement whole when its names fit at 46 percent', count => {
  const layout = layoutPlans([seeks(largePlan(count, 'chain'))])
  const width = 48 + layout.bounds.width * 0.46, height = 400
  const camera = openingFit(layout.bounds, statementToOpen(layout, 0), width, height)
  expect(camera.scale).toBeCloseTo(0.46)
  expect(camera).toEqual(fit(layout.bounds, width, height))
  expect(camera.scale).toBeGreaterThan(namedOperatorScale)
})

it.each([11, 17, 723])('opens a statement with %i operators at its named root and reveals a choice from the whole-batch overview', async count => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), input = largePlan(count, count === 17 ? 'wide' : 'chain')
  // The root need not be the first node in the data. A leading SET has no operator to show.
  const statement = seeks({ ...input, nodes: input.nodes.toReversed() })
  const statements = [{ ...statement, id: 'set', nodes: [] }, statement], layout = layoutPlans(statements)
  const first = layout.nodes.at(-1)!, last = layout.nodes[0]
  let width = 920, height = 400
  Object.defineProperty(root, 'clientWidth', { get: () => width }); Object.defineProperty(root, 'clientHeight', { get: () => height })
  const canvas = new PlanCanvas({ root, statements, layout, colors, minimap: true, openingTarget: () => statementToOpen(layout, 0),
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const rendering = canvas as unknown as { draw(): void; pool: { active: Map<string, unknown> }; overview: { visible: boolean } }
  const readable = (node: typeof first) => {
    const { x, y, scale } = canvas.getCamera()
    expect(scale).toBeGreaterThanOrEqual(0.5)
    const left = x + node.x * scale, top = y + node.y * scale
    expect(left).toBeGreaterThanOrEqual(0)
    expect(top).toBeGreaterThanOrEqual(0)
    expect(left + node.width * scale).toBeLessThanOrEqual(width)
    expect(top + node.height * scale).toBeLessThanOrEqual(height)
    rendering.draw()
    expect(rendering.pool.active.has(node.id + ':op')).toBe(true)
    expect(rendering.overview.visible).toBe(true)
  }
  try {
    await Promise.resolve(); await Promise.resolve()
    expect(canvas.getCamera().fitted).toBe('opening')
    readable(first)
    canvas.fit()
    const overview = canvas.getCamera()
    expect(overview).toEqual({ ...fit(layout.bounds, width, height), fitted: 'batch' })
    expect(overview.scale).toBeLessThan(namedOperatorScale)
    canvas.select(last.id)
    expect(canvas.getCamera()).toEqual(overview)
    // The operator already fits, but the overview is too small for its name.
    canvas.select(last.id, true)
    readable(last)
    const selected = canvas.getCamera()
    expect(selected.x + (last.x + last.width / 2) * selected.scale).toBeCloseTo(width / 2)
    expect(selected.y + (last.y + last.height / 2) * selected.scale).toBeCloseTo(height / 2)
    expect(selected.fitted).toBeUndefined()
    canvas.fit(1)
    const whole = () => {
      const { x, y, scale, fitted } = canvas.getCamera(), box = layout.statements[1]
      expect(fitted).toEqual({ id: statement.id, text: statement.text })
      expect(x + box.x * scale).toBeGreaterThanOrEqual(0)
      expect(y + box.y * scale).toBeGreaterThanOrEqual(0)
      expect(x + (box.x + box.width) * scale).toBeLessThanOrEqual(width)
      expect(y + (box.y + box.height) * scale).toBeLessThanOrEqual(height)
    }
    whole()
    width = 420; height = 185
    canvas.resize()
    whole()
    canvas.select(first.id, true)
    readable(first)
    canvas.zoom(1.5)
    const manual = canvas.getCamera()
    canvas.select(last.id, true)
    expect(canvas.getCamera().scale).toBe(manual.scale)
    readable(last)
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('opens a batch too small to read on the active statement, clear of the minimap, and on the whole batch once there is room', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), changed = vi.fn(), statements = ['a', 'b', 'c', 'd'].map(id => ({ ...seeks(largePlan(2)), id, text: 'SELECT ' + id })), layout = layoutPlans(statements)
  let width = 680, height = 185, active = 0
  Object.defineProperty(root, 'clientWidth', { get: () => width }); Object.defineProperty(root, 'clientHeight', { get: () => height })
  const canvas = new PlanCanvas({ root, statements, layout, colors, minimap: true, openingTarget: () => statementToOpen(layout, active), select() {}, cameraChanged: changed, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const resize = (nextWidth: number, nextHeight: number) => { width = nextWidth; height = nextHeight; canvas.resize() }
  const shows = (statement: number) => { const camera = canvas.getCamera(), box = layout.statements[statement], area = viewport(camera, width, height); return box.x >= area.x && box.y >= area.y && box.x + box.width <= area.x + area.width && box.y + box.height <= area.y + area.height }
  try {
    await Promise.resolve(); await Promise.resolve()
    expect(fit(layout.bounds, width, height).scale).toBeLessThan(namedOperatorScale)
    expect(canvas.getCamera()).toMatchObject({ fitted: 'opening' })
    expect(canvas.getCamera().scale).toBeGreaterThan(0.75)
    expect([shows(0), shows(1)]).toEqual([true, false])
    // The minimap shows the other statements, and covers no part of this one.
    const { x, scale } = canvas.getCamera(), box = layout.statements[0]
    expect(x + (box.x + box.width) * scale).toBeLessThanOrEqual(width - minimapSize.width - minimapSize.margin)
    canvas.fit(0)
    const explicit = canvas.getCamera()
    expect(explicit.x + (box.x + box.width) * explicit.scale).toBeLessThanOrEqual(width - minimapSize.width - minimapSize.margin)
    canvas.openAgain()
    // Without a minimap in its way it takes the width.
    canvas.preferences(false, false, new Set())
    resize(681, 185)
    expect(canvas.getCamera()).toEqual({ ...fit(box, 681, 185), fitted: 'opening' })
    // Another statement chosen beside the plan, in a comparison's list.
    active = 2; changed.mockClear()
    canvas.openingTargetChanged()
    expect(canvas.getCamera()).toEqual({ ...fit(layout.statements[2], 681, 185), fitted: 'opening' })
    expect(changed).toHaveBeenCalledExactlyOnceWith(canvas.getCamera(), true)
    // A taller pane has room for the batch, and a short one goes back.
    resize(681, 700)
    expect(canvas.getCamera()).toEqual({ ...fit(layout.bounds, 681, 700), fitted: 'opening' })
    resize(681, 185)
    expect(shows(2)).toBe(true)
    // Fit batch is the person's own choice, however small, and so is where they moved the plan.
    canvas.fit()
    resize(680, 180)
    canvas.openingTargetChanged()
    expect(canvas.getCamera()).toEqual({ ...fit(layout.bounds, 680, 180), fitted: 'batch' })
    canvas.pan(10, 0)
    const panned = canvas.getCamera()
    canvas.openingTargetChanged()
    expect(canvas.getCamera()).toEqual(panned)
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('opens past a statement without operators, on the batch when there is nothing else, and on both plans\' statements in a linked comparison', () => {
  const named = (id: string, nodes = 3) => ({ ...seeks(largePlan(nodes)), id, text: 'SELECT ' + id }), none = (id: string) => ({ ...named(id), nodes: [] })
  const width = 680, height = 320, open = (layout: ReturnType<typeof layoutPlans>, target: Rect | undefined) => openingFit(layout.bounds, target, width, height)
  const shows = (camera: PlanCamera, box: Rect) => { const area = viewport(camera, width, height); return box.x >= area.x && box.y >= area.y && box.x + box.width <= area.x + area.width && box.y + box.height <= area.y + area.height }
  const script = layoutPlans([none('set'), named('a'), none('declare'), named('b'), named('c'), named('d'), none('end')])
  expect([0, 1, 2, 6].map(chosen => script.statements.indexOf(statementToOpen(script, chosen) as never))).toEqual([1, 1, 3, 1])
  const empty = layoutPlans([none('a'), none('b')])
  expect(statementToOpen(empty, 0)).toBeUndefined()
  expect(open(script, undefined)).toEqual(fit(script.bounds, width, height))
  expect(open(script, undefined).scale).toBeLessThan(namedOperatorScale)
  // The same statement is lower in the other plan: one camera shows both, at a size where they can be read.
  const other = layoutPlans([named('x', 8), named('a'), named('b'), named('c'), named('d')]), pair = [script.statements[1], other.statements[1]] as const
  expect(shows(open(script, pair[0]), pair[1])).toBe(false)
  for (const layout of [script, other]) {
    const camera = open(layout, union(pair))
    expect(pair.map(box => shows(camera, box))).toEqual([true, true])
  }
  // A batch with room to be read is no use where the chosen statement is only in the other plan, past its end.
  const short = layoutPlans([named('a', 2)]), last = other.statements[4]
  expect(fit(short.bounds, width, height).scale).toBeGreaterThan(namedOperatorScale)
  expect(shows(open(short, last), last)).toBe(true)
  expect(open(short, short.statements[0])).toEqual(fit(short.bounds, width, height))
})

it('fits a fitted plan again when its graph changes, and leaves one moved by hand', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), changed = vi.fn(), a = seeks(largePlan(20)), b = { ...seeks(largePlan(6)), id: 'b' }, few = { ...b, id: a.id }
  Object.defineProperty(root, 'clientWidth', { value: 600 }); Object.defineProperty(root, 'clientHeight', { value: 300 })
  const collapsed = layoutPlans([few]), expanded = layoutPlans([a]), both = layoutPlans([b, a])
  const canvas = new PlanCanvas({ root, statements: [few], layout: collapsed, colors, select() {}, cameraChanged: changed, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  try {
    await Promise.resolve(); await Promise.resolve()
    changed.mockClear()
    canvas.setLayout(expanded, [a])
    expect(canvas.getCamera()).toEqual({ ...fit(expanded.bounds, 600, 300), fitted: 'opening' })
    expect(changed).toHaveBeenCalledExactlyOnceWith(canvas.getCamera(), true)
    // A fitted statement is followed to its new place. Without it, the whole batch is shown.
    canvas.fit(0)
    canvas.setLayout(both, [b, a])
    expect(canvas.getCamera()).toEqual({ ...fitStatement(both.statements[1], 600, 300), fitted: { id: a.id, text: a.text } })
    canvas.setLayout(layoutPlans([b]), [b])
    expect(canvas.getCamera()).toEqual({ ...fit(layoutPlans([b]).bounds, 600, 300), fitted: 'batch' })
    canvas.pan(10, 0)
    const panned = canvas.getCamera()
    canvas.setLayout(both, [b, a])
    expect(canvas.getCamera()).toEqual(panned)
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('finds a fitted statement again when a new canvas starts from the saved camera', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const statement = (id: string, text: string, nodes: number) => ({ ...seeks(largePlan(nodes)), id, text })
  const reopened = async (statements: ReturnType<typeof statement>[], fitted: PlanCamera['fitted']) => {
    const root = document.createElement('div'), layout = layoutPlans(statements)
    Object.defineProperty(root, 'clientWidth', { value: 600 }); Object.defineProperty(root, 'clientHeight', { value: 300 })
    const canvas = new PlanCanvas({ root, statements, layout, colors, camera: { x: 1, y: 2, scale: 0.5, fitted }, select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
    await Promise.resolve(); await Promise.resolve()
    const { fitted: mark, ...camera } = canvas.getCamera()
    canvas.dispose()
    return { mark, at: layout.statements.findIndex(bounds => JSON.stringify(fitStatement(bounds, 600, 300)) === JSON.stringify(camera)), batch: JSON.stringify(fit(layout.bounds, 600, 300)) === JSON.stringify(camera) }
  }
  try {
    // A live plan put a statement before it.
    expect(await reopened([statement('a', 'SELECT 1', 4), statement('b', 'SELECT 2', 9)], { id: 'b', text: 'SELECT 2' })).toEqual({ mark: { id: 'b', text: 'SELECT 2' }, at: 1, batch: false })
    // The first statement was deleted from a document, which numbers its statements: s1 is another one now.
    expect(await reopened([statement('s0', 'SELECT 2', 9), statement('s1', 'SELECT 3', 14)], { id: 's1', text: 'SELECT 2' })).toEqual({ mark: { id: 's0', text: 'SELECT 2' }, at: 0, batch: false })
    // A live plan learned the statement's text.
    expect(await reopened([statement('a', 'SELECT 1', 4), statement('b', 'SELECT 2', 9)], { id: 'b', text: '' })).toEqual({ mark: { id: 'b', text: 'SELECT 2' }, at: 1, batch: false })
    // It is gone, or two others could be it.
    expect(await reopened([statement('s0', 'SELECT 1', 4), statement('s1', 'SELECT 3', 14)], { id: 's1', text: 'SELECT 2' })).toEqual({ mark: 'batch', at: -1, batch: true })
    expect(await reopened([statement('s0', 'SELECT 2', 4), statement('s1', 'SELECT 2', 14)], { id: 's2', text: 'SELECT 2' })).toEqual({ mark: 'batch', at: -1, batch: true })
  } finally { frames.mockRestore() }
})

it('shows the minimap only in a canvas with room for it, and while part of the plan is out of view', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), input = largePlan(15, 'balanced'), layout = layoutPlans([input])
  const size = { width: 680, height: 525 }, states: string[] = []
  Object.defineProperty(root, 'clientWidth', { get: () => size.width }); Object.defineProperty(root, 'clientHeight', { get: () => size.height })
  let inUse = false
  const canvas = new PlanCanvas({ root, statements: [seeks(input)], layout, colors, minimap: true, minimapInUse: () => inUse, minimapChanged: state => states.push(state),
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const rendering = canvas as unknown as { draw(): void; overview: { visible: boolean }; overviewCamera: { visible: boolean } }
  const shown = () => { rendering.draw(); expect(rendering.overviewCamera.visible).toBe(rendering.overview.visible); return rendering.overview.visible }
  const resize = (width: number, height: number) => { Object.assign(size, { width, height }); canvas.resize() }
  try {
    await Promise.resolve()
    // Fitted, the plan reaches under the minimap's corner, and there is nowhere to go.
    const camera = canvas.getCamera(), corner = { x: size.width - minimapSize.width - minimapSize.margin, y: size.height - minimapSize.height - minimapSize.margin }
    expect(camera.fitted).toBe('opening')
    expect(layout.nodes.some(node => (node.x + node.width) * camera.scale + camera.x > corner.x && (node.y + node.height) * camera.scale + camera.y > corner.y)).toBe(true)
    expect(shown()).toBe(false)
    canvas.zoom(2)
    expect(shown()).toBe(true)
    // Used to bring the whole plan back, it stays until the person leaves it.
    inUse = true
    canvas.fit()
    expect(shown()).toBe(true)
    inUse = false
    expect(shown()).toBe(false)
    expect(states).toEqual(['whole', 'shown', 'whole'])
    // Too small a canvas has none, in use or not, and the state does not depend on the setting.
    canvas.zoom(4)
    for (const [width, height, room] of [[399, 160, false], [400, 160, true], [400, 159, false]] as const) {
      resize(width, height)
      inUse = !room
      expect(shown(), `${width} × ${height}`).toBe(room)
      expect(states.at(-1)).toBe(room ? 'shown' : 'small')
    }
    inUse = false
    canvas.preferences(false, true, new Set())
    resize(minimapRoom.width, minimapRoom.height)
    expect(shown()).toBe(false)
    expect(states.at(-1)).toBe('shown')
  } finally { canvas.dispose(); frames.mockRestore() }
})

it('tells hovered from selected, marks warnings on cards, and draws a readable minimap', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), input = largePlan(3), layout = layoutPlans([input])
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  const statement: PlanStatement = { id: input.id, text: '', type: 'SELECT', estimatedCost: null, warnings: [], nodes: input.nodes.map((node, i) => ({ ...node,
    nodeId: String(i), physicalOp: i ? 'Clustered Columnstore Index Delete' : 'Sort', logicalOp: 'Sort', object: '', warnings: i === 1 ? ['Spill'] : [], properties: [], estimatedRows: 1,
    actualRows: null, estimatedCost: null, elapsedMs: null, cpuMs: null, executions: null })) }
  const canvas = new PlanCanvas({ root, statements: [statement], layout, camera: { x: 0, y: 0, scale: 1 },
    colors: { background: '#000000', card: '#000000', text: '#ffffff', muted: '#aaaaaa', border: '#777777', accent: '#8888ff', warning: '#ffff00', overview: '#666666' },
    minimap: true, minimapInUse: () => true, select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  type Drawn = { rect(...args: number[]): Drawn; stroke(options: { color: string; width: number }): Drawn }
  const rendering = canvas as unknown as { draw(): void; hovered?: unknown; overlayDirty: boolean; overlay: Drawn & { roundRect(...args: number[]): Drawn }; cardIcons: Drawn; matchedIcons: Drawn; overview: Drawn; overviewCamera: Drawn
    pool: { active: Map<string, { text: string }> } }
  try {
    await Promise.resolve()
    const icons = vi.spyOn(rendering.cardIcons, 'stroke'), blocks = vi.spyOn(rendering.overview, 'rect'), frame = vi.spyOn(rendering.overviewCamera, 'stroke')
    rendering.draw()
    expect(icons.mock.calls.filter(([options]) => options.color === '#ffff00')).toHaveLength(1)
    // A long name ends before the icon, which starts 24 px from the card's end; the mocked font is 7 px a letter.
    const named = (index: number) => rendering.pool.active.get(layout.nodes[index].id + ':op')!.text.length * 7
    expect(30 + named(1)).toBeLessThanOrEqual(layout.nodes[1].width - 24)
    expect(named(1)).toBeLessThan(named(2))
    // A filtered graph draws its matches again, over the dimmed ones, with the same mark.
    const matched = vi.spyOn(rendering.matchedIcons, 'stroke')
    canvas.setFilter(new Set([layout.nodes[0].id, layout.nodes[1].id])); rendering.draw()
    expect(matched.mock.calls.filter(([options]) => options.color === '#ffff00')).toHaveLength(1)
    canvas.setFilter(undefined)
    // The first call is the map's own background.
    for (const [x, y, width, height] of blocks.mock.calls.slice(1)) {
      expect(width).toBeGreaterThanOrEqual(6); expect(height).toBeGreaterThanOrEqual(4)
      // Three operators would otherwise fill the map with the largest shapes on the canvas.
      expect(width).toBeLessThanOrEqual(24); expect(height).toBeLessThanOrEqual(8)
      expect(x).toBeGreaterThanOrEqual(0); expect(y).toBeGreaterThanOrEqual(0)
    }
    expect(blocks.mock.calls.length).toBeGreaterThan(1)

    const strokes = vi.spyOn(rendering.overlay, 'stroke')
    const drawn = (hovered: unknown, selected?: string) => {
      canvas.select(selected ?? ''); rendering.hovered = hovered; rendering.overlayDirty = true; strokes.mockClear(); rendering.draw()
      return strokes.mock.calls.map(([options]) => [options.color, options.width])
    }
    expect(drawn(layout.nodes[0])).toEqual([['#aaaaaa', 1]])
    expect(drawn(undefined, layout.nodes[0].id)).toEqual([['#8888ff', 2]])
    expect(drawn(layout.nodes[0], layout.nodes[0].id)).toEqual([['#8888ff', 2]])

    // Below 100% the outline keeps one screen pixel, one pixel outside the card, clear of a warning's border.
    const outlines = vi.spyOn(rendering.overlay, 'roundRect'), hover = layout.nodes[1]
    canvas.setCamera({ x: 0, y: 0, scale: 0.5 })
    expect(drawn(hover)).toEqual([['#aaaaaa', 2]])
    expect(outlines.mock.calls.at(-1)!.slice(0, 4)).toEqual([hover.x - 2, hover.y - 2, hover.width + 4, hover.height + 4])
    canvas.select(hover.id); rendering.draw(); strokes.mockClear()
    canvas.setCamera({ x: 0, y: 0, scale: 0.25 }); rendering.draw()
    expect(strokes.mock.calls.map(([options]) => [options.color, options.width])).toEqual([['#8888ff', 8]])

    // With the whole plan in view there is no frame around all of it.
    canvas.setCamera({ x: 100, y: 100, scale: 0.2 }); frame.mockClear(); rendering.draw()
    expect(frame).not.toHaveBeenCalled()
    canvas.setCamera({ x: -100, y: 0, scale: 2 }); rendering.draw()
    expect(frame).toHaveBeenCalledOnce()
  } finally { canvas.dispose(); frames.mockRestore() }
})

it.each([['chain', 40], ['wide', 30], ['wide', 17], ['balanced', 341]] as const)('keeps the minimap blocks of a %s plan of %i operators apart, down to 2 px', async (shape, count) => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
  const root = document.createElement('div'), input = largePlan(count, shape), layout = layoutPlans([input])
  Object.defineProperty(root, 'clientWidth', { value: 1200 }); Object.defineProperty(root, 'clientHeight', { value: 800 })
  const canvas = new PlanCanvas({ root, statements: [seeks(input)], layout, camera: { x: 0, y: 0, scale: 1 }, colors, minimap: true,
    select() {}, cameraChanged() {}, hover() {}, failed: () => { throw new Error('Canvas initialization failed') } })
  const rendering = canvas as unknown as { draw(): void; overview: { rect(...args: number[]): unknown; fill(options: unknown): unknown } }
  try {
    await Promise.resolve()
    const blocks = vi.spyOn(rendering.overview, 'rect'), fill = vi.spyOn(rendering.overview, 'fill')
    rendering.draw()
    const [, , width, height] = blocks.mock.calls[1]
    expect(width).toBeGreaterThanOrEqual(2); expect(height).toBeGreaterThanOrEqual(2)
    // Only blocks kept off the map's edge may touch or cover a neighbor, and one opaque color hides that. The smallest blocks fill the map's 2 px grid.
    expect(fill.mock.calls.at(-1)).toEqual([colors.overview])
    const inner = blocks.mock.calls.slice(1).filter(([x, y]) => x > 1 && y > 1 && x < minimapSize.width - 1 - width && y < minimapSize.height - 1 - height)
    expect(inner.length).toBeGreaterThan(0)
    expect(inner.some(([x, y], i) => inner.slice(i + 1).some(([otherX, otherY]) => Math.abs(x - otherX) < (width > 2 ? width + 1 : 2) && Math.abs(y - otherY) < (height > 2 ? height + 1 : 2)))).toBe(false)
  } finally { canvas.dispose(); frames.mockRestore() }
})
