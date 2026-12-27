// Every change of a Function, on the data alone. The changes of the canvas proof do most of the work. What is added here is
// what a Function needs: one thing after another, wires for values, and nodes that only compute.
import { changesInWhen, GraphHistory, isRefused, newId, outermost, planCut, planDelete, planJoin, planMove, whyNotInto, whyNotJoin, type Choice, type Move, type Plan, type Refused, type Warning } from '../canvas/edit.ts'
import { freeShift, nextPlace, settle, smallest, snap, type Place } from '../canvas/layout.ts'
import { sizes } from '../canvas/make-graph.ts'
import { GraphIndex, reaches, type Graph } from '../canvas/model.ts'
import { fits, itemOf, methods } from './library.ts'
import { Drawing, dressed, inputsOf, isPure, kinds, outputName, outputsOf, sizeOf, startsHere, whole, type FunctionGraph, type FunctionNode, type Signature, type ValueWire, type What } from './model.ts'

const quoted = (name: string) => `"${name}"`
const plain = (graph: FunctionGraph, select: readonly string[]): Plan => ({ graph, select, warnings: [], choices: [] })

// --- New nodes ---

export interface Addition { readonly id: string; readonly what: What; readonly method?: string; readonly name: string; readonly about: string }
/** What the list for new nodes offers. */
export const additions: readonly Addition[] = [
  ...(['event', 'variable', 'each', 'if', 'set', 'send', 'add'] as const).map(what => ({ id: what, what, name: kinds[what].name, about: kinds[what].about })),
  ...methods.map(({ name, takes, gives, about }) => ({ id: name, what: 'call' as const, method: name, name, about: `${about}. (${takes.map(input => input.type).join(', ')}) to ${gives}` }))
]
export function whyNotAdd(index: Drawing, what: What, parent: string | undefined): string | undefined {
  if (what !== 'event') return undefined
  if (index.graph.nodes.some(node => node.what === 'event')) return 'The Function has one already.'
  return parent === undefined ? undefined : 'It starts the Function, so it stands outside every container.'
}
const firstFields: Partial<Record<What, Readonly<Record<string, string>>>> = { event: { row: 'line' }, variable: { type: 'decimal' }, each: { item: 'item' } }

/** Adds a node to a container, at a place in it or behind what is there. A loop comes with the node that starts its turns. */
export function planAdd(graph: FunctionGraph, { what, method }: Addition, parent: string | undefined, place?: Place): Plan {
  const index = new Drawing(graph), no = whyNotAdd(index, what, parent)
  if (no) return { refused: no }
  const isBox = what === 'each' || what === 'if', name = method ?? kinds[what].name, inside = { ...parent !== undefined && { parent } }
  // To the canvas proof, If is a Sequence and everything else is a plain step.
  const fields = { ...firstFields[what], ...method !== undefined && { method }, ...what === 'add' && graph.signature.results.length === 1 && { result: graph.signature.results[0]! } }
  const base = { id: newId(index.byId, name), name, what, fields, ...inside, x: 0, y: 0, ...smallest }
  const node: FunctionNode = isBox ? { ...base, kind: 'container', type: what === 'each' ? 'for-each' : 'sequence' } : { ...base, kind: 'step', type: 'write-log', detail: '' }
  const size = isBox ? smallest : sizeOf(graph, node), at = place ?? nextPlace(index, parent, size), wanted = { x: snap(at.x), y: snap(at.y), ...size }, shift = freeShift([wanted], index.children(parent))
  const nodes: FunctionNode[] = [...graph.nodes, { ...node, ...wanted, x: wanted.x + shift.x, y: wanted.y + shift.y }]
  if (what === 'each') nodes.push({ kind: 'step', type: 'write-log', detail: '', id: newId(new Set([...index.byId.keys(), node.id]), 'Each turn'), name: '', what: 'turn', fields: {}, parent: node.id, x: sizes.pad, y: sizes.header + sizes.pad * 2, width: 0, height: 0 })
  return plain(fitted(graph, { ...graph, nodes }, [parent, node.id]), [node.id])
}

/** Names and sizes follow what is in the nodes. One that grew over another one moves, and the containers fit themselves. */
function fitted(before: FunctionGraph, graph: FunctionGraph, touched: Iterable<string | undefined> = []): FunctionGraph {
  const next = dressed(graph), was = new Map(before.nodes.map(node => [node.id, node])), all = new Set(touched)
  let nodes = next.nodes
  for (const node of next.nodes) {
    const old = was.get(node.id)
    if (!old || node.kind === 'container' || (old.width === node.width && old.height === node.height)) continue
    all.add(node.parent)
    const others = nodes.filter(other => other.parent === node.parent && other.id !== node.id), covered = others.some(other => node.x < other.x + other.width && other.x < node.x + node.width && node.y < other.y + other.height && other.y < node.y + node.height)
    const shift = covered ? freeShift([node], others) : { x: 0, y: 0 }
    if (shift.x || shift.y) nodes = nodes.map(other => other.id === node.id ? { ...node, x: node.x + shift.x, y: node.y + shift.y } : other)
  }
  return settle(nodes === next.nodes ? next : { ...next, nodes }, all) as FunctionGraph
}

// --- What is typed in ---

export function planField(graph: FunctionGraph, id: string, field: string, value: string): Plan {
  const node = graph.nodes.find(item => item.id === id)
  if (!node) return { refused: 'That node is no longer there.' }
  if ((node.fields[field] ?? '') === value) return plain(graph, [id])
  const old = node.fields[field], renames = node.what === 'variable' && field === 'name' && !!old && graph.nodes.filter(other => other.what === 'variable' && other.fields.name === old).length === 1
  const nodes = graph.nodes.map((other): FunctionNode => other.id === id ? { ...other, fields: { ...other.fields, [field]: value } }
    // What names the variable in a list follows it. C# that somebody typed does not.
    : renames && other.what === 'set' && other.fields.variable === old ? { ...other, fields: { ...other.fields, variable: value } } : other)
  return plain(fitted(graph, { ...graph, nodes }), [id])
}
/** Another signature. `renamed` says which name of a column became which, so that the wires at it stay. */
export function planSignature(graph: FunctionGraph, signature: Signature, select: readonly string[], renamed?: { readonly side: 'takes' | 'gives'; readonly from: string; readonly to: string }): Plan {
  const event = graph.nodes.find(node => node.what === 'event')?.id, sends = new Set(graph.nodes.filter(node => node.what === 'send').map(node => node.id))
  const values = !renamed ? graph.values : graph.values.map(wire => renamed.side === 'takes' && wire.from === event && wire.port === renamed.from ? { ...wire, port: renamed.to } : renamed.side === 'gives' && sends.has(wire.to) && wire.input === renamed.from ? { ...wire, input: renamed.to } : wire)
  const nodes = renamed?.side !== 'gives' ? graph.nodes : graph.nodes.map((node): FunctionNode => { if (!sends.has(node.id) || node.fields[renamed.from] === undefined) return node; const { [renamed.from]: text, ...fields } = node.fields; return { ...node, fields: { ...fields, [renamed.to]: text! } } })
  // A wire goes with its column. Otherwise it would stay without a place on the drawing.
  const has = (list: Signature['takes'], name: string) => list.some(column => column.name === name)
  const kept = values.filter(wire => (wire.from !== event || wire.port === whole || has(signature.takes, wire.port)) && (!sends.has(wire.to) || has(signature.gives, wire.input)))
  const next = { ...graph, signature, values: kept, nodes }
  return plain(fitted(graph, next), select)
}

// --- White wires ---

/** Why a white wire makes no sense, or nothing. */
export function whyNotNext(index: Drawing, from: string, to: string): string | undefined {
  const a = index.byId.get(from)!, b = index.byId.get(to)!, { wires } = index.graph
  const no = isPure(a) ? a : isPure(b) ? b : undefined
  if (no) return `${quoted(no.name)} only computes. It runs when its value is needed, so it has no white wire.`
  if (startsHere(b)) return `${quoted(b.name)} comes first, so nothing leads to it.`
  const reason = whyNotJoin(index, from, to)
  if (reason) return reason
  const after = wires.find(wire => wire.from === from), before = wires.find(wire => wire.to === to)
  if (after) return `${quoted(a.name)} already goes on to ${quoted(index.byId.get(after.to)!.name)}. A Function does one thing after another.`
  if (before) return `${quoted(b.name)} already comes after ${quoted(index.byId.get(before.from)!.name)}. A Function does one thing after another.`
  return undefined
}
export function planNext(graph: FunctionGraph, from: string, to: string, index = new Drawing(graph)): Plan {
  if (!index.byId.has(from) || !index.byId.has(to)) return { refused: 'That node is no longer there.' }
  const no = whyNotNext(index, from, to)
  if (!no) return planJoin(graph, from, to, undefined, index)
  // The canvas offers to join the edges of two containers instead. That has to be right for a Function too.
  const pair = index.joined(from, to), offer = pair && (pair[0] !== from || pair[1] !== to) && !whyNotNext(index, pair[0], pair[1]) ? planJoin(graph, from, to, undefined, index) : undefined
  return { refused: no, ...offer && isRefused(offer) && offer.offer && { offer: offer.offer } }
}

// --- Wires for values ---

const reachesValue = (graph: FunctionGraph, from: string, to: string) => {
  const after = new Map<string, Set<string>>()
  for (const wire of graph.values) after.set(wire.from, (after.get(wire.from) ?? new Set()).add(wire.to))
  return reaches(after, from, to)
}
/** The loop that a value belongs to, if it is known only in there. */
const loopOf = (node: FunctionNode) => node.what === 'turn' ? node.parent : undefined
export function whyNotValue(index: Drawing, from: string, port: string, to: string, input: string): string | undefined {
  const a = index.byId.get(from)!, b = index.byId.get(to)!, target = inputsOf(index.graph, b).find(item => item.name === input), source = outputsOf(index.graph, a).find(item => item.name === port)
  if (!target || !source) return `${quoted(b.name)} takes no value there.`
  const wire = index.valueInto(to, input), label = quoted(target.name), loop = loopOf(a)
  if (from === to || reachesValue(index.graph, to, from)) return 'That would go in a circle.'
  if (wire) return wire.from === from && wire.port === port ? 'This wire is there already.' : `${label} already has a wire, from ${quoted(index.byId.get(wire.from)!.name)}.`
  if (loop !== undefined && !index.path(to).some(node => node.id === loop)) return `${quoted(outputName(index, a, port))} is only known inside ${quoted(index.byId.get(loop)!.name)}.`
  if (!fits(source.type, target.type)) return `${label} takes ${target.type === 'list' ? 'a list' : target.type}, and this is ${source.type}.`
  return undefined
}
/** The input that a wire goes to when it is dropped on a node and not on one of its inputs: the first free one that fits. */
export const inputFor = (index: Drawing, from: string, port: string, to: string): string | undefined => {
  const inputs = inputsOf(index.graph, index.byId.get(to)!)
  return (inputs.find(input => !whyNotValue(index, from, port, to, input.name)) ?? inputs[0])?.name
}
export function planValue(graph: FunctionGraph, from: string, port: string, to: string, input: string, index = new Drawing(graph)): Plan {
  if (!index.byId.has(from) || !index.byId.has(to)) return { refused: 'That node is no longer there.' }
  const no = whyNotValue(index, from, port, to, input)
  if (no) return { refused: no }
  const item = itemOf(outputsOf(graph, index.byId.get(from)!).find(output => output.name === port)?.type)
  // The wire takes the place of C# that was typed there. A loop learns from it what its items are.
  const nodes = graph.nodes.map((node): FunctionNode => { if (node.id !== to) return node; const { [input]: _, ...fields } = node.fields; return { ...node, fields: { ...fields, ...node.what === 'each' && item !== undefined && { of: item } } } })
  const wire: ValueWire = { id: `${from}.${port}=>${to}.${input}`, kind: 'rows', from, to, port, input }
  return plain(fitted(graph, { ...graph, nodes, values: [...graph.values, wire] }), [to])
}
export function planCutAny(graph: FunctionGraph, id: string): Plan {
  const value = graph.values.find(wire => wire.id === id)
  return value ? plain({ ...graph, values: graph.values.filter(wire => wire !== value) }, [value.from]) : planCut(graph, id)
}

// --- Moving and deleting ---

/** Wires that a Function cannot have go again: a second white one at a node, and values that are not known where they are read. */
function tidy(before: FunctionGraph, graph: FunctionGraph): { readonly graph: FunctionGraph; readonly lost: readonly string[]; readonly dropped: ReadonlySet<string> } {
  const old = new Set(before.wires.map(wire => wire.id)), index = new Drawing(graph), out = new Set<string>(), into = new Set<string>(), kept = new Set<string>(), dropped = new Set<string>(), lost: string[] = []
  for (const wire of [...graph.wires].sort((a, b) => Number(old.has(b.id)) - Number(old.has(a.id)))) {
    if (out.has(wire.from) || into.has(wire.to)) { dropped.add(wire.id); continue }
    out.add(wire.from); into.add(wire.to); kept.add(wire.id)
  }
  const values = graph.values.filter(wire => {
    const from = index.byId.get(wire.from), to = index.byId.get(wire.to), loop = from && loopOf(from)
    if (!from || !to) return false
    if (loop === undefined || index.path(to.id).some(node => node.id === loop)) return true
    lost.push(`${quoted(to.name)} would no longer get ${quoted(outputName(index, from, wire.port))}, which is only known inside ${quoted(index.byId.get(loop)!.name)}. That wire goes.`)
    return false
  })
  return { graph: { ...graph, wires: graph.wires.filter(wire => kept.has(wire.id)), values }, lost, dropped }
}
/** The Function without the nodes that only compute, because it does not matter where those stand. */
const ordered = (graph: Graph) => new GraphIndex({ ...graph, nodes: graph.nodes.filter(node => !isPure(node as FunctionNode)) })
/** The Ifs around a node count too when it moves, which the canvas proof does not know. */
function changesInIf(before: FunctionGraph, after: FunctionGraph, ids: readonly string[]): string[] {
  const a = new Drawing(before), b = new Drawing(after), ifs = (index: Drawing, id: string) => index.path(id).filter(node => (node as FunctionNode).what === 'if').map(node => node.id), condition = (index: Drawing, id: string) => { const wire = index.valueInto(id, 'condition'); return wire ? `${quoted(outputName(index, index.byId.get(wire.from)!, wire.port))} holds` : `the condition of its If holds` }
  return ids.filter(id => !isPure(a.byId.get(id)!)).flatMap(id => [...ifs(a, id).filter(one => !ifs(b, id).includes(one)).map(one => `${quoted(a.byId.get(id)!.name)} no longer runs only if ${condition(a, one)}.`), ...ifs(b, id).filter(one => !ifs(a, id).includes(one)).map(one => `${quoted(a.byId.get(id)!.name)} then runs only if ${condition(b, one)}.`)])
}

/** Why the nodes cannot stand in this container, or nothing. */
export function whyNotMoveInto(index: Drawing, ids: readonly string[], parent: string | undefined): string | undefined {
  const fixed = outermost(index, ids).map(id => index.byId.get(id)!).find(node => startsHere(node) && node.parent !== parent)
  return fixed ? `${quoted(fixed.name)} stays where it is, because it starts what is there.` : whyNotInto(index, ids, parent)
}
export function planMoveTo(graph: FunctionGraph, move: Move, index = new Drawing(graph)): Plan {
  const ids = outermost(index, move.ids), nodes = ids.map(id => index.byId.get(id)!), leaving = nodes.filter(node => node.parent !== move.parent), no = whyNotMoveInto(index, ids, move.parent)
  if (no) return { refused: no }
  const plan = planMove(graph, move, index)
  if (isRefused(plan) || !leaving.length) return plan
  const first = tidy(graph, plan.graph as FunctionGraph), said = (id: string) => plan.graph.wires.find(wire => wire.id === id)!, name = (id: string) => quoted(index.byId.get(id)!.name)
  const wires = plan.warnings.filter(warning => warning.kind === 'wire').map(({ text }): Warning => {
    // The canvas would lead two wires to one node. Where the second one was left out, the question must not promise it.
    const gone = [...first.dropped].map(said).find(wire => text.includes(` It can join ${name(wire.from)} to ${name(wire.to)} instead.`))
    return { kind: 'wire', text: gone ? text.replace(/ It can join .*$/, ' It goes, because the order there is already given.') : text }
  }).filter(({ text }) => ![...first.dropped].map(said).some(wire => text === `${name(wire.to)} follows ${name(wire.from)} directly.`))
  const when = [...changesInWhen(ordered(graph), ordered(first.graph)), ...changesInIf(graph, first.graph, ids)]
  const warnings: Warning[] = [...wires, ...first.lost.map(text => ({ kind: 'wire' as const, text })), ...when.map(text => ({ kind: 'when' as const, text }))]
  if (!warnings.length) return plain(first.graph, plan.select)
  const go: Choice[] = plan.choices.filter(choice => choice.id !== 'leave' && choice.id !== 'beside').map(choice => ({ ...choice, graph: tidy(graph, choice.graph as FunctionGraph).graph }))
  if (!go.length) go.push({ id: 'anyway', label: when.length ? 'Move it anyway' : 'Move it and remove the wires', graph: first.graph, select: ids })
  const leave: Choice = { id: 'leave', label: 'Leave it where it is', graph, select: ids }
  return { graph: first.graph, select: plan.select, warnings, choices: when.length ? [leave, ...go] : [...go, leave] }
}

export function planDeleteAll(graph: FunctionGraph, selected: readonly string[], index = new Drawing(graph)): Plan {
  const ids = outermost(index, selected), turn = ids.map(id => index.byId.get(id)!).find(node => node.what === 'turn')
  if (turn) return { refused: `${quoted(turn.name)} belongs to its loop. Delete the loop instead.` }
  const plan = planDelete(graph, ids, index)
  if (isRefused(plan)) return plan
  const gone = new Set(ids.flatMap(id => index.within(id).map(node => node.id))), clean = (next: Graph) => tidy(graph, next as FunctionGraph).graph
  const hungry = graph.values.filter(wire => gone.has(wire.from) && !gone.has(wire.to)).map((wire): Warning => ({ kind: 'wire', text: `${quoted(index.byId.get(wire.to)!.name)} gets no more value for ${quoted(wire.input)}.` }))
  if (!hungry.length && !plan.warnings.length) return { ...plan, graph: clean(plan.graph) }
  const choices = plan.choices.length ? plan.choices.map(choice => choice.id === 'leave' ? choice : { ...choice, graph: clean(choice.graph) })
    : [{ id: 'anyway' as const, label: 'Only delete it', graph: clean(plan.graph), select: plan.select }, { id: 'leave' as const, label: 'Keep it', graph, select: ids }]
  return { graph: clean(plan.graph), select: plan.select, warnings: [...hungry, ...plan.warnings], choices }
}

/** The history of the canvas proof, which keeps every graph as it was, with the questions that a Function answers. */
export class FunctionHistory {
  private readonly all: GraphHistory
  private now: Drawing
  constructor(graph: FunctionGraph) { this.all = new GraphHistory(graph); this.now = new Drawing(graph) }
  get graph(): FunctionGraph { return this.all.graph as FunctionGraph }
  get index(): Drawing { if (this.now.graph !== this.graph) this.now = new Drawing(this.graph); return this.now }
  get undos(): number { return this.all.undos }
  get redos(): number { return this.all.redos }
  apply(...change: Parameters<GraphHistory['apply']>): void { this.all.apply(...change) }
  undo(): readonly string[] | undefined { return this.all.undo() }
  redo(): readonly string[] | undefined { return this.all.redo() }
}
export const isRefusedPlan = isRefused
export type { Plan, Refused }
