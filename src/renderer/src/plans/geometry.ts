export interface Rect { x: number; y: number; width: number; height: number }
export interface Camera { x: number; y: number; scale: number }
/** The statement a camera was fitted to. A plan document numbers its statements, so after an edit an id can be another statement's: the text tells them apart. */
export interface FittedStatement { readonly id: string; readonly text: string }
/** `fitted` marks a camera that shows the whole batch, or one statement: it is worked out again when the pane is resized or the graph changes.
 * `opening` is the view a plan opens with, which each time chooses between the two (openingFit). */
export interface PlanCamera extends Camera {
  fitted?: 'opening' | 'batch' | FittedStatement
  /** Only during opening: a linked root too far away for a common viewport. */
  linkedY?: number
}
/** Where the fitted statement is now, or -1 when it is gone. A live plan may learn a statement's text later, so an empty one matches by id. */
export function fittedIndex(fitted: FittedStatement, statements: readonly FittedStatement[]): number {
  const at = statements.findIndex(entry => entry.id === fitted.id && (entry.text === fitted.text || !entry.text || !fitted.text))
  if (at >= 0 || !fitted.text) return at
  const same = statements.flatMap((entry, index) => entry.text === fitted.text ? [index] : [])
  return same.length === 1 ? same[0] : -1
}
export const sameFit = (a: PlanCamera['fitted'], b: PlanCamera['fitted']): boolean => a === b || typeof a === 'object' && typeof b === 'object' && a.id === b.id && a.text === b.text
export interface PlacedNode extends Rect { id: string; statement: number; index: number }
export interface StatementArea extends Rect { root?: Rect; linkedRoot?: Rect }
export interface PlacedStatement extends StatementArea { index: number }
export interface PlacedEdge extends Rect { points: { x: number; y: number }[]; childId?: string; statement?: number; index?: number }
export interface PlanLayout { nodes: PlacedNode[]; edges: PlacedEdge[]; statements: PlacedStatement[]; bounds: Rect }
export const card = { width: 192, height: 66, gap: 18, padding: 12, heading: 30, layerGap: 112, nodeGap: 16 } as const
export const intersects = (a: Rect, b: Rect): boolean => a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y
export function union(items: readonly Rect[]): Rect {
  if (!items.length) return { x: 0, y: 0, width: 1, height: 1 }
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity
  for (const item of items) { x = Math.min(x, item.x); y = Math.min(y, item.y); right = Math.max(right, item.x + item.width); bottom = Math.max(bottom, item.y + item.height) }
  return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) }
}
/** `margin` is the space kept on every side, for a `rect` that brings none of its own. */
export function fit(rect: Rect, width: number, height: number, margin = 24): Camera {
  // A small split can be shorter than the usual pair of margins.
  const usable = (size: number) => size - Math.min(margin * 2, size / 4)
  const scale = Math.max(0.00001, Math.min(1, usable(width) / Math.max(1, rect.width), usable(height) / Math.max(1, rect.height)))
  return { scale, x: (width - rect.width * scale) / 2 - rect.x * scale, y: (height - rect.height * scale) / 2 - rect.y * scale }
}
/** The zoom from which an operator shows its name and icon: under it a plan is empty boxes. */
export const namedOperatorScale = 0.35
// Leave some room above the point where labels disappear, including for the object caption.
const readableScale = 0.6
// Keep an everyday plan whole whenever its operator names are still easy to read.
const wholeStatementScale = 0.45
const contains = (outer: Rect, inner: Rect) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height
/** Fit Statement is an explicit request for the whole graph, even at overview scale. */
export function fitStatement(statement: StatementArea, width: number, height: number): Camera {
  return fit(statement, width, height)
}
/** Only the opening view can crop a wide statement to start at its first root. */
function openStatement(statement: StatementArea, width: number, height: number): PlanCamera {
  const camera = fit(statement, width, height), { root, linkedRoot } = statement
  if (!root || camera.scale >= wholeStatementScale) return camera
  const left = Math.min(24, (width - root.width * readableScale) / 2)
  const center = (area: Rect) => height / 2 - (area.y + area.height / 2) * readableScale
  const both = linkedRoot && union([root, linkedRoot])
  const origin = { scale: readableScale, x: left - root.x * readableScale }
  if (linkedRoot && both && both.height * readableScale > height)
    return { ...origin, y: center(root), linkedY: center(linkedRoot) }
  return { ...origin, y: center(both ?? root) }
}
/** Reveal a selected operator, retaining a manual zoom when the operator already has a name. */
export function revealOperator(camera: Camera, node: Rect, width: number, height: number, map?: Rect): Camera {
  const covered = (x: number, y: number, scale: number) => map && intersects(map, { x, y, width: node.width * scale, height: node.height * scale })
  const readable = camera.scale >= namedOperatorScale
  if (readable && contains(viewport(camera, width, height), node) &&
    !covered(camera.x + node.x * camera.scale, camera.y + node.y * camera.scale, camera.scale)) return camera
  const scale = readable ? camera.scale : readableScale
  const x = (width - node.width * scale) / 2, y = (height - node.height * scale) / 2
  const left = map && covered(x, y, scale) ? Math.min(x, Math.max(0, map.x - node.width * scale - card.padding)) : x
  return { scale, x: left - node.x * scale, y: y - node.y * scale }
}
/** Where a plan opens for the chosen statement: on it, or on the next one with operators, as after SET or DECLARE. Undefined: there is none. */
export function statementToOpen(layout: Pick<PlanLayout, 'nodes' | 'statements'>, chosen: number): StatementArea | undefined {
  const drawn = new Set(layout.nodes.map(node => node.statement)), count = layout.statements.length
  for (let step = 0; step < count; step++) if (drawn.has((chosen + step) % count)) return layout.statements[(chosen + step) % count]
  return undefined
}
/**
 * The view a plan opens with: the whole batch, or `target` (a statement, or in a linked comparison both plans' statements) where
 * the batch would be too small to name its operators and the target comes out larger, or where the batch does not show it, as a
 * statement of the other plan. The minimap (`map`, its place in the canvas) then shows the rest, and the target is beside it
 * where it would be under it and there is room to read it.
 */
export function openingFit(bounds: Rect, target: StatementArea | undefined, width: number, height: number, map?: Rect): PlanCamera {
  const batch = fit(bounds, width, height)
  if (!target) return batch
  const shown = contains(viewport(batch, width, height), target)
  const minimum = target.root ? wholeStatementScale : namedOperatorScale
  if (shown && batch.scale >= minimum) return batch
  const alone = openStatement(target, width, height)
  if (shown && alone.scale <= batch.scale) return batch
  if (!map || !intersects(map, { x: alone.x + target.x * alone.scale, y: alone.y + target.y * alone.scale, width: target.width * alone.scale, height: target.height * alone.scale })) return alone
  const beside = fit(target, map.x, height)
  return beside.scale >= minimum ? beside : alone
}
/** Keep the same world point at the center after a pane resize, including after a manual pan or zoom. */
export function resizeCamera(camera: Camera, previous: Pick<Rect, 'width' | 'height'>, width: number, height: number): Camera {
  if (previous.width <= 1 || previous.height <= 1 || width <= 1 || height <= 1) return camera
  return { ...camera, x: camera.x + (width - previous.width) / 2, y: camera.y + (height - previous.height) / 2 }
}
export function zoomAt(camera: Camera, x: number, y: number, factor: number): Camera {
  const scale = Math.max(0.00001, Math.min(3, camera.scale * factor)), ratio = scale / camera.scale
  return { scale, x: x - (x - camera.x) * ratio, y: y - (y - camera.y) * ratio }
}
export function viewport(camera: Camera, width: number, height: number): Rect {
  return { x: -camera.x / camera.scale, y: -camera.y / camera.scale, width: width / camera.scale, height: height / camera.scale }
}
/** Static bounding volume tree: edges as well as cards can be found without scanning the whole batch on every frame. */
export class SpatialIndex<T extends Rect> {
  private readonly bounds: Rect
  private readonly items?: readonly T[]
  private readonly children?: readonly SpatialIndex<T>[]
  constructor(items: readonly T[]) {
    this.bounds = union(items)
    if (items.length <= 12) this.items = items
    else {
      const horizontal = this.bounds.width > this.bounds.height
      const sorted = [...items].sort((a, b) => horizontal ? a.x + a.width / 2 - b.x - b.width / 2 : a.y + a.height / 2 - b.y - b.height / 2)
      const middle = Math.floor(sorted.length / 2)
      this.children = [new SpatialIndex(sorted.slice(0, middle)), new SpatialIndex(sorted.slice(middle))]
    }
  }
  query(rect: Rect, into: T[] = []): T[] {
    if (!intersects(this.bounds, rect)) return into
    if (this.items) for (const item of this.items) { if (intersects(item, rect)) into.push(item) }
    else for (const child of this.children ?? []) child.query(rect, into)
    return into
  }
}
