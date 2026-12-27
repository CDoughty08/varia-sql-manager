// The page: a path, zoom buttons and the canvas. ?steps=500 says how big the made-up graph is.
import { GraphCanvas } from './GraphCanvas.ts'
import { makeGraph } from './make-graph.ts'
import { GraphIndex } from './model.ts'
import { allStepsAreDrawn, sameInBoth, wrongShapes, wrongWires } from './look.ts'
import { frames, idle, measure } from './timing.ts'

const start = performance.now()
const steps = Number(new URLSearchParams(location.search).get('steps') ?? 500)
const index = new GraphIndex(makeGraph({ steps }))
const root = document.querySelector('main')!, path = document.querySelector('nav')!, level = document.querySelector('output')!
let pathOf: string | undefined | null = null

const canvas = new GraphCanvas({
  root, index,
  changed: () => {
    // While the camera moves this runs in every frame, so it touches the page only if something differs.
    const zoom = `${Math.round(canvas.view.scale * 100)}%`
    if (level.textContent !== zoom) level.textContent = zoom
    const at = canvas.shownRoot
    if (at !== pathOf) { pathOf = at; showPath(at) }
  },
  failed: () => { root.textContent = 'The canvas could not start. This computer gives the page no WebGL.'; document.documentElement.dataset.state = 'failed' }
})

function showPath(id: string | undefined): void {
  const part = (name: string, go?: () => void) => {
    const element = document.createElement(go ? 'button' : 'span')
    element.textContent = name
    if (go) element.addEventListener('click', () => { go(); root.focus() })
    return element
  }
  if (id === undefined) { path.replaceChildren(part(index.graph.name)); return }
  path.replaceChildren(part(index.graph.name, () => canvas.open(undefined)), ...index.path(id).map(node => part(node.name)), part(index.byId.get(id)!.name))
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-zoom]')) button.addEventListener('click', () => { canvas.zoomAt(canvas.size.width / 2, canvas.size.height / 2, Number(button.dataset.zoom)) })
document.querySelector('[data-fit]')!.addEventListener('click', () => { canvas.fit() })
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

const proof = { canvas, index, opened, measure, idle, frames, graphics, allStepsAreDrawn: () => allStepsAreDrawn(canvas, index), wrongWires: () => wrongWires(canvas), wrongShapes: () => wrongShapes(canvas), sameInBoth: (id: string) => sameInBoth(canvas, index, id) }
declare global { interface Window { proof: typeof proof } }
window.proof = proof
