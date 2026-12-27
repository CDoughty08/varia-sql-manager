// The page: a path, zoom buttons and the canvas. ?steps=500 says how big the made-up graph is.
import { Editing } from './editing.ts'
import { GraphCanvas } from './GraphCanvas.ts'
import { makeGraph } from './make-graph.ts'
import { isDataFlow, stepTypes, type GraphNode } from './model.ts'
import { allStepsAreDrawn, sameInBoth, wrongShapes, wrongWires } from './look.ts'
import { frames, idle, measure, timeEdits, type PathName } from './timing.ts'
import { inputOf, outputsOf } from './scene.ts'
import { walk } from './walk.ts'

const start = performance.now()
const steps = Number(new URLSearchParams(location.search).get('steps') ?? 500)
const root = document.querySelector('main')!, path = document.querySelector('nav')!, level = document.querySelector('output')!, said = document.querySelector<HTMLElement>('#said')!, here = document.querySelector('#here')!
const buttons = { undo: document.querySelector<HTMLButtonElement>('[data-edit=undo]')!, redo: document.querySelector<HTMLButtonElement>('[data-edit=redo]')!, remove: document.querySelector<HTMLButtonElement>('[data-edit=remove]')! }
let pathOf: string | undefined | null = null, pathIn: unknown, hereIs: string | undefined, canvas: GraphCanvas

const editing: Editing = new Editing({ root, graph: makeGraph({ steps }), path, canvas: () => canvas, say: text => { said.textContent = text; said.hidden = !text } })

canvas = new GraphCanvas({
  root, index: editing.history.index,
  changed: () => {
    // While the camera moves this runs in every frame, so it touches the page only if something differs.
    const zoom = `${Math.round(canvas.view.scale * 100)}%`
    if (level.textContent !== zoom) level.textContent = zoom
    const at = canvas.shownRoot, { index } = editing.history
    if (at !== pathOf || index !== pathIn) { pathOf = at; pathIn = index; showPath(at) }
    const { selected, selection, selectedWire } = canvas, now = selectedWire ?? selection.join()
    if (now !== hereIs) { hereIs = now; here.textContent = selected === undefined ? '' : describe(index.byId.get(selected)!) }
    // Also a button that the mouse needs only sometimes stays where it is, so that nothing moves.
    const { undos, redos } = editing.history
    for (const [button, on] of [[buttons.undo, undos > 0], [buttons.redo, redos > 0], [buttons.remove, selected !== undefined]] as const) if (button.disabled === on) button.disabled = !on
  },
  failed: () => { root.textContent = 'The canvas could not start. This computer gives the page no WebGL.'; document.documentElement.dataset.state = 'failed' }
})

/** What a person who hears the page needs to know about the place where the keys are. */
function describe(node: GraphNode): string {
  const { index } = editing.history, around = index.path(node.id).at(-1), { selectedWire, selection } = canvas, wire = index.graph.wires.find(item => item.id === selectedWire)
  if (wire) return `Wire from ${index.byId.get(wire.from)!.name} to ${index.byId.get(wire.to)!.name}`
  const what = node.kind === 'step' ? stepTypes[node.type].name : `${isDataFlow(node) ? 'Data Flow' : 'container'}, ${index.steps(node.id)} steps`
  return `${node.name}, ${what}, in ${around?.name ?? index.graph.name}${selection.length > 1 ? `, ${selection.length} selected` : ''}`
}

function showPath(id: string | undefined): void {
  const { index } = editing.history
  // A step that is dropped on a part of the path goes there.
  const part = (name: string, container: string, go?: () => void) => {
    const element = document.createElement(go ? 'button' : 'span')
    element.textContent = name
    element.dataset.container = container
    if (go) element.addEventListener('click', () => { go(); root.focus() })
    return element
  }
  if (id === undefined) { path.replaceChildren(part(index.graph.name, '')); return }
  path.replaceChildren(part(index.graph.name, '', () => canvas.open(undefined)), ...index.path(id).map(node => part(node.name, node.id)), part(index.byId.get(id)!.name, id))
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-zoom]')) button.addEventListener('click', () => { canvas.zoomAt(canvas.size.width / 2, canvas.size.height / 2, Number(button.dataset.zoom)) })
document.querySelector('[data-fit]')!.addEventListener('click', () => { canvas.fit() })
buttons.undo.addEventListener('click', () => { editing.undo(); root.focus() })
buttons.redo.addEventListener('click', () => { editing.redo(); root.focus() })
buttons.remove.addEventListener('click', () => { root.focus(); void editing.remove() })
root.focus()
// The window tells its Electron side, because a page that is covered gets no more frames and would wait forever.
document.addEventListener('visibilitychange', () => { console.info(`visibility: ${document.visibilityState}`) })

/** Ready with the first picture. Texts may still follow. `opened` is the time that took from the start of the page's code. */
const opened = (async () => {
  while (!canvas.ready || !canvas.stats.draws) { if (document.documentElement.dataset.state === 'failed') throw new Error('No WebGL.'); await idle(1) }
  return performance.now() - start
})()

/** Which graphics card draws, and how big the canvas is. */
function graphics() {
  const gl = document.createElement('canvas').getContext('webgl2'), info = gl?.getExtension('WEBGL_debug_renderer_info')
  return { graphics: info ? String(gl!.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'unknown', ...canvas.size, pixelRatio: devicePixelRatio }
}

const proof = {
  canvas, editing, walk, outputsOf, inputOf, opened, get index() { return editing.history.index },
  measure: (path: PathName, seconds: number, hold?: number) => measure(canvas, editing, path, seconds, hold), timeEdits: (times: number) => timeEdits(canvas, editing, times), idle, frames, graphics, allStepsAreDrawn: () => allStepsAreDrawn(canvas, editing.history.index), wrongWires: () => wrongWires(canvas), wrongShapes: () => wrongShapes(canvas), sameInBoth: (id: string) => sameInBoth(canvas, editing.history.index, id)
}
declare global { interface Window { proof: typeof proof } }
window.proof = proof
