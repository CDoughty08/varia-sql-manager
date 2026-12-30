import { paneIds, type PaneId } from '../../../shared/layouts'
import type { QueryOutputService } from './query-output'
import { ssisPaneIds, type SsisPaneId } from '../../../shared/ssis-studio/layouts'
import { Emitter } from '../core/events'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export type GenericPaneVisibility<TPaneId extends string> = Readonly<Record<TPaneId, boolean>>
export type PaneVisibility = GenericPaneVisibility<PaneId>
export type SsisPaneVisibility = GenericPaneVisibility<SsisPaneId>
/** Where a panel is: docked in the grid, in a window of its own (a popout), or closed. */
export type PaneLocation = 'grid' | 'window' | 'closed'

const buildRecord = <TPaneId extends string, T>(ids: readonly TPaneId[], value: (id: TPaneId) => T) =>
  Object.fromEntries(ids.map(id => [id, value(id)])) as Record<TPaneId, T>

/**
 * Tracks panel visibility and dock locations (`'grid' | 'window' | 'closed'`) for any workspace's outer `DockShell`.
 */
export class GenericPaneService<TPaneId extends string> extends SnapshotStore<GenericPaneVisibility<TPaneId>> implements Disposable {
  protected readonly ids: readonly TPaneId[]
  private locations: Readonly<Record<TPaneId, PaneLocation>>
  private outerTabs: Readonly<Record<TPaneId, boolean>>
  constructor(ids: readonly TPaneId[]) {
    super(buildRecord(ids, () => false))
    this.ids = ids
    this.locations = buildRecord(ids, () => 'closed')
    this.outerTabs = buildRecord(ids, () => false)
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
  setOuterTabs(tabbed: Readonly<Record<TPaneId, boolean>>): void {
    const before = this.outerTabs
    const next = buildRecord(this.ids, id => tabbed[id])
    if (this.ids.some(id => before[id] !== next[id])) {
      this.outerTabs = next
      const current = this.getSnapshot()
      this.publish(buildRecord(this.ids, id => current[id]))
    }
  }
  location(id: TPaneId): PaneLocation { return this.locations[id] }
  hasOuterTab(id: TPaneId): boolean { return this.outerTabs[id] }
  dispose(): void { this.clearListeners() }
}

type OutputVisibility = Pick<QueryOutputService, 'onScreen' | 'hostVisible' | 'popout' | 'subscribe'>

export class PaneService extends GenericPaneService<PaneId> {
  constructor() { super(paneIds) }
  // Sampling follows logical dock selection even behind SSIS. LiveService applies the main page and workspace policies.
  private selected = false
  private readonly liveChanges = new Emitter<void>()
  private readonly livePlanViews = new Map<string, { queryId: string }>()
  private output?: OutputVisibility
  private stopOutput?: () => void
  bindOutput(output: OutputVisibility): void {
    this.stopOutput?.()
    this.output = output
    this.stopOutput = output.subscribe(() => this.liveChanges.emit())
    this.liveChanges.emit()
  }
  override set(visible: PaneVisibility, locations?: Readonly<Record<PaneId, PaneLocation>>, editorSelected = visible.editor): void {
    const changed = this.selected !== editorSelected
    this.selected = editorSelected
    super.set(visible, locations)
    if (changed) this.liveChanges.emit()
  }
  subscribeLiveVisibility = (listener: () => void): (() => void) => this.liveChanges.subscribe(listener).dispose
  editorSelected(): boolean { return this.selected }
  planPopout(tabId: string): boolean { return !!this.output?.popout(tabId) }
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
    return this.livePlanViews.get(tabId)?.queryId === queryId && !this.planPaused(tabId, 'live', queryId) && !!this.output?.hostVisible(tabId, 'plan')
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
  /** The mounted view may still be selected while its window is minimized. */
  private readonly displayedPlans = new Map<string, { kind: 'estimate' | 'live'; id: string }>()
  showPlan(tabId: string, kind: 'estimate' | 'live', id: string): Disposable {
    const view = { kind, id }
    this.displayedPlans.set(tabId, view)
    return { dispose: () => { if (this.displayedPlans.get(tabId) === view) this.displayedPlans.delete(tabId) } }
  }
  planOnScreen(tabId: string, kind: 'estimate' | 'live', id: string): boolean {
    const current = this.displayedPlans.get(tabId)
    return current?.kind === kind && current.id === id && !this.planPaused(tabId, kind, id) && !!this.output?.onScreen(tabId, 'plan')
  }
  override dispose(): void {
    this.stopOutput?.()
    this.output = undefined
    this.liveChanges.dispose()
    this.livePlanViews.clear()
    this.pausedPlans.clear()
    this.displayedPlans.clear()
    super.dispose()
  }
}

export class SsisPaneService extends GenericPaneService<SsisPaneId> {
  constructor() { super(ssisPaneIds) }
}
