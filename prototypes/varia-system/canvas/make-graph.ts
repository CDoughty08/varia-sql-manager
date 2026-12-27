// Makes the graph that this proof draws. The same number of steps and the same seed always give the same graph.
import type { Box, ContainerTypeId, Graph, GraphNode, GraphWire, Step, StepTypeId } from './model.ts'

export const sizes = { width: 192, height: 44, header: 32, pad: 16, gapX: 56, gapY: 32 } as const

/** A small random source (mulberry32), because Math.random cannot be started from a number. */
function randomFrom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

const stores = ['North store', 'South store', 'Online store', 'Returns', 'Suppliers', 'East store', 'West store', 'Outlets', 'Partners', 'Pop-up stores']
const areas = ['stock counts', 'stock moves', 'reservations', 'deliveries', 'locations', 'batches', 'returns to supplier']
const areasInStore = 7, stepsBeforeAndAfter = 11
const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1)

export function makeGraph({ steps = 500, seed = 1 }: { readonly steps?: number; readonly seed?: number } = {}): Graph {
  if (!Number.isInteger(steps) || steps < 40 || steps > 5000) throw new Error('A made-up graph has 40 to 5,000 steps.')
  const random = randomFrom(seed), between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1))
  const nodes: GraphNode[] = [], wires: GraphWire[] = [], used = new Map<string, number>()
  const idOf = (name: string) => {
    const plain = name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), times = (used.get(plain) ?? 0) + 1
    used.set(plain, times)
    return times === 1 ? plain : `${plain}-${times}`
  }
  const step = (parent: Box | undefined, type: StepTypeId, name: string, detail: string, more: Pick<Step, 'outputs' | 'uses'> = {}): Step => {
    const node: Step = { kind: 'step', id: idOf(name), type, name, detail, ...more, ...parent && { parent: parent.id }, x: 0, y: 0, width: sizes.width, height: sizes.height }
    nodes.push(node)
    return node
  }
  const box = (parent: Box | undefined, type: ContainerTypeId, name: string): Box => {
    const node: Box = { kind: 'container', id: idOf(name), type, name, ...parent && { parent: parent.id }, x: 0, y: 0, width: 0, height: 0 }
    nodes.push(node)
    return node
  }
  const order = (from: GraphNode, to: GraphNode, when: 'success' | 'failure' | 'always' = 'success') => { wires.push({ id: `${from.id}>${to.id}`, kind: 'order', from: from.id, to: to.id, when }) }
  const rows = (from: GraphNode, to: GraphNode, port?: string) => { wires.push({ id: `${from.id}=>${to.id}`, kind: 'rows', from: from.id, to: to.id, ...port && { port } }) }
  const chain = (list: readonly GraphNode[], join: (from: GraphNode, to: GraphNode) => void) => { for (let at = 1; at < list.length; at++) join(list[at - 1]!, list[at]!) }
  const sequence = (parent: Box | undefined, name: string, inside: readonly (readonly [StepTypeId, string, string])[]): Box => {
    const around = box(parent, 'sequence', name)
    chain(inside.map(([type, text, detail]) => step(around, type, text, detail)), order)
    return around
  }

  /** Reads into a Stage: 3 to 5 steps in a line. */
  const extract = (parent: Box, what: string, count: number): Step => {
    const flow = box(parent, 'data-flow', `Extract ${what}`)
    const line = [step(flow, 'read', `Read ${what}`, `changed-${idOf(what)}.sql`)]
    if (count > 3) line.push(step(flow, 'blueprint', `Tidy ${what}`, 'tidy-codes.blueprint'))
    if (count > 4) line.push(step(flow, 'look', 'Look up the item', 'dbo.Item'))
    line.push(step(flow, 'function', 'Add the store', 'add-store.function'))
    const keep = step(flow, 'stage', `Keep ${what}`, `Stage in ${between(2, 12)} parts`)
    chain([...line, keep], rows)
    return keep
  }
  /** Loads 4 to 7 steps, with a second output for the bad rows. Without a Stage to read from, the first step reads a table. */
  const load = (parent: Box, what: string, count: number, stage?: Step) => {
    const flow = box(parent, 'data-flow', `Price and load ${what}`)
    const line: Step[] = []
    if (!stage) line.push(step(flow, 'read', `Read ${what}`, `dbo.${capital(what).replace(/ (.)/g, (_, letter: string) => letter.toUpperCase())}`))
    const clean = step(flow, 'blueprint', `Clean ${what}`, 'clean-address.blueprint', { outputs: ['good', 'rejected'] })
    line.push(clean)
    const middle: readonly (readonly [StepTypeId, string, string])[] = [['function', 'Price line', 'price-line.function'], ['look', 'Look up the shelf', 'dbo.Shelf'], ['function', 'Round the amounts', 'round.function'], ['blueprint', 'Add the audit columns', 'audit.blueprint'], ['look', 'Look up the currency', 'dbo.Currency']]
    for (const [type, name, detail] of middle.slice(0, count - line.length - 2)) line.push(step(flow, type, name, detail))
    line.push(step(flow, 'write', `Merge ${what} lines`, 'dbo.StockLine'))
    const bad = step(flow, 'file', `Bad rows of ${what}`, `rejects/${between(1, 40)}.csv`)
    if (stage) rows(stage, clean)
    chain(line, (from, to) => rows(from, to, from === clean ? 'good' : undefined))
    rows(clean, bad, 'rejected')
  }
  /** One area of a store with exactly `count` steps, at least 9. */
  const area = (store: Box, name: string, count: number, at: number): Box => {
    const around = box(store, 'sequence', capital(name))
    const before = [step(around, 'query', `Find new ${name}`, 'Query on warehouse'), step(around, 'check-table', `Check ${name}`, `${between(2, 9)} rules`)]
    chain(before, order)
    let left = count - before.length, last: GraphNode = before[1]!, stage: Step | undefined
    if (left >= 10) {
      const size = between(3, 5)
      stage = extract(around, name, size)
      const flow = nodes.find(node => node.id === stage!.parent)!
      order(last, flow)
      last = flow
      left -= size
    }
    const loop = box(around, 'for-each', `For each part of ${name}`)
    // Every third area has one container more, so the Data Flow in it is the sixth.
    const inner = at % 3 === 2 ? box(loop, 'sequence', `One part of ${name}`) : loop
    const size = Math.max(4, Math.min(7, left - between(2, 5)))
    load(inner, name, size, stage)
    left -= size
    // The Stage already makes the loop wait for the first Data Flow.
    if (!stage) order(last, loop)
    const rest = ([['run-sql', `Merge ${name}`, 'Run SQL on warehouse'], ['query', `Count ${name}`, 'Query on warehouse'], ['move-file', `Archive ${name}`, 'landing/done'], ['run-sql', `Clear old ${name}`, 'Run SQL on warehouse'], ['check-table', `Compare ${name}`, '4 rules'], ['write-log', `Log ${name}`, 'audit.LoadLog']] as const)
    const tail = Array.from({ length: left }, (_, index) => { const [type, text, detail] = rest[index % rest.length]!; return step(around, type, text, detail) })
    if (tail[0]) order(loop, tail[0])
    if (tail.length > 2) {
      const mail = tail.pop()!
      chain(tail, order)
      order(tail[0]!, mail, 'failure')
    } else chain(tail, order)
    return around
  }

  const settings = sequence(undefined, 'Read the settings', [['query', 'Which systems are on?', 'Query on warehouse'], ['query', 'Where did we stop?', 'Query on warehouse'], ['check-table', 'Check the settings', '3 rules'], ['run-sql', 'Open the load', 'Run SQL on warehouse'], ['write-log', 'Log the start', 'audit.LoadLog']])
  const each = box(undefined, 'for-each', 'For each warehouse system')
  let left = steps - stepsBeforeAndAfter, made = 0
  while (left > 0) {
    const number = Math.floor(made / areasInStore), store = box(each, 'sequence', number < stores.length ? stores[number]! : `Store ${number + 1}`)
    let last: Box | undefined
    for (let at = 0; at < areasInStore && left > 0; at++, made++) {
      const wanted = between(11, 17), count = left - wanted < 11 ? left > 22 ? 11 : left : wanted
      const next = area(store, areas[at]!, count, made)
      // Some areas start by themselves, so that not everything is one long line.
      if (last && random() > 0.25) order(last, next, random() > 0.85 ? 'always' : 'success')
      last = next
      left -= count
    }
  }
  const build = sequence(undefined, 'Build the stock levels', [['run-sql', 'Close the day', 'Run SQL on warehouse'], ['run-sql', 'Add up the stock', 'Run SQL on warehouse'], ['check-table', 'Check the numbers', '12 rules'], ['write-log', 'Log the end', 'audit.LoadLog']])
  const said = step(undefined, 'mail', 'Tell the others', 'stock-team'), failed = step(undefined, 'mail', 'Say what went wrong', 'on-call')
  order(settings, each); order(each, build); order(build, said); order(each, failed, 'failure')

  // One variable, so that a move can take a step away from it. It belongs to the first area, and a step after its loop reads it.
  const owner = nodes.find(node => node.name === capital(areas[0]!))!.id, reader = nodes.findIndex(node => node.name === `Count ${areas[0]}` || node.name === `Merge ${areas[0]}`)
  nodes[reader] = { ...nodes[reader] as Step, uses: ['load-number'] }

  arrange(nodes)
  return { name: 'stage-all-stores', nodes, wires, variables: [{ id: 'load-number', name: 'loadNumber', owner }] }
}

/** Places everything in lines from left to right, the innermost first. This is no layout for users: it only gives this graph its fixed places. */
function arrange(nodes: readonly GraphNode[]): void {
  const inside = new Map<string | undefined, GraphNode[]>()
  for (const node of nodes) { const list = inside.get(node.parent); if (list) list.push(node); else inside.set(node.parent, [node]) }
  const place = (list: readonly GraphNode[], widest: number, left: number, top: number) => {
    let x = left, y = top, tallest = 0, right = 0
    for (const node of list) {
      if (node.kind === 'container') {
        const children = inside.get(node.id)!
        const stacked = children.some(child => child.kind === 'container')
        const limit = !stacked ? 4 * sizes.width + 3 * sizes.gapX : node.parent === undefined ? 7800 : children.every(child => child.kind === 'container') ? 3600 : 1100
        const size = place(children, limit, sizes.pad, sizes.header + sizes.pad)
        node.width = size.right + sizes.pad
        node.height = size.bottom + sizes.pad
      }
      if (x > left && x + node.width > left + widest) { x = left; y += tallest + sizes.gapY; tallest = 0 }
      node.x = x; node.y = y
      x += node.width + sizes.gapX
      tallest = Math.max(tallest, node.height); right = Math.max(right, node.x + node.width)
    }
    return { right, bottom: y + tallest }
  }
  place(inside.get(undefined)!, 1300, 0, 0)
}
