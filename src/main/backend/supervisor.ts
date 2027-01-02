import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { z } from 'zod'
import type { BackendMethod, BackendMethods, BackendResultDescriptor, BackendState, LossReason, LostSummary, MultiQueryOptions, QueryEvent, ResultDescriptor } from '../../shared/contracts'
import { deadlineFor, methodAllows, optionsAllow, requestProvider } from '../../shared/ipc/methods'
import type { ProviderId } from '../../shared/providers'
import { hintAnalysisLimits } from '../../shared/query-hints/ipc'
import { describeLimits } from '../../shared/query-hints/describe'
import { endIdleResultSchema, jobLimits } from '../../shared/bigquery/jobs'
import { jobProgressSchema, operationProgressSchema, queryEventSchema, queryMultiResultSchema, queryResultSchema, sessionCloseResultSchema, type JobProgressEvent, type OperationProgressEvent } from '../../shared/ipc/port-messages'
import { validateRunResult } from '../../shared/query-hints/run-evidence'
import { actionProgressEventSchema, type ActionProgressEvent } from '../../shared/actions/schema.ts'
import { objectIndexProgressEventSchema, type ObjectIndexProgressEvent } from '../../shared/explorer/search.ts'
import { liveEndSchema, liveEventFits, liveEventSchema, liveUpdateResultSchema, stampLive, type LiveEvent, type LiveSubscribeParams } from '../../shared/live/schema'
import { PROTOCOL_VERSION, limits as wire, type CancelReason } from '../../shared/ipc/wire/protocol'
import { BackendConnection, systemClock, type BackendHello, type Clock, type ConnectionDeps, type Loss, type SendOptions, type SpawnSpec } from './connection'
import { BackendError, failureMessage, sentences } from './errors'

export interface RestartPolicy {
  /** Delay before the next generation after the 1st, 2nd, … unexpected loss (the last value repeats). */
  readonly delaysMs: readonly number[]
  /** This many unexpected losses within `breakerWindowMs` leave the backend failed until the user restarts it. */
  readonly breakerLosses: number
  readonly breakerWindowMs: number
  /** A generation that stays up this long resets the delays and the breaker. */
  readonly resetAfterMs: number
}
export const restartPolicy: RestartPolicy = wire.restart

/** Electron's powerMonitor: a sleeping laptop is not a silent backend. */
export interface PowerMonitorLike { on(event: 'suspend' | 'resume', listener: () => void): unknown }

/** The longest the first launch waits for `SupervisorDeps.before`: reading the settings takes milliseconds. */
export const firstLaunchWaitMs = 3000
export interface SupervisorDeps extends ConnectionDeps {
  policy?: Partial<RestartPolicy>
  /** Silence before the backend counts as unresponsive; smoke tests shorten it (VARIA_BACKEND_LIVENESS_MS). */
  unresponsiveMs?: number
  power?: PowerMonitorLike
  /** What the first launch waits for (the settings its environment is read from), settled either way, and for no longer
   *  than `firstLaunchWaitMs`: a profile folder that does not answer must not keep the backend from starting, which then
   *  starts with what `environment` gives without them. Meanwhile the state is `starting`, a restart is the launch still
   *  to come, and requests wait for the connection as they do for the next generation after a loss: unsent, so no
   *  deadline runs, and bounded by the pending-request limit. */
  before?: Promise<unknown>
  /** Added to the spawn environment at every launch: what the user may have changed since the last one. */
  environment?: () => Record<string, string>
  /** BigQuery (docs/bigquery.md, Re-attaching to jobs): the job keys of tabs kept at quit, whose finished jobs' sessions
   *  with an open or unknown transaction bigquery.endIdleSessions leaves for the next start. */
  keepJobKeys?: () => readonly string[] | undefined
  /** How many idle BigQuery sessions' ABORT_SESSION failed before a restart (shown as a notification); a stop's go unshown. */
  onFailedAborts?: (count: number) => void
  /** Called on backend RPC errors so main diagnostics can record sanitized method, code, and exception type chains. */
  onBackendError?: (event: { readonly method: BackendMethod; readonly code: string; readonly exception?: string }) => void
}
export interface RequestOptions extends Pick<SendOptions, 'stream' | 'credit'> {
  /** Query events, validated and stamped with the generation; an invalid one fails the request (STREAM_PROTOCOL). */
  onEvent?: (event: QueryEvent) => void
  /** results.copy and results.export progress, validated the same way. */
  onProgress?: (progress: JobProgressEvent) => void
  /** live.subscribe events with their EVENT body's length (what the renderer acknowledges), validated, in sequence (0 for
   *  live.opened, then 1, 2, …), for the subscription's own source and probes, and stamped with the generation; anything
   *  else fails the stream (STREAM_PROTOCOL). */
  onLive?: (event: LiveEvent, bytes: number) => void
  /** actions.execute's progress (a long step's STATS percent). An invalid one is dropped, not a protocol failure: failing the
   *  request would CANCEL it, which stops a restore part way. */
  onActionProgress?: (progress: ActionProgressEvent) => void
  /** explorer.index's progress. An invalid one is dropped, as an action's is: the build goes on. */
  onIndexProgress?: (progress: ObjectIndexProgressEvent) => void
  /** A long results request's op.progress (view, profile, distinct, pivot, diff). An invalid one is dropped: the work goes on. */
  onOperationProgress?: (progress: OperationProgressEvent) => void
  /** Only this generation may serve the request, and only while it is ready: results belong to one generation. */
  generation?: number
  /** The request's id and generation once it is written, for CREDIT and CANCEL frames. */
  onSent?: (id: number, generation: number) => void
}

const connectResultSchema = z.object({ id: z.string().min(1).max(128) }).loose()
const idOf = (params: unknown, key: 'connectionId' | 'sessionId' | 'queryId' | 'requestId'): string | undefined => {
  const value = params !== null && typeof params === 'object' ? (params as Record<string, unknown>)[key] : undefined
  return typeof value === 'string' ? value : undefined
}
const maxSessions = 4096

const stamp = (descriptor: BackendResultDescriptor, generation: number): ResultDescriptor => ({ ...descriptor, generation })

interface Retired { readonly generation: number; readonly reason: string; readonly loss?: Loss; readonly uptimeMs: number; readonly hello?: BackendHello; readonly connection?: BackendConnection; lastDetails?: string }
interface Waiter { resolve(connection: BackendConnection): void; reject(error: BackendError): void }

/**
 * Owns the backend process across generations. A request is bound to the generation that is current when it is made
 * (or to the next one while a restart is pending) and is written to that generation only: nothing is ever re-sent.
 * A generation that exits or breaks the protocol is replaced after a short delay, until losses repeat too quickly; its
 * connections become lost and only an explicit Reconnect replaces them. A generation that is alive but silent is only
 * reported as unresponsive: restarting it would roll back every open transaction, so that is the user's decision.
 */
export class BackendSupervisor {
  private readonly spec: SpawnSpec
  private readonly deps: SupervisorDeps
  private readonly clock: Clock
  private readonly policy: RestartPolicy
  private readonly unresponsiveMs: number
  private readonly tickMs: number
  private readonly yieldTurn: (callback: () => void) => void
  private readonly listeners = new Set<(state: BackendState) => void>()
  private readonly waiting: Waiter[] = []
  /** Connection ids by generation; a loss moves them to `lost`, which is bounded and oldest-first. */
  private readonly live = new Map<string, number>()
  // The previous generation while a restart ends its idle BigQuery sessions (endingIdle).
  private draining?: BackendConnection
  /** Each live connection's provider, from the options its connect sent (absent: SQL Server). */
  private readonly providers = new Map<string, ProviderId>()
  private hintRequests = 0
  private describes = 0
  private readonly lost = new Set<string>()
  /** Query session ids by the generation their last script ran on. */
  private readonly sessions = new Map<string, number>()
  /** The generation each query run (execute, attach, Load into memory) was sent to, newest last: where a Stop during a restart's wait goes. */
  private readonly queries = new Map<string, number>()
  private connection: BackendConnection | undefined
  /** Closes of generations that a restart replaced; stop() waits for them too, so none outlives the app. */
  private readonly retiring = new Set<Promise<void>>()
  private generation = 0
  private snapshot: BackendState = { status: 'stopped' }
  private started = false
  private closing = false
  private stopping: Promise<void> | undefined
  /** A restart waiting for bigquery.endIdleSessions before it launches the next generation. */
  private endingIdle: Promise<void> | undefined
  private restartTimer: unknown
  /** Unexpected losses since the counters were last reset, and when each happened (for the breaker). */
  private attempts = 0
  private losses: number[] = []
  private readySince: number | undefined
  private retired: Retired | undefined
  private watchdogTimer: unknown
  private expectedTick = 0
  private windowStart = 0
  private suspended = false
  /** Started, with the first launch still waiting for `deps.before`. */
  private awaitingFirst = false
  private firstTimer: unknown

  constructor(spec: SpawnSpec, deps: SupervisorDeps = {}) {
    this.spec = spec
    this.deps = deps
    this.clock = deps.clock ?? systemClock
    this.policy = { ...restartPolicy, ...deps.policy }
    this.unresponsiveMs = deps.unresponsiveMs ?? wire.timers.unresponsiveMs
    this.tickMs = Math.max(25, Math.min(1000, Math.floor(this.unresponsiveMs / 4)))
    this.yieldTurn = deps.yieldTurn ?? (callback => { setImmediate(callback) })
    deps.power?.on('suspend', () => { this.suspended = true })
    deps.power?.on('resume', () => { this.suspended = false; this.windowStart = this.clock.now() })
  }

  get state(): BackendState { return this.snapshot }
  /** The current generation's connection, for tests and diagnostics. */
  get current(): BackendConnection | undefined { return this.connection }
  /** Connections that a restart would close. */
  connectionCount(): number { return this.live.size }
  /** Whether the current backend holds this connection open. */
  hasConnection(connectionId: string): boolean { return this.live.has(connectionId) }
  isLostConnection(id: string): boolean { return this.lost.has(id) }
  /** Whether a live connection is of `provider` (the crash and reload prompts' BigQuery wording). */
  hasProvider(provider: ProviderId): boolean { return [...this.providers.values()].includes(provider) }
  /** The provider recorded for a live connection handle, if known. */
  providerOf(connectionId: string): ProviderId | undefined { return this.providers.get(connectionId) }

  onState(listener: (state: BackendState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  start(): void {
    if (this.started || this.closing) return
    this.started = true
    const before = this.deps.before
    if (!before) return this.launch()
    this.awaitingFirst = true
    this.setState({ status: 'starting', generation: this.generation + 1 })
    const first = (): void => {
      if (!this.awaitingFirst) return
      this.awaitingFirst = false
      this.clock.clearTimeout(this.firstTimer)
      if (!this.closing) this.launch()
    }
    this.firstTimer = this.clock.setTimeout(first, firstLaunchWaitMs)
    void before.then(first, first)
  }

  /** The generation whose results can be read now: the current one while it is ready. */
  get readyGeneration(): number | undefined { return this.connection?.isReady ? this.connection.generation : undefined }

  request<M extends BackendMethod>(method: M, params: BackendMethods[M]['params'], o: RequestOptions = {}): Promise<BackendMethods[M]['result']> {
    // One supervisor owns all windows. Count startup waits too, and keep admission until settlement even after CANCEL.
    if (method === 'language.describeOutput') {
      const { generation } = params as BackendMethods['language.describeOutput']['params']
      if (this.readyGeneration !== generation) return Promise.reject(new BackendError('CONNECTION_LOST', sentences.connectionLost))
      if (this.describes >= describeLimits.concurrent) return Promise.reject(new BackendError('TOO_MANY_REQUESTS', sentences.tooMany))
      this.describes++
      return this.dispatch(method, params, { ...o, generation }).finally(() => { this.describes-- })
    }
    if (method !== 'language.queryHints') return this.dispatch(method, params, o)
    if (this.hintRequests >= hintAnalysisLimits.concurrent) return Promise.reject(new BackendError('TOO_MANY_REQUESTS', sentences.tooMany))
    this.hintRequests++
    return this.dispatch(method, params, o).finally(() => { this.hintRequests-- })
  }

  private async dispatch<M extends BackendMethod>(method: M, params: BackendMethods[M]['params'], o: RequestOptions): Promise<BackendMethods[M]['result']> {
    // A connection of another engine never reaches a method that does not serve it, nor starts a backend for it; C# checks
    // again (DispatchAsync).
    const provider = requestProvider(method, params, id => this.providers.get(id))
    if (!methodAllows(method, provider)) throw new BackendError('UNSUPPORTED_PROVIDER', sentences.unsupportedProvider)
    if (!optionsAllow(method, provider, params)) throw new BackendError('UNSUPPORTED_PROVIDER', sentences.unsupportedOptions)
    if (method === 'query.executeMulti') this.validateMultiTargets(params, undefined, false)
    this.start()
    const local = this.answerLocally(method, params)
    if (local) return local.value as BackendMethods[M]['result']
    if (o.generation !== undefined && this.readyGeneration !== o.generation) throw new BackendError('RESULT_UNAVAILABLE', sentences.resultUnavailable)
    const connection = this.drainingFor(method, params) ?? this.connection ?? await this.upcoming()
    // A request that waited out a restart (its idle-session wait) for a connection of the generation it ended: lost with it.
    const named = idOf(params, 'connectionId')
    if (named !== undefined && this.lost.has(named) && method !== 'connections.disconnect') throw new BackendError('CONNECTION_LOST', sentences.connectionLost)
    const multiProviders = method === 'query.executeMulti' ? this.validateMultiTargets(params, connection.generation, true) : undefined
    const sessionId = method === 'query.execute' || method === 'query.attach' || method === 'plans.estimate' && (params as BackendMethods['plans.estimate']['params']).mode === 'session'
      ? idOf(params, 'sessionId') : undefined
    if (sessionId !== undefined) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, connection.generation)
      if (this.sessions.size > maxSessions) this.sessions.delete(this.sessions.keys().next().value!)
    }
    const queryId = method === 'query.execute' || method === 'query.executeMulti' || method === 'query.attach' || method === 'results.remoteQuery'
      ? idOf(params, 'queryId')
      : method === 'query.parse' || method === 'plans.estimate'
        ? idOf(params, 'requestId')
        : undefined
    if (queryId !== undefined) {
      this.queries.delete(queryId)
      this.queries.set(queryId, connection.generation)
      if (this.queries.size > maxSessions) this.queries.delete(this.queries.keys().next().value!)
    }
    const { onEvent, onProgress, onLive, onActionProgress, onIndexProgress, onOperationProgress } = o
    let nextSeq = 0
    // The subscription the events must belong to: its source, and only the probes it named.
    const subscribed = method === 'live.subscribe' ? params as LiveSubscribeParams : undefined
    const sent = connection.send(method, params, {
      ...deadlineFor(method, params), stream: o.stream, credit: o.credit,
      onEvent: onEvent ? raw => {
        const parsed = queryEventSchema.safeParse(raw)
        if (!parsed.success) return false
        const event = parsed.data
        onEvent(event.type === 'resultSet.opened' || event.type === 'resultSet.closed' || event.type === 'resultSet.residence'
          ? { ...event, descriptor: stamp(event.descriptor, connection.generation) }
          : event.type === 'resultSet.meta'
            ? { ...event, generation: connection.generation }
            : event)
        if (event.type === 'query.stopping') return 'stopping'
      } : onLive ? (raw, bytes) => {
        const parsed = liveEventSchema.safeParse(raw)
        if (!parsed.success || parsed.data.seq !== nextSeq || !subscribed || !liveEventFits(parsed.data, subscribed)) return false
        nextSeq++
        onLive(stampLive(parsed.data, connection.generation), bytes)
      } : onActionProgress ? raw => {
        const parsed = actionProgressEventSchema.safeParse(raw)
        if (parsed.success) onActionProgress(parsed.data)
      } : onIndexProgress ? raw => {
        const parsed = objectIndexProgressEventSchema.safeParse(raw)
        if (parsed.success) onIndexProgress(parsed.data)
      } : onOperationProgress ? raw => {
        const parsed = operationProgressSchema.safeParse(raw)
        if (parsed.success) onOperationProgress(parsed.data)
      } : onProgress && (raw => {
        const parsed = jobProgressSchema.safeParse(raw)
        if (!parsed.success) return false
        onProgress(parsed.data)
      })
    })
    if (sent.id) o.onSent?.(sent.id, connection.generation)
    let result
    try { result = await sent.done } catch (error) {
      if (error instanceof BackendError) {
        this.deps.onBackendError?.({
          method,
          code: error.code,
          ...(error.details?.exception ? { exception: error.details.exception } : {})
        })
      }
      // A lost backend never cancels a BigQuery job: the run's tab hears that, not SQL Server's rollback.
      if (error instanceof BackendError && error.code === 'BACKEND_LOST') {
        if (method === 'query.executeMulti' && multiProviders) {
          if (multiProviders.hasSqlServer && multiProviders.hasBigQuery) throw new BackendError('BACKEND_LOST', sentences.lostMultiMixed)
          if (multiProviders.hasBigQuery) throw new BackendError('BACKEND_LOST', sentences.lostMultiBigQuery)
        } else if (provider === 'bigquery' && (method === 'query.execute' || method === 'query.attach')) {
          throw new BackendError('BACKEND_LOST', sentences.lostBigQuery)
        }
      }
      throw error
    }
    try {
      return this.registered(method, params, result, connection) as BackendMethods[M]['result']
    } catch (error) {
      if (error instanceof BackendError) {
        this.deps.onBackendError?.({
          method,
          code: error.code,
          ...(error.details?.exception ? { exception: error.details.exception } : {})
        })
      }
      throw error
    }
  }

  /** More credit for a results.read stream of `generation`, if that generation is still current. */
  credit(generation: number, id: number, bytes: number): void {
    this.of(generation)?.credit(id, bytes)
  }

  cancel(generation: number, id: number, reason: CancelReason): void {
    this.of(generation)?.cancel(id, reason)
  }

  /** The connection of `generation`: the current one, or the one a restart is ending idle sessions in. */
  private of(generation: number): BackendConnection | undefined {
    return this.connection?.generation === generation ? this.connection : this.draining?.generation === generation ? this.draining : undefined
  }

  /** Ends the current generation (its sessions end with it) and starts the next one at once. A manual restart also
   *  resets the breaker and recovers a failed backend; a reload leaves a failed backend to the user. */
  async restart(reason: 'reload' | 'manual'): Promise<void> {
    if (this.closing) return
    if (!this.started) return this.start()
    // Nothing has launched yet: the launch to come is the restart, with the settings as they are when it is made.
    if (this.awaitingFirst) return
    if (reason === 'reload' && this.snapshot.status === 'failed') return
    // Before the join: a Restart Backend that joins a pending Reload still resets the breaker.
    if (reason === 'manual') { this.attempts = 0; this.losses = [] }
    if (this.endingIdle) return this.endingIdle
    this.clock.clearTimeout(this.restartTimer)
    const previous = this.connection
    this.connection = undefined
    this.stopWatchdog()
    // Idle BigQuery sessions end before the backend that holds their ids does; requests meanwhile wait for the next one,
    // and a stop meanwhile waits for this restart's close (retiring).
    const ending = previous ? this.endIdleSessions(previous) : 0
    if (typeof ending !== 'number' && previous) {
      let finished!: () => void
      const marker = new Promise<void>(resolve => { finished = resolve })
      this.retiring.add(marker)
      // Another restart meanwhile (a Reload during Restart Backend) joins this one rather than launching a second backend.
      this.endingIdle = marker
      // Its sessions are still open meanwhile: a close (Cancel the job, a commit) reaches them rather than being answered here.
      this.draining = previous
      try {
        const failedAborts = await ending
        if (failedAborts > 0) this.deps.onFailedAborts?.(failedAborts)
        if (this.closing) { await previous.close(undefined, new BackendError('BACKEND_UNAVAILABLE', sentences.closing)); return }
      } finally { this.retiring.delete(marker); this.endingIdle = undefined; this.draining = undefined; finished() }
    }
    if (previous) this.setState({ status: 'restarting', generation: previous.generation, lost: this.retire(previous, reason), retryInMs: 0 })
    this.launch()
    if (!previous) return
    const closed = previous.close(undefined, reason === 'reload' ? new BackendError('BACKEND_LOST', sentences.reloaded) : undefined)
    this.retiring.add(closed)
    try { await closed } finally { this.retiring.delete(closed) }
  }

  /** Ends the backend for good; later calls wait for the same stop. */
  stop(): Promise<void> {
    return this.stopping ??= this.stopNow()
  }

  private async stopNow(): Promise<void> {
    const previous = this.connection
    this.closing = true
    // Before the stop's own bound (stdin end, then kill): idle BigQuery sessions would otherwise stay open for 24 hours.
    if (previous) await this.endIdleSessions(previous)
    this.connection = undefined
    this.clock.clearTimeout(this.restartTimer)
    // A stop while the first launch waits leaves nothing behind it: no timer to keep the process, no launch to come.
    this.awaitingFirst = false
    this.clock.clearTimeout(this.firstTimer)
    this.stopWatchdog()
    const error = new BackendError('BACKEND_UNAVAILABLE', sentences.closing)
    for (const waiter of this.waiting.splice(0)) waiter.reject(error)
    if (this.snapshot.status !== 'stopped') this.setState({ status: 'stopped' })
    await Promise.all([previous?.close(undefined, error), ...this.retiring])
  }

  /**
   * bigquery.endIdleSessions before every stop main makes (quit, Reload, the renderer-crash restart, Restart Backend), when
   * the generation holds a BigQuery handle: within its 10 s deadline (main gives up after its 15 s backstop), so a stop never waits longer. Failures count as none;
   * the backend's jobs carry on either way (docs/bigquery.md, Re-attaching to jobs).
   */
  private endIdleSessions(connection: BackendConnection): number | Promise<number> {
    // A hung backend (Restart is what unresponsive offers) would only spend the deadline.
    if (!connection.isReady || connection.lost || this.snapshot.status === 'unresponsive') return 0
    if (![...this.live].some(([id, generation]) => generation === connection.generation && this.providers.get(id) === 'bigquery')) return 0
    return this.sendEndIdle(connection)
  }
  private async sendEndIdle(connection: BackendConnection): Promise<number> {
    const keys = this.deps.keepJobKeys?.()?.slice(0, jobLimits.keys)
    const params = keys?.length ? { keepJobKeys: [...keys] } : {}
    try {
      const result = endIdleResultSchema.safeParse(await connection.send('bigquery.endIdleSessions', params, deadlineFor('bigquery.endIdleSessions', params)).done)
      return result.success ? result.data.failedAborts : 0
    } catch { return 0 }
  }

  /** The generation a restart is ending idle sessions in, for a session close or state read of one of its own sessions. */
  private drainingFor(method: BackendMethod, params: unknown): BackendConnection | undefined {
    // Stop or Leave it running meanwhile reaches a run the generation being ended holds; one queued for the next waits for it.
    if (this.draining && method === 'query.cancel') {
      const queryId = idOf(params, 'queryId')
      return queryId !== undefined && this.queries.get(queryId) === this.draining.generation ? this.draining : undefined
    }
    if (!this.draining || (method !== 'query.session.close' && method !== 'query.session.state')) return undefined
    const sessionId = idOf(params, 'sessionId')
    return sessionId !== undefined && this.sessions.get(sessionId) === this.draining.generation ? this.draining : undefined
  }

  /** Requests that need no backend: cleanup of what a lost generation held, and refusals. */
  private answerLocally(method: BackendMethod, params: unknown): { value: unknown } | undefined {
    const unavailable = this.closing || this.snapshot.status === 'failed'
    const connectionId = idOf(params, 'connectionId')
    if (method === 'connections.disconnect' && (unavailable || (connectionId !== undefined && this.lost.has(connectionId)))) return { value: { disconnected: false } }
    if (method === 'query.session.close' || method === 'query.session.state') {
      const sessionId = idOf(params, 'sessionId')
      const generation = sessionId === undefined ? undefined : this.sessions.get(sessionId)
      if (!unavailable && generation !== undefined && generation === this.draining?.generation) return undefined
      if (unavailable || (generation !== undefined && generation !== (this.connection?.generation ?? this.generation + 1))) {
        // The session ended with its generation; reading its state would only start a backend to say so.
        if (method === 'query.session.state') throw new BackendError('SESSION_LOST', sentences.sessionEnded)
        if (sessionId !== undefined) this.sessions.delete(sessionId)
        return { value: { closed: false } }
      }
    }
    if (unavailable) throw this.unavailable()
    if (connectionId !== undefined && this.lost.has(connectionId)) throw new BackendError('CONNECTION_LOST', sentences.connectionLost)
    if (method === 'query.executeMulti') this.validateMultiTargets(params, this.connection?.generation, true)
    return undefined
  }

  private validateMultiTargets(params: unknown, expectedGeneration?: number, checkConnectionState = true): { hasSqlServer: boolean; hasBigQuery: boolean } {
    const options = (params ?? {}) as Partial<MultiQueryOptions>
    const targets = Array.isArray(options.targets) ? options.targets : []
    const seen = new Set<string>()
    let hasSqlServer = false, hasBigQuery = false, allKnown = targets.length > 0
    for (const target of targets) {
      if (seen.has(target.connectionId)) throw new BackendError('INVALID_REQUEST', 'Targets must use distinct connections.')
      seen.add(target.connectionId)
      if (checkConnectionState) {
        if (this.lost.has(target.connectionId)) throw new BackendError('CONNECTION_LOST', sentences.connectionLost)
        if (expectedGeneration !== undefined) {
          const liveGeneration = this.live.get(target.connectionId)
          if (liveGeneration === undefined) throw new BackendError('NOT_CONNECTED', 'Connect to each target server first.')
          if (liveGeneration !== expectedGeneration) throw new BackendError('CONNECTION_LOST', sentences.connectionLost)
        }
      }
      const provider = this.providers.get(target.connectionId)
      if (provider === undefined) { allKnown = false; continue }
      if (provider === 'sqlserver') {
        hasSqlServer = true
        if (target.dataset !== undefined || target.noDefaultDataset !== undefined || target.maximumBytesBilled !== undefined) throw new BackendError('UNSUPPORTED_PROVIDER', sentences.unsupportedOptions)
      } else {
        hasBigQuery = true
        if (target.database !== undefined) throw new BackendError('UNSUPPORTED_PROVIDER', sentences.unsupportedOptions)
      }
    }
    if ((options.mode === 'transaction' || options.mode === 'fireAndForget') && hasSqlServer && hasBigQuery)
      throw new BackendError('UNSUPPORTED_PROVIDER', sentences.multiTargetMixedProviders)
    if (options.stopOnError !== undefined && (options.mode !== 'fireAndForget' || hasBigQuery))
      throw new BackendError('UNSUPPORTED_PROVIDER', sentences.unsupportedOptions)
    if (options.sequential !== undefined && options.mode !== 'fireAndForget')
      throw new BackendError('UNSUPPORTED_PROVIDER', sentences.unsupportedOptions)
    if (allKnown) {
      if (options.mode === 'crossEngineReadOnly' && (!hasSqlServer || !hasBigQuery))
        throw new BackendError('UNSUPPORTED_PROVIDER', sentences.crossEngineNeedsBoth)
      if (!hasBigQuery && (options.preflightDryRun !== undefined || options.prices !== undefined || options.residence !== undefined || options.windowCacheMiB !== undefined))
        throw new BackendError('UNSUPPORTED_PROVIDER', sentences.unsupportedOptions)
    }
    return { hasSqlServer, hasBigQuery }
  }

  /** While a restart is pending, a request waits for (and is bound to) the next generation. */
  private upcoming(): Promise<BackendConnection> {
    if (this.waiting.length >= wire.pending.requests) return Promise.reject(new BackendError('TOO_MANY_REQUESTS', sentences.tooMany))
    return new Promise((resolve, reject) => { this.waiting.push({ resolve, reject }) })
  }

  private registered(method: BackendMethod, params: unknown, result: unknown, connection: BackendConnection): unknown {
    if (method === 'connections.connect') {
      const parsed = connectResultSchema.safeParse(result)
      if (!parsed.success) throw new BackendError('BACKEND_ERROR', sentences.invalid)
      // The generation may have ended between the answer and this continuation.
      if (this.connection === connection && !connection.lost) {
        this.live.set(parsed.data.id, connection.generation)
        this.providers.set(parsed.data.id, requestProvider(method, params, () => undefined) ?? 'sqlserver')
      } else this.markLost(parsed.data.id)
      return { ...parsed.data, generation: connection.generation }
    }
    // The summary's descriptors name results this generation holds, and its budget's seq counts in this generation; main
    // stamps the generation on both. A remote query (Load into memory) and a re-attached BigQuery job answer a query's summary.
    if (method === 'query.execute' || method === 'results.remoteQuery' || method === 'query.attach') {
      const parsed = queryResultSchema.safeParse(validateRunResult(result, method === 'query.execute' ? params : undefined))
      if (!parsed.success) throw new BackendError('BACKEND_ERROR', sentences.invalid)
      const { planSets, resultSets, budget, ...summary } = parsed.data
      return { ...summary, resultSets: resultSets.map(descriptor => stamp(descriptor, connection.generation)),
        ...planSets ? { planSets: planSets.map(descriptor => stamp(descriptor, connection.generation)) } : {},
        budget: { ...budget, generation: connection.generation } }
    }
    if (method === 'query.executeMulti') {
      const parsed = queryMultiResultSchema.safeParse(result)
      if (!parsed.success) throw new BackendError('BACKEND_ERROR', sentences.invalid)
      const { resultSets, budget, ...summary } = parsed.data
      return {
        ...summary,
        resultSets: resultSets.map(descriptor => stamp(descriptor, connection.generation)),
        budget: { ...budget, generation: connection.generation }
      }
    }
    if (method === 'debug.results.synthesize') return stamp(result as BackendResultDescriptor, connection.generation)
    // Main drops a live stream's results from what the renderer may read by these answers, so they are checked too.
    if (method === 'live.subscribe' || method === 'live.update') {
      const parsed = (method === 'live.subscribe' ? liveEndSchema : liveUpdateResultSchema).safeParse(result)
      if (!parsed.success) throw new BackendError('BACKEND_ERROR', sentences.invalid)
      return parsed.data
    }
    if (method === 'connections.disconnect') { const id = idOf(params, 'connectionId'); if (id !== undefined) { this.live.delete(id); this.providers.delete(id) } }
    if (method === 'query.session.close') {
      const id = idOf(params, 'sessionId')
      if (id !== undefined) this.sessions.delete(id)
      const parsed = sessionCloseResultSchema.safeParse(result)
      if (!parsed.success) throw new BackendError('BACKEND_ERROR', sentences.invalid)
      return parsed.data
    }
    return result
  }

  private unavailable(): BackendError {
    if (this.closing) return new BackendError('BACKEND_UNAVAILABLE', sentences.closing)
    const state = this.snapshot
    return new BackendError('BACKEND_UNAVAILABLE', state.status === 'failed' && state.reason !== 'crashLoop' ? state.message : sentences.unavailable)
  }

  private launch(): void {
    this.clock.clearTimeout(this.restartTimer)
    const generation = ++this.generation
    // Without the development build `dotnet` still starts, prints its error on stdout and exits: a "crash" three times
    // over, where the user needs the setup sentence. Checked at every launch, so Restart works once it is built.
    const requires = this.spec.requires
    if (requires !== undefined && !existsSync(requires)) {
      const loss: Loss = { reason: 'spawn', detail: `ENOENT (${basename(requires)})` }
      this.retired = { generation, reason: loss.reason, loss, uptimeMs: 0 }
      return this.fail('spawn', failureMessage(loss, this.spec.packaged)!)
    }
    const added = this.deps.environment?.()
    const connection = new BackendConnection(added && Object.keys(added).length > 0 ? { ...this.spec, env: { ...this.spec.env ?? process.env, ...added } } : this.spec, generation, this.deps)
    this.connection = connection
    this.readySince = undefined
    this.setState({ status: 'starting', generation })
    connection.ready.then(() => {
      if (this.closing || this.connection !== connection || connection.lost) return
      this.readySince = this.clock.now()
      this.setState(this.readyState(connection))
      this.startWatchdog()
    }, () => {})
    connection.onLoss(loss => this.onLoss(connection, loss))
    for (const waiter of this.waiting.splice(0)) waiter.resolve(connection)
  }

  private onLoss(connection: BackendConnection, loss: Loss): void {
    // A generation main replaced itself (restart, stop) was reported there.
    if (this.closing || this.connection !== connection) return
    this.connection = undefined
    this.stopWatchdog()
    const failure = failureMessage(loss, this.spec.packaged)
    if (failure) {
      // It failed before HELLO, so it held no connections and ran nothing; retrying would fail the same way.
      this.remember(connection, loss.reason, loss)
      return this.fail(loss.reason === 'spawn' ? 'spawn' : 'incompatible', failure)
    }
    const now = this.clock.now()
    if (this.readySince !== undefined && now - this.readySince >= this.policy.resetAfterMs) { this.attempts = 0; this.losses = [] }
    const reason: LossReason = loss.reason === 'protocol' || loss.reason === 'helloTimeout' || loss.reason === 'crash' ? loss.reason : 'exit'
    const lost = this.retire(connection, reason, loss)
    this.losses = [...this.losses.filter(at => now - at < this.policy.breakerWindowMs), now]
    this.attempts++
    if (this.losses.length >= this.policy.breakerLosses) return this.fail('crashLoop', sentences.crashLoop, lost)
    const retryInMs = this.policy.delaysMs[Math.min(this.attempts, this.policy.delaysMs.length) - 1] ?? 0
    const details = this.details(`restarting (${reason})`)
    if (this.retired) this.retired.lastDetails = details
    this.setState({ status: 'restarting', generation: connection.generation, lost, retryInMs, details })
    this.restartTimer = this.clock.setTimeout(() => {
      if (!this.closing && !this.connection && this.snapshot.status === 'restarting') this.launch()
    }, retryInMs)
  }

  /** Moves a generation's connections to the lost set and remembers how it ended, for Copy details. */
  private retire(connection: BackendConnection, reason: LossReason, loss?: Loss): LostSummary {
    let connections = 0
    for (const [id, generation] of this.live) {
      if (generation !== connection.generation) continue
      this.live.delete(id)
      this.providers.delete(id)
      this.markLost(id)
      connections++
    }
    this.remember(connection, reason, loss)
    return { generation: connection.generation, reason, connections, queries: loss?.queries ?? connection.runningQueries }
  }

  private remember(connection: BackendConnection, reason: string, loss: Loss | undefined): void {
    const retired: Retired = { generation: connection.generation, reason, loss, uptimeMs: this.clock.now() - connection.startedAt, hello: connection.info, connection }
    this.retired = retired
    // stderr is a separate pipe: a crash's diagnostic line can arrive after the GOAWAY that ended the generation, so
    // details are rebuilt once the process has closed and its stderr is complete (for both failed and single-crash notices).
    void connection.closed.then(() => {
      const state = this.snapshot
      if (this.retired !== retired) return
      if (state.status === 'failed') {
        const details = this.details(`failed (${state.reason})`)
        if (details !== state.details) this.setState({ ...state, details })
      } else if (state.status === 'restarting' && state.lost && state.lost.reason !== 'manual' && state.lost.reason !== 'reload') {
        const details = this.details(`restarting (${state.lost.reason})`)
        retired.lastDetails = details
        if (details !== state.details) this.setState({ ...state, details })
      } else if ((state.status === 'starting' || state.status === 'ready') && retired.reason !== 'manual' && retired.reason !== 'reload') {
        const details = this.details(`restarting (${retired.reason})`)
        if (details !== retired.lastDetails) {
          retired.lastDetails = details
          this.setState({ ...state, lastLoss: { generation: retired.generation, details } })
        }
      }
    })
  }

  private markLost(id: string): void {
    this.lost.add(id)
    if (this.lost.size > wire.registries.lostConnections) this.lost.delete(this.lost.values().next().value!)
  }

  private fail(reason: 'crashLoop' | 'spawn' | 'incompatible', message: string, lost?: LostSummary): void {
    this.setState({ status: 'failed', reason, message, ...(lost ? { lost } : {}), details: this.details(`failed (${reason})`) })
    const error = this.unavailable()
    for (const waiter of this.waiting.splice(0)) waiter.reject(error)
  }

  private readyState(connection: BackendConnection): BackendState {
    const hello = connection.info!
    return { status: 'ready', generation: connection.generation, pid: hello.pid, runtime: hello.runtime, platform: hello.platform }
  }

  /** Fixed-format backend facts for Help › Copy Diagnostics (no SQL, server names, or connection strings). */
  diagnostics(): string {
    const state = this.snapshot
    const status = state.status === 'failed' ? `failed (${state.reason})` : state.status
    return this.details(status, true)
  }

  /** Fixed-format facts for a bug report: no SQL, server names, or connection strings (stderr carries none either). */
  private details(status: string, preferLive = false): string {
    const retired = this.retired, live = preferLive ? this.connection : undefined, now = this.clock.now()
    const loss = retired?.loss
    const uptimeMs = live ? Math.max(0, now - live.startedAt) : retired?.uptimeMs
    const hello = live?.info ?? retired?.hello
    const stderrLines = (live?.stderr.length ? live.stderr : undefined) ?? (retired?.connection?.stderr.length ? retired.connection.stderr : undefined)
    return [
      `Status: ${status}`,
      `Generation: ${this.generation}`,
      retired ? `Last loss: generation ${retired.generation}, ${retired.reason}${loss ? ` (${loss.detail})` : ''}` : 'Last loss: none',
      `Exit code: ${loss?.exitCode ?? 'none'}; signal: ${loss?.signal ?? 'none'}`,
      `Uptime: ${uptimeMs !== undefined ? (uptimeMs / 1000).toFixed(1) + ' s' : 'unknown'}`,
      `Losses in the last ${Math.round(this.policy.breakerWindowMs / 1000)} s: ${this.losses.filter(at => now - at < this.policy.breakerWindowMs).length}`,
      `Protocol: ${PROTOCOL_VERSION}`,
      `Runtime: ${hello?.runtime ?? 'unknown'}`,
      `OS: ${hello?.platform ?? `${process.platform} ${process.arch}`}`,
      'Backend diagnostics (stderr):',
      ...(stderrLines?.length ? stderrLines.map(line => '  ' + line) : ['  none'])
    ].join('\n')
  }

  private setState(state: BackendState): void {
    this.snapshot = state
    for (const listener of [...this.listeners]) {
      try { listener(state) } catch { /* A listener's failure must not stop the others or the supervisor. */ }
    }
  }

  private startWatchdog(): void {
    this.stopWatchdog()
    this.windowStart = this.clock.now()
    this.scheduleTick()
  }

  private stopWatchdog(): void { this.clock.clearTimeout(this.watchdogTimer) }

  private scheduleTick(): void {
    this.expectedTick = this.clock.now() + this.tickMs
    this.watchdogTimer = this.clock.setTimeout(() => this.tick(), this.tickMs)
  }

  private tick(): void {
    const connection = this.connection
    if (this.closing || !connection?.isReady) return
    const now = this.clock.now()
    // A late tick means main itself stalled (a synchronous dialog, a long GC): frames may be waiting in the pipe, so
    // the silence window starts again rather than counting time main could not read.
    if (this.suspended || now - this.expectedTick > 2 * this.tickMs) this.windowStart = now
    this.scheduleTick()
    if (this.suspended) return
    const silentMs = () => Math.min(connection.silentMs, this.clock.now() - this.windowStart)
    // Only a frame ends the warning: a fresh window (resume, a late tick) shows main was away, not that the backend spoke.
    if (this.snapshot.status === 'unresponsive') {
      if (connection.silentMs < this.unresponsiveMs) this.setState(this.readyState(connection))
      return
    }
    if (this.snapshot.status !== 'ready' || silentMs() < this.unresponsiveMs) return
    // Timers run before I/O is polled, so a PONG already in the pipe gets one turn to arrive.
    this.yieldTurn(() => {
      if (this.closing || this.connection !== connection || this.snapshot.status !== 'ready' || this.suspended) return
      const silent = silentMs()
      if (silent >= this.unresponsiveMs) this.setState({ status: 'unresponsive', generation: connection.generation, silentMs: Math.round(silent) })
    })
  }
}
