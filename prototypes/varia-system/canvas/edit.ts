// Every change of the graph, on the data alone. A change is worked out first: it can be refused with a reason, it can be
// fine, or it comes with warnings and choices. Nothing here changes a graph, it only returns another one.
import type { Rect } from '../../../src/renderer/src/plans/geometry.ts'
import { apartFrom, freeShift, nextPlace, settle, snap, smallest, type Place } from './layout.ts'
import { sizes } from './make-graph.ts'
import { GraphIndex, isDataFlow, reaches, rowsOf, type Box, type Graph, type GraphNode, type GraphWire, type Step, type Variable } from './model.ts'

export interface Warning { readonly kind: 'wire' | 'variable' | 'when'; readonly text: string }
/**
 * The lines of a question. If there are too many, every kind of warning still has one, because each asks for another
 * decision, and the last line says what the rest is about.
 */
export function linesOf(warnings: readonly Warning[], most = 5): string[] {
  if (warnings.length <= most + 1) return warnings.map(warning => warning.text)
  const kinds = [['wire', 'wires'], ['variable', 'variables'], ['when', 'when steps start']] as const
  const lists = kinds.map(([kind]) => warnings.filter(warning => warning.kind === kind)), shown = new Set<Warning>()
  for (let turn = 0; shown.size < most; turn++) for (const list of lists) if (list[turn] && shown.size < most) shown.add(list[turn])
  const rest = kinds.map(([, words], at) => [lists[at]!.filter(warning => !shown.has(warning)).length, words] as const).filter(([count]) => count)
  return [...warnings.filter(warning => shown.has(warning)).map(warning => warning.text), `And ${rest.map(([count, words]) => `${count} more about ${words}`).join(', ')}.`]
}
export interface Choice {
  readonly id: 'join' | 'beside' | 'leave' | 'anyway' | 'cut'
  readonly label: string
  readonly graph: Graph
  /** What is selected afterwards. */
  readonly select: readonly string[]
}
export interface Refused { readonly refused: string; /** What works instead. */ readonly offer?: Choice }
/** Without warnings `graph` is the result. With warnings somebody chooses first, and the first choice is the offered fix. */
export interface Planned { readonly graph: Graph; readonly select: readonly string[]; readonly warnings: readonly Warning[]; readonly choices: readonly Choice[] }
export type Plan = Refused | Planned
export const isRefused = (plan: Plan): plan is Refused => 'refused' in plan

const quoted = (name: string) => `"${name}"`
const some = (names: readonly string[], most = 2) => names.length <= most + 1 ? [names.slice(0, -1).join(', '), ...names.slice(-1)].filter(Boolean).join(' and ') : `${names.slice(0, most).join(', ')} and ${names.length - most} more`
const planned = (graph: Graph, select: readonly string[]): Planned => ({ graph, select, warnings: [], choices: [] })

/** The wires as an order between nodes that stand side by side. */
class Order {
  readonly after = new Map<string, Set<string>>()
  private readonly index: GraphIndex
  constructor(index: GraphIndex, wires: readonly GraphWire[] = index.graph.wires) { this.index = index; for (const wire of wires) this.add(wire.from, wire.to) }
  add(from: string, to: string): void {
    const pair = this.index.joined(from, to)
    if (!pair) return
    const next = this.after.get(pair[0])
    if (next) next.add(pair[1]); else this.after.set(pair[0], new Set([pair[1]]))
  }
  has(from: string, to: string): boolean { return reaches(this.after, from, to) }
  /** Whether a wire between the two would close a circle. */
  circle(from: string, to: string): boolean { const pair = this.index.joined(from, to); return !pair || this.has(pair[1], pair[0]) }
}

// --- When a step runs ---

/** In a Data Flow every step runs at the same time, so a row wire inside one makes nobody wait. It only carries rows. */
const makesWait = (index: GraphIndex, wire: GraphWire): boolean => wire.kind === 'order' || index.byId.get(wire.from)!.parent !== index.byId.get(wire.to)!.parent

/** What must have happened before a step starts. The lists of steps have one bit for each. */
interface Before {
  /** The steps that must have ended, and those of them that must have succeeded. */
  readonly waits: Uint32Array; readonly good: Uint32Array
  /** The steps of which one must have failed. */
  readonly bad: Uint32Array
  /** The same by failure wires: for each node that has some, where they come from. */
  readonly failures: Set<readonly string[]>
}
export interface When extends Before { readonly loops: readonly string[] }

/** For every step: the loops around it, and what it waits for. `numbers` gives each step its bit. */
export function whenStepsRun(index: GraphIndex, numbers: ReadonlyMap<string, number>): Map<string, When> {
  const words = Math.ceil(numbers.size / 32) || 1, result = new Map<string, When>(), into = new Map<string, { readonly from: string; readonly when: 'success' | 'failure' | 'always' }[]>()
  for (const wire of index.graph.wires) {
    const pair = makesWait(index, wire) ? index.joined(wire.from, wire.to) : undefined
    if (!pair) continue
    const one = { from: pair[0], when: wire.kind === 'order' ? wire.when : 'success' }, known = into.get(pair[1])
    if (known) known.push(one); else into.set(pair[1], [one])
  }
  const add = (to: Uint32Array, from: Uint32Array) => { for (let at = 0; at < words; at++) to[at]! |= from[at]! }
  const addAll = (to: Before, from: Before) => { add(to.waits, from.waits); add(to.good, from.good); add(to.bad, from.bad); for (const list of from.failures) to.failures.add(list) }
  const nothing = (): Before => ({ waits: new Uint32Array(words), good: new Uint32Array(words), bad: new Uint32Array(words), failures: new Set() })
  const inside = new Map<string, Uint32Array>()
  const stepsIn = (node: GraphNode): Uint32Array => {
    let bits = inside.get(node.id)
    if (bits) return bits
    bits = new Uint32Array(words)
    if (node.kind === 'container') for (const child of index.children(node.id)) add(bits, stepsIn(child))
    else { const number = numbers.get(node.id); if (number !== undefined) bits[number >> 5]! |= 1 << (number & 31) }
    inside.set(node.id, bits)
    return bits
  }
  const go = (parent: string | undefined, outer: Before, loops: readonly string[]) => {
    const known = new Map<string, Before>()
    const before = (id: string): Before => {
      let all = known.get(id)
      if (all) return all
      all = nothing()
      known.set(id, all)
      const wires = into.get(id) ?? [], failures = wires.filter(wire => wire.when === 'failure').map(wire => wire.from)
      for (const { from, when } of wires) {
        const steps = stepsIn(index.byId.get(from)!)
        add(all.waits, steps)
        if (when === 'success') add(all.good, steps); else if (when === 'failure') add(all.bad, steps)
        addAll(all, before(from))
      }
      if (failures.length) all.failures.add(failures)
      return all
    }
    for (const node of index.children(parent)) {
      const all = nothing()
      addAll(all, outer); addAll(all, before(node.id))
      if (node.kind === 'step') result.set(node.id, { loops, ...all })
      else go(node.id, all, node.type === 'for-each' ? [...loops, node.id] : loops)
    }
  }
  go(undefined, nothing(), [])
  return result
}

/** One sentence for each way in which the steps that are in both graphs start at another time or after another outcome. */
export function changesInWhen(before: GraphIndex, after: GraphIndex): string[] {
  const stay = before.graph.nodes.filter(node => node.kind === 'step' && after.byId.has(node.id)), numbers = new Map(stay.map((node, at) => [node.id, at]))
  const was = whenStepsRun(before, numbers), now = whenStepsRun(after, numbers), groups = new Map<string, string[]>()
  const name = (id: string) => quoted((after.byId.get(id) ?? before.byId.get(id))!.name)
  const note = (text: string, names: readonly string[], id: string) => { if (!names.length) return; const whole = `${text} ${some(names)}`, group = groups.get(whole); if (group) group.push(id); else groups.set(whole, [id]) }
  for (const { id } of stay) {
    const a = was.get(id)!, b = now.get(id)!
    // Most steps change nothing, and that is seen without looking at every bit.
    const list = (test: (word: number) => number) => !a.waits.some((_, word) => test(word)) ? [] : stay.filter((_, at) => test(at >> 5) & (1 << (at & 31))).map(node => quoted(node.name))
    note('from now on run* once for each item of', b.loops.filter(loop => !a.loops.includes(loop)).map(name), id)
    note('no longer run* once for each item of', a.loops.filter(loop => !b.loops.includes(loop)).map(name), id)
    // One failure is enough, so a step has lost its reason only when everything that could fail for it is gone.
    const gone = [...a.failures].filter(list => list.every(from => !after.byId.has(from))).flat().map(name)
    note('no longer run* only after a failure of', [...new Set([...gone, ...list(at => a.bad[at]! & ~b.bad[at]!)])], id)
    note('then run* only after a failure of', list(at => b.bad[at]! & ~a.bad[at]!), id)
    note('then also wait* for', list(at => b.waits[at]! & ~a.waits[at]! & ~b.bad[at]!), id)
    note('no longer wait* for', list(at => a.waits[at]! & ~b.waits[at]! & ~a.bad[at]!), id)
    // It waits for them as before, but another outcome counts.
    note('then run* only after a success of', list(at => b.good[at]! & ~a.good[at]! & a.waits[at]!), id)
    note('no longer run* only after a success of', list(at => a.good[at]! & ~b.good[at]! & b.waits[at]! & (~b.bad[at]! | a.bad[at]!)), id)
  }
  return [...groups].map(([text, ids]) => `${some(ids.map(name))} ${text.replace('*', ids.length === 1 ? 's' : '')}.`)
}

// --- New parts ---

/** An id that is free, made from the name as everywhere in the graph. */
export function newId(taken: { has(id: string): boolean }, name: string): string {
  const plain = name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  for (let at = 1; ; at++) { const id = at === 1 ? plain : `${plain}-${at}`; if (!taken.has(id)) return id }
}
const orderWire = (from: string, to: string, when: 'success' | 'failure' | 'always' = 'success'): GraphWire => ({ id: `${from}>${to}`, kind: 'order', from, to, when })
const rowWire = (from: string, to: string, port?: string): GraphWire => ({ id: `${from}=>${to}`, kind: 'rows', from, to, ...port !== undefined && { port } })

/** Puts wires back that a change broke, as far as there is a way, and says what became of each. */
class Joiner {
  readonly nodes = new Map<string, GraphNode>()
  readonly wires: GraphWire[]
  readonly touched = new Set<string | undefined>()
  private index: GraphIndex
  order: Order
  private readonly graph: Graph
  private readonly stages = new Map<string, Step>()

  constructor(graph: Graph, wires: readonly GraphWire[]) {
    this.graph = graph
    this.wires = [...wires]
    this.index = new GraphIndex({ ...graph, wires: this.wires })
    this.order = new Order(this.index)
  }
  name(id: string): string { return quoted(this.index.byId.get(id)!.name) }
  has(from: string, to: string): boolean { return this.wires.some(wire => wire.from === from && wire.to === to) }
  hasInput(id: string): boolean { return this.wires.some(wire => wire.kind === 'rows' && wire.to === id) }
  add(wire: GraphWire): void { this.wires.push(wire); this.order.add(wire.from, wire.to) }

  /** An order wire between the edges of the outermost containers that hold only one of the two. */
  edge(from: string, to: string, when: 'success' | 'failure' | 'always' = 'success'): readonly [string, string] | undefined {
    const pair = this.index.joined(from, to)
    if (!pair || this.order.has(pair[1], pair[0]) || isDataFlow(this.index.byId.get(this.index.byId.get(pair[0])!.parent ?? ''))) return undefined
    const there = this.wires.find(wire => wire.from === pair[0] && wire.to === pair[1])
    if (there) return there.kind === 'order' && there.when === when ? pair : undefined
    this.add(orderWire(...pair, when))
    return pair
  }
  /** Rows cross to another Data Flow only from a Stage, so this puts one behind the step and reads that. */
  stage(wire: GraphWire & { readonly kind: 'rows' }): Step | undefined {
    if (this.order.circle(wire.from, wire.to) || this.hasInput(wire.to)) return undefined
    const key = `${wire.from}:${wire.port ?? ''}`, from = this.index.byId.get(wire.from)!
    let stage = this.stages.get(key)
    if (!stage) {
      const name = `Keep the rows of ${from.name}`, others = [...this.index.children(from.parent), ...this.nodes.values()].filter(node => node.parent === from.parent)
      const wanted = { x: from.x + from.width + sizes.gapX, y: from.y, width: sizes.width, height: sizes.height }, shift = freeShift([wanted], others)
      stage = { kind: 'step', id: newId({ has: id => this.index.byId.has(id) }, name), name, type: 'stage', detail: 'Stage', ...from.parent !== undefined && { parent: from.parent }, ...wanted, x: wanted.x + shift.x, y: wanted.y + shift.y }
      this.stages.set(key, stage)
      this.nodes.set(stage.id, stage)
      this.touched.add(from.parent)
      this.index = new GraphIndex({ ...this.graph, nodes: [...this.graph.nodes, ...this.nodes.values()], wires: this.wires })
      this.order = new Order(this.index)
      this.add(rowWire(wire.from, stage.id, wire.port))
    }
    this.add(rowWire(stage.id, wire.to))
    return stage
  }
  get result(): Graph { return { ...this.graph, nodes: [...this.graph.nodes, ...this.nodes.values()], wires: this.wires } }
}

/**
 * The ways that led through nodes which are no longer there: from a node that stays to another one that stays. `lost` says
 * which nodes went. For rows it keeps the output that the way began at.
 */
function waysThrough(graph: Graph, lost: ReadonlySet<string>): { readonly kind: 'order' | 'rows'; readonly from: string; readonly to: string; readonly port?: string }[] {
  const out = new Map<string, GraphWire[]>()
  for (const wire of graph.wires) { const list = out.get(wire.from); if (list) list.push(wire); else out.set(wire.from, [wire]) }
  const ways: { kind: 'order' | 'rows'; from: string; to: string; port?: string }[] = []
  for (const first of graph.wires) {
    if (lost.has(first.from) || !lost.has(first.to) || (first.kind === 'order' && first.when !== 'success')) continue
    const seen = new Set([first.to]), open = [first.to]
    for (let at = open.pop(); at !== undefined; at = open.pop()) for (const wire of out.get(at) ?? []) {
      // What followed only a failure, or either way, would mean something else behind another step.
      if (wire.kind !== first.kind || (wire.kind === 'order' && wire.when !== 'success')) continue
      if (!lost.has(wire.to)) ways.push({ kind: wire.kind, from: first.from, to: wire.to, ...first.kind === 'rows' && first.port !== undefined && { port: first.port } })
      else if (!seen.has(wire.to)) { seen.add(wire.to); open.push(wire.to) }
    }
  }
  return ways
}

/** Closes the gap that nodes leave behind, where what followed them has lost its place in the order or its rows. */
function closeGaps(joiner: Joiner, before: Graph, lost: ReadonlySet<string>, index: GraphIndex): string[] {
  const said: string[] = []
  for (const { kind, from, to, port } of waysThrough(before, lost)) {
    if (joiner.has(from, to)) continue
    if (kind === 'rows' && index.byId.get(from)!.parent === index.byId.get(to)!.parent) {
      if (joiner.hasInput(to) || joiner.order.has(to, from)) continue
      joiner.add(rowWire(from, to, port))
      said.push(`${joiner.name(to)} gets its rows from ${joiner.name(from)}.`)
    } else {
      const pair = index.joined(from, to)
      if (!pair || joiner.order.has(...pair)) continue
      const joined = joiner.edge(from, to)
      if (joined) said.push(`${joiner.name(joined[1])} follows ${joiner.name(joined[0])} directly.`)
    }
  }
  return said
}

// --- Moving ---

/** Leaves out nodes that move anyway because a container around them does, and puts the rest in the order of the graph. */
export function outermost(index: GraphIndex, ids: Iterable<string>): string[] {
  const all = new Set(ids)
  return index.graph.nodes.filter(node => all.has(node.id) && !index.path(node.id).some(around => all.has(around.id))).map(node => node.id)
}

/** Why the nodes cannot stand in this container, or nothing. */
export function whyNotInto(index: GraphIndex, ids: readonly string[], parent: string | undefined): string | undefined {
  if (parent === undefined) return undefined
  const target = index.byId.get(parent)
  if (target?.kind !== 'container') return 'Only a container can hold a step.'
  const around = [target, ...index.path(parent)].find(node => ids.includes(node.id))
  if (around) return `${quoted(around.name)} cannot go into itself.`
  const wrong = isDataFlow(target) && ids.map(id => index.byId.get(id)!).find(node => !rowsOf(node))
  if (wrong) return `${quoted(target.name)} is a Data Flow and holds only steps for rows. ${wrong.kind === 'container' ? `${quoted(wrong.name)} is a container.` : `${quoted(wrong.name)} is none.`}`
  return undefined
}

/** `places` are the wanted places of the outermost nodes in the new container. Without them they go where there is room. */
export interface Move { readonly ids: readonly string[]; readonly parent: string | undefined; readonly places?: ReadonlyMap<string, Place> }

export function planMove(graph: Graph, move: Move, index = new GraphIndex(graph)): Plan {
  const ids = outermost(index, move.ids), { parent } = move
  if (!ids.length) return { refused: 'Select a step first.' }
  const no = whyNotInto(index, ids, parent)
  if (no) return { refused: no }
  const leaving = ids.filter(id => index.byId.get(id)!.parent !== parent)
  const joined = build(index, ids, parent, move.places, true)
  if (!leaving.length) return planned(joined.graph, ids)

  const after = new GraphIndex(joined.graph), when = changesInWhen(index, after)
  const warnings: Warning[] = [...joined.wires.map(text => ({ kind: 'wire' as const, text })), ...joined.variables.map(text => ({ kind: 'variable' as const, text })), ...when.map(text => ({ kind: 'when' as const, text }))]
  if (!warnings.length) return planned(joined.graph, ids)
  // Sometimes no broken wire has a way back, and then there is only one thing to do with them.
  const cut = joined.wires.length ? build(index, ids, parent, move.places, false).graph : undefined, same = cut && cut.wires.length === joined.graph.wires.length && cut.wires.every((wire, at) => wire === joined.graph.wires[at])
  const label = same ? 'Move it and remove the wires' : cut ? 'Move it and join the wires' : when.length ? 'Move it anyway' : 'Move it and the variable'
  const go: Choice = { id: when.length ? 'anyway' : same ? 'cut' : 'join', label, graph: joined.graph, select: ids }
  const choices: Choice[] = [go]
  if (cut && !same) choices.push({ id: 'cut', label: 'Move it and remove the wires', graph: cut, select: ids })
  const leave: Choice = { id: 'leave', label: 'Leave it where it is', graph, select: ids }
  if (!when.length) choices.push(leave)
  else {
    // Next to the container it would still run as before. Without such a place the fix is to leave it.
    const around = index.path(ids[0]!), box = parent === undefined ? undefined : [...index.path(parent), index.byId.get(parent)!].find(node => !around.includes(node))
    const beside = box && besideIt(index, ids, box)
    choices.unshift(...beside ? [beside, leave] : [leave])
  }
  return { graph: joined.graph, select: ids, warnings, choices }
}

/** The same nodes next to a container instead of in it, if that does not change when anything runs. */
function besideIt(index: GraphIndex, ids: readonly string[], box: GraphNode): Choice | undefined {
  if (whyNotInto(index, ids, box.parent) || ids.some(id => rowsOf(index.byId.get(id)))) return undefined
  const { graph } = build(index, ids, box.parent, placesUnder(index, ids, box), true)
  return changesInWhen(index, new GraphIndex(graph)).length ? undefined : { id: 'beside', label: `Put it beside ${quoted(box.name)}`, graph, select: ids }
}
/** In a row under a container, in the container around it. */
export function placesUnder(index: GraphIndex, ids: readonly string[], box: GraphNode): Map<string, Place> {
  let x = box.x
  return new Map(ids.map(id => { const place = { x, y: box.y + box.height + sizes.gapY }; x += index.byId.get(id)!.width + sizes.gapX; return [id, place] }))
}

/** Moves the nodes and returns what that did to wires and variables. `join` puts broken wires back where there is a way. */
function build(index: GraphIndex, ids: readonly string[], parent: string | undefined, places: Move['places'], join: boolean): { readonly graph: Graph; readonly wires: string[]; readonly variables: string[] } {
  const { graph } = index, moving = new Set(ids), leaving = new Set(ids.filter(id => index.byId.get(id)!.parent !== parent)), touched = new Set<string | undefined>([parent, ...ids.map(id => index.byId.get(id)!.parent)])
  const target = parent === undefined ? undefined : index.byId.get(parent)!

  // A step for rows outside a Data Flow gets one of its own around it. Several share it.
  const rowSteps = isDataFlow(target) ? [] : ids.filter(id => rowsOf(index.byId.get(id))), wrapped = new Set(rowSteps)
  let flow: Box | undefined
  const wanted = new Map<string, Rect>()
  let next = nextPlace(index, parent, { width: smallest.width, height: smallest.height })
  for (const id of ids) {
    const node = index.byId.get(id)!, place = places?.get(id) ?? next
    wanted.set(id, { x: snap(place.x), y: snap(place.y), width: node.width, height: node.height })
    if (!places) next = { x: next.x + node.width + sizes.gapX, y: next.y }
  }
  // People move what stands apart, but a caller may ask for anything.
  apartFrom(ids.map(id => wanted.get(id)!)).forEach((spot, at) => wanted.set(ids[at]!, spot))
  if (rowSteps.length) {
    const name = `Data Flow of ${index.byId.get(rowSteps[0]!)!.name}`, spots = rowSteps.map(id => wanted.get(id)!)
    const x = Math.min(...spots.map(spot => spot.x)), y = Math.min(...spots.map(spot => spot.y)), left = sizes.pad, top = sizes.header + sizes.pad
    const wide = Math.max(...spots.map(spot => spot.x + spot.width)) - x, high = Math.max(...spots.map(spot => spot.y + spot.height)) - y
    flow = { kind: 'container', id: newId(index.byId, name), type: 'data-flow', name, ...parent !== undefined && { parent }, x: x - left, y: y - top, width: Math.max(smallest.width, wide + 2 * sizes.pad), height: Math.max(smallest.height, high + top + sizes.pad) }
    for (const id of rowSteps) { const spot = wanted.get(id)!; wanted.set(id, { ...spot, x: spot.x - flow.x, y: spot.y - flow.y }) }
  }
  const placed = apartFrom<GraphNode>([...flow ? [flow] : [], ...ids.filter(id => !wrapped.has(id)).map(id => ({ ...index.byId.get(id)!, ...wanted.get(id)! }))])
  for (const node of placed) if (node !== flow) wanted.set(node.id, node)
  const shift = freeShift(placed, index.children(parent).filter(node => !moving.has(node.id)))
  const stand = (node: GraphNode, inside: string | undefined, spot: Rect): GraphNode => {
    const { parent: _, ...rest } = node
    return { ...rest, ...inside !== undefined && { parent: inside }, x: spot.x, y: spot.y } as GraphNode
  }
  const nodes = graph.nodes.map(node => {
    if (!moving.has(node.id)) return node
    const spot = wanted.get(node.id)!
    return wrapped.has(node.id) ? stand(node, flow!.id, spot) : stand(node, parent, { ...spot, x: spot.x + shift.x, y: spot.y + shift.y })
  })
  if (flow) { nodes.push({ ...flow, x: flow.x + shift.x, y: flow.y + shift.y }); touched.add(flow.id) }
  const moved: Graph = { ...graph, nodes }, after = new GraphIndex(moved)

  // Which wires still hold. A wire that has nothing to do with the move holds as before.
  const going = new Set([...leaving].flatMap(id => index.within(id).map(node => node.id))), kept = graph.wires.filter(wire => !going.has(wire.from) && !going.has(wire.to)), broken: GraphWire[] = []
  const order = new Order(after, kept)
  for (const wire of graph.wires) {
    if (!going.has(wire.from) && !going.has(wire.to)) continue
    const from = after.byId.get(wire.from)!, to = after.byId.get(wire.to)!, stage = from.kind === 'step' && from.type === 'stage'
    const holds = (wire.kind === 'order' ? from.parent === to.parent : stage !== (from.parent === to.parent)) && !order.circle(wire.from, wire.to)
    if (holds) { kept.push(wire); order.add(wire.from, wire.to) } else broken.push(wire)
  }
  // In the order of the graph, so that nothing changes for a wire that stays.
  const holds = new Set(kept), joiner = new Joiner(moved, graph.wires.filter(wire => holds.has(wire))), said: string[] = []
  for (const wire of broken) {
    const what = `The wire from ${joiner.name(wire.from)} to ${joiner.name(wire.to)}`
    if (!join) continue
    if (wire.kind === 'order') {
      const pair = joiner.edge(wire.from, wire.to, wire.when)
      said.push(pair ? `${what} would cross the edge of a container. It can join ${joiner.name(pair[0])} to ${joiner.name(pair[1])} instead.` : `${what} has no place any more and goes.`)
    } else {
      const from = after.byId.get(wire.from)!, stage = from.kind === 'step' && from.type === 'stage' ? undefined : joiner.stage(wire)
      said.push(stage ? `${what} would leave its Data Flow. A Stage can keep the rows in between.` : `${what} has no place any more and goes.`)
    }
  }
  if (join && broken.length) said.push(...closeGaps(joiner, graph, leaving, after))
  for (const id of joiner.touched) touched.add(id)

  // A variable that its reader would no longer see moves out to where all of its readers do.
  const variables: string[] = []
  const owners = graph.variables.map((variable): Variable => {
    const readers = after.graph.nodes.filter(node => node.kind === 'step' && node.uses?.includes(variable.id)), blind = readers.filter(node => !after.sees(node.id, variable))
    if (!blind.length) return variable
    const own = [...after.path(variable.owner!), after.byId.get(variable.owner!)!], around = own.filter(node => readers.every(reader => after.path(reader.id).includes(node))).at(-1)
    variables.push(`${some(blind.map(node => quoted(node.name)))} would no longer see the variable ${quoted(variable.name)} of ${quoted(own.at(-1)!.name)}. It can move out to ${around ? quoted(around.name) : 'the graph'}.`)
    const { owner: _, ...rest } = variable
    return { ...rest, ...around && { owner: around.id } }
  })
  const result = joiner.result
  return { graph: settle({ ...result, variables: owners }, touched), wires: said, variables }
}

/** One step of the keyboard in a direction, over what stands in the way. Never leaves the container. */
export function planNudge(graph: Graph, ids: readonly string[], x: number, y: number, index = new GraphIndex(graph)): Plan {
  const nodes = outermost(index, ids).map(id => index.byId.get(id)!), moving = new Set(nodes.map(node => node.id))
  if (!nodes.length) return { refused: 'Select a step first.' }
  for (let far = 1; far < 2000; far++) {
    const by = { x: x * far, y: y * far }
    const free = nodes.every(node => { const shift = freeShift([{ x: node.x + by.x, y: node.y + by.y, width: node.width, height: node.height }], index.children(node.parent).filter(other => !moving.has(other.id))); return !shift.x && !shift.y })
    if (!free) continue
    return planned(settle({ ...graph, nodes: graph.nodes.map(node => moving.has(node.id) ? { ...node, x: node.x + by.x, y: node.y + by.y } : node) }, new Set(nodes.map(node => node.parent))), [...moving])
  }
  return { refused: 'There is no room in that direction.' }
}

// --- Wires ---

/** Why a wire makes no sense, or nothing. `order` is one of the same graph, and saves making it again for each target. */
export function whyNotJoin(index: GraphIndex, from: string, to: string, order = new Order(index)): string | undefined {
  const a = index.byId.get(from)!, b = index.byId.get(to)!, name = (node: GraphNode) => quoted(node.name)
  if (from === to) return 'A step cannot wait for itself.'
  const pair = index.joined(from, to)
  if (!pair) return index.path(to).includes(a) ? `${name(b)} is in ${name(a)}, so it cannot wait for it.` : `${name(a)} is in ${name(b)}, so ${name(b)} cannot wait for it.`
  if (index.graph.wires.some(wire => wire.from === from && wire.to === to)) return `A wire already joins ${name(a)} to ${name(b)}.`
  if (rowsOf(a) && rowsOf(b)) {
    if (rowsOf(a) === 'in') return `${name(a)} gives no rows.`
    if (rowsOf(b) === 'out') return `${name(b)} takes no rows.`
    const stage = a.kind === 'step' && a.type === 'stage'
    if (stage && a.parent === b.parent) return `A Stage is read by a later Data Flow, and ${name(b)} is in the same one.`
    const input = index.graph.wires.find(wire => wire.kind === 'rows' && wire.to === to)
    if (input) return `${name(b)} already gets its rows from ${name(index.byId.get(input.from)!)}.`
    if (order.has(pair[1], pair[0])) return `That would go in a circle, because ${name(index.byId.get(pair[0])!)} already comes after ${name(index.byId.get(pair[1])!)}.`
    if (!stage && a.parent !== b.parent) return `Rows leave a Data Flow only through a Stage, and ${name(a)} is none.`
    return undefined
  }
  if (order.has(pair[1], pair[0])) return `That would go in a circle, because ${name(index.byId.get(pair[0])!)} already comes after ${name(index.byId.get(pair[1])!)}.`
  if (a.parent !== b.parent) return 'A wire for the order never crosses the edge of a container. It ends there.'
  return undefined
}

export function planJoin(graph: Graph, from: string, to: string, port?: string, index = new GraphIndex(graph)): Plan {
  const a = index.byId.get(from), b = index.byId.get(to)
  if (!a || !b) return { refused: 'That step is no longer there.' }
  const no = whyNotJoin(index, from, to), output = port ?? (a.kind === 'step' ? a.outputs?.[0] : undefined)
  if (!no) return planned({ ...graph, wires: [...graph.wires, rowsOf(a) && rowsOf(b) ? rowWire(from, to, output) : orderWire(from, to)] }, [to])
  const joiner = new Joiner(graph, graph.wires)
  if (rowsOf(a) && rowsOf(b)) {
    // Only the missing Stage can be made good. Everything else that is wrong with rows stays wrong.
    if (a.parent === b.parent || (a.kind === 'step' && a.type === 'stage') || rowsOf(a) === 'in' || rowsOf(b) === 'out') return { refused: no }
    const stage = joiner.stage({ id: '', kind: 'rows', from, to, ...output !== undefined && { port: output } })
    return { refused: no, ...stage && { offer: { id: 'join', label: `Put a Stage behind ${quoted(a.name)}`, graph: settle(joiner.result, joiner.touched), select: [to] } } }
  }
  const pair = index.joined(from, to)
  if (!pair || (pair[0] === from && pair[1] === to) || graph.wires.some(wire => wire.from === pair[0] && wire.to === pair[1]) || !joiner.edge(from, to)) return { refused: no }
  return { refused: no, offer: { id: 'join', label: `Join ${quoted(index.byId.get(pair[0])!.name)} to ${quoted(index.byId.get(pair[1])!.name)}`, graph: joiner.result, select: [pair[1]] } }
}

export const planCut = (graph: Graph, wire: string): Plan => {
  const found = graph.wires.find(item => item.id === wire)
  return found ? planned({ ...graph, wires: graph.wires.filter(item => item !== found) }, [found.from]) : { refused: 'That wire is no longer there.' }
}

// --- Deleting ---

export function planDelete(graph: Graph, ids: readonly string[], index = new GraphIndex(graph)): Plan {
  const all = outermost(index, ids)
  if (!all.length) return { refused: 'Select a step first.' }
  const gone = new Set(all.flatMap(id => index.within(id).map(node => node.id))), parents = new Set(all.map(id => index.byId.get(id)!.parent))
  const left: Graph = { ...graph, nodes: graph.nodes.filter(node => !gone.has(node.id)), wires: graph.wires.filter(wire => !gone.has(wire.from) && !gone.has(wire.to)), variables: graph.variables.filter(variable => variable.owner === undefined || !gone.has(variable.owner)) }
  // Afterwards the neighbour that it came from is selected, or the container that it was in.
  const near = graph.wires.find(wire => gone.has(wire.to) && !gone.has(wire.from))?.from ?? graph.wires.find(wire => gone.has(wire.from) && !gone.has(wire.to))?.to ?? index.byId.get(all[0]!)!.parent, select = near === undefined ? [] : [near]
  const cut = settle(left, parents), after = new GraphIndex(cut), when = changesInWhen(index, after)
  const hungry = graph.wires.filter(wire => wire.kind === 'rows' && gone.has(wire.from) && !gone.has(wire.to)).map(wire => `${quoted(index.byId.get(wire.to)!.name)} gets no more rows.`)
  if (!hungry.length && !when.length) return planned(cut, select)
  const joiner = new Joiner(cut, cut.wires), said = closeGaps(joiner, graph, gone, after)
  // Closing the gap does not help a step that ran only after a failure of what goes. That comes first, so that it is seen.
  const still = said.length ? changesInWhen(index, new GraphIndex(joiner.result)) : []
  const warnings: Warning[] = [...hungry.map(text => ({ kind: 'wire' as const, text })), ...[...still.map(text => `Also with the gap closed, ${text}`), ...when.filter(text => !still.includes(text))].map(text => ({ kind: 'when' as const, text }))]
  const anyway: Choice = { id: 'anyway', label: 'Only delete it', graph: cut, select }, leave: Choice = { id: 'leave', label: 'Keep it', graph, select: all }
  const close: Choice = { id: 'join', label: 'Delete it and close the gap', graph: joiner.result, select }
  return { graph: said.length ? joiner.result : cut, select, warnings, choices: !said.length ? [leave, anyway] : still.length ? [leave, close, anyway] : [close, anyway, leave] }
}

// --- Undo and redo ---

interface Entry { readonly before: Graph; readonly after: Graph; readonly selectBefore: readonly string[]; readonly selectAfter: readonly string[]; readonly merge?: string }
const mostEntries = 1000

/** The graph and its past. A graph is never changed, so every state of the past is kept as it was and shares what did not change. */
export class GraphHistory {
  private past: Entry[] = []
  private future: Entry[] = []
  private now: GraphIndex
  constructor(graph: Graph) { this.now = new GraphIndex(graph) }
  get graph(): Graph { return this.now.graph }
  get index(): GraphIndex { return this.now }
  get undos(): number { return this.past.length }
  get redos(): number { return this.future.length }
  /** `merge` joins changes with the same words that follow each other, such as those of a key that is held down. */
  apply(graph: Graph, selectBefore: readonly string[], selectAfter: readonly string[], merge?: string): void {
    if (graph === this.graph) return
    const last = this.past.at(-1)
    if (merge !== undefined && last?.merge === merge && !this.future.length) this.past[this.past.length - 1] = { ...last, after: graph, selectAfter }
    else this.past.push({ before: this.graph, after: graph, selectBefore, selectAfter, ...merge !== undefined && { merge } })
    if (this.past.length > mostEntries) this.past.shift()
    this.future = []
    this.now = new GraphIndex(graph)
  }
  /** Returns what to select, or nothing if there is nothing to undo. */
  undo(): readonly string[] | undefined {
    const entry = this.past.pop()
    if (!entry) return undefined
    this.future.push(entry)
    this.now = new GraphIndex(entry.before)
    return entry.selectBefore
  }
  redo(): readonly string[] | undefined {
    const entry = this.future.pop()
    if (!entry) return undefined
    this.past.push(entry)
    this.now = new GraphIndex(entry.after)
    return entry.selectAfter
  }
}
