import { randomUUID } from 'node:crypto'
import type { BackendState, BigQueryConnectionOptions, ChangePasswordParams, ChangePasswordResult, ConnectionInfo, ConnectionOptions, ProviderConnectionOptions } from '../shared/contracts'
import { connectContextSchema, type ConnectContext } from '../shared/connections'
import { backendConnectionHandleSchema, connectionAuthenticationSchema, connectionTargetLimits, type BackendConnectionHandle, type ConnectionCredentialReference, type ConnectionFailureReason } from '../shared/connection-targets'
import { connectionBindingsChangedSchema, type ConnectionBindingsChanged } from '../shared/connection-bindings'
import type { ActionExecuteRequest, ActionExecuteResult } from '../shared/actions/schema'
import { BackendError } from './backend/errors'
import { ConnectionReuseCoordinator } from './connection-reuse'
import { verifiedBigQueryAuthentication, verifiedConnectionAuthentication } from './connection-principal'
import { admitVerifiedCredentialReference, ConnectionPreparationError, hasPendingSqlCredentialRequests, prepare, rejectCredentialReference, settle, settleReused, type ConnectionRequestDeps, type PreparedRequest, type Settled } from './connection-requests'
import { validateResult } from './validation'

export interface ConnectionReceiptResult { readonly accepted: boolean; readonly retained: boolean }
export interface ConnectionOpenDeps extends ConnectionRequestDeps {
  readonly generation: () => number | undefined
  readonly open: (options: unknown, generation: number, signal: AbortSignal) => Promise<ConnectionInfo>
  readonly close: (handle: BackendConnectionHandle) => Promise<{ disconnected: boolean; failedAborts?: number }>
  readonly bindingsChanged?: (event: ConnectionBindingsChanged) => void
  /** bigquery.setDefaultDataset on this handle; absent, a BigQuery connect naming another dataset fails instead. */
  readonly setBigQueryDataset?: (handle: BackendConnectionHandle, dataset: string | undefined) => Promise<{ dataset: string }>
}
interface Receipt {
  readonly id: string
  readonly epoch: number
  readonly provider: 'sqlserver' | 'bigquery'
  readonly controller: AbortController
  state: 'pending' | 'delivered' | 'accepted' | 'cancelled'
  handle?: string
  targetId?: string
  readonly work: Set<Promise<void>>
  readonly completed: Promise<void>
  readonly complete: () => void
  finished: boolean
}
interface Owned {
  info: ConnectionInfo
  readonly provider: 'sqlserver' | 'bigquery'
  readonly receipts: Set<string>
  initialization?: Promise<ConnectionInfo>
  accepted: boolean
  closing?: Promise<boolean>
  cleanup?: Promise<void>
  fenced: boolean
  bindingEventRevision: number
  /** The BigQuery reused connect in progress: each one's dataset change and settlement take turns. */
  rebinding?: Promise<unknown>
  /** The backend took a dataset main could not record (a disconnect raced it): the next turn re-sends its dataset. */
  datasetDrift?: boolean
}
interface Mutation { readonly id: string; readonly kind: 'password' | 'database'; readonly generation: number; readonly handles: readonly BackendConnectionHandle[]; readonly password?: string }
const handleKey = (handle: BackendConnectionHandle) => `${handle.generation}:${handle.id}`
const cancelled = () => new BackendError('CANCELLED', 'The connection request was cancelled.')

/** A failed native result check can still contain a newly registered handle. Clean up only a valid current handle. */
export async function validateOpenedConnection(value: unknown, generation: number, close: (handle: BackendConnectionHandle) => Promise<unknown>): Promise<ConnectionInfo> {
  try { return validateResult('connections.connect', value) as ConnectionInfo }
  catch (error) {
    const raw = value && typeof value === 'object' ? value as Partial<BackendConnectionHandle> : undefined
    const parsed = backendConnectionHandleSchema.safeParse({ id: raw?.id, generation: raw?.generation })
    if (parsed.success && parsed.data.generation === generation) await close(parsed.data).catch(() => {})
    throw error
  }
}
/** Object-action binding changes are SQL Server's alone (applyBinding refuses BigQuery's; its dataset moves through rebindBigQueryDataset). */
function sqlServerBinding<T extends { options: Omit<ConnectionOptions, 'password'> | { provider: 'bigquery' } }>(binding: T | undefined): (T & { options: Omit<ConnectionOptions, 'password'> }) | undefined {
  return binding && binding.options.provider !== 'bigquery' ? binding as T & { options: Omit<ConnectionOptions, 'password'> } : undefined
}
class OpenFailure { constructor(readonly result: Extract<Settled, { ok: false }>) {} }
/**
 * Why a connect failed, for the target's lifecycle. BigQuery's CONNECTION_LOST means Google could not be reached (the
 * backend is fine), so it is a network failure, not backend loss; its sign-in failures ask for the dialog.
 */
function failureReason(error: unknown, provider: ProviderConnectionOptions['provider'] = 'sqlserver'): ConnectionFailureReason {
  if (error instanceof ConnectionPreparationError) return error.reason
  if (!(error instanceof BackendError)) return 'unknown'
  if (error.code === 'CANCELLED') return 'cancelled'
  if (provider === 'bigquery') {
    if (error.code === 'BACKEND_LOST') return 'backend-lost'
    if (error.code === 'CONNECTION_LOST' || error.code === 'TIMEOUT') return 'network'
    if (error.code === 'AUTH_EXPIRED') return 'sign-in-required'
    if (error.code === 'AUTH_IDENTITY') return 'identity-changed'
    if (error.code === 'AUTH_KEY_FILE') return 'credentials-required'
    return 'unknown'
  }
  if (error.code === 'BACKEND_LOST' || error.code === 'CONNECTION_LOST') return 'backend-lost'
  if (error.code === 'AUTH_ENTRA') return 'sign-in-required'
  if (error.code === 'AUTH_IDENTITY') return 'identity-changed'
  if (error.code === 'AUTH_KERBEROS') return 'credentials-required'
  if (error.details?.reason === 'certificate') return 'certificate'
  if ([4060, 916, 911].includes(error.details?.number ?? 0)) return 'database-unavailable'
  if ([18456, 18486, 18487, 18488].includes(error.details?.number ?? 0)) return 'credentials-required'
  return 'network'
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(cancelled()) }
    signal.addEventListener('abort', abort, { once: true })
    work.then(value => { signal.removeEventListener('abort', abort); resolve(value) }, error => { signal.removeEventListener('abort', abort); reject(error) })
    if (signal.aborted) abort()
  })
}

/** Main's connection owner. A delivered IPC reply is a receipt, not permission for that caller to close a shared handle. */
export class ConnectionOpenService {
  private reuse: ConnectionReuseCoordinator<ConnectionInfo>
  private readonly receipts = new Map<string, Receipt>()
  /** In-flight ownership outlives a cancelled reply, receipt pruning and renderer/backend replacement. */
  private readonly draining = new Map<string, Receipt>()
  private readonly cancelledIds = new Set<string>()
  private readonly handles = new Map<string, Owned>()
  private readonly pendingPrunes = new Set<string>()
  private epoch = 0
  private generation = 0
  /** Active serialized SQL Server password mutation (`loginProperties`). */
  private passwordMutation?: Mutation
  /** Active non-blocking SQL Server database actions reconciled post-hoc in `finishBindingMutation`. */
  private readonly databaseMutations = new Map<string, Mutation>()
  private mutationSettlements = 0
  private readonly pageTargets = new Set<string>()
  private restoredTargets?: Set<string>

  get mutationPending(): boolean { return !!this.passwordMutation || this.mutationSettlements > 0 }

  /** Verified BigQuery principal and billing project for a live, unfenced connection handle in the current backend generation. */
  bigQueryHandle(connectionId: string): { readonly principal: string; readonly billingProject: string } | undefined {
    const generation = this.deps.generation()
    if (generation === undefined) return undefined
    const owner = this.handles.get(handleKey({ id: connectionId, generation }))
    if (!owner || owner.fenced || owner.closing) return undefined
    const principal = owner.info.authentication?.principal
    return principal?.provider === 'bigquery' ? { principal: principal.principal, billingProject: principal.project } : undefined
  }

  /** Verified principals of all live, unfenced BigQuery connection handles in the current backend generation. */
  liveBigQueryPrincipals(): ReadonlySet<string> {
    const generation = this.deps.generation()
    const principals = new Set<string>()
    if (generation === undefined) return principals
    for (const owner of this.handles.values()) {
      if (owner.fenced || owner.closing || owner.info.generation !== generation) continue
      const principal = owner.info.authentication?.principal
      if (principal?.provider === 'bigquery') principals.add(principal.principal)
    }
    return principals
  }

  constructor(private readonly deps: ConnectionOpenDeps) { this.reuse = this.coordinator() }

  async connect(options: ProviderConnectionOptions, contextValue: unknown): Promise<Settled> {
    let receipt: Receipt | undefined, prepared: PreparedRequest | undefined, ownsSettlement = false
    const provider = options.provider === 'bigquery' ? 'bigquery' : 'sqlserver'
    try {
      const context = connectContextSchema.parse(contextValue ?? {})
      receipt = this.begin(context, provider)
      const preparing = prepare('connections.connect', options, { ...context, requestId: receipt.id }, this.deps, receipt.controller.signal)
      this.track(receipt, preparing.then(value => { if (receipt!.controller.signal.aborted) value.release?.() }, () => {}))
      prepared = await abortable(preparing, receipt.controller.signal)
      receipt.targetId = prepared.context?.targetId
      const generation = this.deps.generation()
      if (generation === undefined) throw new BackendError('BACKEND_UNAVAILABLE', 'Wait for the SQL backend to become ready.')
      this.markLostBefore(generation)
      const active = receipt, request = prepared
      const { nonInteractive: _nonInteractive, ...comparisonOptions } = request.params as ProviderConnectionOptions & { nonInteractive?: boolean }
      // prepare() refused a principal of another provider, mode or project. BigQuery's pin is compared as its mode and identity.
      const expected = request.context?.expectedPrincipal, pinned = !!this.deps.authentication.resolve(request.context!.targetId!)
      const expectedPrincipal = expected?.provider === 'sqlserver' ? expected : expected?.provider === 'bigquery' ? { authentication: options.authentication, id: expected.principal } : undefined
      const result = await this.reuse.connect({
        targetId: request.context!.targetId!, generation, options: comparisonOptions,
        expectedPrincipal, credentialIntent: request.context?.credentialIntent,
        forceAuthenticate: request.requireFreshAuthentication,
        // A target main already pinned (Reconnect, startup resume, a dialog opened for it) keeps its own dataset.
        ownDataset: pinned,
        signal: active.controller.signal
      }, async signal => {
        const connection = await this.deps.open(request.params, generation, signal)
        if ((connection.bindingRevision ?? 0) !== 0) {
          await this.closeUnowned(connection)
          throw new BackendError('AUTH_IDENTITY', 'The connection settings changed during authentication. Reconnect explicitly.')
        }
        if (options.provider === 'bigquery') {
          const verified = verifiedBigQueryAuthentication(connection, options)
          if (!verified) {
            await this.closeUnowned(connection)
            throw new BackendError('AUTH_IDENTITY', 'The authenticated Google account could not be verified. Reconnect explicitly.')
          }
          return { connection, principal: { authentication: options.authentication, id: verified.principal.principal } }
        }
        const proof = verifiedConnectionAuthentication(connection, options.authentication)
        if (!proof) {
          await this.closeUnowned(connection)
          throw new BackendError('AUTH_IDENTITY', 'The authenticated server account could not be verified. Reconnect explicitly.')
        }
        return { connection, principal: proof.principal }
      }, work => this.track(active, work))
      if (result.status !== 'connected' && result.status !== 'reused') {
        if (result.status === 'failed') {
          const settlement = settle(request, { ok: false, error: result.error }, this.deps)
          ownsSettlement = true
          this.track(active, settlement)
          const failure = await abortable(settlement, active.controller.signal)
          active.state = 'cancelled'
          return failure.ok ? failure : { ...failure, connectionFailure: failureReason(failure.error, provider) }
        }
        if (result.status === 'cancelled') throw cancelled()
        throw new ConnectionPreparationError(result.status === 'identity-changed' ? 'identity-changed' : 'unknown', result.status === 'identity-changed'
          ? 'The authenticated account differs from this target. Choose a connection explicitly.' : 'This connection cannot be opened while its target is changing.')
      }
      if (active.epoch !== this.epoch) throw cancelled()
      const key = handleKey(result.connection)
      let owned = this.handles.get(key)
      if (!owned) {
        owned = { info: { ...result.connection, targetId: result.targetId }, provider, receipts: new Set(), accepted: false, fenced: false, bindingEventRevision: 0 }
        this.handles.set(key, owned)
      }
      const owner = owned
      active.handle = key
      active.targetId = result.targetId
      owner.receipts.add(active.id)
      if (!owner.initialization) {
        ownsSettlement = true
        const { password: _password, ...nonsecret } = request.validated as ConnectionOptions
        const source = { ...request, validated: request.context?.targetId === result.targetId ? request.validated : nonsecret, context: { ...request.context, targetId: result.targetId } }
        owner.initialization = this.initialize(owner, source, request.context?.targetId !== result.targetId)
      }
      this.track(active, owner.initialization)
      const initialized = await abortable(owner.initialization, active.controller.signal)
      let info = { ...initialized }
      if (!ownsSettlement) {
        // Settlement takes over the prepared request only once it starts: a connect that ended while waiting for its
        // turn has already released it.
        // A BigQuery settlement reads the handle as its turn leaves it, never the copy taken before an earlier turn changed it.
        const settle = (rebound: boolean) => {
          if (active.finished) throw cancelled()
          ownsSettlement = true
          return settleReused(request, options.provider === 'bigquery' ? { ...owner.info } : info, this.deps, result.authenticated === true, rebound).finally(() => this.retainReachablePins())
        }
        // A BigQuery connect's dataset change and its settlement share one turn, so another connect's change cannot move
        // the pin between them.
        const settlement = options.provider === 'bigquery'
          ? this.bigQueryTurn(owner, () => this.rebindBigQueryDataset(owner, active, (comparisonOptions as BigQueryConnectionOptions).dataset, pinned).then(settle))
          : settle(false)
        this.track(active, settlement)
        const outcome = await abortable(settlement, active.controller.signal)
        if (!outcome.ok) throw new OpenFailure(outcome)
        info = outcome.value as ConnectionInfo
      }
      if (active.controller.signal.aborted || active.epoch !== this.epoch || this.handles.get(key) !== owner || owner.fenced) throw cancelled()
      active.state = 'delivered'
      // Direct API callers without a request UUID have no asynchronous adoption step to acknowledge.
      if (!context.requestId) await this.accept(active.id)
      return { ok: true, value: info }
    } catch (error) {
      if (receipt) { receipt.state = 'cancelled'; this.release(receipt) }
      return error instanceof OpenFailure
        ? { ...error.result, connectionFailure: failureReason(error.result.error, provider) }
        : { ok: false, error, ...(error instanceof ConnectionPreparationError && error.credentialRejected ? { credentialRejected: true as const } : {}), connectionFailure: failureReason(error, provider) }
    } finally {
      if (!ownsSettlement) prepared?.release?.()
      this.flushPrunes()
      if (receipt) { receipt.finished = true; receipt.complete(); this.retireDrain(receipt) }
    }
  }

  /** Load databases shares Connect's pre-keyring cancellation owner, but never creates a reusable transport receipt. */
  async databases(options: ProviderConnectionOptions, contextValue: unknown, load: (params: unknown, signal: AbortSignal) => Promise<unknown>): Promise<Settled> {

    let receipt: Receipt | undefined, prepared: PreparedRequest | undefined, ownsSettlement = false
    const provider = options.provider === 'bigquery' ? 'bigquery' : 'sqlserver'
    try {
      const context = connectContextSchema.parse(contextValue ?? {})
      receipt = this.begin(context, provider)
      const active = receipt
      const preparing = prepare('connections.databases', options, { ...context, requestId: active.id }, this.deps, active.controller.signal)
      this.track(active, preparing.then(value => { if (active.controller.signal.aborted) value.release?.() }, () => {}))
      prepared = await abortable(preparing, active.controller.signal)
      active.targetId = prepared.context?.targetId
      const loading: Promise<Settled> = Promise.resolve().then(() => { if (active.controller.signal.aborted) throw cancelled(); return load(prepared!.params, active.controller.signal) })
        .then(value => ({ ok: true, value }), error => ({ ok: false, error }))
      this.track(active, loading)
      const outcome = await abortable(loading, active.controller.signal)
      if (active.epoch !== this.epoch) throw cancelled()
      const settlement = settle(prepared, outcome, this.deps)
      ownsSettlement = true
      this.track(active, settlement)
      const result = await abortable(settlement, active.controller.signal)
      active.state = 'cancelled'
      return result
    } catch (error) {
      if (receipt) receipt.state = 'cancelled'
      return { ok: false, error, ...(error instanceof ConnectionPreparationError && error.credentialRejected ? { credentialRejected: true as const } : {}) }
    } finally {
      if (!ownsSettlement) prepared?.release?.()
      this.flushPrunes()
      if (receipt) { receipt.finished = true; receipt.complete(); this.retireDrain(receipt) }
    }
  }

  /** Change Password at login (18487/18488) shares Connect's pre-keyring cancellation owner and binding gate. */
  async changePassword(params: ChangePasswordParams, contextValue: unknown, execute: (params: ChangePasswordParams, signal: AbortSignal) => Promise<ChangePasswordResult>): Promise<Settled> {
    let receipt: Receipt | undefined, prepared: PreparedRequest | undefined, ownsSettlement = false
    try {
      const context = connectContextSchema.parse(contextValue ?? {})
      receipt = this.begin(context, 'sqlserver')
      const active = receipt
      const preparing = prepare('connections.changePassword', params, { ...context, requestId: active.id }, this.deps, active.controller.signal)
      this.track(active, preparing.then(value => { if (active.controller.signal.aborted) value.release?.() }, () => {}))
      prepared = await abortable(preparing, active.controller.signal)
      active.targetId = prepared.context?.targetId
      const changing: Promise<Settled> = Promise.resolve().then(() => { if (active.controller.signal.aborted) throw cancelled(); return execute(prepared!.params as ChangePasswordParams, active.controller.signal) })
        .then(value => ({ ok: true, value }), error => ({ ok: false, error }))
      this.track(active, changing)
      const outcome = await abortable(changing, active.controller.signal)
      if (active.epoch !== this.epoch) throw cancelled()
      const settlement = settle(prepared, outcome, this.deps)
      ownsSettlement = true
      this.track(active, settlement)
      const result = await abortable(settlement, active.controller.signal)
      active.state = 'cancelled'
      return result
    } catch (error) {
      if (receipt) receipt.state = 'cancelled'
      return { ok: false, error, ...(error instanceof ConnectionPreparationError && error.credentialRejected ? { credentialRejected: true as const } : {}) }
    } finally {
      if (!ownsSettlement) prepared?.release?.()
      this.flushPrunes()
      if (receipt) { receipt.finished = true; receipt.complete(); this.retireDrain(receipt) }
    }
  }

  private begin(context: ConnectContext, provider: 'sqlserver' | 'bigquery'): Receipt {
    // Only SQL Server connects/credentials participate in SQL Server loginProperties binding mutations; BigQuery is exempt.
    if (provider !== 'bigquery' && this.mutationPending) throw new BackendError('BUSY', 'Wait for the connection settings change to finish before connecting.')
    const id = context.requestId ?? randomUUID()
    if (this.cancelledIds.delete(id)) throw cancelled()
    if (this.receipts.has(id) || this.draining.has(id)) throw new BackendError('DUPLICATE_REQUEST', 'This connection request already exists.')
    if ([...this.receipts.values()].filter(value => value.state === 'pending').length >= 8) throw new BackendError('TOO_MANY_REQUESTS', 'Too many pending connection requests.')
    if (this.draining.size >= connectionTargetLimits.targets * 4) throw new BackendError('TOO_MANY_REQUESTS', 'Too many connection requests are still ending.')
    this.pruneReceipts()
    let complete!: () => void
    const completed = new Promise<void>(resolve => { complete = resolve })
    const receipt: Receipt = { id, epoch: this.epoch, provider, controller: new AbortController(), state: 'pending', targetId: context.targetId, work: new Set(), completed, complete, finished: false }
    this.receipts.set(id, receipt)
    this.draining.set(id, receipt)
    return receipt
  }

  async accept(requestId: string): Promise<ConnectionReceiptResult> {
    const receipt = this.receipts.get(requestId)
    if (!receipt) throw new Error('This connection receipt is no longer available.')
    const owner = receipt.handle ? this.handles.get(receipt.handle) : undefined
    if (receipt.state === 'accepted') return { accepted: !!owner && !owner.fenced, retained: !!owner }
    if (receipt.state !== 'delivered' || !owner || owner.fenced || receipt.controller.signal.aborted || receipt.epoch !== this.epoch) {
      if (owner?.cleanup) await owner.cleanup
      if (owner?.closing) await owner.closing
      return { accepted: false, retained: !!receipt.handle && this.handles.has(receipt.handle) }
    }
    owner.accepted = true
    this.pageTargets.add(owner.info.targetId!)
    this.pendingPrunes.delete(owner.info.targetId!)
    owner.receipts.delete(requestId)
    receipt.state = 'accepted'
    return { accepted: true, retained: true }
  }

  /** Existing Stop also releases a reply that crossed cancellation, without touching another accepted caller. */
  cancel(requestIds: readonly string[]): number {
    let count = 0
    for (const id of requestIds) {
      const receipt = this.receipts.get(id) ?? this.draining.get(id)
      if (!receipt) {
        this.cancelledIds.add(id)
        if (this.cancelledIds.size > 64) this.cancelledIds.delete(this.cancelledIds.values().next().value!)
        continue
      }
      if (receipt.state === 'accepted' || receipt.state === 'cancelled' || receipt.controller.signal.aborted) continue
      receipt.state = 'cancelled'
      receipt.controller.abort()
      this.release(receipt)
      count++
    }
    return count
  }

  /** Stop replies promptly to Connect; this acknowledgement also waits for its owned credential and cleanup work. */
  async cancelAndDrain(requestIds: readonly string[]): Promise<number> {
    const receipts = new Set(requestIds.flatMap(id => this.receipts.get(id) ?? this.draining.get(id) ?? []))
    const count = this.cancel(requestIds)
    await Promise.all([...receipts].map(receipt => this.drain(receipt)))
    return count
  }

  /** Main's checkpoint drains already-cancelled old-page work without cancelling or adopting any active request. */
  async whenCancelledWorkDrained(): Promise<void> {
    for (;;) {
      if ([...this.draining.values()].some(receipt => receipt.state === 'pending' && !receipt.controller.signal.aborted))
        throw new BackendError('BUSY', 'Wait for the current connection attempt to finish before keeping or closing the session.')
      const cancelled = [...this.draining.values()].filter(receipt => receipt.controller.signal.aborted || receipt.state === 'cancelled')
      if (!cancelled.length) return
      await Promise.all(cancelled.map(receipt => this.drain(receipt)))
    }
  }

  private async drain(receipt: Receipt): Promise<void> {
    await receipt.completed
    // Completion may have started cleanup after an aborted await, or preparation may finish after Connect replied.
    while (receipt.work.size) await Promise.all([...receipt.work])
  }

  private track(receipt: Receipt, work: Promise<unknown>): void {
    // Track completion only: a settled promise must not retain prepared options, plaintext or a connection answer.
    const drained = work.then(() => {}, () => {})
    receipt.work.add(drained)
    this.draining.set(receipt.id, receipt)
    void drained.then(() => { receipt.work.delete(drained); this.retireDrain(receipt) })
  }

  private retireDrain(receipt: Receipt): void {
    if (receipt.finished && !receipt.work.size && this.draining.get(receipt.id) === receipt) this.draining.delete(receipt.id)
  }

  pruneTargets(targetIds: readonly string[]): number {
    for (const id of targetIds) {
      if ([...this.handles.values()].some(owner => owner.info.targetId === id && owner.accepted)) continue
      if (this.pendingPrunes.size < connectionTargetLimits.targets) this.pendingPrunes.add(id)
    }
    return this.flushPrunes()
  }

  /** Only main's strict session reader supplies this set; renderer snapshots cannot retire account evidence. */
  retainTargets(targetIds: readonly string[]): void {
    this.restoredTargets = new Set(targetIds)
    this.retainReachablePins()
  }

  private retainReachablePins(): void {
    if (!this.restoredTargets) return
    const retained = new Set([...this.restoredTargets, ...this.pageTargets])
    for (const owner of this.handles.values()) if (owner.info.targetId) retained.add(owner.info.targetId)
    for (const receipt of this.receipts.values()) if (receipt.targetId && (receipt.state === 'pending' || receipt.state === 'delivered')) retained.add(receipt.targetId)
    this.deps.authentication.retain(retained)
  }

  private flushPrunes(): number {
    let pruned = 0
    for (const id of this.pendingPrunes) {
      if (this.reuse.hasTarget(id) || [...this.receipts.values()].some(receipt => receipt.targetId === id && (receipt.state === 'pending' || receipt.state === 'delivered'))) continue
      if (this.reuse.removeTarget(id)) {
        this.deps.authentication.forget(id)
        this.pageTargets.delete(id)
        this.restoredTargets?.delete(id)
        this.pendingPrunes.delete(id)
        pruned++
      }
    }
    return pruned
  }

  async disconnect(connectionId: string): Promise<{ disconnected: boolean; failedAborts?: number }> {
    const generation = this.deps.generation(), owner = [...this.handles.values()].find(value => value.info.id === connectionId && value.info.generation === generation)
    if (!owner) {
      if (this.mutationPending) throw new BackendError('BUSY', 'Wait for the connection settings change to finish before disconnecting.')
      return { disconnected: false }
    }
    if (owner.provider !== 'bigquery' && this.mutationPending) throw new BackendError('BUSY', 'Wait for the connection settings change to finish before disconnecting.')
    if (owner.closing || owner.fenced || !this.reuse.beginDisconnect(owner.info)) throw new Error('This connection is already being disconnected.')
    owner.fenced = true
    const closing = this.deps.close(owner.info)
    owner.closing = closing.then(() => true, () => false)
    try {
      const result = await closing
      this.reuse.finishDisconnect(owner.info, true)
      this.handles.delete(handleKey(owner.info))
      this.flushPrunes()
      this.retainReachablePins()
      return result
    } catch (error) {
      this.reuse.finishDisconnect(owner.info, false)
      owner.fenced = false
      throw error
    } finally { owner.closing = undefined }
  }

  /**
   * A BigQuery connect that main reused for a live handle naming another default dataset: the backend sets it on the handle
   * (with the location it implies), then main moves its binding and pin and tells the renderer, as a SQL Server binding
   * change does. Answers whether the dataset changed; a failure leaves the handle's dataset as it was.
   */
  private bigQueryTurn<T>(owner: Owned, work: () => Promise<T>): Promise<T> {
    const turn = (owner.rebinding ?? Promise.resolve()).catch(() => {}).then(work)
    owner.rebinding = turn
    return turn
  }

  /**
   * Runs in the owner's BigQuery turn. Answers whether the dataset changed; a failure before the backend answers leaves the
   * handle's dataset as it was. Once the backend has changed it, main records the change even if the connect was
   * cancelled meanwhile, so the backend, main and the renderer agree (docs/connection-ownership.md).
   */
  private async rebindBigQueryDataset(owner: Owned, receipt: Receipt, requested: string | undefined, pinned: boolean): Promise<boolean> {
    const dataset = requested || undefined
    const handle = { id: owner.info.id, generation: owner.info.generation }, binding = this.reuse.binding(handle)
    const key = handleKey(handle), current = () => this.deps.generation() === handle.generation && this.handles.get(key) === owner && !owner.fenced && !owner.closing
    // A handle disconnected while this connect waited for its turn: nothing to settle.
    if (!binding || !current()) throw cancelled()
    if (binding.options.provider !== 'bigquery') return false
    const same = (binding.options.dataset || undefined) === dataset
    // Drift is re-sent only by a turn free to change the handle; one that is not settles on main's own dataset.
    if (same && (!owner.datasetDrift || !owner.accepted)) return false
    if (receipt.controller.signal.aborted) throw cancelled()
    // A pinned target matched this handle on its own dataset; a change since (a stopped connect's) is not its to undo.
    if (pinned && !same) throw new BackendError('BUSY', 'This connection changed its default dataset meanwhile. Connect again.')
    // A receipt delivered before the change would hand the renderer the old dataset after the change event it ignored.
    if (!owner.accepted || [...owner.receipts].some(id => id !== receipt.id && this.receipts.get(id)?.state === 'delivered'))
      throw new BackendError('BUSY', 'Wait for this connection to finish opening before changing its default dataset.')
    if (!this.deps.setBigQueryDataset) throw new BackendError('BACKEND_ERROR', 'This connection cannot change its default dataset.')
    // Until main records the answer the backend may hold either dataset (a deadline can answer before the change lands);
    // the next turn re-sends, which is harmless when nothing changed.
    const pin = this.deps.authentication.resolve(binding.targetId)
    if (!pin?.expectedPrincipal) throw cancelled()
    owner.datasetDrift = true
    // A handle a disconnect closed meanwhile is refused by dispatch as not BigQuery's: that is this connect cancelled.
    const answer = await this.deps.setBigQueryDataset(handle, dataset).catch(error => { throw current() ? error : cancelled() })
    if ((answer.dataset || undefined) !== dataset) throw new BackendError('BACKEND_ERROR', 'The default dataset could not be changed.')
    if (!current() || this.deps.authentication.resolve(binding.targetId) !== pin || !this.reuse.rebindDataset(handle, dataset)) throw cancelled()
    this.deps.authentication.rebindDataset(binding.targetId, dataset)
    const options = this.reuse.binding(handle)!.options
    const authentication = connectionAuthenticationSchema.parse({ principal: pin.expectedPrincipal, ...pin.credential ? { credential: pin.credential } : {} })
    owner.info = Object.freeze({ ...owner.info, database: dataset ?? '' })
    owner.initialization = Promise.resolve(owner.info)
    this.deps.bindingsChanged?.(connectionBindingsChangedSchema.parse({ generation: handle.generation, changes: [{ targetId: binding.targetId, handle, revision: ++owner.bindingEventRevision, options, authentication }] }))
    owner.datasetDrift = false
    return true
  }

  beginBindingMutation(request: ActionExecuteRequest): string | undefined {
    const password = request.action === 'loginProperties' && request.loginChanges.password ? request.secrets?.password : undefined
    const database = 'target' in request && request.target.kind === 'database' && ['rename', 'delete', 'detach', 'restore', 'restoreFiles'].includes(request.action)
    if (password === undefined && !database) return undefined
    const generation = this.deps.generation()
    if (generation === undefined) throw new BackendError('BACKEND_UNAVAILABLE', 'The SQL backend is not running.')
    const sqlHandles = [...this.handles.values()]
      .filter(owner => owner.provider !== 'bigquery' && owner.accepted && owner.info.generation === generation)
      .map(owner => ({ id: owner.info.id, generation }))
    const id = randomUUID()
    if (password === undefined) {
      // Database actions (rename, delete, detach, restore, restoreFiles) reconcile post-hoc without holding a global
      // fence across potentially long-running SQL Server execution, while remaining mutually exclusive with an active
      // password mutation so vault settlement cannot race database rebinding.
      if (this.mutationPending) {
        throw new BackendError('BUSY', 'Wait for the current connection operation to finish before changing connection settings.')
      }
      this.databaseMutations.set(id, { id, kind: 'database', generation, handles: sqlHandles })
      return id
    }
    if (this.mutationPending || this.databaseMutations.size > 0 || hasPendingSqlCredentialRequests(this.deps.savedPasswords)
      || [...this.handles.values()].some(owner => owner.provider !== 'bigquery' && (owner.closing || owner.fenced))
      || [...this.receipts.values()].some(receipt => receipt.provider !== 'bigquery' && (receipt.state === 'pending' || receipt.state === 'delivered'))) {
      throw new BackendError('BUSY', 'Wait for the current connection operation to finish before changing connection settings.')
    }
    this.passwordMutation = { id, kind: 'password', generation, password, handles: sqlHandles }
    return id
  }

  async finishBindingMutation(id: string, result?: ActionExecuteResult): Promise<void> {
    const mutation = this.passwordMutation?.id === id ? this.passwordMutation : this.databaseMutations.get(id)
    if (!mutation) return
    if (mutation.kind === 'database') this.databaseMutations.delete(id)
    this.mutationSettlements++
    const changes: ConnectionBindingsChanged['changes'] = [], applied = new Set<string>()
    let warning: string | undefined
    const isStillValid = () => mutation.kind === 'password' ? this.passwordMutation === mutation : true
    const collectInvalidationTargets = (): Map<string, BackendConnectionHandle> => {
      const toInvalidate = new Map<string, BackendConnectionHandle>()
      for (const handle of mutation.handles) toInvalidate.set(handleKey(handle), handle)
      // For non-blocking DB actions, also cover any SQL Server handle opened during the action whose outcome is unknown.
      if (mutation.kind === 'database') {
        for (const owner of this.handles.values()) {
          if (owner.provider !== 'bigquery' && owner.info.generation === mutation.generation) {
            const handle = { id: owner.info.id, generation: mutation.generation }
            toInvalidate.set(handleKey(handle), handle)
          }
        }
      }
      return toInvalidate
    }
    try {
      if (this.deps.generation() !== mutation.generation) return
      // Project all confirmed durable changes before vault I/O: a generation loss must not leave later affected pins
      // claiming the old secret while one replacement write is draining.
      const plans = (result?.bindingChanges ?? []).flatMap(change => {
        const handle = { id: change.connectionId, generation: mutation.generation }, key = handleKey(handle), owner = this.handles.get(key), before = sqlServerBinding(this.reuse.binding(handle))
        if (!before) return []
        if (!owner?.accepted) {
          this.reuse.invalidateBinding(handle)
          return []
        }
        const passwordChanged = mutation.kind === 'password' && change.passwordChanged === true
        if (!this.reuse.applyBinding(handle, change, passwordChanged ? mutation.password : undefined)) {
          if (change.bindingRevision > before.bindingRevision) this.reuse.invalidateBinding(handle)
          return []
        }
        applied.add(key)
        const after = sqlServerBinding(this.reuse.binding(handle))!, pin = this.deps.authentication.resolve(before.targetId)
        if (!pin?.expectedPrincipal) { this.reuse.invalidateBinding(handle); return [] }
        if (passwordChanged && pin.credential) rejectCredentialReference(this.deps.savedPasswords, pin.credential, before.options)
        const authentication = connectionAuthenticationSchema.parse({ principal: pin.expectedPrincipal, credential: passwordChanged ? null : pin.credential ?? null })
        this.deps.authentication.rebind(before.targetId, before.options, after.options, authentication)
        return [{ change, passwordChanged, handle, key, owner, before, after, principal: pin.expectedPrincipal, previousCredential: pin.credential }]
      })
      if (result?.bindingChangesComplete !== true) {
        for (const [key, handle] of collectInvalidationTargets()) if (!applied.has(key)) this.reuse.invalidateBinding(handle)
      }
      for (const plan of plans) {
        const { change, passwordChanged, handle, key, owner, before, after, principal, previousCredential } = plan
        let credential = previousCredential
        if (passwordChanged) {
          credential = undefined
          if (previousCredential) {
            try {
              credential = await this.replaceRememberedCredential(previousCredential, after.options, mutation.password)
            } catch {
              await this.deps.savedPasswords.forgetRejected(previousCredential, before.options).catch(() => {})
              warning = 'The password changed, but its saved credential could not be updated. Enter credentials to reconnect.'
            }
          }
        }
        if (!this.deps.authentication.resolve(before.targetId)) continue
        const authentication = connectionAuthenticationSchema.parse({ principal, credential: credential ?? null })
        this.deps.authentication.rebind(before.targetId, after.options, after.options, authentication)
        if (!isStillValid() || this.deps.generation() !== mutation.generation || this.handles.get(key) !== owner) continue
        owner.info = Object.freeze({ ...owner.info, database: change.newDatabase ?? owner.info.database, authentication, bindingRevision: change.bindingRevision })
        owner.initialization = Promise.resolve(owner.info)
        changes.push({ targetId: before.targetId, handle, revision: ++owner.bindingEventRevision,
          bindingRevision: change.bindingRevision, options: after.options, authentication })
      }
      if (changes.length) this.deps.bindingsChanged?.(connectionBindingsChangedSchema.parse({ generation: mutation.generation, changes, ...warning ? { warning } : {} }))
    } catch (error) {
      for (const handle of collectInvalidationTargets().values()) this.reuse.invalidateBinding(handle)
      throw error
    } finally {
      this.mutationSettlements--
      if (this.passwordMutation === mutation) this.passwordMutation = undefined
    }
  }

  private async replaceRememberedCredential(previous: ConnectionCredentialReference, options: ConnectionOptions, password?: string): Promise<ConnectionCredentialReference> {
    if (password === undefined || !await this.deps.savedPasswords.storageAvailable()) throw new Error('The saved credential cannot be updated.')
    const current = await this.deps.savedPasswords.reference(previous.profileId, options)
    if (!current || current.revision !== previous.revision && await this.deps.savedPasswords.getReferenced(current, options) !== password) throw new Error('The saved credential revision changed.')
    if (current.revision === previous.revision) await this.deps.savedPasswords.set(previous.profileId, { ...options, password })
    const reference = await this.deps.savedPasswords.reference(previous.profileId, options)
    if (!reference || await this.deps.savedPasswords.getReferenced(reference, options) !== password) throw new Error('The replacement credential is unavailable.')
    admitVerifiedCredentialReference(this.deps.savedPasswords, reference)
    await this.deps.savedPasswords.clearRejected?.(reference, options).catch(() => {})
    return reference
  }

  backendState(state: BackendState): void {
    if (state.status === 'stopped') { this.reset(); return }
    if ('generation' in state) this.markLostBefore(state.generation)
    if ('lost' in state && state.lost) this.markLostBefore(state.lost.generation + 1)
  }

  reset({ replaceRenderer = false }: { replaceRenderer?: boolean } = {}): void {
    this.epoch++
    for (const receipt of this.receipts.values()) if (receipt.state !== 'accepted') receipt.controller.abort()
    this.receipts.clear()
    this.cancelledIds.clear()
    if (replaceRenderer) this.pendingPrunes.clear()
    this.handles.clear()
    this.passwordMutation = undefined
    this.databaseMutations.clear()
    this.reuse.dispose()
    this.reuse = this.coordinator()
    this.generation = 0
    if (replaceRenderer) { this.pageTargets.clear(); this.restoredTargets = undefined }
    else this.flushPrunes()
  }

  private markLostBefore(generation: number): void {
    if (generation <= this.generation) return
    this.generation = generation
    this.reuse.markLostBefore(generation)
    for (const [key, owner] of this.handles) if (owner.info.generation < generation) this.handles.delete(key)
    for (const receipt of this.receipts.values()) if (receipt.handle && !this.handles.has(receipt.handle)) receipt.state = 'cancelled'
    this.flushPrunes()
  }

  private async initialize(owner: Owned, prepared: PreparedRequest, equivalentTarget: boolean): Promise<ConnectionInfo> {
    try {
      const outcome = await settle(prepared, { ok: true, value: { ...owner.info } }, { ...this.deps, disconnect: async () => { await this.close(owner) } })
      if (!outcome.ok) throw new OpenFailure(outcome)
      const info = outcome.value as ConnectionInfo
      if (!info.authentication || !info.targetId) {
        await this.close(owner)
        throw new OpenFailure({ ok: false, error: new Error('The authenticated connection receipt is incomplete.') })
      }
      if (equivalentTarget && prepared.context?.mode !== 'background' && (prepared.context?.credentialPolicy === 'remember' || prepared.context?.credentialPolicy === 'forget' || prepared.context?.remember !== undefined)) info.credentialUpdated = true
      owner.info = Object.freeze(info)
      return owner.info
    } finally {
      // A cancelled old page can finish its authenticated vault write after the replacement's restore completed.
      this.retainReachablePins()
    }
  }

  private release(receipt: Receipt): void {
    const owner = receipt.handle ? this.handles.get(receipt.handle) : undefined
    if (!owner) return
    owner.receipts.delete(receipt.id)
    owner.cleanup ??= (async () => {
      await owner.initialization?.catch(() => {})
      if (!owner.accepted && !owner.receipts.size && this.handles.get(handleKey(owner.info)) === owner) await this.close(owner)
    })().catch(() => {}).finally(() => { owner.cleanup = undefined })
    this.track(receipt, owner.cleanup)
  }

  private close(owner: Owned): Promise<boolean> {
    if (owner.closing) return owner.closing
    if (this.handles.get(handleKey(owner.info)) !== owner) return Promise.resolve(true)
    owner.fenced = true
    this.reuse.beginDisconnect(owner.info)
    owner.closing = (async () => {
      try {
        await this.deps.close(owner.info)
        this.reuse.finishDisconnect(owner.info, true)
        if (this.handles.get(handleKey(owner.info)) === owner) this.handles.delete(handleKey(owner.info))
        this.flushPrunes()
        this.retainReachablePins()
        return true
      } catch {
        this.reuse.finishDisconnect(owner.info, false)
        owner.fenced = false
        return false
      } finally { owner.closing = undefined }
    })()
    return owner.closing
  }

  private async closeUnowned(info: ConnectionInfo): Promise<void> {
    if (this.deps.generation() !== info.generation) return
    await this.deps.close(info).catch(() => {})
  }

  private coordinator(): ConnectionReuseCoordinator<ConnectionInfo> { return new ConnectionReuseCoordinator({ dispose: info => this.closeUnowned(info) }) }

  private pruneReceipts(): void {
    for (const [id, receipt] of this.receipts) {
      if (this.receipts.size < connectionTargetLimits.targets * 4) break
      if ((receipt.state === 'accepted' || receipt.state === 'cancelled') && !this.draining.has(id)) this.receipts.delete(id)
    }
    if (this.receipts.size >= connectionTargetLimits.targets * 4) throw new BackendError('TOO_MANY_REQUESTS', 'Too many unaccepted connection receipts.')
  }
}
