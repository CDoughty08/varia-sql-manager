import { isKeptCustomKind } from '../../../shared/files/session'
import { isQueryDocument, type BigQueryMode, type MultiDocumentTarget, type QueryDocument, type SessionNotice } from '../documents'
import type { ConnectionService } from './connections'
import { isBigQueryConnection, isLiveConnection } from './connection-availability'
import type { DocumentService } from './documents'
import { stillBusy, unfinished, type FileService } from './files'
import type { QueryService } from './queries'
import type { ConnectionTargetService } from './connection-targets'
import { findMatchingLiveSqlServerTarget, isSqlServerTarget, type BackendConnectionHandle, type ConnectionTarget } from '../../../shared/connection-targets'

export type TargetPatch = Partial<Pick<QueryDocument, 'connectionId' | 'database' | 'targetId' | 'attachWanted'>>
const noTargets: readonly ConnectionTarget[] = Object.freeze([])
const errorText = (error: unknown): string => error instanceof Error ? error.message : 'The operation failed.'

/** Which server and database each query runs against. The toolbar, Object Explorer, and the pickers all go through it. */
export class TargetService {
  private readonly coalesced = new Set<(from: string, to: string) => void>()
  /** Detached request receipts can outlive the document that submitted them. */
  onCoalesced(listener: (from: string, to: string) => void): () => void {
    this.coalesced.add(listener)
    return () => this.coalesced.delete(listener)
  }
  constructor(
    private readonly documents: DocumentService,
    private readonly queries: Pick<QueryService, 'isRunning' | 'mayHaveTransaction' | 'confirmSessions'> & Partial<Pick<QueryService, 'sessionEnded' | 'sessionNote' | 'sessionLocation' | 'confirmLocationSwitch' | 'holdsJob' | 'isGated'>>,
    private readonly connections: Pick<ConnectionService, 'get'>,
    private readonly files: Pick<FileService, 'clearError' | 'reportError'>,
    private readonly registry?: Pick<ConnectionTargetService, 'get' | 'getSnapshot' | 'subscribe'>,
    /** A BigQuery dataset's location, as the dataset list read it (absent when BigQuery named none). */
    private readonly datasetLocation?: (connectionId: string, dataset: string) => string | undefined
  ) {}
  getSnapshot = (): readonly ConnectionTarget[] => this.registry?.getSnapshot() ?? noTargets
  subscribe = (listener: () => void): (() => void) => this.registry?.subscribe(listener) ?? (() => {})
  targetForConnection(connectionId: string): string | undefined {
    const connection = this.connections.get(connectionId)
    if (!isLiveConnection(connection)) return undefined
    return this.getSnapshot().find(target => target.lifecycle.state === 'connected'
      && target.lifecycle.handle.id === connectionId && target.lifecycle.handle.generation === connection.generation)?.id
  }
  update(tabId: string, patch: TargetPatch): void {
    const current = this.documents.get(tabId)
    if (current && Object.entries(patch).every(([key, value]) => current[key as keyof TargetPatch] === value)) return
    // A value opened from the results (XML, JSON, plan) never has a server or database; multi-server tabs manage targets via multiTargets[].
    if (current && (!isQueryDocument(current) || current.multiMode)) return
    // The query's results stay, as in SSMS: they live until it runs again, closes, or the user closes them. A query moved
    // to another connection starts afresh, so a notice about its old session no longer applies. One disconnected from its
    // target may come back to it, and then says what ended the session.
    const moved = current && 'connectionId' in patch && patch.connectionId !== current.connectionId
    const targetId = patch.targetId ?? (patch.connectionId ? this.targetForConnection(patch.connectionId) : undefined)
    const association = targetId ? { targetId, attachWanted: patch.attachWanted ?? true } : moved && patch.connectionId ? { targetId: undefined, attachWanted: undefined } : {}
    const remembered = moved && targetId && targetId === current?.targetId ? { database: current.database } : {}
    const returns = !!current?.targetId && (patch.connectionId ? targetId === current.targetId : true)
    const ending: SessionNotice = !patch.connectionId && current?.connectionId && isLiveConnection(this.connections.get(current.connectionId)) ? 'disconnected' : 'restarted'
    const notice = moved ? { sessionNotice: returns ? current.sessionNotice ?? ending : undefined } : {}
    const server = moved && !patch.connectionId && current?.connectionId ? this.connections.get(current.connectionId)?.server : undefined
    const hint = patch.connectionId ? { lastServer: undefined } : server ? { lastServer: server } : {}
    this.documents.update(tabId, { ...association, ...patch, ...remembered, ...hint, ...notice })
  }
  /**
   * Moves a query to another server (or disconnects it), ending its session first so no transaction follows it: an open
   * transaction is committed or rolled back as the user answers, and Cancel leaves the query where it was. Choosing the
   * server it already uses keeps the session, with its open transaction, temp tables, and SET options.
   */
  async changeConnection(tabId: string, connectionId?: string, direct = false): Promise<void> {
    const document = this.documents.get(tabId)
    if (!document || !isQueryDocument(document) || document.multiMode) return
    const candidate = connectionId === undefined ? undefined : this.connections.get(connectionId)
    if (connectionId !== undefined && !isLiveConnection(candidate)) { this.files.reportError('The selected connection is not connected. Choose its connection again.'); return }
    const next = candidate
    if (document.connectionId === next?.id) {
      if (!connectionId && document.attachWanted) this.documents.update(tabId, { attachWanted: false })
      return
    }
    const targetId = next ? this.targetForConnection(next.id) : document.targetId
    const database = next && (!targetId || targetId !== document.targetId) ? next.database : document.database
    await this.runDocumentTask(async () => {
      const plan = await this.queries.confirmSessions(next ? 'changeConnection' : 'disconnectQuery', [tabId], next ? { bigQuery: isBigQueryConnection(next) } : undefined)
      if (!plan) return
      const note = await this.documents.endSession(tabId, plan.get(tabId), { direct })
      if (note) this.queries.sessionNote?.(tabId, note, undefined, direct)
      if (next) {
        const current = this.connections.get(next.id)
        if (!isLiveConnection(current) || current.generation !== next.generation || targetId && this.targetForConnection(next.id) !== targetId)
          throw new Error('The selected connection changed while ending the query session. Choose its connection again.')
      }
      this.update(tabId, { connectionId: next?.id, database, targetId, attachWanted: !!next })
    })
  }
  /**
   * Turns a single-server query into a same-engine multi-server query on `targets` (several servers dropped on it), ending
   * its session first as Change Connection does: an open transaction is committed or rolled back as the user answers, and
   * Cancel leaves the query as it was. `ended` runs once the session has ended, just before the switch (the drop releases
   * the query's results there). Returns whether the query switched.
   */
  async toMultiServer(tabId: string, targets: readonly MultiDocumentTarget[], ended?: () => void, direct = false): Promise<boolean> {
    const document = this.documents.get(tabId)
    if (!document || !isQueryDocument(document) || document.multiMode || !targets.length) return false
    const live = (target: MultiDocumentTarget) => {
      const connection = target.connectionId ? this.connections.get(target.connectionId) : undefined
      return isLiveConnection(connection) ? connection.generation : undefined
    }
    const generations = targets.map(live)
    let switched = false
    await this.runDocumentTask(async () => {
      const plan = await this.queries.confirmSessions('changeConnection', [tabId], { bigQuery: targets[0]!.provider === 'bigquery' })
      if (!plan) return
      const note = await this.documents.endSession(tabId, plan.get(tabId), { direct })
      const now = this.documents.get(tabId)
      if (!now || now.multiMode || targets.some((target, index) => live(target) !== generations[index]))
        throw new Error('A server changed while ending the query session. Drag the servers onto the query again.')
      ended?.()
      this.documents.toMultiServer(tabId, targets)
      if (note) this.queries.sessionNote?.(tabId, note, undefined, direct)
      switched = true
    })
    return switched
  }
  /** Moves a query to another database, or a BigQuery query to another dataset. A dataset in another location than the
   *  query's session ends the session (a session lives in one location): `switchLocation` asks first, and Don't Switch keeps the dataset. */
  changeDatabase(tabId: string, database: string): void {
    const document = this.documents.get(tabId)
    if (!document || document.multiMode) return
    const connectionId = document.connectionId
    // A connection with a fixed location runs every session there (TabLocationAsync), so only Automatic ones switch.
    const options = connectionId ? this.connections.get(connectionId)?.options : undefined, fixed = options?.provider === 'bigquery' && !!options.location
    const from = this.queries.sessionLocation?.(tabId), to = connectionId && !fixed ? this.datasetLocation?.(connectionId, database) : undefined
    // Choosing the same dataset again still switches, as LOCATION_MISMATCH's advice says.
    if (!connectionId || !from || !to || from.toLowerCase() === to.toLowerCase()) { this.update(tabId, { database }); return }
    // The switch is a document task, so it cannot start beside another one; say so rather than drop the choice.
    if (this.documents.getSnapshot().busy) { this.files.reportError(`The dataset was not changed: wait for the current task to finish, then choose ${database} again.`); return }
    void this.switchLocation(tabId, connectionId, database, from, to)
  }
  private async switchLocation(tabId: string, connectionId: string, dataset: string, from: string, to: string): Promise<void> {
    await this.runDocumentTask(async () => {
      if (!/^\w{1,1024}$/.test(dataset) || !await this.queries.confirmLocationSwitch?.(tabId, { dataset, from, to })) return
      // A running query is asked about first (Cancel Query and Switch), then an open transaction, as on close.
      const plan = await this.queries.confirmSessions('switchLocation', [tabId])
      if (!plan || this.documents.get(tabId)?.connectionId !== connectionId) return
      const note = await this.documents.endSession(tabId, plan.get(tabId), { direct: true })
      this.queries.sessionEnded?.(tabId)
      if (note) this.queries.sessionNote?.(tabId, note, undefined, true)
      this.update(tabId, { database: dataset })
    })
  }
  /**
   * The Session chip's switch (docs/bigquery.md, Session defaults): Fresh each run ends the tab's BigQuery session first,
   * asking as a location switch does about a running query, a held job or an open transaction (Don't Switch keeps the
   * session and the mode); back to In a session only changes the mode, and the next run opens a session.
   */
  async setBigQueryMode(tabId: string, mode: BigQueryMode): Promise<boolean> {
    const document = this.documents.get(tabId)
    if (!document || !isQueryDocument(document) || document.multiMode) return false
    if (mode === 'session' || document.bigQueryMode === mode) { this.documents.update(tabId, { bigQueryMode: mode }); return true }
    if (this.documents.getSnapshot().busy) { this.files.reportError('The query was not switched to Fresh each run: wait for the current task to finish, then switch again.'); return false }
    let switched = false
    await this.runDocumentTask(async () => {
      const connectionId = this.documents.get(tabId)?.connectionId
      const plan = await this.queries.confirmSessions('freshMode', [tabId])
      if (!plan || this.documents.get(tabId)?.connectionId !== connectionId) return
      if (connectionId) {
        const note = await this.documents.endSession(tabId, plan.get(tabId), { direct: true })
        this.queries.sessionEnded?.(tabId)
        if (note) this.queries.sessionNote?.(tabId, note, undefined, true)
      }
      this.documents.update(tabId, { bigQueryMode: mode })
      switched = true
    })
    return switched
  }
  /** Bind existing documents only by the exact handle that created them; useful at the connect orchestration seam. */
  rememberConnection(connectionId: string, targetId: string): void {
    if (this.targetForConnection(connectionId) !== targetId) return
    for (const document of this.documents.getSnapshot().documents) {
      if (document.multiMode) {
        this.documents.updateMultiTarget(document.id, target => target.connectionId === connectionId && target.targetId !== targetId, { targetId, attachWanted: true })
        continue
      }
      if (document.connectionId === connectionId)
        this.documents.update(document.id, { targetId, ...isQueryDocument(document) ? { attachWanted: true } : {} })
    }
  }
  /** Reconnect opens fresh sessions for queries that still want this exact target, preserving their own databases. */
  attachTarget(targetId: string, connectionId: string, includeCustom = false): void {
    if (this.targetForConnection(connectionId) !== targetId) return
    for (const document of this.documents.getSnapshot().documents) {
      if (isQueryDocument(document) && document.multiMode) {
        this.documents.updateMultiTarget(
          document.id,
          target => target.targetId === targetId && target.connectionId !== connectionId && !!target.attachWanted,
          { connectionId, lastServer: undefined }
        )
        continue
      }
      if (document.targetId !== targetId || document.connectionId === connectionId) continue
      if (isQueryDocument(document)) {
        if (document.attachWanted) this.documents.update(document.id, { connectionId, sessionNotice: document.sessionNotice ?? 'restarted' })
      } else if ((includeCustom || this.documents.attachesOnReconnect(document.id)) && this.documents.isCustom(document.id) && this.documents.canFollowTarget(document.id, targetId))
        this.documents.update(document.id, { connectionId })
    }
    const liveTarget = this.registry?.get(targetId)
    if (!liveTarget || liveTarget.lifecycle.state !== 'connected' || !isSqlServerTarget(liveTarget) || !liveTarget.expectedPrincipal) return
    const allTargets = this.getSnapshot()
    for (const document of this.documents.getSnapshot().documents) {
      if (!isKeptCustomKind(document.kind) || !document.targetId || document.targetId === targetId) continue
      if (document.connectionId && isLiveConnection(this.connections.get(document.connectionId))) continue
      if (!this.documents.attachesOnReconnect(document.id)) continue
      const remembered = this.registry?.get(document.targetId)
      if (!remembered || !isSqlServerTarget(remembered) || !['disconnected', 'lost'].includes(remembered.lifecycle.state) || !remembered.expectedPrincipal) continue
      if (findMatchingLiveSqlServerTarget(allTargets, remembered)?.id === targetId) this.rebindKeptDocument(document.id, connectionId)
    }
  }
  /** Attaches a disconnected restored Agent document or Table Designer draft to a live SQL Server connection and its durable target. */
  rebindKeptDocument(tabId: string, connectionId: string): boolean {
    const document = this.documents.get(tabId)
    if (!document || !isKeptCustomKind(document.kind) || !this.documents.attachesOnReconnect(tabId)) return false
    if (document.connectionId && isLiveConnection(this.connections.get(document.connectionId))) return false
    const connection = this.connections.get(connectionId)
    if (!isLiveConnection(connection) || isBigQueryConnection(connection)) return false
    const targetId = this.targetForConnection(connectionId)
    if (!targetId) return false
    if (!this.documents.rebindCustomTarget(tabId, connectionId, targetId)) return false
    this.documents.update(tabId, { targetId, connectionId })
    return true
  }
  /** Main authenticated an equivalent offline target. This never migrates a live session or infers identity from names. */
  coalesceTarget(fromTargetId: string, toTargetId: string, connectionId: string, includeCustom = false): void {
    if (fromTargetId === toTargetId || this.targetForConnection(connectionId) !== toTargetId) return
    const source = this.registry?.get(fromTargetId)
    if (!source || source.lifecycle.state === 'connected' || source.lifecycle.state === 'disconnecting') return
    for (const listener of this.coalesced) listener(fromTargetId, toTargetId)
    for (const document of this.documents.getSnapshot().documents) {
      if (isQueryDocument(document) && document.multiMode && document.multiTargets?.some(target => target.targetId === fromTargetId)) {
        const migrated: MultiDocumentTarget[] = document.multiTargets.map(target => target.targetId === fromTargetId
          ? { ...target, targetId: toTargetId, connectionId: target.attachWanted ? connectionId : undefined, lastServer: undefined }
          : target)
        const deduped: MultiDocumentTarget[] = []
        const byTargetId = new Map<string, number>()
        for (const target of migrated) {
          if (target.targetId === undefined) { deduped.push(target); continue }
          const existingIndex = byTargetId.get(target.targetId)
          if (existingIndex === undefined) {
            byTargetId.set(target.targetId, deduped.length)
            deduped.push(target)
          } else {
            const existing = deduped[existingIndex]!
            deduped[existingIndex] = {
              ...existing,
              connectionId: existing.connectionId ?? target.connectionId,
              enabled: existing.enabled || target.enabled,
              attachWanted: existing.attachWanted || target.attachWanted
            }
          }
        }
        this.documents.setMultiTargets(document.id, deduped)
        continue
      }
      if (document.targetId !== fromTargetId) continue
      if (isQueryDocument(document)) {
        this.documents.update(document.id, { targetId: toTargetId, connectionId: document.attachWanted ? connectionId : undefined,
          lastServer: undefined, ...document.attachWanted ? { sessionNotice: document.sessionNotice ?? 'restarted' } : {} })
      } else if (this.documents.isCustom(document.id) && this.documents.coalesceTarget(document.id, fromTargetId, toTargetId)) {
        this.documents.update(document.id, { targetId: toTargetId, connectionId: includeCustom ? connectionId : undefined })
      }
    }
  }
  /** The user's Disconnect of the server cleared the current handle; preserve exact associations and retained output. */
  detached(targetId: string, handle: BackendConnectionHandle): void {
    const target = this.registry?.get(targetId), connection = this.connections.get(handle.id)
    if (!target || target.lifecycle.state !== 'disconnected' || !connection || connection.targetId !== targetId || connection.generation !== handle.generation) return
    for (const document of this.documents.getSnapshot().documents) {
      if (isQueryDocument(document) && document.multiMode) {
        this.documents.updateMultiTarget(
          document.id,
          item => item.connectionId === handle.id && (item.targetId === undefined || item.targetId === targetId),
          item => ({ ...item, connectionId: undefined, lastServer: item.lastServer ?? connection.server })
        )
        continue
      }
      if (document.connectionId !== handle.id || document.targetId !== undefined && document.targetId !== targetId) continue
      if (isQueryDocument(document)) {
        this.documents.update(document.id, { connectionId: undefined, sessionNotice: document.sessionNotice ?? 'disconnected' })
        this.queries.sessionEnded?.(document.id)
      } else if (this.documents.isCustom(document.id)) this.documents.update(document.id, { connectionId: undefined })
    }
  }
  /** Compatibility for an explicit Reconnect of an exact prior handle. Registry-backed custom documents follow only
   *  the same target; their providers own draft state. Restored queries attach through attachTarget instead. */
  retarget(oldId: string, newId: string): void {
    const targetId = this.targetForConnection(newId)
    for (const document of this.documents.getSnapshot().documents) {
      if (isQueryDocument(document) && document.multiMode) {
        this.documents.updateMultiTarget(
          document.id,
          item => item.connectionId === oldId && (!item.targetId || item.targetId === targetId),
          item => ({ ...item, connectionId: newId, ...targetId ? { targetId, attachWanted: item.attachWanted ?? true } : {} })
        )
        continue
      }
      if (document.connectionId !== oldId) continue
      if (document.targetId && document.targetId !== targetId) continue
      if (isQueryDocument(document)) this.documents.update(document.id, { connectionId: newId, ...targetId ? { targetId, attachWanted: document.attachWanted ?? true } : {}, sessionNotice: document.sessionNotice ?? 'restarted' })
      else if (targetId && document.targetId === targetId && this.documents.isCustom(document.id) && this.documents.canFollowTarget(document.id, targetId)) this.documents.update(document.id, { connectionId: newId })
    }
  }
  /** Disconnects every query that is not running, ending its session (open transactions are asked about once, first);
   *  the running ones stay connected and are reported, and so does one that finished during the prompt with a transaction
   *  nobody was asked about. */
  async disconnectAll(): Promise<void> {
    await this.runDocumentTask(async () => {
      // A table designer has no session to end, and keeps its server, as SSMS's does.
      const connected = this.documents.getSnapshot().documents.filter(document =>
        isQueryDocument(document) && !document.multiMode && document.connectionId !== undefined)
      // A BigQuery query holding a job (running, or left running) stays connected, as a running query does.
      const holding = new Set((await Promise.all(connected.map(async document => await this.queries.holdsJob?.(document.id) ? [document.id] : []))).flat())
      const asked = new Set(connected.filter(document => !this.queries.isRunning(document.id) && !holding.has(document.id)).map(document => document.id))
      const plan = await this.queries.confirmSessions('disconnectAll', [...asked])
      if (!plan) return
      let running = 0, unsent = 0, unasked = 0
      for (const document of this.documents.getSnapshot().documents) {
        if (!isQueryDocument(document)) continue
        if (document.multiMode) {
          if (!document.multiTargets?.some(item => item.connectionId !== undefined)) continue
          if (this.queries.isRunning(document.id)) { running++; if (this.queries.isGated?.(document.id)) unsent++; continue }
          this.documents.updateMultiTarget(
            document.id,
            item => item.connectionId !== undefined,
            item => {
              const server = item.connectionId ? this.connections.get(item.connectionId)?.server : undefined
              return {
                ...item,
                connectionId: undefined,
                ...item.targetId !== undefined ? { attachWanted: false } : {},
                ...server ? { lastServer: server } : {}
              }
            }
          )
          continue
        }
        const { id, connectionId } = document
        if (connectionId === undefined) continue
        if (this.queries.isRunning(id) || holding.has(id) && await this.queries.holdsJob?.(id)) { running++; if (this.queries.isGated?.(id)) unsent++; continue }
        if (!asked.has(id) && await this.queries.mayHaveTransaction(id)) { unasked++; continue }
        const note = await this.documents.endSession(id, plan.get(id))
        if (note) this.queries.sessionNote?.(id, note)
        this.update(id, { connectionId: undefined, attachWanted: false })
      }
      const kept = [stillBusy(running, unsent, 'connected'), unfinished(unasked, 'connected')]
      if (running || unasked) throw new Error(kept.filter(Boolean).join(' '))
    })
  }
  /** Runs a task under the document lock, reporting failures in the file error banner. */
  async runDocumentTask(action: () => Promise<void>): Promise<void> {
    if (this.documents.getSnapshot().busy) return
    this.files.clearError()
    try { await this.documents.runTask(action) }
    catch (error) { this.files.reportError(errorText(error)) }
  }
}
