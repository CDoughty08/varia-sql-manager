import { positionToDirection, type DockviewApi, type DockviewGroupPanel, type IDockviewPanel, type Position, type PositionResolver, type PositionResolverArgs } from 'dockview-react'
import type { WindowRect, WindowRectsSnapshot } from '../../shared/contracts'
import type { WorkspaceId } from '../../shared/workspace'
import { watchCovered } from './core/windows'

export interface Rect { x: number; y: number; width: number; height: number }
export interface GuideCell extends Rect { position: Position; edge: boolean }
export interface ExternalDropResult {
  readonly hit: { readonly group?: DockviewGroupPanel; readonly position: Position } | undefined
  readonly inRoot: boolean
  readonly hoveredGroup?: DockviewGroupPanel
}
export interface CrossWindowDragHost {
  /** Window name in `varia:window-rects`: `'main'` or `'varia-editor-<uuid>'`. */
  readonly windowName: string
  readonly platform: string
  fetchWindowRects(): Promise<WindowRectsSnapshot | undefined>
  /** Shows external guides on `targetWindowName` at its CSS client point; returns whether the point is inside its EditorArea root. */
  dragOverWindow(targetWindowName: string, ids: readonly string[], clientX: number, clientY: number): boolean
  /** Clears external guides on `targetWindowName` (or all remote windows if omitted). */
  dragLeaveWindow(targetWindowName?: string): void
  /** Commits a drop on `targetWindowName` at its CSS client point (Cases 1–3). */
  dropOnWindow(targetWindowName: string, ids: readonly string[], activeId: string | undefined, clientX: number, clientY: number): void
  /** Tears off `ids` onto empty desktop (Case 4); `at` is in screen DIPs, or undefined on Wayland / timeout fallback. */
  tearOff(ids: readonly string[], activeId: string | undefined, at?: { readonly x: number; readonly y: number }): void
}

/** Belt-and-suspenders check alongside main's authoritative `wayland` flag: true on Linux when every window (>= 2) reports a `(0, 0)` origin. */
export function isDegenerateWaylandRects(rects: readonly WindowRect[], platform: string): boolean {
  if (platform !== 'linux' || rects.length < 2) return false
  return rects.every(rect => (rect.contentBounds.x === 0 && rect.contentBounds.y === 0) || (rect.bounds.x === 0 && rect.bounds.y === 0))
}

/** Converts CSS client coordinates in `source` to screen DIPs using Electron's authoritative contentBounds and zoomFactor. */
export function pointerDipFromClient(source: WindowRect, clientX: number, clientY: number): { readonly x: number; readonly y: number } {
  const scale = Number.isFinite(source.zoomFactor) && source.zoomFactor > 0 ? source.zoomFactor : 1
  return { x: source.contentBounds.x + clientX * scale, y: source.contentBounds.y + clientY * scale }
}

/** Converts screen DIPs to CSS client coordinates in `target`. */
export function clientFromPointerDip(target: WindowRect, dipX: number, dipY: number): { readonly x: number; readonly y: number } {
  const scale = Number.isFinite(target.zoomFactor) && target.zoomFactor > 0 ? target.zoomFactor : 1
  return { x: (dipX - target.contentBounds.x) / scale, y: (dipY - target.contentBounds.y) / scale }
}

/** Topmost Varia window other than `sourceName` whose outer bounds contain `(dipX, dipY)` (in top-to-bottom MRU z-order). */
export function findTargetWindow(rects: readonly WindowRect[], sourceName: string, dipX: number, dipY: number): WindowRect | undefined {
  for (const rect of rects) {
    if (rect.name === sourceName) continue
    if (contains(rect.bounds, dipX, dipY)) return rect
  }
  return undefined
}

/** Races `promise` against a deadline, always clearing the timer when `promise` settles early. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms) })
  return Promise.race([promise, timeout]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
}
const directions: Position[] = ['top', 'left', 'center', 'right', 'bottom']
const offsets = { top: [0, -1], left: [-1, 0], center: [0, 0], right: [1, 0], bottom: [0, 1] }
export function guideCells(rect: Rect): GuideCell[] {
  const scale = Math.min(1, rect.width / 184, rect.height / 184)
  const size = 32 * scale, step = 36 * scale
  const cells: GuideCell[] = []
  for (const edge of [false, true]) for (const position of directions) {
    if (edge && position === 'center') continue
    const [dx, dy] = offsets[position]
    cells.push({ position, edge, x: rect.x + rect.width / 2 + dx * step * (edge ? 2 : 1) - size / 2,
      y: rect.y + rect.height / 2 + dy * step * (edge ? 2 : 1) - size / 2, width: size, height: size })
  }
  return cells
}
export function contains(rect: Rect, x: number, y: number) { return rect.width > 0 && rect.height > 0 && x >= rect.x && y >= rect.y && x <= rect.x + rect.width && y <= rect.y + rect.height }
export function landingRect(rect: Rect, position: Position): Rect {
  if (position === 'center') return { ...rect }
  const horizontal = position === 'left' || position === 'right'
  return { x: rect.x + (position === 'right' ? rect.width / 2 : 0), y: rect.y + (position === 'bottom' ? rect.height / 2 : 0),
    width: rect.width / (horizontal ? 2 : 1), height: rect.height / (horizontal ? 1 : 2) }
}
/** How a dock whose panels keep their sizes takes a drop. Without it a dropped panel takes half of its target. */
export interface DropSizes {
  /** Where in the dock the panels land on this side of `target`, or of the whole dock; undefined for half of it. */
  landing(ids: readonly string[], position: Position, target: DockviewGroupPanel | undefined): Rect | undefined
  /** Called before a drop on this side (none for a tab strip); the result sets the sizes after it. */
  hold(ids: readonly string[], position: Position | undefined): () => void
}
function sameRect(a: Rect | undefined, b: Rect): boolean {
  return a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}
function bounds(element: HTMLElement): Rect { const box = element.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height } }
function place(element: HTMLElement, rect: Rect) { Object.assign(element.style, { left: rect.x + 'px', top: rect.y + 'px', width: rect.width + 'px', height: rect.height + 'px' }) }
function glyph(position: Position, edge: boolean) {
  const accent = position === 'center' ? '<rect x="6" y="7" width="16" height="14" fill="currentColor" fill-opacity=".25"/>'
    : position === 'left' ? '<rect x="6" y="7" width="7" height="14" fill="currentColor" fill-opacity=".45"/>'
    : position === 'right' ? '<rect x="15" y="7" width="7" height="14" fill="currentColor" fill-opacity=".45"/>'
    : position === 'top' ? '<rect x="6" y="7" width="16" height="6" fill="currentColor" fill-opacity=".45"/>'
    : '<rect x="6" y="15" width="16" height="6" fill="currentColor" fill-opacity=".45"/>'
  return '<svg viewBox="0 0 28 28" aria-hidden="true"><rect x="5.5" y="6.5" width="17" height="15" fill="none" stroke="currentColor"/>' + accent
    + '<path d="M6 10H22" stroke="currentColor"/>' + (edge ? '<path d="M3 3H25V25H3Z" fill="none" stroke="currentColor" stroke-dasharray="2 2"/>' : '') + '</svg>'
}

/** An app-owned SSMS-style compass using Dockview's public drop resolver. */
export class DockingGuides implements PositionResolver {
  private readonly doc: Document
  private readonly view: Window
  private readonly layer: HTMLDivElement
  private readonly preview: HTMLDivElement
  private readonly compass: HTMLDivElement
  private readonly pool: { readonly position: Position; readonly edge: boolean; readonly element: HTMLElement }[] = []
  private compassAttached = false
  private cells: { cell: GuideCell; element: HTMLElement }[] = []
  private activeCell: HTMLElement | null = null
  private lastCompassRect?: Rect
  private moveFrame = 0
  private source: IDockviewPanel | DockviewGroupPanel | null = null
  private sourceIds = new Set<string>()
  private target: DockviewGroupPanel | null = null
  /** The pointer, for tracking drag position. */
  private point = { x: 0, y: 0 }
  /** The pointer on screen, for a panel dragged out of the window into a window of its own. */
  private screen = { x: 0, y: 0 }
  /** A popout tab dragged over the window (the browser's drag or cross-window pointer drag): the compass shows for it, without a Dockview source. */
  private external = false
  /** External drag hovering an empty target root (e.g. Main Window with all queries popped out). */
  private emptyTarget = false
  private dropped = false
  private pointerId?: number
  private pendingEnd?: ReturnType<typeof setTimeout>
  private dragToken = 0
  private pendingDropToken?: number
  private pendingPanelId?: string
  private startPoint = { x: 0, y: 0 }
  private snapshot?: WindowRectsSnapshot
  private snapshotPromise?: Promise<WindowRectsSnapshot | undefined>
  /** True on real mixed-DPI multi-monitor drags when OS cursor tracks startPoint, so screen.getCursorScreenPoint() fixes Per-Monitor V2 drift. */
  private useOsCursor = false
  /** True only after a fresh mixed-DPI cursor poll arrived for the current viewport exit (prevents stale guide flashes on re-exit). */
  private cursorFresh = false
  private mixedDpiInFlight = false
  private mixedDpiPending = false
  private mixedDpiTimer?: ReturnType<typeof setTimeout>
  private remoteTarget?: string
  private disposed = false
  private disposables: { dispose(): void }[] = []
  constructor(private api: DockviewApi, private root: HTMLElement, private failed: (error: unknown) => void,
    /** Moves the dragged panels into a new window at a screen point; false when they cannot go (the query editor). */
    private popOut: (ids: string[], at: { x: number; y: number }) => boolean = () => false,
    private dragEnded: (unmovedPanel?: string) => void = () => {},
    private readonly crossWindow?: CrossWindowDragHost,
    workspace?: WorkspaceId,
    private readonly sizes?: DropSizes) {
    this.doc = root.ownerDocument ?? document
    this.view = this.doc.defaultView ?? window
    this.layer = this.doc.createElement('div')
    this.preview = this.doc.createElement('div')
    this.compass = this.doc.createElement('div')
    this.layer.className = 'docking-guides'; this.layer.hidden = true; this.layer.setAttribute('aria-hidden', 'true')
    this.layer.dataset.paneWorkspace = workspace ?? (root.closest('[data-workspace="ssis"], [data-workspace="ssis-popout"]') ? 'ssis' : 'sql')
    this.preview.className = 'docking-preview'; this.preview.hidden = true
    this.compass.className = 'docking-compass'; this.compass.hidden = true
    // Pre-create the 9 guide cells (and parse their SVG glyphs) once; attach them only while this compass is visible
    // so multiple DockingGuides instances in one document never expose duplicate guide cells while idle.
    for (const edge of [false, true]) for (const position of directions) {
      if (edge && position === 'center') continue
      const element = this.doc.createElement('span')
      element.className = 'docking-guide-cell'
      element.dataset.guidePosition = position
      element.dataset.guideScope = edge ? 'workspace' : 'panel'
      element.title = position === 'center' ? 'Tab into this panel' : 'Dock ' + position + (edge ? ' of workspace' : ' of panel')
      element.innerHTML = glyph(position, edge)
      this.pool.push({ position, edge, element })
    }
    this.layer.append(this.preview, this.compass); this.doc.body.append(this.layer)
    // The compass lives on document.body and Dockview still hears pointer events over the other workspace.
    this.disposables.push(watchCovered(root, () => this.abandon()),
      api.onWillDragPanel(event => this.start(event.panel, event.nativeEvent)),
      api.onWillDragGroup(event => this.start(event.group, event.nativeEvent)),
      api.onWillShowOverlay(event => {
        this.flushPendingMove()
        if (!this.source && 'pointerId' in event.nativeEvent) { event.preventDefault(); return }
        const hit = this.hit(event.nativeEvent.clientX, event.nativeEvent.clientY)
        const guided = this.source && (hit || event.kind === 'content' || event.kind === 'edge')
        if (guided && (!hit || event.position !== hit.position || (hit.edge ? !event.edge : event.group !== this.target || event.kind !== 'content'))) event.preventDefault()
      }),
      api.onWillDrop(event => {
        this.flushPendingMove()
        if (!this.source && 'pointerId' in event.nativeEvent) event.preventDefault()
        else {
          const hit = this.hit(event.nativeEvent.clientX, event.nativeEvent.clientY)
          const guided = this.source && (hit || event.kind === 'content' || event.kind === 'edge')
          // An overlapping source can cover the compass's destination. Do not let its content or tab strip steal the drop.
          if (guided && (!hit || event.position !== hit.position || (hit.edge ? event.kind !== 'edge' : event.group !== this.target || event.kind !== 'content'))) event.preventDefault()
          else {
            this.dropped = true
            // Dockview moves the panels once this returns, before the page is drawn again.
            const settle = this.source && this.sizes?.hold([...this.sourceIds], hit?.position)
            if (settle) queueMicrotask(() => { if (!this.disposed) settle() })
          }
        }
      }))
    this.view.addEventListener('pointermove', this.move, true)
    this.view.addEventListener('pointerup', this.end, true)
    this.view.addEventListener('pointercancel', this.pointerCancelled, true)
    this.doc.addEventListener('keydown', this.key, true)
    this.view.addEventListener('blur', this.blurred)
  }
  private start(source: IDockviewPanel | DockviewGroupPanel, event: PointerEvent | DragEvent) {
    this.cancel()
    const token = ++this.dragToken
    this.source = source
    this.pointerId = 'pointerId' in event ? event.pointerId : undefined
    this.sourceIds = new Set('panels' in source ? source.panels.map(panel => panel.id) : [source.id])
    this.dropped = false
    this.point = { x: event.clientX, y: event.clientY }
    this.startPoint = { ...this.point }
    this.screen = { x: event.screenX, y: event.screenY }
    this.useOsCursor = false
    this.cursorFresh = false
    if (this.crossWindow) {
      this.snapshot = undefined
      const cross = this.crossWindow
      this.snapshotPromise = cross.fetchWindowRects().catch(() => undefined)
      void this.snapshotPromise.then(snap => {
        if (this.disposed || this.dragToken !== token || !this.source || this.pendingEnd !== undefined) return
        this.snapshot = snap
        if (snap && snap.mixedDpi && snap.cursor && !snap.wayland) {
          const sourceRect = snap.windows.find(rect => rect.name === cross.windowName)
          if (sourceRect) {
            const startDip = pointerDipFromClient(sourceRect, this.startPoint.x, this.startPoint.y)
            let dist = Math.hypot(snap.cursor.x - startDip.x, snap.cursor.y - startDip.y)
            if (!this.isOutsideViewport(this.point)) {
              const currentDip = pointerDipFromClient(sourceRect, this.point.x, this.point.y)
              dist = Math.min(dist, Math.hypot(snap.cursor.x - currentDip.x, snap.cursor.y - currentDip.y))
            }
            this.useOsCursor = dist <= 24
          }
        }
        try {
          this.refresh()
          this.refreshRemote()
          if (this.useOsCursor && this.snapshot?.mixedDpi && this.isOutsideViewport(this.point)) this.pollMixedDpi(true)
        } catch (error) { this.failed(error) }
      }).catch(error => this.failed(error))
    }
    this.refresh()
  }
  private pollMixedDpi(immediate: boolean): void {
    if (!this.crossWindow || !this.source || this.pendingEnd !== undefined) return
    if (this.mixedDpiInFlight) { this.mixedDpiPending = true; return }
    if (!immediate && this.mixedDpiTimer !== undefined) return
    const token = this.dragToken, cross = this.crossWindow
    const run = () => {
      if (this.disposed || this.dragToken !== token || !this.source || this.pendingEnd !== undefined || this.mixedDpiInFlight) return
      this.mixedDpiInFlight = true
      this.mixedDpiPending = false
      void cross.fetchWindowRects().then(snap => {
        if (this.dragToken === token) this.mixedDpiInFlight = false
        if (this.disposed || this.dragToken !== token || !this.source || this.pendingEnd !== undefined) return
        if (snap) {
          this.snapshot = snap
          this.cursorFresh = this.isOutsideViewport(this.point)
          this.refreshRemote()
        }
        if (this.mixedDpiPending) {
          this.mixedDpiPending = false
          if (this.isOutsideViewport(this.point)) this.pollMixedDpi(false)
        }
      }).catch(() => {
        if (this.dragToken !== token) return
        this.mixedDpiInFlight = false
        if (this.mixedDpiPending) {
          this.mixedDpiPending = false
          if (!this.disposed && this.source && this.pendingEnd === undefined && this.isOutsideViewport(this.point)) this.pollMixedDpi(false)
        }
      })
    }
    if (immediate) {
      clearTimeout(this.mixedDpiTimer); this.mixedDpiTimer = undefined
      run()
      return
    }
    this.mixedDpiTimer = setTimeout(() => { this.mixedDpiTimer = undefined; run() }, 40)
  }
  private hit(x: number, y: number) { return this.cells.find(({ cell }) => contains(cell, x, y))?.cell }
  private owns(event: PointerEvent) { return this.pointerId === undefined || event.pointerId === this.pointerId }
  private pointerCancelled = (event: PointerEvent) => { if (this.owns(event)) this.cancel() }
  private blurred = () => { if ((this.source && this.pendingEnd === undefined) || this.external) this.abandon() }
  /** Ends a drag whose button may still be down. Dockview hears only the pointer, so its tab ghost and drop wash would stay until the release. */
  private abandon(): void {
    const pointerId = this.source && this.pendingEnd === undefined ? this.pointerId : undefined
    this.cancel()
    if (pointerId === undefined || this.view.closed) return
    this.view.dispatchEvent(new (this.view as Window & typeof globalThis).PointerEvent('pointercancel', { pointerId, view: this.view, clientX: this.point.x, clientY: this.point.y }))
  }
  private cancelMoveFrame(): void {
    if (!this.moveFrame) return
    this.view.cancelAnimationFrame(this.moveFrame)
    this.moveFrame = 0
  }
  private flushPendingMove(): void {
    if (!this.moveFrame) return
    this.cancelMoveFrame()
    this.flushMove()
  }
  private flushMove(): void {
    if (this.disposed || !this.source || this.pendingEnd !== undefined) return
    const outside = this.isOutsideViewport(this.point)
    if (!outside) this.cursorFresh = false
    this.refresh()
    this.refreshRemote()
    if (outside && this.crossWindow && this.snapshot?.mixedDpi && this.useOsCursor) {
      this.pollMixedDpi(!this.cursorFresh)
    }
  }
  private move = (event: PointerEvent) => {
    if (!this.source || !this.owns(event) || this.pendingEnd !== undefined) return
    // Recover if the release happened outside the page and never reached our listeners.
    if ((event.buttons & 1) === 0) { this.abandon(); return }
    this.point = { x: event.clientX, y: event.clientY }
    this.screen = { x: event.screenX, y: event.screenY }
    if (!this.moveFrame) {
      this.moveFrame = this.view.requestAnimationFrame(() => {
        this.moveFrame = 0
        this.flushMove()
      })
    }
  }
  private key = (event: KeyboardEvent) => {
    if ((this.source || this.pendingDropToken !== undefined) && event.key === 'Escape') this.abandon()
  }
  private isOutsideViewport(point: { readonly x: number; readonly y: number }): boolean {
    if (!this.view || this.view.closed) return false
    return point.x < 0 || point.y < 0 || point.x > this.view.innerWidth || point.y > this.view.innerHeight
  }
  private clearRemoteTarget(): void {
    if (!this.remoteTarget) return
    const target = this.remoteTarget
    this.remoteTarget = undefined
    try { this.crossWindow?.dragLeaveWindow(target) } catch (error) { this.failed(error) }
  }
  private refreshRemote(): void {
    if (!this.source || !this.crossWindow || this.pendingEnd !== undefined) return
    const snap = this.snapshot
    if (!this.isOutsideViewport(this.point) || !snap || snap.wayland || isDegenerateWaylandRects(snap.windows, this.crossWindow.platform)) {
      this.clearRemoteTarget()
      return
    }
    try {
      const sourceRect = snap.windows.find(rect => rect.name === this.crossWindow!.windowName)
      if (!sourceRect) { this.clearRemoteTarget(); return }
      if (this.useOsCursor && snap.mixedDpi && !this.cursorFresh) {
        // Wait for the fresh mixed-DPI cursor poll instead of flashing a stale remote target from an earlier exit.
        this.clearRemoteTarget()
        return
      }
      const dip = this.useOsCursor && snap.mixedDpi && snap.cursor
        ? snap.cursor
        : pointerDipFromClient(sourceRect, this.point.x, this.point.y)
      // Still over the source window's own OS frame (title bar / border): do not highlight another window underneath.
      if (contains(sourceRect.bounds, dip.x, dip.y)) { this.clearRemoteTarget(); return }
      const dest = findTargetWindow(snap.windows, sourceRect.name, dip.x, dip.y)
      if (!dest) { this.clearRemoteTarget(); return }
      if (this.remoteTarget && this.remoteTarget !== dest.name) this.clearRemoteTarget()
      const client = clientFromPointerDip(dest, dip.x, dip.y)
      const shown = this.crossWindow.dragOverWindow(dest.name, [...this.sourceIds], client.x, client.y)
      this.remoteTarget = shown ? dest.name : undefined
    } catch (error) {
      this.clearRemoteTarget()
      this.failed(error)
    }
  }
  private clearActiveCell(): void {
    if (!this.activeCell) return
    this.activeCell.classList.remove('active')
    this.activeCell = null
    this.root.removeAttribute('data-dock-landing')
  }
  private hideCompass(): void {
    this.clearActiveCell()
    this.compass.hidden = true
    if (this.compassAttached) {
      this.compass.replaceChildren()
      this.compassAttached = false
    }
    this.cells = []
    this.lastCompassRect = undefined
  }
  private refresh() {
    this.preview.hidden = true
    this.emptyTarget = false
    const rootRect = bounds(this.root)
    if ((!this.source && !this.external) || !contains(rootRect, this.point.x, this.point.y)) { this.layer.hidden = true; this.hideCompass(); this.target = null; return }
    if (this.external && this.api.groups.length === 0) {
      this.target = null
      this.hideCompass()
      this.emptyTarget = true
      this.layer.hidden = false
      place(this.preview, rootRect)
      this.preview.hidden = false
      return
    }
    const groups = [...this.api.groups].reverse()
    const candidates = groups.filter(group => group.panels.some(panel => !this.sourceIds.has(panel.id)) && group.api.isVisible && contains(bounds(group.element), this.point.x, this.point.y))
    this.target = null
    for (const element of this.root.ownerDocument.elementsFromPoint?.(this.point.x, this.point.y) ?? []) {
      const group = candidates.find(group => group.element.contains(element))
      if (group) { this.target = group; break }
    }
    this.target ??= candidates[0] ?? null
    // Keep the compass attached to the hovered destination, even while crossing its cells.
    if (!this.target) { this.layer.hidden = true; this.hideCompass(); return }
    this.layer.hidden = false
    this.compass.hidden = false
    if (!this.compassAttached) {
      this.compass.append(...this.pool.map(item => item.element))
      this.compassAttached = true
    }
    const rect = bounds(this.target.element)
    if (!sameRect(this.lastCompassRect, rect) || this.cells.length === 0) {
      const nextCells = guideCells(rect)
      this.cells = nextCells.map((cell, index) => {
        const element = this.pool[index].element
        place(element, cell)
        return { cell, element }
      })
      this.lastCompassRect = rect
    }
    const hit = this.cells.find(({ cell }) => contains(cell, this.point.x, this.point.y))
    const nextActive = hit?.element ?? null
    if (nextActive !== this.activeCell) {
      this.clearActiveCell()
      nextActive?.classList.add('active')
      this.activeCell = nextActive
      // Any active compass cell draws Varia's own preview, so hide Dockview's drop highlight to avoid double-layered shading.
      if (nextActive) this.root.setAttribute('data-dock-landing', '')
    }
    if (hit) {
      const { position, edge } = hit.cell, landing = this.sizes?.landing([...this.sourceIds], position, edge ? undefined : this.target)
      place(this.preview, landing ? { ...landing, x: rootRect.x + landing.x, y: rootRect.y + landing.y } : landingRect(edge ? rootRect : rect, position))
      this.preview.hidden = false
    }
  }
  resolve(args: PositionResolverArgs) {
    this.flushPendingMove()
    if (!this.source) return null
    const hit = this.hit(args.event.clientX, args.event.clientY)
    if (!hit || !args.zones.has(hit.position)) return null
    // Root targets only resolve workspace cells; content targets resolve local cells.
    const targetLeft = args.event.clientX - args.x, targetTop = args.event.clientY - args.y
    const root = bounds(this.root)
    const isRoot = Math.abs(targetLeft - root.x) < 2 && Math.abs(targetTop - root.y) < 2 && Math.abs(args.width - root.width) < 2
    if (isRoot && !hit.edge) return null
    return { position: hit.position, edge: hit.edge }
  }
  private end = (event: PointerEvent) => {
    if (!this.source || !this.owns(event) || this.pendingEnd !== undefined) return
    this.cancelMoveFrame()
    // The release can carry the final position even when no move was delivered there.
    this.point = { x: event.clientX, y: event.clientY }
    this.screen = { x: event.screenX, y: event.screenY }
    this.refresh()
    const source = this.source, point = { ...this.point }, screen = { ...this.screen }, sourceIds = [...this.sourceIds]
    const activeId = 'panels' in source ? source.activePanel?.id ?? sourceIds[0] : source.id
    const hit = this.hit(point.x, point.y)
    const target = this.target
    const token = this.dragToken
    this.layer.hidden = true; this.preview.hidden = true
    // Keep the resolver until Dockview's window-level release commits the drop, but stop refreshing the hidden guides.
    this.pendingEnd = setTimeout(() => {
      if (this.disposed || this.source !== source || this.dragToken !== token) return
      let handoffCrossWindow = false
      try {
        if (!this.dropped && sourceIds.every(id => this.api.getPanel(id))) {
          if (hit && target) {
            // Dockview may have hit an overlapping source instead. Commit the destination our compass actually showed.
            const settle = this.sizes?.hold(sourceIds, hit.position)
            const group = hit.edge ? this.api.addGroup({ direction: positionToDirection(hit.position) }) : target
            source.api.moveTo({ group, position: hit.edge ? 'center' : hit.position })
            this.dropped = true
            settle?.()
            return
          }
          const view = this.view
          if (!view || view.closed) return
          // Released outside the window: resolve cross-window drop or tear off into a new OS window.
          if (this.isOutsideViewport(point)) {
            if (this.crossWindow) {
              const cross = this.crossWindow
              const snapNow = this.snapshot
              const inFlight = this.snapshotPromise
              const useOsCursor = this.useOsCursor
              const startPoint = { ...this.startPoint }
              this.pendingPanelId = 'panels' in source ? undefined : source.id
              this.resetLocal(true)
              this.pendingDropToken = token
              handoffCrossWindow = true
              void this.finishCrossWindowDrop(cross, token, sourceIds, activeId, point, startPoint, useOsCursor, snapNow, inFlight)
              return
            }
            this.dropped = this.popOut(sourceIds, screen)
          }
        }
      } catch (error) { this.failed(error) }
      finally { if (!handoffCrossWindow) this.cancel() }
    }, 0)
  }
  private async finishCrossWindowDrop(
    cross: CrossWindowDragHost,
    token: number,
    sourceIds: readonly string[],
    activeId: string | undefined,
    point: { readonly x: number; readonly y: number },
    startPoint: { readonly x: number; readonly y: number },
    useOsCursorAtStart: boolean,
    snapNow: WindowRectsSnapshot | undefined,
    inFlight: Promise<WindowRectsSnapshot | undefined> | undefined
  ): Promise<void> {
    try {
      // Always fetch a fresh release-time snapshot so windows closed/moved mid-drag are current and mixed-DPI cursor is sampled at release.
      const [fresh, startSnap] = await Promise.all([
        withTimeout(cross.fetchWindowRects().catch(() => undefined), 120),
        snapNow ? Promise.resolve(snapNow) : (inFlight ? withTimeout(inFlight, 120) : Promise.resolve(undefined))
      ])
      const snap = fresh ?? startSnap
      if (this.disposed || this.dragToken !== token || !sourceIds.every(id => this.api.getPanel(id))) return
      if (!snap || !snap.windows.length) { cross.tearOff(sourceIds, activeId, undefined); return }
      if (snap.wayland || isDegenerateWaylandRects(snap.windows, cross.platform)) {
        // Wayland hides global window positions: skip cross-window coordinate hit-testing and use default safe placement for tear-off.
        cross.tearOff(sourceIds, activeId, undefined)
        return
      }
      const sourceRect = snap.windows.find(rect => rect.name === cross.windowName)
      if (!sourceRect) { cross.tearOff(sourceIds, activeId, undefined); return }
      let useOsCursor = useOsCursorAtStart
      if (!snapNow && startSnap?.mixedDpi && startSnap.cursor) {
        const startSourceRect = startSnap.windows.find(rect => rect.name === cross.windowName) ?? sourceRect
        const startDip = pointerDipFromClient(startSourceRect, startPoint.x, startPoint.y)
        useOsCursor = Math.hypot(startSnap.cursor.x - startDip.x, startSnap.cursor.y - startDip.y) <= 24
      }
      // Never use startSnap.cursor as a release position; only a fresh release-time cursor is valid for mixed-DPI correction.
      const dip = useOsCursor && fresh?.mixedDpi && fresh.cursor
        ? fresh.cursor
        : pointerDipFromClient(sourceRect, point.x, point.y)
      // Released on the source window's own OS title bar / frame: cancel cleanly instead of spawning a new window.
      if (contains(sourceRect.bounds, dip.x, dip.y)) { this.endHandoff(true); return }
      const dest = findTargetWindow(snap.windows, sourceRect.name, dip.x, dip.y)
      if (dest) {
        const client = clientFromPointerDip(dest, dip.x, dip.y)
        cross.dropOnWindow(dest.name, sourceIds, activeId, client.x, client.y)
        return
      }
      cross.tearOff(sourceIds, activeId, { x: Math.round(dip.x), y: Math.round(dip.y) })
    } catch (error) {
      this.failed(error)
    } finally {
      if (this.pendingDropToken === token) this.endHandoff(false)
    }
  }
  /** A popout tab dragged over the window at a client point: the compass (or empty-root preview) shows over the target under it. */
  dragOver(ids: readonly string[], x: number, y: number): boolean {
    if (!contains(bounds(this.root), x, y)) {
      if (this.external) this.cancel()
      return false
    }
    this.external = true
    this.sourceIds = new Set(ids)
    this.point = { x, y }
    this.refresh()
    return true
  }
  /** Where a popout tab dropped at a client point docks: a compass cell's group and side, empty-root center, or undefined (where it was). */
  dragDrop(x: number, y: number): { group?: DockviewGroupPanel; position: Position } | undefined {
    const empty = this.external && this.emptyTarget && contains(bounds(this.root), x, y)
    const hit = this.external ? this.hit(x, y) : undefined, target = this.target
    this.cancel()
    if (empty) return { position: 'center' }
    return hit ? { group: hit.edge ? undefined : target ?? undefined, position: hit.position } : undefined
  }
  /** Evaluates a cross-window pointer drop at the exact release client coordinates and clears external guides. */
  externalDrop(ids: readonly string[], x: number, y: number): ExternalDropResult {
    const inRoot = this.dragOver(ids, x, y)
    const empty = this.emptyTarget && inRoot
    const hit = this.hit(x, y)
    const hoveredGroup = this.target ?? undefined
    this.cancel()
    return {
      hit: empty ? { position: 'center' } : hit ? { group: hit.edge ? undefined : hoveredGroup, position: hit.position } : undefined,
      inRoot,
      hoveredGroup
    }
  }
  /** The popout tab's drag left the window, or ended elsewhere. */
  dragLeave() { if (this.external) this.cancel() }
  private resetLocal(handoff = false): void {
    const active = !!this.source || this.external
    const unmoved = !this.disposed && !handoff && !this.dropped && this.source && !('panels' in this.source)
      ? this.source.id : undefined
    const remote = this.remoteTarget
    this.remoteTarget = undefined
    this.cancelMoveFrame()
    clearTimeout(this.pendingEnd); this.pendingEnd = undefined
    clearTimeout(this.mixedDpiTimer); this.mixedDpiTimer = undefined
    this.external = false
    this.emptyTarget = false
    this.pointerId = undefined
    this.snapshot = undefined
    this.snapshotPromise = undefined
    this.useOsCursor = false
    this.cursorFresh = false
    this.mixedDpiInFlight = false
    this.mixedDpiPending = false
    this.source = null; this.target = null; this.hideCompass(); this.layer.hidden = true; this.preview.hidden = true
    if (active && !handoff) {
      try { this.dragEnded(unmoved) } catch (error) { this.failed(error) }
    }
    if (remote) {
      try { this.crossWindow?.dragLeaveWindow(remote) } catch (error) { this.failed(error) }
    }
  }
  private endHandoff(cancelled: boolean): void {
    if (this.pendingDropToken === undefined) return
    const panel = !this.disposed && cancelled ? this.pendingPanelId : undefined
    this.pendingDropToken = undefined
    this.pendingPanelId = undefined
    try { this.dragEnded(panel) } catch (error) { this.failed(error) }
  }
  private cancel = () => {
    this.dragToken++
    this.endHandoff(true)
    this.resetLocal()
  }
  dispose() {
    this.disposed = true; this.cancel(); this.disposables.forEach(value => value.dispose()); this.layer.remove()
    this.view.removeEventListener('pointermove', this.move, true); this.view.removeEventListener('pointerup', this.end, true)
    this.view.removeEventListener('pointercancel', this.pointerCancelled, true); this.doc.removeEventListener('keydown', this.key, true)
    this.view.removeEventListener('blur', this.blurred)
  }
}
