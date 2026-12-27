// A Function as data. It is a graph of the canvas proof with a little more in each node, so the edits, the undo and the way of
// the keys from there work on it as they are. White wires are the order wires of that graph. Value wires are a list of their own.
import { sizes } from '../canvas/make-graph.ts'
import { GraphIndex, type Box, type Graph, type Step, type Tone } from '../canvas/model.ts'
import type { SvgIconId } from '../../../src/shared/icons.ts'
import { csharpOf, members, methods, type Named } from './library.ts'

export type What = 'event' | 'turn' | 'variable' | 'set' | 'call' | 'send' | 'add' | 'each' | 'if'
export const kinds = {
  event: { name: 'On row', icon: 'agent-activity', tone: 'red', about: 'Starts the Function for each row' },
  turn: { name: 'Each item', icon: 'agent-activity', tone: 'orange', about: 'Starts each turn of a loop' },
  variable: { name: 'Variable', icon: 'ssis-expression', tone: 'purple', about: 'A value that can change' },
  set: { name: 'Set', icon: 'ssis-expression', tone: 'purple', about: 'Gives a variable a new value' },
  call: { name: 'Call', icon: 'procedure', tone: 'blue', about: 'Only computes, so it needs no white wire' },
  send: { name: 'Send row', icon: 'ssis-deploy', tone: 'teal', about: 'A row goes out' },
  add: { name: 'Add to a result', icon: 'plan-aggregate', tone: 'grey', about: 'Counts over all rows' },
  each: { name: 'For each', icon: 'agent', tone: 'orange', about: 'Repeats what is in it for every item' },
  if: { name: 'If', icon: 'plan-filter', tone: 'yellow', about: 'Runs what is in it only if a condition holds' }
} as const satisfies Record<What, { readonly name: string; readonly icon: SvgIconId; readonly tone: Tone; readonly about: string }>

/** What somebody typed into a node: names, and C# for each input that has no wire. */
interface More { readonly what: What; readonly fields: Readonly<Record<string, string>> }
export type Statement = Step & More
export type Block = Box & More
export type FunctionNode = Statement | Block
/** A value from an output of one node to an input of another. `port` is the output. */
export interface ValueWire { readonly id: string; readonly kind: 'rows'; readonly from: string; readonly to: string; readonly port: string; readonly input: string }
/** What the Function takes and gives. The types are those of SQL Server, as in the file of the design. */
export interface Signature { readonly takes: readonly Named[]; readonly gives: readonly Named[]; readonly results: readonly string[] }
export interface FunctionGraph extends Graph { readonly nodes: readonly FunctionNode[]; readonly values: readonly ValueWire[]; readonly signature: Signature }

/** Fast questions about one Function. */
export class Drawing extends GraphIndex {
  declare readonly graph: FunctionGraph
  declare readonly byId: Map<string, FunctionNode>
  constructor(graph: FunctionGraph) { super(graph) }
  override children(id: string | undefined): readonly FunctionNode[] { return super.children(id) as readonly FunctionNode[] }
  valueInto(id: string, input: string): ValueWire | undefined { return this.graph.values.find(wire => wire.to === id && wire.input === input) }
}

export const isPure = (node: FunctionNode): boolean => node.what === 'call'
export const startsHere = (node: FunctionNode): boolean => node.what === 'event' || node.what === 'turn'

export interface Input { readonly name: string; readonly label: string; readonly type?: string | undefined; /** What happens to the value on its way out. */ readonly rounded?: string | undefined }
export interface Output { readonly name: string; readonly type?: string | undefined }

/** The output with the whole row or item. No column can have this name. */
export const whole = '*'
export const variableTypes = ['decimal', 'int', 'long', 'string', 'bool'] as const
const typeOfVariable = (graph: FunctionGraph, name: string | undefined) => graph.nodes.find(node => node.what === 'variable' && node.fields.name === name)?.fields.type
/** The places of a node that need a value: a wire, or C# that is typed in. */
export function inputsOf(graph: FunctionGraph, { what, fields }: FunctionNode): readonly Input[] {
  switch (what) {
    case 'variable': return [{ name: 'value', label: '=', type: fields.type }]
    case 'set': return [{ name: 'value', label: '=', type: typeOfVariable(graph, fields.variable) }]
    case 'call': return (methods.find(method => method.name === fields.method)?.takes ?? []).map(({ name, type }) => ({ name, label: name, type }))
    case 'send': return graph.signature.gives.map(({ name, type }) => ({ name, label: name, type: csharpOf(type), ...csharpOf(type) === 'decimal' && { rounded: `rounded to ${type}` } }))
    case 'add': return [{ name: 'value', label: '+', type: 'long' }]
    case 'each': return [{ name: 'in', label: 'in', type: 'list' }]
    case 'if': return [{ name: 'condition', label: 'when', type: 'bool' }]
    default: return []
  }
}
/** The values that a node gives. A variable has none, because a wire from it would look as if it carried the first value. */
export function outputsOf(graph: FunctionGraph, node: FunctionNode): readonly Output[] {
  const { what, fields } = node
  if (what === 'event') return [{ name: whole, type: 'Line' }, ...graph.signature.takes.map(({ name, type }) => ({ name, type: csharpOf(type) }))]
  if (what === 'call') return [{ name: 'value', type: methods.find(method => method.name === fields.method)?.gives }]
  if (what !== 'turn') return []
  const type = graph.nodes.find(loop => loop.id === node.parent)?.fields.of
  return [{ name: whole, type }, ...(type === undefined ? [] : members[type] ?? [])]
}
export const typeFrom = (index: Drawing, wire: ValueWire): string | undefined => outputsOf(index.graph, index.byId.get(wire.from)!).find(output => output.name === wire.port)?.type

/** What an output is called on the node. */
export function outputName(index: Drawing, node: FunctionNode, output: string): string {
  if (output === whole) return (node.what === 'event' ? node.fields.row : index.byId.get(node.parent!)?.fields.item) ?? ''
  return node.what === 'call' ? 'gives' : output
}

const titleOf = (graph: FunctionGraph, { what, fields, parent }: FunctionNode): string => {
  const name = (text: string | undefined) => text || '...'
  switch (what) {
    case 'turn': return `Each ${name(graph.nodes.find(node => node.id === parent)?.fields.item)}`
    case 'variable': return `Variable ${name(fields.name)}`
    case 'set': return `Set ${name(fields.variable)}`
    case 'call': return fields.method ?? ''
    case 'add': return `Add to ${name(fields.result)}`
    case 'each': return `For each ${name(fields.item)}`
    default: return kinds[what].name
  }
}

export const rowHeight = 20, headHeight = sizes.header
const widths: Partial<Record<What, number>> = { event: 188, turn: 156, call: 216, send: 236, add: 188 }
export const sizeOf = (graph: FunctionGraph, node: FunctionNode): { readonly width: number; readonly height: number } =>
  ({ width: widths[node.what] ?? 252, height: headHeight + 8 + rowHeight * (inputsOf(graph, node).length + outputsOf(graph, node).length) })

/** Gives every node the name and the size that follow from what is in it. Containers get their size from the edits. */
export function dressed(graph: FunctionGraph): FunctionGraph {
  let changed = false
  const nodes = graph.nodes.map((node): FunctionNode => {
    const name = titleOf(graph, node), size = node.kind === 'step' ? sizeOf(graph, node) : { width: node.width, height: node.height }
    if (name === node.name && size.width === node.width && size.height === node.height) return node
    changed = true
    return { ...node, name, ...size }
  })
  return changed ? { ...graph, nodes } : graph
}

export const emptyFunction = (name: string): FunctionGraph => ({ name, nodes: [], wires: [], variables: [], values: [], signature: { takes: [], gives: [], results: [] } })
