import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { DocumentService } from '../services/documents'
import type { PaneService } from '../services/panes'
import type { QueryService } from '../services/queries'
import type { LiveHandle, LiveService } from '../live/LiveService'
import type { ResultsService } from '../results/ResultsService'
import { applyLivePlan, emptyLivePlan, idleLivePlan, type LivePlanModel } from './live-model'

export interface QueryPlanState { readonly queryId: string; readonly model: LivePlanModel; readonly running: boolean; readonly note: string; readonly issue?: string; readonly released?: true }
interface Run { handle: LiveHandle; stops: Disposable[] }
const pausedNote = 'Live Plan paused while this view is hidden.'
export const maxRetainedLivePlans = 8
/** Each live snapshot belongs to a result run, independently of the mounted output and sampling policy. */
export class QueryPlansService extends SnapshotStore<Readonly<Record<string, QueryPlanState>>> implements Disposable {
  private readonly runs = new Map<string, Run>()
  // In first-sample order, independent of subscription order. Further samples keep their place.
  private readonly retained = new Set<string>()
  private disposed = false
  private readonly stops: (() => void)[]
  constructor(private live: Pick<LiveService, 'open'>, private documents: Pick<DocumentService, 'get' | 'getSnapshot' | 'subscribe'>,
    private queries: Pick<QueryService, 'getSnapshot' | 'subscribe'>, private panes: Pick<PaneService, 'livePlanVisible' | 'subscribeLiveVisibility' | 'location' | 'planOnScreen'>,
    private results: Pick<ResultsService, 'getSnapshot' | 'subscribe'>) {
    super({})
    this.stops = [queries.subscribe(() => this.sync()), documents.subscribe(() => this.sync()), results.subscribe(() => this.sync())]
  }
  private set(tab: string, state: QueryPlanState): void {
    if (this.disposed) return
    const next = { ...this.getSnapshot(), [tab]: state }
    if (state.model.statements.length) this.retained.add(tab)
    if (this.retained.size > maxRetainedLivePlans) {
      // Finished before running, off screen before on screen within each tier. Include the incoming sample.
      let victim = tab, best = Infinity
      for (const id of this.retained) {
        const plan = next[id]
        const tier = (plan.running ? 2 : 0) + (this.panes.planOnScreen(id, 'live', plan.queryId) ? 1 : 0)
        if (tier < best) { victim = id; best = tier }
        if (best === 0) break
      }
      this.retained.delete(victim)
      this.end(victim)
      next[victim] = { ...next[victim], model: emptyLivePlan, released: true, note: 'This live snapshot was released to free memory. Varia keeps captured actual plans separately.' }
    }
    this.publish(next)
  }
  private end(tab: string): void {
    const run = this.runs.get(tab)
    if (!run) return
    this.runs.delete(tab)
    for (const stop of run.stops) stop.dispose()
    run.handle.dispose()
  }
  /** A reservation before a safety prompt can be cancelled. Only Results.begin replaces the displayed run. */
  private owns(tab: string, queryId: string): boolean {
    const result = this.results.getSnapshot()[tab]
    return result?.queryId === queryId && result.status !== 'closed' && !!this.documents.get(tab)
  }
  private sync(): void {
    if (this.disposed) return
    for (const [tab, state] of Object.entries(this.getSnapshot())) {
      if (this.getSnapshot()[tab] !== state) continue
      const query = this.queries.getSnapshot()[tab]
      if (!query || !this.owns(tab, state.queryId)) {
        this.retained.delete(tab)
        this.end(tab)
        const next = { ...this.getSnapshot() }; delete next[tab]; this.publish(next)
      } else if (!query.running && state.running) {
        this.end(tab)
        const status = query.summary?.status
        const outcome = query.error ? query.error + ' Retained live statistics are partial.' : status === 'completed' || status === 'completedWithErrors'
          ? `Execution completed${status === 'completedWithErrors' ? ' with errors' : ''}. Captured actual plans replace transient statistics where available.`
          : 'Execution stopped. Retained live statistics are partial; captured actual plans are available for completed statements.'
        this.set(tab, { ...state, running: false, model: idleLivePlan(state.model),
          note: state.released ? state.note : [outcome, state.issue].filter(Boolean).join(' ') })
      }
    }
    for (const [tab, query] of Object.entries(this.queries.getSnapshot())) {
      if (!query.livePlan || query.running?.queryId !== query.livePlan.queryId || this.getSnapshot()[tab] || !this.owns(tab, query.livePlan.queryId)) continue
      const { queryId, connectionId } = query.livePlan
      const pending = { queryId, model: emptyLivePlan, running: true, note: 'Waiting for a profiled statement. Short statements may complete between samples.' }
      this.set(tab, pending)
      if (this.disposed || this.getSnapshot()[tab] !== pending) continue
      const handle = this.live.open({ source: 'query.plan', connectionId, args: { queryId }, probes: [{ probe: 'query.plan.operators', intervalMs: 1000 }] }, {
        key: 'query-plan:' + tab,
        visible: () => this.documents.getSnapshot().activeId === tab && this.panes.livePlanVisible(tab, queryId),
        popout: () => this.panes.location('plan') === 'window',
        closed: () => !this.documents.get(tab),
        connectionId: () => this.documents.get(tab)?.connectionId,
        subscribe: listener => { const a = this.documents.subscribe(listener), b = this.panes.subscribeLiveVisibility(listener); return () => { a(); b() } }
      })
      if (this.disposed || this.getSnapshot()[tab] !== pending) { handle.dispose(); continue }
      // Even an already queued callback cannot restore a released model or overwrite its notice.
      const current = () => this.runs.get(tab)?.handle === handle ? this.getSnapshot()[tab] : undefined
      const changed = () => {
        const state = current()
        if (!state) return
        const snapshot = handle.getSnapshot(), probe = snapshot.probes['query.plan.operators']
        const issue = snapshot.error?.message ?? probe?.error?.message ?? probe?.note
        const resumed = state.note === pausedNote && (snapshot.status === 'connecting' || snapshot.status === 'live')
        const note = issue ?? (snapshot.status === 'paused' ? pausedNote : resumed ? 'Waiting for the next live sample.' : undefined)
        if (note && note !== state.note) this.set(tab, { ...state, note, issue: issue ?? state.issue, model: idleLivePlan(state.model) })
      }
      const tick = handle.onTick(({ tick }) => {
        const state = current()
        if (!state) return
        const frame = tick.samples.find(s => s.probe === 'query.plan.operators')?.plan
        if (frame) {
          const model = applyLivePlan(state.model, frame)
          this.set(tab, { ...state, model, issue: undefined, note: model === state.model ? 'The retained live plan reached its display limit. Actual plans are collected separately.' : 'Live statistics are partial. Highlighted operators produced rows since the previous sample.' })
        } else if (tick.samples.length) this.set(tab, { ...state, model: idleLivePlan(state.model), note: 'Waiting for a profiled statement. Short statements may complete between samples.' })
      })
      this.runs.set(tab, { handle, stops: [tick, { dispose: handle.subscribe(changed) }] })
      changed()
    }
  }
  dispose(): void {
    this.disposed = true
    for (const stop of this.stops) stop()
    for (const tab of this.runs.keys()) this.end(tab)
    this.retained.clear()
    this.clearListeners()
    this.publish({})
  }
}
