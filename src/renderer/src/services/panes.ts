import { outputPaneIds, paneIds, type OutputPaneId, type PaneId } from '../../../shared/layouts'
import { ssisPaneIds, type SsisPaneId } from '../../../shared/ssis-studio/layouts'
import { Emitter } from '../core/events'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export type GenericPaneVisibility<TPaneId extends string> = Readonly<Record<TPaneId, boolean>>
export type PaneVisibility = GenericPaneVisibility<PaneId>
export type SsisPaneVisibility = GenericPaneVisibility<SsisPaneId>
/** Where a panel is: docked in the grid, in a window of its own (a popout), or closed. */
export type PaneLocation = 'grid' | 'window' | 'closed'
/** For each open output panel, the output panels in its group in tab order (itself included); a closed one has none. */
export type OutputPeers = Readonly<Record<OutputPaneId, readonly OutputPaneId[]>>

const buildRecord = <TPaneId extends string, T>(ids: readonly TPaneId[], value: (id: TPaneId) => T) =>
  Object.fromEntries(ids.map(id => [id, value(id)])) as Record<TPaneId, T>

interface LiveSelection { readonly editor: boolean; readonly plan: boolean; readonly planPage?: Document }

const noPeers: OutputPeers = { results: [], messages: [], plan: [], statistics: [] }

/** The peers store: which output panels share a group, which their toolbars tab between. */
class OutputPeerStore extends SnapshotStore<OutputPeers> {
  constructor() { super(noPeers) }
  set(peers: OutputPeers): void {
    const current = this.getSnapshot()
    if (outputPaneIds.some(id => current[id].join() !== peers[id].join())) this.publish(peers)
  }
  dispose(): void { this.clearListeners() }
}

/**
 * Tracks panel visibility and dock locations (`'grid' | 'window' | 'closed'`) for any workspace's outer `DockShell`.
 */
export class GenericPaneService<TPaneId extends string> extends SnapshotStore<GenericPaneVisibility<TPaneId>> implements Disposable {
  protected readonly ids: readonly TPaneId[]
  private locations: Readonly<Record<TPaneId, PaneLocation>>
  constructor(ids: readonly TPaneId[]) {
    super(buildRecord(ids, () => false))
    this.ids = ids
    this.locations = buildRecord(ids, () => 'closed')
  }
  set(visible: GenericPaneVisibility<TPaneId>, locations?: Readonly<Record<TPaneId, PaneLocation>>): void {
    const before = this.locations
    if (locations) this.locations = buildRecord(this.ids, id => locations[id])
    const current = this.getSnapshot()
    const locationChanged = this.ids.some(id => before[id] !== this.locations[id])
    if (locationChanged || this.ids.some(id => current[id] !== visible[id])) {
      this.publish(buildRecord(this.ids, id => visible[id]))
    }
  }
  location(id: TPaneId): PaneLocation { return this.locations[id] }
  dispose(): void { this.clearListeners() }
}

/**
 * SQL Workbench's panel visibility service: extends `GenericPaneService` with output-group peer tracking and
 * output-tab selection.
 */
export class PaneService extends GenericPaneService<PaneId> {
  readonly peers = new OutputPeerStore()
  constructor() { super(paneIds) }
  // Sampling follows logical dock selection even behind SSIS. LiveService applies the main page and workspace policies.
  private live: LiveSelection = { editor: false, plan: false }
  private readonly liveChanges = new Emitter<void>()
  private readonly livePlanViews = new Map<string, { queryId: string }>()
  private readonly planWindowChanged = () => this.liveChanges.emit()
  override set(visible: PaneVisibility, locations?: Readonly<Record<PaneId, PaneLocation>>, peers?: OutputPeers, live: LiveSelection = visible): void {
    const before = this.live, location = this.location('plan')
    this.live = live
    if (before.planPage !== live.planPage) {
      before.planPage?.removeEventListener('visibilitychange', this.planWindowChanged)
      live.planPage?.addEventListener('visibilitychange', this.planWindowChanged)
    }
    if (peers) this.peers.set(peers)
    super.set(visible, locations)
    if (before.editor !== live.editor || before.plan !== live.plan || before.planPage !== live.planPage || location !== this.location('plan')) this.liveChanges.emit()
  }
  subscribeLiveVisibility = (listener: () => void): (() => void) => this.liveChanges.subscribe(listener).dispose
  editorSelected(): boolean { return this.live.editor }
  selectLivePlan(tabId: string, queryId: string): () => void {
    const view = { queryId }
    this.livePlanViews.set(tabId, view)
    this.liveChanges.emit()
    return () => {
      if (this.livePlanViews.get(tabId) !== view) return
      this.livePlanViews.delete(tabId)
      this.liveChanges.emit()
    }
  }
  livePlanVisible(tabId: string, queryId: string): boolean {
    if (!this.live.plan || this.livePlanViews.get(tabId)?.queryId !== queryId || this.planPaused(tabId, 'live', queryId)) return false
    const page = this.live.planPage
    return this.location('plan') !== 'window' || (!!page?.defaultView && !page.defaultView.closed && page.visibilityState === 'visible')
  }
  // A pressure placeholder cannot display samples and should not outrank a usable view on eviction.
  private readonly pausedPlans = new Map<string, { kind: 'estimate' | 'live'; id: string }>()
  pausePlan(tabId: string, kind: 'estimate' | 'live', id: string): () => void {
    const view = { kind, id }
    this.pausedPlans.set(tabId, view)
    this.liveChanges.emit()
    return () => {
      if (this.pausedPlans.get(tabId) !== view) return
      this.pausedPlans.delete(tabId)
      this.liveChanges.emit()
    }
  }
  private planPaused(tabId: string, kind: 'estimate' | 'live', id: string): boolean {
    const paused = this.pausedPlans.get(tabId)
    return paused?.kind === kind && paused.id === id
  }
  /** The mounted plan view. Its tab can stay selected beside another output panel, even after its window is minimized. */
  private readonly displayedPlans = new Map<string, { kind: 'estimate' | 'live'; id: string }>()
  showPlan(tabId: string, kind: 'estimate' | 'live', id: string): Disposable {
    const view = { kind, id }
    this.displayedPlans.set(tabId, view)
    return { dispose: () => { if (this.displayedPlans.get(tabId) === view) this.displayedPlans.delete(tabId) } }
  }
  planOnScreen(tabId: string, kind: 'estimate' | 'live', id: string): boolean {
    const current = this.displayedPlans.get(tabId)
    return current?.kind === kind && current.id === id && !this.planPaused(tabId, kind, id) && this.onScreen('plan')
  }
  // Minimize and restore change which selected panels are on screen without changing the dock layout.
  private readonly ownerChanges = new Emitter<void>()
  subscribeResultsVisibility = (listener: () => void): (() => void) => {
    const stop = this.subscribe(listener), owner = this.ownerChanges.subscribe(listener)
    return () => { stop(); owner.dispose() }
  }
  resultsVisibilityChanged(): void { this.ownerChanges.emit() }
  private selector?: (id: OutputPaneId) => void
  private windowVisible?: (id: OutputPaneId) => boolean
  /** A selected panel may be in a minimized window. Resolve the owner on demand after any dock changes. */
  onScreen(id: OutputPaneId): boolean { return this.getSnapshot()[id] && (this.windowVisible?.(id) ?? true) }
  /** The dock workspace's way to show an output panel's tab in its group (`select`), set while it is mounted. */
  bindSelector(selector: (id: OutputPaneId) => void, windowVisible?: (id: OutputPaneId) => boolean): Disposable {
    this.selector = selector
    this.windowVisible = windowVisible
    return { dispose: () => { if (this.selector === selector) { this.selector = undefined; this.windowVisible = undefined } } }
  }
  /**
   * Shows an output panel in place of the output panel its group shows: an output toolbar's tab, or the active query's
   * view changing. A group that shows another kind of panel (one the output panel was tabbed with) is left as it is.
   */
  select(id: OutputPaneId): void { this.selector?.(id) }
  /** Whether any output panel is showing. */
  outputShowing(): boolean { const visible = this.getSnapshot(); return outputPaneIds.some(id => visible[id]) }
  override dispose(): void {
    this.live.planPage?.removeEventListener('visibilitychange', this.planWindowChanged)
    this.live = { editor: false, plan: false }
    this.liveChanges.dispose()
    this.livePlanViews.clear(); this.pausedPlans.clear()
    super.dispose(); this.peers.dispose(); this.ownerChanges.dispose(); this.displayedPlans.clear()
  }
}

export class SsisPaneService extends GenericPaneService<SsisPaneId> {
  constructor() { super(ssisPaneIds) }
}
