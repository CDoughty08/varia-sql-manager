// Looks at the picture itself, so that a step only counts as drawn if its colours really are where it should be.
import { colors, tones } from './colors.ts'
import { wireColor, type GraphCanvas } from './GraphCanvas.ts'
import { fit, union } from '../../../src/renderer/src/plans/geometry.ts'
import { containerTypes, stepTypes, type GraphIndex, type Step } from './model.ts'
import { idle } from './timing.ts'
import type { SceneWire } from './scene.ts'

const rgb = (hex: string) => [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16))
const near = (data: Uint8ClampedArray, at: number, color: readonly number[], by: number) => color.every((value, index) => Math.abs(data[at + index]! - value) <= by)

/** Waits until every text that belongs in the view is there. */
async function textsReady(canvas: GraphCanvas): Promise<void> {
  // The exact size of the texts follows 150 ms after the last zoom.
  for (let still = 0, draws = -1; still < 12;) { await idle(1); still = canvas.stats.draws === draws ? still + 1 : 0; draws = canvas.stats.draws }
}

/** What is wrong with the picture of a step: its card, the colour of its type and its name. */
function wrongWith(canvas: GraphCanvas, step: Step): string | undefined {
  const box = canvas.screen(step.id), { width, height } = canvas.size, scale = canvas.view.scale
  if (!box || box.x < 0 || box.y < 0 || box.x + box.width > width || box.y + box.height > height) return 'is not in the view'
  const bar = canvas.pixels({ x: box.x + scale, y: box.y + box.height / 2, width: 1, height: 1 })
  if (!near(bar.data, 0, rgb(tones[stepTypes[step.type].tone]), 12)) return `has no bar in its colour, but ${[...bar.data.slice(0, 3)]}`
  const name = canvas.pixels({ x: box.x + 36 * scale, y: box.y + 6 * scale, width: 60 * scale, height: 14 * scale })
  let card = 0, letters = 0
  for (let at = 0; at < name.data.length; at += 4) { if (near(name.data, at, rgb(colors.card), 4)) card++; else if (name.data[at]! > 150) letters++ }
  if (!card) return 'has no card'
  return letters < 20 ? 'has no name' : undefined
}

/** Goes to every step, only by moving and zooming as a user would, and looks at it there. */
export async function allStepsAreDrawn(canvas: GraphCanvas, index: GraphIndex): Promise<{ seen: number; wrong: string[] }> {
  const wrong: string[] = [], { width, height } = canvas.size, left = new Set(index.graph.nodes.filter(node => node.kind === 'step'))
  canvas.fit()
  canvas.zoomAt(width / 2, height / 2, 1 / canvas.view.scale)
  let seen = 0
  while (left.size) {
    const next = left.values().next().value!, at = canvas.screen(next.id)!
    canvas.panBy(width / 2 - at.x - at.width / 2, height / 2 - at.y - at.height / 2)
    await textsReady(canvas)
    for (const step of [...left]) {
      const box = canvas.screen(step.id)!
      if (step !== next && (box.x < 0 || box.y < 0 || box.x + box.width > width || box.y + box.height > height)) continue
      left.delete(step)
      const problem = wrongWith(canvas, step)
      if (problem) wrong.push(`${step.id} ${problem}`); else seen++
    }
  }
  return { seen, wrong }
}

/**
 * Goes to both ends of every wire of the open scene and looks for its colour there, and for its arrow. Wires that share an
 * end cover each other, so there the colour of any of them will do.
 */
export function wrongWires(canvas: GraphCanvas): string[] {
  const { wires } = canvas.current, { width, height } = canvas.size, wrong: string[] = [], scale = 2
  const start = ({ points }: SceneWire) => points[0]!, end = ({ points }: SceneWire) => points.at(-1)!
  const look = (what: string, wire: SceneWire, of: typeof start, right: number, down = 0) => {
    const at = of(wire), possible = wires.filter(other => of(other).x === at.x && of(other).y === at.y).map(other => rgb(wireColor(other)))
    canvas.setCamera({ scale, x: Math.round(width / 2) - at.x * scale, y: Math.round(height / 2) - at.y * scale })
    const { data } = canvas.pixels({ x: Math.round(width / 2) + right * scale, y: Math.round(height / 2) + down * scale, width: 1, height: 1 })
    if (!possible.some(color => near(data, 0, color, 12))) wrong.push(`${wire.wire.id} has no ${what}, but ${[...data.slice(0, 3)]}`)
  }
  // The first and the last stretch are straight for at least 12 points. The arrow is 8 long, and wider than the line.
  for (const wire of wires) { look('line at its start', wire, start, 5); look('line at its end', wire, end, -10); look('arrow', wire, end, -7, 2.5) }
  return wrong
}

/**
 * Looks for what is only drawn from farther away, and for the containers: the block of every step at the smallest size, its
 * sign in the middle distance, and the left and right edge of every container.
 */
export function wrongShapes(canvas: GraphCanvas): string[] {
  const wrong: string[] = [], { width, height } = canvas.size, { nodes } = canvas.current, background = rgb(colors.background)
  const over = (tone: readonly number[], alpha: number) => tone.map((value, at) => value * alpha + background[at]! * (1 - alpha))
  const go = (scale: number, x: number, y: number) => { canvas.setCamera({ scale, x: Math.round(width / 2) - x * scale, y: Math.round(height / 2) - y * scale }) }
  // The canvas lets the page show through, so what it gives back is laid over the background first.
  const middle = (size = 1) => { const { data } = canvas.pixels({ x: Math.round(width / 2) - (size >> 1), y: Math.round(height / 2) - (size >> 1), width: size, height: size }, { names: false }); for (let at = 0; at < data.length; at += 4) for (let part = 0; part < 3; part++) data[at + part] = over([data[at]!, data[at + 1]!, data[at + 2]!], data[at + 3]! / 255)[part]!; return data }
  for (const { node, x, y, width: wide, height: high } of nodes) {
    if (node.kind === 'step') {
      const tone = rgb(tones[stepTypes[node.type].tone])
      // Looked at in two places, because a wire can run behind one of them.
      const blocks = [0.25, 0.75].map(part => { go(0.15, x + wide * part, y + high * part); return middle() })
      // Up to six containers and sometimes a wire lie under it and add some of their own colour. Without it, it is 60 or more off.
      if (!blocks.some(block => near(block, 0, over(tone, 0.55), 45))) wrong.push(`${node.id} has no block, but ${[...blocks[0]!.slice(0, 3)]}`)
      go(0.4, x + wide / 2, y + high / 2)
      const sign = middle(14)
      let points = 0
      for (let at = 0; at < sign.length; at += 4) if (!near(sign, at, rgb(colors.card), 16)) points++
      if (points < 8) wrong.push(`${node.id} has no sign, but ${points} points`)
    } else for (const [side, edge] of [['left', x], ['right', x + wide]] as const) {
      // Three quarters down, where no wire ends.
      go(2, edge, y + Math.round(high * 0.75))
      const line = middle()
      if (!near(line, 0, over(rgb(tones[containerTypes[node.type].tone]), 0.7), 25)) wrong.push(`${node.id} has no ${side} edge, but ${[...line.slice(0, 3)]}`)
    }
  }
  return wrong
}

interface Side { readonly steps: string[]; readonly wires: string[]; readonly places: Map<string, string>; readonly pictures: Map<string, string> }

/** Shows a Data Flow in place and full size, and returns what was drawn of it on both. */
export async function sameInBoth(canvas: GraphCanvas, index: GraphIndex, id: string): Promise<{ steps: string[]; wires: string[]; differences: string[] }> {
  const inside = new Set(index.children(id).map(node => node.id)), touching = new Set(index.graph.wires.filter(wire => inside.has(wire.from) || inside.has(wire.to)).map(wire => wire.id))
  const side = async (): Promise<Side> => {
    const { byId, wires: all } = canvas.current, { width, height } = canvas.size, boxes = [...inside].map(step => byId.get(step)!), first = boxes[0]!
    canvas.setCamera(fit(union([...boxes, ...all.filter(item => touching.has(item.wire.id))]), width, height))
    const drawn = canvas.drawn(), steps = drawn.steps.filter(step => canvas.shownRoot === id || inside.has(step)), wires = drawn.wires.filter(wire => canvas.shownRoot === id || touching.has(wire))
    // Places are whole multiples of 4, so at these sizes nothing falls between two points of the screen.
    const across = union(boxes), scale = [1, 0.75].find(size => across.width * size + 40 < width && across.height * size + 40 < height) ?? 0.5
    canvas.setCamera({ scale, x: 20 - across.x * scale, y: 20 - across.y * scale })
    await textsReady(canvas)
    const places = new Map(steps.map(step => { const box = canvas.screen(step)!; return [step, `${box.x},${box.y},${box.width},${box.height}`] }))
    // A wire inside has the same corners on both. One that comes from outside starts elsewhere, and only its presence counts.
    for (const { wire, points } of canvas.current.wires) if (inside.has(wire.from) && inside.has(wire.to)) places.set(wire.id, points.map(point => `${point.x - first.x},${point.y - first.y}`).join(' '))
    // The corners are left out, because what is behind them differs.
    const pictures = new Map(steps.map(step => { const box = canvas.screen(step)!; return [step, canvas.pixels({ x: box.x + 6, y: box.y + 6, width: box.width - 12, height: box.height - 12 }).data.join()] }))
    return { steps: steps.toSorted(), wires: wires.toSorted(), places, pictures }
  }
  canvas.open(undefined)
  const place = await side()
  canvas.open(id)
  const full = await side(), differences = wrongWires(canvas).map(problem => `full size: ${problem}`)
  canvas.open(undefined)
  const compare = (what: string, a: readonly string[], b: readonly string[]) => { if (a.join() !== b.join()) differences.push(`${what} in place: ${a.join(', ')}; full size: ${b.join(', ')}`) }
  compare('steps', place.steps, full.steps)
  compare('wires', place.wires, full.wires)
  compare('expected steps', [...inside].toSorted(), place.steps)
  compare('expected wires', [...touching].toSorted(), place.wires)
  for (const [key, value] of place.places) if (full.places.get(key) !== value) differences.push(`${key} is at another place`)
  for (const [key, value] of place.pictures) if (full.pictures.get(key) !== value) differences.push(`${key} looks different`)
  return { steps: place.steps, wires: place.wires, differences }
}
