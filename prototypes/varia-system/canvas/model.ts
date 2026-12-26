// The graph as data: one flat list of steps and containers and one of wires. Nothing here knows how it is drawn, so Node
// loads this file as it is, without the page.
import type { SvgIconId } from '../../../src/shared/icons.ts'

export type Tone = 'blue' | 'teal' | 'purple' | 'yellow' | 'orange' | 'grey' | 'red'
export interface StepType { readonly name: string; readonly icon: SvgIconId; readonly tone: Tone; readonly rows?: true }

/** What a step can be. The ones with `rows` stand inside a Data Flow, all others outside one. */
export const stepTypes = {
  query: { name: 'Query', icon: 'database', tone: 'blue' },
  'run-sql': { name: 'Run SQL', icon: 'step-tsql', tone: 'blue' },
  'check-table': { name: 'Check table', icon: 'plan-compute', tone: 'blue' },
  'move-file': { name: 'Move file', icon: 'ssis-deploy', tone: 'grey' },
  'write-log': { name: 'Write log', icon: 'step-other', tone: 'grey' },
  mail: { name: 'Mail', icon: 'agent-operator', tone: 'grey' },
  read: { name: 'Read from SQL Server', icon: 'database', tone: 'teal', rows: true },
  blueprint: { name: 'Blueprint', icon: 'ssis-solution', tone: 'purple', rows: true },
  function: { name: 'Function', icon: 'ssis-script', tone: 'yellow', rows: true },
  look: { name: 'Look up', icon: 'plan-join', tone: 'teal', rows: true },
  stage: { name: 'Stage', icon: 'drive', tone: 'teal', rows: true },
  write: { name: 'Write to SQL Server', icon: 'table', tone: 'teal', rows: true },
  file: { name: 'Write a file', icon: 'procedure', tone: 'teal', rows: true }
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
export interface Step extends Placed { readonly kind: 'step'; readonly type: StepTypeId; readonly detail: string }
export interface Box extends Placed { readonly kind: 'container'; readonly type: ContainerTypeId }
export type GraphNode = Step | Box

/** An order wire says what comes after what. A row wire carries rows, and `port` names the output it comes from. */
export type GraphWire =
  | { readonly id: string; readonly kind: 'order'; readonly from: string; readonly to: string; readonly when: 'success' | 'failure' | 'always' }
  | { readonly id: string; readonly kind: 'rows'; readonly from: string; readonly to: string; readonly port?: string }
export interface Graph { readonly name: string; readonly nodes: readonly GraphNode[]; readonly wires: readonly GraphWire[] }

export const isDataFlow = (node: GraphNode | undefined): boolean => node?.kind === 'container' && node.type === 'data-flow'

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
  steps(id?: string): number { return this.children(id).reduce((sum, node) => sum + (node.kind === 'step' ? 1 : this.steps(node.id)), 0) }
}

const clear = (a: Placed, b: Placed) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y

/** Everything that the design does not allow (docs/platform-proposal.md, The canvas; docs/platform-containers.md, From outside, one node). */
export function problemsOf(graph: Graph): string[] {
  const problems: string[] = [], index = new GraphIndex(graph)
  if (index.byId.size !== graph.nodes.length) problems.push('two nodes have the same id')
  if (new Set(graph.wires.map(wire => wire.id)).size !== graph.wires.length) problems.push('two wires have the same id')
  for (const node of graph.nodes) {
    const parent = node.parent === undefined ? undefined : index.byId.get(node.parent)
    if (node.parent !== undefined && parent?.kind !== 'container') { problems.push(`${node.id} is in ${node.parent}, which is no container`); continue }
    if (index.path(node.id).some(around => around.id === node.id)) { problems.push(`${node.id} is inside itself`); continue }
    if (isDataFlow(parent)) { if (node.kind === 'container' || !('rows' in stepTypes[node.type])) problems.push(`${node.id} is in a Data Flow and is no row step`) }
    else if (node.kind === 'step' && 'rows' in stepTypes[node.type]) problems.push(`${node.id} is a row step outside a Data Flow`)
    if (parent && (node.x < 0 || node.y < 0 || node.x + node.width > parent.width || node.y + node.height > parent.height)) problems.push(`${node.id} sticks out of ${parent.id}`)
    if (node.kind === 'container' && !index.children(node.id).length) problems.push(`${node.id} is empty`)
  }
  if (problems.length) return problems
  for (const id of [undefined, ...graph.nodes.filter(node => node.kind === 'container').map(node => node.id)]) {
    const inside = index.children(id)
    inside.forEach((a, at) => { for (const b of inside.slice(at + 1)) if (!clear(a, b)) problems.push(`${a.id} covers ${b.id}`) })
  }

  // What must end before what, between two nodes of the same container. A row wire between Data Flows orders the ones that hold them.
  const after = new Map<string, Set<string>>()
  for (const wire of graph.wires) {
    const from = index.byId.get(wire.from), to = index.byId.get(wire.to)
    if (!from || !to) { problems.push(`${wire.id} has an end that does not exist`); continue }
    if (wire.kind === 'order') {
      if (from.parent !== to.parent) problems.push(`${wire.id} is an order wire across the edge of a container`)
      if (isDataFlow(index.byId.get(from.parent ?? ''))) problems.push(`${wire.id} is an order wire in a Data Flow`)
    } else {
      if (!isDataFlow(index.byId.get(from.parent ?? '')) || !isDataFlow(index.byId.get(to.parent ?? ''))) problems.push(`${wire.id} is a row wire that does not join two row steps`)
      else if (from.parent !== to.parent && (from.kind !== 'step' || from.type !== 'stage')) problems.push(`${wire.id} leaves a Data Flow and does not come from a Stage`)
    }
    const a = [...index.path(from.id), from], b = [...index.path(to.id), to]
    let at = 0
    while (a[at] && a[at]!.id === b[at]?.id) at++
    if (!a[at] || !b[at]) { problems.push(`${wire.id} joins a node with itself or with something around it`); continue }
    const next = after.get(a[at]!.id)
    if (next) next.add(b[at]!.id); else after.set(a[at]!.id, new Set([b[at]!.id]))
  }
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
