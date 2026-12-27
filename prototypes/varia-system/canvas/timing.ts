// Moves the camera or a step along a fixed path and writes down when the browser made each frame.
import type { Camera, Rect } from '../../../src/renderer/src/plans/geometry.ts'
import type { GraphCanvas } from './GraphCanvas.ts'
import type { Editing } from './editing.ts'
import { isRefused, planNudge } from './edit.ts'
import { GraphIndex } from './model.ts'

export const frame = () => new Promise<number>(done => { requestAnimationFrame(done) })
export async function idle(frames: number): Promise<void> { for (let at = 0; at < frames; at++) await frame() }

/** The times of so many frames in which the page does nothing. */
export async function frames(count: number): Promise<number[]> { const times: number[] = []; while (times.length < count) times.push(await frame()); return times }

export type PathName = 'pan' | 'pan from afar' | 'zoom' | Drag | Emptied | Control
/** A step in the hand: over a view that stands still, or while the view pans below it. */
export type Drag = 'drag' | 'drag and pan'
export const isDrag = (path: PathName): path is Drag => path.startsWith('drag')
/** The same as the pan, but the card gets nothing to draw except an empty picture of the same size. */
export type Emptied = 'pan with nothing drawn'
/** The two runs without a drawing: the graph stays on the page and is not drawn again, or its canvas is taken off the page. */
export type Control = 'a square over the still graph' | 'a square without the canvas'
export const isControl = (path: PathName): path is Control => path.startsWith('a square')
export interface Measured {
  /** The time of each frame in ms, as the browser gives it to the page. */
  readonly times: number[]
  /** How long the processor worked on the canvas in each frame that drew it, in ms. */
  readonly work: number[]
  /** How many texts were still missing on the screen in each frame that drew the canvas. */
  readonly waiting: number[]
  readonly draws: number
  /** How long the graphics card drew, in ms, for each picture that it told about. */
  readonly card: number[]
  /** In how many frames the camera, or the step in the hand, stood where it was in the frame before. */
  readonly still: number
  /** How many canvases were on the page. */
  readonly canvases: number
}

/** Goes there and back over the whole length: 0 at the start, 1 in the middle, 0 at the end, always at the same speed. */
const there = (part: number, times = 1) => { const at = (part * times) % 1; return at < 0.5 ? at * 2 : 2 - at * 2 }

/** Where the camera is after a part (0 to 1) of the time. */
export function cameraAt(path: PathName, part: number, bounds: Rect, width: number, height: number): Camera {
  if (path === 'zoom') {
    // Two times from the whole graph to 200 % and back, towards two different places.
    const whole = Math.min(1, (width - 48) / bounds.width, (height - 48) / bounds.height), scale = whole * (2 / whole) ** there(part, 2)
    const at = part < 0.5 ? 0.3 : 0.7, x = bounds.x + bounds.width * at, y = bounds.y + bounds.height * at, move = (scale - whole) / (2 - whole)
    // The place moves from where Fit shows it to the middle of the view.
    const fitX = (width - bounds.width * whole) / 2 + (x - bounds.x) * whole, fitY = (height - bounds.height * whole) / 2 + (y - bounds.y) * whole
    return { scale, x: fitX + (width / 2 - fitX) * move - x * scale, y: fitY + (height / 2 - fitY) * move - y * scale }
  }
  // A pan crosses the graph four times from side to side while it goes from the top to the bottom.
  const scale = path === 'pan from afar' ? 0.45 : 1
  const x = bounds.x + bounds.width * there(part, 2), y = bounds.y + bounds.height * part
  return { scale, x: width / 2 - x * scale, y: height / 2 - y * scale }
}

/** Where the hand is after a part of the time: four times from side to side, and down and up again, so it passes over many containers. */
export const handAt = (part: number, width: number, height: number) => ({ x: width * (0.1 + 0.8 * there(part, 4)), y: height * (0.1 + 0.8 * there(part, 1)) })

/** `hold` keeps the page busy for so many ms in one frame in the middle, to see that the script notices a dropped frame. */
export async function measure(canvas: GraphCanvas, editing: Editing, path: PathName, seconds: number, hold = 0): Promise<Measured> {
  const { bounds } = canvas.current, { width, height } = canvas.size
  // In a control only a small square moves. Without the canvas this shows what the computer does by itself.
  if (path === 'a square without the canvas') canvas.remove()
  if (path === 'pan with nothing drawn') canvas.clear()
  const drag = isDrag(path)
  const square = isControl(path) ? document.body.appendChild(document.createElement('div')) : undefined
  square?.setAttribute('style', 'position: fixed; top: 60px; left: 0; width: 40px; height: 40px; background: #8f9cff')
  const go = (part: number) => {
    if (square) { square.style.transform = `translateX(${Math.round(part * (width - 40))}px)`; return }
    if (path !== 'drag') canvas.setCamera(cameraAt(path, part, bounds, width, height))
    if (drag) editing.dragTo(handAt(part, width, height))
  }
  if (drag) {
    // The first step, in the upper left of the graph at 100 %, where some hundred others are in the view of a wide screen.
    const step = canvas.current.nodes.find(item => item.node.kind === 'step' && item.depth > 2)!, hand = handAt(0, width, height)
    canvas.setCamera({ scale: 1, x: hand.x - step.x - 24, y: hand.y - step.y - 12 })
    editing.press(hand)
    editing.dragTo({ x: hand.x + 20, y: hand.y })
  }
  go(0)
  // Until the texts of the first place are there and the exact size of all texts is set.
  await idle(60)
  const times: number[] = [], work: number[] = [], waiting: number[] = [], drawsBefore = canvas.stats.draws
  const card = square ? undefined : canvas.timeCard(), place = () => { const { x, y, scale } = canvas.view, { carried } = canvas; return `${x} ${y} ${scale} ${carried.x} ${carried.y}` }
  let still = 0, last = place()
  const start = await frame()
  performance.mark('proof-start')
  for (let now = start; now - start < seconds * 1000;) {
    go((now - start) / (seconds * 1000))
    if (hold && now - start > seconds * 500) { const until = performance.now() + hold; hold = 0; while (performance.now() < until); }
    // The first frame shows the start of the path, where the camera already is.
    const here = place()
    if (times.length && here === last) still++
    last = here
    times.push(now)
    // The canvas draws this camera in the next frame, before this code runs again.
    const { draws } = canvas.stats
    now = await frame()
    if (canvas.stats.draws !== draws) { work.push(canvas.stats.work); waiting.push(canvas.stats.waiting) }
  }
  performance.mark('proof-end')
  square?.remove()
  if (drag) editing.cancel()
  const draws = canvas.stats.draws - drawsBefore
  // The last answers of the card come a few frames later.
  if (card) { await idle(10); card.read() }
  return { times, work, waiting, draws, card: card?.times ?? [], still, canvases: document.querySelectorAll('canvas').length }
}

/** What one change costs, in ms: to work it out, to draw what looks different, and the picture that shows it. A step moves by 16 points and back. */
export async function timeEdits(canvas: GraphCanvas, editing: Editing, times: number): Promise<{ readonly plan: number[]; readonly show: number[]; readonly draw: number[]; readonly redrawn: number }> {
  const plan: number[] = [], show: number[] = [], draw: number[] = [], id = canvas.current.nodes.find(item => item.node.kind === 'step' && item.depth > 2)!.node.id
  let { graph } = editing.history, redrawn = 0
  for (let at = 0; at < times; at++) {
    const start = performance.now(), next = planNudge(graph, [id], at % 2 ? -16 : 16, 0)
    if (isRefused(next)) throw new Error(next.refused)
    graph = next.graph
    const planned = performance.now(), { draws } = canvas.stats
    canvas.show(new GraphIndex(graph))
    const shown = performance.now()
    while (canvas.stats.draws === draws) await frame()
    plan.push(planned - start); show.push(shown - planned); draw.push(canvas.stats.work); redrawn = canvas.stats.redrawn
  }
  canvas.show(editing.history.index)
  return { plan, show, draw, redrawn }
}
