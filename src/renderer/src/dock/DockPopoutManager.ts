import type { DockviewApi } from 'dockview-react'
import type { GenericPopoutLayout } from '../../../shared/dock-layout-schema'
import { popoutLimits } from '../../../shared/popouts'
import type { WorkspaceId } from '../../../shared/workspace'
import type { Disposable } from '../core/types'
import { windows, type PopoutWindowKind } from '../core/windows'
import { keptSize } from '../popouts/kept-size'
import { placeHost } from '../popouts/place'
import { PopoutMoves } from '../popouts/moves'
import { preparePopoutDocument, type PopoutDocument } from '../popouts/popout-document'

export interface DockPopoutRecord<TPopoutPaneId extends string> extends GenericPopoutLayout<TPopoutPaneId> {
  readonly window: Window
  readonly name: string
  readonly root: HTMLElement
  title(value: string): void
  dispose(): void
}

const clampSize = (value: number, min: number) =>
  Math.min(popoutLimits.maxSize, Math.max(min, Math.round(Number.isFinite(value) ? value : min)))
const clampCoordinate = (value: number) =>
  Math.min(32_000, Math.max(-32_000, Math.round(Number.isFinite(value) ? value : 0)))

export interface DockPopoutManagerConfig<TPaneId extends string, TPopoutPaneId extends TPaneId> {
  readonly workspace: WorkspaceId
  readonly paneTitles: Readonly<Record<TPaneId, string>>
  readonly canPopOut: (id: string) => id is TPopoutPaneId
  readonly windowTitle: (pane: TPaneId) => string
  readonly hosts: Readonly<Record<TPaneId, HTMLElement>>
  readonly parking: () => HTMLElement | null
  readonly attachWindow: (target: Window, scope: WorkspaceId, kind: PopoutWindowKind) => Disposable
  /** Remembers where the panes are docked and closes them there. */
  readonly undock: (ids: readonly TPaneId[]) => void
  readonly reveal: (id: TPaneId) => void
  /** The user closed a window, and its panels docked again; `active` was the one it showed. */
  readonly onWindowClosed: (active: TPaneId) => void
  /** A saved layout opened a window: what gives the keyboard its first place there, for as long as the window is open. */
  readonly onWindowRestored: (id: string, target: Window) => Disposable
  readonly onRecordsChanged: (records: readonly DockPopoutRecord<TPopoutPaneId>[]) => void
  readonly onChanged: (source: 'popout') => void
  readonly onVisibilityChanged: () => void
  readonly onError: (message: string) => void
}

/**
 * Owns child OS popout windows for one outer `DockShell` instance: opens/closes `about:blank` children tagged with
 * the shell's `WorkspaceId`, enforces the global `popoutLimits.maxWindows` cap via `WindowRegistry.popoutCount`,
 * parks pane hosts safely before window teardown, and tracks OS window moves.
 */
export class DockPopoutManager<TPaneId extends string, TPopoutPaneId extends TPaneId> {
  private _records: readonly DockPopoutRecord<TPopoutPaneId>[] = []
  private unloading = false
  private closing = false
  private closedWhileClosing: TPopoutPaneId[] = []
  private readonly moves = new PopoutMoves()

  constructor(private readonly config: DockPopoutManagerConfig<TPaneId, TPopoutPaneId>) {}

  get records(): readonly DockPopoutRecord<TPopoutPaneId>[] { return this._records }

  setUnloading(value: boolean): void { this.unloading = value }
  beginClose(): void { this.closing = true }

  recordOf(id: string): DockPopoutRecord<TPopoutPaneId> | undefined {
    return this._records.find(record => (record.panes as readonly string[]).includes(id))
  }

  private setRecords(next: readonly DockPopoutRecord<TPopoutPaneId>[]): void {
    this._records = next
    for (const record of next) record.title(this.config.windowTitle(record.active))
    this.config.onRecordsChanged(next)
    this.config.onVisibilityChanged()
    this.config.onChanged('popout')
  }

  private parkFrom(record: DockPopoutRecord<TPopoutPaneId>, id: TPaneId): void {
    const host = this.config.hosts[id]
    const parking = this.config.parking()
    if (record.root.contains(host) && parking) placeHost(host, parking)
  }

  private endWindow(record: DockPopoutRecord<TPopoutPaneId>): void {
    record.dispose()
    if (!record.window.closed) {
      record.window.close()
      if (!record.window.closed) void window.varia?.closePopout?.(record.name).catch(() => {})
    }
  }

  /** Opens a popout window for `layout`; when main refuses it (off display, cap reached) its panels dock back. */
  openWindow(layout: GenericPopoutLayout<TPopoutPaneId>, restoring: boolean): boolean {
    const { x, y, width, height } = layout.bounds
    let child: Window | null = null
    // A fresh name each time, never the layout's id: a closing window may still hold the old name.
    const name = 'varia-popout-' + crypto.randomUUID()
    try { child = window.open('about:blank', name, `left=${x},top=${y},width=${width},height=${height}`) } catch { child = null }
    let prepared: PopoutDocument | undefined, attached: Disposable | undefined
    try {
      if (!child) throw new Error('The window was refused.')
      prepared = preparePopoutDocument(child, document, this.config.windowTitle(layout.active))
      attached = this.config.attachWindow(child, this.config.workspace, 'panel')
    } catch {
      prepared?.dispose(); attached?.dispose()
      if (child && !child.closed) {
        child.close()
        if (!child.closed) void window.varia?.closePopout?.(name).catch(() => {})
      }
      if (!restoring) {
        this.config.onError('Could not open a new window for ' + layout.panes.map(id => this.config.paneTitles[id]).join(', ') + '. The panel stays in the main window.')
      }
      for (const id of layout.panes) this.config.reveal(id)
      return false
    }
    const target = child, frame = prepared, listeners = attached
    let first: Disposable | undefined
    const closed = () => this.windowClosed(layout.id)
    const resized = () => this.config.onChanged('popout')
    target.addEventListener('pagehide', closed)
    target.addEventListener('resize', resized)
    const record: DockPopoutRecord<TPopoutPaneId> = {
      id: layout.id,
      panes: [...layout.panes],
      active: layout.active,
      bounds: layout.bounds,
      window: target,
      name,
      root: frame.root,
      title: frame.setTitle,
      dispose: () => {
        target.removeEventListener('pagehide', closed)
        target.removeEventListener('resize', resized)
        first?.dispose()
        listeners.dispose()
        frame.dispose()
      }
    }
    this.setRecords([...this._records, record])
    if (restoring) first = this.config.onWindowRestored(layout.id, target)
    return true
  }

  /** The user closed a popout window: its panels dock back where they were. */
  windowClosed(id: string): void {
    const record = this._records.find(item => item.id === id)
    if (!record || this.unloading) return
    record.dispose()
    for (const pane of record.panes) this.parkFrom(record, pane)
    if (this.closing) {
      this._records = this._records.filter(item => item !== record)
      this.config.onRecordsChanged(this._records)
      this.closedWhileClosing.push(...record.panes)
      return
    }
    this.setRecords(this._records.filter(item => item !== record))
    for (const pane of record.panes) this.config.reveal(pane)
    this.config.onWindowClosed(record.active)
  }

  closeCancelled(): void {
    this.closing = false
    const panes = this.closedWhileClosing
    this.closedWhileClosing = []
    for (const pane of panes) this.config.reveal(pane)
    this.config.onVisibilityChanged()
    this.config.onChanged('popout')
  }

  /** Moves popout-capable panels into a new OS window while respecting the global panel popout cap. */
  popOut(api: DockviewApi | null, ready: boolean, ids: readonly string[], at?: { x: number; y: number }): boolean {
    const globalCount = Math.max(windows.popoutCount('panel'), this._records.length)
    if (!api || !ready || globalCount >= popoutLimits.maxWindows) return false
    const panes = ids.filter(this.config.canPopOut).filter(id => !this.recordOf(id) && api.getPanel(id))
    if (!panes.length) return false
    const first = api.getPanel(panes[0])!, box = first.group.element.getBoundingClientRect(), shownId = first.group.activePanel?.id
    const bounds = {
      x: clampCoordinate(at ? at.x - 80 : window.screenX + box.x),
      y: clampCoordinate(at ? at.y - 16 : window.screenY + box.y),
      width: clampSize(box.width, popoutLimits.minWidth),
      height: clampSize(box.height, popoutLimits.minHeight)
    }
    const active = panes.find(id => id === shownId) ?? panes[0]
    this.config.undock(panes)
    return this.openWindow({ id: crypto.randomUUID(), panes, active, bounds }, false)
  }

  /** Takes a panel out of its window (closing the window when it was the last), its content parked in main. */
  removeFromWindow(id: TPaneId): void {
    const record = this.recordOf(id)
    if (!record) return
    this.parkFrom(record, id)
    const panes = record.panes.filter(pane => pane !== id)
    if (!panes.length) {
      this.endWindow(record)
      this.setRecords(this._records.filter(item => item !== record))
      return
    }
    this.setRecords(this._records.map(item => item === record
      ? { ...record, panes, active: panes.includes(record.active) ? record.active : panes[0] }
      : item))
  }

  selectInWindow(windowId: string, pane: TPopoutPaneId): void {
    if (this._records.some(record => record.id === windowId && record.active !== pane && record.panes.includes(pane))) {
      this.setRecords(this._records.map(record => record.id === windowId ? { ...record, active: pane } : record))
    }
  }

  /** Reconciles open popout windows with a target layout being applied. */
  syncWindows(target: readonly GenericPopoutLayout<TPopoutPaneId>[]): void {
    const allowed = target.filter(item => item.panes.every(pane => this.config.canPopOut(pane)))
    const kept = this._records.filter(record => allowed.some(item => item.id === record.id && item.panes.join() === record.panes.join()))
    for (const record of this._records) {
      if (!kept.includes(record)) {
        for (const pane of record.panes) this.parkFrom(record, pane)
        this.endWindow(record)
      }
    }
    this.setRecords(kept.map(record => ({ ...record, active: allowed.find(item => item.id === record.id)!.active })))
    for (const item of allowed) {
      if (!kept.some(record => record.id === item.id)) this.openWindow(item, true)
    }
  }

  windowBounds(record: DockPopoutRecord<TPopoutPaneId>): GenericPopoutLayout<TPopoutPaneId>['bounds'] {
    const view = record.window
    if (view.closed) return record.bounds
    return {
      x: clampCoordinate(view.screenX),
      y: clampCoordinate(view.screenY),
      width: keptSize(clampSize(view.innerWidth, popoutLimits.minWidth), record.bounds.width),
      height: keptSize(clampSize(view.innerHeight, popoutLimits.minHeight), record.bounds.height)
    }
  }

  snapshot(): GenericPopoutLayout<TPopoutPaneId>[] {
    return this._records.map(record => ({
      id: record.id,
      panes: [...record.panes],
      active: record.active,
      bounds: this.windowBounds(record)
    }))
  }

  pollMoves(saved: readonly GenericPopoutLayout<TPopoutPaneId>[] | undefined): void {
    let moved = false
    for (const record of this._records) {
      if (record.window.closed) { this.windowClosed(record.id); continue }
      const now = { x: clampCoordinate(record.window.screenX), y: clampCoordinate(record.window.screenY) }
      if (this.moves.moved(record.id, now, saved?.find(item => item.id === record.id)?.bounds)) moved = true
    }
    this.moves.keep(new Set(this._records.map(record => record.id)))
    if (moved) this.config.onChanged('popout')
  }

  disposeAll(): void {
    this.unloading = true
    for (const record of this._records) this.endWindow(record)
    this._records = []
  }
}
