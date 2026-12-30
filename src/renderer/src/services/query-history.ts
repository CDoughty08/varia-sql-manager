import type { ConnectionInfo, QueryHistoryApi, VariaApi } from '../../../shared/contracts'
import { samePrincipal } from '../../../shared/connection-targets'
import {
  queryHistoryEntryIdPattern, queryHistoryLimits,
  type QueryHistoryDialect,
  type QueryHistoryEntry,
  type QueryHistoryListParams,
  type QueryHistoryRecordInput,
  type QueryHistoryStatus,
  type QueryHistoryStatusInfo
} from '../../../shared/query-history'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { NotificationService } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { isQueryDocument, type QueryDocument } from '../documents'
import type { DocumentService } from './documents'

export interface QueryHistoryFilters {
  readonly entryId?: string
  readonly search: string
  readonly dialect?: QueryHistoryDialect
  readonly server?: string
  readonly environment?: string
  readonly status?: QueryHistoryStatus
  readonly pinnedOnly: boolean
}

export interface QueryHistoryState {
  readonly documentId?: string
  readonly entries: readonly QueryHistoryEntry[]
  readonly total: number
  readonly servers: readonly string[]
  readonly environments: readonly string[]
  readonly status?: QueryHistoryStatusInfo
  readonly filters: QueryHistoryFilters
  readonly loading: boolean
  readonly loadingMore: boolean
  readonly error?: string
  readonly selectedId?: string
  readonly selectedSql?: string
  readonly selectedSqlLoading: boolean
  readonly selectedSqlError?: string
  readonly diffMode: boolean
  readonly recordingEnabled: boolean
  readonly lastSqlDocumentId?: string
}

const initialFilters: QueryHistoryFilters = {
  search: '',
  pinnedOnly: false
}

function hasActiveFilters(filters: QueryHistoryFilters): boolean {
  return Boolean(
    filters.entryId
    || filters.search.trim()
    || filters.dialect
    || filters.server
    || filters.environment
    || filters.status
    || filters.pinnedOnly
  )
}

export interface QueryHistorySettingsAdapter {
  get<K extends keyof SettingsValues>(key: K): SettingsValues[K]
  update(patch: Partial<SettingsValues>): Promise<unknown>
  subscribe(listener: () => void): () => void
}

export interface QueryHistoryConnectionsAdapter {
  getSnapshot(): readonly (ConnectionInfo & { readonly lost?: true; readonly inExplorer?: boolean })[]
  isLive(id: string): boolean
}

export interface QueryHistoryServiceOptions {
  readonly api: Partial<Pick<VariaApi, 'queryHistory' | 'writeClipboardText'>>
  readonly documents: Pick<DocumentService, 'registerProvider' | 'openCustom' | 'get' | 'activate' | 'create' | 'newQuery' | 'update' | 'getSnapshot' | 'subscribe' | 'getText' | 'revision' | 'insertAtCaret' | 'focusActive'>
  readonly connections: QueryHistoryConnectionsAdapter
  readonly settings: QueryHistorySettingsAdapter
  readonly notifications?: Pick<NotificationService, 'notify'>
  /** Whether a query waits at its own prompt (taking the focus to it): Insert at Caret leaves its text be, for
   *  the run it asks about sends the text it had. */
  readonly holds?: (tabId: string) => boolean
  readonly releaseReceipt?: (removed?: string | ReadonlySet<string>) => void
  readonly focus?: (id: string) => void
}

export class QueryHistoryService extends SnapshotStore<QueryHistoryState> implements Disposable {
  private readonly registration: Disposable
  private readonly docSub: () => void
  private readonly settingsSub: () => void
  private readonly focusFn: (id: string) => void
  private insertTarget?: {
    readonly activeId: string
    readonly id: string | undefined
    readonly activePane: QueryDocument['activePane']
    readonly crossView: QueryDocument['crossView']
  }
  private disposed = false
  private listSeq = 0
  private detailSeq = 0
  private navigation = 0
  // Responses can arrive after another tab removed an entry. Keep only IDs removed
  // while writes overlap, so one expired entry cannot cancel unrelated receipts.
  private receipts?: { pending: number; removed: Set<string> }
  private readonly pendingReads = new Map<string, ReturnType<QueryHistoryApi['get']>>()
  private readonly inserts = new Map<string, { target: QueryHistoryService['insertTarget']; revision: number | undefined; promise: Promise<boolean> }>()
  private hasLoaded = false
  private visibleCount = 0
  private dirtyWhileHidden = false
  private lastMaxEntries: number
  private lastMaxPayloadMiB: number

  constructor(private readonly options: QueryHistoryServiceOptions) {
    super({
      entries: [],
      total: 0,
      servers: [],
      environments: [],
      filters: initialFilters,
      loading: false,
      loadingMore: false,
      selectedSqlLoading: false,
      diffMode: false,
      recordingEnabled: options.settings.get('environment.queryHistory.enabled')
    })
    this.focusFn = options.focus ?? (() => {})
    this.lastMaxEntries = options.settings.get('environment.queryHistory.maxEntries')
    this.lastMaxPayloadMiB = options.settings.get('environment.queryHistory.maxPayloadMiB')
    this.registration = options.documents.registerProvider({
      kind: 'queryHistory',
      inSaveAll: false,
      saves: false,
      save: async () => false,
      canClose: () => undefined,
      revision: () => 0,
      follows: () => false,
      focus: id => this.focusFn(id),
      closed: id => {
        const current = this.getSnapshot()
        if (current.documentId === id) {
          this.navigation++
          this.hasLoaded = false
          this.dirtyWhileHidden = false
          this.publish({ ...current, documentId: undefined, diffMode: false })
        }
      }
    })
    this.docSub = options.documents.subscribe(() => this.trackActiveSqlDocument())
    this.settingsSub = options.settings.subscribe(() => {
      if (this.disposed) return
      const enabled = options.settings.get('environment.queryHistory.enabled')
      const maxEntries = options.settings.get('environment.queryHistory.maxEntries')
      const maxPayloadMiB = options.settings.get('environment.queryHistory.maxPayloadMiB')
      const limitsChanged = maxEntries !== this.lastMaxEntries || maxPayloadMiB !== this.lastMaxPayloadMiB
      this.lastMaxEntries = maxEntries
      this.lastMaxPayloadMiB = maxPayloadMiB
      const current = this.getSnapshot()
      if (!enabled && current.recordingEnabled || limitsChanged) this.forgetReceipts()
      if (current.recordingEnabled !== enabled) {
        this.publish({ ...current, recordingEnabled: enabled })
      }
      // M2: Refresh visible panel whenever retention limits change, or mark dirty when hidden.
      if (limitsChanged && current.documentId) {
        if (this.visibleCount > 0) void this.refresh()
        else this.dirtyWhileHidden = true
      }
    })
    this.trackActiveSqlDocument()
  }

  private get historyApi(): QueryHistoryApi | undefined {
    return this.options.api.queryHistory
  }

  private trackActiveSqlDocument(): void {
    if (this.disposed) return
    const snap = this.options.documents.getSnapshot()
    const active = snap.documents.find(doc => doc.id === snap.activeId)
    const current = this.getSnapshot()
    const preferred = current.lastSqlDocumentId
    const target = active && isQueryDocument(active) ? active
      : (preferred ? snap.documents.find(doc => doc.id === preferred && isQueryDocument(doc)) : undefined)
        ?? snap.documents.find(doc => isQueryDocument(doc))
    // Replacing the token on every destination change also detects a switch away and back during a read.
    const previous = this.insertTarget
    // With no query open, moving among tools doesn't change the destination of the new-tab fallback.
    if (!previous || (target && previous.activeId !== snap.activeId) || previous.id !== target?.id ||
      previous.activePane !== target?.activePane || previous.crossView !== target?.crossView) {
      this.insertTarget = { activeId: snap.activeId, id: target?.id, activePane: target?.activePane, crossView: target?.crossView }
    }
    if (preferred !== target?.id) this.publish({ ...current, lastSqlDocumentId: target?.id })
  }

  /** Resolves the most recently active open SQL query document for Insert at Caret and Diff with Active Tab. */
  targetSqlDocument(): { readonly id: string; readonly name: string; readonly text: string } | undefined {
    const id = this.insertTarget?.id
    const doc = id && this.options.documents.get(id)
    if (!doc) return undefined
    return { id: doc.id, name: doc.name, text: this.options.documents.getText(doc.id) }
  }

  /** Opens or activates the singleton Query History workbench document tab. */
  open(): void {
    if (this.disposed) return
    this.navigation++
    this.trackActiveSqlDocument()
    if (this.getSnapshot().filters.entryId) this.publish({ ...this.getSnapshot(), filters: initialFilters })
    const current = this.getSnapshot()
    let documentId = current.documentId
    if (!documentId || !this.options.documents.get(documentId)) {
      documentId = this.options.documents.openCustom('queryHistory', 'Query History', undefined, '').id
      this.publish({ ...this.getSnapshot(), documentId })
    }
    this.options.documents.activate(documentId)
    this.focusFn(documentId)
    this.dirtyWhileHidden = false
    void this.refresh()
  }

  private forgetReceipts(removed?: string | ReadonlySet<string>) {
    if (!removed) this.receipts = undefined
    else if (this.receipts) {
      for (const id of typeof removed === 'string' ? [removed] : removed) {
        if (this.receipts.removed.size >= queryHistoryLimits.maxEntries) { this.receipts = undefined; break }
        this.receipts.removed.add(id)
      }
    }
    this.navigation++
    this.options.releaseReceipt?.(removed)
    // The single-entry view has no adjacent row to select. Retire its SQL as soon as
    // deletion is known, even if the next refresh fails or an older list is in flight.
    const current = this.getSnapshot()
    if (typeof removed === 'string' && current.filters.entryId === removed) {
      this.listSeq++
      this.detailSeq++
      this.publish({ ...current, entries: [], total: 0, loading: false, loadingMore: false,
        selectedId: undefined, selectedSql: undefined, selectedSqlLoading: false, selectedSqlError: undefined })
    }
  }

  /** A click may read this one stored entry. Do not search SQL or let a missing row
   * fall back to a previous selection, even in a filtered or previously hidden panel. */
  async openRecorded(entryId: string, current: () => boolean): Promise<boolean> {
    const api = this.historyApi
    const seq = ++this.navigation
    const active = this.options.documents.getSnapshot().activeId, target = this.insertTarget
    const valid = () => !this.disposed && seq === this.navigation && current() &&
      this.getSnapshot().recordingEnabled && this.options.settings.get('environment.queryHistory.enabled')
    const waiting = () => valid() && this.insertTarget === target && this.options.documents.getSnapshot().activeId === active
    if (!api || !queryHistoryEntryIdPattern.test(entryId) || !waiting()) return false
    const expired = () => {
      // Releasing this receipt also retires the originating editor action.
      this.forgetReceipts(entryId)
      this.options.notifications?.notify({ severity: 'info', message: 'This query history entry is no longer available.' })
      return false
    }
    const list = await api.list({ entryId, limit: 1 })
    if (!waiting() || !list.ok) return false
    if (!list.value.total && !list.value.entries.length) return expired()
    if (list.value.total !== 1 || list.value.entries.length !== 1 || list.value.entries[0].id !== entryId) return false
    const detail = await api.get(entryId)
    if (!waiting() || !detail.ok) return false
    if (!detail.value) {
      // A transient file read error also returns null. Only absent metadata proves deletion.
      const probe = await api.list({ entryId, limit: 1 })
      return waiting() && probe.ok && !probe.value.total && !probe.value.entries.length ? expired() : false
    }
    if (detail.value.id !== entryId) return false
    this.listSeq++
    this.detailSeq++
    this.hasLoaded = true
    this.dirtyWhileHidden = false
    let documentId = this.getSnapshot().documentId
    if (!documentId || !this.options.documents.get(documentId))
      documentId = this.options.documents.openCustom('queryHistory', 'Query History', undefined, '').id
    if (!valid()) return false
    this.publish({ ...this.getSnapshot(), ...list.value, documentId, filters: { ...initialFilters, entryId },
      selectedId: entryId, selectedSql: detail.value.sqlText, selectedSqlError: undefined, selectedSqlLoading: false,
      diffMode: false, loading: false, loadingMore: false, error: undefined })
    this.options.documents.activate(documentId)
    this.focusFn(documentId)
    return valid() && this.getSnapshot().selectedId === entryId
  }

  /** Tracks whether a QueryHistoryPanel is mounted/visible, refreshing deferred updates on reveal and deduplicating initial load (L3). */
  setPanelVisible(visible: boolean): void {
    if (this.disposed) return
    if (visible) {
      this.visibleCount++
      const current = this.getSnapshot()
      if ((this.dirtyWhileHidden || !this.hasLoaded) && !current.loading) {
        this.dirtyWhileHidden = false
        void this.refresh()
      }
    } else {
      this.visibleCount = Math.max(0, this.visibleCount - 1)
    }
  }

  /** L3: Called on panel mount to avoid duplicating the IPC fetch already started by `open()`. */
  ensureLoaded(): void {
    if (this.disposed) return
    const current = this.getSnapshot()
    if ((this.dirtyWhileHidden || !this.hasLoaded) && !current.loading) {
      this.dirtyWhileHidden = false
      void this.refresh()
    }
  }

  /** Records a completed/failed/cancelled/detached SQL execution if recording is enabled; never throws or blocks execution. */
  async recordExecution(input: QueryHistoryRecordInput, stored?: (entryId: string) => void): Promise<void> {
    if (this.disposed || !this.historyApi) return
    if (!this.options.settings.get('environment.queryHistory.enabled')) return
    // Detached ("Left running") BigQuery jobs continue executing and billing, so keep them even when recordFailedQueries is off.
    if ((input.status === 'failed' || input.status === 'cancelled') && !this.options.settings.get('environment.queryHistory.recordFailedQueries')) return
    if (!input.sqlText.trim() || input.sqlText.length > queryHistoryLimits.maxSqlChars) return
    const bounded: QueryHistoryRecordInput = {
      sqlText: input.sqlText,
      dialect: input.dialect,
      server: (input.server.trim() || 'Unknown server').slice(0, queryHistoryLimits.serverChars),
      ...input.target ? { target: input.target } : {},
      ...input.database ? { database: input.database.slice(0, queryHistoryLimits.databaseChars) } : {},
      ...input.finalDatabase ? { finalDatabase: input.finalDatabase.slice(0, queryHistoryLimits.databaseChars) } : {},
      ...input.environment ? { environment: input.environment.slice(0, queryHistoryLimits.environmentChars) } : {},
      status: input.status,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      ...input.rowCount !== undefined ? { rowCount: Math.max(0, Math.floor(input.rowCount)) } : {},
      ...input.bytesProcessed !== undefined ? { bytesProcessed: Math.max(0, Math.floor(input.bytesProcessed)) } : {},
      ...input.errorSummary ? { errorSummary: input.errorSummary.slice(0, queryHistoryLimits.errorSummaryChars) } : {},
      ...input.executedAt !== undefined ? { executedAt: input.executedAt } : {}
    }
    const receipts = stored && (this.receipts ??= { pending: 0, removed: new Set<string>() })
    if (receipts) receipts.pending++
    try {
      const response = await this.historyApi.record(bounded)
      if (!response.ok || this.disposed) return
      const saved = response.value
      // A delete can overtake a write's response. Don't reinsert its row in the visible panel.
      if (saved && receipts?.removed.has(saved.id)) return
      if (saved && stored && receipts && receipts === this.receipts &&
        this.options.settings.get('environment.queryHistory.enabled') &&
        saved.dialect === bounded.dialect && saved.status === 'succeeded' && bounded.status === saved.status &&
        saved.server === bounded.server.trim() && saved.database === bounded.database && saved.finalDatabase === bounded.finalDatabase &&
        saved.environment === bounded.environment && saved.durationMs === bounded.durationMs &&
        (bounded.executedAt === undefined || bounded.executedAt === saved.executedAt) && queryHistoryEntryIdPattern.test(saved.id)) {
        stored(saved.id)
      }
      const current = this.getSnapshot()
      if (!current.documentId) return
      if (this.visibleCount === 0) {
        this.dirtyWhileHidden = true
        return
      }
      const recorded = response.value
      const status = current.status
      if (
        recorded
        && (!receipts || receipts === this.receipts)
        && this.hasLoaded
        && !current.loading
        && !current.loadingMore
        && !hasActiveFilters(current.filters)
        && !current.entries.some(item => item.id === recorded.id)
        && (current.entries.length >= current.total
          || current.entries.length === 0
          || recorded.executedAt >= current.entries[current.entries.length - 1]!.executedAt)
        && status
        && status.entryCount + 1 <= status.maxEntries
        && status.totalPayloadBytes + recorded.payloadBytes <= status.maxPayloadBytes
        && !status.pinnedBudgetFull
      ) {
        const nextEntries = [recorded, ...current.entries.filter(item => item.id !== recorded.id)]
          .sort((a, b) => b.executedAt - a.executedAt || b.id.localeCompare(a.id))
        const servers = current.servers.includes(recorded.server)
          ? current.servers
          : [...current.servers, recorded.server].sort((a, b) => a.localeCompare(b))
        const environments = recorded.environment && !current.environments.includes(recorded.environment)
          ? [...current.environments, recorded.environment].sort((a, b) => a.localeCompare(b))
          : current.environments
        const nextSelectedId = current.selectedId ?? recorded.id
        this.publish({
          ...current,
          entries: nextEntries,
          total: current.total + 1,
          servers,
          environments,
          status: {
            ...status,
            entryCount: status.entryCount + 1,
            totalPayloadBytes: status.totalPayloadBytes + recorded.payloadBytes
          },
          selectedId: nextSelectedId
        })
        if (!current.selectedId) void this.loadSelectedSql(recorded.id)
        return
      }
      void this.refresh()
    } catch {
      // Never block or surface recording errors onto query execution.
    } finally {
      if (receipts && --receipts.pending === 0 && receipts === this.receipts) this.receipts = undefined
    }
  }

  private buildListParams(filters: QueryHistoryFilters, offset: number, limit: number): QueryHistoryListParams {
    return {
      ...filters.entryId ? { entryId: filters.entryId } : {},
      ...filters.search.trim() ? { search: filters.search.trim().slice(0, queryHistoryLimits.searchChars) } : {},
      ...filters.dialect ? { dialect: filters.dialect } : {},
      ...filters.server ? { server: filters.server } : {},
      ...filters.environment ? { environment: filters.environment } : {},
      ...filters.status ? { status: filters.status } : {},
      ...filters.pinnedOnly ? { pinnedOnly: true } : {},
      offset,
      limit
    }
  }

  async refresh(resetPage = false): Promise<void> {
    if (this.disposed) return
    const api = this.historyApi
    if (!api) {
      this.publish({ ...this.getSnapshot(), loading: false, loadingMore: false, error: 'Query History is unavailable.' })
      return
    }
    const seq = ++this.listSeq
    const current = this.getSnapshot()
    const limit = resetPage
      ? queryHistoryLimits.defaultPageSize
      : Math.max(queryHistoryLimits.defaultPageSize, current.entries.length)
    this.publish({ ...current, loading: true, loadingMore: false, error: undefined })
    try {
      const response = await api.list(this.buildListParams(current.filters, 0, Math.min(limit, queryHistoryLimits.maxListLimit)))
      if (this.disposed || seq !== this.listSeq) return
      if (!response.ok) {
        this.publish({ ...this.getSnapshot(), loading: false, error: response.error })
        return
      }
      this.hasLoaded = true
      const { entries, total, servers, environments, status } = response.value
      // A receipt filter is by ID only. Its empty result proves eviction even if a different window deleted it.
      if (current.filters.entryId && total === 0) this.options.releaseReceipt?.(current.filters.entryId)
      const prev = this.getSnapshot()
      const stillSelected = prev.selectedId && entries.some(entry => entry.id === prev.selectedId) ? prev.selectedId : entries[0]?.id
      const selectionChanged = stillSelected !== prev.selectedId
      this.publish({
        ...prev,
        entries,
        total,
        servers,
        environments,
        status,
        loading: false,
        loadingMore: false,
        error: undefined,
        selectedId: stillSelected,
        ...selectionChanged ? { selectedSql: undefined, selectedSqlError: undefined } : {}
      })
      if (stillSelected && (selectionChanged || prev.selectedSql === undefined)) {
        void this.loadSelectedSql(stillSelected)
      } else if (!stillSelected) {
        this.publish({ ...this.getSnapshot(), selectedSql: undefined, selectedSqlLoading: false, selectedSqlError: undefined })
      }
    } catch (error) {
      if (this.disposed || seq !== this.listSeq) return
      this.publish({ ...this.getSnapshot(), loading: false, error: error instanceof Error ? error.message : 'Failed to load query history.' })
    }
  }

  /** M6: Loads the next page (`defaultPageSize`) when more matching entries exist. */
  async loadMore(): Promise<void> {
    if (this.disposed) return
    const api = this.historyApi
    const current = this.getSnapshot()
    if (!api || current.loading || current.loadingMore || current.entries.length >= current.total) return
    const seq = this.listSeq
    const offset = current.entries.length
    this.publish({ ...current, loadingMore: true })
    try {
      const response = await api.list(this.buildListParams(current.filters, offset, queryHistoryLimits.defaultPageSize))
      if (this.disposed || seq !== this.listSeq) return
      if (!response.ok) {
        this.publish({ ...this.getSnapshot(), loadingMore: false, error: response.error })
        return
      }
      const prev = this.getSnapshot()
      const seen = new Set(prev.entries.map(item => item.id))
      const appended = response.value.entries.filter(item => !seen.has(item.id))
      this.publish({
        ...prev,
        entries: [...prev.entries, ...appended],
        total: response.value.total,
        servers: response.value.servers,
        environments: response.value.environments,
        status: response.value.status,
        loadingMore: false
      })
    } catch (error) {
      if (this.disposed || seq !== this.listSeq) return
      this.publish({ ...this.getSnapshot(), loadingMore: false, error: error instanceof Error ? error.message : 'Failed to load more entries.' })
    }
  }

  select(entryId: string | undefined): void {
    this.navigation++
    if (this.disposed) return
    const current = this.getSnapshot()
    if (current.selectedId === entryId && current.selectedSql !== undefined) return
    this.publish({
      ...current,
      selectedId: entryId,
      selectedSql: undefined,
      selectedSqlError: undefined,
      selectedSqlLoading: !!entryId
    })
    if (entryId) void this.loadSelectedSql(entryId)
  }

  /** Share the selected entry's read with immediate actions. Never retain a settled SQL payload here. */
  private readEntry(api: QueryHistoryApi, entryId: string): ReturnType<QueryHistoryApi['get']> {
    const pending = this.pendingReads.get(entryId)
    if (pending) return pending
    const promise = api.get(entryId).finally(() => this.pendingReads.delete(entryId))
    this.pendingReads.set(entryId, promise)
    return promise
  }

  private async loadSelectedSql(entryId: string): Promise<void> {
    const api = this.historyApi
    if (!api || this.disposed) return
    const seq = ++this.detailSeq
    this.publish({ ...this.getSnapshot(), selectedSqlLoading: true, selectedSqlError: undefined })
    try {
      const response = await this.readEntry(api, entryId)
      if (this.disposed || seq !== this.detailSeq || this.getSnapshot().selectedId !== entryId) return
      if (!response.ok) {
        this.publish({ ...this.getSnapshot(), selectedSqlLoading: false, selectedSqlError: response.error })
        return
      }
      if (!response.value) {
        this.publish({ ...this.getSnapshot(), selectedSqlLoading: false, selectedSql: undefined, selectedSqlError: 'This history entry is no longer available.' })
        return
      }
      this.publish({ ...this.getSnapshot(), selectedSqlLoading: false, selectedSql: response.value.sqlText, selectedSqlError: undefined })
    } catch (error) {
      if (this.disposed || seq !== this.detailSeq || this.getSnapshot().selectedId !== entryId) return
      this.publish({ ...this.getSnapshot(), selectedSqlLoading: false, selectedSqlError: error instanceof Error ? error.message : 'Could not load SQL text.' })
    }
  }

  setFilter(patch: Partial<QueryHistoryFilters>): void {
    if (this.disposed) return
    const current = this.getSnapshot()
    // Keep existing entries visible during search while resetting page size back to page 1.
    this.navigation++
    this.publish({ ...current, filters: { ...current.filters, entryId: undefined, ...patch } })
    void this.refresh(true)
  }

  resetFilters(): void {
    this.navigation++
    if (this.disposed) return
    this.publish({ ...this.getSnapshot(), filters: initialFilters })
    void this.refresh(true)
  }

  setDiffMode(enabled: boolean): void {
    if (this.disposed) return
    const current = this.getSnapshot()
    if (current.diffMode === enabled) return
    this.publish({ ...current, diffMode: enabled })
  }

  async toggleRecording(): Promise<void> {
    if (this.disposed) return
    const next = !this.options.settings.get('environment.queryHistory.enabled')
    await this.options.settings.update({ 'environment.queryHistory.enabled': next })
    if (!this.disposed) {
      this.publish({ ...this.getSnapshot(), recordingEnabled: next })
      this.options.notifications?.notify({
        key: 'query-history-recording',
        severity: 'info',
        message: next ? 'Query history recording resumed.' : 'Query history recording paused.'
      })
    }
  }

  async togglePin(entryId: string): Promise<void> {
    const api = this.historyApi
    if (!api || this.disposed) return
    const response = await api.togglePin(entryId)
    if (!response.ok) {
      this.options.notifications?.notify({ severity: 'error', message: response.error })
      return
    }
    await this.refresh()
  }

  async deleteEntry(entryId: string): Promise<string | undefined> {
    const api = this.historyApi
    if (!api || this.disposed) return undefined
    const before = this.getSnapshot().entries
    const idx = before.findIndex(item => item.id === entryId)
    const nextFocusId = before[idx + 1]?.id ?? before[idx - 1]?.id
    const response = await api.delete(entryId)
    if (!response.ok) {
      this.options.notifications?.notify({ severity: 'error', message: response.error })
      return undefined
    }
    this.forgetReceipts(entryId)
    if (nextFocusId && !this.getSnapshot().filters.entryId) {
      this.publish({ ...this.getSnapshot(), selectedId: nextFocusId, selectedSql: undefined })
    }
    await this.refresh()
    return this.getSnapshot().selectedId
  }

  async clearHistory(keepPinned = false): Promise<{ readonly ok: boolean; readonly deleted: number; readonly error?: string }> {
    const api = this.historyApi
    if (!api || this.disposed) return { ok: false, deleted: 0, error: 'Query History is unavailable.' }
    const response = await api.clear({ keepPinned })
    if (!response.ok) {
      this.options.notifications?.notify({ severity: 'error', message: response.error })
      return { ok: false, deleted: 0, error: response.error }
    }
    if (!keepPinned || response.value.deleted) {
      const removed = keepPinned && response.value.deletedIds ? new Set(response.value.deletedIds) : undefined
      this.forgetReceipts(removed)
      // Don't leave deleted rows or their SQL visible if the following refresh fails.
      const current = this.getSnapshot()
      const entries = current.entries.filter(entry => removed && !removed.has(entry.id))
      const selected = entries.some(entry => entry.id === current.selectedId)
      this.publish({ ...current, entries, total: entries.length,
        ...selected ? {} : { selectedId: undefined, selectedSql: undefined, selectedSqlLoading: false, selectedSqlError: undefined } })
    }
    await this.refresh(true)
    this.options.notifications?.notify({
      severity: 'info',
      message: keepPinned
        ? `Cleared ${response.value.deleted} unpinned history ${response.value.deleted === 1 ? 'entry' : 'entries'}.`
        : `Cleared ${response.value.deleted} query history ${response.value.deleted === 1 ? 'entry' : 'entries'}.`
    })
    return { ok: true, deleted: response.value.deleted }
  }

  private async resolveSql(entryId: string): Promise<{ readonly entry?: QueryHistoryEntry; readonly sql?: string }> {
    const current = this.getSnapshot()
    const entry = current.entries.find(item => item.id === entryId)
    if (current.selectedId === entryId && current.selectedSql !== undefined) {
      return { entry, sql: current.selectedSql }
    }
    const api = this.historyApi
    if (!api) return { entry }
    const seq = this.detailSeq
    try {
      const response = await this.readEntry(api, entryId)
      if (response.ok && response.value) {
        const snapshot = this.getSnapshot()
        if (!this.disposed && seq === this.detailSeq && snapshot.selectedId === entryId && snapshot.selectedSqlError) {
          this.publish({ ...snapshot, selectedSql: response.value.sqlText, selectedSqlLoading: false, selectedSqlError: undefined })
        }
        return { entry: response.value, sql: response.value.sqlText }
      }
    } catch { /* Each action checks ownership before reporting a failed read. */ }
    return { entry }
  }

  private readFailed(): false {
    this.options.notifications?.notify({ severity: 'error', message: 'Could not load the SQL for this history entry.' })
    return false
  }

  async openInNewTab(entryId: string): Promise<boolean> {
    if (this.disposed) return false
    const { entry, sql } = await this.resolveSql(entryId)
    if (this.disposed) return false
    if (sql === undefined) return this.readFailed()
    return this.openSql(entry, sql)
  }

  private openSql(entry: QueryHistoryEntry | undefined, sql: string): boolean {
    const dialect = entry?.dialect ?? 'sqlserver'
    // Labels are neither unique nor stable. Old entries without a verified target open disconnected.
    const target = entry?.target
    const candidates = target ? this.options.connections.getSnapshot().filter(conn =>
      conn.targetId === target.id && !conn.lost && conn.inExplorer !== false && this.options.connections.isLive(conn.id)
    ) : []
    const candidate = candidates.length === 1 ? candidates[0] : undefined
    const matchingConn = target && candidate?.authentication && (candidate.providerId ?? 'sqlserver') === dialect
      && target.principal.provider === dialect && candidate.server === target.endpoint
      && samePrincipal(candidate.authentication.principal, target.principal) ? candidate : undefined
    const database = entry?.database ?? (dialect === 'bigquery' ? '' : 'master')
    // H4: Thread dialect provider so disconnected BigQuery history entries open with GoogleSQL language & icon.
    const provider = dialect === 'bigquery' ? 'bigquery' : undefined
    const created = this.options.documents.newQuery(sql, undefined, matchingConn?.id ?? null, database, true, provider)
    if (!matchingConn && entry) {
      this.options.documents.update(created.id, { lastServer: entry.server })
    }
    this.options.documents.activate(created.id)
    this.options.documents.focusActive()
    return true
  }

  insertAtCaret(entryId: string): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    // One edit per pending entry and destination. A deliberate request after changing targets supersedes
    // the stale one, which must neither insert nor show a cancellation notice for the new request.
    const { documents, notifications } = this.options
    const target = this.insertTarget
    const revision = target?.id ? documents.revision(target.id) : undefined
    const pending = this.inserts.get(entryId)
    if (pending && pending.target === target && pending.revision === revision) return pending.promise
    const ownsRequest = () => this.inserts.get(entryId)?.promise === promise
    const promise: Promise<boolean> = this.resolveSql(entryId).then(({ entry, sql }) => {
      if (!ownsRequest()) return false
      if (sql === undefined) return this.readFailed()
      if (target !== this.insertTarget || (target?.id && documents.revision(target.id) !== revision)) {
        notifications?.notify({ severity: 'info', message: 'Insert at Caret was canceled because the destination changed while the history entry was loading.' })
        return false
      }
      // Checked once the entry is read: the prompt may have opened meanwhile.
      if (target?.id && this.options.holds?.(target.id)) return false
      return target?.id ? documents.insertAtCaret(target.id, sql) : this.openSql(entry, sql)
    }).finally(() => { if (ownsRequest()) this.inserts.delete(entryId) })
    this.inserts.set(entryId, { target, revision, promise })
    return promise
  }

  async copySql(entryId: string): Promise<boolean> {
    if (this.disposed || !this.options.api.writeClipboardText) return false
    const { sql } = await this.resolveSql(entryId)
    if (this.disposed) return false
    if (sql === undefined) return this.readFailed()
    const result = await this.options.api.writeClipboardText(sql)
    if (this.disposed) return false
    if (!result.ok) {
      this.options.notifications?.notify({ severity: 'error', message: result.error })
      return false
    }
    this.options.notifications?.notify({ severity: 'info', message: 'SQL copied to clipboard.' })
    return true
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.inserts.clear()
    this.pendingReads.clear()
    this.receipts = undefined
    this.registration.dispose()
    this.docSub()
    this.settingsSub()
    this.clearListeners()
  }
}
