// The graph as data: one flat list of steps and containers and one of wires. Nothing here knows how it is drawn, so Node
// loads this file as it is, without the page.
import type { SvgIconId } from '../../../src/shared/icons.ts'

export type Tone = 'blue' | 'teal' | 'purple' | 'yellow' | 'orange' | 'grey' | 'red'
/** `rows` says which ends for row wires a row step has. */
export interface StepType { readonly name: string; readonly icon: SvgIconId; readonly tone: Tone; readonly rows?: 'in' | 'out' | 'both' }

/** What a step can be. The ones with `rows` stand inside a Data Flow, all others outside one. */
export const stepTypes = {
  query: { name: 'Query', icon: 'database', tone: 'blue' },
  'run-sql': { name: 'Run SQL', icon: 'step-tsql', tone: 'blue' },
  'check-table': { name: 'Check table', icon: 'plan-compute', tone: 'blue' },
  'move-file': { name: 'Move file', icon: 'ssis-deploy', tone: 'grey' },
  'write-log': { name: 'Write log', icon: 'step-other', tone: 'grey' },
  mail: { name: 'Mail', icon: 'agent-operator', tone: 'grey' },
  read: { name: 'Read from SQL Server', icon: 'database', tone: 'teal', rows: 'out' },
  blueprint: { name: 'Blueprint', icon: 'ssis-solution', tone: 'purple', rows: 'both' },
  function: { name: 'Function', icon: 'ssis-script', tone: 'yellow', rows: 'both' },
  look: { name: 'Look up', icon: 'plan-join', tone: 'teal', rows: 'both' },
  stage: { name: 'Stage', icon: 'drive', tone: 'teal', rows: 'both' },
  write: { name: 'Write to SQL Server', icon: 'table', tone: 'teal', rows: 'in' },
  file: { name: 'Write a file', icon: 'procedure', tone: 'teal', rows: 'in' }
} as const satisfies Record<string, StepType>
export type StepTypeId = keyof typeof stepTypes

export const containerTypes = {
  sequence: { name: 'Sequence', icon: 'ssis-container', tone: 'grey' },
  'for-each': { name: 'For each', icon: 'agent', tone: 'orange' },
  'data-flow': { name: 'Data Flow', icon: 'ssis-dataflow', tone: 'teal' }
} as const satisfies Record<string, StepType>
export type ContainerTypeId = keyof typeof containerTypes

interface Placed {
  readonly id: string
  readonly name: string
  /** The container it stands in, or none for the graph itself. */
  readonly parent?: string
  /** From the top left corner of its container, or of the graph. */
  x: number; y: number; width: number; height: number
}
export interface Step extends Placed {
  readonly kind: 'step'; readonly type: StepTypeId; readonly detail: string
  /** The names of its outputs for rows, if there is more than one. */
  readonly outputs?: readonly string[]
  /** The ids of the variables that it reads. */
  readonly uses?: readonly string[]
}
export interface Box extends Placed { readonly kind: 'container'; readonly type: ContainerTypeId }
export type GraphNode = Step | Box

/** An order wire says what comes after what. A row wire carries rows, and `port` names the output it comes from. */
export type GraphWire =
  | { readonly id: string; readonly kind: 'order'; readonly from: string; readonly to: string; readonly when: 'success' | 'failure' | 'always' }
  | { readonly id: string; readonly kind: 'rows'; readonly from: string; readonly to: string; readonly port?: string }
/** Steps see the variables of every container around them. Without `owner` it belongs to the graph, and every step sees it. */
export interface Variable { readonly id: string; readonly name: string; readonly owner?: string }
export interface Graph { readonly name: string; readonly nodes: readonly GraphNode[]; readonly wires: readonly GraphWire[]; readonly variables: readonly Variable[] }

export const isDataFlow = (node: GraphNode | undefined): boolean => node?.kind === 'container' && node.type === 'data-flow'
/** Which ends for row wires a node has, or none if it is no row step. */
export const rowsOf = (node: GraphNode | undefined): 'in' | 'out' | 'both' | undefined => node?.kind === 'step' ? (stepTypes[node.type] as StepType).rows : undefined

/** Fast questions about one graph. Make a new one after a change. */
export class GraphIndex {
  readonly graph: Graph
  readonly byId = new Map<string, GraphNode>()
  private readonly inside = new Map<string | undefined, GraphNode[]>()
  constructor(graph: Graph) {
    this.graph = graph
    for (const node of graph.nodes) {
      this.byId.set(node.id, node)
      const list = this.inside.get(node.parent)
      if (list) list.push(node); else this.inside.set(node.parent, [node])
    }
  }
  children(id: string | undefined): readonly GraphNode[] { return this.inside.get(id) ?? [] }
  /** The containers around a node, the outermost first. */
  path(id: string): GraphNode[] {
    const path: GraphNode[] = []
    for (let at = this.byId.get(id)?.parent; at !== undefined && path.length <= this.byId.size; at = this.byId.get(at)?.parent) path.unshift(this.byId.get(at)!)
    return path
  }
  depth(id: string): number { return this.path(id).length }
  /** The node itself and everything in it, the outermost first. */
  within(id: string): GraphNode[] { return [this.byId.get(id)!, ...this.children(id).flatMap(node => this.within(node.id))] }
  /** The two nodes side by side, in the innermost container around both, that a wire puts in order. None if one end is in the other. */
  joined(from: string, to: string): readonly [string, string] | undefined {
    const a = [...this.path(from).map(node => node.id), from], b = [...this.path(to).map(node => node.id), to]
    let at = 0
    while (a[at] !== undefined && a[at] === b[at]) at++
    return a[at] === undefined || b[at] === undefined ? undefined : [a[at]!, b[at]!]
  }
  sees(id: string, variable: Variable): boolean { return variable.owner === undefined || this.path(id).some(node => node.id === variable.owner) }
  steps(id?: string): number { return this.children(id).reduce((sum, node) => sum + (node.kind === 'step' ? 1 : this.steps(node.id)), 0) }
}

const clear = (a: Placed, b: Placed) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y

/** Whether the first node must end before the second can start, over any number of `after` wires. */
export function reaches(after: ReadonlyMap<string, ReadonlySet<string>>, from: string, to: string): boolean {
  const seen = new Set([from]), open = [from]
  for (let at = open.pop(); at !== undefined; at = open.pop()) for (const next of after.get(at) ?? []) {
    if (next === to) return true
    if (!seen.has(next)) { seen.add(next); open.push(next) }
  }
  return false
}

/**
 * Everything that the design does not allow (docs/platform-proposal.md, The canvas; docs/platform-containers.md, From
 * outside, one node). An empty container is fine while somebody edits, so `emptyAllowed` leaves it out.
 */
export function problemsOf(graph: Graph, { emptyAllowed = false } = {}): string[] {
  const problems: string[] = [], index = new GraphIndex(graph)
  if (index.byId.size !== graph.nodes.length) problems.push('two nodes have the same id')
  if (new Set(graph.wires.map(wire => wire.id)).size !== graph.wires.length) problems.push('two wires have the same id')
  for (const node of graph.nodes) {
    const parent = node.parent === undefined ? undefined : index.byId.get(node.parent)
    if (node.parent !== undefined && parent?.kind !== 'container') { problems.push(`${node.id} is in ${node.parent}, which is no container`); continue }
    if (index.path(node.id).some(around => around.id === node.id)) { problems.push(`${node.id} is inside itself`); continue }
    if (isDataFlow(parent)) { if (!rowsOf(node)) problems.push(`${node.id} is in a Data Flow and is no row step`) }
    else if (rowsOf(node)) problems.push(`${node.id} is a row step outside a Data Flow`)
    if (parent && (node.x < 0 || node.y < 0 || node.x + node.width > parent.width || node.y + node.height > parent.height)) problems.push(`${node.id} sticks out of ${parent.id}`)
    if (!emptyAllowed && node.kind === 'container' && !index.children(node.id).length) problems.push(`${node.id} is empty`)
  }
  if (problems.length) return problems
  for (const id of [undefined, ...graph.nodes.filter(node => node.kind === 'container').map(node => node.id)]) {
    const inside = index.children(id)
    inside.forEach((a, at) => { for (const b of inside.slice(at + 1)) if (!clear(a, b)) problems.push(`${a.id} covers ${b.id}`) })
  }

  // What must end before what, between two nodes of the same container. A row wire between Data Flows orders the ones that hold them.
  const after = new Map<string, Set<string>>(), pairs = new Set<string>(), filled = new Set<string>()
  for (const wire of graph.wires) {
    const from = index.byId.get(wire.from), to = index.byId.get(wire.to)
    if (!from || !to) { problems.push(`${wire.id} has an end that does not exist`); continue }
    const pair = `${wire.from}>${wire.to}`
    if (pairs.has(pair)) problems.push(`${wire.id} joins two nodes that another wire already joins`)
    pairs.add(pair)
    if (wire.kind === 'order') {
      if (from.parent !== to.parent) problems.push(`${wire.id} is an order wire across the edge of a container`)
      if (isDataFlow(index.byId.get(from.parent ?? ''))) problems.push(`${wire.id} is an order wire in a Data Flow`)
    } else {
      if (!isDataFlow(index.byId.get(from.parent ?? '')) || !isDataFlow(index.byId.get(to.parent ?? ''))) problems.push(`${wire.id} is a row wire that does not join two row steps`)
      else if (from.parent !== to.parent && (from.kind !== 'step' || from.type !== 'stage')) problems.push(`${wire.id} leaves a Data Flow and does not come from a Stage`)
      else if (from.parent === to.parent && from.kind === 'step' && from.type === 'stage') problems.push(`${wire.id} reads a Stage in the Data Flow that fills it`)
      if (rowsOf(from) === 'in') problems.push(`${wire.id} comes from a step that gives no rows`)
      if (rowsOf(to) === 'out') problems.push(`${wire.id} leads into a step that takes no rows`)
      if (from.kind === 'step' && (wire.port === undefined ? !!from.outputs : !from.outputs?.includes(wire.port))) problems.push(`${wire.id} comes from an output that does not exist`)
      if (filled.has(wire.to)) problems.push(`${wire.id} is the second row wire into ${wire.to}`)
      filled.add(wire.to)
    }
    const joined = index.joined(from.id, to.id)
    if (!joined) { problems.push(`${wire.id} joins a node with itself or with something around it`); continue }
    const next = after.get(joined[0])
    if (next) next.add(joined[1]); else after.set(joined[0], new Set([joined[1]]))
  }
  for (const node of graph.nodes) if (node.kind === 'step') for (const id of node.uses ?? []) {
    const variable = graph.variables.find(item => item.id === id)
    if (!variable) problems.push(`${node.id} uses ${id}, which does not exist`)
    else if (!index.sees(node.id, variable)) problems.push(`${node.id} uses ${id}, which it does not see`)
  }
  for (const { id, owner } of graph.variables) if (owner !== undefined && index.byId.get(owner)?.kind !== 'container') problems.push(`${id} belongs to ${owner}, which is no container`)
  const state = new Map<string, 'open' | 'done'>()
  const circle = (id: string): boolean => {
    if (state.has(id)) return state.get(id) === 'open'
    state.set(id, 'open')
    const found = [...after.get(id) ?? []].some(circle)
    state.set(id, 'done')
    return found
  }
  if ([...after.keys()].some(circle)) problems.push('the wires go in a circle')
  return problems
}
