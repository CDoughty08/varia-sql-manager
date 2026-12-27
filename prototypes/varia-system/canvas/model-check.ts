// The checks of the graph: that it is as big, as deep and as mixed as the task asks, and that the checker sees a bad graph.
import { writeFileSync } from 'node:fs'
import { makeGraph } from './make-graph.ts'
import { GraphIndex, isDataFlow, problemsOf, type Graph, type GraphNode, type GraphWire } from './model.ts'

const cases: { name: string; passed: boolean; detail?: string }[] = []
const check = (name: string, passed: boolean, detail?: string) => { cases.push({ name, passed, ...detail && { detail } }) }

for (const steps of [100, 500, 1000]) {
  const graph = makeGraph({ steps }), index = new GraphIndex(graph)
  const found = graph.nodes.filter(node => node.kind === 'step').length
  check(`${steps} steps are made`, found === steps, `${found} steps`)
  const problems = problemsOf(graph)
  check(`the graph of ${steps} steps follows the rules of the design, and every wire has both ends`, !problems.length, problems.slice(0, 3).join('; '))
  const boxes = graph.nodes.filter(node => node.kind === 'container')
  const depth = Math.max(...boxes.map(node => index.depth(node.id) + 1))
  check(`its containers are at least five deep (${steps} steps)`, depth >= 5, `${depth} deep`)
}

const graph = makeGraph(), index = new GraphIndex(graph)
const flows = graph.nodes.filter(isDataFlow)
const inFlows = flows.reduce((sum, flow) => sum + index.children(flow.id).length, 0)
const order = graph.wires.filter(wire => wire.kind === 'order').length, rows = graph.wires.length - order
const between = graph.wires.filter(wire => wire.kind === 'rows' && index.byId.get(wire.from)!.parent !== index.byId.get(wire.to)!.parent).length
console.log(`500 steps: ${graph.nodes.length - 500} containers, ${flows.length} of them Data Flows with ${inFlows} steps; ${order} order wires, ${rows} row wires, ${between} of them from a Stage to a later Data Flow`)
check('it has Data Flows in containers, order wires, row wires and wires from a Stage to a later Data Flow', flows.length >= 40 && inFlows >= 200 && order >= 200 && rows >= 200 && between >= 10, `${flows.length} Data Flows, ${order} order wires, ${rows} row wires, ${between} from a Stage`)
check('a Data Flow is at least the fifth container from outside', flows.some(flow => index.depth(flow.id) >= 4))
const wired = new Set(graph.wires.flatMap(wire => [wire.from, wire.to]))
check('no step is without a wire', graph.nodes.every(node => node.kind === 'container' || wired.has(node.id)))
check('the same input gives the same graph', JSON.stringify(makeGraph()) === JSON.stringify(graph))
check('another seed gives another graph', JSON.stringify(makeGraph({ seed: 2 })) !== JSON.stringify(graph))

// Each of these breaks one rule. If the checker did not see it, the lines above would prove nothing.
const change = (nodes: (list: GraphNode[]) => void, wires: (list: GraphWire[]) => void = () => {}): Graph => {
  const copy = structuredClone(graph) as unknown as Omit<Graph, 'nodes' | 'wires'> & { nodes: GraphNode[]; wires: GraphWire[] }
  nodes(copy.nodes); wires(copy.wires)
  return copy
}
const stageWire = graph.wires.find(wire => wire.kind === 'rows' && index.byId.get(wire.from)!.parent !== index.byId.get(wire.to)!.parent)!
const rowWire = graph.wires.find(wire => wire.kind === 'rows' && index.byId.get(wire.from)!.parent === index.byId.get(wire.to)!.parent)!
const orderWire = graph.wires.find(wire => wire.kind === 'order')!
const broken: Record<string, [Graph, string]> = {
  'a wire without an end': [change(() => {}, wires => { wires[5] = { ...wires[5]!, to: 'nowhere' } }), 'does not exist'],
  'an order wire into a container': [change(() => {}, wires => { wires.push({ id: 'x', kind: 'order', from: 'read-the-settings', to: 'north-store', when: 'success' }) }), 'across the edge'],
  'an order wire in a Data Flow': [change(() => {}, wires => { wires.push({ id: 'x', kind: 'order', from: rowWire.from, to: rowWire.to, when: 'success' }) }), 'order wire in a Data Flow'],
  'rows that leave without a Stage': [change(() => {}, wires => { wires.push({ id: 'x', kind: 'rows', from: rowWire.from, to: stageWire.to }) }), 'does not come from a Stage'],
  'wires in a circle': [change(() => {}, wires => { wires.push({ id: 'x', kind: 'order', from: orderWire.to, to: orderWire.from, when: 'success' }) }), 'in a circle'],
  'a loop in a Data Flow': [change(nodes => { nodes.push({ kind: 'container', id: 'x', type: 'for-each', name: 'X', parent: flows[0]!.id, x: 0, y: 0, width: 1, height: 1 }) }), 'is no row step'],
  'a second wire for the rows of one step': [change(() => {}, wires => { wires.push({ id: 'x', kind: 'rows', from: stageWire.from, to: rowWire.to }) }), 'second row wire'],
  'a wire from an output that does not exist': [change(() => {}, wires => { wires[wires.findIndex(wire => wire.id === rowWire.id)] = { id: 'x', kind: 'rows', from: rowWire.from, to: rowWire.to, port: 'nowhere' } }), 'an output that does not exist'],
  'two wires between the same nodes': [change(() => {}, wires => { wires.push({ ...orderWire, id: 'x' }) }), 'another wire already joins'],
  'a variable that a step does not see': [change(nodes => { const at = nodes.findIndex(node => node.kind === 'step' && node.uses); nodes[at] = { ...nodes[at]!, parent: 'read-the-settings', x: 16, y: 48 } }), 'which it does not see'],
  'a step over another one': [change(nodes => { const [a, b] = nodes.filter(node => node.parent === flows[0]!.id); b!.x = a!.x + 10; b!.y = a!.y }), 'covers'],
  'a step outside its container': [change(nodes => { nodes.find(node => node.parent === flows[0]!.id)!.x = -500 }), 'sticks out']
}
for (const [name, [bad, words]] of Object.entries(broken)) check(`the checker sees ${name}`, problemsOf(bad).some(problem => problem.includes(words)), problemsOf(bad)[0])

for (const { name, passed, detail } of cases) if (!passed) console.log(`FAILED ${name}: ${detail ?? ''}`)
writeFileSync(process.env.VARIA_PROOF_CASES!, JSON.stringify(cases))
