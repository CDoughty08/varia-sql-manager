import type { SettingsValues } from '../../../shared/settings/catalog'
import { focusWindowOf } from '../core/focus'
import type { EventBus } from '../core/events'
import { SnapshotStore } from '../core/store'
import { isQueryDocument } from '../documents'
import type { PageVisibility } from '../live/LiveService'
import type { QueryPlansService } from '../plans/QueryPlansService'
import { OutputSplitDefaults, type OutputPosition } from '../results/output-split'
import { availableViews, outputViewOf } from '../results/output-view'
import type { OutputViewName, PanelRequest, ResultsService, TabResults } from '../results/ResultsService'
import { isRunError } from '../results/status'
import type { DocumentService } from './documents'
import type { EditorGroupService } from './editor-groups'
import type { PaneService } from './panes'
import type { QueryService } from './queries'
import type { WorkspaceService } from './workspace'

interface Sources {
  readonly documents: DocumentService
  readonly queries: QueryService
  readonly results: ResultsService
  readonly queryPlans?: QueryPlansService
  readonly editorGroups?: EditorGroupService
  readonly panes?: PaneService
  readonly workspace?: WorkspaceService
  readonly events: EventBus
  readonly page?: PageVisibility
  navigate(id: string): void
  finish?(id: string, queryId: string, show: () => void, revision: () => number): void
}

export type GridFlag = 'cellPreview' | 'columnProfile' | 'columnProfileSelectedOnly' | 'rowSize'
export type GridSetting = GridFlag | 'layout' | 'whitespace' | 'sortText' | 'columnProfileWidth' | 'cellPreviewWidth'
export type GridSettingValue<K extends GridSetting> = SettingsValues[`queryResults.grid.${K}`]
type GridSettings = { [K in GridSetting]: GridSettingValue<K> }

export interface FoldedState { readonly open?: PanelRequest['panel'] }

export interface OutputSnapshot {
  /** Only explicit choices are kept. Untouched settings continue to follow Options. */
  readonly grid?: Readonly<Partial<GridSettings>>
  /** The height the user gave the open Messages strip, kept whole when a short pane shows less of it. Undefined sizes it automatically. */
  readonly stripHeight?: number
  /** Set while the pane is too narrow for its side panels and they are folded into buttons, with the one open over the grid. */
  readonly folded?: FoldedState
  readonly shown: boolean
  readonly position: OutputPosition
  readonly available: readonly OutputViewName[]
  readonly view?: OutputViewName
  readonly visible: boolean
  readonly unread: boolean
  readonly error: boolean
}

export function gridSetting<K extends GridSetting>(state: OutputSnapshot, settings: SettingsValues, key: K): GridSettingValue<K> {
  return state.grid?.[key] ?? settings[`queryResults.grid.${key}`]
}

/** Whether a side panel that is on can be seen: folded away, only the one open over the grid can. */
export const panelShown = (folded: FoldedState | undefined, panel: PanelRequest['panel'], on: boolean): boolean => on && (!folded || folded.open === panel)

const initial: OutputSnapshot = { shown: false, position: 'below', available: [], visible: false, unread: false, error: false }
interface Slot {
  state: OutputSnapshot
  split: ReturnType<OutputSplitDefaults['forQuery']>
  revision: number
  previous?: TabResults
  statistics?: unknown
  estimateState?: unknown
  liveState?: unknown
  messageError?: boolean
  page?: Document
  mount?: { windowId?: string }
  selected?: boolean
  popped?: boolean
  root?: HTMLElement
  estimate?: string
  silent?: string
}

// The query owns the choice and geometry even when there is no React tree or editor dock.
// The root identifies the one mounted presentation, never a second source of selection.
export class QueryOutputService extends SnapshotStore<number> {
  readonly splitDefaults = new OutputSplitDefaults()
  private readonly slots = new Map<string, Slot>()
  private sources?: Sources
  constructor() { super(0) }

  get(id: string): OutputSnapshot { return this.slots.get(id)?.state ?? initial }
  root(id: string): HTMLElement | undefined { return this.slots.get(id)?.root }
  popout(id: string): boolean { return !!this.sources?.editorGroups?.isPoppedOut(id) }
  private slot(id: string): Slot | undefined {
    const doc = this.sources?.documents.get(id)
    if (!isQueryDocument(doc)) return
    let slot = this.slots.get(id)
    if (!slot) {
      slot = { state: initial, split: this.splitDefaults.forQuery(doc?.multiMode === 'cross'), revision: 0 }
      this.slots.set(id, slot)
    }
    return slot
  }
  split(id: string) { return this.slot(id)?.split }
  setGridSetting<K extends GridSetting>(id: string, key: K, value: GridSettings[K] | undefined): void {
    const slot = this.slot(id)
    if (!slot || slot.state.grid?.[key] === value) return
    const grid: Partial<GridSettings> = { ...slot.state.grid }
    if (value === undefined) delete grid[key]
    else grid[key] = value
    slot.state = { ...slot.state, grid }
    if (key === 'cellPreview' && value === false) this.sources!.results.clearPreview(id)
    if (key === 'sortText') this.sources!.results.resort(id)
    if (key === 'layout') this.sources!.results.refreshContext()
    this.publish(this.getSnapshot() + 1)
  }
  /** The mounted rail says its panels are folded, and which one is open, until the returned function is called. */
  foldPanels(id: string, open: PanelRequest['panel'] | undefined): () => void {
    const slot = this.slot(id)
    if (!slot) return () => {}
    const folded: FoldedState = { open }
    slot.state = { ...slot.state, folded }
    this.publish(this.getSnapshot() + 1)
    return () => {
      if (slot.state.folded !== folded) return
      slot.state = { ...slot.state, folded: undefined }
      this.publish(this.getSnapshot() + 1)
    }
  }
  setStripHeight(id: string, stripHeight: number | undefined): void {
    const slot = this.slot(id)
    if (!slot || slot.state.stripHeight === stripHeight) return
    slot.state = { ...slot.state, stripHeight }
    this.publish(this.getSnapshot() + 1)
  }
  private selected(id: string, slot: Slot): boolean {
    const { editorGroups, panes } = this.sources!
    const group = editorGroups?.groupOf(id)
    if (!slot.page || group && (group.hidden || group.active !== id || group.windowId !== slot.mount?.windowId)) return false
    if (group?.windowId) return slot.page.visibilityState !== 'hidden' && !slot.page.defaultView?.closed
    return !panes || panes.editorSelected()
  }
  hostVisible(id: string, view: OutputViewName): boolean {
    const slot = this.slots.get(id)
    return !!slot && slot.state.shown && slot.state.view === view && this.selected(id, slot)
  }
  onScreen(id: string, view?: OutputViewName): boolean {
    const state = this.get(id)
    return state.shown && state.visible && (!view || view === state.view)
  }
  mount(id: string, page: Document, windowId?: string): () => void {
    const slot = this.slot(id)
    if (!slot) return () => {}
    const mount = { windowId }
    slot.mount = mount
    slot.page = page
    const refresh = () => this.refresh(id)
    page.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      page.removeEventListener('visibilitychange', refresh)
      if (slot.mount === mount) { slot.page = undefined; slot.mount = undefined; refresh() }
    }
  }
  register(id: string, element: HTMLElement): () => void {
    const slot = this.slot(id)
    if (slot) slot.root = element
    return () => { if (slot?.root === element) slot.root = undefined }
  }
  show(id: string, view?: OutputViewName): void {
    const slot = this.slot(id)
    if (!slot) return
    if (view && slot.state.available.includes(view)) this.sources!.results.setView(id, view)
    this.refresh(id, true)
  }
  raise(id: string): void {
    if (this.sources?.documents.getSnapshot().activeId !== id) return
    if (!this.sources.editorGroups?.revealDocument(id)) focusWindowOf(this.slots.get(id)?.page)
  }
  reveal(id: string, view?: OutputViewName, current: () => boolean = () => true): boolean {
    if (!current()) return false
    const slot = this.slot(id)
    if (!slot) return false
    ++slot.revision
    this.sources!.navigate(id)
    if (!current() || !this.sources?.documents.get(id)) return false
    this.show(id, view)
    return current() && this.slot(id) === slot
  }
  hide(id: string): void {
    const slot = this.slot(id)
    if (!slot) return
    ++slot.revision
    this.refresh(id, false)
  }
  togglePosition(id: string): void {
    const slot = this.slot(id)
    if (!slot || this.sources?.documents.get(id)?.multiMode === 'cross') return
    slot.split.choose(slot.split.show() === 'right' ? 'below' : 'right')
    this.refresh(id, undefined, false, slot.split.show())
  }
  private refresh(id: string, show?: boolean, changed = false, preferred?: OutputPosition): void {
    const slot = this.slots.get(id), sources = this.sources
    if (!slot || !sources) return
    const { results, queries, queryPlans, workspace, page } = sources
    const tab = results.getSnapshot()[id], estimate = queries.getSnapshot()[id]?.estimated
    const liveState = queryPlans?.getSnapshot()[id], live = !!liveState
    const stats = queries.statistics.getSnapshot()[id]
    const previous = slot.previous
    const content = changed || tab && (tab.queryId !== previous?.queryId || tab.messages !== previous.messages
      || tab.rowsRead !== previous.rowsRead || tab.sets !== previous.sets || tab.status !== previous.status
      || tab.announced !== previous.announced || tab.completedBatches !== previous.completedBatches)
      || stats !== slot.statistics && stats?.some(sample => sample.status !== 'running')
      || liveState && liveState !== slot.liveState && !liveState.released
    if (tab?.messages !== previous?.messages) slot.messageError = tab?.messages.some(isRunError)
    slot.estimateState = estimate
    slot.liveState = liveState
    slot.previous = tab
    slot.statistics = stats
    const before = slot.state, shown = show ?? before.shown
    const position = preferred ?? (shown ? slot.split.show() : before.position)
    const selected = this.selected(id, slot), popped = this.popout(id)
    const visible = selected && (popped || !page?.hidden() && workspace?.active !== 'ssis')
    const available = availableViews(tab, estimate, live, stats)
    const view = outputViewOf(tab, estimate, live, available)
    const unread = !!available.length && !(visible && shown) && !!(content || before.unread)
    const error = !!(estimate?.error && !estimate.released || slot.messageError)
    const unchanged = selected === slot.selected && popped === slot.popped && visible === before.visible && shown === before.shown && view === before.view && position === before.position &&
      unread === before.unread && error === before.error && available.length === before.available.length &&
      available.every((name, index) => name === before.available[index])
    if (!unchanged) {
      slot.selected = selected
      slot.popped = popped
      slot.state = { ...before, visible, shown, view, position, unread, error, available }
      this.publish(this.getSnapshot() + 1)
    }
    // Clear an obsolete manual selection in the model too. A later statistics sample
    // must not take focus just because the user had selected statistics before reset.
    if (slot.state.view === view && tab?.manualView && !available.includes(tab.view))
      results.clearMissingView(id, tab, outputViewOf(tab, undefined, live, available) ?? 'messages')
    if (estimate?.view && !available.includes(estimate.view) && queries.getSnapshot()[id]?.estimated === estimate)
      queries.selectEstimateView(id, 'plan')
  }

  bind(sources: Sources): () => void {
    this.sources = sources
    const { results, queries, events, editorGroups, panes, workspace, page, queryPlans } = sources
    const content = () => {
      // Each store preserves the other tabs' snapshot references. Only re-evaluate
      // ownership and view availability for tabs with a changed input.
      const tabs = results.getSnapshot(), states = queries.getSnapshot()
      const stats = queries.statistics.getSnapshot(), plans = queryPlans?.getSnapshot()
      for (const source of [tabs, states, stats, plans]) if (source)
        for (const id in source) if (!this.slots.has(id)) this.slot(id)
      this.slots.forEach((slot, id) => {
        if (slot.previous !== tabs[id] || slot.estimateState !== states[id]?.estimated ||
          slot.statistics !== stats[id] || slot.liveState !== plans?.[id]) this.refresh(id)
      })
    }
    const layout = () => this.slots.forEach((_, id) => this.refresh(id))
    const registration = events.subscribe(event => {
      if (!('tabId' in event) || !event.tabId) return
      const id = event.tabId
      if (event.type === 'documents.closed') {
        if (this.slots.delete(id)) this.publish(this.getSnapshot() + 1)
        return
      }
      if (!event.type.startsWith('query.')) return
      const slot = this.slot(id)
      if (!slot) return
      switch (event.type) {
        case 'query.started':
          if (results.getSnapshot()[id]?.queryId !== event.queryId) return
          slot.silent = event.passive ? event.queryId : undefined
          this.refresh(id, event.passive ? undefined : true, true)
          break
        case 'query.finished': {
          const tab = results.getSnapshot()[id]
          if (!tab || tab.queryId !== event.queryId || tab.status === 'closed') return
          this.refresh(id, undefined, true)
          if (slot.silent === event.queryId) return
          if (sources.finish) sources.finish(id, event.queryId, () => this.show(id), () => slot.revision)
          else this.show(id)
          break
        }
        case 'query.estimateStarted':
          slot.estimate = queries.getSnapshot()[id]?.estimated?.requestId
          this.refresh(id, true, true)
          break
        case 'query.estimateFinished':
          if (slot.estimate === event.requestId && queries.getSnapshot()[id]?.estimated?.requestId === event.requestId)
            this.refresh(id, undefined, true)
          break
        case 'query.outputSelected':
          ++slot.revision
          this.refresh(id, true)
          break
        case 'query.note':
          if (event.direct) this.show(id, 'messages')
          this.refresh(id, undefined, true)
          break
      }
    })
    const stops = [results.subscribe(content), queries.subscribe(content), queries.statistics.subscribe(content),
      queryPlans?.subscribe(content), panes?.subscribe(layout), editorGroups?.subscribe(layout), workspace?.subscribe(layout), page?.subscribe(layout)]
    content()
    return () => {
      registration.dispose()
      for (const stop of stops) stop?.()
      this.slots.clear()
      this.clearListeners()
      this.sources = undefined
    }
  }
}
