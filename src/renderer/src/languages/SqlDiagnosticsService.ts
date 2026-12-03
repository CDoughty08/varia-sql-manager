import type * as Monaco from 'monaco-editor'
import { languageLimits, type LanguageDiagnostic } from '../../../shared/language-service'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { documentProvider, isQueryDocument } from '../documents'
import { isWelcomeQuery, mayBeWelcomeQuery, type DocumentService } from '../services/documents'
import type { ConnectionService } from '../services/connections'
import type { BackendStateService } from '../services/backend'
import type { IndexStateStore } from './IndexCompletionService'
import type { SqlLanguageService } from './SqlLanguageService'

export const sqlDiagnosticOwner = 'varia.sql.diagnostics'
export const sqlDiagnosticDebounceMs = 500
interface IssueState {
  readonly phase: 'checking' | 'ready' | 'paused' | 'unavailable'
  readonly errors: number
  readonly warnings: number
  readonly isIncomplete?: boolean
  readonly detail?: string
}
interface Snapshot { readonly documents: ReadonlyMap<string, IssueState> }
type Language = Pick<SqlLanguageService, 'diagnostics' | 'diagnosticsEpoch' | 'isForegroundBusy' | 'subscribe' | 'getSnapshot' | 'availability'>
type Settings = { enabled(): boolean; subscribe(listener: () => void): () => void }
type MarkerMonaco = Pick<typeof Monaco, 'MarkerSeverity'> & { editor: Pick<typeof Monaco.editor, 'setModelMarkers'> }
interface ColdMeta {
  readonly version: number
  readonly connectionId: string
  readonly generation: number
  readonly databases: ReadonlySet<string>
  readonly truncated: boolean
  readonly count: number
  readonly attachSequence: number
}
interface RecentAttach {
  readonly arrival: number
  readonly sequence: number
  readonly databases: readonly string[]
  readonly truncated: boolean
}
const maxRecentAttachConnections = 16
const maxRecentAttachEvents = 32
interface Entry {
  readonly id: string
  readonly model: Monaco.editor.ITextModel
  readonly content: Disposable
  key: string
  foreground: boolean
  wasActive: boolean
  activation: number
  revision: number
  cold?: ColdMeta
  attachRerunVersion?: number
  attachRerunActivation?: number
  attachRerunDatabases?: Set<string>
  attachRerunTruncatedCount: number
  timer?: ReturnType<typeof setTimeout>
  controller?: AbortController
  running?: Promise<void>
}

/** One debounced analysis per model, bounded concurrency, and markers owned only by this workbench's queries. */
export class SqlDiagnosticsService extends SnapshotStore<Snapshot> implements Disposable {
  private readonly entries = new Map<string, Entry>()
  private readonly recentAttaches = new Map<string, RecentAttach[]>()
  private attachArrival = 0
  private readonly subscriptions: (() => void)[] = []
  private readonly queue: Entry[] = []
  private active = 0
  private disposed = false
  private indexStateStore?: IndexStateStore
  private indexStateBinding?: Disposable
  constructor(private readonly monaco: MarkerMonaco, private readonly language: Language,
    private readonly documents: DocumentService, private readonly connections: ConnectionService,
    private readonly settings: Settings, private readonly backend?: Pick<BackendStateService, 'getSnapshot' | 'subscribe'>,
    indexState?: IndexStateStore) {
    super({ documents: new Map() })
    const reconcile = () => this.reconcile()
    this.subscriptions.push(documents.subscribe(reconcile), connections.subscribe(reconcile), language.subscribe(reconcile), settings.subscribe(reconcile))
    if (backend) this.subscriptions.push(backend.subscribe(reconcile))
    if (indexState) this.bindIndexState(indexState)
    this.reconcile()
  }
  /** Subscribes to Search Objects' index state store so open SQL tabs re-run diagnostics when a connection's index finishes building or refreshes. */
  bindIndexState(store: IndexStateStore): Disposable {
    this.indexStateBinding?.dispose()
    if (this.disposed) return { dispose() {} }
    this.indexStateStore = store
    const unsubscribe = store.subscribe(() => this.reconcile())
    const binding: Disposable = {
      dispose: () => {
        unsubscribe()
        if (this.indexStateBinding === binding) {
          this.indexStateBinding = undefined
          this.indexStateStore = undefined
        }
      }
    }
    this.indexStateBinding = binding
    this.reconcile()
    return binding
  }
  private indexSignature(connectionId: string | undefined): string | undefined {
    if (!connectionId || !this.indexStateStore) return undefined
    const status = this.indexStateStore.getSnapshot().indexes[connectionId]?.status
    if (!status || status.state !== 'ready') return 'none'
    return `ready:${status.builtAt ?? ''}:${status.indexed}:${status.objects}:${status.skipped.length}`
  }
  /** explorer.index.changed (`attached`): re-runs only tabs whose last pass reported one of the attached databases as cold
   *  (or any tab with a truncated cold list / truncated attach event), strictly after that pass's attach sequence, capped at once
   *  per `(version, database, activation)` or `coldCount` when truncated. Also buffered briefly so an attach arriving while
   *  `language.diagnostics` is still in flight replays as soon as the reply records `entry.cold`. */
  indexAttached(connectionId: string, generation: number, sequence: number, databases: readonly string[], truncated: boolean): void {
    if (this.disposed) return
    const attachedLower = databases.map(name => name.toLowerCase())
    this.recordAttach(connectionId, generation, sequence, attachedLower, truncated)
    for (const entry of this.entries.values()) {
      if (this.applyAttach(entry, connectionId, generation, sequence, attachedLower, truncated)) {
        this.invalidate(entry, false, true)
      }
    }
  }
  private recordAttach(connectionId: string, generation: number, sequence: number, databases: readonly string[], truncated: boolean): void {
    const key = `${connectionId}:${generation}`
    let list = this.recentAttaches.get(key)
    if (list) {
      this.recentAttaches.delete(key)
    } else {
      while (this.recentAttaches.size >= maxRecentAttachConnections) {
        const oldest = this.recentAttaches.keys().next().value
        if (oldest === undefined) break
        this.recentAttaches.delete(oldest)
      }
      list = []
    }
    list.push({ arrival: ++this.attachArrival, sequence, databases, truncated })
    if (list.length > maxRecentAttachEvents) list.splice(0, list.length - maxRecentAttachEvents)
    this.recentAttaches.set(key, list)
  }
  private applyAttach(entry: Entry, connectionId: string, generation: number, sequence: number, attachedLower: readonly string[], truncated: boolean, allowTruncatedCharge = true): boolean {
    const cold = entry.cold
    if (!cold || cold.connectionId !== connectionId || cold.generation !== generation) return false
    if (cold.version !== entry.model.getVersionId()) return false
    if (sequence <= cold.attachSequence) return false
    if (entry.attachRerunVersion !== cold.version || entry.attachRerunActivation !== entry.activation) {
      entry.attachRerunVersion = cold.version
      entry.attachRerunActivation = entry.activation
      entry.attachRerunDatabases = new Set()
      entry.attachRerunTruncatedCount = 0
    }
    const rerunDbs = entry.attachRerunDatabases!
    let shouldRerun = false
    if (cold.truncated || truncated) {
      if (!allowTruncatedCharge) return false
      const cap = Math.max(1, cold.count)
      if (rerunDbs.size + entry.attachRerunTruncatedCount < cap) {
        entry.attachRerunTruncatedCount++
        shouldRerun = true
      }
    } else {
      for (const db of attachedLower) {
        if (cold.databases.has(db) && !rerunDbs.has(db)) {
          rerunDbs.add(db)
          shouldRerun = true
        }
      }
    }
    return shouldRerun
  }
  private reconcile(): void {
    if (this.disposed) return
    const open = new Set<string>()
    const snapshot = this.documents.getSnapshot()
    const candidates = [...snapshot.documents].sort((a, b) => Number(b.id === snapshot.activeId) - Number(a.id === snapshot.activeId))
    for (const document of candidates) {
      const model = this.documents.getModel(document.id)
      if (!isQueryDocument(document) || !model || model.isDisposed() || model.getLanguageId() !== 'sql') continue
      if (open.size >= 128) continue
      open.add(document.id)
      const isActive = snapshot.activeId === document.id
      let entry = this.entries.get(document.id)
      if (entry?.model !== model) {
        if (entry) this.remove(entry)
        const id = document.id
        entry = { id, model, key: '', foreground: false, wasActive: isActive, activation: 0, revision: 0, attachRerunTruncatedCount: 0, content: model.onDidChangeContent(() => {
          const current = this.entries.get(id)
          if (current?.model === model) {
            current.cold = undefined
            current.attachRerunDatabases = undefined
            current.attachRerunTruncatedCount = 0
            this.invalidate(current, true)
          }
        }) }
        this.entries.set(id, entry)
      }
      const becameActive = isActive && !entry.wasActive
      entry.wasActive = isActive
      const langContext = this.documents.languageContext(model, id => this.connections.isLive(id))
      const connectionId = langContext?.connectionId ?? (!document.multiMode ? document.connectionId : undefined)
      const connection = connectionId ? this.connections.get(connectionId) : undefined
      const backend = this.backend?.getSnapshot().state
      const key = JSON.stringify([connectionId, langContext?.database ?? document.database, langContext?.suspended, document.multiMode, document.crossView, connection?.providerId, connection?.generation, connection?.lost,
        this.indexSignature(connectionId),
        this.settings.enabled(), backend?.status, backend && 'generation' in backend ? backend.generation : undefined, this.language.diagnosticsEpoch(document.id),
        this.language.getSnapshot().activities.get(document.id) === 'refreshing',
        this.language.getSnapshot().status?.providers.find(provider => provider.id === (connection?.providerId ?? 'sqlserver'))])
      const foreground = this.language.isForegroundBusy(document.id), schedulingChanged = entry.foreground !== foreground
      entry.foreground = foreground
      if (becameActive) {
        entry.activation++
        entry.attachRerunDatabases = undefined
        entry.attachRerunTruncatedCount = 0
      }
      if (entry.key !== key) { entry.key = key; entry.cold = undefined; this.invalidate(entry, false) }
      else if (schedulingChanged && this.getSnapshot().documents.get(entry.id)?.phase !== 'ready') this.invalidate(entry, false, true)
      else if (becameActive && entry.cold && entry.cold.version === model.getVersionId()) this.invalidate(entry, false, true)
    }
    for (const entry of this.entries.values()) if (!open.has(entry.id)) this.remove(entry)
    if (this.recentAttaches.size > 0) {
      const liveConnections = new Set(
        this.connections.getSnapshot()
          .filter(connection => this.connections.isLive(connection.id))
          .map(connection => `${connection.id}:${connection.generation}`)
      )
      for (const key of [...this.recentAttaches.keys()]) {
        if (!liveConnections.has(key)) this.recentAttaches.delete(key)
      }
    }
  }
  private paused(entry: Entry): string | undefined {
    if (!this.settings.enabled()) return 'SQL error checking is disabled in Options.'
    if (entry.model.getValueLength() > languageLimits.documentCharacters) return `SQL analysis is limited to ${languageLimits.documentCharacters.toLocaleString()} characters.`
    const document = this.documents.get(entry.id)
    if (!document) return 'This query has closed.'
    const langContext = this.documents.languageContext(entry.model, id => this.connections.isLive(id))
    if (langContext?.suspended || (document.multiMode === 'cross' && document.crossView === 'file')) return 'Switch to Split view for per-dialect IntelliSense and syntax checking.'
    const connectionId = langContext?.connectionId ?? (!document.multiMode ? document.connectionId : undefined)
    if (connectionId && !this.connections.isLive(connectionId)) return 'Reconnect this query to restore SQL analysis.'
    if (this.backend && this.backend.getSnapshot().state.status !== 'ready') return 'SQL analysis will resume when the backend is ready.'
    if (this.language.getSnapshot().activities.get(entry.id) === 'refreshing') return 'SQL analysis will resume after the IntelliSense cache refresh.'
    if (this.language.isForegroundBusy(entry.id)) return 'SQL analysis will resume after IntelliSense finishes.'
    const connection = connectionId ? this.connections.get(connectionId) : undefined
    const provider = this.language.getSnapshot().status?.providers.find(value => value.id === (connection?.providerId ?? 'sqlserver'))
    if (provider && (!provider.configured || !provider.diagnostics)) return provider.reason ?? 'This language provider does not support SQL analysis.'
    return
  }
  private invalidate(entry: Entry, edited: boolean, preserveMarkers = false): void {
    entry.revision++
    entry.controller?.abort()
    clearTimeout(entry.timer)
    entry.timer = undefined
    this.dequeue(entry)
    // Foreground scheduling does not make the current buffer's issues obsolete. In particular, a provider hover
    // over an existing squiggle must not erase the marker and dismiss its own hover.
    const previous = preserveMarkers ? this.getSnapshot().documents.get(entry.id) : undefined
    if (!preserveMarkers) this.clearMarkers(entry)
    const detail = this.paused(entry)
    this.put(entry.id, { phase: detail ? 'paused' : 'checking', errors: previous?.errors ?? 0, warnings: previous?.warnings ?? 0,
      ...previous?.isIncomplete ? { isIncomplete: true } : {}, ...detail ? { detail } : {} })
    // The welcome query is known to be valid: skip analysis on first launch until it is edited. This runs on every
    // keystroke, so the whole text is read only when its length could match; analysis reads it once, after the debounce.
    if (detail || blank(entry.model) || (mayBeWelcomeQuery(entry.model.getValueLength()) && isWelcomeQuery(entry.model.getValue()))) {
      if (!detail) this.put(entry.id, { phase: 'ready', errors: 0, warnings: 0 })
      return
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (this.disposed || this.entries.get(entry.id) !== entry) return
      if (edited || this.documents.getSnapshot().activeId === entry.id) this.queue.unshift(entry)
      else this.queue.push(entry)
      this.pump()
    }, sqlDiagnosticDebounceMs)
  }
  private pump(): void {
    if (this.disposed) return
    for (let at = 0; at < this.queue.length && this.active < 2;) {
      const entry = this.queue[at]
      if (entry.running) { at++; continue }
      this.queue.splice(at, 1)
      if (this.entries.get(entry.id) !== entry || entry.model.isDisposed()) continue
      const revision = entry.revision, version = entry.model.getVersionId(), key = entry.key
      const controller = new AbortController()
      entry.controller = controller
      const token: Monaco.CancellationToken = {
        get isCancellationRequested() { return controller.signal.aborted },
        onCancellationRequested: listener => {
          const cancel = () => listener(undefined)
          controller.signal.addEventListener('abort', cancel, { once: true })
          return { dispose: () => controller.signal.removeEventListener('abort', cancel) }
        }
      }
      this.active++
      const activeAtStart = entry.wasActive
      const activationAtStart = entry.activation
      const attachMarkAtStart = this.attachArrival
      const current = () => !this.disposed && !controller.signal.aborted && this.entries.get(entry.id) === entry &&
        !entry.model.isDisposed() && entry.revision === revision && entry.key === key && entry.model.getVersionId() === version
      entry.running = Promise.resolve().then(async () => {
        try {
          const result = await this.language.diagnostics(entry.model, token)
          if (!current()) return
          if (!result || result.version !== version) {
            this.put(entry.id, { phase: 'unavailable', errors: 0, warnings: 0, detail: this.language.availability(entry.id).detail })
            return
          }
          const markers = result.items.flatMap(item => marker(this.monaco, entry.model, item, version))
          this.monaco.editor.setModelMarkers(entry.model, sqlDiagnosticOwner, markers)
          const doc = this.documents.get(entry.id)
          const langCtx = this.documents.languageContext(entry.model, id => this.connections.isLive(id))
          const connId = langCtx?.connectionId ?? (doc && isQueryDocument(doc) && !doc.multiMode ? doc.connectionId : undefined)
          const conn = connId ? this.connections.get(connId) : undefined
          const coldList = result.coldDatabases ?? []
          const coldCount = result.coldCount ?? coldList.length
          if (conn && (coldList.length > 0 || result.coldTruncated || coldCount > 0)) {
            entry.cold = {
              version,
              connectionId: conn.id,
              generation: conn.generation,
              databases: new Set(coldList.map(name => name.toLowerCase())),
              truncated: result.coldTruncated === true,
              count: Math.max(coldCount, coldList.length),
              attachSequence: result.attachSequence ?? 0
            }
          } else {
            entry.cold = undefined
          }
          let needsRerun = false
          if (entry.cold) {
            const becameActiveInFlight = entry.wasActive && (!activeAtStart || entry.activation !== activationAtStart)
            const recent = this.recentAttaches.get(`${entry.cold.connectionId}:${entry.cold.generation}`)
            let attachMatched = false
            if (recent?.length) {
              let truncatedCharged = false
              for (const ev of recent) {
                if (ev.arrival <= attachMarkAtStart) continue
                const isTruncated = entry.cold.truncated || ev.truncated
                if (this.applyAttach(entry, entry.cold.connectionId, entry.cold.generation, ev.sequence, ev.databases, ev.truncated, !truncatedCharged)) {
                  attachMatched = true
                  if (isTruncated) truncatedCharged = true
                }
              }
            }
            needsRerun = becameActiveInFlight || attachMatched
          }
          this.put(entry.id, { phase: 'ready', errors: markers.filter(value => value.severity === this.monaco.MarkerSeverity.Error).length,
            warnings: markers.filter(value => value.severity === this.monaco.MarkerSeverity.Warning).length,
            isIncomplete: result.isIncomplete || markers.length !== result.items.length })
          if (needsRerun) this.invalidate(entry, false, true)
        } catch (error) {
          if (current()) this.put(entry.id, { phase: 'unavailable', errors: 0, warnings: 0,
            detail: error instanceof Error ? error.message : 'SQL analysis could not complete. Edit the query or refresh IntelliSense to try again.' })
        }
      }).finally(() => {
        if (entry.controller === controller) entry.controller = undefined
        entry.running = undefined
        this.active--
        this.pump()
      })
    }
  }
  private put(id: string, value: IssueState): void {
    const documents = new Map(this.getSnapshot().documents)
    documents.set(id, value)
    this.publish({ documents })
  }
  private clearMarkers(entry: Entry): void { if (!entry.model.isDisposed()) this.monaco.editor.setModelMarkers(entry.model, sqlDiagnosticOwner, []) }
  private dequeue(entry: Entry): void { for (let at = this.queue.length - 1; at >= 0; at--) if (this.queue[at] === entry) this.queue.splice(at, 1) }
  private remove(entry: Entry): void {
    this.entries.delete(entry.id)
    clearTimeout(entry.timer)
    entry.controller?.abort()
    entry.content.dispose()
    this.dequeue(entry)
    this.clearMarkers(entry)
    const documents = new Map(this.getSnapshot().documents)
    documents.delete(entry.id)
    this.publish({ documents })
  }
  status(id: string): { label: string; detail: string } | undefined {
    if (documentProvider(this.documents.get(id)) === 'bigquery') return
    const value = this.getSnapshot().documents.get(id)
    if (!value) return
    if (value.phase === 'paused') return { label: 'SQL analysis paused', detail: value.detail ?? '' }
    if (value.phase === 'unavailable') return { label: 'SQL analysis unavailable', detail: value.detail ?? '' }
    if (value.phase === 'checking') return { label: 'Checking SQL', detail: 'Checking this query for syntax and database object issues.' }
    const labels = [value.errors ? `${value.errors} error${value.errors === 1 ? '' : 's'}` : '', value.warnings ? `${value.warnings} warning${value.warnings === 1 ? '' : 's'}` : ''].filter(Boolean)
    return { label: labels.length ? `SQL: ${labels.join(', ')}` : value.isIncomplete ? 'SQL analysis incomplete' : 'SQL: no issues',
      detail: `${value.isIncomplete ? 'Some SQL issues could not be shown. ' : ''}Alt+F8 goes to the next issue; Alt+Shift+F8 goes to the previous issue. Analysis does not execute the query.` }
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.indexStateBinding?.dispose()
    this.indexStateBinding = undefined
    this.subscriptions.forEach(unsubscribe => unsubscribe())
    for (const entry of this.entries.values()) this.remove(entry)
    this.recentAttaches.clear()
    this.queue.length = 0
    this.clearListeners()
  }
}

/** Whether the text is empty or only whitespace, as `trim()` says: line by line, stopping at the first line with text. */
function blank(model: Pick<Monaco.editor.ITextModel, 'getLineCount' | 'getLineContent'>): boolean {
  for (let line = 1, count = model.getLineCount(); line <= count; line++) if (model.getLineContent(line).trim()) return false
  return true
}

function marker(monaco: MarkerMonaco, model: Monaco.editor.ITextModel, item: LanguageDiagnostic, version: number): Monaco.editor.IMarkerData[] {
  const { start, end } = item.range
  if (start.line < 0 || end.line < start.line || end.line >= model.getLineCount() || start.character < 0 || end.character < 0 ||
    start.character > model.getLineMaxColumn(start.line + 1) - 1 || end.character > model.getLineMaxColumn(end.line + 1) - 1 ||
    start.line === end.line && end.character < start.character) return []
  const severity = [monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint][item.severity - 1]
  if (!severity) return []
  return [{ startLineNumber: start.line + 1, startColumn: start.character + 1, endLineNumber: end.line + 1, endColumn: end.character + 1,
    message: item.message, severity, modelVersionId: version, ...item.code ? { code: item.code } : {}, source: item.source }]
}
