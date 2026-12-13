import type { VariaApi } from '../../../shared/contracts'
import type { DeadlockGraph, DeadlockListEntry, DeadlocksGetResult, DeadlocksListResult } from '../../../shared/deadlocks/schema'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { ConnectionService } from '../services/connections'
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

type DeadlockApi = Pick<VariaApi, 'deadlocksList' | 'deadlocksGet' | 'cancelActivity'>

/**
 * Manages live "Recent Deadlocks" custom document tabs (one per SQL Server connection),
 * backed by `deadlocks.list` and `deadlocks.get` (cancellable via `varia:activity-cancel`).
 */
export class DeadlockService extends SnapshotStore<DeadlocksSnapshot> implements Disposable {
  private readonly inFlight = new Map<string, string>()
  private readonly loadedGraphs = new Map<string, Map<string, { readonly xml: string; readonly graph: DeadlockGraph; readonly timestampUtc?: string; readonly source?: 'ring_buffer' | 'xel' }>>()
  private readonly providerRegistration: Disposable
  private disposed = false

  constructor(
    private readonly documents: DocumentService,
    private readonly connections: ConnectionService,
    private readonly api: DeadlockApi
  ) {
    super({ tabs: {} })
    const provider: CustomDocumentProvider = {
      kind: 'deadlocks',
      inSaveAll: false,
      saves: false,
      save: async () => true,
      canClose: () => undefined,
      revision: () => 0,
      focus: () => {},
      follows: () => false,
      closed: id => {
        this.cancelForTab(id)
        this.loadedGraphs.delete(id)
        const next = { ...this.getSnapshot().tabs }
        delete next[id]
        this.publish({ tabs: next })
      }
    }
    this.providerRegistration = this.documents.registerProvider(provider)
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
    const doc = this.documents.openCustom('deadlocks', `Deadlocks — ${server}`, connectionId, '')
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

  async refresh(tabId: string): Promise<void> {
    const tab = this.get(tabId)
    if (!tab || this.disposed) return
    this.cancelForTab(tabId)
    const requestId = crypto.randomUUID()
    this.inFlight.set(tabId, requestId)
    this.updateTab(tabId, { loading: true, error: undefined })

    const response = await this.api.deadlocksList({ requestId, connectionId: tab.connectionId })
    if (this.disposed || this.inFlight.get(tabId) !== requestId) return
    this.inFlight.delete(tabId)

    if (!response.ok) {
      this.updateTab(tabId, { loading: false, error: response.error })
      return
    }
    const listResult = response.value
    const first = listResult.entries[0]
    const nextSelected = tab.selectedId && listResult.entries.some(e => e.id === tab.selectedId)
      ? tab.selectedId
      : first?.id

    this.updateTab(tabId, {
      loading: false,
      listResult,
      error: undefined,
      selectedId: nextSelected,
      ...(nextSelected ? {} : { detail: undefined })
    })
    if (nextSelected) {
      const entry = listResult.entries.find(e => e.id === nextSelected)
      void this.select(tabId, nextSelected, entry)
    }
  }

  async select(tabId: string, deadlockId: string, entry?: DeadlockListEntry): Promise<void> {
    const tab = this.get(tabId)
    if (!tab || this.disposed) return
    const cached = this.loadedGraphs.get(tabId)?.get(deadlockId)
    if (cached) {
      this.updateTab(tabId, {
        selectedId: deadlockId,
        detail: {
          deadlockId,
          loading: false,
          result: {
            state: 'present',
            deadlockId,
            timestampUtc: cached.timestampUtc,
            source: cached.source,
            xml: cached.xml,
            graph: cached.graph,
            elapsedMs: 0
          }
        }
      })
      return
    }

    this.cancelForTab(tabId)
    const requestId = crypto.randomUUID()
    this.inFlight.set(tabId, requestId)
    this.updateTab(tabId, {
      selectedId: deadlockId,
      detail: { deadlockId, loading: true }
    })

    const source = entry?.source ?? tab.listResult?.entries.find(e => e.id === deadlockId)?.source
    const response = await this.api.deadlocksGet({
      requestId,
      connectionId: tab.connectionId,
      deadlockId,
      ...(source ? { source } : {})
    })
    if (this.disposed || this.inFlight.get(tabId) !== requestId) return
    this.inFlight.delete(tabId)

    if (!response.ok) {
      this.updateTab(tabId, {
        detail: { deadlockId, loading: false, error: response.error }
      })
      return
    }
    const result = response.value
    if (result.state === 'present' && result.graph && result.xml) {
      let map = this.loadedGraphs.get(tabId)
      if (!map) { map = new Map(); this.loadedGraphs.set(tabId, map) }
      map.set(deadlockId, { xml: result.xml, graph: result.graph, timestampUtc: result.timestampUtc, source: result.source })
    }
    this.updateTab(tabId, {
      detail: { deadlockId, loading: false, result }
    })
  }

  private updateTab(tabId: string, patch: Partial<DeadlockTabState>): void {
    const current = this.get(tabId)
    if (!current || this.disposed) return
    this.publish({ tabs: { ...this.getSnapshot().tabs, [tabId]: { ...current, ...patch } } })
  }

  private cancelForTab(tabId: string): void {
    const active = this.inFlight.get(tabId)
    if (!active) return
    this.inFlight.delete(tabId)
    void this.api.cancelActivity([active]).catch(() => {})
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const ids = [...this.inFlight.values()]
    this.inFlight.clear()
    if (ids.length) void this.api.cancelActivity(ids).catch(() => {})
    this.loadedGraphs.clear()
    this.providerRegistration.dispose()
  }
}
