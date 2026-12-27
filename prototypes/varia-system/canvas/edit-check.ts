// The checks of the edits on the data alone: thousands of random ones that keep the rules, undone and done again, and the
// three warnings, each for a graph that needs it and for one that does not.
import { writeFileSync } from 'node:fs'
import { GraphHistory, isRefused, linesOf, planCut, planDelete, planJoin, planMove, planNudge, type Choice, type Plan, type Planned } from './edit.ts'
import { makeGraph } from './make-graph.ts'
import { GraphIndex, problemsOf, type Graph, type GraphNode, type GraphWire } from './model.ts'

const cases: { name: string; passed: boolean; detail?: string }[] = []
const check = (name: string, passed: boolean, detail?: string) => { cases.push({ name, passed, ...detail && { detail: detail.slice(0, 600) } }) }

// --- A second opinion on what a move does. It shares no code with the edits, only the data. ---

const around = (parents: ReadonlyMap<string, string | undefined>, id: string): string[] => { const list = [id]; for (let at = parents.get(id); at !== undefined; at = parents.get(at)) list.unshift(at); return list }
interface Start { readonly loops: string; readonly waits: Set<string>; /** Which of them must have succeeded, or be one of those that failed. */ readonly ends: Map<string, Set<string>>; /** Where each group of failure wires comes from. */ readonly failures: string[][] }
/** For each step the loops around it, all steps that end before it starts, and how they must have ended. */
function starts(graph: Graph): Map<string, Start> {
  const parents = new Map(graph.nodes.map(node => [node.id, node.parent])), loops = new Set(graph.nodes.filter(node => node.type === 'for-each').map(node => node.id))
  const paths = new Map(graph.nodes.map(node => [node.id, around(parents, node.id)])), steps = graph.nodes.filter(node => node.kind === 'step')
  // Steps of one Data Flow run together. Only a wire that comes from outside, out of a Stage, makes the whole one wait.
  const pairs = graph.wires.filter(wire => wire.kind === 'order' || parents.get(wire.from) !== parents.get(wire.to)).map(wire => { const a = paths.get(wire.from)!, b = paths.get(wire.to)!, at = a.findIndex((id, place) => id !== b[place]); return [a[at]!, b[at]!, wire.kind === 'order' ? wire.when : 'success'] as const })
  const into = new Map(pairs.map(([, then]) => [then, pairs.filter(pair => pair[1] === then)])), holds = new Map(graph.nodes.map(node => [node.id, [] as string[]]))
  for (const step of steps) for (const part of paths.get(step.id)!) holds.get(part)!.push(step.id)
  return new Map(steps.map(({ id }) => {
    const before = new Set<string>(), open = [...paths.get(id)!], by = { success: new Set<string>(), failure: new Set<string>(), always: new Set<string>() }, failures: string[][] = []
    for (const at of open) {
      const here = into.get(at) ?? [], failed = here.filter(([, , when]) => when === 'failure').map(([first]) => first)
      if (failed.length) failures.push(failed)
      for (const [first, , when] of here) { by[when].add(first); if (!before.has(first)) { before.add(first); open.push(first) } }
    }
    const inside = (parts: Set<string>) => new Set([...parts].flatMap(part => holds.get(part)!))
    return [id, { loops: paths.get(id)!.filter(part => loops.has(part)).join(), waits: inside(before), ends: new Map([['success', inside(by.success)], ['failure', inside(by.failure)]]), failures }]
  }))
}
/** What a change did, seen from outside: whether a wire went, a variable had to move, or a step starts at another time or after another outcome. */
function effects(before: Graph, after: Graph): string {
  // Only steps that are there before and after can start at another time, or be waited for as before.
  const was = starts(before), now = starts(after), both = (ids: Set<string>) => [...ids].filter(id => was.has(id) && now.has(id)).sort().join(), left = new Set(after.nodes.map(node => node.id))
  const differ = (a: Start, b: Start) => a.loops !== b.loops || both(a.waits) !== both(b.waits) || [...a.ends].some(([end, ids]) => both(ids) !== both(b.ends.get(end)!)) || a.failures.some(from => !from.some(id => left.has(id)))
  return [
    before.wires.some(wire => !after.wires.some(other => other.id === wire.id && other.from === wire.from && other.to === wire.to)) && 'wire',
    before.variables.some(variable => after.variables.find(other => other.id === variable.id)?.owner !== variable.owner) && 'variable',
    [...was].some(([id, one]) => { const other = now.get(id); return other && differ(one, other) }) && 'when'
  ].filter(Boolean).join()
}
const kinds = (plan: Planned) => ['wire', 'variable', 'when'].filter(kind => plan.warnings.some(warning => warning.kind === kind)).join()

/** Whether a question about deleting says what stays changed when the gap is closed, in a line that is shown. */
const saysStill = (plan: Planned) => linesOf(plan.warnings).some(line => line.startsWith('Also with the gap closed, '))

// --- Random edits ---

function freeze(graph: Graph): Graph { for (const list of [graph.nodes, graph.wires, graph.variables]) { for (const item of list) Object.freeze(item); Object.freeze(list) } return Object.freeze(graph) }

function randomEdits(steps: number, count: number, seed: number): void {
  let state = seed
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296 }, pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!
  const first = freeze(makeGraph({ steps, seed })), history = new GraphHistory(first), past = [JSON.stringify(first)], did: Record<string, number> = {}, wrong: string[] = []
  let refused = 0, warned = 0, deepest = 0
  const note = (what: string) => { did[what] = (did[what] ?? 0) + 1 }
  for (let at = 0; at < count && wrong.length < 5; at++) {
    const { graph, index } = history, node = () => pick(graph.nodes), boxes = graph.nodes.filter(item => item.kind === 'container')
    // Often some that stand together, as people select them.
    const several = (): string[] => { const one = node(), beside = index.children(one.parent); return random() < 0.3 ? [one, pick(beside), pick(beside)].map(item => item.id) : [one.id] }
    const what = random(), place = () => ({ x: Math.floor(random() * 1200) - 100, y: Math.floor(random() * 700) - 100 })
    let name: string, plan: Plan
    if (what < 0.55) {
      const ids = several(), parent = random() < 0.1 ? undefined : random() < 0.3 ? index.byId.get(ids[0]!)!.parent : pick(boxes)?.id
      name = `move ${ids} into ${parent}`
      plan = planMove(graph, { ids, parent, ...random() < 0.7 && { places: new Map(ids.map(id => [id, place()])) } })
      if (!isRefused(plan)) {
        const seen = effects(graph, plan.graph)
        if (seen !== kinds(plan)) wrong.push(`${name}: warns of ${kinds(plan) || 'nothing'}, and really changes ${seen || 'nothing'}`)
        if (plan.warnings.length && !plan.choices.length) wrong.push(`${name}: a warning without a choice`)
        for (const choice of plan.choices) if (choice.id === 'beside' && effects(graph, choice.graph).includes('when')) wrong.push(`${name}: beside it, a step starts at another time`)
        if (parent !== undefined && !plan.warnings.length) deepest = Math.max(deepest, index.depth(parent) + 1)
      }
    } else if (what < 0.65) { const ids = several(), [x, y] = pick([[16, 0], [-16, 0], [0, 16], [0, -16]] as const); name = `push ${ids}`; plan = planNudge(graph, ids, x, y); if (!isRefused(plan) && effects(graph, plan.graph)) wrong.push(`${name} changes ${effects(graph, plan.graph)}`) }
    else if (what < 0.85) { const from = node(), to = random() < 0.7 ? pick(index.children(from.parent)) : node(); name = `join ${from.id} to ${to.id}`; plan = planJoin(graph, from.id, to.id, from.kind === 'step' && from.outputs ? pick(from.outputs) : undefined) }
    else if (what < 0.9 && graph.wires.length) { const wire = pick(graph.wires).id; name = `cut ${wire}`; plan = planCut(graph, wire) }
    else if (graph.nodes.length > steps / 2) {
      const id = node()
      if (index.steps(id.id) > 12) continue
      name = `delete ${id.id}`; plan = planDelete(graph, [id.id])
      // The question is about what happens if the gap stays open.
      if (!isRefused(plan)) {
        const cut = plan.choices.find(choice => choice.id === 'anyway')?.graph ?? plan.graph, left = new Set(cut.nodes.map(item => item.id))
        const seen = [graph.wires.some(wire => wire.kind === 'rows' && !left.has(wire.from) && left.has(wire.to)) && 'wire', effects(graph, cut).includes('when') && 'when'].filter(Boolean).join()
        if (seen !== kinds(plan)) wrong.push(`${name}: warns of ${kinds(plan) || 'nothing'}, and really changes ${seen || 'nothing'}`)
        const close = plan.choices.find(choice => choice.id === 'join')
        if (close && effects(graph, close.graph).includes('when') !== (plan.choices[0] !== close && saysStill(plan))) wrong.push(`${name}: is wrong about what closing the gap leaves changed`)
      }
    }
    else continue
    let next: Choice | Planned
    if (isRefused(plan)) { refused++; if (!plan.refused) wrong.push(`${name}: refused without a reason`); if (!plan.offer) continue; next = plan.offer; note('offer') }
    else if (plan.warnings.length) { warned++; next = pick(plan.choices); note(`choice ${(next as Choice).id}`) } else next = plan
    note(name.split(' ')[0]!)
    if (next.graph === graph) continue
    const problems = problemsOf(next.graph, { emptyAllowed: true })
    if (problems.length) wrong.push(`${at}, ${name}, ${'id' in next ? next.id : 'no question'}: ${problems.slice(0, 3).join('; ')}`)
    // No container is larger or smaller than what is in it needs, up to its smallest size.
    const after = new GraphIndex(next.graph)
    for (const box of next.graph.nodes) if (box.kind === 'container') {
      const inside = after.children(box.id), width = Math.max(224, ...inside.map(item => item.x + item.width + 16)), height = Math.max(108, ...inside.map(item => item.y + item.height + 16))
      if (box.width !== width || box.height !== height) wrong.push(`${name}: ${box.id} is ${box.width} x ${box.height} and needs ${width} x ${height}`)
    }
    if (next.select.some(id => !after.byId.has(id))) wrong.push(`${name}: selects something that is gone`)
    history.apply(freeze(next.graph), [], next.select)
    past.push(JSON.stringify(next.graph))
  }
  const words = `${past.length - 1} changes (${Object.entries(did).map(([key, times]) => `${times} ${key}`).join(', ')}), ${refused} refused, ${warned} with a warning, up to ${deepest} deep`
  console.log(`${steps} steps, seed ${seed}: ${words}`)
  check(`${count} random edits of ${steps} steps keep every rule, and warn exactly when something changes (seed ${seed})`, !wrong.length && past.length > count / 4, wrong.join(' | ') || words)

  const last = past.length - 1
  let same = history.undos === last
  for (let at = last - 1; at >= 0; at--) { history.undo(); if (JSON.stringify(history.graph) !== past[at]) { same = false; break } }
  check(`undoing them one by one goes through every graph back to the first (${steps} steps, seed ${seed})`, same && history.undo() === undefined && JSON.stringify(history.graph) === JSON.stringify(makeGraph({ steps, seed })))
  for (let at = 1; at <= last && same; at++) { history.redo(); if (JSON.stringify(history.graph) !== past[at]) same = false }
  check(`redoing them ends at the last one (${steps} steps, seed ${seed})`, same && history.redo() === undefined && JSON.stringify(history.graph) === past[last])
}
for (const [steps, count, seed] of [[60, 1500, 3], [100, 1500, 4], [500, 300, 5]] as const) randomEdits(steps, count, seed)

// --- The three warnings, one at a time ---

const node = (id: string, kind: GraphNode['type'], parent: string | undefined, x: number, y: number, more = {}): GraphNode => ({ id, name: id, ...parent !== undefined && { parent }, x, y, ...kind === 'sequence' || kind === 'for-each' || kind === 'data-flow' ? { kind: 'container', type: kind, width: 720, height: 108 } : { kind: 'step', type: kind, detail: '', width: 192, height: 44 }, ...more } as GraphNode)
const order = (from: string, to: string, when: 'success' | 'failure' | 'always' = 'success'): GraphWire => ({ id: `${from}>${to}`, kind: 'order', from, to, when }), rows = (from: string, to: string, port?: string): GraphWire => ({ id: `${from}=>${to}`, kind: 'rows', from, to, ...port && { port } })
const small: Graph = freeze({
  name: 'small', variables: [{ id: 'number', name: 'number', owner: 'box' }],
  nodes: [
    node('a', 'query', undefined, 0, 0), node('b', 'query', undefined, 248, 0), node('c', 'query', undefined, 496, 0), node('alone', 'query', undefined, 744, 0),
    node('box', 'sequence', undefined, 0, 200), node('in-1', 'query', 'box', 16, 48), node('in-2', 'query', 'box', 264, 48, { uses: ['number'] }), node('in-3', 'query', 'box', 512, 48),
    node('other', 'sequence', undefined, 0, 500), node('other-1', 'query', 'other', 512, 48),
    node('loop', 'for-each', undefined, 0, 800), node('loop-1', 'query', 'loop', 512, 48),
    node('first', 'data-flow', undefined, 0, 1100), node('read', 'read', 'first', 16, 48), node('change', 'function', 'first', 264, 48), node('keep', 'stage', 'first', 512, 48),
    node('second', 'data-flow', undefined, 0, 1400), node('price', 'function', 'second', 16, 48), node('write', 'write', 'second', 512, 48)
  ],
  wires: [order('a', 'b'), order('b', 'c'), rows('read', 'change'), rows('change', 'keep'), rows('keep', 'price'), rows('price', 'write')]
})
check('the small graph follows the rules', !problemsOf(small).length, problemsOf(small).join('; '))
const move = (ids: string[], parent: string | undefined, graph = small) => { const plan = planMove(graph, { ids, parent }); return isRefused(plan) ? { refused: plan.refused, kinds: 'refused', plan: undefined } : { refused: '', kinds: kinds(plan), plan } }
const choice = (plan: Plan | undefined, id: Choice['id']) => plan && !isRefused(plan) ? plan.choices.find(item => item.id === id) : undefined
const wires = (graph: Graph | undefined) => graph?.wires.map(wire => wire.id) ?? []

// The variable: a step that reads it leaves its box, one that does not read it does the same.
const reader = move(['in-2'], 'other'), plain = move(['in-3'], 'other')
check('a step that would lose its variable is warned about, and one that uses none is not', reader.kinds === 'variable' && plain.kinds === '', `${reader.kinds}; ${plain.kinds}`)
check('the offered fix moves the variable out to where both see it', reader.plan?.choices[0]?.id === 'join' && !problemsOf(reader.plan.choices[0].graph).length && reader.plan.choices[0].graph.variables[0]!.owner === undefined)
check('no warning when the variable stays in sight', move(['in-2'], 'box').kinds === '' && move(['box'], 'other').kinds === '')

// The wire: b stands between two others and goes into a box that nothing waits for. The wires join the box instead.
const wired = move(['b'], 'other'), unwired = move(['alone'], 'other')
check('a move that would break a wire warns, and the same move without a wire does not', wired.kinds.includes('wire') && unwired.kinds === '', `${wired.kinds}; ${unwired.kinds}`)
check('its wires can join the edge of the container', wires(choice(wired.plan, 'anyway')?.graph).includes('a>other') && wires(choice(wired.plan, 'anyway')?.graph).includes('other>c'), wires(choice(wired.plan, 'anyway')?.graph).join())
check('or go', !wires(choice(wired.plan, 'cut')?.graph).some(id => /^(a|b|other)>/.test(id)))
const onlyWire = freeze({ ...small, nodes: small.nodes.filter(item => item.id !== 'other-1') })
const alone = move(['b'], 'other', onlyWire)
check('a move that breaks wires but changes no start warns only about the wires', alone.kinds === 'wire' && alone.plan?.choices[0]?.id === 'join', alone.kinds)

// When it runs: into a loop, out of it, and into a box that waits for something.
const loop = move(['alone'], 'loop')
check('a step that comes into a loop is warned about, and one that comes into a plain box is not', loop.kinds === 'when' && move(['alone'], 'box').kinds === '', loop.kinds)
check('the offered fix puts it beside the loop', loop.plan?.choices[0]?.id === 'beside' && loop.plan.choices[0].graph.nodes.find(item => item.id === 'alone')!.parent === undefined && effects(small, loop.plan.choices[0].graph) === '')
check('out of a loop warns too, and offers to leave it', move(['loop-1'], undefined).kinds === 'when' && move(['loop-1'], undefined).plan?.choices[0]?.id === 'leave')
const waiting = freeze({ ...small, wires: [...small.wires, order('c', 'other')] })
check('a box that waits for something changes when the step starts', move(['alone'], 'other', waiting).kinds === 'when' && move(['alone'], 'box', waiting).kinds === '')

// In a Data Flow all steps run at the same time, so a row wire inside one is no reason to wait.
const apart = move(['keep'], undefined), source = move(['read'], undefined), lost = planDelete(small, ['change'])
check('a Stage that leaves its Data Flow then waits for it, and the question says so and offers to leave it', apart.kinds === 'wire,when' && apart.plan?.choices[0]?.id === 'leave' && apart.plan.warnings.some(warning => warning.kind === 'when' && /"keep" then also waits for "read" and "change"/.test(warning.text)), apart.plan?.warnings.map(warning => warning.text).join(' '))
check('so do the steps that a step leaves behind when it takes their rows with it', source.kinds === 'wire,when', source.kinds)
const loose = freeze({ ...small, wires: small.wires.filter(wire => !['read=>change', 'keep=>price'].includes(wire.id)) })
check('a step for rows that nothing waits for gets a Data Flow of its own without a question', move(['read'], undefined, loose).kinds === '', move(['read'], undefined, loose).kinds)
check('deleting a step in a Data Flow says who gets no more rows, and nothing about when a step starts', !isRefused(lost) && kinds(lost) === 'wire' && lost.choices[0]?.id === 'join', isRefused(lost) ? lost.refused : lost.warnings.map(warning => warning.text).join(' '))
const feeding = planDelete(small, ['keep'])
check('deleting the Stage that another Data Flow waits for does say so', !isRefused(feeding) && kinds(feeding) === 'wire,when', isRefused(feeding) ? feeding.refused : kinds(feeding))

// A wire that joins the edge of a container instead still means the same: after a failure stays after a failure.
for (const when of ['failure', 'always'] as const) {
  const kept = choice(move(['b'], 'other', freeze({ ...small, wires: [order('a', 'b', when), order('b', 'c', when)] })).plan, 'anyway')?.graph.wires.filter(wire => wire.kind === 'order') ?? []
  check(`a wire for "${when}" is still one after it was joined to the edge`, kept.length === 2 && kept.every(wire => wire.kind === 'order' && wire.when === when), JSON.stringify(kept))
}

// What must have happened before a step starts counts too: a success, a failure, or only the end.
const after = (list: GraphWire[], more: Partial<Graph> = {}) => freeze({ ...small, ...more, wires: list }), texts = (plan: Plan | undefined) => !plan || isRefused(plan) ? '' : plan.warnings.map(warning => warning.text).join(' ')
const deleted = (ids: string[], graph: Graph) => { const plan = planDelete(graph, ids); return isRefused(plan) ? undefined : plan }
const mail = deleted(['a'], after([order('a', 'b', 'failure')]))
check('deleting what a step ran after a failure of says that it then always runs, and offers to keep it', !!mail && kinds(mail) === 'when' && texts(mail) === '"b" no longer runs only after a failure of "a".' && mail.choices[0]?.id === 'leave', texts(mail))
const first = deleted(['a'], after([order('a', 'b')])), either = deleted(['a'], after([order('a', 'b', 'always')]))
check('deleting the first step asks nothing if the next one ran after its success or either way', !!first && !first.warnings.length && !!either && !either.warnings.length, texts(first) + texts(either))
const branch = deleted(['b'], after([order('a', 'b'), order('b', 'c'), order('b', 'alone', 'failure')]))
check('closing a gap that leaves a step without its failure says so, and keeping it comes first', !!branch && branch.choices[0]?.id === 'leave' && linesOf(branch.warnings).includes('Also with the gap closed, "alone" no longer runs only after a failure of "b".') && !texts(branch).includes('closed, "c"') && wires(choice(branch, 'join')?.graph).join() === 'a>c', texts(branch))
const chosen = deleted(['b'], after([order('a', 'b', 'failure'), order('b', 'c')]))
check('so does a gap behind a failure, which is not closed as if it were a success', !!chosen && texts(chosen) === '"c" no longer runs only after a failure of "a".' && !choice(chosen, 'join'), texts(chosen))
const enough = after([order('a', 'c', 'failure'), order('b', 'c', 'failure')])
check('one of two failures is enough, so only deleting both asks', !deleted(['a'], enough)?.warnings.length && kinds(deleted(['a', 'b'], enough)!) === 'when', texts(deleted(['a'], enough)))
const mixed = deleted(['b'], after([order('a', 'b'), order('b', 'c'), order('a', 'c', 'always')]))
check('a step that then runs either way is warned about too', !!mixed && texts(mixed).includes('"c" no longer runs only after a success of "a"'), texts(mixed))
const turnedFrom = after([order('a', 'b', 'failure'), order('a', 'box')])
const turned = (one: 'success' | 'failure' | 'always', other: 'success' | 'failure' | 'always') => move(['b'], 'box', after([order('a', 'b', one), order('a', 'box', other)]))
check('a step that comes from a failure into a container behind a success is warned about, and the first answer changes nothing', turned('failure', 'success').kinds === 'wire,when' && /"b" no longer runs only after a failure of "a"\. "b" then runs only after a success of "a"\./.test(texts(turned('failure', 'success').plan)) && effects(turnedFrom, turned('failure', 'success').plan!.choices[0]!.graph) === '', texts(turned('failure', 'success').plan))
check('so are the other ways round, and the same outcome is not', turned('success', 'failure').kinds === 'wire,when' && turned('always', 'success').kinds === 'wire,when' && turned('success', 'always').kinds === 'wire,when' && (['success', 'failure', 'always'] as const).every(when => turned(when, when).kinds === 'wire'), (['success', 'failure', 'always'] as const).map(when => turned(when, when).kinds).join('; '))
{
  // The step of the made graph that a review found: another one ran only after its failure.
  const graph = makeGraph(), index = new GraphIndex(graph), plan = planDelete(graph, ['merge-stock-counts'], index)
  check('the question about "Merge stock counts" names the step that then always runs', !isRefused(plan) && plan.choices[0]?.id === 'leave' && linesOf(plan.warnings).some(line => /^Also with the gap closed, "Compare stock counts" no longer runs only after a failure of "Merge stock counts"\.$/.test(line)), isRefused(plan) ? plan.refused : linesOf(plan.warnings).join(' '))
  let offers = 0, still = 0
  const hidden: string[] = []
  for (const step of graph.nodes) if (step.kind === 'step') {
    const plan = planDelete(graph, [step.id], index), close = choice(plan, 'join')
    if (isRefused(plan)) continue
    const cut = choice(plan, 'anyway')?.graph ?? plan.graph
    if (effects(graph, cut).includes('when') !== kinds(plan).includes('when')) hidden.push(`${step.id}: ${kinds(plan)}`)
    if (!close) continue
    offers++
    const changed = effects(graph, close.graph).includes('when')
    if (changed) still++
    if (changed !== (saysStill(plan) && plan.choices[0]!.id === 'leave')) hidden.push(step.id)
  }
  console.log(`500 steps, deleting one: ${offers} offer to close the gap, ${still} say that a step still loses its failure`)
  check('no deletion of one step hides what closing the gap leaves changed', offers > 200 && still > 0 && !hidden.length, hidden.slice(0, 5).join('; '))
}

// A question has few lines, but one of every kind that applies.
{
  const graph = makeGraph(), index = new GraphIndex(graph), said = planMove(graph, { ids: ['merge-stock-counts'], parent: 'stock-moves' }, index)
  const all = isRefused(said) ? [] : said.warnings, lines = linesOf(all), shows = (list: readonly string[], of = all) => ['wire', 'variable', 'when'].filter(kind => of.some(warning => warning.kind === kind && list.includes(warning.text))).join()
  check('a question with too many lines still shows a wire, the variable and a start', all.length > 6 && lines.length === 6 && shows(lines) === 'wire,variable,when' && / more about when steps start\.$/.test(lines.at(-1)!), lines.join(' '))
  // What people do all day: one step into a container beside it, or out to the one around.
  let moves = 0, asked = 0, about = 0
  const hiding: string[] = []
  for (const step of graph.nodes) if (step.kind === 'step') for (const target of [...index.children(step.parent).filter(item => item.kind === 'container').map(item => item.id), ...step.parent === undefined ? [] : [index.byId.get(step.parent)!.parent]]) {
    const plan = planMove(graph, { ids: [step.id], parent: target }, index)
    if (isRefused(plan)) continue
    moves++
    if (!plan.warnings.length) continue
    asked++
    if (kinds(plan).includes('when')) about++
    const list = linesOf(plan.warnings)
    if (shows(list, plan.warnings) !== kinds(plan) || list.length > 6) hiding.push(`${step.id} into ${target}`)
  }
  console.log(`500 steps, one step into a container beside it or out of its own: ${moves} moves, ${asked} ask, ${about} because a step starts at another time`)
  check('no question of such a move hides a kind of warning', moves > 500 && !hiding.length, hiding.slice(0, 5).join('; '))
}

// Rows: out of a Data Flow a step gets one of its own, and rows cross only through a Stage.
const out = move(['change'], 'box'), made = choice(out.plan, 'anyway')?.graph ?? choice(out.plan, 'join')?.graph
const flow = made?.nodes.find(item => item.id === made.nodes.find(other => other.id === 'change')!.parent)
check('a row step outside a Data Flow gets one of its own', flow?.type === 'data-flow' && flow.parent === 'box')
check('its rows come through a Stage, and the gap that it leaves is closed', !!made && made.nodes.some(item => item.name === 'Keep the rows of read') && wires(made).includes('read=>keep') && !problemsOf(made).length, wires(made).join())
check('a plain step or a loop never goes into a Data Flow, and nothing goes into itself', [move(['a'], 'first'), move(['loop'], 'first'), move(['box'], 'box')].every(item => item.refused.length > 20), move(['a'], 'first').refused)

// Wires that make no sense, each with its reason.
const refusals: Record<string, [string, string, string, string?]> = {
  'to itself': ['a', 'a', 'itself'], 'backwards': ['c', 'a', 'circle'], 'twice': ['a', 'b', 'already'], 'from a box into itself': ['box', 'in-1', 'is in'],
  'across an edge': ['a', 'in-1', 'edge', 'a>box'], 'across two edges': ['in-1', 'other-1', 'edge', 'box>other'], 'rows without a Stage': ['read', 'write', 'gets its rows'],
  'rows from a step that gives none': ['write', 'change', 'gives no rows'], 'rows into a step that takes none': ['change', 'read', 'takes no rows'], 'a Stage in its own Data Flow': ['keep', 'change', 'same one']
}
for (const [name, [from, to, words, offer]] of Object.entries(refusals)) {
  const plan = planJoin(small, from, to), said = isRefused(plan) ? plan.refused : 'nothing', offered = isRefused(plan) ? wires(plan.offer?.graph).filter(id => !wires(small).includes(id)).join() : ''
  check(`a wire ${name} is refused with its reason`, said.includes(words) && offered === (offer ?? ''), `${said} ${offered}`)
}
const free = freeze({ ...small, wires: small.wires.filter(wire => wire.id !== 'keep=>price') })
const across = planJoin(free, 'keep', 'price'), needs = planJoin(free, 'change', 'price')
check('a wire from a Stage goes over two edges', !isRefused(across) && wires(across.graph).includes('keep=>price') && !problemsOf(across.graph).length)
check('from another step it offers the Stage', isRefused(needs) && !!needs.offer && !problemsOf(needs.offer.graph).length && needs.offer.graph.nodes.length === small.nodes.length + 1)

const middle = planDelete(small, ['b']), end = planDelete(small, ['c'])
check('deleting a step in the middle offers to close the gap, and at the end asks nothing', !isRefused(middle) && middle.choices[0]?.id === 'join' && wires(middle.choices[0].graph).includes('a>c') && !isRefused(end) && !end.warnings.length)
const held = new GraphHistory(small)
for (const merge of ['one', 'one', 'two']) { const plan = planNudge(held.graph, ['a'], 0, 16); if (!isRefused(plan)) held.apply(plan.graph, ['a'], ['a'], merge) }
check('a key that is held down is one change to undo', held.undos === 2 && (held.undo(), held.graph.nodes[0]!.y === 32) && (held.undo(), JSON.stringify(held.graph) === JSON.stringify(small)))

for (const { name, passed, detail } of cases) if (!passed) console.log(`FAILED ${name}: ${detail ?? ''}`)
writeFileSync(process.env.VARIA_PROOF_CASES!, JSON.stringify(cases))
