// The page: the canvas, the panel with the fields, the problems and the C#. It starts with an empty Function.
import { Editing } from './editing.ts'
import { additions, isRefusedPlan } from './edit.ts'
import { FunctionCanvas, wireColor } from './FunctionCanvas.ts'
import { emptyFunction, kinds, type FunctionNode } from './model.ts'
import { Panel } from './panel.ts'
import { isValue, pinsOf } from './scene.ts'
import { walk } from '../canvas/walk.ts'
import { writeFunction, type Written } from './write.ts'

const root = document.querySelector('main')!, path = document.querySelector('nav')!, level = document.querySelector('output')!, said = document.querySelector<HTMLElement>('#said')!, here = document.querySelector('#here')!, problems = document.querySelector('#problems')!, code = document.querySelector('#code')!
const button = (name: string) => document.querySelector<HTMLButtonElement>(`[data-edit=${name}]`)!, buttons = { add: button('add'), undo: button('undo'), redo: button('redo'), remove: button('remove') }
let canvas: FunctionCanvas, written: Written = { problems: [], places: [] }, writtenOf: unknown, drawnOf: unknown, shownAs: string | undefined

/** The C# of the Function as it is now, or what is wrong with it. */
const now = (): Written => { const { index } = editing.history; if (writtenOf !== index.graph) { writtenOf = index.graph; written = writeFunction(index) } return written }
const say = (text: string) => { said.textContent = text; said.hidden = !text }
const editing: Editing = new Editing({ root, graph: emptyFunction('new-function'), path, canvas: () => canvas, say, problems: () => now().problems, fields: () => { panel.focus() } })
const panel = new Panel({
  root: document.querySelector('#fields')!, index: () => editing.history.index, selected: () => canvas.selected, back: () => { root.focus() },
  take: plan => { if (isRefusedPlan(plan)) say(plan.refused); else { say(''); void editing.take(plan) } },
  rename: name => { const { graph } = editing.history; if (name !== graph.name) void editing.take({ graph: { ...graph, name }, select: [], warnings: [], choices: [] }) }
})

canvas = new FunctionCanvas({
  root, index: editing.history.index, problems: now().problems,
  changed: () => {
    const zoom = `${Math.round(canvas.view.scale * 100)}%`
    if (level.textContent !== zoom) level.textContent = zoom
    const { index, undos, redos } = editing.history, { selected, selection, selectedWire, shownRoot } = canvas, result = now()
    for (const [item, on] of [[buttons.undo, undos > 0], [buttons.redo, redos > 0], [buttons.remove, selected !== undefined]] as const) if (item.disabled === on) item.disabled = !on
    // The camera calls this in every frame, and then nothing here is different.
    const state = `${undos} ${redos} ${selection.join()} ${selectedWire} ${shownRoot}`
    if (state === shownAs && writtenOf === drawnOf) return
    shownAs = state; drawnOf = writtenOf
    here.textContent = selected === undefined ? '' : describe(index.byId.get(selected)!)
    showPath(shownRoot); showProblems(result); showCode(result, selected); panel.show()
  },
  failed: () => { root.textContent = 'The canvas could not start. This computer gives the page no WebGL.'; document.documentElement.dataset.state = 'failed' }
})

/** What a person who hears the page needs to know about the place where the keys are. */
function describe(node: FunctionNode): string {
  const { index } = editing.history, { selectedWire, selection } = canvas, wire = canvas.current.wires.find(item => item.wire.id === selectedWire)?.wire
  if (wire) return `${isValue(wire) ? 'Wire for a value' : 'White wire'} from ${index.byId.get(wire.from)!.name} to ${index.byId.get(wire.to)!.name}${isValue(wire) ? `, ${wire.input}` : ''}`
  const wrong = now().problems.filter(problem => problem.node === node.id).map(problem => problem.text)
  return [node.name, kinds[node.what].name, `in ${index.path(node.id).at(-1)?.name ?? index.graph.name}`, ...selection.length > 1 ? [`${selection.length} selected`] : [], ...wrong].join(', ')
}
function showPath(id: string | undefined): void {
  const { index } = editing.history
  const part = (name: string, container: string, go?: () => void) => {
    const element = document.createElement(go ? 'button' : 'span')
    element.textContent = name; element.dataset.container = container
    if (go) element.addEventListener('click', () => { go(); root.focus() })
    return element
  }
  path.replaceChildren(...id === undefined ? [part(index.graph.name, '')] : [part(index.graph.name, '', () => canvas.open(undefined)), ...index.path(id).map(node => part(node.name, node.id)), part(index.byId.get(id)!.name, id)])
}
function showProblems({ problems: list }: Written): void {
  const { index } = editing.history
  problems.replaceChildren(...(list.length ? list : [undefined]).map(problem => {
    const line = document.createElement('li')
    if (!problem) { line.textContent = 'None'; return line }
    const go = document.createElement('button'), node = problem.node === undefined ? undefined : index.byId.get(problem.node)
    go.textContent = `${node?.name ?? index.graph.name}: ${problem.text}`
    go.addEventListener('click', () => { if (node && !canvas.current.byId.has(node.id)) canvas.open(undefined); canvas.select(node?.id); if (node) canvas.reveal(node.id); root.focus() })
    line.append(go)
    return line
  }))
}
/** Each line of the C# leads to its node, and the lines of the selected node stand out. */
function showCode({ code: text, places }: Written, selected: string | undefined): void {
  code.replaceChildren(...(text ?? '// There is no C# until the problems are gone.').trimEnd().split('\n').map((line, at) => {
    const span = document.createElement('span'), node = places.find(place => place.line === at + 1)?.node
    span.textContent = line
    if (node !== undefined) { span.dataset.node = node; span.classList.toggle('now', node === selected); span.addEventListener('click', () => { if (!canvas.current.byId.has(node)) canvas.open(undefined); canvas.select(node); canvas.reveal(node) }) }
    return span
  }))
}

for (const item of document.querySelectorAll<HTMLButtonElement>('[data-zoom]')) item.addEventListener('click', () => { canvas.zoomAt(canvas.size.width / 2, canvas.size.height / 2, Number(item.dataset.zoom)) })
document.querySelector('[data-fit]')!.addEventListener('click', () => { canvas.fit() })
buttons.add.addEventListener('click', () => { void editing.add(canvas.shownRoot) })
buttons.undo.addEventListener('click', () => { editing.undo(); root.focus() })
buttons.redo.addEventListener('click', () => { editing.redo(); root.focus() })
buttons.remove.addEventListener('click', () => { root.focus(); void editing.remove() })
root.focus()
// The window tells its Electron side, because a page that is covered gets no more frames and would wait forever.
document.addEventListener('visibilitychange', () => { console.info(`visibility: ${document.visibilityState}`) })

const frame = () => new Promise(requestAnimationFrame)
/** Ready with the first picture. */
const opened = (async () => { while (!canvas.ready || !canvas.stats.draws) { if (document.documentElement.dataset.state === 'failed') throw new Error('No WebGL.'); await frame() } })()

/** Looks at the picture itself: the head and the name of every node, and the colour in the middle of the longest line of every wire. */
async function wrongPicture(): Promise<string[]> {
  const wrong: string[] = [], { nodes, wires } = canvas.current, rgb = (hex: string) => [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16))
  const go = async (x: number, y: number) => { const { width, height } = canvas.size; canvas.setCamera({ scale: 1, x: Math.round(width / 2 - x), y: Math.round(height / 2 - y) }); for (let still = 0; still < 14; still++) await frame() }
  const at = (x: number, y: number, width: number, height: number) => canvas.pixels({ x: x + canvas.view.x, y: y + canvas.view.y, width, height }).data
  for (const { node, x, y } of nodes) {
    await go(x + 80, y + 16)
    const head = at(x + 34, y + 8, 60, 16)
    let letters = 0
    for (let place = 0; place < head.length; place += 4) if (head[place]! > 170 && head[place + 1]! > 170) letters++
    if (letters < 20) wrong.push(`${node.id} has no name`)
  }
  for (const item of wires) {
    const longest = item.points.slice(1).map((point, place) => [item.points[place]!, point] as const).reduce((a, b) => Math.hypot(b[1].x - b[0].x, b[1].y - b[0].y) > Math.hypot(a[1].x - a[0].x, a[1].y - a[0].y) ? b : a), color = rgb(wireColor(item))
    const x = (longest[0].x + longest[1].x) / 2, y = (longest[0].y + longest[1].y) / 2
    await go(x, y)
    const near = at(x - 2, y - 2, 4, 4)
    if (![...Array(near.length / 4).keys()].some(place => color.every((value, part) => Math.abs(near[place * 4 + part]! - value) < 14))) wrong.push(`${item.wire.id} is not there in its colour`)
  }
  return wrong
}

const proof = { canvas, editing, walk, additions, opened, now, wrongPicture, get index() { return editing.history.index }, pins: (id: string) => pinsOf(editing.history.index, canvas.current.byId.get(id)!) }
declare global { interface Window { proof: typeof proof } }
window.proof = proof
