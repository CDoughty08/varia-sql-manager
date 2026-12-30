import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { DeadlockListEntry, DeadlocksGetResult, DeadlocksListResult } from '../../../shared/deadlocks/schema'
import { pageTitle, recentDeadlocksTitle } from '../../../shared/page-title'
import type { NotificationService } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { ConnectionService } from '../services/connections'
import { CustomDocumentTargets, type FollowingDocumentTargetOptions } from '../services/custom-document-targets'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import { isBigQueryConnection } from '../services/connection-availability'

export interface DeadlockDetailState {
  readonly deadlockId: string
  readonly loading: boolean
  readonly result?: DeadlocksGetResult
  readonly error?: string
}

export interface DeadlockTabState {
  readonly id: string
  readonly connectionId: string
  readonly server: string
  readonly loading: boolean
  readonly listResult?: DeadlocksListResult
  readonly error?: string
  readonly selectedId?: string
  readonly detail?: DeadlockDetailState
}

export interface DeadlocksSnapshot {
  readonly tabs: Readonly<Record<string, DeadlockTabState>>
}

interface CachedXmlEntry {
  readonly xml: string
  readonly xmlBytes: number
  readonly memoryBytes: number
  readonly timestampUtc?: string
  readonly source?: 'ring_buffer' | 'xel'
  readonly result: DeadlocksGetResult
}

type DeadlockApi = Pick<VariaApi, 'deadlocksList' | 'deadlocksGet' | 'cancelActivity'>

const MAX_CACHED_GRAPHS_PER_TAB = 50
const MAX_CACHED_BYTES_PER_TAB = 8 * 1024 * 1024

function hasLoadedList(tab: DeadlockTabState | undefined): boolean {
  return tab?.listResult !== undefined && tab.listResult.state !== 'error'
}

/**
 * Manages live "Recent Deadlocks" custom document tabs (one per SQL Server connection),
 * backed by `deadlocks.list` and `deadlocks.get` (cancellable via `varia:activity-cancel`).
 */
export class DeadlockService extends SnapshotStore<DeadlocksSnapshot> implements Disposable {
  private readonly inFlightList = new Map<string, string>()
  private readonly inFlightGet = new Map<string, string>()
  private readonly loadedGraphs = new Map<string, Map<string, CachedXmlEntry>>()
  private readonly providerRegistration: Disposable
  private readonly connectionSubscription: Disposable
  private readonly documentSubscription: Disposable
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(
    private readonly documents: DocumentService,
    private readonly connections: ConnectionService,
    private readonly api: DeadlockApi,
    private readonly notifications: Pick<NotificationService, 'notify'> | undefined,
    /** A live connection's durable target: what lets a tab follow its server to a new connection. */
    targetIdOf: FollowingDocumentTargetOptions['targetIdOf'],
    focus?: (id: string) => void
  ) {
    super({ tabs: {} })
    this.targetBindings = new CustomDocumentTargets({ targetIdOf })
    const provider: CustomDocumentProvider = {
      kind: 'deadlocks',
      inSaveAll: false,
      saves: false,
      save: async () => true,
      canClose: () => undefined,
      revision: () => 0,
      focus: id => focus?.(id),
      follows: () => false,
      canFollowTarget: (id, targetId) => this.targetBindings.canFollowTarget(id, targetId),
      coalesceTarget: (id, from, to) => this.targetBindings.coalesceTarget(id, from, to),
      closed: id => {
        this.cancelAllForTab(id)
        this.targetBindings.forget(id)
        this.loadedGraphs.delete(id)
        const next = { ...this.getSnapshot().tabs }
        delete next[id]
        this.publish({ tabs: next })
      }
    }
    this.providerRegistration = this.documents.registerProvider(provider)
    const subscribe = this.connections.subscribe?.bind(this.connections)
    const unsubscribe = subscribe ? subscribe(() => this.onConnectionsChanged()) : undefined
    this.connectionSubscription = { dispose: () => { unsubscribe?.() } }
    const unfollow = this.documents.subscribe?.(() => this.followTabs())
    this.documentSubscription = { dispose: () => { unfollow?.() } }
  }

  get(tabId: string): DeadlockTabState | undefined {
    return this.getSnapshot().tabs[tabId]
  }

  /** Opens or activates the Recent Deadlocks tab for `connectionId` and immediately refreshes its list. */
  open(connectionId: string): string {
    const connection = this.connections.getSnapshot().find(c => c.id === connectionId)
    if (!connection) throw new Error('Connect to a SQL Server first.')
    if (isBigQueryConnection(connection)) throw new Error('Deadlock Graph Viewer is only available for SQL Server connections.')

    const existing = Object.values(this.getSnapshot().tabs).find(tab => tab.connectionId === connectionId)
    if (existing) {
      this.documents.activate(existing.id)
      return existing.id
    }

    const server = connection.displayName || connection.server
    const doc = this.documents.openCustom('deadlocks', pageTitle(recentDeadlocksTitle, server), connectionId, '')
    this.targetBindings.bind(doc.id, connectionId)
    const initial: DeadlockTabState = {
      id: doc.id,
      connectionId,
      server,
      loading: true
    }
    this.publish({ tabs: { ...this.getSnapshot().tabs, [doc.id]: initial } })
    void this.refresh(doc.id)
    return doc.id
  }

  private touchCachedGraph(tabId: string, deadlockId: string): CachedXmlEntry | undefined {
    const cacheMap = this.loadedGraphs.get(tabId)
    const cached = cacheMap?.get(deadlockId)
    if (cached && cacheMap) {
      cacheMap.delete(deadlockId)
      cacheMap.set(deadlockId, cached)
    }
    return cached
  }

  async refresh(tabId: string): Promise<void> {
    const tab = this.get(tabId)
    if (!tab || this.disposed) return
    this.cancelList(tabId)
    this.cancelGet(tabId)
    const requestId = crypto.randomUUID()
    this.inFlightList.set(tabId, requestId)
    this.updateTab(tabId, { loading: true, error: undefined })

    let response: ApiResult<DeadlocksListResult>
    try {
      response = await this.api.deadlocksList({ requestId, connectionId: tab.connectionId })
    } catch (failure) {
      response = { ok: false, error: failure instanceof Error ? failure.message : 'Could not read recent deadlocks.' }
    }
    if (this.disposed) return
    if (this.inFlightList.get(tabId) !== requestId) {
      // Only reset loading if no superseding list request is active.
      if (!this.inFlightList.has(tabId)) this.updateTab(tabId, { loading: false })
      return
    }
    this.inFlightList.delete(tabId)

    if (!response.ok) {
      const latest = this.get(tabId)
      if (hasLoadedList(latest)) {
        this.updateTab(tabId, {
          loading: false,
          error: undefined,
          ...(latest?.detail?.loading ? { detail: { ...latest.detail, loading: false, error: response.error } } : {})
        })
        this.notifications?.notify({ severity: 'error', key: `deadlocks-refresh:${tabId}`, message: response.error })
      } else {
        this.updateTab(tabId, { loading: false, error: response.error })
      }
      return
    }
    const listResult = response.value
    const latest = this.get(tabId)
    if (listResult.state === 'error' && hasLoadedList(latest)) {
      const message = listResult.error?.message ?? 'Could not refresh recent deadlocks.'
      this.updateTab(tabId, {
        loading: false,
        error: undefined,
        ...(latest?.detail?.loading ? { detail: { ...latest.detail, loading: false, error: message } } : {})
      })
      this.notifications?.notify({
        severity: 'error',
        key: `deadlocks-refresh:${tabId}`,
        message
      })
      return
    }
    this.pruneCache(tabId, listResult.entries)
    const first = listResult.entries[0]
    const currentSelected = this.get(tabId)?.selectedId
    const nextSelected = currentSelected && listResult.entries.some(e => e.id === currentSelected)
      ? currentSelected
      : first?.id

    this.updateTab(tabId, {
      loading: false,
      listResult,
      error: undefined,
      selectedId: nextSelected,
      ...(nextSelected ? {} : { detail: undefined })
    })
    if (nextSelected) {
      const currentDetail = this.get(tabId)?.detail
      if (currentDetail?.deadlockId === nextSelected && !currentDetail.loading && !currentDetail.error && currentDetail.result?.state === 'present') {
        this.touchCachedGraph(tabId, nextSelected)
        return
      }
      const entry = listResult.entries.find(e => e.id === nextSelected)
      void this.select(tabId, nextSelected, entry)
    } else {
      this.cancelGet(tabId)
    }
  }

  async select(tabId: string, deadlockId: string, entry?: DeadlockListEntry): Promise<void> {
    const tab = this.get(tabId)
    if (!tab || this.disposed) return

    // Always cancel any pending deadlocks.get BEFORE checking the cache so an older slow
    // request can never race in and overwrite a newly selected (possibly cached) deadlock.
    this.cancelGet(tabId)

    if (tab.selectedId === deadlockId && tab.detail?.deadlockId === deadlockId && !tab.detail.loading && !tab.detail.error && tab.detail.result?.state === 'present') {
      this.touchCachedGraph(tabId, deadlockId)
      return
    }

    const cached = this.touchCachedGraph(tabId, deadlockId)
    if (cached) {
      this.updateTab(tabId, {
        selectedId: deadlockId,
        detail: {
          deadlockId,
          loading: false,
          result: cached.result
        }
      })
      return
    }

    const requestId = crypto.randomUUID()
    this.inFlightGet.set(tabId, requestId)
    this.updateTab(tabId, {
      selectedId: deadlockId,
      detail: { deadlockId, loading: true }
    })

    const source = entry?.source ?? tab.listResult?.entries.find(e => e.id === deadlockId)?.source
    let response: ApiResult<DeadlocksGetResult>
    try {
      response = await this.api.deadlocksGet({
        requestId,
        connectionId: tab.connectionId,
        deadlockId,
        ...(source ? { source } : {})
      })
    } catch (failure) {
      response = { ok: false, error: failure instanceof Error ? failure.message : 'Could not load deadlock graph.' }
    }
    if (this.disposed || this.inFlightGet.get(tabId) !== requestId) return
    this.inFlightGet.delete(tabId)
    if (this.get(tabId)?.selectedId !== deadlockId) return

    if (!response.ok) {
      this.updateTab(tabId, {
        detail: { deadlockId, loading: false, error: response.error }
      })
      return
    }
    const result = response.value
    if (result.state === 'present' && result.xml) {
      const xmlBytes = result.xmlBytes ?? result.xml.length * 2
      this.storeCachedGraph(tabId, deadlockId, {
        xml: result.xml,
        xmlBytes,
        memoryBytes: Math.max(xmlBytes, result.xml.length * 2),
        timestampUtc: result.timestampUtc,
        source: result.source,
        result: {
          state: 'present',
          deadlockId,
          timestampUtc: result.timestampUtc,
          source: result.source,
          xml: result.xml,
          xmlBytes,
          elapsedMs: 0
        }
      })
    }
    this.updateTab(tabId, {
      detail: { deadlockId, loading: false, result }
    })
  }

  private pruneCache(tabId: string, entries: readonly DeadlockListEntry[]): void {
    const map = this.loadedGraphs.get(tabId)
    if (!map) return
    const valid = new Set(entries.map(e => e.id))
    for (const key of map.keys()) {
      if (!valid.has(key)) map.delete(key)
    }
    if (map.size === 0) this.loadedGraphs.delete(tabId)
  }

  private storeCachedGraph(tabId: string, deadlockId: string, entry: CachedXmlEntry): void {
    let map = this.loadedGraphs.get(tabId)
    if (!map) {
      map = new Map()
      this.loadedGraphs.set(tabId, map)
    }
    map.delete(deadlockId)
    map.set(deadlockId, entry)

    let totalBytes = 0
    for (const item of map.values()) totalBytes += item.memoryBytes
    while (map.size > MAX_CACHED_GRAPHS_PER_TAB || (totalBytes > MAX_CACHED_BYTES_PER_TAB && map.size > 1)) {
      const oldestKey = map.keys().next().value
      if (oldestKey === undefined) break
      totalBytes -= map.get(oldestKey)?.memoryBytes ?? 0
      map.delete(oldestKey)
    }
  }

  /** A reconnect moved a tab to a new connection of its server: read from that one. */
  private followTabs(): void {
    if (this.disposed) return
    for (const tab of Object.values(this.getSnapshot().tabs)) {
      const connectionId = this.documents.get(tab.id)?.connectionId
      if (!connectionId || connectionId === tab.connectionId || !this.targetBindings.matchesConnection(tab.id, connectionId)) continue
      this.cancelAllForTab(tab.id)
      this.updateTab(tab.id, { connectionId })
      void this.refresh(tab.id)
    }
  }

  private onConnectionsChanged(): void {
    if (this.disposed) return
    const liveIds = new Set(
      this.connections.getSnapshot()
        .filter(c => !c.lost && (!c.lifecycle || c.lifecycle.state === 'connected'))
        .map(c => c.id)
    )
    for (const tab of Object.values(this.getSnapshot().tabs)) {
      if (liveIds.has(tab.connectionId)) continue
      const hadList = this.inFlightList.has(tab.id)
      const hadGet = this.inFlightGet.has(tab.id)
      if (!hadList && !hadGet) continue
      this.cancelAllForTab(tab.id)
      this.updateTab(tab.id, {
        loading: false,
        ...(hadList && !tab.listResult ? { error: 'Connection closed.' } : {}),
        ...(tab.detail?.loading ? { detail: { ...tab.detail, loading: false, error: 'Connection closed.' } } : {})
      })
    }
  }

  private updateTab(tabId: string, patch: Partial<DeadlockTabState>): void {
    const current = this.get(tabId)
    if (!current || this.disposed) return
    this.publish({ tabs: { ...this.getSnapshot().tabs, [tabId]: { ...current, ...patch } } })
  }

  private cancelList(tabId: string): void {
    const active = this.inFlightList.get(tabId)
    if (!active) return
    this.inFlightList.delete(tabId)
    void this.api.cancelActivity([active]).catch(() => {})
  }

  private cancelGet(tabId: string): void {
    const active = this.inFlightGet.get(tabId)
    if (!active) return
    this.inFlightGet.delete(tabId)
    void this.api.cancelActivity([active]).catch(() => {})
  }

  private cancelAllForTab(tabId: string): void {
    const ids: string[] = []
    const listId = this.inFlightList.get(tabId)
    if (listId) { this.inFlightList.delete(tabId); ids.push(listId) }
    const getId = this.inFlightGet.get(tabId)
    if (getId) { this.inFlightGet.delete(tabId); ids.push(getId) }
    if (ids.length) void this.api.cancelActivity(ids).catch(() => {})
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const ids = [...this.inFlightList.values(), ...this.inFlightGet.values()]
    this.inFlightList.clear()
    this.inFlightGet.clear()
    if (ids.length) void this.api.cancelActivity(ids).catch(() => {})
    this.loadedGraphs.clear()
    this.connectionSubscription.dispose()
    this.documentSubscription.dispose()
    this.providerRegistration.dispose()
  }
}
