// Checks the edits, the problems and the C# on the data alone, without a page. It leaves C# for the test that compiles it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { problemsOf } from '../canvas/model.ts'
import { additions, FunctionHistory, planAdd, planCutAny, planDeleteAll, planField, planMoveTo, planNext, planSignature, planValue, type Plan } from './edit.ts'
import { Drawing, emptyFunction, inputsOf, outputsOf, whole, type FunctionGraph } from './model.ts'
import { priceLine, wrong } from './price-line.mjs'
import { sceneOf, type SceneWire } from './scene.ts'
import { writeFunction } from './write.ts'

const cases: { name: string; passed: boolean; detail?: string }[] = [], check = (name: string, passed: boolean, detail?: unknown) => { cases.push({ name, passed, ...!passed && detail !== undefined && { detail: (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) } }) }
const out = process.env.VARIA_PROOF_OUT!, keep = (name: string, graph: FunctionGraph) => { const { code, places } = writeFunction(new Drawing(graph)); writeFileSync(join(out, 'compile', `${name}.cs`), code!); writeFileSync(join(out, 'compile', `${name}.places.json`), JSON.stringify(places)) }
mkdirSync(join(out, 'compile'), { recursive: true })

// --- The list of price-line, on the data ---
interface Action { do: string; name?: string; takes?: string[][]; gives?: string[][]; results?: string[]; what?: string; makes?: string; into?: string; at?: number[]; node?: string; fields?: Record<string, string>; from?: string; to?: string; port?: string; input?: string }
const must = (plan: Plan): FunctionGraph => { if ('refused' in plan) throw new Error(plan.refused); if (plan.warnings.length) throw new Error(plan.warnings[0]!.text); return plan.graph as FunctionGraph }
function draw(actions: readonly Action[]): FunctionGraph {
  let graph = emptyFunction('new-function')
  for (const item of actions) {
    if (item.do === 'signature') { const columns = (list: string[][]) => list.map(([name, type]) => ({ name: name!, type: type! })); graph = must(planSignature({ ...graph, name: item.name! }, { takes: columns(item.takes!), gives: columns(item.gives!), results: item.results! }, [])) }
    if (item.do === 'add') graph = must(planAdd(graph, additions.find(({ id }) => id === item.what)!, item.into, { x: item.at![0]!, y: item.at![1]! }))
    if (item.do === 'fill') for (const [field, value] of Object.entries(item.fields!)) graph = must(planField(graph, item.node!, field, value))
    if (item.do === 'next') graph = must(planNext(graph, item.from!, item.to!))
    if (item.do === 'value') graph = must(planValue(graph, item.from!, item.port!, item.to!, item.input!))
  }
  return graph
}
const write = (graph: FunctionGraph) => writeFunction(new Drawing(graph)), good = draw(priceLine as readonly unknown[] as readonly Action[]), written = write(good)
const at = (graph: FunctionGraph) => [...new Set(write(graph).problems.map(problem => problem.node ?? 'the Function'))].sort()

check('price-line has no problems', !written.problems.length, written.problems)
const committed = readFileSync(new URL('./price-line/PriceLine.cs', import.meta.url), 'utf8')
check('its C# is the one in the folder', written.code === committed, written.code)
keep('PriceLine', good)
for (const [name, actions] of Object.entries(wrong) as unknown as [string, Action[]][]) { const graph = draw(actions); check(`the drawing with the mistake "${name}" has no problems of its own`, !write(graph).problems.length, write(graph).problems); keep(name, graph) }
keep('typing-mistake', must(planField(good, 'set', 'value', 'running * (1 - discount.Rat)')))

// --- The ways of the wires ---
/** Every pair of wires that cross, touch or run over each other. Two wires from one output may share their way. */
function meeting(wires: readonly SceneWire[]): string[] {
  const parts = wires.map(({ points }) => points.slice(1).map((end, at) => { const start = points[at]!; return { x1: Math.min(start.x, end.x), x2: Math.max(start.x, end.x), y1: Math.min(start.y, end.y), y2: Math.max(start.y, end.y) } }))
  return wires.flatMap((one, at) => wires.slice(at + 1).filter((_, next) => parts[at]!.some(a => parts[at + 1 + next]!.some(b => a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2))).map(two => `${one.wire.id} and ${two.wire.id}`))
}
for (const [name, root] of [['the drawing', undefined], ['the loop at full size', 'for-each'], ['the If at full size', 'if']] as const) { const { wires } = sceneOf(new Drawing(good), root), found = meeting(wires); check(`no two wires meet in ${name}`, (root !== undefined || wires.length === 10) && !found.length, found) }

// --- Names that the C# needs itself ---
{
  // What the page takes goes to the test that compiles it. There a name that is missing in write.ts gives a message.
  const refusedNames: Record<'takes' | 'gives' | 'name', string[]> = { takes: [], gives: [], name: [] }
  let count = 0
  for (const name of 'Line Row line row rows stop OnRow Clone Deconstruct EqualityContract Equals GetHashCode GetType MemberwiseClone PrintMembers ReferenceEquals ToString Finalize get_Quantity op_Equality IOutput Sum Sql CancellationToken Discount Discounts TaxRules PriceLine System Decimal value record var _'.split(' ')) for (const what of ['takes', 'gives', 'name'] as const) {
    let graph: FunctionGraph = what === 'name' ? { ...good, name } : must(planSignature(good, { ...good.signature, [what]: [...good.signature[what], { name, type: 'int' }] }, []))
    if (what === 'gives') graph = must(planField(graph, 'send-row', name, '1'))
    if (write(graph).code === undefined) refusedNames[what].push(name); else keep(`name-${++count}`, graph)
  }
  const records = 'Clone Deconstruct EqualityContract Equals GetHashCode GetType MemberwiseClone PrintMembers ReferenceEquals ToString get_Quantity op_Equality'
  check('a column cannot have a name that the C# needs', refusedNames.takes.join(' ') === `Line ${records}` && refusedNames.gives.join(' ') === `Line Row ${records}`, refusedNames)
  check('the Function cannot have one either', refusedNames.name.join(' ') === 'Line Row line row OnRow IOutput Sum Sql CancellationToken Discount Discounts TaxRules _', refusedNames.name)
  for (const name of ['line', 'rows', 'stop', 'priced']) check(`a variable and an item called ${name} are problems at their nodes`, at(must(planField(good, 'variable', 'name', name))).includes('variable') && at(must(planField(good, 'for-each', 'item', name))).includes('for-each'))
}

// --- Something is missing ---
const wires = [...good.wires, ...good.values]
for (const wire of wires) {
  const cut = must(planCutAny(good, wire.id)), result = write(cut), nodes = at(cut), source = good.nodes.find(node => node.id === wire.from)!
  // What only computes has no reader any more, so it is wrong too.
  const expected = [wire.to, ...source.what === 'call' ? [wire.from] : []].sort()
  check(`without the wire ${wire.id} the problem is at ${wire.to}, and there is no C#`, JSON.stringify(nodes) === JSON.stringify(expected) && result.code === undefined, result.problems)
}
for (const node of good.nodes) for (const [field, value] of Object.entries(node.fields)) {
  // The type of the items comes from the wire, and nobody types it.
  if (field === 'of' || !value) continue
  const result = write(must(planField(good, node.id, field, ''))), nodes = result.problems.map(problem => problem.node)
  check(`without what is typed in ${node.id} as ${field} there is no C#`, result.code === undefined && (nodes.includes(node.id) || node.what === 'event'), result.problems)
}
for (const [name, text] of [['two statements', '0; priced.Add(5)'], ['a comment', '0 // 1'], ['only spaces', '  ']] as const) check(`${name} in place of a value: a problem at the node`, at(must(planField(good, 'variable', 'value', text))).join() === 'variable')

check('the pin of a decimal column that goes out says how it is rounded', inputsOf(good, good.nodes.find(node => node.what === 'send')!)[0]!.rounded === 'rounded to decimal(19,2)')

// --- What does not count, and what does ---
const mixed: FunctionGraph = { ...good, nodes: good.nodes.toReversed().map((node, place) => ({ ...node, x: place * 900, y: 5000 - place * 700 })), wires: good.wires.toReversed(), values: good.values.toReversed() }
check('places and the order in the file do not change the C#', write(mixed).code === written.code)
const text = (graph: FunctionGraph) => write(graph).code ?? JSON.stringify(write(graph).problems)
const lines = written.code!.split('\n'), typed = written.places.filter(place => place.input !== undefined && good.nodes.find(node => node.id === place.node)!.fields[place.input!]).filter(place => lines[place.line - 1]!.slice(place.column - 1, place.endColumn - 1) !== good.nodes.find(node => node.id === place.node)!.fields[place.input!])
const statements = good.nodes.filter(node => node.what !== 'turn').filter(node => !written.places.some(place => place.node === node.id && place.input === undefined))
check('each node knows where its C# stands, and each typed value stands exactly there', !typed.length && !statements.length, [typed, statements.map(node => node.id)])

// --- A node that only computes ---
const refused = (plan: Plan) => 'refused' in plan ? plan.refused : ''
const add = (graph: FunctionGraph, what: string, into?: string) => must(planAdd(graph, additions.find(({ id }) => id === what)!, into))
{
  // Both the loop and the row read one Net, and the loop changes running in between.
  let graph = add(good, 'variable', 'if')
  graph = must(planField(must(planField(graph, 'variable-2', 'name', 'early')), 'variable-2', 'value', ''))
  graph = must(planNext(graph, 'set', 'variable-2'))
  graph = must(planValue(graph, 'taxrules-net', 'value', 'variable-2', 'value'))
  check('a value that could change between two readers asks which one is meant', write(graph).problems.some(problem => problem.node === 'taxrules-net' && /can change before/.test(problem.text)), write(graph).problems)
  const own = must(planField(graph, 'taxrules-net', 'gross', 'line.UnitPrice'))
  const code = text(own)
  check('one that cannot change is computed once, before the first reader', code.split('TaxRules.Net').length === 2 && code.indexOf('TaxRules.Net') < code.indexOf('foreach'), code)
  keep('one-value-for-two', own)
}
{
  // The same, but running comes in through a second Net, and through a third one before that.
  for (const count of [2, 3]) {
    let graph = add(good, 'variable')
    graph = must(planField(graph, 'variable-2', 'name', 'early'))
    graph = must(planCutAny(graph, 'variable>for-each'))
    graph = must(planNext(must(planNext(graph, 'variable', 'variable-2')), 'variable-2', 'for-each'))
    graph = must(planField(must(planCutAny(graph, 'on-row.TaxRate=>taxrules-net.rate')), 'taxrules-net', 'rate', '2'))
    graph = must(planField(graph, 'taxrules-net', 'gross', ''))
    for (let at = 2; at <= count; at++) {
      const id = `taxrules-net-${at}`
      graph = must(planField(add(graph, 'TaxRules.Net'), id, 'rate', '1'))
      graph = must(planValue(graph, id, 'value', at === 2 ? 'taxrules-net' : `taxrules-net-${at - 1}`, 'gross'))
    }
    const last = `taxrules-net-${count}`
    graph = must(planValue(graph, 'taxrules-net', 'value', 'variable-2', 'value'))
    const changing = write(must(planField(graph, last, 'gross', 'running')))
    check(`the same question comes if the variable goes through ${count} nodes that only compute`, changing.code === undefined && changing.problems.some(problem => problem.node === 'taxrules-net' && /"running" can change before "Send row"/.test(problem.text)), changing.problems)
    const still = must(planField(graph, last, 'gross', 'line.UnitPrice'))
    check(`and none comes if nothing changes in ${count} of them`, text(still).split('TaxRules.Net').length === count + 1, text(still))
    keep(`chain-of-${count}`, still)
  }
}
{
  // A second Net only for the loop runs in the loop.
  let graph = add(add(good, 'variable', 'if'), 'TaxRules.Net')
  graph = must(planField(graph, 'variable-2', 'name', 'early'))
  graph = must(planNext(graph, 'set', 'variable-2'))
  graph = must(planField(graph, 'taxrules-net-2', 'gross', 'running'))
  graph = must(planValue(graph, 'on-row', 'TaxRate', 'taxrules-net-2', 'rate'))
  graph = must(planValue(graph, 'taxrules-net-2', 'value', 'variable-2', 'value'))
  const code = text(graph), place = code.indexOf('TaxRules.Net')
  check('one with a reader in the loop runs in the loop, wherever it stands', place > code.indexOf('running = running') && place < code.indexOf('} // if') && /decimal net2 = /.test(code), code)
  keep('two-values', graph)
}

// --- Wires and moves that make no sense ---
for (const [name, plan, reason] of [
  ['a second white wire out of a node', planNext(good, 'variable', 'send-row'), /already goes on to/], ['a white wire back', planNext(good, 'send-row', 'variable'), /circle/], ['a white wire to a node that only computes', planNext(good, 'variable', 'taxrules-net'), /only computes/],
  ['a white wire into a loop', planNext(must(planCutAny(good, 'variable>for-each')), 'variable', 'set'), /never crosses the edge/], ['a value of the wrong type', planValue(must(planCutAny(good, 'on-row.TaxRate=>taxrules-net.rate')), 'on-row', 'DiscountCodes', 'taxrules-net', 'rate'), /takes decimal, and this is string/],
  ['a value of a loop read outside', planValue(must(planCutAny(good, 'on-row.TaxRate=>taxrules-net.rate')), 'each-turn', 'Rate', 'send-row', 'NetAmount'), /already has a wire/], ['a second wire into an input', planValue(good, 'on-row', 'UnitPrice', 'taxrules-net', 'rate'), /already has a wire/],
  ['On row in a loop', planMoveTo(good, { ids: ['on-row'], parent: 'for-each' }), /stays where it is/], ['deleting what starts a turn', planDeleteAll(good, ['each-turn']), /belongs to its loop/], ['a second On row', planAdd(good, additions.find(({ id }) => id === 'event')!, undefined), /has one already/]
] as const) check(`refused: ${name}`, reason.test(refused(plan)), plan)
{
  const free = must(planCutAny(good, 'taxrules-net.value=>send-row.NetAmount')), rate = planValue(free, 'each-turn', 'Rate', 'send-row', 'NetAmount')
  check('refused: a value of a loop for a node outside', /only known inside "For each discount"/.test(refused(rate)), rate)
  // Through a node that only computes the wire can be drawn, and the problem says why it cannot work.
  const through = must(planValue(must(planCutAny(good, 'on-row.TaxRate=>taxrules-net.rate')), 'on-row', 'TaxRate', 'taxrules-net', 'rate'))
  const sly: FunctionGraph = { ...through, values: through.values.map(wire => wire.input === 'rate' ? { ...wire, from: 'each-turn', port: 'Rate' } : wire) }
  check('a value of a loop that is needed outside is a problem', write(sly).problems.some(problem => problem.node === 'taxrules-net' && /only known inside/.test(problem.text)), write(sly).problems)
}
const asks = (plan: Plan, words: RegExp) => !('refused' in plan) && plan.warnings.some(warning => words.test(warning.text)) && plan.choices.some(choice => choice.id === 'leave' && choice.graph === good)
check('moving a node out of an If asks, because it then runs without the condition', asks(planMoveTo(good, { ids: ['set'], parent: 'for-each' }), /no longer runs only if "IsValid" holds/), planMoveTo(good, { ids: ['set'], parent: 'for-each' }))
check('moving a node into the loop asks, because it then runs for every item', asks(planMoveTo(good, { ids: ['send-row'], parent: 'for-each' }), /once for each item/), planMoveTo(good, { ids: ['send-row'], parent: 'for-each' }))
check('moving a loop value away from its loop asks', asks(planMoveTo(good, { ids: ['if'], parent: undefined }), /only known inside/), planMoveTo(good, { ids: ['if'], parent: undefined }))
check('deleting a node whose value is read asks', asks(planDeleteAll(good, ['taxrules-net']), /no more value/), planDeleteAll(good, ['taxrules-net']))
{ const plan = planDeleteAll(good, ['for-each']); check('deleting the loop can close the gap', !('refused' in plan) && plan.choices.some(choice => choice.id === 'join' && choice.graph.wires.some(wire => wire.from === 'variable' && wire.to === 'send-row')), plan) }
{ const renamed = must(planSignature(good, { ...good.signature, takes: good.signature.takes.map(column => column.name === 'TaxRate' ? { ...column, name: 'Tax' } : column) }, [], { side: 'takes', from: 'TaxRate', to: 'Tax' })); check('a wire stays with a column that gets another name', /TaxRules.Net\(running, line.Tax\)/.test(text(renamed)), text(renamed)) }
for (const [side, column, problem] of [['takes', 'TaxRate', 'taxrules-net'], ['gives', 'NetAmount', 'taxrules-net']] as const) {
  const less = must(planSignature(good, { ...good.signature, [side]: good.signature[side].filter(({ name }) => name !== column) }, []))
  check(`without the column ${column} its wire is gone too, and ${problem} says what is wrong`, less.values.length === good.values.length - 1 && at(less).join() === problem, write(less).problems)
}
{ const renamed = must(planField(good, 'variable', 'name', 'amount')); check('Set follows a variable that gets another name', renamed.nodes.find(node => node.id === 'set')!.fields.variable === 'amount') }

// --- Random edits ---
function randomFrom(seed: number): () => number { let state = seed >>> 0; return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state >>> 8) / 16777216 } }
let changes = 0, wholeOnes = 0
const broken: string[] = [], kept = new Set<string>()
for (let seed = 1; seed <= 100; seed++) {
  const random = randomFrom(seed), some = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!, history = new FunctionHistory(good), states = [good]
  for (let turn = 0; turn < 60; turn++) {
    const { graph } = history
    if (!graph.nodes.length) break
    const index = new Drawing(graph), node = some(graph.nodes), other = some(graph.nodes), boxes = [undefined, ...graph.nodes.filter(item => item.kind === 'container').map(item => item.id)]
    const plans: (() => Plan)[] = [
      () => planAdd(graph, some(additions), some(boxes)), () => planMoveTo(graph, { ids: [node.id, ...random() < 0.3 ? [other.id] : []], parent: some(boxes) }), () => planNext(graph, node.id, other.id), () => planNext(graph, node.id, other.id),
      () => { const output = some(outputsOf(graph, node)), input = some(inputsOf(graph, other)); return output && input ? planValue(graph, node.id, output.name, other.id, input.name) : { refused: 'nothing' } }, () => { const wire = some([...graph.wires, ...graph.values]); return wire && random() < 0.4 ? planCutAny(graph, wire.id) : { refused: 'nothing' } },
      () => { const input = some(inputsOf(graph, node)); return input && !index.valueInto(node.id, input.name) ? planField(graph, node.id, input.name, some(input.type === 'bool' ? ['true', 'line.Quantity > 1'] : input.type === 'string' ? ['"a"', 'line.DiscountCodes'] : input.type === 'list' ? ['Discounts.For("VOLUME10")'] : ['1', 'line.Quantity', 'running'])) : { refused: 'nothing' } },
      () => node.what === 'variable' ? planField(graph, node.id, 'name', some(['running', 'net', 'other'])) : node.what === 'set' ? planField(graph, node.id, 'variable', some(['running', 'other'])) : { refused: 'nothing' }, () => random() < 0.3 ? planDeleteAll(graph, [node.id]) : { refused: 'nothing' }
    ]
    const plan = some(plans)()
    if ('refused' in plan) continue
    const next = (plan.warnings.length ? some(plan.choices).graph : plan.graph) as FunctionGraph
    if (next === graph) continue
    history.apply(next, [], []); states.push(next); changes++
    const now = new Drawing(next), out = next.wires.map(wire => wire.from), into = next.wires.map(wire => wire.to), ends = next.values.map(wire => `${wire.to}.${wire.input}`)
    const bad = [...problemsOf(next, { emptyAllowed: true }), ...new Set(out).size !== out.length || new Set(into).size !== into.length ? ['two white wires at one node'] : [], ...new Set(ends).size !== ends.length ? ['two wires in one input'] : [],
      ...next.values.filter(wire => !now.byId.has(wire.from) || !now.byId.has(wire.to)).map(wire => `${wire.id} has no end`), ...next.nodes.filter(item => item.what === 'turn' && now.byId.get(item.parent ?? '')?.what !== 'each').map(item => `${item.id} is not in its loop`)]
    if (bad.length) broken.push(`seed ${seed}, change ${turn}: ${bad.slice(0, 2).join('; ')}`)
    const result = write(next)
    if (!result.problems.length) { wholeOnes++; if (kept.size < 150 && !kept.has(result.code!)) { kept.add(result.code!); keep(`random-${kept.size}`, next) } }
    // Most changes break something. Going back from many of them leaves more Functions that are whole.
    else if (random() < 0.7) { history.undo(); states.pop(); if (history.graph !== states.at(-1)) broken.push(`seed ${seed}, change ${turn}: undo`) }
  }
  for (const state of states.toReversed().slice(1)) { history.undo(); if (history.graph !== state) { broken.push(`seed ${seed}: undo`); break } }
}
check('random edits always leave a Function that follows the rules, and undo goes back through all of them', !broken.length, broken.slice(0, 4))
check('there were enough of them, and enough that could be written as C#', changes > 800 && kept.size > 40, `${changes} changes, ${wholeOnes} whole Functions, ${kept.size} different`)
check('the whole row is an output that no column can hide', outputsOf(good, good.nodes[0]!)[0]!.name === whole)
console.log(`${changes} random changes, ${wholeOnes} of them left a whole Function, ${kept.size} different ones to compile`)
for (const { name, passed, detail } of cases) if (!passed) console.log(`FAILED ${name}: ${detail ?? ''}`)
writeFileSync(process.env.VARIA_PROOF_CASES!, JSON.stringify(cases))
