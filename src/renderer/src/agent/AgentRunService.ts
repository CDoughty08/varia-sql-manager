// A fixed tab asks only for the observed Agent history row. A later outcome may promote the key, never replace the run.
import type { VariaApi } from '../../../shared/contracts'
import { agentHistoryProbe, agentHistorySource, historyRunKeySchema, historyRunKeyText, isHistoryMessageCut, parseHistoryRunDate, type HistoryRunKey } from '../../../shared/agent/history'
import { failedStep, fixedJobHistoryArgs, runIsInProgress, sameRun, type JobHistoryRun, type JobHistoryStep, type JobUsual } from '../../../shared/agent/job-history'
import { displayText } from '../../../shared/explorer/refs'
import { liveProbes } from '../../../shared/live/catalog'
import { onUnexpectedError } from '../core/errors'
import { findInWindows, listFocus } from '../core/focus'
import { placeRunTab } from '../services/run-tab-placement'
import type { ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { select } from '../grid/selection'
import { documentOwner, type AppliedTick, type LiveHandle, type LiveService, type LiveTable } from '../live/LiveService'
import type { GridViewState } from '../results/ResultsService'
import type { LiveConnection } from '../services/connections'
import { CustomDocumentTargets, type CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { EditorGroupService } from '../services/editor-groups'
import type { PaneService } from '../services/panes'
import { cells, jobHistoryText, runOf, stepOf, usualOf, type JobHistoryMessage } from './JobHistoryService'

const spec = liveProbes[agentHistoryProbe]
const probe = agentHistoryProbe
const noMatch = 'The selected history row is missing, incomplete or no longer uniquely identifies this run.'
const cut = 'The history limit prevented verification of this run. Refresh or check Job Activity Monitor.'

export interface AgentRunDetail {
  readonly run: JobHistoryRun
  readonly steps: readonly JobHistoryStep[]
  readonly usual?: JobUsual
}

export interface AgentRunState {
  readonly id: string
  readonly connectionId?: string
  readonly server: string
  readonly label: string
  readonly jobName: string
  /** The observed instance and the canonical key. They differ only after an outcome arrives. */
  readonly requested: HistoryRunKey
  /** A recycled instance after a restore must not turn an observed step into a different row. */
  readonly observed?: Pick<JobHistoryStep, 'stepId' | 'started'>
  readonly run: HistoryRunKey
  readonly aliases: readonly HistoryRunKey[]
  readonly status: 'hidden' | 'loading' | 'running' | 'paused' | 'finished' | 'disconnected' | 'unavailable' | 'duplicate'
  readonly detail?: AgentRunDetail
  readonly selected?: number
  readonly message?: JobHistoryMessage
  readonly grid: GridViewState
  readonly sampledAt?: number
  readonly reason?: string
  readonly ownerId?: string
}

export function focusAgentRun(id: string): void { listFocus(findInWindows(`[data-agent-run="${CSS.escape(id)}"]`))?.focus() }

interface AgentRunOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'agentHistoryMessage' | 'cancelObjectActions' | 'writeClipboardText'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'activate' | 'get' | 'registerProvider' | 'subscribe' | 'getSnapshot' | 'update'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  readonly groups?: EditorGroupService
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly notify?: (toast: ToastInput) => void
  readonly viewActivity: (connectionId: string, jobId: string, jobName: string) => void
  readonly focus?: (id: string) => void
}

interface ActiveRead {
  readonly handle: LiveHandle
  readonly connectionId: string
  readonly generation: number
  readonly close: () => void
  read: number
}

/** Both tables must be from this tick. The live handle may still retain a previous table after a partial budget error. */
export function sampleTable(handle: LiveHandle, tick: AppliedTick['tick'], index: number): LiveTable | undefined {
  const samples = tick.samples.filter(sample => sample.probe === probe)
  if (samples.length !== 1) return
  const entries = samples[0].tables?.filter(entry => entry.table === index)
  const table = handle.table(probe, index)
  if (!table || entries?.length !== 1 || entries[0].revision !== table.revision
    || entries[0].descriptor.resultId !== table.descriptor.resultId || entries[0].descriptor.generation !== table.descriptor.generation) return
  return table
}

export async function fixedDetail(state: Pick<AgentRunState, 'requested' | 'run'>, runs: LiveTable, steps: LiveTable, usual?: LiveTable): Promise<AgentRunDetail | undefined> {
  if (runs.descriptor.truncated || steps.descriptor.truncated || runs.descriptor.rowsAvailable !== 1
    || steps.descriptor.rowsAvailable > spec.tables![1].rowCap!) return
  const [head, members, durations] = await Promise.all([
    cells(runs, 0, 1), cells(steps, 1, spec.tables![1].rowCap!), cells(usual, 3, spec.tables![3].rowCap!)
  ])
  const row = head.rows[0], run = row && runOf(row)
  if (!run || !run.outcome || head.incomplete || members.incomplete || head.total !== 1 || head.rows.length !== 1 || members.total !== members.rows.length || !members.total
    || row('runJobId').toLowerCase() !== state.requested.job.toLowerCase() || run.key.job !== state.requested.job.toLowerCase()
    || (!sameRun(state.requested, state.run) && !sameRun(state.run, run.key))) return
  const key = historyRunKeyText(run.key)
  const seen = new Set<number>()
  const rows: JobHistoryStep[] = []
  let outcome: JobHistoryStep | undefined
  for (const member of members.rows) {
    const step = stepOf(member)
    if (member('stepJobId').toLowerCase() !== run.key.job || member('stepRunKey').toLowerCase() !== key
      || !/^\d+$/.test(member('stepId')) || !Number.isSafeInteger(step.stepId) || step.stepId > 2147483647
      || !/^\d+$/.test(member('stepInstance')) || !Number.isSafeInteger(step.instance) || step.instance < 1 || step.instance > 2147483647 || seen.has(step.instance)) return
    if (step.stepId === 0) {
      if (outcome || step.instance !== run.key.instance || step.outcome !== run.outcome) return
      outcome = step
    }
    seen.add(step.instance)
    rows.push(step)
  }
  if (!seen.has(state.requested.instance) || !seen.has(run.key.instance)
    || !/^\d+$/.test(row('runSteps')) || Number(row('runSteps')) !== rows.length - (outcome ? 1 : 0)
    || (!!outcome === runIsInProgress(run)) || (!outcome && !sameRun(run.key, state.requested))) return
  // Stable order keeps a selected step in place as new steps and then the outcome appear.
  rows.sort((a, b) => a.instance - b.instance)
  return { run, steps: rows, usual: durations.incomplete || usual?.descriptor.truncated ? undefined : usualOf(durations.rows) }
}

const tabTitle = (name: string, instance: number, label: string) => `${displayText(name)} · #${instance} - ${displayText(label)}`
const unique = (keys: readonly HistoryRunKey[]) => [...new Map(keys.map(key => [historyRunKeyText(key), key])).values()]

export class AgentRunService extends SnapshotStore<{ readonly documents: Readonly<Record<string, AgentRunState>> }> implements CustomDocumentProvider, Disposable {
  readonly kind = 'agentRun' as const
  readonly saves = false
  readonly inSaveAll = false
  private readonly bindings: CustomDocumentTargets
  private readonly registration: Disposable
  private readonly stopFollowing: () => void
  private readonly opening = new Set<string>()
  private readonly reads = new Map<string, ActiveRead>()
  private readonly messageReads = new Map<string, string>()
  private readonly generations = new Map<string, number>()
  private readonly legacy = new Map<string, number>()
  private disposed = false

  constructor(private readonly options: AgentRunOptions) {
    super({ documents: {} })
    this.bindings = new CustomDocumentTargets(options)
    this.registration = options.documents.registerProvider(this)
    const follow = () => this.following()
    const stopConnections = options.connections.subscribe(follow)
    const stopVisible = documentOwner('', options.documents, options.panes, options.groups).subscribe(follow)
    this.stopFollowing = () => { stopConnections(); stopVisible() }
  }

  get(id?: string): AgentRunState | undefined { return id === undefined ? undefined : this.getSnapshot().documents[id] }

  find(connectionId: string, run: HistoryRunKey): AgentRunState | undefined {
    const connection = this.live(connectionId)
    if (!connection) return
    return Object.values(this.getSnapshot().documents).find(state => !state.ownerId && state.aliases.some(alias => sameRun(alias, run))
      && this.bound(state, connection))
  }

  openBeside(sourceId: string, connectionId: string, run: HistoryRunKey, jobName: string, stillSelected: () => boolean = () => true, selected?: number): string {
    const connection = this.live(connectionId)
    const valid = () => !!connection && this.live(connectionId)?.generation === connection.generation
      && this.options.documents.get(sourceId)?.connectionId === connectionId && stillSelected()
    if (!valid()) throw new Error('The selected job run changed. Select it again.')
    return placeRunTab({
      groups: this.options.groups, sourceId, existingId: this.find(connectionId, run)?.id, valid,
      create: () => this.open(connectionId, run, jobName, selected), activate: id => this.options.documents.activate(id), notify: this.options.notify
    })
  }

  open(connectionId: string, run: HistoryRunKey, jobName: string, selected?: number): string {
    if (this.disposed) throw new Error('The Agent run view is not available.')
    if (!historyRunKeySchema.safeParse(run).success) throw new Error('Choose a job run with an available history row.')
    const connection = this.live(connectionId)
    if (!connection) throw new Error('Connect to the server first.')
    const found = this.find(connectionId, run)
    if (found) {
      this.options.documents.activate(found.id)
      return found.id
    }
    const target = this.options.targetIdOf?.(connectionId)
    const key = JSON.stringify([target ?? connectionId, historyRunKeyText(run)])
    if (this.opening.has(key)) throw new Error('This run is already opening.')
    this.opening.add(key)
    try {
      const label = connection.displayName || connection.server
      const requested = { job: run.job.toLowerCase(), instance: run.instance }
      const { id } = this.options.documents.openCustom(this.kind, tabTitle(jobName, requested.instance, label), connectionId, 'msdb')
      this.bindings.bind(id, connectionId)
      if (!target) this.legacy.set(id, connection.generation)
      this.publish({ documents: { ...this.getSnapshot().documents, [id]: {
        id, connectionId, server: connection.server, label, jobName, requested, run: requested, aliases: [requested], selected,
        grid: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }, status: 'hidden'
      } } })
      this.following()
      return id
    } finally { this.opening.delete(key) }
  }

  private live(connectionId?: string): LiveConnection | undefined {
    return this.options.connections.getSnapshot().find(item => item.id === connectionId && !item.lost
      && (!item.lifecycle || item.lifecycle.state === 'connected'))
  }

  private bound(state: AgentRunState, connection: LiveConnection): boolean {
    return this.options.documents.get(state.id)?.connectionId === connection.id && this.bindings.matchesConnection(state.id, connection.id)
      && (!this.legacy.has(state.id) || this.legacy.get(state.id) === connection.generation)
  }

  private connection(id: string): LiveConnection | undefined {
    const state = this.get(id), connection = this.live(this.options.documents.get(id)?.connectionId)
    return state && connection && this.bound(state, connection) ? connection : undefined
  }

  private owner(id: string) {
    return documentOwner(id, this.options.documents, this.options.panes, this.options.groups)
  }

  private following(): void {
    if (this.disposed) return
    for (const id of Object.keys(this.getSnapshot().documents)) {
      const state = this.get(id)
      if (!state || !this.options.documents.get(id)) continue
      const connection = this.connection(id), visible = this.owner(id).visible()
      if (!connection) {
        this.release(id)
        this.generations.delete(id)
        if (state.status !== 'disconnected' || (!visible && state.detail)) this.patch(id, {
          status: 'disconnected', connectionId: undefined, message: undefined, detail: visible ? state.detail : undefined
        })
        continue
      }
      const changed = state.connectionId !== connection.id || this.generations.get(id) !== connection.generation
      const winner = changed || state.ownerId ? this.find(connection.id, state.run) : undefined
      if (winner && winner.id !== id) {
        if (state.ownerId !== winner.id || state.status !== 'duplicate') this.redirect(state, winner)
        continue
      }
      this.generations.set(id, connection.generation)
      if (!visible || changed || state.status === 'duplicate') {
        this.release(id)
        const status = state.status === 'paused' && !changed ? 'paused' : 'hidden'
        if (changed || state.status !== status || state.detail) this.patch(id, {
          status, connectionId: connection.id,
          ownerId: undefined, detail: undefined, message: undefined, sampledAt: undefined, reason: undefined
        })
      }
      if (visible && this.get(id)?.status === 'hidden') this.attach(id, connection)
    }
  }

  private release(id: string): void {
    this.releaseMessage(id)
    const read = this.reads.get(id)
    this.reads.delete(id)
    read?.close()
  }

  private attach(id: string, connection: LiveConnection): void {
    const state = this.get(id)
    if (this.disposed || !state || state.ownerId || !this.owner(id).visible() || !this.bound(state, connection)) return
    this.release(id)
    this.patch(id, { status: 'loading', message: undefined, reason: undefined })
    const owner = this.owner(id)
    const handle = this.options.live.open({
      connectionId: connection.id, source: agentHistorySource, args: fixedJobHistoryArgs(state.requested),
      probes: [{ probe, intervalMs: spec.intervalMs.default }]
    }, { ...owner, key: 'agent-run:' + id, connectionId: () => this.connection(id)?.id })
    const ticks = handle.onTick(applied => { void this.sample(id, read, applied) })
    const stop = handle.subscribe(() => this.watch(id, read))
    const read: ActiveRead = {
      handle, connectionId: connection.id, generation: connection.generation, read: 0,
      close: () => { stop(); ticks.dispose(); handle.dispose() }
    }
    this.reads.set(id, read)
    this.watch(id, read)
  }

  private current(id: string, read: ActiveRead): boolean {
    const connection = this.connection(id)
    return !this.disposed && this.reads.get(id) === read && this.owner(id).visible()
      && connection?.id === read.connectionId && connection.generation === read.generation
  }

  private watch(id: string, read: ActiveRead): void {
    if (!this.current(id, read)) return
    const snap = read.handle.getSnapshot(), history = snap.probes[probe]
    if (snap.status === 'ended' || snap.status === 'lost' || history?.error || snap.error || history?.state === 'unavailable' || history?.state === 'stale'
      || (history?.state === 'limited' && (history.reason === 'BUSY' || history.reason === 'BUDGET'))) {
      this.unavailable(id, snap.ended?.message ?? history?.error?.message ?? snap.error?.message ?? history?.note
        ?? (history?.state === 'stale' ? 'The run has stopped updating. Refresh to check again.' : jobHistoryText.failed))
    }
  }

  private unavailable(id: string, reason: string): void {
    this.release(id)
    this.patch(id, { status: 'unavailable', reason, message: undefined, detail: undefined })
  }

  private async sample(id: string, read: ActiveRead, { subscriptionId, tick }: AppliedTick): Promise<void> {
    if (!this.current(id, read)) return
    const state = this.get(id), handle = read.handle
    const before = handle.getSnapshot().subscriptionId
    if (!state || (before && subscriptionId !== before)) return
    const error = tick.errors?.find(item => item.probe === probe)
    if (error) { this.unavailable(id, error.message); return }
    if (!tick.samples.some(item => item.probe === probe)) return
    const seq = ++read.read
    const args = handle.argsState?.(probe)
    if (args && args.seq !== args.appliedSeq) return
    const runs = sampleTable(handle, tick, 0), steps = sampleTable(handle, tick, 1)
    if (!runs || !steps || runs.descriptor.generation !== read.generation || steps.descriptor.generation !== read.generation) {
      this.unavailable(id, noMatch)
      return
    }
    if (runs.descriptor.truncated || steps.descriptor.truncated || steps.descriptor.rowsAvailable > spec.tables![1].rowCap!) {
      this.unavailable(id, cut)
      return
    }
    const valid = () => {
      if (!this.current(id, read) || read.read !== seq) return false
      const active = handle.getSnapshot().subscriptionId, revision = handle.argsState?.(probe)
      return (!before || active === before) && (!active || subscriptionId === active) && revision?.seq === args?.seq && revision?.seq === revision?.appliedSeq
        && handle.table(probe, 0) === runs && handle.table(probe, 1) === steps
    }
    let detail: AgentRunDetail | undefined
    try {
      detail = await fixedDetail(state, runs, steps, sampleTable(handle, tick, 3))
    } catch {
      if (valid()) this.unavailable(id, jobHistoryText.failed)
      return
    }
    if (!valid()) return
    if (!detail) { this.unavailable(id, noMatch); return }
    this.accept(id, detail, tick.sampledAt)
  }

  private accept(id: string, detail: AgentRunDetail, sampledAt: number): void {
    const state = this.get(id)!
    const run = detail.run.key
    const row = detail.steps.find(step => step.instance === state.requested.instance)!
    if (state.observed && (state.observed.stepId !== row.stepId || state.observed.started !== row.started)) {
      this.unavailable(id, noMatch)
      return
    }
    const observed = { stepId: row.stepId, started: row.started }
    const winner = this.find(state.connectionId!, run)
    if (winner && winner.id !== id) {
      this.redirect({ ...state, run }, winner)
      return
    }
    const status = runIsInProgress(detail.run) ? 'running' : 'finished'
    if (state.selected !== undefined && !detail.steps.some(step => step.instance === state.selected)) {
      this.unavailable(id, 'The selected step is no longer available in this run. Check job activity for recent history.')
      return
    }
    const selected = detail.steps.find(step => step.instance === state.selected) ?? failedStep(detail.steps)
      ?? detail.steps.find(step => !step.stepId) ?? detail.steps.at(-1)!
    const previous = state.detail?.steps.find(step => step.instance === selected.instance)
    const reuse = previous?.stepId === selected.stepId && previous.started === selected.started && previous.message === selected.message
      && sameRun(state.run, run) && state.message?.instance === selected.instance
    if (status === 'finished') this.release(id)
    else if (!reuse) this.releaseMessage(id)
    // Reopening a hidden tab restores the same history row even if other rows have been purged.
    if (!state.detail && state.grid.selection?.active.row !== detail.steps.indexOf(selected)) {
      state.grid.selection = select(undefined, { kind: 'row', row: detail.steps.indexOf(selected) }, { entry: 'local', extend: false, add: false })
    }
    const message = reuse && status === 'running' ? state.message : undefined
    this.patch(id, { status, run, observed, aliases: unique([...state.aliases, run]), selected: selected.instance, sampledAt, detail, message })
    const peers = Object.values(this.getSnapshot().documents).filter(item => item.server === state.server
      && item.jobName === state.jobName && item.run.instance === run.instance)
    const server = state.server === state.label ? state.server : `${state.label} (${state.server})`
    const ordinal = peers.length > 1 ? ` (${peers.findIndex(item => item.id === id) + 1})` : ''
    const name = tabTitle(`${state.jobName} · ${detail.run.started}`, run.instance, server + ordinal)
    const document = this.options.documents.get(id)
    if (document && (document.baseName ?? document.name) !== name) this.options.documents.update(id, { name })
    if (!message) this.selectStep(id, selected.instance)
  }

  private redirect(source: AgentRunState, owner: AgentRunState): void {
    this.release(source.id)
    const aliases = unique([...source.aliases, owner.run])
    this.patch(owner.id, { aliases: unique([...owner.aliases, ...aliases]) })
    this.patch(source.id, { run: owner.run, status: 'duplicate', aliases, ownerId: owner.id, detail: undefined, message: undefined })
  }

  focusRun(id: string): void {
    const owner = this.get(this.get(id)?.ownerId)
    if (owner && this.connection(owner.id)) this.options.documents.activate(owner.id)
  }

  private releaseMessage(id: string): void {
    const request = this.messageReads.get(id)
    if (!request) return
    this.messageReads.delete(id)
    void this.options.api.cancelObjectActions([request]).catch(onUnexpectedError)
  }

  selectStep(id: string, instance: number): void {
    const state = this.get(id)
    const step = state?.detail?.steps.find(item => item.instance === instance)
    if (!state || !step || !this.owner(id).visible()) return
    if (state.message?.instance === instance && state.message.state !== 'failed') return
    this.releaseMessage(id)
    const clipped = isHistoryMessageCut(step.message)
    const canRead = state.status === 'running' || state.status === 'finished' || state.status === 'paused'
    this.patch(id, { selected: instance, message: { instance, state: !clipped ? 'ready' : canRead ? 'reading' : 'failed', text: step.message } })
    if (clipped && canRead) void this.readMessage(id, state, step)
  }

  private async readMessage(id: string, state: AgentRunState, step: JobHistoryStep): Promise<void> {
    const connection = this.connection(id)
    if (!connection || connection.id !== state.connectionId) return
    const runDate = parseHistoryRunDate(step.started)
    if (runDate === undefined) {
      this.patch(id, { message: { instance: step.instance, state: 'failed', text: step.message } })
      return
    }
    const requestId = crypto.randomUUID()
    this.messageReads.set(id, requestId)
    let text: string | undefined
    try {
      const result = await this.options.api.agentHistoryMessage({
        connectionId: connection.id, requestId, jobId: state.run.job, instanceId: step.instance,
        stepId: step.stepId, runDate
      })
      if (result.ok && !result.value.error && result.value.message?.startsWith(step.message.slice(0, -1))) text = result.value.message
    } catch { /* The clipped row remains available. */ }
    if (this.messageReads.get(id) !== requestId) return
    this.messageReads.delete(id)
    const current = this.get(id), live = this.connection(id)
    const selected = current?.detail?.steps.find(item => item.instance === step.instance)
    if (!current || current.selected !== step.instance || !sameRun(current.run, state.run)
      || selected?.stepId !== step.stepId || selected.started !== step.started || selected.message !== step.message
      || live?.id !== connection.id || live.generation !== connection.generation || !this.owner(id).visible()) return
    this.patch(id, { message: { instance: step.instance, state: text === undefined ? 'failed' : 'ready', text: text ?? step.message } })
  }

  async copyMessage(id: string): Promise<void> {
    const state = this.get(id)
    const step = state?.detail?.steps.find(item => item.instance === state.selected)
    if (!state || !step) return
    const text = state.message?.instance === step.instance ? state.message.text ?? step.message : step.message
    try {
      const result = await this.options.api.writeClipboardText(text)
      this.options.notify?.(result.ok ? { severity: 'info', message: jobHistoryText.copied } : { severity: 'warning', message: result.error })
    } catch {
      this.options.notify?.({ severity: 'warning', message: 'Could not copy the message.' })
    }
  }

  viewActivity(id: string): void {
    const state = this.get(id), connection = this.connection(id)
    if (!state || !connection) return
    this.options.viewActivity(connection.id, state.run.job, state.jobName)
  }

  refresh(id: string): void {
    const connection = this.connection(id)
    if (connection && this.get(id)?.status !== 'paused') this.attach(id, connection)
  }

  togglePause(id: string): void {
    const state = this.get(id), connection = this.connection(id)
    if (!state || !connection) return
    if (state.status === 'running') {
      this.release(id)
      this.patch(id, { status: 'paused', message: state.message?.state === 'reading' ? undefined : state.message })
    } else if (state.status === 'paused') this.attach(id, connection)
  }

  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.options.focus?.(id) }
  follows(): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.bindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, from: string, to: string): boolean { return this.bindings.coalesceTarget(id, from, to) }
  closed(id: string): void {
    this.release(id)
    this.bindings.forget(id)
    this.generations.delete(id)
    this.legacy.delete(id)
    const { [id]: _closed, ...documents } = this.getSnapshot().documents
    this.publish({ documents })
    this.following()
  }

  dispose(): void {
    this.disposed = true
    this.stopFollowing()
    this.registration.dispose()
    for (const id of this.reads.keys()) this.release(id)
    this.bindings.clear()
    for (const id of this.messageReads.keys()) this.releaseMessage(id)
    this.clearListeners()
  }

  private patch(id: string, patch: Partial<AgentRunState>): void {
    const state = this.get(id)
    if (!state || this.disposed) return
    this.publish({ documents: { ...this.getSnapshot().documents, [id]: { ...state, ...patch } } })
  }
}
