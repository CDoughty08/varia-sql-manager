// The one canvas: it draws the whole graph, or one container of it full size, with the same code. All shapes are drawn
// once when a scene opens, and after a change only those of the containers that look different. A frame only moves the
// camera, chooses how much detail to show and places texts, so its work hardly grows with the graph.
// The Pixi host, the camera and the text helpers are those of the app.
import { CanvasTextMetrics, Container, Graphics, GraphicsPath, Text, TextStyle, Texture, TilingSprite, type Application } from 'pixi.js'
import { PixiCanvasHost, computeTextResolution, prunePixiTextCache, quantizeTextResolution, snapWorldPosition } from '../../../src/renderer/src/core/pixi-canvas'
import { uiFontFamily } from '../../../src/renderer/src/fonts'
import { fit, intersects, viewport, zoomAt, type Camera, type Rect } from '../../../src/renderer/src/plans/geometry.ts'
import { iconStroke, svgIcons } from '../../../src/shared/icons.ts'
import { CardTimer } from './card.ts'
import { colors, tones } from './colors.ts'
import { LabelLayer, perFrame } from './labels.ts'
import { sizes } from './make-graph.ts'
import { containerTypes, stepTypes, type GraphIndex } from './model.ts'
import { inputOf, outputsOf, sceneOf, type Point, type Port, type Scene, type SceneNode, type SceneWire } from './scene.ts'

/** From close to far: everything; one large sign instead of the texts of a step; steps as plain blocks and wires without arrows. */
export type Detail = 'near' | 'middle' | 'far'
export const detailAt = (scale: number): Detail => scale >= 0.45 ? 'near' : scale >= 0.2 ? 'middle' : 'far'
const largestScale = 3, dotPitch = 16
/** From here on the name of a container grows with it. Below, it keeps its size on the screen so that it can be read. */
const namesGrowFrom = 0.85

const style = (fontSize: number, fill: string, bold = false) => new TextStyle({ fontFamily: uiFontFamily, fontSize, fill, fontWeight: bold ? '600' : '400' })
const styles = { title: style(13, colors.text, true), detail: style(11, colors.muted), chip: style(11, colors.muted), name: style(13, colors.text, true), count: style(11, colors.muted), farName: style(11, colors.text, true) }
const icons = new Map(Object.entries(svgIcons).map(([id, icon]) => [id, new GraphicsPath(icon.path)]))
const measure = (text: string, by: TextStyle) => CanvasTextMetrics.measureText(text, by).width
export const wireColor = ({ wire }: SceneWire) => wire.kind === 'rows' ? colors.rows : wire.when === 'failure' ? colors.failure : wire.when === 'always' ? colors.always : colors.order
const wireText = ({ wire, outside }: SceneWire) => outside ? outside.name : wire.kind === 'rows' ? wire.port : wire.when === 'failure' ? 'on failure' : wire.when === 'always' ? 'either way' : undefined

export interface Drawn { readonly root?: string; readonly scale: number; readonly detail: Detail; readonly steps: string[]; readonly containers: string[]; readonly wires: string[] }
export interface GraphCanvasOptions {
  readonly root: HTMLElement
  readonly index: GraphIndex
  /** The camera, what is shown full size, the graph or the selection changed. */
  changed(): void
  failed(): void
}

interface Layers {
  readonly dots: TilingSprite; readonly world: Container; readonly frames: Container; readonly wires: Container; readonly steps: Container; readonly arrows: Container
  readonly near: Container; readonly signs: Container; readonly blocks: Container; readonly selection: Graphics; readonly labels: LabelLayer; readonly names: Container
  readonly behind: Graphics; readonly target: Graphics; readonly thread: Graphics; readonly lifted: Container
}
/** The shapes of one kind in one container, drawn from its corner. `key` says all that they show, so an equal key needs no new drawing. */
interface Picture { readonly key: string; readonly parts: readonly Graphics[] }

export class GraphCanvas {
  private readonly host: PixiCanvasHost
  private readonly options: GraphCanvasOptions
  private layers?: Layers
  private scene: Scene
  /** Where each scene was left, so that Esc comes back to the same place. */
  private readonly left = new Map<string | undefined, Camera>()
  private camera: Camera = { x: 0, y: 0, scale: 1 }
  private smallest = 0.05
  private placed = false
  private selectedIds: readonly string[] = []
  private selectedWireId?: string
  private hovered?: string
  private index: GraphIndex
  private pictures = new Map<string, Picture>()
  private readonly names = new Map<string, { readonly plate: Graphics; readonly text: Text }>()
  private readonly widths = new Map<string, number>()
  private lastScale = 0
  private copy?: CanvasRenderingContext2D
  private namesHidden = false
  private card?: CardTimer | undefined
  private settle?: ReturnType<typeof setTimeout>
  /** For the timing: how often it drew, how long the processor worked on the last frame, and how many texts that frame lacked. */
  readonly stats = { draws: 0, work: 0, waiting: 0, /** How many pictures the last change drew anew. */ redrawn: 0 }

  constructor(options: GraphCanvasOptions) {
    this.options = options
    this.index = options.index
    this.scene = sceneOf(options.index)
    const { root } = options
    this.host = new PixiCanvasHost({
      root,
      onReady: app => this.build(app),
      onRelease: () => { this.layers = undefined; this.names.clear(); this.pictures.clear() },
      onResize: width => {
        this.smallest = Math.min(0.1, fit(this.scene.bounds, this.host.width, this.host.height).scale)
        if (!this.placed && width > 1) { this.placed = true; this.fit() }
      },
      onDraw: () => this.draw(),
      onFailed: () => options.failed()
    })
  }

  // --- What the page and the scripts use ---

  get ready(): boolean { return this.host.ready && this.placed }
  get size(): { readonly width: number; readonly height: number } { return { width: this.host.width, height: this.host.height } }
  get view(): Camera { return this.camera }
  get shownRoot(): string | undefined { return this.scene.root }
  /** The one that the keys go on from: the last that was selected. */
  get selected(): string | undefined { return this.selectedIds.at(-1) }
  get selection(): readonly string[] { return this.selectedIds }
  get selectedWire(): string | undefined { return this.selectedWireId }
  get current(): Scene { return this.scene }

  setCamera(camera: Camera): void {
    if (![camera.x, camera.y, camera.scale].every(Number.isFinite)) return
    this.camera = { ...camera, scale: Math.max(this.smallest, Math.min(largestScale, camera.scale)) }
    this.options.changed()
    this.host.invalidate()
  }
  panBy(x: number, y: number): void { this.setCamera({ ...this.camera, x: this.camera.x + x, y: this.camera.y + y }) }
  /** Keeps the point under the pointer where it is, also at the smallest and the largest zoom. */
  zoomAt(x: number, y: number, factor: number): void {
    const scale = Math.max(this.smallest, Math.min(largestScale, this.camera.scale * factor))
    this.setCamera(zoomAt(this.camera, x, y, scale / this.camera.scale))
  }
  fit(): void { this.setCamera(fit(this.scene.bounds, this.host.width, this.host.height)) }
  select(id: string | undefined): void { this.selectAll(id === undefined ? [] : [id]) }
  /** Selects nodes, and one wire if it is given. What the open scene does not show is left out. */
  selectAll(ids: readonly string[], wire?: string): void {
    this.selectedIds = ids.filter(id => this.scene.byId.has(id))
    this.selectedWireId = this.scene.wires.some(item => item.wire.id === wire) ? wire : undefined
    this.drawSelection(); this.options.changed(); this.host.invalidate()
  }
  /** Brings a node into the view, with as little movement as that takes. */
  reveal(id: string): void {
    const box = this.screen(id), margin = 48
    if (!box) return
    const move = (from: number, size: number, room: number) => from < margin || size > room - 2 * margin ? margin - from : Math.min(0, room - margin - from - size)
    const x = move(box.x, box.width, this.host.width), y = move(box.y, box.height, this.host.height)
    if (x || y) this.panBy(x, y)
  }

  /** Shows the graph after a change. The camera stays, and only what looks different is drawn again. */
  show(index: GraphIndex): void {
    // If the container that is open is gone, the nearest one around it opens, or the whole graph.
    let root = this.scene.root
    const around = root === undefined ? [] : this.index.path(root).map(node => node.id)
    while (root !== undefined && !index.byId.has(root)) root = around.pop()
    const moved = root !== this.scene.root
    this.index = index
    this.counts.clear()
    this.scene = sceneOf(index, root)
    this.smallest = Math.min(0.1, fit(this.scene.bounds, this.host.width, this.host.height).scale)
    this.hovered = undefined
    if (this.layers) this.drawPictures()
    this.selectAll(this.selectedIds, this.selectedWireId)
    if (moved) this.fit()
  }

  /** Shows one container full size, or the whole graph again. */
  open(id: string | undefined): void {
    if (id === this.scene.root || (id !== undefined && this.index.byId.get(id)?.kind !== 'container')) return
    this.left.set(this.scene.root, this.camera)
    // The way back selects what was open. Full size, the first arrow selects the first step.
    const select = id === undefined && this.scene.root !== undefined ? [this.scene.root] : []
    this.scene = sceneOf(this.index, id)
    this.smallest = Math.min(0.1, fit(this.scene.bounds, this.host.width, this.host.height).scale)
    if (this.host.app && this.layers) this.build(this.host.app)
    this.selectAll(select)
    // A container always opens fitted. Its place on the graph is kept.
    const back = id === undefined ? this.left.get(undefined) : undefined
    if (back) this.setCamera(back); else this.fit()
  }

  /** For the timing: from now on the card says how long it draws. Nothing comes back where it cannot. */
  timeCard(): CardTimer | undefined { return this.card = this.host.app && CardTimer.of(this.host.app.renderer) }
  /** For the timing: draws an empty picture in each frame, but works the same on the page. */
  clear(): void { for (const child of this.host.app?.stage.children ?? []) child.renderable = false; this.host.invalidate() }

  /** Takes the canvas off the page and gives the graphics card back. Nothing can be drawn afterwards. */
  remove(): void { clearTimeout(this.settle); this.host.dispose() }

  /** What was put on the picture and lies in the view. */
  drawn(): Drawn {
    const view = viewport(this.camera, this.host.width, this.host.height), seen = <T extends Rect>(list: readonly T[]) => list.filter(item => intersects(item, view))
    return { ...this.scene.root !== undefined && { root: this.scene.root }, scale: this.camera.scale, detail: detailAt(this.camera.scale), steps: seen(this.scene.nodes).filter(item => item.node.kind === 'step').map(item => item.node.id), containers: seen(this.scene.nodes).filter(item => item.node.kind === 'container').map(item => item.node.id), wires: seen(this.scene.wires).map(item => item.wire.id) }
  }
  /** The texts that are on the canvas now, by key. */
  labels(): string[] { return this.layers?.labels.keys() ?? [] }
  screen(id: string): Rect | undefined {
    const box = this.scene.byId.get(id), { x, y, scale } = this.camera
    return box && { x: x + box.x * scale, y: y + box.y * scale, width: box.width * scale, height: box.height * scale }
  }
  /** Draws now and reads back what stands on the screen in this rectangle, four bytes per point. `names: false` leaves out the names that cover what is behind them. */
  pixels(area: Rect, { names = true } = {}): { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray } {
    this.namesHidden = !names
    this.draw()
    this.namesHidden = false
    const { canvas, renderer: { resolution } } = this.host.app!
    const width = Math.max(1, Math.round(area.width * resolution)), height = Math.max(1, Math.round(area.height * resolution))
    // Through a second canvas, because Pixi draws without WebGL where a computer has none.
    this.copy ??= this.host.ownerDocument.createElement('canvas').getContext('2d', { willReadFrequently: true })!
    this.copy.canvas.width = width; this.copy.canvas.height = height
    this.copy.drawImage(canvas, -Math.round(area.x * resolution), -Math.round(area.y * resolution))
    return { width, height, data: this.copy.getImageData(0, 0, width, height).data }
  }

  // --- The picture, drawn once per scene ---

  private build(app: Application): void {
    this.layers?.dots.texture.destroy(true)
    for (const child of app.stage.removeChildren()) child.destroy({ children: true })
    this.names.clear()
    this.pictures.clear()
    // A render group moves on the graphics card, so a pan does not touch what is in it. Each layer is one too, so showing
    // or hiding one leaves the others as they are.
    const world = new Container({ isRenderGroup: true }), layer = () => world.addChild(new Container({ isRenderGroup: true, sortableChildren: true }))
    const dots = app.stage.addChild(new TilingSprite({ texture: dotTexture(this.host.ownerDocument), width: 1, height: 1 }))
    app.stage.addChild(world)
    const frames = layer(), wires = layer(), blocks = layer(), steps = layer(), arrows = layer(), near = layer(), signs = layer(), labels = new LabelLayer(), selection = new Graphics(), behind = new Graphics(), target = new Graphics(), thread = new Graphics(), lifted = new Container({ isRenderGroup: true })
    world.addChild(labels.layer, behind, target, selection, thread, lifted)
    this.layers = { dots, world, frames, wires, steps, arrows, near, signs, blocks, labels, selection, behind, target, thread, lifted, names: app.stage.addChild(new Container({ isRenderGroup: true })) }

    this.drawPictures()
    this.drawSelection()
    // The card gets all shapes now, also those of the other levels of detail. Otherwise the first zoom would wait for them.
    app.render()
  }

  /** One picture per container and kind, drawn from the corner of the container. So a container that only moved keeps its pictures. */
  private drawPictures(): void {
    const { layers, scene } = this, before = this.pictures, after = new Map<string, Picture>()
    if (!layers) return
    let redrawn = 0
    const draw = <T extends Rect>(kind: string, list: readonly T[], of: (item: T) => string | undefined, places: readonly Container[], from: (item: T, x: number, y: number) => T, keyOf: (item: T) => string, paint: (item: T, parts: readonly Graphics[]) => void) => {
      const groups = new Map<string | undefined, T[]>()
      for (const item of list) { const group = groups.get(of(item)); if (group) group.push(item); else groups.set(of(item), [item]) }
      for (const [parent, group] of groups) {
        const corner = parent === undefined ? undefined : scene.byId.get(parent), x = corner?.x ?? 0, y = corner?.y ?? 0, id = `${kind}:${parent ?? ''}`
        const local = group.map(item => from(item, x, y)), key = local.map(keyOf).join('|')
        let picture = before.get(id)
        if (picture?.key === key) before.delete(id)
        else {
          picture = { key, parts: places.map(place => place.addChild(new Graphics())) }
          for (const item of local) paint(item, picture.parts)
          redrawn++
        }
        // In the order of the graph, so that a container never covers what is in it, also if only one of them is new.
        for (const part of picture.parts) { part.position.set(x, y); part.zIndex = after.size }
        after.set(id, picture)
      }
    }
    const node = (item: SceneNode, x: number, y: number): SceneNode => ({ ...item, x: item.x - x, y: item.y - y }), nodeKey = ({ node: { id, type }, x, y, width, height }: SceneNode) => `${id} ${type} ${x} ${y} ${width} ${height}`, parent = (item: SceneNode) => item.node.parent
    draw('containers', scene.nodes.filter(item => item.node.kind === 'container'), parent, [layers.frames, layers.near], node, nodeKey, (item, [shape, detail]) => this.drawContainer(shape!, detail!, item))
    draw('steps', scene.nodes.filter(item => item.node.kind === 'step'), parent, [layers.steps, layers.near, layers.signs, layers.blocks], node, nodeKey, (item, [shape, detail, sign, block]) => this.drawStep(shape!, detail!, sign!, block!, item))
    const point = (at: Point, x: number, y: number) => ({ x: at.x - x, y: at.y - y })
    draw('wires', scene.wires, item => item.within, [layers.wires, layers.arrows, layers.near],
      (item, x, y): SceneWire => { const points = item.points.map(at => point(at, x, y)); return { ...item, x: item.x - x, y: item.y - y, points, ...item.outside && { outside: { ...item.outside, at: item.outside.at === item.points[0] ? points[0]! : points.at(-1)! } } } },
      item => `${item.wire.id} ${wireColor(item)} ${wireText(item) ?? ''} ${item.points.map(at => `${at.x},${at.y}`).join(' ')}`, (item, [line, head, detail]) => this.drawWire(line!, head!, detail!, item))
    // What is left in the old list looks different now or is gone.
    for (const { parts } of before.values()) for (const part of parts) part.destroy()
    this.pictures = after
    this.stats.redrawn = redrawn
  }

  private icon(graphics: Graphics, id: string, x: number, y: number, color: string, size = 1): void {
    // One matrix, since a scale after a translation would scale the translation too.
    graphics.context.save().setTransform(size, 0, 0, size, x, y).path(icons.get(id)!).stroke({ color, width: iconStroke }).restore()
  }
  private drawContainer(shape: Graphics, detail: Graphics, item: SceneNode): void {
    const { x, y, width, height, node } = item
    if (node.kind !== 'container') return
    const type = containerTypes[node.type], tone = tones[type.tone]
    shape.roundRect(x, y, width, height, 8).fill({ color: tone, alpha: 0.05 }).stroke({ color: tone, width: 1, alpha: 0.7 })
    detail.moveTo(x, y + sizes.header).lineTo(x + width, y + sizes.header).stroke({ color: tone, width: 1, alpha: 0.35 })
    this.icon(detail, type.icon, x + 10, y + 8, tone)
  }
  private drawStep(shape: Graphics, detail: Graphics, sign: Graphics, block: Graphics, item: SceneNode): void {
    const { x, y, width, height, node } = item
    if (node.kind !== 'step') return
    const type = stepTypes[node.type], tone = tones[type.tone]
    shape.roundRect(x, y, width, height, 6).fill(colors.card).stroke({ color: colors.border, width: 1 })
    shape.rect(x, y + 4, 3, height - 8).fill(tone)
    this.icon(detail, type.icon, x + 12, y + 14, tone)
    this.icon(sign, type.icon, x + width / 2 - 16, y + height / 2 - 16, tone, 2)
    block.rect(x, y, width, height).fill({ color: tone, alpha: 0.55 })
  }
  private drawWire(line: Graphics, head: Graphics, detail: Graphics, item: SceneWire): void {
    const { points } = item, color = wireColor(item), end = points.at(-1)!
    line.moveTo(points[0]!.x, points[0]!.y)
    for (let at = 1; at < points.length - 1; at++) {
      const before = points[at - 1]!, corner = points[at]!, next = points[at + 1]!
      const near = (to: Point): Point => { const far = Math.hypot(to.x - corner.x, to.y - corner.y) || 1, by = Math.min(8, far / 2) / far; return { x: corner.x + (to.x - corner.x) * by, y: corner.y + (to.y - corner.y) * by } }
      const into = near(before), out = near(next)
      line.lineTo(into.x, into.y).quadraticCurveTo(corner.x, corner.y, out.x, out.y)
    }
    line.lineTo(end.x, end.y).stroke({ color, width: item.wire.kind === 'rows' ? 2 : 1.25 })
    // The last stretch always runs to the right.
    head.moveTo(end.x, end.y).lineTo(end.x - 8, end.y - 4.5).lineTo(end.x - 8, end.y + 4.5).closePath().fill(color)
    const chip = this.chip(item)
    if (chip) detail.roundRect(chip.x, chip.y, chip.width, 16, 8).fill(colors.background).stroke({ color, width: 1, alpha: 0.6 })
  }
  private chip(item: SceneWire): (Rect & { readonly text: string }) | undefined {
    const text = wireText(item)
    if (!text) return undefined
    const { points, outside } = item, width = this.width(text, styles.chip) + 14
    if (outside) { const starts = outside.at === points[0]; return { text, width, height: 16, x: starts ? outside.at.x - width : outside.at.x, y: outside.at.y - 8 } }
    // On the first level stretch that is long enough, then on the first one that goes down, otherwise above the wire.
    for (let at = 1; at < points.length; at++) {
      const a = points[at - 1]!, b = points[at]!
      if (a.y === b.y && Math.abs(b.x - a.x) > width + 24) return { text, width, height: 16, x: (a.x + b.x - width) / 2, y: a.y - 8 }
    }
    for (let at = 1; at < points.length; at++) {
      const a = points[at - 1]!, b = points[at]!
      if (Math.abs(b.y - a.y) > 32) return { text, width, height: 16, x: a.x - width / 2, y: (a.y + b.y) / 2 - 8 }
    }
    return { text, width, height: 16, x: (points[0]!.x + points.at(-1)!.x - width) / 2, y: points[0]!.y - 20 }
  }
  private drawSelection(): void {
    const graphics = this.layers?.selection
    if (!graphics) return
    graphics.clear()
    for (const id of this.selectedIds) { const box = this.scene.byId.get(id); if (box) graphics.roundRect(box.x - 3, box.y - 3, box.width + 6, box.height + 6, 9).stroke({ color: colors.accent, width: this.selectedWireId === undefined ? 2 : 1 }) }
    const wire = this.scene.wires.find(item => item.wire.id === this.selectedWireId)
    if (wire) { graphics.moveTo(wire.points[0]!.x, wire.points[0]!.y); for (const { x, y } of wire.points.slice(1)) graphics.lineTo(x, y); graphics.stroke({ color: colors.accent, width: 3.5 }) }
    const over = this.hovered === undefined ? undefined : this.scene.byId.get(this.hovered)
    if (over) for (const [end, filled] of [...outputsOf(over).map(port => [port, true] as const), [inputOf(over), false] as const]) if (end) graphics.circle(end.x, end.y, 5).fill(filled ? colors.accent : colors.card).stroke({ color: colors.accent, width: 1.5 })
  }

  // --- One frame ---

  private draw(): void {
    const app = this.host.app, layers = this.layers
    if (!app || !layers) return
    const start = performance.now(), { width, height } = this.host, { scale } = this.camera, { resolution } = app.renderer, detail = detailAt(scale)
    snapWorldPosition(layers.world, this.camera, resolution)
    layers.steps.visible = detail !== 'far'
    layers.arrows.visible = detail !== 'far'
    layers.near.visible = detail === 'near'
    layers.signs.visible = detail === 'middle'
    layers.blocks.visible = detail === 'far'
    let pitch = dotPitch * scale
    while (pitch < dotPitch * 0.75) pitch *= 2
    layers.dots.width = width; layers.dots.height = height
    layers.dots.tileScale.set(pitch / dotPitch / 2)
    layers.dots.tilePosition.set(this.camera.x, this.camera.y)

    // While the zoom moves, texts keep one of a few sizes. A moment after it stops they are drawn again at the exact one.
    const zooming = scale !== this.lastScale
    this.lastScale = scale
    if (zooming) { clearTimeout(this.settle); this.settle = setTimeout(() => { this.settle = undefined; this.host.invalidate() }, 150) }
    const textResolution = this.settle === undefined ? computeTextResolution(resolution, scale) : quantizeTextResolution(resolution, scale)
    const { labels } = layers, view = viewport(this.camera, width, height), beside = 240 / scale
    labels.begin()
    if (detail === 'near') {
      const around = { x: view.x - beside, y: view.y - beside, width: view.width + beside * 2, height: view.height + beside * 2 }
      const want = (key: string, text: string, x: number, y: number, by: TextStyle, visible: boolean) => { labels.want({ key, text, x: Math.round(x), y: Math.round(y), style: by, resolution: textResolution }, visible) }
      for (const item of this.scene.index.query(around)) {
        const { node, x, y } = item, visible = intersects(item, view)
        if (node.kind === 'step') { want(`title:${node.id}`, node.name, x + 36, y + 5, styles.title, visible); want(`detail:${node.id}`, node.detail, x + 36, y + 24, styles.detail, visible) }
        else if (scale >= namesGrowFrom) { want(`name:${node.id}`, node.name, x + 32, y + 7, styles.name, visible); want(`count:${node.id}`, this.count(item), x + 40 + this.width(node.name, styles.name), y + 9, styles.count, visible) }
      }
      for (const item of this.scene.wires) {
        const chip = intersects(item, around) ? this.chip(item) : undefined
        if (chip) want(`chip:${item.wire.id}`, chip.text, chip.x + 7, chip.y + 1, styles.chip, intersects(item, view))
      }
    }
    const more = labels.end()
    const missingNames = this.placeNames(layers.names, scale < namesGrowFrom && !this.namesHidden)
    if (this.card) this.card.around(() => app.render()); else app.render()
    prunePixiTextCache(app)
    this.stats.draws++; this.stats.waiting = labels.waiting + missingNames; this.stats.work = performance.now() - start
    if (more || missingNames) this.host.invalidate()
  }

  /** Names of containers at a size that can be read from far away. An inner one is left out where it has no room. Returns how many follow in the next frames. */
  private placeNames(layer: Container, shown: boolean): number {
    layer.visible = shown
    if (!shown) return 0
    const taken: Rect[] = [], { width, height } = this.host, { x, y, scale } = this.camera
    for (const { plate, text } of this.names.values()) plate.visible = text.visible = false
    let made = 0, missing = 0
    for (const item of this.scene.nodes) {
      if (item.node.kind !== 'container') continue
      const left = Math.round(x + item.x * scale + Math.max(4, 30 * scale)), top = Math.round(y + (item.y + sizes.header / 2) * scale - 7), right = x + (item.x + item.width) * scale
      if (left > width || top > height || right < 0 || top < -20) continue
      const place = { x: left - 2, y: top, width: this.width(item.node.name, styles.farName) + 4, height: 15 }
      if (place.x + place.width > right || item.height * scale < 18 || taken.some(other => intersects(other, place))) continue
      taken.push(place)
      let entry = this.names.get(item.node.id)
      if (!entry) {
        if (made === perFrame) { missing++; continue }
        made++
        entry = { plate: new Graphics().rect(0, 0, place.width, place.height).fill({ color: colors.background, alpha: 0.85 }), text: new Text({ text: item.node.name, style: styles.farName, roundPixels: true }) }
        layer.addChild(entry.plate, entry.text)
        this.names.set(item.node.id, entry)
      }
      entry.plate.position.set(place.x, place.y); entry.text.position.set(left, top)
      // Close up the name stands in the header. Farther out it covers what is behind it.
      entry.plate.visible = detailAt(scale) !== 'near'
      entry.text.visible = true
    }
    return missing
  }
  private readonly counts = new Map<string, string>()
  private count({ node }: SceneNode): string {
    let text = this.counts.get(node.id)
    if (text === undefined) { const steps = this.index.steps(node.id); text = steps === 1 ? '1 step' : `${steps} steps`; this.counts.set(node.id, text) }
    return text
  }
  private width(text: string, by: TextStyle): number {
    const key = `${by.fontSize}:${by.fontWeight}:${text}`
    let width = this.widths.get(key)
    if (width === undefined) { width = measure(text, by); this.widths.set(key, width) }
    return width
  }

  // --- What is where ---

  world({ x, y }: Point): Point { return { x: (x - this.camera.x) / this.camera.scale, y: (y - this.camera.y) / this.camera.scale } }
  /** The innermost node at a point of the screen, and whether the point is on the header of a container. */
  at(screenX: number, screenY: number): { readonly item: SceneNode; readonly header: boolean } | undefined {
    const point = { ...this.world({ x: screenX, y: screenY }), width: 0, height: 0 }
    const item = this.scene.index.query(point).toSorted((a, b) => b.depth - a.depth)[0]
    return item && { item, header: item.node.kind === 'container' && point.y <= item.y + sizes.header }
  }
  /** The innermost container at a point, apart from the ones that are being moved and what is in them. */
  containerAt(screenX: number, screenY: number, except: ReadonlySet<string>): string | undefined {
    const point = { ...this.world({ x: screenX, y: screenY }), width: 0, height: 0 }, moving = (id: string) => except.has(id) || this.index.path(id).some(node => except.has(node.id))
    return this.scene.index.query(point).filter(({ node }) => node.kind === 'container' && !moving(node.id)).toSorted((a, b) => b.depth - a.depth)[0]?.node.id ?? this.scene.root
  }
  /** The end of a step where a wire can start, close to a point of the screen. */
  portAt(screenX: number, screenY: number): { readonly item: SceneNode; readonly port: Port } | undefined {
    if (detailAt(this.camera.scale) === 'far') return undefined
    const { x, y } = this.world({ x: screenX, y: screenY }), by = Math.min(14, 10 / this.camera.scale)
    let best: { item: SceneNode; port: Port } | undefined, least = by
    for (const item of this.scene.index.query({ x: x - by, y: y - by, width: by * 2, height: by * 2 })) for (const port of outputsOf(item)) {
      const far = Math.hypot(port.x - x, port.y - y)
      if (far <= least) { least = far; best = { item, port } }
    }
    return best
  }
  /** The wire that runs within a few points of a point of the screen. */
  wireAt(screenX: number, screenY: number): SceneWire | undefined {
    const { x, y } = this.world({ x: screenX, y: screenY }), by = 6 / this.camera.scale
    let best: SceneWire | undefined, least = by
    for (const item of this.scene.wires) {
      if (!intersects(item, { x: x - by, y: y - by, width: by * 2, height: by * 2 })) continue
      for (let at = 1; at < item.points.length; at++) {
        const a = item.points[at - 1]!, b = item.points[at]!, wide = b.x - a.x, high = b.y - a.y, part = Math.max(0, Math.min(1, ((x - a.x) * wide + (y - a.y) * high) / (wide * wide + high * high || 1)))
        const far = Math.hypot(a.x + part * wide - x, a.y + part * high - y)
        if (far <= least) { least = far; best = item }
      }
    }
    return best
  }

  // --- What is only there while something is dragged ---

  /** Takes a picture of the nodes that follows the pointer, and greys out the ones that stay behind. */
  lift(ids: readonly string[]): void {
    const { layers } = this
    if (!layers) return
    this.putDown()
    for (const id of ids) {
      const item = this.scene.byId.get(id)
      if (!item) continue
      const { node, x, y, width, height } = item, tone = tones[(node.kind === 'step' ? stepTypes[node.type] : containerTypes[node.type]).tone], card = new Graphics()
      card.roundRect(x, y, width, height, 6).fill({ color: colors.card, alpha: 0.9 }).stroke({ color: colors.accent, width: 1.5 }).rect(x, y + 4, 3, height - 8).fill(tone)
      const text = new Text({ text: node.name, style: styles.title, resolution: computeTextResolution(this.host.app!.renderer.resolution, this.camera.scale) })
      text.position.set(x + 36, y + 5)
      layers.lifted.addChild(card, text)
      layers.behind.roundRect(x, y, width, height, 6).fill({ color: colors.background, alpha: 0.6 })
    }
    this.host.invalidate()
  }
  carry(x: number, y: number): void { this.layers?.lifted.position.set(x, y); this.host.invalidate() }
  get carried(): Point { const { x = 0, y = 0 } = this.layers?.lifted.position ?? {}; return { x, y } }
  /** Shows where something would go: a container, the open canvas, or a step for a wire. */
  mark(target: { readonly id: string | undefined; readonly fits: boolean } | undefined): void {
    const graphics = this.layers?.target
    if (!graphics) return
    graphics.clear()
    const box = target && (target.id === undefined || target.id === this.scene.root ? undefined : this.scene.byId.get(target.id))
    if (box) graphics.roundRect(box.x, box.y, box.width, box.height, 8).fill({ color: target!.fits ? colors.accent : colors.failure, alpha: 0.1 }).stroke({ color: target!.fits ? colors.accent : colors.failure, width: 2 / Math.min(1, this.camera.scale) })
    this.host.invalidate()
  }
  /** The wire that is being drawn, from a port to the pointer. */
  thread(from: Point, to: Point, fits: boolean): void {
    this.layers?.thread.clear().moveTo(from.x, from.y).lineTo(to.x, to.y).stroke({ color: fits ? colors.accent : colors.failure, width: 2 / Math.min(1, this.camera.scale) })
    this.host.invalidate()
  }
  putDown(): void {
    const { layers } = this
    if (!layers) return
    for (const child of layers.lifted.removeChildren()) child.destroy({ children: true })
    layers.lifted.position.set(0, 0)
    for (const graphics of [layers.behind, layers.target, layers.thread]) graphics.clear()
    this.host.invalidate()
  }
  /** Shows the ends of the node under the pointer, where a wire can start or arrive. */
  hover(id: string | undefined): void { if (id !== this.hovered) { this.hovered = id; this.drawSelection(); this.host.invalidate() } }
}

/** One dot per 16 points, drawn at twice the size so that it stays round. */
function dotTexture(document: Document): Texture {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = dotPitch * 2
  const pen = canvas.getContext('2d')!
  pen.fillStyle = colors.dots
  pen.beginPath(); pen.arc(2, 2, 2, 0, Math.PI * 2); pen.fill()
  return Texture.from(canvas)
}
