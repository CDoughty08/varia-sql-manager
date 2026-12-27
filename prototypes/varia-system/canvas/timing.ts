// Moves the camera along a fixed path and writes down when the browser made each frame.
import type { Camera, Rect } from '../../../src/renderer/src/plans/geometry.ts'
import type { GraphCanvas } from './GraphCanvas.ts'

export const frame = () => new Promise<number>(done => { requestAnimationFrame(done) })
export async function idle(frames: number): Promise<void> { for (let at = 0; at < frames; at++) await frame() }

/** The times of so many frames in which the page does nothing. */
export async function frames(count: number): Promise<number[]> { const times: number[] = []; while (times.length < count) times.push(await frame()); return times }

export type PathName = 'pan' | 'pan from afar' | 'zoom' | Control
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
  /** In how many frames the camera stood where it was in the frame before. */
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

/** `hold` keeps the page busy for so many ms in one frame in the middle, to see that the script notices a dropped frame. */
export async function measure(canvas: GraphCanvas, path: PathName, seconds: number, hold = 0): Promise<Measured> {
  const { bounds } = canvas.current, { width, height } = canvas.size
  // In a control only a small square moves. Without the canvas this shows what the computer does by itself.
  if (path === 'a square without the canvas') canvas.remove()
  const square = isControl(path) ? document.body.appendChild(document.createElement('div')) : undefined
  square?.setAttribute('style', 'position: fixed; top: 60px; left: 0; width: 40px; height: 40px; background: #8f9cff')
  const go = (part: number) => { if (square) square.style.transform = `translateX(${Math.round(part * (width - 40))}px)`; else canvas.setCamera(cameraAt(path, part, bounds, width, height)) }
  go(0)
  // Until the texts of the first place are there and the exact size of all texts is set.
  await idle(60)
  const times: number[] = [], work: number[] = [], waiting: number[] = [], drawsBefore = canvas.stats.draws
  let still = 0, last = canvas.view
  const start = await frame()
  performance.mark('proof-start')
  for (let now = start; now - start < seconds * 1000;) {
    go((now - start) / (seconds * 1000))
    if (hold && now - start > seconds * 500) { const until = performance.now() + hold; hold = 0; while (performance.now() < until); }
    // The first frame shows the start of the path, where the camera already is.
    const { view } = canvas
    if (times.length && view.x === last.x && view.y === last.y && view.scale === last.scale) still++
    last = view
    times.push(now)
    // The canvas draws this camera in the next frame, before this code runs again.
    const { draws } = canvas.stats
    now = await frame()
    if (canvas.stats.draws !== draws) { work.push(canvas.stats.work); waiting.push(canvas.stats.waiting) }
  }
  performance.mark('proof-end')
  square?.remove()
  return { times, work, waiting, draws: canvas.stats.draws - drawsBefore, still, canvases: document.querySelectorAll('canvas').length }
}
