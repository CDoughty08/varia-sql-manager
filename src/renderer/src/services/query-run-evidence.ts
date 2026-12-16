import type { editor } from 'monaco-editor'
import type { EstimatedPlanMode, EstimatedPlanResult } from '../../../shared/estimated-plans'
import { queryHistoryEntryIdPattern } from '../../../shared/query-history'
import type { RetainedPlansService } from '../plans/RetainedPlansService'
import { actualPlans, estimatedPlans, retainedPlan, type QueryRunPlan } from './query-run-plans'
import type { QueryResult, ResultDescriptor } from '../../../shared/contracts'
import { jobIdSchema, jobLocationSchema, jobProjectSchema } from '../../../shared/bigquery/jobs'
import { scanGoogleSql } from '../../../shared/googlesql/lexer'
import { lexSql } from '../../../shared/sql/lexer'
import { validatedRunProof, type QueryRunHints, type QueryRunProof } from '../../../shared/query-hints/run-evidence'
import type { LineMapSegment } from '../../../shared/statement-scope'
import type { EventBus } from '../core/events'
import type { Disposable } from '../core/types'
import { isQueryDocument, runsFresh } from '../documents'
import { HintCacheBudget } from '../languages/HintCacheBudget'
import type { ResultsService, ResultSetEntry } from '../results/ResultsService'
import type { SettingsService } from '../settings/SettingsService'
import type { DocumentService } from './documents'
import type { QueryService, QueryState } from './queries'
import type { ConnectionService } from './connections'

type Model = editor.ITextModel
type Provider = 'sqlserver' | 'bigquery'
export interface QueryRunJob { readonly connectionId: string; readonly project: string; readonly location: string; readonly jobId: string; readonly statement?: string }
export type QueryRunEvidence = RunFacts & (
  | { readonly kind: 'select' | 'dml'; readonly completedAt: number; readonly elapsedMs: number }
  | { readonly kind: 'run' | 'estimate'; readonly completedAt?: never; readonly elapsedMs?: never }
)
interface RunFacts {
  readonly queryId: string
  readonly provider: Provider
  readonly historyId?: string
  readonly plans?: readonly QueryRunPlan[]
  readonly span: { readonly start: number; readonly end: number }
  /** Optional end of the same SELECT including a proved editor terminator, only for schema alignment. */
  readonly schemaEnd?: number
  readonly returnedRows?: number
  readonly retainedRows?: number
  readonly remoteRows?: number
  readonly affectedRows?: number
  readonly truncated: boolean
  readonly columnsTruncated?: true
  readonly cellsTruncated?: true
  readonly grid?: { readonly entryKey: string; readonly generation: number; readonly resultId: number }
  readonly job?: QueryRunJob
  readonly schema?: readonly { readonly name?: string; readonly type?: string; readonly nullable?: boolean }[]
}

interface Dependencies {
  documents: Pick<DocumentService, 'get' | 'getModel' | 'subscribe'>
  connections: Pick<ConnectionService, 'get' | 'isLive' | 'bindingRevision' | 'subscribe'>
  queries: Pick<QueryService, 'getSnapshot' | 'executionVersion' | 'sessionLocation' | 'runEvidence' | 'subscribe'>
  results: Pick<ResultsService, 'getSnapshot' | 'currentEntry' | 'subscribe'>
  events: Pick<EventBus, 'subscribe'>
  settings: Pick<SettingsService, 'get' | 'subscribe'>
  hintOptions(tabId: string): { enabled: boolean; schema: boolean; history?: boolean; historyBatch?: boolean; actual?: boolean; estimated?: boolean }
  retainedPlans?: Pick<RetainedPlansService, 'getSnapshot' | 'subscribe'>
  revealPlan?(snapshot: string, current: () => boolean): boolean
  revealHistory?(entryId: string, current: () => boolean): Promise<boolean>
  hintBudget?: HintCacheBudget
  revealGrid?(tabId: string, entryKey: string, current: () => boolean): boolean
  openJob?(job: QueryRunJob, current: () => boolean): Promise<boolean>
}

interface Origin {
  tabId: string; queryId: string; provider: Provider; connectionId: string; generation: number
  project?: string; location?: string; mode: boolean; database: string; targetId?: string; connectionTarget?: string
  region?: string; backendRevision?: number
  binding: number; model: Model; version: number; execution: number; start: number; length: number
  session?: object; request: QueryRunHints; dispatched?: boolean; omitSchema?: boolean; sessionOnly?: boolean
  estimate?: EstimatedPlanMode; unverifiedSession?: boolean; history?: boolean; historyBatch?: boolean; actual?: boolean
  value?: QueryRunEvidence; handle?: ResultSetEntry['handle']
  stop?: () => void
  edit?: Disposable
}

const count = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0
const maximum = 262_144
const tokenize = (provider: Provider, text: string) => provider === 'bigquery' ? scanGoogleSql(text) : lexSql(text)
const delimiter = (provider: Provider, source: string, at: number) => source[at] === ';' &&
  tokenize(provider, source).some(t => t.start === at && t.end === at + 1)

/** A selection or provider span may stop just before the statement's semicolon. Prove this once
 * against the unchanged model, without extending the run itself or scanning SQL on every paint. */
function schemaTerminator(o: Origin, end: number) {
  if (end >= o.model.getValueLength()) return
  const source = o.model.getValue()
  const gap = /^[ \t\r\n]*;/.exec(source.slice(end))
  if (!gap || source.slice(o.start, end).trimEnd().endsWith(';')) return
  const at = end + gap[0].length - 1
  if (delimiter(o.provider, source, at)) return at + 1
}

function sourceOffset(model: Model, sql: string, line: number, column: number, map?: readonly LineMapSegment[]) {
  if (!sql.length || model.getValueLength() > maximum || line < 1 || line > model.getLineCount()
    || column < 1 || column > model.getLineMaxColumn(line)) return
  if (map?.length && (map.length !== 1 || map[0].effectiveStartLine !== 1 || map[0].sourceStartLine !== line
    || (map[0].sourceStartColumn ?? 1) !== column || map[0].lineCount !== sql.split(/\r\n|\n|\r/).length)) return
  const start = model.getOffsetAt({ lineNumber: line, column })
  const source = model.getValue()
  if (source.startsWith(sql, start)) return { source, start }
}

/** Keep display evidence restricted to exact slices preceded only by whitespace or complete SELECTs.
 * A guarded action can prove its own session without making an earlier write eligible for observation. */
function observable(provider: Provider, source: string, sql: string, start: number) {
  const prefix = source.slice(0, start), suffix = source.slice(start + sql.length).trimStart()
  if (prefix.trim()) {
    let first = true
    for (const token of tokenize(provider, prefix)) {
      const word = prefix.slice(token.start, token.end)
      if (!word.trim()) continue
      if (word === ';') { first = true; continue }
      if (first && (token.kind !== 'word' || word.toUpperCase() !== 'SELECT')) return
      first = false
      if (token.kind === 'word' && /^(?:SET|DECLARE|USE|GO|INTO|EXEC(?:UTE)?|BEGIN|END|CALL|CREATE|DROP|INSERT|UPDATE|DELETE|MERGE|ALTER)$/i.test(word)) return
      if (/^(?:variable|temp|parameter|systemVariable|special|sqlcmd|lineComment|comment|blockComment)$/.test(token.kind)) return
    }
    if (!first) return
  }
  if (suffix) {
    // The selection may end just before the delimiter, including inside a line comment.
    // Only a standalone semicolon in the original source separates two statements.
    const boundary = suffix[0] === ';' ? source.length - suffix.length : start + sql.trimEnd().length - 1
    if (!delimiter(provider, source, boundary)) return
  }
  return true
}

const activeSession = (state: QueryState | undefined, provider: Provider) => provider === 'bigquery' ? state?.bigQuerySession : state?.session
function knownSession(state: QueryState | undefined) {
  const info = state?.bigQuerySession?.info
  return !state?.resettingBigQuery && !state?.transaction?.actionInFlight
    && (!info || (!info.defaultProjectSet && !info.defaultProject && !info.defaultDataset && !info.tempTableCount
      && !info.tempTables.length && info.transaction === 'none'))
}

function boundGrid(summary: QueryResult, proof: QueryRunProof, generation: number): ResultDescriptor | undefined {
  if (proof.kind !== 'select' || !proof.resultId || summary.discardedResultSets !== 0 || summary.resultSets.length !== 1) return
  const set = summary.resultSets[0]
  return set.resultId === proof.resultId && set.generation === generation && set.kind === 'rows' && set.state === 'complete'
    && set.index === 0 && set.batchNumber === 1 && set.iteration === 1 && set.incomplete === false && set.columns.length ? set : undefined
}

/** At most one exact run per model. The only text retained is validated metadata, never SQL, messages or parameter values. */
export class QueryRunEvidenceService implements Disposable {
  private readonly captures = new Map<string, Origin>()
  private readonly epochs = new WeakMap<object, string>()
  private readonly listeners = new Set<(tabId: string) => void>()
  private readonly stops: (() => void)[]
  private readonly budget: HintCacheBudget

  constructor(private readonly deps: Dependencies) {
    this.budget = deps.hintBudget ?? new HintCacheBudget()
    deps.queries.runEvidence = this
    const reconcile = () => {
      for (const id of this.captures.keys()) this.optionsChanged(id)
    }
    const event = deps.events.subscribe(e => { if (e.type === 'session.ended') this.invalidate(e.tabId) })
    this.stops = [deps.documents, deps.connections, deps.settings, deps.queries].map(service => service.subscribe(reconcile))
    if (deps.retainedPlans) this.stops.push(deps.retainedPlans.subscribe(reconcile))
    this.stops.push(() => event.dispose(), deps.results.subscribe(() => {
      for (const o of this.captures.values()) if (o.value?.grid && !this.gridLive(o)) this.releaseGrid(o)
    }))
  }

  subscribe(listener: (tabId: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(id: string) { for (const f of this.listeners) f(id) }

  optionsChanged(id: string) {
    const o = this.captures.get(id)
    if (!o) return
    if (!this.matches(o)) return this.invalidate(id)
    const options = this.deps.hintOptions(id)
    if (o.history && !options.history) this.dropHistory(o)
    if (!options.historyBatch) {
      o.historyBatch = false
      if (o.value?.kind === 'run' && o.history) this.dropHistory(o)
    }
    if (!options.actual) o.actual = false
    if (o.value?.plans) {
      const entries = this.deps.retainedPlans?.getSnapshot().entries ?? []
      const kept = o.value.plans.filter(plan => options[plan.kind] && retainedPlan(entries, o, plan))
      if (kept.length !== o.value.plans.length) {
        if (!kept.length && (o.estimate || o.value.kind === 'run' && !o.history)) return this.invalidate(id)
        const { plans: _plans, ...rest } = o.value
        o.value = kept.length ? { ...rest, plans: kept } : rest
        this.budget.shrink(o, o.value)
        this.emit(id)
      }
    }
    if (!options.schema && o.request.schema) {
      o.omitSchema = true
      if (!o.dispatched) o.request = { ...o.request, schema: false }
      if (o.value?.schema) {
        o.value = this.withoutSchema(o, o.value)
        this.emit(id)
      }
    }
    if (o.value?.grid && !this.gridLive(o)) this.releaseGrid(o)
  }

  private dropHistory(o: Origin) {
    o.history = false
    if (o.value?.kind === 'run' && !o.value.plans?.length) return this.invalidate(o.tabId)
    if (!o.value?.historyId) return
    const { historyId: _id, ...rest } = o.value
    o.value = rest
    this.budget.shrink(o, rest)
    this.emit(o.tabId)
  }

  releaseHistory(removed?: string | ReadonlySet<string>) {
    for (const o of this.captures.values()) {
      const id = o.value?.historyId
      if (!removed || id && (typeof removed === 'string' ? removed === id : removed.has(id))) this.dropHistory(o)
    }
  }

  /** The recording service invokes this only after the main process has actually stored an entry.
   * Neither the dispatch ID nor the callback is ever passed to the persisted history API. */
  historyReceipt(id: string, queryId: string) {
    const o = this.captures.get(id)
    if (!o?.history || o.queryId !== queryId || !o.value || !this.matches(o)) return
    return (entryId: string) => {
      if (!queryHistoryEntryIdPattern.test(entryId) || this.captures.get(id) !== o || !o.history || !o.value
        || o.value.historyId || !this.matches(o) || !this.deps.hintOptions(id).history) return
      if (this.retain(o, { ...o.value, historyId: entryId })) this.emit(id)
    }
  }

  private retain(o: Origin, value: QueryRunEvidence): boolean {
    // Evicting a peer can synchronously trim this entry or start a new query. Let those
    // listeners see the same value the cache charges and never overwrite their changes.
    const previous = o.value
    o.value = value
    const retained = this.budget.retain(o, value, () => this.invalidate(o.tabId))
    if (this.captures.get(o.tabId) !== o) return false
    if (!retained && previous) {
      // An oversized history receipt leaves the original observation in the cache.
      o.value = previous
      return false
    }
    if (!retained || !this.matches(o)) {
      this.invalidate(o.tabId)
      return false
    }
    return true
  }

  private withoutSchema(o: Origin, value: QueryRunEvidence) {
    const { schema: _schema, schemaEnd: _end, ...summary } = value
    this.budget.shrink(o, summary)
    return summary
  }

  invalidate(id: string) {
    const origin = this.captures.get(id)
    if (!origin) return
    this.captures.delete(id)
    this.budget.release(origin)
    origin.stop?.()
    origin.edit?.dispose()
    if (origin.value) this.emit(id)
  }

  /** Session eligibility is independent of whether the last-run labels are displayed. */
  executionContext(id: string) {
    const { documents, connections, queries, settings } = this.deps
    const doc = documents.get(id), state = queries.getSnapshot()[id]
    if (!doc?.connectionId || !isQueryDocument(doc) || doc.multiMode || !connections.isLive(doc.connectionId) ||
      !knownSession(state) || state?.jobs?.length || state?.running) return
    const provider = doc.provider ?? 'sqlserver'
    const connection = connections.get(doc.connectionId)
    if (!connection || connection.id !== doc.connectionId || (doc.targetId && doc.targetId !== connection.targetId) ||
      (connection.providerId ?? 'sqlserver') !== provider ||
      (provider === 'sqlserver' ? !doc.database : doc.database && !/^\w{1,1024}$/.test(doc.database))) return
    const session = activeSession(state, provider)
    const fresh = provider === 'bigquery' && runsFresh(doc, settings.get('queryExecution.bigQuery.queryMode'))
    const epoch = session && this.epochs.get(session)
    if (session && (session.connectionId !== connection.id || !epoch || fresh)) return
    const request: QueryRunHints = epoch ? { session: 'reuse', schema: false, contextEpoch: epoch }
      : { session: fresh ? 'fresh' : 'initial', schema: false }
    const revision = connections.bindingRevision(connection)
    const { generation, bindingRevision, targetId, environment } = connection
    const current = () => {
      const now = queries.getSnapshot()[id], selected = documents.get(id), live = connections.get(connection.id)
      return !!selected && isQueryDocument(selected) && !selected.multiMode && (selected.provider ?? 'sqlserver') === provider && selected.database === doc.database &&
        selected.connectionId === connection.id && selected.targetId === doc.targetId && !!selected.readOnlyLock === !!doc.readOnlyLock &&
        !!live && live.id === selected.connectionId && live.generation === generation && live.bindingRevision === bindingRevision && live.targetId === targetId &&
        live.environment === environment && (live.providerId ?? 'sqlserver') === provider && connections.isLive(connection.id) &&
        connections.bindingRevision(connection) === revision && knownSession(now) && !now?.jobs?.length &&
        activeSession(now, provider) === session && (!session || session.connectionId === live.id && this.epochs.get(session) === epoch) &&
        (provider !== 'bigquery' || runsFresh(selected, settings.get('queryExecution.bigQuery.queryMode')) === fresh)
    }
    return { current, request }
  }

  capture(tabId: string, queryId: string, sql: string, line: number, column: number, map?: readonly LineMapSegment[],
    { guarded, estimate }: { guarded?: QueryRunHints; estimate?: EstimatedPlanMode } = {}) {
    this.invalidate(tabId)
    const { documents, connections, queries, settings } = this.deps
    const options = this.deps.hintOptions(tabId)
    const doc = documents.get(tabId), model = documents.getModel(tabId)
    if (!doc?.connectionId || !model || model.isDisposed() || !isQueryDocument(doc) || doc.multiMode || !connections.isLive(doc.connectionId)) return
    if (estimate ? !options.estimated : !guarded && !options.enabled && !(options.actual && doc.includeActualPlan)) return
    const connection = connections.get(doc.connectionId), provider = doc.provider ?? 'sqlserver'
    if (!connection || connection.id !== doc.connectionId || (doc.targetId && doc.targetId !== connection.targetId)
      || (connection.providerId ?? 'sqlserver') !== provider) return
    const big = provider === 'bigquery'
    const project = 'project' in connection.options ? connection.options.project : undefined
    if (big && (!project || (doc.database && !/^\w{1,1024}$/.test(doc.database)))) return
    const state = queries.getSnapshot()[tabId], session = activeSession(state, provider)
    const mode = big && runsFresh(doc, settings.get('queryExecution.bigQuery.queryMode'))
    if (!knownSession(state) || state?.jobs?.length || (session && (mode || session.connectionId !== connection.id))) return
    const epoch = session && this.epochs.get(session)
    const actual = !estimate && !big && options.actual && !!doc.includeActualPlan
    if (estimate && big || (session && !epoch && (guarded || !estimate && !options.historyBatch && !actual))) return
    const offset = sourceOffset(model, sql, line, column, map)
    if (!offset) return
    const { start, source } = offset
    const sessionOnly = !observable(provider, source, sql, start) || !estimate && !options.enabled && !actual
    if (sessionOnly && (!guarded || mode)) return
    const schema = !estimate && !sessionOnly && options.schema
    const request: QueryRunHints = epoch ? { session: 'reuse', schema, contextEpoch: epoch }
      : { session: mode ? 'fresh' : 'initial', schema }
    if (guarded && (guarded.session !== request.session || guarded.session === 'reuse' && guarded.contextEpoch !== epoch)) return
    const origin: Origin = {
      tabId, queryId, model, start, sessionOnly, length: sql.length, version: model.getVersionId(), execution: queries.executionVersion(tabId),
      estimate, unverifiedSession: !!session && !epoch, history: !sessionOnly && !estimate && options.history, historyBatch: options.historyBatch,
      actual: !sessionOnly && actual,
      provider, connectionId: connection.id, project, mode, database: doc.database, targetId: doc.targetId,
      binding: connections.bindingRevision(connection), connectionTarget: connection.targetId, generation: connection.generation,
      backendRevision: connection.bindingRevision, region: 'project' in connection.options ? connection.options.location : undefined,
      location: big && session ? queries.sessionLocation(tabId) : undefined, session, request
    }
    this.captures.set(tabId, origin)
    // Once a tab is dirty, edits need not publish a document snapshot. Release its evidence
    // and handle listener immediately, including when the editor is parked.
    origin.edit = model.onDidChangeContent(() => {
      if (this.captures.get(tabId) === origin) this.invalidate(tabId)
    })
  }

  private matches(o: Origin) {
    const { queries, settings, connections, documents } = this.deps
    const { tabId: id, model, connectionId, provider } = o
    const doc = documents.get(id), connection = connections.get(connectionId), state = queries.getSnapshot()[id]
    const options = this.deps.hintOptions(id)
    if (!doc || !isQueryDocument(doc) || doc.multiMode || !connection || !connections.isLive(connectionId) || doc.connectionId !== connectionId
      || doc.targetId !== o.targetId || connection.targetId !== o.connectionTarget || connections.bindingRevision(connection) !== o.binding
      || connection.id !== connectionId || connection.bindingRevision !== o.backendRevision || connection.generation !== o.generation
      || doc.database !== o.database || (doc.provider ?? 'sqlserver') !== provider
      || (connection.providerId ?? 'sqlserver') !== provider || model.isDisposed() || documents.getModel(id) !== model
      || model.getVersionId() !== o.version || queries.executionVersion(id) !== o.execution || !knownSession(state)
      || (o.estimate ? !options.estimated : !o.sessionOnly && !options.enabled && !(o.actual && options.actual))) return false
    if (provider === 'bigquery' && (runsFresh(doc, settings.get('queryExecution.bigQuery.queryMode')) !== o.mode
      || !('project' in connection.options) || connection.options.project !== o.project
      || connection.options.location !== o.region
      || (o.location !== undefined && queries.sessionLocation(id) !== o.location))) return false
    if (state?.running && (state.running.queryId !== o.queryId || state.running.connectionId !== connectionId || o.value)) return false
    if (state?.running || o.dispatched) {
      // An estimate leaves the previous execution and its provenance intact.
      if (o.estimate) {
        const estimate = state?.estimated
        if (estimate?.requestId !== o.queryId || estimate.connectionId !== connectionId || estimate.mode !== o.estimate) return false
      } else {
        const provenance = state?.provenance
        if (provenance?.queryId !== o.queryId || provenance.connectionId !== connectionId || provenance.generation !== o.generation
          || provenance.targetId !== o.connectionTarget || provenance.database !== o.database) return false
      }
    }
    const session = activeSession(state, provider)
    return (!session || session.connectionId === connectionId) && ((!o.value && o.dispatched) || session === o.session)
  }

  dispatch(id: string, queryId: string, fresh: boolean) {
    const o = this.captures.get(id), state = this.deps.queries.getSnapshot()[id]
    if (!o || queryId !== o.queryId || o.dispatched || state?.running?.queryId !== queryId || o.mode !== fresh || !this.matches(o)) return
    o.dispatched = true
    return o.unverifiedSession ? undefined : o.request
  }

  dispatchEstimate(id: string, requestId: string) {
    const o = this.captures.get(id), running = this.deps.queries.getSnapshot()[id]?.running
    if (!o?.estimate || o.queryId !== requestId || o.dispatched || running?.queryId !== requestId || running.kind !== 'estimate'
      || running.estimateMode !== o.estimate || !this.matches(o) || !this.deps.hintOptions(id).estimated) return false
    o.dispatched = true
    return true
  }

  completeEstimate(id: string, requestId: string, result?: EstimatedPlanResult) {
    const o = this.captures.get(id)
    if (!o || o.queryId !== requestId || !o.estimate || o.value) return
    const state = this.deps.queries.getSnapshot()[id], scope = result?.scope
    if (!result || !scope || scope.requestId !== requestId || !o.dispatched || !this.matches(o) || state?.running
      || state?.estimated?.requestId !== requestId || state.estimated.connectionId !== o.connectionId || state.estimated.mode !== o.estimate
      || result.database !== o.database || !count(scope.start) || !count(scope.end) || scope.start >= scope.end || scope.end > o.length
      || scope.wholeRun && (scope.start !== 0 || scope.end !== o.length)) return this.invalidate(id)
    if (o.estimate === 'session') {
      if (!result.session || result.session.spid !== state.session?.spid || state.session.connectionId !== o.connectionId
        || (o.session && !o.unverifiedSession && o.session !== state.session)
        || (o.session && 'spid' in o.session && o.session.spid !== result.session.spid)) return this.invalidate(id)
      o.session = state.session
    } else if (result.session || state.session !== o.session) return this.invalidate(id)
    const plans = estimatedPlans(this.deps.retainedPlans?.getSnapshot().entries ?? [], o, result)
    if (!plans.length) return this.invalidate(id)
    const value: QueryRunEvidence = { queryId: requestId, kind: 'estimate', provider: 'sqlserver', truncated: false, plans,
      span: { start: o.start + scope.start, end: o.start + scope.end } }
    if (this.retain(o, value)) this.emit(id)
  }

  /** Carry forward only the opaque session proof. Generated SQL has no source statement to annotate. */
  completePreview(id: string, queryId: string, request: QueryRunHints, length: number, summary?: QueryResult, raw?: QueryRunProof) {
    if (request.session === 'fresh' || request.schema) return
    const state = this.deps.queries.getSnapshot()[id], provenance = state?.provenance
    const doc = this.deps.documents.get(id)
    const proof = raw && validatedRunProof(raw, { queryId, length, runHints: request, provider: doc?.provider ?? 'sqlserver' })
    if (!provenance?.ctePreview || provenance.queryId !== queryId || state.running || state.transaction || !knownSession(state) ||
      proof?.kind !== 'select' || proof.start !== 0 || proof.end !== length || !summary || summary.status !== 'completed' || summary.error ||
      summary.completedBatches !== 1 || summary.totalBatches !== 1 || summary.database !== provenance.database || state.summary !== summary) return
    const { connectionId } = provenance
    const live = this.deps.connections.get(connectionId)
    if (!doc || doc.connectionId !== connectionId || doc.database !== provenance.database || doc.multiMode ||
      (doc.targetId && doc.targetId !== provenance.targetId) || !live || live.id !== connectionId || !this.deps.connections.isLive(connectionId) ||
      live.generation !== provenance.generation || live.targetId !== provenance.targetId ||
      (live.providerId ?? 'sqlserver') !== (doc.provider ?? 'sqlserver')) return
    if (doc.provider !== 'bigquery') {
      if (state.session?.connectionId === connectionId && summary.spid && state.session.spid === summary.spid &&
        !proof.jobVerified && !summary.job && !summary.bigQuerySession) this.epochs.set(state.session, proof.contextEpoch)
      return
    }
    const job = summary.job
    if (proof.jobVerified && state.bigQuerySession?.connectionId === connectionId && summary.bigQuerySession === state.bigQuerySession.info &&
      job?.statementType === 'SELECT' && !job.parentJobId && !job.childTables?.length && !job.useLegacySql && job.session !== false &&
      'project' in live.options && job.project === live.options.project && job.location === this.deps.queries.sessionLocation(id) &&
      jobLocationSchema.safeParse(job.location).success && jobIdSchema.safeParse(job.jobId).success)
      this.epochs.set(state.bigQuerySession, proof.contextEpoch)
  }

  complete(id: string, queryId: string, summary?: QueryResult, raw?: QueryRunProof) {
    const o = this.captures.get(id)
    if (!o || queryId !== o.queryId || o.value) return
    const proof = !o.unverifiedSession && raw
      ? validatedRunProof(raw, { queryId, length: o.length, runHints: o.request, provider: o.provider }) : undefined
    const { queries, results } = this.deps
    const state = queries.getSnapshot()[id]
    if (!proof && !o.historyBatch) o.history = false
    if ((!proof && !o.history && !o.actual) || o.estimate || !o.dispatched || !this.matches(o) || !summary || summary.status !== 'completed' || summary.error
      || summary.completedBatches !== summary.totalBatches || summary.totalBatches < 1 || proof && summary.totalBatches !== 1 || summary.database !== o.database
      || state?.provenance?.queryId !== queryId || state.running || !count(summary.elapsedMs)
      || !count(Date.parse(summary.completedAt))) return this.invalidate(id)

    const session = activeSession(state, o.provider)
    const job = summary.job
    const big = o.provider === 'bigquery'
    if (big) {
      if (job?.project !== o.project || !job || !jobIdSchema.safeParse(job.jobId).success || !jobProjectSchema.safeParse(job.project).success
        || job.parentJobId || job.useLegacySql || (job.session !== undefined && job.session === o.mode)
        || proof && (job.childTables?.length || (proof.kind === 'select' ? job.statementType !== 'SELECT'
          : !['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(job.statementType ?? '')))
        || (o.mode ? session || summary.bigQuerySession : !summary.bigQuerySession || state.bigQuerySession?.info !== summary.bigQuerySession)
        || (!o.session && o.region && job.location && job.location.toUpperCase() !== o.region.toUpperCase())
        || (o.location && job.location !== o.location)) return this.invalidate(id)
      o.location = queries.sessionLocation(id)
    } else if (job || !summary.spid || !session || summary.spid !== state.session?.spid
      || (o.session && 'spid' in o.session && o.session.spid !== summary.spid)) return this.invalidate(id)
    o.session = session
    const plans = o.actual ? actualPlans(this.deps.retainedPlans?.getSnapshot().entries ?? [], o, summary, proof?.kind === 'select') : []
    if (!proof) {
      if (!o.history && !plans.length) return this.invalidate(id)
      const value: QueryRunEvidence = { queryId, provider: o.provider, kind: 'run', span: { start: o.start, end: o.start + o.length },
        truncated: false, ...plans.length ? { plans } : {} }
      if (this.retain(o, value)) this.emit(id)
      return
    }
    if (session) this.epochs.set(session, proof.contextEpoch)
    if (o.sessionOnly) return this.invalidate(id)

    const set = boundGrid(summary, proof, o.generation)
    const result = results.getSnapshot()[id]
    const entry = set && result?.queryId === queryId
      ? result.sets.find(item => item.descriptor.resultId === set.resultId && item.descriptor.generation === o.generation)
      : undefined
    const grid = entry && set && entry.handle.getSnapshot().state === 'complete'
      ? { entryKey: entry.key, resultId: set.resultId, generation: o.generation } : undefined
    // Both BigQuery readers count unrequested pages towards rowsRead when a limit stops the read.
    // A windowed result has no local rows. Neither path can prove a remote total from rowsRead alone.
    const local = set && set.residence !== 'remote'
    const total = big && set && proof.totalVerified && count(set.rowsTotal) && set.rowsTotal === set.rowsRead
      && set.rowsTotal >= set.rowsStored && set.rowsTotal >= set.rowsAvailable ? set.rowsTotal : undefined
    const value: QueryRunEvidence = {
      queryId, provider: o.provider, kind: proof.kind, span: { start: o.start + proof.start, end: o.start + proof.end },
      completedAt: Date.parse(summary.completedAt), elapsedMs: summary.elapsedMs,
      truncated: !!set && (!!set.truncated || set.truncatedCells > 0 || !!proof.columnsTruncated),
      ...set && proof.columnsTruncated ? { columnsTruncated: true as const } : {},
      ...set && set.truncatedCells > 0 ? { cellsTruncated: true as const } : {},
      ...grid ? { grid } : {},
      ...plans.length ? { plans } : {},
      ...big && job && proof.jobVerified && job.location && jobLocationSchema.safeParse(job.location).success
        ? { job: { connectionId: o.connectionId, project: job.project, location: job.location, jobId: job.jobId, statement: job.statementType } } : {},
      ...local && count(set.rowsRead) && (!big || !set.truncated && set.rowsRead === set.rowsStored) ? { returnedRows: set.rowsRead } : {},
      ...local && count(set.rowsStored) ? { retainedRows: set.rowsStored } : {},
      ...total !== undefined ? { remoteRows: total } : {},
      ...proof.kind === 'dml' && count(summary.recordsAffected) ? { affectedRows: summary.recordsAffected } : {},
      ...!o.omitSchema && set && proof.schema?.length === set.columns.length
        ? { schema: proof.schema.map(({ ordinal: _ordinal, ...facets }) => facets), schemaEnd: schemaTerminator(o, o.start + proof.end) } : {}
    }
    if (grid && entry) o.handle = entry.handle
    if (!this.retain(o, value)) return
    if (grid && entry) {
      if (!this.gridLive(o)) return this.releaseGrid(o)
      o.stop = entry.handle.subscribe(() => { if (o.value?.grid && !this.gridLive(o)) this.releaseGrid(o) })
    }
    this.emit(id)
  }

  private gridLive(o: Origin) {
    const grid = o.value?.grid
    if (!grid || !o.handle || this.deps.results.getSnapshot()[o.tabId]?.queryId !== o.queryId) return false
    const entry = this.deps.results.currentEntry(o.tabId, grid.entryKey)
    return entry?.handle === o.handle && entry.descriptor.resultId === grid.resultId
      && entry.descriptor.generation === grid.generation && entry.handle.getSnapshot().state === 'complete'
  }

  private releaseGrid(o: Origin) {
    if (!o.value?.grid || this.captures.get(o.tabId) !== o) return
    const { grid: _grid, ...summary } = o.value
    o.value = summary
    this.budget.shrink(o, summary)
    o.stop?.()
    o.stop = o.handle = undefined
    this.emit(o.tabId)
  }

  evidence(id: string, model: Model): QueryRunEvidence | undefined {
    const o = this.captures.get(id)
    if (!o?.value || model !== o.model || !this.matches(o)) return
    this.budget.touch(o)
    if (o.value.grid && !this.gridLive(o)) this.releaseGrid(o)
    return o.value
  }

  async openGrid(id: string, queryId: string, allowed: () => boolean = () => true): Promise<boolean> {
    const o = this.captures.get(id)
    const grid = o?.value?.grid
    if (!o || !grid || !this.deps.revealGrid) return false
    const current = () => allowed() && this.current(id, queryId) && this.captures.get(id) === o && o.value?.grid === grid &&
      (!o.value.truncated || this.deps.settings.get('textEditor.queryHints.viewResults.truncated')) && this.gridLive(o)
    return current() && this.deps.revealGrid(id, grid.entryKey, current) && current()
  }

  async openJob(id: string, queryId: string, allowed: () => boolean = () => true): Promise<boolean> {
    const o = this.captures.get(id)
    const job = o?.value?.job
    if (!job || !this.deps.openJob) return false
    const current = () => allowed() && this.current(id, queryId) && this.captures.get(id)?.value?.job === job
    return current() && await this.deps.openJob(job, current) && current()
  }

  async openHistory(id: string, queryId: string, allowed: () => boolean): Promise<boolean> {
    const o = this.captures.get(id), entryId = o?.value?.historyId
    if (!o || !entryId || !this.deps.revealHistory) return false
    const current = () => allowed() && this.current(id, queryId) && this.captures.get(id) === o && o.value?.historyId === entryId
      && !!this.deps.hintOptions(id).history && (o.value.kind !== 'run' || !!this.deps.hintOptions(id).historyBatch)
    return current() && await this.deps.revealHistory(entryId, current) && current()
  }

  openPlan(id: string, queryId: string, snapshot: string, allowed: () => boolean): boolean {
    const o = this.captures.get(id), plan = o?.value?.plans?.find(item => item.id === snapshot)
    if (!o || !plan || !this.deps.revealPlan) return false
    const current = () => allowed() && this.current(id, queryId) && this.captures.get(id) === o && !!o.value?.plans?.includes(plan)
      && !!this.deps.hintOptions(id)[plan.kind] && retainedPlan(this.deps.retainedPlans?.getSnapshot().entries ?? [], o, plan)
    return current() && this.deps.revealPlan(snapshot, current) && current()
  }

  current(id: string, queryId: string): boolean {
    const o = this.captures.get(id)
    return !!o && o.queryId === queryId && this.evidence(id, o.model) !== undefined
  }

  dispose() {
    if (this.deps.queries.runEvidence === this) this.deps.queries.runEvidence = undefined
    for (const stop of this.stops) stop()
    this.listeners.clear()
    for (const id of this.captures.keys()) this.invalidate(id)
  }
}
