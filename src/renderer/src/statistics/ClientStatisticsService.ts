import type { QueryResult } from '../../../shared/contracts'
import type { ClientStatisticsSample } from '../../../shared/client-statistics'
import { clientStatisticsHistoryLimit, providerMetricDefinitions } from '../../../shared/client-statistics'
import type { LocalTableData } from '../../../shared/results/local-table'
import { SnapshotStore } from '../core/store'
import type { GridViewState } from '../results/ResultsService'

export interface StatisticsRun {
  readonly queryId: string
  readonly sequence: number
  readonly scope: number
  readonly database: string
  readonly server?: string
  readonly actualPlan: boolean
  readonly livePlan?: boolean
  readonly status: QueryResult['status'] | 'running' | 'unavailable'
  readonly sample?: ClientStatisticsSample
}
/** Small, renderer-only history, independent of result buffers. Reset also excludes an already-started run. */
export class ClientStatisticsService extends SnapshotStore<Readonly<Record<string, readonly StatisticsRun[]>>> {
  private scopes = new Map<string, { key: string; scope: number; sequence: number }>()
  private readonly choices = new Map<string, string>()
  // Finished samples are immutable. Eviction and reset release their grids with the samples.
  private readonly grids = new WeakMap<StatisticsRun, GridViewState>()
  constructor() { super({}) }
  selected(tabId: string): StatisticsRun | undefined {
    const runs = this.getSnapshot()[tabId], choice = this.choices.get(tabId)
    return runs?.find(run => run.queryId === choice) ?? runs?.at(-1)
  }
  select(tabId: string, queryId: string): void {
    const snapshot = this.getSnapshot()
    if (this.choices.get(tabId) === queryId || !snapshot[tabId]?.some(run => run.queryId === queryId)) return
    this.choices.set(tabId, queryId)
    this.publish(snapshot)
  }
  gridState(run: StatisticsRun): GridViewState {
    let state = this.grids.get(run)
    if (!state) {
      state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }
      this.grids.set(run, state)
    }
    return state
  }
  begin(tabId: string, queryId: string, connectionId: string, database: string, actualPlan: boolean, server?: string, livePlan = false): void {
    const key = JSON.stringify([connectionId, database, actualPlan, livePlan]), previous = this.scopes.get(tabId)
    const context = { key, scope: previous ? previous.scope + (previous.key === key ? 0 : 1) : 1, sequence: (previous?.sequence ?? 0) + 1 }
    this.scopes.set(tabId, context)
    const run: StatisticsRun = { queryId, sequence: context.sequence, scope: context.scope, database, server, actualPlan, livePlan, status: 'running' }
    const snapshot = this.getSnapshot()
    const runs = [...snapshot[tabId] ?? [], run].slice(-clientStatisticsHistoryLimit)
    const choice = this.choices.get(tabId)
    if (choice !== undefined && !runs.some(item => item.queryId === choice)) this.choices.delete(tabId)
    this.publish({ ...snapshot, [tabId]: runs })
  }
  finish(tabId: string, queryId: string, summary?: QueryResult): void {
    const runs = this.getSnapshot()[tabId]
    if (!runs?.some(run => run.queryId === queryId && run.status === 'running')) return
    this.publish({ ...this.getSnapshot(), [tabId]: runs.map(run => run.queryId !== queryId ? run : {
      ...run, status: summary?.status ?? 'unavailable', sample: summary?.clientStatistics ?? { counters: {}, unavailable: 'No statistics summary was returned. The backend or session may have ended.' }
    }) })
  }
  sessionEnded(tabId: string): void {
    const context = this.scopes.get(tabId)
    if (context) this.scopes.set(tabId, { ...context, key: '' })
  }
  reset(tabId: string): void {
    if (!this.getSnapshot()[tabId]) return
    this.choices.delete(tabId)
    this.scopes.delete(tabId)
    const next = { ...this.getSnapshot() }; delete next[tabId]; this.publish(next)
  }
  dispose(): void { this.choices.clear(); this.scopes.clear(); this.publish({}); this.clearListeners() }
}

/** Compare only successful runs from the selected session/database/capture context. Partial runs never dilute averages. */
export function statisticsPeers(runs: readonly StatisticsRun[], selected: StatisticsRun): readonly StatisticsRun[] {
  return runs.filter(run => run.scope === selected.scope && run.status === 'completed' && run.sample && !run.sample.unavailable)
}
export function metricAverage(runs: readonly StatisticsRun[], value: (sample: ClientStatisticsSample) => number | undefined): number | undefined {
  const values = runs.flatMap(run => { const n = run.sample && value(run.sample); return n === undefined ? [] : [n] })
  return values.length ? values.reduce((sum, n) => sum + n / values.length, 0) : undefined
}

/** A run's status as the pane and the Previous column's name say it. */
export const statisticsStatusWords: Record<StatisticsRun['status'], string> = { completed: 'completed', completedWithErrors: 'completed with errors', failed: 'failed', cancelled: 'cancelled', timedOut: 'timed out', detached: 'left running', superseded: 're-attached elsewhere', running: 'running', unavailable: 'unavailable' }
const number = (value: number | undefined) => value === undefined ? 'Unavailable' : value.toLocaleString(undefined, { maximumFractionDigits: 2 })
/** The report's rows, in the provider's order, then the backend's wall time. */
const measurements: readonly { readonly label: string; readonly definition: string; readonly value: (sample: ClientStatisticsSample) => number | undefined }[] = [
  ...providerMetricDefinitions.map(([key, label, definition]) => ({ label, definition, value: (sample: ClientStatisticsSample) => sample.counters[key] })),
  { label: 'Collection wall time (ms)', definition: 'Backend wall time from just before the first batch to after all readers close. Includes server waits, provider calls, value formatting and result storage; excludes login, setup, observer collection, IPC delivery and rendering.', value: sample => sample.collectionElapsedMs }
]
/** The run before `selected` in its context (connection, session, database, plan capture), finished or not. */
export const previousRun = (runs: readonly StatisticsRun[], selected: StatisticsRun): StatisticsRun | undefined =>
  runs.filter(run => run.scope === selected.scope && run.sequence < selected.sequence && run.status !== 'running').at(-1)
/**
 * The selected run against the previous attempt in its context and its peers' mean, as the Client Statistics grid shows,
 * copies and saves it (display text: "Unavailable" where a measurement is missing). Its rows are an ordered report. The
 * figures are text columns: they are formatted in the user's locale (1.500 in German), which a JSON save must not read as
 * numbers (1.5), and a column of them also holds Unavailable and signed changes.
 */
export function statisticsTable(runs: readonly StatisticsRun[], selected: StatisticsRun): LocalTableData {
  const peers = statisticsPeers(runs, selected), previous = previousRun(runs, selected)
  return {
    columns: [
      { name: 'Measurement' }, { name: `Run ${selected.sequence}` }, { name: previous ? `Previous (run ${previous.sequence}${previous.status === 'completed' ? '' : `, ${statisticsStatusWords[previous.status]}`})` : 'Previous' },
      { name: 'Change' }, { name: `Average (${peers.length} runs)` }, { name: 'Definition' }
    ],
    rows: measurements.map(row => {
      const current = selected.sample && row.value(selected.sample), before = previous?.sample && row.value(previous.sample)
      const change = current === undefined || before === undefined ? undefined : current - before
      return [row.label, number(current), number(before), change === undefined ? 'Unavailable' : `${change > 0 ? '+' : ''}${number(change)}`, number(metricAverage(peers, row.value)), row.definition]
    })
  }
}
