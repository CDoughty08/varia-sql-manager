// Mouse and keys. Both end in the same few changes of edit.ts, and every change goes through `take`, which asks where it
// has to and keeps it for undo.
import type { GraphCanvas } from './GraphCanvas.ts'
import { GraphHistory, isRefused, outermost, placesUnder, planCut, planDelete, planJoin, planMove, planNudge, whyNotInto, whyNotJoin, type Choice, type Plan } from './edit.ts'
import { ask, pick, type Row } from './ask.ts'
import type { Place } from './layout.ts'
import type { Graph, GraphIndex, GraphNode } from './model.ts'
import type { Point, Port, SceneNode } from './scene.ts'
import { inOrder, walk, type Way } from './walk.ts'

export interface EditingOptions {
  readonly root: HTMLElement
  readonly graph: Graph
  /** The parts of the path in the toolbar. One with `data-container` takes what is dropped on it. */
  readonly path: HTMLElement
  canvas(): GraphCanvas
  /** A sentence for the user, also for one who hears the page. */
  say(text: string): void
}

/** What the pressed button does. A press becomes a drag only after a few points, so a click never moves anything. */
type Drag = { readonly id: number; readonly start: Point; at: Point; moved: boolean } & (
  | { readonly kind: 'pan' }
  | { readonly kind: 'move'; readonly ids: readonly string[]; readonly from: Point; readonly only?: string; target?: string | undefined; no?: string | undefined; known?: boolean }
  | { readonly kind: 'wire'; readonly item: SceneNode; readonly port: Port; to?: string | undefined; no?: string | undefined })

const threshold = 4, edge = 36, edgeSpeed = 14, nudge = 16, mostRows = 60
const ways: Record<string, 'right' | 'left' | 'up' | 'down'> = { ArrowRight: 'right', ArrowLeft: 'left', ArrowUp: 'up', ArrowDown: 'down' }
const controlWays: Record<string, Way> = { ArrowRight: 'wire right', ArrowLeft: 'wire left', ArrowUp: 'out', ArrowDown: 'in' }

export class Editing {
  readonly history: GraphHistory
  private readonly options: EditingOptions
  private drag?: Drag | undefined
  private scrolling = 0
  private asking = false
  private presses = 0

  constructor(options: EditingOptions) {
    this.options = options
    this.history = new GraphHistory(options.graph)
    const { root } = options
    root.addEventListener('wheel', this.wheel, { passive: false })
    root.addEventListener('pointerdown', this.down)
    root.addEventListener('pointermove', this.move)
    root.addEventListener('pointerup', this.up)
    root.addEventListener('pointercancel', () => this.stop())
    root.addEventListener('pointerleave', () => { if (!this.drag) this.canvas.hover(undefined) })
    root.addEventListener('dblclick', this.doubleClick)
    root.addEventListener('keydown', this.key)
  }
  private get canvas(): GraphCanvas { return this.options.canvas() }
  private get index(): GraphIndex { return this.history.index }
  get busy(): boolean { return this.asking || !!this.drag }

  // --- Every change ---

  /** Takes a change over. Asks first if it has warnings, and says why if it is refused. */
  private async take(plan: Plan, { merge, title = 'This changes more', place }: { readonly merge?: string; readonly title?: string; readonly place?: Point | undefined } = {}): Promise<void> {
    const { canvas, history } = this, { graph } = history, before = canvas.selection
    let next: { readonly graph: Graph; readonly select: readonly string[] } | undefined
    if (isRefused(plan)) {
      if (!plan.offer) { this.options.say(plan.refused); return }
      next = await this.choose(title, [plan.refused], [plan.offer, { id: 'leave', label: 'Leave it', graph, select: before }], place)
    } else next = plan.warnings.length ? await this.choose(title, plan.warnings.map(warning => warning.text), plan.choices, place) : plan
    if (!next || next.graph === graph || history.graph !== graph) return
    history.apply(next.graph, before, next.select, merge)
    this.shown(next.select)
    const { root } = canvas.current, away = next.select.filter(id => !canvas.current.byId.has(id) && this.index.byId.has(id))
    if (root !== undefined && away.length) this.options.say(`${this.names(away)} is outside ${this.names([root])} now.`)
  }
  private async choose(title: string, lines: readonly string[], choices: readonly Choice[], place?: Point): Promise<Choice | undefined> {
    this.asking = true
    const { root } = this.options, box = root.getBoundingClientRect(), { selected } = this.canvas, at = selected === undefined ? undefined : this.canvas.screen(selected)
    const spot = place ?? (at ? { x: at.x, y: at.y + at.height + 8 } : { x: 40, y: 40 })
    try { return await ask(({ x: box.x + spot.x, y: box.y + spot.y }), root, title, lines, choices.map(choice => ({ label: choice.label, value: choice }))) } finally { this.asking = false }
  }
  private shown(select: readonly string[]): void {
    const { canvas } = this
    canvas.show(this.index)
    canvas.selectAll(select)
    if (canvas.selected !== undefined) canvas.reveal(canvas.selected)
  }
  private names(ids: readonly string[]): string { const names = ids.map(id => `"${this.index.byId.get(id)?.name}"`); return names.length > 3 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(', ') }

  undo(): void { const select = this.history.undo(); if (select) this.shown(select); else this.options.say('There is nothing to undo.') }
  redo(): void { const select = this.history.redo(); if (select) this.shown(select); else this.options.say('There is nothing to redo.') }
  /** Deletes the selected wire, or else what is selected. */
  async remove(): Promise<void> {
    const { selectedWire, selection } = this.canvas
    await this.take(selectedWire === undefined ? planDelete(this.history.graph, selection, this.index) : planCut(this.history.graph, selectedWire), { title: `Delete ${this.names(selection)}?` })
  }
  private async moveInto(ids: readonly string[], parent: string | undefined, places?: ReadonlyMap<string, Place>, place?: Point): Promise<void> {
    const target = parent === undefined ? 'the graph' : this.names([parent])
    await this.take(planMove(this.history.graph, { ids, parent, ...places && { places } }, this.index), { title: `Move ${this.names(ids)} to ${target}?`, place })
  }

  // --- Mouse ---

  private local(event: MouseEvent): Point { const box = this.options.root.getBoundingClientRect(); return { x: event.clientX - box.left, y: event.clientY - box.top } }
  private wheel = (event: WheelEvent) => {
    event.preventDefault()
    const { canvas } = this, by = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.size.height : 1, { x, y } = this.local(event)
    if (event.ctrlKey || event.metaKey) canvas.zoomAt(x, y, Math.exp(-event.deltaY * by * 0.005))
    else if (event.shiftKey && !event.deltaX) canvas.panBy(-event.deltaY * by, 0)
    else canvas.panBy(-event.deltaX * by, -event.deltaY * by)
    // What is dragged stays under the pointer.
    if (this.drag?.moved) this.dragTo(this.drag.at)
  }
  private down = (event: PointerEvent) => {
    if (this.drag || this.asking || event.button > 1) return
    this.options.root.setPointerCapture(event.pointerId)
    this.press(this.local(event), event.pointerId, event.button === 1, event.ctrlKey || event.metaKey || event.shiftKey)
  }
  /** A step moves by any point of it, a container by its header. Everywhere else a drag moves the view. */
  press(start: Point, id = 0, onlyPan = false, add = false): void {
    const { canvas } = this, base = { id, start, at: start, moved: false }
    this.drag = { ...base, kind: 'pan' }
    if (onlyPan) return
    const port = add ? undefined : canvas.portAt(start.x, start.y)
    if (port) { this.drag = { ...base, kind: 'wire', ...port }; return }
    const hit = canvas.at(start.x, start.y), node = hit?.item.node, holds = node && (node.kind === 'step' || hit.header)
    if (add && node) { const { selection } = canvas; canvas.selectAll(selection.includes(node.id) ? selection.filter(other => other !== node.id) : [...selection, node.id]); return }
    const wire = holds ? undefined : canvas.wireAt(start.x, start.y)
    if (wire) { canvas.selectAll([canvas.current.byId.has(wire.wire.from) ? wire.wire.from : wire.wire.to], wire.wire.id); return }
    // One of several that are selected takes the others along. A click without a drag then selects only this one.
    const among = !!node && canvas.selection.length > 1 && canvas.selection.includes(node.id)
    if (!among) canvas.select(node?.id)
    if (holds) this.drag = { ...base, kind: 'move', ids: outermost(this.index, canvas.selection), from: canvas.world(start), ...among && { only: node.id } }
  }
  private move = (event: PointerEvent) => {
    const at = this.local(event), { drag } = this
    if (!drag) { if (!this.asking && !event.buttons) this.canvas.hover((this.canvas.portAt(at.x, at.y)?.item ?? this.canvas.at(at.x, at.y)?.item)?.node.id); return }
    if (drag.id !== event.pointerId) return
    if (drag.kind !== 'pan') this.overPath = (this.options.root.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest('[data-container]') as HTMLElement | null) ?? undefined
    this.dragTo(at)
  }
  /** A part of the path in the toolbar that the pointer is over. Full size it is the way out of the container. */
  private overPath: HTMLElement | undefined

  dragTo(at: Point): void {
    const { drag, canvas } = this
    if (!drag) return
    if (!drag.moved) {
      if (Math.hypot(at.x - drag.start.x, at.y - drag.start.y) < threshold) return
      drag.moved = true
      if (drag.kind === 'move') canvas.lift(drag.ids)
      if (drag.kind !== 'pan') this.scrolling = requestAnimationFrame(this.scroll)
    }
    const { at: before } = drag
    drag.at = at
    if (drag.kind === 'pan') { canvas.panBy(at.x - before.x, at.y - before.y); return }
    const point = canvas.world(at)
    if (drag.kind === 'move') {
      canvas.carry(point.x - drag.from.x, point.y - drag.from.y)
      const target = this.overPath ? this.overPath.dataset.container || undefined : canvas.containerAt(at.x, at.y, new Set(drag.ids))
      if (drag.known && drag.target === target) return
      drag.known = true; drag.target = target; drag.no = whyNotInto(this.index, drag.ids, target)
      canvas.mark({ id: target, fits: !drag.no })
      this.options.say(drag.no ?? '')
    } else {
      const hit = canvas.at(at.x, at.y)?.item.node.id, to = hit === drag.item.node.id ? undefined : hit
      if (to !== drag.to) {
        drag.to = to; drag.no = to === undefined ? undefined : whyNotJoin(this.index, drag.item.node.id, to)
        canvas.mark(to === undefined ? undefined : { id: to, fits: !drag.no })
        this.options.say(drag.no ?? '')
      }
      canvas.thread(drag.port, point, !drag.no)
    }
  }
  /** Close to an edge the view follows, so that a step can go to a place that is not in view yet. */
  private scroll = () => {
    const { drag, canvas } = this
    if (!drag?.moved || drag.kind === 'pan') return
    this.scrolling = requestAnimationFrame(this.scroll)
    const { width, height } = canvas.size, by = (at: number, size: number) => at < edge ? edgeSpeed : at > size - edge ? -edgeSpeed : 0, x = by(drag.at.x, width), y = this.overPath || drag.at.y < 0 ? 0 : by(drag.at.y, height)
    if (x || y) { canvas.panBy(x, y); this.dragTo(drag.at) }
  }
  // The last place counts, also if no move told of it.
  private up = (event: PointerEvent) => { if (this.drag?.id === event.pointerId) { this.move(event); void this.drop() } }
  async drop(): Promise<void> {
    const { drag, canvas } = this
    const path = this.overPath
    this.stop()
    if (!drag) return
    if (!drag.moved) { if (drag.kind === 'move' && drag.only !== undefined) canvas.select(drag.only); return }
    const point = canvas.world(drag.at), place = { x: drag.at.x + 12, y: drag.at.y + 12 }
    if (drag.kind === 'move') {
      const { target } = drag, corner = (target === undefined ? undefined : canvas.current.byId.get(target)) ?? { x: 0, y: 0 }
      const places = new Map(drag.ids.map(id => { const box = canvas.current.byId.get(id)!; return [id, { x: box.x + point.x - drag.from.x - corner.x, y: box.y + point.y - drag.from.y - corner.y }] }))
      await this.moveInto(drag.ids, target, path ? this.under(drag.ids, target) : places, place)
    } else if (drag.kind === 'wire' && drag.to !== undefined) await this.take(planJoin(this.history.graph, drag.item.node.id, drag.to, drag.port.port, this.index), { title: 'This wire does not work', place })
  }
  /** Ends a drag without a change. */
  cancel(): void { this.stop() }
  private stop(): void {
    if (!this.drag) return
    cancelAnimationFrame(this.scrolling)
    if (this.drag.moved && this.drag.kind !== 'pan') { this.canvas.putDown(); this.options.say('') }
    this.drag = undefined; this.overPath = undefined
  }
  private doubleClick = (event: MouseEvent) => {
    const { x, y } = this.local(event), hit = this.canvas.at(x, y)
    if (hit?.header) this.canvas.open(hit.item.node.id)
  }

  // --- Keys ---

  /** Places next to the container that the nodes come out of, if they do. */
  private under(ids: readonly string[], parent: string | undefined): Map<string, Place> | undefined {
    const box = this.index.path(ids[0]!).find(node => node.parent === parent)
    return box && placesUnder(this.index, ids, box)
  }
  private async out(): Promise<void> {
    const { selection } = this.canvas, ids = outermost(this.index, selection), parent = ids[0] === undefined ? undefined : this.index.byId.get(ids[0])!.parent
    if (!ids.length || parent === undefined) { this.options.say(ids.length ? 'It is in no container.' : 'Select a step first.'); return }
    const to = this.index.byId.get(parent)!.parent
    await this.moveInto(ids, to, this.under(ids, to))
  }
  private async into(): Promise<void> {
    const ids = outermost(this.index, this.canvas.selection), first = ids[0] === undefined ? undefined : this.index.byId.get(ids[0])!
    if (!first) { this.options.say('Select a step first.'); return }
    const near = this.nearest(first, this.index.children(first.parent).filter(node => node.kind === 'container' && !whyNotInto(this.index, ids, node.id)))[0]
    if (near) await this.moveInto(ids, near.id); else this.options.say('No container beside it can take it.')
  }
  private nearest(from: GraphNode, nodes: readonly GraphNode[]): GraphNode[] {
    // The gap between the two, so that a wide container does not count as far away.
    const gap = (a: number, length: number, b: number, other: number) => Math.max(0, b - a - length, a - b - other), far = (node: GraphNode) => Math.hypot(gap(from.x, from.width, node.x, node.width), gap(from.y, from.height, node.y, node.height))
    return nodes.toSorted((a, b) => far(a) - far(b))
  }
  /** All nodes, the ones around the selected one first. */
  private closestFirst(id: string): GraphNode[] {
    const { index } = this, own = [...index.path(id).map(node => node.id), id], seen = new Set<string>(), list: GraphNode[] = []
    const add = (node: GraphNode) => { if (!seen.has(node.id)) { seen.add(node.id); list.push(node); for (const child of inOrder(index.children(node.id))) add(child) } }
    for (const parent of [...own].reverse()) { for (const node of this.nearest(index.byId.get(parent)!, index.children(index.byId.get(parent)!.parent))) add(node); const around = index.byId.get(parent)!.parent; if (around !== undefined && !seen.has(around)) { seen.add(around); list.push(index.byId.get(around)!) } }
    return list
  }
  private async pickFrom(title: string, nodes: readonly GraphNode[], why: (id: string) => string | undefined, first?: Row): Promise<string | undefined> {
    this.asking = true
    const { root } = this.options, { canvas } = this, box = root.getBoundingClientRect(), at = canvas.screen(canvas.selected!) ?? { x: 0, y: 0, height: 0 }
    const where = (id: string) => this.index.path(id).map(node => node.name).join(' > ') || this.index.graph.name
    const all = nodes.map(node => ({ node, text: `${node.name} ${where(node.id)}`.toLowerCase() }))
    const find = (words: string): Row[] => {
      const parts = words.toLowerCase().split(/\s+/).filter(Boolean), found = all.filter(({ text }) => parts.every(part => text.includes(part)))
      // Names that hold all the words come before those where only the place does.
      const named = parts.length ? found.toSorted((a, b) => Number(!parts.every(part => a.node.name.toLowerCase().includes(part))) - Number(!parts.every(part => b.node.name.toLowerCase().includes(part)))) : found
      return [...first && parts.every(part => first.name.toLowerCase().includes(part)) ? [first] : [], ...named.slice(0, mostRows).map(({ node }): Row => { const no = why(node.id); return { id: node.id, name: node.name, where: where(node.id), ...no !== undefined && { no } } })]
    }
    try { return await pick({ x: box.x + at.x, y: box.y + at.y + at.height + 8 }, root, title, find) } finally { this.asking = false }
  }
  private async moveTo(): Promise<void> {
    const ids = outermost(this.index, this.canvas.selection)
    if (!ids.length) { this.options.say('Select a step first.'); return }
    const parent = this.index.byId.get(ids[0]!)!.parent, containers = this.closestFirst(ids[0]!).filter(node => node.kind === 'container' && !ids.includes(node.id))
    const to = await this.pickFrom(`Move ${this.names(ids)} to`, containers, id => id === parent ? 'It is there now.' : whyNotInto(this.index, ids, id), { id: '', name: this.index.graph.name, where: 'The graph itself', ...parent === undefined && { no: 'It is there now.' } })
    if (to !== undefined) await this.moveInto(ids, to || undefined)
  }
  private async connect(): Promise<void> {
    const from = this.canvas.selected
    if (from === undefined) { this.options.say('Select a step first.'); return }
    const node = this.index.byId.get(from)!, outputs = node.kind === 'step' ? node.outputs : undefined
    let port: string | undefined
    if (outputs) {
      const box = this.options.root.getBoundingClientRect(), at = this.canvas.screen(from)!
      this.asking = true
      try { port = await ask({ x: box.x + at.x, y: box.y + at.y + at.height + 8 }, this.options.root, `Which rows of ${this.names([from])}?`, [], outputs.map(name => ({ label: name, value: name }))) } finally { this.asking = false }
      if (port === undefined) return
    }
    const to = await this.pickFrom(`Connect ${this.names([from])} to`, this.closestFirst(from).filter(other => other.id !== from), id => { const plan = planJoin(this.history.graph, from, id, port, this.index); return isRefused(plan) && !plan.offer ? plan.refused : undefined })
    if (to !== undefined) await this.take(planJoin(this.history.graph, from, to, port, this.index), { title: 'This wire does not work' })
  }

  private go(way: Way, extend: boolean): void {
    const { canvas } = this, node = canvas.selected, wire = canvas.selectedWire
    const next = walk(this.index, canvas.current, node === undefined ? undefined : { node, ...wire !== undefined && { wire } }, way)
    if (!next) { this.options.say('Nothing is there.'); return }
    this.options.say('')
    canvas.selectAll(extend ? [...canvas.selection.filter(id => id !== next.node), next.node] : [next.node], next.wire)
    canvas.reveal(next.node)
  }

  private key = (event: KeyboardEvent) => {
    // While something is dragged only Esc counts, which puts it back.
    if (this.drag) { if (event.key === 'Escape') { this.stop(); event.preventDefault() } return }
    if (this.asking) return
    const { canvas } = this, control = event.ctrlKey || event.metaKey, { altKey: alt, shiftKey: shift, key } = event, way = ways[key], middle = [canvas.size.width / 2, canvas.size.height / 2] as const, letter = key.toLowerCase()
    if (!event.repeat) this.presses++
    if (way && alt && shift && !control) { if (way === 'up') void this.out(); else if (way === 'down') void this.into(); else return }
    else if (way && alt && !control) {
      const [x, y] = { right: [nudge, 0], left: [-nudge, 0], up: [0, -nudge], down: [0, nudge] }[way] as [number, number]
      void this.take(planNudge(this.history.graph, canvas.selection, x, y, this.index), { merge: `${this.presses}` })
    }
    else if (alt) return
    else if (way) this.go(control ? controlWays[key]! : way, shift && !control)
    else if (key === 'PageDown' || key === 'PageUp') this.go(key === 'PageDown' ? 'next' : 'previous', shift)
    else if (control && letter === 'z') { if (shift) this.redo(); else this.undo() }
    else if (control && letter === 'y') this.redo()
    else if (control && shift && letter === 'l') void this.connect()
    else if (control && shift && letter === 'm') void this.moveTo()
    else if (control) return
    else if (key === 'Delete' || key === 'Backspace') void this.remove()
    else if (key === 'Escape') { if (canvas.selectedWire !== undefined) canvas.selectAll(canvas.selection); else if (canvas.shownRoot !== undefined) canvas.open(undefined); else return }
    else if (key === 'Enter' && canvas.selected !== undefined && canvas.selectedWire === undefined) canvas.open(canvas.selected)
    else if (key === '+' || key === '=') canvas.zoomAt(...middle, 1.25)
    else if (key === '-') canvas.zoomAt(...middle, 0.8)
    else if (key === '0') canvas.fit()
    else return
    event.preventDefault()
  }
}
