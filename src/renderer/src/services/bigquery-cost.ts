import type * as Monaco from 'monaco-editor'
import type { ApiResult, BigQueryConnectionOptions, ProviderConnectionOptions, VariaApi } from '../../../shared/contracts'
import { connectionKey } from '../../../shared/connections'
import { costPrompt, dryRunLimits, errorPosition, gibibytes, type BigQueryDryRunResult, type CostPrompt, type IncompleteReason } from '../../../shared/bigquery/dry-run'
import type { LineMapSegment } from '../../../shared/statement-scope'
import type { RemoteDryRun } from '../../../shared/bigquery/remote-view'
import type { SettingKey, SettingValue } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import { HintCacheBudget } from '../languages/HintCacheBudget'
import { Emitter, type EventBus } from '../core/events'
import type { QueryService } from './queries'
import { costOnly, estimateBindingsMatch, estimateEvidence, estimateSource, estimateSpan, type EstimateBindings, type BigQueryEstimateEvidence, type EstimateTicket, type HintContext } from './bigquery-estimate-evidence'
export type { BigQueryEstimateEvidence } from './bigquery-estimate-evidence'
import type { Disposable, ExternalStore } from '../core/types'
import { isQueryDocument, runsFresh } from '../documents'
import type { DocumentService } from './documents'
import type { ConnectionService, LiveConnection } from './connections'
import { isBigQueryConnection } from './connection-availability'
import { disableIncompleteWarning, isIncompleteWarningEnabled, type StillAsks } from './bigquery-cost-prompt'
import type { BigQueryParameterService, BigQueryParameterSliceContext, BuiltParametersResult } from '../bigquery/BigQueryParameterService'

export const dryRunMarkerOwner = 'varia.googlesql.dryRun'
/** The editing pause before a diagnostics dry run (docs/bigquery.md, Cost). */
export const dryRunDebounceMs = 1000

/** A remote estimate that failed: BigQuery's text, and its code (REMOTE_EXPIRED when the result's table is gone and its query
 *  cannot run again). */
export class RemoteEstimateError extends Error {
  constructor(message: string, readonly code?: string) { super(message) }
}

/**
 * A BigQuery tab's estimate as the chip beside Execute shows it: being worked out, a dry run's figure (with why it may be
 * low), what the last run processed, a query BigQuery refused (its error is marked in the editor), or no estimate and why.
 */
export type EstimateState =
  /** A dry run is out or about to go; `last` is the figure the chip showed before it. */
  | { readonly phase: 'checking'; readonly last?: EstimateFigure }
  | EstimateFigure
  | { readonly phase: 'refused'; readonly message: string }
  | { readonly phase: 'parameters'; readonly message: string; readonly unset?: boolean }
  | { readonly phase: 'unavailable'; readonly message: string }
/** A state that says how much a query processes. */
export type EstimateFigure =
  | { readonly phase: 'estimate'; readonly bytes: number; readonly incomplete?: IncompleteReason; readonly faked?: true }
  | { readonly phase: 'ran'; readonly bytes: number }
/** Checking again: the last figure stays until the new one is there. */
const checkingAfter = (state: EstimateState | undefined): Extract<EstimateState, { readonly phase: 'checking' }> => {
  const last = state?.phase === 'checking' ? state.last : state?.phase === 'ran' || state?.phase === 'estimate' && !state.faked ? state : undefined
  return { phase: 'checking', ...last ? { last } : {} }
}
export type EstimateSnapshot = ReadonlyMap<string, EstimateState>

/** A generated preview has its own coordinates and can never supply editor parameter bindings. */
type StatementEstimateSource = (EstimateBindings & { readonly generated?: never }) |
  { readonly generated: true; readonly parameters?: never; readonly proof?: never }

/** What a cost prompt shows, and how the user answered. */
export interface CostPromptRequest {
  readonly prompt: CostPrompt
  /** The connection's name, for "Don't ask again for this connection". */
  readonly connection: string
  /** Optional connection id so an open prompt can reflect live Options/connection changes. */
  readonly connectionId?: string
  /** The cap the job will carry (the connection's, else Options'), in bytes. */
  readonly cap?: number
  readonly thresholdBytes: number
  readonly prices: boolean
  /** The BigQuery job a Job History Re-run runs again: the prompt names it. */
  readonly rerunOf?: string
  /** The threshold is the connection's own (Advanced Properties › Prompt above), not Options'. */
  readonly ownThreshold?: true
  /** The prompt is for a query tab: Don't ask again offers "in this tab" beside "for" the connection. */
  readonly tabScope?: true
  /** The query tab the prompt is for: it shows over that query's editor, in its window. Without one it shows over the
   *  main window (Script As, a definition, the index's billed build). */
  readonly tabId?: string
  /** A guarded action cannot change a global setting without invalidating its own review. */
  readonly hideOptOut?: true
}
/** Where Don't ask again applies: the query tab alone (until it closes or changes connection), or the saved connection. */
export type CostOptOutScope = 'tab' | 'connection'
/** `moot`: the prompt waited behind another whose answer made it moot, and was never shown. `scope` is the opt-out's
 *  (absent: the connection). */
export interface CostPromptAnswer { readonly run: boolean; readonly dontAskAgain?: boolean; readonly scope?: CostOptOutScope; readonly moot?: true }
/** How a tab's threshold prompt stands, for Query › Ask Before Costly Queries in This Tab: '' (not a connected BigQuery
 *  tab), 'off' (Tools › Options or every connection it runs on turned the prompt off), 'asks', or 'skipped' (Don't ask
 *  again in this tab). */
export type TabCostPrompt = '' | 'off' | 'asks' | 'skipped'

/** Where "Don't ask again for this connection" and the connection's own threshold are kept. */
export interface CostOptOut {
  /** Whether the threshold prompt asks on this connection, as last read. */
  asks(connection: LiveConnection): boolean
  /** Reads the connection's saved choice again. */
  refresh(connection: LiveConnection): Promise<void>
  dontAsk(connection: LiveConnection): Promise<void>
  /** A connect named the choice (Advanced Properties): it replaces any made here, and holds for the session if main
   *  could not save it (`saved` false). */
  named(options: BigQueryConnectionOptions, costPrompt: boolean, saved: boolean): void
  /** The connection's own threshold in GiB (Advanced Properties), as last read; undefined follows Options'. */
  threshold(connection: LiveConnection): number | undefined
  /** A connect named the connection's threshold (0: Options'), as `named` does for the choice. */
  namedThreshold(options: BigQueryConnectionOptions, costThreshold: number, saved: boolean): void
}

/** The settings a cost prompt's question depends on, as one value, so only a change to them checks the prompts again. */
const costSettingsOf = (settings: Pick<Settings, 'get'>): string => [
  settings.get('queryExecution.bigQuery.costPrompt'), settings.get('queryExecution.bigQuery.costThreshold'), settings.get('queryExecution.bigQuery.incompleteEstimateWarning')
].join('|')

/**
 * "Don't ask again for this connection" as `costPrompt: false` on the saved BigQuery connection (bigquery-connections.json),
 * found by its entry key, so a reconnect or restart keeps it; the connection's Advanced Properties turn the prompt back on.
 * The connection's own threshold (`costThreshold`, set only in Advanced Properties) is read and held the same way: a live
 * connection's options never carry these preferences, since they are not part of its target. `changed` runs when a
 * choice or threshold is read or made, so the chip can follow it.
 */
export function costOptOut(api: Pick<VariaApi, 'loadConnectionLibrary' | 'setBigQueryCostPrompt'>, changed: () => void = () => {}): CostOptOut {
  const declined = new Map<string, boolean>()
  // Choices made here whose write has not landed, or failed: a read of the saved entries (by any connection with these
  // settings) does not undo them this session. A choice a connect names (named, below) replaces them.
  const local = new Set<string>()
  // The thresholds read or named (GiB), and those named by a connect whose save failed: a read does not undo them.
  const thresholds = new Map<string, number>()
  const localThreshold = new Set<string>()
  // Bumped by each threshold named, as `writes` is by each choice: a read that began before one does not undo it.
  const thresholdWrites = new Map<string, number>()
  // Bumped by each choice made or named: a read that began before one is older than it and is dropped.
  const writes = new Map<string, number>()
  const bump = (entry: string) => writes.set(entry, (writes.get(entry) ?? 0) + 1)
  const keyOf = (options: BigQueryConnectionOptions) => { try { return connectionKey(options) } catch { return undefined } }
  const key = (connection: LiveConnection) => {
    try { return connection.options.provider === 'bigquery' ? connectionKey(connection.options) : undefined } catch { return undefined }
  }
  const set = (entry: string, value: boolean) => { if (declined.get(entry) !== value) { declined.set(entry, value); changed() } }
  const setThreshold = (entry: string, value: number | undefined) => {
    if (thresholds.get(entry) === value) return
    if (value) thresholds.set(entry, value)
    else thresholds.delete(entry)
    changed()
  }
  return {
    asks: connection => { const entry = key(connection); return entry === undefined || !declined.get(entry) },
    async refresh(connection) {
      const entry = key(connection)
      if (entry === undefined) return
      if (local.has(entry) && localThreshold.has(entry)) return
      const write = writes.get(entry) ?? 0, thresholdWrite = thresholdWrites.get(entry) ?? 0
      try {
        const loaded = await api.loadConnectionLibrary()
        // A file that could not be read this time (locked, say) lists nothing: the last values read stand, so a threshold
        // below Options' is never dropped by a transient failure.
        if (!loaded.ok || loaded.value.bigQueryUnreadable) return
        // Entries with the same settings are one connection: the choice applies to them all (the store writes them alike).
        const profiles = loaded.value.bigQuery.profiles.filter(item => { try { return connectionKey(item.options) === entry } catch { return false } })
        if (!local.has(entry) && (writes.get(entry) ?? 0) === write) set(entry, profiles.some(item => item.options.costPrompt === false))
        if (!localThreshold.has(entry) && (thresholdWrites.get(entry) ?? 0) === thresholdWrite) setThreshold(entry, profiles.find(item => item.options.costThreshold)?.options.costThreshold)
      } catch { /* The last choice read stands. */ }
    },
    async dontAsk(connection) {
      const entry = key(connection)
      if (entry === undefined || connection.options.provider !== 'bigquery') return
      set(entry, true)
      bump(entry)
      const made = writes.get(entry)
      local.add(entry)
      const options: BigQueryConnectionOptions = connection.options
      // Saved where a reconnect finds it; if the write fails, the choice still holds until the app closes.
      let saved = false
      try { const result = await api.setBigQueryCostPrompt({ options, costPrompt: false }); saved = result.ok && result.value } catch { /* As above. */ }
      if (saved && writes.get(entry) === made) local.delete(entry)
    },
    named(options, costPrompt, saved) {
      const entry = keyOf(options)
      if (entry === undefined) return
      bump(entry)
      if (saved) local.delete(entry)
      else local.add(entry)
      set(entry, !costPrompt)
    },
    threshold: connection => { const entry = key(connection); return entry === undefined ? undefined : thresholds.get(entry) },
    namedThreshold(options, costThreshold, saved) {
      const entry = keyOf(options)
      if (entry === undefined) return
      thresholdWrites.set(entry, (thresholdWrites.get(entry) ?? 0) + 1)
      if (saved) localThreshold.delete(entry)
      else localThreshold.add(entry)
      setThreshold(entry, costThreshold || undefined)
    }
  }
}

type Settings = { get<K extends SettingKey>(key: K): SettingValue<K>; subscribe(listener: () => void): () => void; choose<K extends SettingKey>(key: K, value: SettingValue<K>): Promise<void> }
type MarkerMonaco = Pick<typeof Monaco, 'MarkerSeverity'> & { editor: Pick<typeof Monaco.editor, 'setModelMarkers'> }
interface Entry {
  readonly id: string
  readonly model: Monaco.editor.ITextModel
  readonly content: Disposable
  /** The connection and dataset the tab had when last seen: a change clears its estimate and markers. */
  key: string
  timer?: ReturnType<typeof setTimeout>
  /** The dry run in flight (one per document); `again` asks for another once it settles, since the text changed. */
  running?: Promise<void>
  again?: boolean
  /** Bumped by edits, context changes and source executions: a dry run's answer for an older revision is dropped. */
  revision: number
  /** The text, dataset and parameter signature the current estimate is for, so Execute reuses it instead of dry-running the same text again. */
  estimated?: { readonly sql: string; readonly dataset?: string; readonly paramSig?: string; readonly result: BigQueryDryRunResult }
  /** The incomplete-estimate prompt asks once per tab (docs/bigquery.md, Cost). */
  warnedIncomplete?: boolean
  /** Source revision last executed, or a unique preview owner that can never match a source revision. */
  executed?: number | symbol
  /** The connection (id and generation) whose saved prompt choice was read. */
  read?: string
  /** Temporary estimate override while holding Ctrl+Shift to preview a single resolved statement. */
  previewSeq?: number
  previewActive?: boolean
  previewInspection?: object
  previewPrior?: EstimateState
  previewCached?: { readonly sql: string; readonly dataset?: string; readonly paramSig?: string; readonly result: BigQueryDryRunResult }
  /** A ticket is never reconstructed from the chip or the approval cache. */
  ticket?: EstimateTicket
  evidence?: BigQueryEstimateEvidence
}

export interface BigQueryCostDeps {
  readonly api: Pick<VariaApi, 'bigQueryDryRun'>
  readonly documents: Pick<DocumentService, 'get' | 'getModel' | 'getSnapshot' | 'subscribe'> & Partial<Pick<DocumentService, 'modelFor' | 'getCrossEngineScripts' | 'languageContext'>>
  readonly connections: Pick<ConnectionService, 'get' | 'isLive' | 'subscribe'> & Partial<Pick<ConnectionService, 'bindingRevision'>>
  readonly settings: Settings
  readonly events: Pick<EventBus, 'subscribe'>
  readonly monaco: MarkerMonaco
  /** Shows a cost prompt (BigQueryCostPrompt) and resolves with the answer. */
  readonly ask: (request: CostPromptRequest, signal?: AbortSignal, stillAsks?: StillAsks, onAnswer?: (answer: CostPromptAnswer) => void) => Promise<CostPromptAnswer>
  readonly optOut: CostOptOut
  /** Checks the prompts on screen again (`CostPromptService.recheck`): a choice or setting changed outside them. */
  readonly recheck?: () => void
  readonly schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  /** Multi-server BigQuery results: resolves a stored result's owning connection handle (`targetKey -> connectionId`). */
  readonly connectionForResult?: (tabId: string, resultId: number) => string | undefined
  /** Session-only BigQuery query parameter bindings (attached to dryRun when present; mixed/invalid blocks dryRun). */
  readonly parameters?: Pick<BigQueryParameterService, 'buildForSql' | 'onDidChangeParameters' | 'parameterRevision'>
  readonly hintOptions?: (tabId: string) => { readonly enabled: boolean; readonly schema: boolean }
  readonly queries?: Pick<QueryService, 'getSnapshot' | 'subscribe' | 'executionVersion' | 'sessionLocation' | 'notify'>
}

/**
 * BigQuery's estimate and cost rules in the renderer (docs/bigquery.md, Cost): dry-run diagnostics after an editing pause
 * (markers at BigQuery's `[line:column]`, and the estimate beside Execute), the dry run before Execute, and its two prompts.
 * A dry run sends the editor's text to Google, so it runs only for a connected BigQuery tab, only after the user edits or
 * executes (never by itself after a restore or a provider switch), and the diagnostics one only while Text
 * Editor › GoogleSQL turns it on. Nothing blocks by default: a dry run that fails leaves Execute to run and report the
 * query's own error, and the cap is the hard guard.
 */
/** Per-tab incomplete-estimate warning memory keyed by sorted BigQuery target signature (`connectionId:generation:dataset`). */
export interface IncompleteWarningStore {
  has(tabId: string, signature: string): boolean
  mark(tabId: string, signature: string): void
}

class TabPromptStore extends SnapshotStore<Readonly<Record<string, TabCostPrompt>>> {
  constructor() { super({}) }
  set(next: Readonly<Record<string, TabCostPrompt>>): void {
    const current = this.getSnapshot(), keys = Object.keys(next)
    if (keys.length === Object.keys(current).length && keys.every(key => current[key] === next[key])) return
    this.publish(next)
  }
  dispose(): void { this.clearListeners() }
}

export class BigQueryCostService extends SnapshotStore<EstimateSnapshot> implements Disposable {
  private readonly entries = new Map<string, Entry>()
  private readonly multiIncompleteWarned = new Map<string, string>()
  /** Don't ask again in this tab: per tab, the BigQuery connections its threshold prompt no longer asks about, each as
   *  every name it has gone by (`slotKeys`), so a reconnect, which may change any one of them, keeps the choice. Kept in memory only, and
   *  dropped when the tab closes or no longer has that connection. */
  private readonly tabSkips = new Map<string, Set<string>[]>()
  private readonly tabStore = new TabPromptStore()
  /** Each open tab's threshold prompt state (`TabCostPrompt`), for the context keys. */
  readonly tabPrompts: ExternalStore<Readonly<Record<string, TabCostPrompt>>> = this.tabStore
  private readonly subscriptions: (() => void)[] = []
  private disposed = false
  readonly hintBudget = new HintCacheBudget()
  private readonly hintChanges = new Emitter<string>()
  private hintSequence = 0

  /** Decoupled per-tab incomplete-estimate warning memory for multi-target and Cross-Engine BigQuery runs. */
  readonly incompleteWarnings: IncompleteWarningStore = {
    has: (tabId, signature) => this.multiIncompleteWarned.get(tabId) === signature,
    mark: (tabId, signature) => {
      if (!this.disposed) this.multiIncompleteWarned.set(tabId, signature)
    }
  }
  constructor(private readonly deps: BigQueryCostDeps) {
    super(new Map())
    const reconcile = () => this.reconcile()
    this.subscriptions.push(deps.documents.subscribe(reconcile), deps.connections.subscribe(reconcile), deps.settings.subscribe(reconcile))
    // Turning the prompt off, or raising the threshold, in Tools › Options while queries ask closes those it made moot.
    let costSettings = costSettingsOf(deps.settings)
    this.subscriptions.push(deps.settings.subscribe(() => {
      const next = costSettingsOf(deps.settings)
      if (next === costSettings) return
      costSettings = next
      deps.recheck?.()
    }))
    if (deps.queries) this.subscriptions.push(deps.queries.subscribe(() => {
      for (const entry of this.entries.values()) this.checkHints(entry)
    }))
    const events = deps.events.subscribe(event => {
      if (event.type === 'query.started' || event.type === 'query.finished' || event.type === 'session.ended') this.invalidateHintEvidence(event.tabId)
      if (event.type === 'query.finished') this.finished(event.tabId, event.summary?.job?.bytesProcessed)
    })
    this.subscriptions.push(() => events.dispose())
    if (deps.parameters) {
      const stopParams = deps.parameters.onDidChangeParameters(tabId => {
        const entry = this.entries.get(tabId)
        if (!entry) return
        const diagnoses = this.deps.settings.get('textEditor.googleSql.dryRunDiagnostics')
        this.reset(entry, diagnoses ? this.awaitingValues(entry) : undefined)
        if (diagnoses) this.scheduleDiagnostics(entry)
      })
      this.subscriptions.push(() => stopParams.dispose())
    }
    this.reconcile()
  }

  /** The tab's live BigQuery target (first enabled live BigQuery target for multi-server / Cross-Engine tabs). */
  private bigQueryTarget(id: string): { readonly connection: LiveConnection; readonly database: string } | undefined {
    const document = this.deps.documents.get(id)
    if (!isQueryDocument(document) || !document) return undefined
    if (document.multiMode) {
      for (const target of document.multiTargets ?? []) {
        if (!target.enabled || !target.connectionId || !this.deps.connections.isLive(target.connectionId)) continue
        const connection = this.deps.connections.get(target.connectionId)
        if (connection && isBigQueryConnection(connection)) return { connection, database: target.database }
      }
      return undefined
    }
    if (!document.connectionId || !this.deps.connections.isLive(document.connectionId)) return undefined
    const connection = this.deps.connections.get(document.connectionId)
    return connection && isBigQueryConnection(connection) ? { connection, database: document.database } : undefined
  }
  /** The tab's live BigQuery connection, if it has one. */
  private connection(id: string): LiveConnection | undefined {
    return this.bigQueryTarget(id)?.connection
  }
  /** The tab's default dataset, as Execute sends it. */
  private dataset(id: string): string | undefined {
    const document = this.deps.documents.get(id)
    const database = document?.multiMode ? this.bigQueryTarget(id)?.database ?? '' : document?.database ?? ''
    return /^\w{1,1024}$/.test(database) ? database : undefined
  }

  /** Recheck the model and live context even if a change notification has not reached this store yet. */
  hintEvidence(tabId: string, model: Monaco.editor.ITextModel): BigQueryEstimateEvidence | undefined {
    const entry = this.entries.get(tabId)
    if (!entry?.evidence || entry.model !== model || !this.currentTicket(entry, entry.ticket)) return
    this.hintBudget.touch(entry)
    return entry.evidence
  }

  subscribeHintEvidence(listener: (tabId: string) => void): () => void {
    const subscription = this.hintChanges.subscribe(listener)
    return () => subscription.dispose()
  }

  invalidateHintEvidence(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    this.hintBudget.release(entry)
    entry.previewInspection = undefined
    entry.ticket = undefined
    if (entry.evidence) {
      entry.evidence = undefined
      this.hintChanges.emit(tabId)
    }
  }

  /** Moving focus into an inspector ends Ctrl+Shift. Keep only its matching preview
   * ticket alive until it closes. All other invalidations still retire it immediately. */
  holdStatementEstimate(tabId: string, model: Monaco.editor.ITextModel, evidence: BigQueryEstimateEvidence) {
    const entry = this.entries.get(tabId)
    if (!entry || evidence.kind !== 'statement' || this.hintEvidence(tabId, model) !== evidence) return
    const owner = {}
    entry.previewInspection = owner
    return () => {
      if (entry.previewInspection !== owner) return
      entry.previewInspection = undefined
      if (!entry.previewActive) this.invalidateHintEvidence(tabId)
    }
  }

  private hintContext(entry: Entry, kind: EstimateTicket['kind']): HintContext | undefined {
    const { id, model } = entry
    if (this.disposed || model.isDisposed() || !this.deps.hintOptions || !this.deps.settings.get('textEditor.googleSql.dryRunDiagnostics')) return
    const doc = this.deps.documents.get(id), connection = this.connection(id)
    if (!doc || doc.multiMode || doc.provider !== 'bigquery' || this.deps.documents.getModel(id) !== model ||
        !connection || connection.providerId !== 'bigquery' || connection.options.provider !== 'bigquery' ||
        doc.targetId && doc.targetId !== connection.targetId || doc.database && !this.dataset(id)) return
    const options = this.deps.hintOptions(id)
    if (!options.enabled) return
    const state = this.deps.queries?.getSnapshot()[id]
    if (state?.resettingBigQuery || state?.transaction?.actionInFlight || state?.jobs?.length ||
        state?.running && (kind !== 'execution' || state.running.kind)) return
    const fresh = runsFresh(doc, this.deps.settings.get('queryExecution.bigQuery.queryMode'))
    const session = !fresh ? state?.bigQuerySession : undefined
    if (session && session.connectionId !== connection.id) return
    return {
      request: options.schema ? 'schema' : 'estimate', fresh, session,
      parameterRevision: this.deps.parameters?.parameterRevision(id),
      key: JSON.stringify([entry.revision, model.getVersionId(), doc.connectionId, connection.id, connection.generation, connection.targetId,
        connection.bindingRevision, connection.targetId ? this.deps.connections.bindingRevision?.(connection) : undefined,
        connection.options.project, connection.options.location, connection.options.dataset, doc.database, doc.targetId,
        doc.sessionNotice, state?.running?.queryId, this.deps.queries?.executionVersion(id), this.deps.queries?.sessionLocation(id)])
    }
  }

  private currentTicket(entry: Entry, ticket?: EstimateTicket): boolean {
    if (!ticket || entry.ticket !== ticket || this.entries.get(entry.id) !== entry) return false
    const live = this.hintContext(entry, ticket.kind)
    return live?.key === ticket.key && live.fresh === ticket.fresh && live.session === ticket.session &&
      live.parameterRevision === ticket.parameterRevision &&
      (live.request === ticket.request || ticket.request === 'estimate')
  }

  /** Tab overrides and temporary reveals do not notify the settings store. */
  reconcileHintOptions(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (entry) this.checkHints(entry)
  }

  private checkHints(entry: Entry): void {
    const ticket = entry.ticket
    if (!ticket || this.currentTicket(entry, ticket)) return
    // A completed estimate stays useful when the user stops consuming its optional
    // schema. Permanently discard that projection, even on a later re-enable.
    if (entry.evidence && ticket.request === 'schema') {
      entry.ticket = { ...ticket, request: 'estimate' }
      if (this.currentTicket(entry, entry.ticket)) {
        const { schema: _schema, ...estimate } = entry.evidence
        if (this.hintBudget.retain(entry, estimate, () => this.invalidateHintEvidence(entry.id))) {
          entry.evidence = estimate
          this.hintChanges.emit(entry.id)
          return
        }
      }
    }
    this.invalidateHintEvidence(entry.id)
  }

  private captureHints(entry: Entry, kind: EstimateTicket['kind'], sql: string, line: number, column: number, lineMap?: readonly LineMapSegment[],
    built?: EstimateBindings): EstimateTicket | undefined {
    const context = this.hintContext(entry, kind)
    if (!context) return
    const span = estimateSpan(entry.model, sql, line, column, lineMap, built, context.parameterRevision)
    if (!span) return
    const ticket = { ...context, id: ++this.hintSequence, kind, span }
    entry.ticket = ticket
    return ticket
  }

  private publishHints(entry: Entry, ticket: EstimateTicket | undefined, result: BigQueryDryRunResult): void {
    if (!ticket || !this.currentTicket(entry, ticket)) return
    const evidence = estimateEvidence(ticket, result)
    if (!evidence || !this.hintBudget.retain(entry, evidence, () => this.invalidateHintEvidence(entry.id))) return
    entry.evidence = evidence
    this.hintChanges.emit(entry.id)
  }

  private reconcile(): void {
    if (this.disposed) return
    const allDocumentIds = new Set<string>()
    const open = new Set<string>()
    for (const document of this.deps.documents.getSnapshot().documents) {
      allDocumentIds.add(document.id)
      const model = this.deps.documents.modelFor?.(document.id, 'bigquery') ?? this.deps.documents.getModel(document.id)
      const connection = this.connection(document.id)
      if (!connection || !model || model.isDisposed()) continue
      open.add(document.id)
      let entry = this.entries.get(document.id)
      if (entry?.model !== model) {
        if (entry) this.remove(entry)
        const id = document.id
        entry = { id, model, key: '', revision: 0, content: model.onDidChangeContent(() => { const current = this.entries.get(id); if (current?.model === model) this.edited(current) }) }
        this.entries.set(id, entry)
      }
      const key = JSON.stringify([connection.id, connection.generation, this.dataset(document.id), document.multiMode ?? '', document.crossView ?? ''])
      if (entry.key !== key) {
        // Another connection or dataset: the old figure and markers no longer apply, and nothing dry-runs until an edit.
        const first = entry.key === ''
        entry.key = key
        if (!first) this.reset(entry)
      }
      this.checkHints(entry)
      if (entry.read !== `${connection.id}:${connection.generation}`) { entry.read = `${connection.id}:${connection.generation}`; void this.deps.optOut.refresh(connection) }
      if (!this.deps.settings.get('textEditor.googleSql.dryRunDiagnostics')) { clearTimeout(entry.timer); entry.timer = undefined; entry.again = false; this.stopWaiting(entry) }
    }
    for (const entry of [...this.entries.values()]) if (!open.has(entry.id)) this.remove(entry)
    for (const tabId of [...this.multiIncompleteWarned.keys()]) {
      if (!allDocumentIds.has(tabId)) this.multiIncompleteWarned.delete(tabId)
    }
    this.pruneTabSkips()
    this.publishTabPrompts()
  }

  /** The connections a tab has, as the document holds them, live or not: its own, or every BigQuery target of a
   *  multi-server tab, enabled or not. */
  private tabSlots(id: string): readonly { readonly targetId?: string; readonly connectionId?: string; readonly enabled: boolean }[] {
    const document = this.deps.documents.get(id)
    if (!isQueryDocument(document) || !document) return []
    const slot = (targetId: string | undefined, connectionId: string | undefined, enabled: boolean) =>
      targetId || connectionId ? [{ enabled, ...targetId ? { targetId } : {}, ...connectionId ? { connectionId } : {} }] : []
    if (document.multiMode) return (document.multiTargets ?? []).flatMap(target => target.provider === 'bigquery' ? slot(target.targetId, target.connectionId, target.enabled) : [])
    return slot(document.targetId, document.connectionId, true)
  }
  /** The BigQuery connections (ids) a tab runs on: its connection, or its enabled multi-server targets'. */
  private tabConnectionIds(id: string): readonly string[] {
    return this.tabSlots(id).flatMap(slot => slot.enabled && slot.connectionId ? [slot.connectionId] : [])
  }
  /** The tab's live BigQuery connections, every enabled target's for a multi-server or Cross-Engine tab. */
  private liveTabConnections(id: string): readonly LiveConnection[] {
    return this.tabConnectionIds(id).flatMap(connectionId => {
      if (!this.deps.connections.isLive(connectionId)) return []
      const connection = this.deps.connections.get(connectionId)
      return connection && isBigQueryConnection(connection) ? [connection] : []
    })
  }
  /** Every name a connection goes by: its durable target, its backend id, and its project and account (`connectionKey`,
   *  as the saved choice uses). A reconnect may change the id (and merge the target into an equal one) but not all three. */
  private slotKeys(slot: { readonly targetId?: string; readonly connectionId?: string }): string[] {
    const connection = this.deps.connections.get(slot.connectionId ?? slot.targetId ?? '') ?? (slot.targetId ? this.deps.connections.get(slot.targetId) : undefined)
    let server: string | undefined
    try { server = connection?.options.provider === 'bigquery' ? `server:${connectionKey(connection.options)}` : undefined } catch { server = undefined }
    return [slot.targetId && `target:${slot.targetId}`, slot.connectionId && `id:${slot.connectionId}`, connection?.targetId && `target:${connection.targetId}`, server].filter((key): key is string => !!key)
  }
  /** Whether the tab has this connection (as one of its targets, by any of its names). */
  private holds(tabId: string, connectionId: string): boolean {
    const keys = this.slotKeys({ connectionId })
    return this.tabSlots(tabId).some(slot => this.slotKeys(slot).some(key => keys.includes(key)))
  }
  /** A connection's names in this tab: those of the tab's slot that holds it, else its own. */
  private keysIn(tabId: string, connectionId: string): string[] {
    return this.slotKeys(this.tabSlots(tabId).find(slot => slot.connectionId === connectionId) ?? { connectionId })
  }
  /** A tab's choice for a connection ends when the tab closes or no longer has it (switched to another, or the target
   *  removed). One it still has learns the names it goes by now, so a later reconnect still finds it. */
  private pruneTabSkips(): void {
    for (const [tabId, skipped] of [...this.tabSkips]) {
      const slots = this.tabSlots(tabId).map(slot => this.slotKeys(slot))
      const kept = skipped.filter(names => {
        const held = slots.find(keys => keys.some(key => names.has(key)))
        for (const key of held ?? []) names.add(key)
        return !!held
      })
      if (kept.length) this.tabSkips.set(tabId, kept)
      else this.tabSkips.delete(tabId)
    }
  }
  private publishTabPrompts(): void {
    if (this.disposed) return
    const next: Record<string, TabCostPrompt> = {}
    for (const document of this.deps.documents.getSnapshot().documents) {
      const state = this.tabPrompt(document.id)
      if (state) next[document.id] = state
    }
    this.tabStore.set(next)
  }

  /** Whether the user chose Don't ask again in this tab for this connection. */
  skipsInTab(tabId: string | undefined, connectionId: string): boolean {
    const skipped = tabId ? this.tabSkips.get(tabId) : undefined
    if (!skipped) return false
    const keys = this.keysIn(tabId!, connectionId)
    return skipped.some(names => keys.some(key => names.has(key)))
  }
  /** Don't ask again in this tab: the threshold prompt stops asking in this tab only, about these connections and every
   *  other BigQuery connection the tab has, on or off and connected or not, except one whose own prompt is already off;
   *  so a multi-server tab that was asked about one target stops asking about the rest too. */
  dontAskInTab(tabId: string, connectionIds: readonly string[] = []): void {
    if (this.disposed || !this.deps.documents.get(tabId)) return
    const optedOut = (connectionId: string | undefined) => {
      const connection = connectionId && this.deps.connections.isLive(connectionId) ? this.deps.connections.get(connectionId) : undefined
      return !!connection && isBigQueryConnection(connection) && !this.deps.optOut.asks(connection)
    }
    const others = this.tabSlots(tabId).filter(slot => !optedOut(slot.connectionId)).map(slot => this.slotKeys(slot))
    const skipped = this.tabSkips.get(tabId) ?? []
    for (const keys of [...connectionIds.map(connectionId => this.keysIn(tabId, connectionId)), ...others]) {
      const names = skipped.find(known => keys.some(key => known.has(key)))
      if (names) for (const key of keys) names.add(key)
      else if (keys.length) skipped.push(new Set(keys))
    }
    if (!skipped.length) return
    this.tabSkips.set(tabId, skipped)
    this.pruneTabSkips()
    this.optOutChanged()
  }
  /** The tab asks before costly queries again. */
  askInTab(tabId: string): void {
    if (!this.tabSkips.delete(tabId)) return
    this.optOutChanged()
  }
  /** How the tab's threshold prompt stands (`TabCostPrompt`). */
  tabPrompt(tabId: string): TabCostPrompt {
    const connections = this.liveTabConnections(tabId)
    if (!connections.length) return ''
    if (!this.deps.settings.get('queryExecution.bigQuery.costPrompt')) return 'off'
    const asking = connections.filter(connection => this.deps.optOut.asks(connection))
    if (!asking.length) return 'off'
    return asking.every(connection => this.skipsInTab(tabId, connection.id)) ? 'skipped' : 'asks'
  }
  /** Query › Ask Before Costly Queries in This Tab: turns the tab's prompt off (for every connection it runs on that asks)
   *  or back on. */
  toggleTabPrompt(tabId: string): void {
    const state = this.tabPrompt(tabId)
    if (state === 'skipped') this.askInTab(tabId)
    else if (state === 'asks') this.dontAskInTab(tabId)
  }
  /** A CostOptOut that also counts the tab's Don't ask again in this tab (multi-server and Cross-Engine runs), and records
   *  that choice through `dontAskInTab`. */
  optOutForTab(tabId: string): CostOptOut & { dontAskInTab(connections: readonly LiveConnection[]): void } {
    const base = this.deps.optOut
    return {
      ...base,
      asks: connection => base.asks(connection) && !this.skipsInTab(tabId, connection.id),
      dontAskInTab: connections => this.dontAskInTab(tabId, connections.map(connection => connection.id))
    }
  }

  /** The chip while a parameter's value is typed, until the dry run after the pause: still asking for parameters while they
   *  cannot be sent, else estimating again. A chip not shown yet stays away. */
  private awaitingValues(entry: Entry): EstimateState | undefined {
    const state = this.documentState(entry)
    if (state?.phase === 'parameters') {
      const text = this.documentSql(entry)
      const built = typeof text === 'object' ? this.deps.parameters?.buildForSql(entry.id, text.sql, { startLine: text.line, startColumn: 1 }, 'observe') : undefined
      if (built && !built.ok) return state
    }
    return state && checkingAfter(state)
  }

  /** `state` is what the chip shows meanwhile. */
  private reset(entry: Entry, state?: EstimateState): void {
    // A new binding or target invalidates both the preview and the estimate it would restore on release.
    entry.previewSeq = (entry.previewSeq ?? 0) + 1
    entry.previewActive = false
    entry.previewPrior = undefined
    entry.previewCached = undefined
    this.invalidateHintEvidence(entry.id)
    entry.revision++
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.again = false
    entry.estimated = undefined
    this.clearMarkers(entry)
    this.put(entry.id, state)
  }

  private edited(entry: Entry): void {
    this.invalidateHintEvidence(entry.id)
    entry.revision++
    entry.estimated = undefined
    clearTimeout(entry.timer)
    entry.timer = undefined
    if (!this.deps.settings.get('textEditor.googleSql.dryRunDiagnostics')) {
      // Nothing dry-runs the new text until Execute: the figure or error for the old text no longer stands ("checking"
      // is Execute's own dry run, which clears itself when its answer is stale).
      if (this.getSnapshot().get(entry.id)?.phase !== 'checking') { this.clearMarkers(entry); this.put(entry.id, undefined) }
      return
    }
    this.scheduleDiagnostics(entry)
  }

  private scheduleDiagnostics(entry: Entry): void {
    const schedule = this.deps.schedule ?? ((callback, ms) => setTimeout(callback, ms))
    // A timer cleared since (Execute went first, another edit) does nothing, whatever the scheduler.
    const timer: ReturnType<typeof setTimeout> = schedule(() => { if (entry.timer !== timer) return; entry.timer = undefined; this.diagnose(entry) }, dryRunDebounceMs)
    entry.timer = timer
  }

  /** The diagnostics dry run: one in flight per document; an edit while it runs asks for another when it settles. */
  private diagnose(entry: Entry): void {
    if (this.disposed || this.entries.get(entry.id) !== entry || entry.model.isDisposed()) return
    if (entry.running) { entry.again = true; return }
    const text = this.documentSql(entry)
    if (!text) { this.clearMarkers(entry); this.put(entry.id, undefined); return }
    if (text === 'long') { this.tooLong(entry); return }
    this.hold(entry, this.dryRun(entry, text.sql, { line: text.line, column: 1 }))
  }

  /** The GoogleSQL the document's own dry run sends and the line it starts on, `'long'` past what a dry run takes, or undefined
   *  with none. */
  private documentSql(entry: Entry): { readonly sql: string; readonly line: number } | 'long' | undefined {
    const document = this.deps.documents.get(entry.id)
    let sql = '', line = 1
    if (document?.multiMode === 'cross' && document.crossView === 'file') {
      const parsed = this.deps.documents.getCrossEngineScripts?.(entry.id)
      if (parsed?.ok) { sql = parsed.bigquery; line = parsed.bigQueryStartLine }
    } else sql = entry.model.getValue()
    return !sql.trim() ? undefined : sql.length > dryRunLimits.characters ? 'long' : { sql, line }
  }
  private tooLong(entry: Entry): void {
    this.clearMarkers(entry)
    this.put(entry.id, { phase: 'unavailable', message: `Dry runs are limited to ${dryRunLimits.characters.toLocaleString()} characters.` })
  }

  /** Records a dry run as the tab's one in flight (Execute's too), and runs the diagnostics one an edit asked for meanwhile. */
  private hold(entry: Entry, run: Promise<unknown>): void {
    const held: Promise<void> = run.then(() => undefined, () => undefined).finally(() => {
      if (entry.running !== held) return
      entry.running = undefined
      if (this.disposed || this.entries.get(entry.id) !== entry) return
      const again = entry.again && this.deps.settings.get('textEditor.googleSql.dryRunDiagnostics')
      entry.again = false
      if (again) this.diagnose(entry)
      // A stale answer (a value changed meanwhile, then diagnostics went off) leaves "checking" with nothing to end it.
      else if (entry.timer === undefined) this.stopWaiting(entry)
    })
    entry.running = held
  }

  /** Dry-runs `sql` for the tab and records the outcome when it is still current: the estimate, or BigQuery's error marked
   *  at its position (`origin` is where `sql` starts in the document: a selection's start). Resolves with the estimate,
   *  or undefined when there is none. */
  private async dryRun(entry: Entry, sql: string, origin: { readonly line: number; readonly column: number }, lineMap?: readonly LineMapSegment[], prebuiltParams?: Extract<BuiltParametersResult, { readonly ok: true }>,
    kind: EstimateTicket['kind'] | 'rerun' | 'detached' = 'document', signal?: AbortSignal): Promise<BigQueryDryRunResult | undefined> {
    const connection = this.connection(entry.id)
    if (!connection) return undefined
    // The edit debounce can fire after Ctrl+Shift has claimed a statement, even while
    // its inspector is open. Keep the document's markers and chip independent of that ticket.
    const keepPreview = kind === 'detached' || kind === 'document' && entry.ticket?.kind === 'statement'
    if (!keepPreview) this.invalidateHintEvidence(entry.id)
    const slice: BigQueryParameterSliceContext = { startLine: origin.line, startColumn: origin.column, ...lineMap?.length ? { lineMap } : {} }
    const builtParams = prebuiltParams ?? this.deps.parameters?.buildForSql(entry.id, sql, slice, 'observe')
    if (builtParams && !builtParams.ok) {
      this.clearMarkers(entry)
      const unset = builtParams.reason === 'unset'
      this.putDocumentState(entry, {
        phase: 'parameters',
        message: unset ? 'Set the query parameters to estimate.' : builtParams.error,
        ...unset ? { unset: true } : {}
      })
      return undefined
    }
    const paramSig = builtParams?.ok ? builtParams.signature : ''
    const parameters = builtParams?.ok ? builtParams.parameters : undefined
    const revision = entry.revision, version = entry.model.getVersionId(), dataset = this.dataset(entry.id)
    const checking = checkingAfter(this.documentState(entry))
    if (kind !== 'detached') this.putDocumentState(entry, checking)
    let response: ApiResult<BigQueryDryRunResult>
    // Single-server tabs use their tab id as sessionId so temp tables/variables estimate in-session; multi-target tabs use ephemeral sessions.
    const isMulti = !!this.deps.documents.get(entry.id)?.multiMode
    // A Fresh each run tab dry-runs outside the session too: its next run will not see the session's temp tables or SETs.
    const fresh = runsFresh(this.deps.documents.get(entry.id), this.deps.settings.get('queryExecution.bigQuery.queryMode'))
    const startColumn = lineMap?.length && origin.column > 1 ? origin.column : undefined
    const ticket = keepPreview || kind === 'rerun' || entry.revision !== revision || entry.model.getVersionId() !== version
      ? undefined : this.captureHints(entry, kind, sql, origin.line, origin.column, lineMap, builtParams)
    try { response = await this.deps.api.bigQueryDryRun({ connectionId: connection.id, sql, ...dataset ? { dataset } : { noDefaultDataset: true }, ...isMulti || fresh ? {} : { sessionId: entry.id }, ...lineMap?.length ? { lineMap: [...lineMap] } : {}, ...startColumn ? { startColumn } : {}, ...ticket ? { hintEvidence: ticket.request } : {}, ...parameters?.length ? { parameters } : {} }) }
    catch (error) { response = { ok: false, error: error instanceof Error ? error.message : 'The dry run failed.' } as ApiResult<BigQueryDryRunResult> }
    if (kind === 'detached') return response.ok ? costOnly(response.value) : undefined
    const current = !this.disposed && this.entries.get(entry.id) === entry && !entry.model.isDisposed() && entry.revision === revision
    if (!current) {
      // Nothing newer replaced "checking" and no dry run follows (diagnostics are off): no estimate stands.
      if (!this.disposed && entry.timer === undefined && !entry.again) {
        if (entry.previewActive && entry.previewPrior === checking) {
          this.clearMarkers(entry)
          entry.previewPrior = undefined
        } else if (this.getSnapshot().get(entry.id) === checking) {
          this.clearMarkers(entry)
          this.put(entry.id, undefined)
        }
      }
      return response.ok ? costOnly(response.value) : undefined
    }
    if (response.ok) {
      // A prompt may stay open after the editor's evidence was evicted or disabled. It must
      // retain only cost fields, exactly like a prompt opened from the approval cache.
      const estimate = costOnly(response.value)
      entry.estimated = { sql, dataset, paramSig, result: estimate }
      if (!signal?.aborted) this.publishHints(entry, ticket, response.value)
      this.clearMarkers(entry)
      this.putDocumentState(entry, { phase: 'estimate', bytes: response.value.bytesProcessed, ...response.value.incomplete ? { incomplete: response.value.incomplete } : {}, ...response.value.faked ? { faked: true } : {} })
      return estimate
    }
    if (response.code === 'SQL_ERROR') {
      // Backend already mapped [line:column] through lineMap (and startColumn when provided); avoid double-offsetting origin.
      this.mark(entry, response.error, version, lineMap?.length ? { line: 1, column: 1 } : origin)
      this.putDocumentState(entry, { phase: 'refused', message: response.error })
    } else {
      this.clearMarkers(entry)
      this.putDocumentState(entry, { phase: 'unavailable', message: response.error })
    }
    return undefined
  }

  /** The state of the document itself, also while a statement's preview shows. */
  private documentState(entry: Entry): EstimateState | undefined {
    return entry.previewActive ? entry.previewPrior : this.getSnapshot().get(entry.id)
  }

  /** The dry run "checking" waited for will not go out. One in flight still answers, and `hold` asks again as it settles. */
  private stopWaiting(entry: Entry): void {
    if (!entry.running && this.documentState(entry)?.phase === 'checking') this.putDocumentState(entry, undefined)
  }

  private putDocumentState(entry: Entry, state: EstimateState | undefined): void {
    if (entry.previewActive) {
      entry.previewPrior = state
    } else {
      this.put(entry.id, state)
    }
  }

  private mark(entry: Entry, message: string, version: number, origin: { readonly line: number; readonly column: number }): void {
    const model = entry.model, found = errorPosition(message)
    // BigQuery counts from the start of the text it was sent: a selection's first line starts at its column.
    const position = found && { line: origin.line + found.line - 1, column: found.line === 1 ? origin.column + found.column - 1 : found.column }
    const line = position && position.line <= model.getLineCount() ? position.line : origin.line <= model.getLineCount() ? origin.line : 1
    const max = model.getLineMaxColumn(line), column = position && position.line === line ? Math.min(position.column, max) : 1
    // The word at the position, or one character, so the marker shows even where BigQuery points past a token.
    const word = model.getWordAtPosition?.({ lineNumber: line, column })
    const endColumn = word && word.startColumn <= column ? word.endColumn : Math.min(column + 1, max)
    const startColumn = word && word.startColumn <= column ? word.startColumn : column
    this.deps.monaco.editor.setModelMarkers(model, dryRunMarkerOwner, [{
      startLineNumber: line, startColumn, endLineNumber: line, endColumn: Math.max(endColumn, startColumn + (startColumn < max ? 1 : 0)),
      message, severity: this.deps.monaco.MarkerSeverity.Error, source: 'BigQuery dry run', modelVersionId: version
    }])
  }

  /**
   * Before Execute runs `sql` on a BigQuery tab: the estimate (the diagnostics one when it is for the same text and
   * dataset, else a new dry run, which goes first: a pending diagnostics run is dropped), then the prompts. Resolves
   * whether to run.
   */
  private paramSig(tabId: string, sql: string, slice?: BigQueryParameterSliceContext): string | undefined {
    if (!this.deps.parameters) return ''
    const built = this.deps.parameters.buildForSql(tabId, sql, slice)
    return built.ok ? built.signature : undefined
  }

  /** The bytes of the last dry run of exactly `sql` (with the same dataset and parameters), if it is the one held. */
  estimateFor(tabId: string, sql: string, slice?: BigQueryParameterSliceContext, prebuiltParams?: Extract<BuiltParametersResult, { readonly ok: true }>): number | undefined {
    const estimated = this.entries.get(tabId)?.estimated
    if (!estimated || estimated.sql !== sql || estimated.dataset !== this.dataset(tabId)) return undefined
    const sig = prebuiltParams ? prebuiltParams.signature : this.paramSig(tabId, sql, slice)
    if (sig === undefined || (estimated.paramSig ?? '') !== sig) return undefined
    return estimated.result.bytesProcessed
  }

  async beforeExecute(tabId: string, sql: string, origin: { readonly line: number; readonly column: number } = { line: 1, column: 1 }, signal?: AbortSignal, rerunOf?: string, lineMap?: readonly LineMapSegment[], prebuiltParams?: Extract<BuiltParametersResult, { readonly ok: true }>): Promise<boolean> {
    const connection = this.connection(tabId), entry = this.entries.get(tabId)
    if (!connection || !entry) return true
    const approve = (estimate?: BigQueryDryRunResult) => {
      if (signal?.aborted) return false
      // No prompt about a connection the tab no longer has. Execute reports the disconnect.
      if (!estimate || this.entries.get(tabId) !== entry || this.connection(tabId)?.id !== connection.id) return true
      return this.prompts(connection, estimate, entry, signal, rerunOf)
    }
    const captured = prebuiltParams?.proof?.revision ?? prebuiltParams?.bindingRevision
    if (captured !== undefined && captured !== this.deps.parameters?.parameterRevision(tabId)) {
      // Ordinary Execute captured these values before the safety check. Price exactly that payload
      // without retiring the newer binding’s diagnostic, timer or cache, even on cancellation.
      if (sql.length > dryRunLimits.characters) return true
      entry.executed = Symbol()
      const run = this.dryRun(entry, sql, origin, lineMap, prebuiltParams, 'detached', signal)
      if (!entry.running) this.hold(entry, run)
      return approve(await run)
    }
    // Approval cache hits do not prove which occurrence was estimated or its original session epoch.
    this.invalidateHintEvidence(tabId)
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.again = false
    entry.previewSeq = (entry.previewSeq ?? 0) + 1
    entry.previewActive = false
    entry.previewPrior = undefined
    const dataset = this.dataset(tabId)
    const slice: BigQueryParameterSliceContext = { startLine: origin.line, startColumn: origin.column, ...lineMap?.length ? { lineMap } : {} }
    const builtParams = prebuiltParams ?? this.deps.parameters?.buildForSql(tabId, sql, slice, 'observe')
    if (builtParams && !builtParams.ok) {
      this.clearMarkers(entry)
      const unset = builtParams.reason === 'unset'
      this.putDocumentState(entry, {
        phase: 'parameters',
        message: unset ? 'Set the query parameters to estimate.' : builtParams.error,
        ...unset ? { unset: true } : {}
      })
      return false
    }
    const paramSig = builtParams?.ok ? builtParams.signature : ''
    let estimate = entry.estimated && entry.estimated.sql === sql && entry.estimated.dataset === dataset && (entry.estimated.paramSig ?? '') === paramSig
      ? entry.estimated.result
      : entry.previewCached && entry.previewCached.sql === sql && entry.previewCached.dataset === dataset && (entry.previewCached.paramSig ?? '') === paramSig
        ? entry.previewCached.result
        : undefined
    if (estimate && (!entry.estimated || entry.estimated.sql !== sql || entry.estimated.dataset !== dataset || (entry.estimated.paramSig ?? '') !== paramSig)) {
      entry.estimated = { sql, dataset, paramSig, result: estimate }
    }
    if (!estimate) {
      // No dry run follows, so neither "checking" nor an older text's figure stands.
      if (sql.length > dryRunLimits.characters) { this.tooLong(entry); return true }
      entry.revision++
    } else if (this.documentState(entry)?.phase === 'checking') {
      // The dry run it waited for was dropped above, or is of other text: this estimate stands, as a new one for Execute would.
      entry.revision++
      this.clearMarkers(entry)
      this.putDocumentState(entry, { phase: 'estimate', bytes: estimate.bytesProcessed, ...estimate.incomplete ? { incomplete: estimate.incomplete } : {}, ...estimate.faked ? { faked: true } : {} })
    }
    // The revision of the text Execute runs, read before any await: an edit while the dry run is out is newer.
    entry.executed = entry.revision
    if (!estimate) {
      const run = this.dryRun(entry, sql, origin, lineMap, builtParams?.ok ? builtParams : undefined, rerunOf ? 'rerun' : 'execution', signal)
      this.hold(entry, run)
      estimate = await run
    }
    return approve(estimate)
  }

  /** Approval is returned only to the owner of this invocation. No cached boolean, skipped
   * check or background estimate can approve an editor action. */
  async approveStatement(id: string, sql: string, kind: string, fresh: boolean, reuse: boolean,
    signal: AbortSignal, current: () => boolean, lineMap?: readonly LineMapSegment[], built?: StatementEstimateSource) {
    const entry = this.entries.get(id), connection = this.connection(id), dataset = this.dataset(id)
    if (!entry || !connection || !current() || signal.aborted || this.disposed || sql.length > dryRunLimits.hintCharacters ||
      (lineMap?.length ?? 0) > 1 || this.deps.documents.get(id)?.multiMode) return
    if (built?.generated && (lineMap?.length || built.parameters || built.proof)) return
    const parameterRevision = this.deps.parameters?.parameterRevision(id)
    const line = lineMap?.[0]?.sourceStartLine ?? 1, column = lineMap?.[0]?.sourceStartColumn ?? 1
    if (built?.parameters?.length && !estimateSource(entry.model, sql, line, column, lineMap)) return
    if (!estimateBindingsMatch(sql, line, column, built, parameterRevision)) return
    this.invalidateHintEvidence(id)
    // A generated CTE checks different SQL. Preserve the source diagnostics, Ctrl+Shift
    // preview and cost chip. A partial run cannot replace a current error elsewhere in a script.
    const generated = built?.generated
    const prior = generated ? undefined : entry.previewActive ? entry.previewPrior : this.getSnapshot().get(id)
    const diagnostic = prior?.phase === 'refused' || prior?.phase === 'parameters' || prior?.phase === 'unavailable'
    const retire = !generated && (entry.timer !== undefined || entry.again || prior?.phase === 'checking' ||
      diagnostic && entry.model.getValue().trim() === sql.trim())
    const revision = generated ? entry.revision : ++entry.revision
    const execution = generated || !retire && diagnostic ? Symbol() : revision
    entry.executed = execution
    if (!generated) {
      clearTimeout(entry.timer)
      entry.timer = undefined
      entry.again = false
      entry.previewSeq = (entry.previewSeq ?? 0) + 1
      entry.previewActive = false
      entry.previewPrior = undefined
      if (retire) this.clearMarkers(entry)
      this.put(id, retire ? undefined : prior)
    }
    const owned = () => !signal.aborted && !this.disposed && this.entries.get(id) === entry &&
      entry.executed === execution && entry.revision === revision && this.connection(id)?.id === connection.id && this.dataset(id) === dataset &&
      this.deps.parameters?.parameterRevision(id) === parameterRevision && current()
    if (!owned()) return
    const answer = await this.deps.api.bigQueryDryRun({
      connectionId: connection.id, sql, ...dataset ? { dataset } : { noDefaultDataset: true },
      ...fresh ? {} : { sessionId: id }, ...lineMap?.length ? { lineMap: [...lineMap] } : {},
      ...built?.parameters?.length ? { parameters: built.parameters } : {}, hintEvidence: 'execute'
    }).catch(() => undefined)
    if (!owned()) return
    const result = answer?.ok ? answer.value : undefined
    if (!result?.contextEpoch || result.inSession !== reuse || result.faked || result.fallback || result.sessionFallback ||
      result.statementType !== kind.toUpperCase() || result.incomplete === 'script' ||
      !result.bytesPresent && !result.incomplete) {
      this.deps.queries?.notify?.('Varia could not verify the BigQuery estimate. The statement was not run.')
      return
    }
    if (!await this.prompts(connection, result, entry, signal, undefined, id, owned) || !owned()) return
    // Never cache generated SQL or a one-off approval's parameter signature, which contains values.
    if (!built?.generated) entry.estimated = built?.parameters?.length ? undefined : { sql, dataset, paramSig: '', result: costOnly(result) }
    return { epoch: result.contextEpoch, current: owned, ...result.bytesPresent && { bytes: result.bytesProcessed } }
  }

  /** Free dry-run estimate for a resolved statement-at-caret slice while holding Ctrl+Shift (restored on release). */
  previewStatement(tabId: string, sql: string, lineMap?: readonly LineMapSegment[], startColumn?: number, startLine?: number): void {
    this.invalidateHintEvidence(tabId)
    if (this.disposed || !sql.trim() || sql.length > dryRunLimits.characters) return
    const connection = this.connection(tabId), entry = this.entries.get(tabId)
    if (!connection || !entry || !this.deps.settings.get('textEditor.googleSql.dryRunDiagnostics')) return
    const dataset = this.dataset(tabId)
    const slice: BigQueryParameterSliceContext = {
      ...startLine !== undefined ? { startLine } : {},
      ...startColumn !== undefined ? { startColumn } : {},
      ...lineMap?.length ? { lineMap } : {}
    }
    const builtParams = this.deps.parameters?.buildForSql(tabId, sql, slice, 'observe')
    if (builtParams && !builtParams.ok) {
      this.clearStatementPreview(tabId)
      return
    }
    const paramSig = builtParams?.ok ? builtParams.signature : ''
    const parameters = builtParams?.ok ? builtParams.parameters : undefined
    if (!entry.previewActive) {
      entry.previewActive = true
      entry.previewPrior = this.getSnapshot().get(tabId)
    }
    const seq = (entry.previewSeq ?? 0) + 1
    entry.previewSeq = seq
    if (entry.previewCached && entry.previewCached.sql === sql && entry.previewCached.dataset === dataset && (entry.previewCached.paramSig ?? '') === paramSig) {
      const cached = entry.previewCached.result
      this.put(tabId, { phase: 'estimate', bytes: cached.bytesProcessed, ...cached.incomplete ? { incomplete: cached.incomplete } : {}, ...cached.faked ? { faked: true } : {} })
      return
    }
    const isMulti = !!this.deps.documents.get(tabId)?.multiMode
    const fresh = runsFresh(this.deps.documents.get(tabId), this.deps.settings.get('queryExecution.bigQuery.queryMode'))
    const ticket = startLine === undefined || startColumn === undefined
      ? undefined : this.captureHints(entry, 'statement', sql, startLine, startColumn, lineMap, builtParams)
    void this.deps.api.bigQueryDryRun({
      connectionId: connection.id,
      sql,
      ...dataset ? { dataset } : { noDefaultDataset: true },
      ...isMulti || fresh ? {} : { sessionId: tabId },
      ...lineMap?.length ? { lineMap: [...lineMap] } : {},
      ...startColumn && startColumn > 1 ? { startColumn } : {},
      ...ticket ? { hintEvidence: ticket.request } : {},
      ...parameters?.length ? { parameters } : {}
    }).then(response => {
      if (this.disposed || this.entries.get(tabId) !== entry || entry.previewSeq !== seq) return
      if (response.ok) {
        entry.previewCached = { sql, dataset, paramSig, result: costOnly(response.value) }
        this.publishHints(entry, ticket, response.value)
        this.put(tabId, { phase: 'estimate', bytes: response.value.bytesProcessed, ...response.value.incomplete ? { incomplete: response.value.incomplete } : {}, ...response.value.faked ? { faked: true } : {} })
      }
    }).catch(() => {})
  }

  /** Restores the document's prior estimate when Ctrl+Shift preview is released. */
  clearStatementPreview(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    if (entry.ticket?.kind === 'statement' && !entry.previewInspection) this.invalidateHintEvidence(tabId)
    const wasActive = !!entry.previewActive
    entry.previewSeq = (entry.previewSeq ?? 0) + 1
    entry.previewActive = false
    const prior = entry.previewPrior
    entry.previewPrior = undefined
    if (wasActive) {
      this.put(tabId, prior)
    }
  }

  /**
   * Before Script As runs a billed query on a BigQuery connection (CREATE reads INFORMATION_SCHEMA's ddl column): the same
   * prompts as Execute for the CREATE query's estimate. Resolves whether to run, and the cap it runs under.
   */
  async beforeScript(connectionId: string, estimate: BigQueryDryRunResult, signal?: AbortSignal): Promise<{ readonly run: boolean; readonly maximumBytesBilled?: number }> {
    const connection = this.deps.connections.isLive(connectionId) ? this.deps.connections.get(connectionId) : undefined
    if (!connection || !isBigQueryConnection(connection)) return { run: false }
    const run = await this.prompts(connection, estimate, undefined, signal)
    const cap = this.cap(connection)
    return { run, ...cap !== undefined && connection.options.provider === 'bigquery' && connection.options.maximumBytesBilled === undefined ? { maximumBytesBilled: cap } : {} }
  }

  /** Resolves the live BigQuery connection for a remote operation: prefers injected per-result ownership for multi-target tabs. */
  private connectionForRemote(tabId: string, remote: RemoteDryRun): LiveConnection | undefined {
    const mappedId = this.deps.connectionForResult?.(tabId, remote.resultId)
    if (mappedId) {
      if (!this.deps.connections.isLive(mappedId)) return undefined
      const connection = this.deps.connections.get(mappedId)
      return connection && isBigQueryConnection(connection) ? connection : undefined
    }
    // On multi-target tabs with per-result ownership wired, an absent mapping means the result is closed/unowned — never fall back to the first target.
    if (this.deps.documents.get(tabId)?.multiMode && this.deps.connectionForResult) return undefined
    return this.connection(tabId)
  }

  /**
   * Before a sort, filter or value list of a windowed result runs a billed query on tab `tabId`'s connection (docs/bigquery.md,
   * Sort and filter in BigQuery): its dry run (bigquery.dryRun of the remote request, free), then the same prompts as Execute.
   * Resolves the estimate when it may run (its `fallback` says the original query runs again), or undefined when the user
   * declined or the work was given up. A tab off BigQuery or a failed dry run rejects with why.
   */
  async beforeRemote(tabId: string, remote: RemoteDryRun, signal?: AbortSignal): Promise<BigQueryDryRunResult | undefined> {
    const connection = this.connectionForRemote(tabId, remote)
    if (!connection) throw new Error('The tab is no longer connected to BigQuery.')
    const response = await this.deps.api.bigQueryDryRun({ connectionId: connection.id, remote })
    if (!response.ok) throw new RemoteEstimateError(response.error, response.code)
    if (signal?.aborted || this.disposed || this.connectionForRemote(tabId, remote)?.id !== connection.id) return undefined
    return await this.prompts(connection, response.value, this.entries.get(tabId), signal, undefined, tabId) ? response.value : undefined
  }

  /** A results.remoteQuery request's estimate alone, with no prompt (Load sample's dialog shows it as its rows change). */
  async estimateRemote(tabId: string, remote: RemoteDryRun, signal?: AbortSignal): Promise<BigQueryDryRunResult | undefined> {
    const connection = this.connectionForRemote(tabId, remote)
    if (!connection) throw new Error('The tab is no longer connected to BigQuery.')
    const response = await this.deps.api.bigQueryDryRun({ connectionId: connection.id, remote })
    if (!response.ok) throw new RemoteEstimateError(response.error, response.code)
    return signal?.aborted || this.disposed ? undefined : response.value
  }

  /** The prompts for an estimate, in turn (the threshold, then an incomplete estimate's warning); resolves whether to run. */
  private async prompts(connection: LiveConnection, estimate: BigQueryDryRunResult, entry: Entry | undefined, signal?: AbortSignal,
    rerunOf?: string, tabId = entry?.id, owned?: () => boolean): Promise<boolean> {
    // In this tab is offered only for a connection the tab still has (not a result's owner removed from its targets).
    const tab = tabId && this.holds(tabId, connection.id) ? tabId : undefined
    await this.deps.optOut.refresh(connection)
    if (signal?.aborted || this.disposed || owned && !owned()) return false
    const settings = this.deps.settings, threshold = () => gibibytes(this.thresholdGiB(connection)) ?? 0
    // The prompt as things stand: worked out again for a waiting prompt whose turn found it moot (another tab's Don't ask
    // again), so the incomplete-estimate warning it was hiding still asks.
    const current = () => costPrompt(estimate, {
      askAboveThreshold: settings.get('queryExecution.bigQuery.costPrompt') && this.deps.optOut.asks(connection) && !this.skipsInTab(tab, connection.id), thresholdBytes: threshold(),
      warnIncomplete: isIncompleteWarningEnabled(settings) && !entry?.warnedIncomplete
    })
    // Each turn ends in an answer or a prompt found moot by another tab's answer or a settings change, which only the user
    // makes; the bound is a guard, not a limit anyone reaches, and reaching it with a prompt still to ask does not run.
    let prompt = current()
    for (let turns = 0; prompt && turns < 16; turns++) {
      const kind = prompt.kind
      const hideOptOut = !!owned && kind === 'incomplete'
      let applied: Promise<unknown> | undefined
      const answer = await this.deps.ask({
        ...hideOptOut && { hideOptOut: true as const },
        prompt, connection: connection.displayName ?? connection.server, connectionId: connection.id, thresholdBytes: threshold(), ...this.deps.optOut.threshold(connection) ? { ownThreshold: true as const } : {}, prices: settings.get('queryExecution.bigQuery.showCost') !== 'bytes',
        ...this.cap(connection) ? { cap: this.cap(connection) } : {}, ...rerunOf ? { rerunOf } : {}, ...tab ? { tabScope: true as const } : {}, ...tabId ? { tabId } : {}
      }, signal, () => (!owned || owned()) && current()?.kind === kind,
      // Applied as the answer is given, before another tab's waiting prompt is checked: Don't ask again stops it too.
      given => {
        if (hideOptOut || signal?.aborted || !given.dontAskAgain || owned && !owned()) return
        if (kind === 'threshold') {
          if (given.scope === 'tab' && tab) this.dontAskInTab(tab, [connection.id])
          else applied = this.deps.optOut.dontAsk(connection)
          return
        }
        applied = disableIncompleteWarning(settings, () => this.deps.settings.choose('queryExecution.bigQuery.incompleteEstimateWarning', false))
      })
      await applied?.catch(() => {})
      if (signal?.aborted || owned && !owned()) return false
      if (answer.moot) { prompt = current(); continue }
      if (kind === 'incomplete' && answer.run && entry) entry.warnedIncomplete = true
      return answer.run && !this.disposed
    }
    return !prompt && !this.disposed
  }

  /** The cap a job on this connection carries: its own, else Options' (undefined: none). */
  cap(connection: LiveConnection): number | undefined {
    const own = connection.options.provider === 'bigquery' ? connection.options.maximumBytesBilled : undefined
    return own ?? gibibytes(this.deps.settings.get('queryExecution.bigQuery.maximumBytesBilled'))
  }

  /** The threshold in GiB on this connection: its own (Advanced Properties), else Options'. */
  private thresholdGiB(connection: LiveConnection | undefined): number {
    return (connection && this.deps.optOut.threshold(connection)) ?? this.deps.settings.get('queryExecution.bigQuery.costThreshold')
  }
  /** The threshold in GiB the tab's prompt and chip use: its connection's own, else Options'. */
  thresholdFor(tabId: string): number { return this.thresholdGiB(this.connection(tabId)) }

  /** Whether Execute asks above the threshold on this tab: the setting, and not turned off for its connection or, with
   *  `'tab'`, not turned off by Don't ask again in this tab alone. */
  asksAboveThreshold(tabId: string): boolean | 'tab' {
    const connection = this.connection(tabId)
    if (!this.deps.settings.get('queryExecution.bigQuery.costPrompt')) return false
    if (!connection) return true
    if (!this.deps.optOut.asks(connection)) return false
    // The chip's estimate is this target's: whether Execute asks about it (the menu item speaks for the whole tab).
    return this.skipsInTab(tabId, connection.id) ? 'tab' : true
  }

  /** A connect that names the cost-prompt choice or the connection's threshold (Advanced Properties): main saved it, and
   *  the chip and the prompts use it now. */
  connectedWith(options: ProviderConnectionOptions, saved = true): void {
    if (options.provider !== 'bigquery') return
    if (options.costPrompt !== undefined) this.deps.optOut.named(options, options.costPrompt, saved)
    if (options.costThreshold !== undefined) this.deps.optOut.namedThreshold(options, options.costThreshold, saved)
  }
  /** The prompt choice for a connection changed: the chips re-render. */
  optOutChanged(): void {
    if (this.disposed) return
    for (const entry of this.entries.values()) if (entry.evidence) this.hintChanges.emit(entry.id)
    this.publishTabPrompts()
    this.publish(new Map(this.getSnapshot()))
    // Don't ask again turned off in a tab or for a connection: a prompt on screen it made moot closes.
    this.deps.recheck?.()
  }

  /** A run finished: the chip shows what it processed (or keeps the estimate when BigQuery reported no bytes), unless the
   *  text changed while it ran, when the newer estimate or error stands. */
  private finished(tabId: string, bytes: number | undefined): void {
    const entry = this.entries.get(tabId)
    if (!entry || bytes === undefined || entry.executed !== entry.revision) return
    this.put(tabId, { phase: 'ran', bytes })
  }

  /** Text for the editor status bar's issues segment, as SQL Server's analysis shows it. */
  status(id: string): { label: string; detail: string } | undefined {
    const document = this.deps.documents.get(id)
    if (document?.multiMode === 'cross' && document.crossView !== 'file' && document.activePane !== 'secondary') return undefined
    const state = this.getSnapshot().get(id)
    if (!state) return undefined
    if (state.phase === 'checking') return { label: 'Checking with BigQuery', detail: 'A free dry run is checking this query. It sends the query text to Google; nothing runs.' }
    if (state.phase === 'refused') return { label: 'BigQuery: 1 error', detail: 'From a free dry run. Alt+F8 goes to the error.' }
    if (state.phase === 'parameters') return state.unset
      ? { label: 'BigQuery: parameters needed', detail: state.message }
      : { label: 'BigQuery: invalid parameters', detail: state.message }
    if (state.phase === 'unavailable') return { label: 'Dry run unavailable', detail: state.message }
    return { label: 'BigQuery: no issues', detail: 'From a free dry run, which runs nothing and bills nothing.' }
  }

  private put(id: string, state: EstimateState | undefined): void {
    const current = this.getSnapshot()
    if (current.get(id) === state) return
    const next = new Map(current)
    if (state) next.set(id, state)
    else next.delete(id)
    this.publish(next)
  }
  private clearMarkers(entry: Entry): void { if (!entry.model.isDisposed()) this.deps.monaco.editor.setModelMarkers(entry.model, dryRunMarkerOwner, []) }
  private remove(entry: Entry): void {
    this.invalidateHintEvidence(entry.id)
    this.entries.delete(entry.id)
    clearTimeout(entry.timer)
    entry.content.dispose()
    this.clearMarkers(entry)
    this.put(entry.id, undefined)
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.hintChanges.dispose()
    this.subscriptions.forEach(unsubscribe => unsubscribe())
    for (const entry of [...this.entries.values()]) this.remove(entry)
    this.multiIncompleteWarned.clear()
    this.tabSkips.clear()
    this.tabStore.dispose()
    this.clearListeners()
  }
}
