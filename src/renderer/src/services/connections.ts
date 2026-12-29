import type { BigQueryConnectionOptions, ConnectionInfo, ConnectionOptions, ProviderConnectionOptions } from '../../../shared/contracts'
import { canBulkReconnect, connectionAuthenticationSchema, connectionDetailsSchema, identityOptionsOf, isBigQueryTarget, targetOptionsOf, targetServerName, type BackendConnectionHandle, type ConnectionAuthentication, type ConnectionDetails, type ConnectionLifecycle, type ConnectionFailureReason, type ConnectionTargetOptions } from '../../../shared/connection-targets'
import { SnapshotStore } from '../core/store'
import { ConnectionTargetService, type ConnectionCompletion, type ConnectionCredentialIntent, type ConnectionOperation } from './connection-targets'
import type { ConnectionBindingsChanged } from '../../../shared/connection-bindings'
import { isBigQueryConnection, isLiveConnection } from './connection-availability'

/** Connection settings without the password, which the renderer never keeps: a reconnect asks for it again, unless main
 *  remembers one for the same credentials (Remember password) and fills it in itself. */
export type SavedOptions = Omit<ConnectionOptions, 'password'> | BigQueryConnectionOptions
/** A connection Object Explorer shows. `lost` means its backend generation ended; only Reconnect replaces it. */
export interface LiveConnection extends ConnectionInfo {
  readonly options: SavedOptions
  readonly targetId?: string
  readonly inExplorer?: boolean
  readonly lost?: true
  readonly reconnectable?: true
  readonly lifecycle?: ConnectionLifecycle
}
/** Main supplies both fields after authenticated adoption/reuse. No renderer equality key crosses this seam. */
export interface TargetConnectionInfo extends ConnectionInfo { readonly targetId?: string; readonly authentication?: ConnectionAuthentication }
export interface ConnectionAttempt { readonly operation: ConnectionOperation; readonly created: boolean; readonly targetEpochs: ReadonlyMap<string, number> }
export interface ConnectionAssociationHandoff {
  /** The accepted handoff still belongs to the same source and canonical connection. */
  current(): boolean
  adopted(targetId: string): void
  complete(): void
  abandon(explicitlyCancelled?: boolean): void
  /**
   * A pending choice holding this handoff open (the Connection Details review) that a close or reload going ahead cancels
   * instead of being refused by it: a Windows session end must not wait on a dialog. Returns the unregistration.
   */
  yieldTo(cancel: () => void): () => void
}

function withoutPassword(options: ProviderConnectionOptions): SavedOptions {
  if (options.provider === 'bigquery') return { ...options }
  const saved: ConnectionOptions = { ...options }
  delete saved.password
  return saved
}

// The registry owns adopted targets. The legacy lane remains until the connect IPC owner supplies verified receipts.
export class ConnectionService extends SnapshotStore<readonly LiveConnection[]> {
  /** Connections from generations before this one are lost. */
  private liveGeneration = 0
  private legacy: readonly LiveConnection[] = []
  private readonly metadata = new Map<string, ConnectionInfo>()
  private readonly legacyDetails = new Map<string, ConnectionDetails>()
  private readonly targetEpochs = new Map<string, number>()
  private readonly targetStates = new Map<string, string>()
  private readonly associationHandoffs = new Map<symbol, () => void>()
  private readonly checkpointYields = new Map<symbol, () => void>()
  private targetRevision = 0
  private readonly unsubscribe: () => void
  constructor(readonly connectionTargets = new ConnectionTargetService()) {
    super([])
    this.unsubscribe = connectionTargets.subscribe(() => this.refresh())
  }
  get(id: string): LiveConnection | undefined { return this.getSnapshot().find(connection => connection.id === id || connection.targetId === id) }
  /** Connections that can still run queries. */
  live(): LiveConnection[] { return this.getSnapshot().filter(connection => this.isLive(connection.id)) }
  /** The connection is still there and was not lost with its backend generation. */
  isLive(id: string): boolean { return isLiveConnection(this.get(id)) }
  /** Live SQL Server connections: what SQL Server's own tools (Activity Monitor, Search Objects, Integration Services) act on. */
  liveSqlServer(): LiveConnection[] { return this.live().filter(connection => !isBigQueryConnection(connection)) }
  isLiveSqlServer(id: string): boolean { const connection = this.get(id); return isLiveConnection(connection) && !isBigQueryConnection(connection) }
  liveBigQuery(): LiveConnection[] { return this.live().filter(connection => isBigQueryConnection(connection)) }
  isLiveBigQuery(id: string): boolean { const connection = this.get(id); return isLiveConnection(connection) && isBigQueryConnection(connection) }
  bindingRevision(handle: BackendConnectionHandle): number { return this.connectionTargets.bindingRevision(handle) }
  /**
   * Refuses a checkpoint while query affinity is still being handed over. `final`: the close or reload is going ahead now,
   * so a handoff that yields (a pending details review) is cancelled; before that (the close's first look, which a Save
   * prompt can still cancel) a yielding handoff is left alone and does not refuse.
   */
  assertCheckpointReady(final = true): void {
    for (const [token, cancel] of [...this.checkpointYields]) {
      if (!final) continue
      this.checkpointYields.delete(token)
      cancel()
    }
    if ([...this.associationHandoffs.keys()].some(token => !this.checkpointYields.has(token))) throw new Error('Wait for query tabs to finish connecting, or cancel the connection dialog, before closing or reloading.')
  }
  /** Canonical adoption and query affinity must be one durable checkpoint, including across main's acknowledgement. */
  beginAssociationHandoff(attempt: ConnectionAttempt, canonical: BackendConnectionHandle & { readonly targetId: string }, settled: () => void = () => {}): ConnectionAssociationHandoff {
    const token = Symbol(), sourceId = attempt.operation.targetId, registry = this.connectionTargets
    const restoreWanted = !attempt.created && !!registry.get(sourceId)?.resumeWanted
    const canonicalId = canonical.targetId
    let adopted = false, abandoned: boolean | undefined, sourceEpoch: number | undefined, canonicalValid = true
    const intent = () => {
      const target = registry.get(canonicalId)
      return JSON.stringify([target?.inExplorer, target?.resumeWanted, target?.lifecycle])
    }
    let previousIntent = intent(), previousState = registry.get(canonicalId)?.lifecycle.state
    const canonicalCurrent = () => {
      const target = registry.get(canonicalId), current = this.get(canonicalId)
      return !!target?.inExplorer && target.resumeWanted && current?.id === canonical.id && current.generation === canonical.generation
    }
    const stop = this.subscribe(() => {
      if (sourceEpoch === undefined && registry.operation(sourceId) !== attempt.operation) sourceEpoch = this.targetEpochs.get(sourceId)
      const next = intent(), target = registry.get(canonicalId)
      if (next !== previousIntent) {
        const accepting = !adopted && target?.inExplorer && target.resumeWanted
          && (target.lifecycle.state === 'connecting' || target.lifecycle.state === 'connected' && canonicalCurrent())
        // Unexpected backend loss is not Disconnect. Any other lifecycle intent stays authoritative even if rolled back.
        const lost = previousState === 'connected' && target?.lifecycle.state === 'lost' && canonicalCurrent()
        if (!accepting && !lost) canonicalValid = false
        previousIntent = next
        previousState = target?.lifecycle.state
      }
    })
    const finish = (repair: boolean) => {
      if (!this.associationHandoffs.has(token)) return
      stop()
      try {
        if (repair && restoreWanted && canonicalId !== sourceId && canonicalValid && this.targetEpochs.get(sourceId) === sourceEpoch)
          registry.restoreCancelledConnectIntent(sourceId)
      } finally { this.associationHandoffs.delete(token); this.checkpointYields.delete(token); settled() }
    }
    this.associationHandoffs.set(token, () => finish(false))
    return {
      current: () => this.associationHandoffs.has(token) && adopted && canonicalValid && canonicalCurrent()
        && (attempt.created || canonicalId === sourceId || this.targetEpochs.get(sourceId) === sourceEpoch),
      adopted: targetId => {
        const state = registry.get(canonicalId)?.lifecycle.state
        if (targetId !== canonicalId || !canonicalCurrent() || state !== 'connected' && state !== 'lost') canonicalValid = false
        adopted = true
        if (abandoned !== undefined) finish(!abandoned)
      },
      complete: () => finish(false),
      abandon: (explicitlyCancelled = false) => {
        if (!adopted) { abandoned = explicitlyCancelled || abandoned === true; return }
        finish(!explicitlyCancelled)
      },
      yieldTo: cancel => {
        if (!this.associationHandoffs.has(token)) return () => {}
        this.checkpointYields.set(token, cancel)
        return () => { if (this.checkpointYields.get(token) === cancel) this.checkpointYields.delete(token) }
      }
    }
  }
  bindingsChanged(update: ConnectionBindingsChanged): boolean {
    const accepted = this.connectionTargets.applyBindings(update)
    for (const change of accepted) {
      const info = this.metadata.get(change.targetId)
      if (info?.id === change.handle.id && info.generation === change.handle.generation) this.metadata.set(change.targetId, { ...info, authentication: change.authentication,
        ...change.bindingRevision !== undefined ? { bindingRevision: change.bindingRevision } : {},
        database: isBigQueryTarget(change.options) ? change.options.dataset ?? '' : change.options.database || info.database })
    }
    if (accepted.length) this.refresh()
    return accepted.length > 0
  }
  add(info: ConnectionInfo, options: ProviderConnectionOptions): void {
    if (this.getSnapshot().some(connection => connection.id === info.id && connection.generation === info.generation)) return
    this.legacy = [...this.legacy, { ...this.entry(info, options), targetId: crypto.randomUUID(), inExplorer: true }]
    this.refresh()
  }
  beginConnect(options: ProviderConnectionOptions, generation: number, targetId: string = crypto.randomUUID(), details = detailsOf(options), credentialIntent: ConnectionCredentialIntent = 'preserve'): ConnectionAttempt | undefined {
    this.markLostBefore(generation)
    const registry = this.connectionTargets, created = !registry.get(targetId)
    // A new target with a connected twin's settings is usually main reusing that twin: it joins Explorer only once accepted
    // as its own, so the provisional root never flickers beside the live one.
    // BigQuery's twin may differ in its default dataset, which main then changes on the twin.
    const targetOptions = created ? targetOptionsOf(options) : undefined, encoded = targetOptions && JSON.stringify(identityOptionsOf(targetOptions))
    const shadowed = created && registry.getSnapshot().some(target => target.lifecycle.state === 'connected' && JSON.stringify(identityOptionsOf(target.options)) === encoded)
    if (shadowed) {
      const hidden = registry.addConnecting({ id: targetId, options: targetOptions!, details, inExplorer: false, resumeWanted: true }, generation, crypto.randomUUID(), credentialIntent)
      return hidden ? { operation: hidden, created, targetEpochs: new Map(this.targetEpochs) } : undefined
    }
    if (created && !registry.add({ id: targetId, options: targetOptions!, details, inExplorer: true, resumeWanted: true })) return undefined
    const operation = registry.beginConnect(targetId, generation, crypto.randomUUID(), credentialIntent)
    if (!operation && created) { registry.removeFromExplorer(targetId); registry.pruneUnreferenced(new Set(registry.getSnapshot().filter(target => target.id !== targetId).map(target => target.id))) }
    return operation ? { operation, created, targetEpochs: new Map(this.targetEpochs) } : undefined
  }
  cancelAttempt(attempt: ConnectionAttempt): void {
    const { operation } = attempt, registry = this.connectionTargets
    if (registry.operation(operation.targetId) !== operation) return
    registry.cancelConnect(operation.targetId)
    if (attempt.created) { registry.removeFromExplorer(operation.targetId); registry.pruneUnreferenced(new Set(registry.getSnapshot().filter(target => target.id !== operation.targetId).map(target => target.id))) }
  }
  failAttempt(attempt: ConnectionAttempt, reason: ConnectionFailureReason = 'unknown'): void {
    const registry = this.connectionTargets, { operation } = attempt
    if (registry.operation(operation.targetId) !== operation) return
    registry.failConnect(operation, reason)
    if (attempt.created) { registry.removeFromExplorer(operation.targetId); registry.pruneUnreferenced(new Set(registry.getSnapshot().filter(target => target.id !== operation.targetId).map(target => target.id))) }
  }
  /** Adopts only a main-verified target receipt; settings or a form's requested user never establish equivalence. */
  accept(info: ConnectionInfo, _options: ProviderConnectionOptions, targetId: string, authentication: ConnectionAuthentication, attempt?: ConnectionAttempt): ConnectionCompletion {
    if (info.generation < this.liveGeneration) return { status: 'stale', dispose: { id: info.id, generation: info.generation } }
    this.markLostBefore(info.generation)
    const registry = this.connectionTargets
    const current = registry.get(targetId)
    const proof = connectionAuthenticationSchema.safeParse(authentication)
    if (!proof.success) {
      const owner = this.getSnapshot().find(value => this.isLive(value.id) && value.id === info.id && value.generation === info.generation)
      return owner?.targetId ? { status: 'in-use', targetId: owner.targetId } : { status: 'rejected', reason: 'unknown', dispose: { id: info.id, generation: info.generation } }
    }
    let operation = attempt?.operation
    const validAttempt = operation && registry.operation(operation.targetId) === operation && operation.generation === info.generation
    const lifecycle = current?.lifecycle
    if (attempt && !validAttempt) return lifecycle?.state === 'connected' && lifecycle.handle.id === info.id && lifecycle.handle.generation === info.generation
      ? { status: 'in-use', targetId } : { status: 'stale', dispose: { id: info.id, generation: info.generation } }
    if (lifecycle?.state === 'connected' && lifecycle.handle.id === info.id && lifecycle.handle.generation === info.generation) {
      if (attempt) this.cancelAttempt(attempt)
      registry.reveal(targetId)
      return { status: 'already-current' }
    }
    if (!current || !validAttempt || !operation) return { status: 'stale', dispose: { id: info.id, generation: info.generation } }
    if (operation.targetId !== targetId) {
      // Main found an offline equivalent. It must have existed when this caller started and stayed untouched by
      // lifecycle/removal operations. Presentation edits alone do not invalidate authentication.
      if (!attempt || attempt.targetEpochs.get(targetId) !== this.targetEpochs.get(targetId) || !['disconnected', 'lost'].includes(current.lifecycle.state)) return { status: 'stale', dispose: { id: info.id, generation: info.generation } }
      this.cancelAttempt(attempt)
      operation = registry.beginConnect(targetId, info.generation, crypto.randomUUID())
      if (!operation) return { status: 'stale', dispose: { id: info.id, generation: info.generation } }
    }
    // Main's explicit vault intent can update only the credential reference after the account/handle is accepted.
    // Omitting it from the first completion preserves the old reference until same-principal reconciliation succeeds.
    const result = registry.completeConnect(operation, { id: info.id, generation: info.generation }, info.credentialUpdated ? { principal: proof.data.principal } : proof.data)
    if (result.status === 'accepted' || result.status === 'already-current') {
      if (info.credentialUpdated) registry.reconcileAuthentication({ id: info.id, generation: info.generation }, proof.data)
      this.metadata.set(targetId, info)
      this.legacyDetails.delete(targetId)
      this.legacy = this.legacy.filter(connection => connection.targetId !== targetId && (connection.id !== info.id || connection.generation !== info.generation))
      registry.reveal(targetId)
      this.refresh()
    }
    return result
  }
  /** After a reconnect, the new connection takes the lost one's place in Object Explorer. */
  replace(oldId: string, info: ConnectionInfo, options: ProviderConnectionOptions): void {
    const entry = { ...this.entry(info, options), targetId: this.get(oldId)?.targetId ?? crypto.randomUUID(), inExplorer: true }, current = this.legacy
    this.legacy = current.some(connection => connection.id === oldId) ? current.map(connection => connection.id === oldId ? entry : connection) : [...current, entry]
    this.refresh()
  }
  /** Labels this exact target. A saved profile is not proof that another target has the same credentials/settings. */
  relabel(id: string, environment: string | undefined): SavedOptions | undefined {
    const target = this.get(id)
    if (!target) return undefined
    const label = (options: SavedOptions): SavedOptions => { const next = { ...options }; if (environment) next.environment = environment; else delete next.environment; return next }
    if (target.targetId && this.connectionTargets.get(target.targetId)) this.connectionTargets.setDetails(target.targetId, { ...this.connectionTargets.get(target.targetId)!.details, environment })
    else {
      this.legacyDetails.set(target.targetId ?? target.id, { ...this.details(id)!, environment })
      this.legacy = this.legacy.map(connection => connection === target ? { ...connection, environment, options: label(connection.options) } : connection)
      this.refresh()
    }
    return label(target.options)
  }
  /**
   * A database was renamed: each of `ids` whose home database it was (compared as the backend's DatabaseChanged does, ignoring
   * case) now opens in `newName`, as the backend has moved it there. The saved options keep what the user connected with.
   */
  rehome(ids: ReadonlySet<string>, database: string, newName: string): void {
    const key = database.toLowerCase(), current = this.legacy
    if (current.some(connection => ids.has(connection.id) && connection.database.toLowerCase() === key))
      { this.legacy = current.map(connection => ids.has(connection.id) && connection.database.toLowerCase() === key ? { ...connection, database: newName } : connection); this.refresh() }
    for (const [targetId, info] of this.metadata) if (ids.has(info.id) && info.database.toLowerCase() === key) this.metadata.set(targetId, { ...info, database: newName })
    this.refresh()
  }
  /** Membership removal leaves hidden targets resolvable by their attached documents. */
  remove(id: string): void {
    const connection = this.get(id)
    if (connection?.targetId && this.connectionTargets.get(connection.targetId)) this.connectionTargets.removeFromExplorer(connection.targetId)
    else { this.legacyDetails.delete(connection?.targetId ?? id); this.legacy = this.legacy.filter(connection => connection.id !== id); this.refresh() }
  }
  disconnected(id: string): void {
    const connection = this.get(id)
    if (!connection) return
    if (connection.targetId && this.connectionTargets.get(connection.targetId)) {
      const operation = this.connectionTargets.beginDisconnect(connection.targetId, crypto.randomUUID())
      if (operation) this.connectionTargets.completeDisconnect(operation)
    } else { this.legacy = this.legacy.map(value => value === connection ? { ...value, lost: true } : value); this.refresh() }
  }
  setDetails(id: string, details: ConnectionDetails): boolean {
    const connection = this.get(id), parsed = connectionDetailsSchema.parse(details)
    if (!connection) return false
    if (connection.targetId && this.connectionTargets.get(connection.targetId)) {
      const meta = this.metadata.get(connection.targetId)
      if (meta) {
        const nextMeta = { ...meta }
        if (parsed.readOnly) nextMeta.readOnly = true
        else delete nextMeta.readOnly
        this.metadata.set(connection.targetId, nextMeta)
      }
      return this.connectionTargets.setDetails(connection.targetId, parsed)
    }
    this.legacyDetails.set(connection.targetId ?? connection.id, parsed)
    const presentation = {
      displayName: parsed.displayName,
      color: parsed.color,
      environment: parsed.environment,
      ...(parsed.readOnly ? { readOnly: true as const } : {})
    }
    this.legacy = this.legacy.map(value => {
      if (value !== connection) return value
      const next = { ...value, ...presentation, options: { ...value.options, ...presentation } }
      if (!parsed.readOnly) {
        delete (next as { readOnly?: boolean }).readOnly
        delete (next.options as { readOnly?: boolean }).readOnly
      }
      return next
    })
    this.refresh()
    return true
  }
  details(id: string): ConnectionDetails | undefined {
    const connection = this.get(id)
    if (!connection) return undefined
    const found = (connection.targetId ? this.connectionTargets.get(connection.targetId)?.details : undefined) ?? this.legacyDetails.get(connection.targetId ?? connection.id) ?? detailsOf(connection.options)
    return found.readOnly === undefined && connection.readOnly ? { ...found, readOnly: true } : found
  }
  /** The backend moved on to `generation`: every connection held by an earlier one is gone with its process. */
  markLostBefore(generation: number): void {
    if (generation <= this.liveGeneration) return
    this.liveGeneration = generation
    this.connectionTargets.markLostBefore(generation)
    const current = this.legacy
    if (current.some(connection => !connection.lost && connection.generation < generation)) {
      this.legacy = current.map(connection => !connection.lost && connection.generation < generation ? { ...connection, lost: true } : connection)
      this.refresh()
    }
  }
  private entry(info: ConnectionInfo, options: ProviderConnectionOptions): LiveConnection {
    // An answer can arrive after the push that ended its generation.
    return { ...info, options: withoutPassword(options), ...info.generation < this.liveGeneration ? { lost: true } : {} }
  }
  private refresh(): void {
    const targets = this.connectionTargets.getSnapshot(), ids = new Set(targets.map(target => target.id))
    for (const id of this.targetStates.keys()) if (!ids.has(id)) { this.targetStates.delete(id); this.targetEpochs.delete(id); this.metadata.delete(id) }
    // Either engine: a BigQuery target names its project where SQL Server's names the server, and its dataset as the database.
    const adopted = targets.map(target => {
      const { details: _details, ...state } = target, encoded = JSON.stringify(state)
      if (this.targetStates.get(target.id) !== encoded) { this.targetStates.set(target.id, encoded); this.targetEpochs.set(target.id, ++this.targetRevision) }
      const info = this.metadata.get(target.id) ?? this.legacy.find(connection => connection.targetId === target.id), lifecycle = target.lifecycle
      const live = lifecycle.state === 'connected' || lifecycle.state === 'disconnecting'
      const { autoReconnect: _autoReconnect, readOnly: detailReadOnly, ...labelPresentation } = target.details
      const readOnly = detailReadOnly !== undefined ? detailReadOnly : info?.readOnly
      const presentation = { ...labelPresentation, ...readOnly ? { readOnly: true } : {} }
      const baseInfo = info ? (() => { const { readOnly: _infoReadOnly, ...rest } = info; return rest })() : undefined
      return {
        ...baseInfo, id: live ? lifecycle.handle.id : info?.id ?? target.id, generation: live ? lifecycle.handle.generation : info?.generation ?? this.liveGeneration,
        server: info?.server ?? targetServerName(target.options), database: info?.database ?? (isBigQueryTarget(target.options) ? target.options.dataset ?? '' : target.options.database), serverVersion: info?.serverVersion ?? '',
        ...isBigQueryTarget(target.options) ? { providerId: 'bigquery' as const } : {},
        displayName: target.details.displayName, color: target.details.color, environment: target.details.environment,
        ...readOnly ? { readOnly: true } : {},
        login: info?.login ?? (isBigQueryTarget(target.options) ? undefined : target.options.username), options: optionsWith(target.options, presentation), targetId: target.id, inExplorer: target.inExplorer, lifecycle,
        ...live ? {} : { lost: true as const, ...canBulkReconnect(target) ? { reconnectable: true as const } : {} }
      }
    })
    this.publish([...this.legacy.filter(connection => !connection.targetId || !ids.has(connection.targetId)), ...adopted])
  }
  dispose(): void { for (const finish of [...this.associationHandoffs.values()]) finish(); this.unsubscribe(); this.clearListeners(); this.metadata.clear(); this.legacyDetails.clear(); this.targetEpochs.clear(); this.targetStates.clear(); this.legacy = []; this.publish([]) }
}

/** A target's settings with its labels, as the connection's options. */
export function optionsWith(options: ConnectionTargetOptions, presentation: Partial<Pick<ConnectionDetails, 'displayName' | 'color' | 'environment' | 'readOnly'>>): SavedOptions {
  const { displayName, color, environment, readOnly } = presentation
  return {
    ...options,
    ...displayName !== undefined ? { displayName } : {},
    ...color !== undefined ? { color } : {},
    ...environment !== undefined ? { environment } : {},
    ...readOnly ? { readOnly: true } : {}
  }
}
export function detailsOf(options: SavedOptions, autoReconnect: ConnectionDetails['autoReconnect'] = 'inherit'): ConnectionDetails {
  return connectionDetailsSchema.parse({
    displayName: options.displayName,
    color: options.color,
    environment: options.environment,
    ...options.readOnly !== undefined ? { readOnly: options.readOnly } : {},
    autoReconnect
  })
}
