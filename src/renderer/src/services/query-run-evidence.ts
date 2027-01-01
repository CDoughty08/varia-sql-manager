import type { editor } from 'monaco-editor'
import type { EstimatedPlanMode, EstimatedPlanResult } from '../../../shared/estimated-plans'
import { queryHistoryEntryIdPattern } from '../../../shared/query-history'
import type { RetainedPlansService } from '../plans/RetainedPlansService'
import { actualPlans, estimatedPlans, retainedPlan, type QueryRunPlan } from './query-run-plans'
import type { QueryResult, ResultDescriptor } from '../../../shared/contracts'
import { planStatements, type PlanStatement } from '../../../shared/bigquery/plan'
import { jobIdSchema, jobLocationSchema, jobProjectSchema } from '../../../shared/bigquery/jobs'
import { scanGoogleSql } from '../../../shared/googlesql/lexer'
import { lexSql } from '../../../shared/sql/lexer'
import { hintBoundary } from '../../../shared/query-hints/facts'
import { validatedRunProof, type QueryRunHints, type QueryRunProof } from '../../../shared/query-hints/run-evidence'
import { maxLineMapSegments, type LineMapSegment } from '../../../shared/statement-scope'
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
export interface QueryRunJob { readonly connectionId: string; readonly project: string; readonly location: string; readonly jobId: string; readonly statement?: string; readonly parentJobId?: string; readonly script?: true }
export type QueryRunEvidence = RunSlice & {
  readonly historyId?: string
  readonly plans?: readonly QueryRunPlan[]
  /** A top-level candidate for a click-only lookup. No stages or promise of availability are retained. */
  readonly planStatement?: PlanStatement
  readonly parts?: readonly RunPart[]
} & (
  | { readonly kind: 'select' | 'dml' | 'batch'; readonly completedAt: number; readonly elapsedMs: number }
  | { readonly kind: 'run' | 'estimate'; readonly completedAt?: never; readonly elapsedMs?: never }
)
export interface RunPart extends RunSlice { readonly kind: 'select'; readonly index: number }
interface RunSlice {
  readonly queryId: string
  readonly provider: Provider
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
  parameterRevision?(id: string): number | undefined
  revealGrid?(tabId: string, entryKey: string, current: () => boolean): boolean
  openJob?(job: QueryRunJob, current: () => boolean): Promise<boolean>
  openJobPlan?(job: QueryRunJob, statement: PlanStatement, current: () => boolean): Promise<boolean>
}

interface Origin {
  parameterRevision?: number
  tabId: string; queryId: string; provider: Provider; connectionId: string; generation: number
  project?: string; location?: string; mode: boolean; database: string; targetId?: string; connectionTarget?: string
  region?: string; backendRevision?: number
  binding: number; model: Model; version: number; execution: number; source: SourceOffsets; length: number
  session?: QueryState['session'] | QueryState['bigQuerySession']; request: QueryRunHints; dispatched?: boolean; omitSchema?: boolean; sessionOnly?: boolean
  estimate?: EstimatedPlanMode; unverifiedSession?: boolean; history?: boolean; historyBatch?: boolean; actual?: boolean
  value?: QueryRunEvidence
  handles: Map<string, { handle: ResultSetEntry['handle']; index: number; batch: number; width: number; stop: () => void }>
  edit?: Disposable
}

const count = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0
const maximum = 262_144
const tokenize = (provider: Provider, text: string) => provider === 'bigquery' ? scanGoogleSql(text) : lexSql(text)
const delimiter = (provider: Provider, source: string, at: number) => source[at] === ';' &&
  tokenize(provider, source).some(t => t.start === at && t.end === at + 1)

/** A selection or provider span may stop just before the statement's semicolon. Prove this once
 * against the unchanged model, without extending the run itself or scanning SQL on every paint. */
function schemaTerminators(provider: Provider, source: string) {
  let offsets: Set<number> | undefined
  return ({ start, end }: RunSlice['span']) => {
    const gap = /^[ \t\r\n]*;/.exec(source.slice(end))
    if (!gap || source.slice(start, end).trimEnd().endsWith(';')) return
    const at = end + gap[0].length - 1
    if (!offsets) {
      offsets = new Set()
      for (const token of tokenize(provider, source))
        if (source[token.start] === ';' && token.end === token.start + 1) offsets.add(token.start)
    }
    if (offsets.has(at)) return at + 1
  }
}

// A changed separator is safe between statements, never inside a string, quoted name or comment.
function sameTokens(provider: Provider, left: string, right: string) {
  if (left === right) return true
  const tokens = (text: string) => tokenize(provider, text).filter(t => t.kind !== 'space' && t.kind !== 'newline' && t.kind !== 'whitespace')
  const source = tokens(left), effective = tokens(right)
  return source.length === effective.length && source.every((t, i) => {
    const other = effective[i]
    return t.kind === other.kind && left.slice(t.start, t.end) === right.slice(other.start, other.end)
  })
}

/** The backend proves result order. Check the mapped token boundaries in one pass before
 * attaching it to the editor. Nested SELECTs, including CTE bodies, never own result grids. */
function resultAnchors(provider: Provider, sql: string, spans: readonly { start: number; end: number }[]) {
  let depth = 0, next = 0, projected = false, previous = ''
  let finalBatchEnded = false
  const reset: string[] = []
  for (const token of tokenize(provider, sql)) {
    if (/^(?:space|newline|whitespace|lineComment|blockComment|comment)$/.test(token.kind)) continue
    const raw = sql.slice(token.start, token.end)
    const word = token.kind === 'word' ? raw.toUpperCase() : raw
    if (spans[next]?.start === token.start) {
      if (depth || (next && !projected) || !(word === 'SELECT' || provider === 'sqlserver' && word === 'WITH')) return false
      next++
      projected = false
    }
    const current = spans[next - 1]
    if (current && token.start >= current.end) {
      // Only terminators and an unrepeated SQL Server batch separator can be between results.
      // After the last SELECT, check any statistics reset against the actual tokens in the editor.
      if (word === 'GO' && next === spans.length) finalBatchEnded = true
      if (provider === 'sqlserver' && next === spans.length && !finalBatchEnded && (word === 'SET' || reset.length)) {
        if (word === 'OFF') {
          if (!/^SET STATISTICS (?:TIME|IO|TIME , IO|IO , TIME)$/.test(reset.join(' '))) return false
          reset.length = 0
        } else if (reset.push(word) > 5) return false
      } else if (word !== ';' && !(provider === 'sqlserver' && (word === 'GO' || previous === 'GO' && /^0*1$/.test(word)))) return false
    } else if (current && token.end > current.end) return false
    else if (word === '(') depth++
    else if (word === ')') { if (--depth < 0) return false }
    else if (!depth && word === 'SELECT' && previous !== '.') {
      if (!current || projected) return false
      projected = true
    }
    previous = word
  }
  return !depth && !reset.length && next === spans.length && projected
}

interface SourceOffsets {
  start: number
  primary: number
  shifts: { effective: number; delta: number }[]
}

function mapped(source: SourceOffsets, effective: number) {
  for (let i = source.shifts.length - 1; i >= 0; i--) {
    const shift = source.shifts[i]
    if (shift.effective <= effective) return effective + shift.delta
  }
  return source.start + effective
}

/** Statement-at-caret can join preambles with a newline, even when they share a line with
 * the SELECT. Validate every submitted line and permit only whitespace between source slices.
 * Retain the few offset corrections, never the editor text or the effective SQL. */
function sourceOffsets(model: Model, provider: Provider, sql: string, line: number, column: number, map?: readonly LineMapSegment[]): SourceOffsets | undefined {
  if (!sql.length || sql.length > maximum || model.getValueLength() > maximum || line < 1 || line > model.getLineCount()
    || column < 1 || column > model.getLineMaxColumn(line)) return
  const primary = model.getOffsetAt({ lineNumber: line, column })
  const source = model.getValue()
  if (!map?.length) return source.startsWith(sql, primary) && observable(provider, source, sql, primary)
    ? { start: primary, primary, shifts: [] } : undefined
  if (map.length > maxLineMapSegments) return
  const shifts: SourceOffsets['shifts'] = []
  const lines = sql.split(/(\r\n|\n|\r)/)
  let effective = 0, n = 0, start = -1, end = 0, delta = 0
  for (const segment of map) {
    if (segment.effectiveStartLine !== n + 1 || segment.lineCount < 1 || segment.sourceStartLine < 1 ||
      segment.sourceStartLine + segment.lineCount - 1 > model.getLineCount()) return
    for (let j = 0; j < segment.lineCount; j++, n++) {
      const row = segment.sourceStartLine + j, col = j === 0 ? segment.sourceStartColumn ?? 1 : 1
      const text = lines[n * 2]
      if (text === undefined || col < 1 || col + text.length > model.getLineMaxColumn(row)) return
      const at = model.getOffsetAt({ lineNumber: row, column: col })
      if (at < end || !source.startsWith(text, at)) return
      if (n === 0) start = delta = at
      else {
        const gap = source.slice(end, at)
        if (gap.trim()) return
        // SQL Server can separate same-line statements with horizontal whitespace alone.
        if (j === 0 && !gap.includes('\n') && source[end - 1] !== ';' &&
          !(provider === 'sqlserver' && /^[ \t]+$/.test(gap))) return
        if (at - effective !== delta) {
          if (shifts.length >= maxLineMapSegments) return
          shifts.push({ effective, delta: at - effective })
        }
      }
      end = at + text.length
      effective += text.length + (lines[n * 2 + 1]?.length ?? 0)
    }
  }
  const original = source.slice(start, end)
  if (n * 2 - 1 !== lines.length || primary < start || primary >= end || !sameTokens(provider, original, sql) ||
    !observable(provider, source, original, start)) return
  // Even without individual receipts (e.g. actual plans), a mapped preamble must
  // precede exactly one result statement, anchored at the requested primary.
  if (primary !== start && !resultAnchors(provider, original, [{ start: primary - start, end: original.length }])) return
  return { start, primary, shifts }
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
      if (provider === 'bigquery' && token.kind === 'parameter') continue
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

type Part = NonNullable<QueryRunProof['parts']>[number]
type Grid = NonNullable<RunSlice['grid']>
function matchingParts(summary: QueryResult, proof: QueryRunProof, o: Origin, job?: QueryRunJob) {
  const parts = proof.parts
  if (!parts || parts.length !== summary.resultSets.length || summary.discardedResultSets !== 0 ||
    summary.planSets?.length || summary.planOrder?.length || (o.provider === 'bigquery' && !job)) return
  // The optional destination list can be sparse, but cannot contradict a child receipt.
  const listed = new Set<number>()
  for (const child of summary.job?.childTables ?? []) {
    const part = parts.find(p => p.index + 1 === child.resultIndex)
    if (!part || listed.has(part.index) || child.jobId !== part.jobId ||
      child.location !== undefined && child.location !== job?.location) return
    listed.add(part.index)
  }
  const source = o.model.getValue()
  const offset = o.source.start
  if (!resultAnchors(o.provider, source.slice(offset, mapped(o.source, o.length)), parts.map(p => ({
    start: mapped(o.source, p.start) - offset, end: mapped(o.source, p.end) - offset
  })))) return
  for (const p of parts) {
    const set = summary.resultSets[p.index]
    const start = mapped(o.source, p.start), end = mapped(o.source, p.end)
    if (!set || set.resultId !== p.resultId || set.generation !== o.generation || set.kind !== 'rows' ||
      set.state !== 'complete' || set.incomplete !== false || set.batchNumber !== p.batchNumber ||
      set.index !== p.index || set.iteration !== 1 || set.columns.length !== p.width || set.targetKey || set.rolledBackPreview ||
      start >= end || !hintBoundary(source, start) || !hintBoundary(source, end) || (!!job !== !!p.jobId) || (job && job.jobId === p.jobId)
      || p.schema?.some((column, i) => column.name !== undefined && set.columns[i]?.name !== column.name)) return
  }
  return parts
}

function originalGrid(entry: ResultSetEntry, index: number, batch: number, width: number) {
  const d = entry.descriptor
  return !entry.sample && !entry.capturedPlan && !d.targetKey && !d.rolledBackPreview && d.kind === 'rows' &&
    d.state === 'complete' && !d.incomplete && d.index === index && d.batchNumber === batch && d.iteration === 1 &&
    d.columns.length === width && entry.handle.getSnapshot().state === 'complete'
}

// Ambiguous retained entries can never authorize navigation, even for two identical SELECTs.
function uniqueGrid(sets: readonly ResultSetEntry[], set: ResultDescriptor) {
  const matches = sets.filter(({ descriptor: d }) => d.generation === set.generation && d.resultId === set.resultId)
  const [entry] = matches
  if (matches.length !== 1 || !originalGrid(entry, set.index, set.batchNumber, set.columns.length) ||
    sets.some(other => other !== entry && (other.key === entry.key || other.handle === entry.handle))) return
  return entry
}

function total(parts: readonly RunPart[], key: 'returnedRows' | 'retainedRows' | 'remoteRows') {
  let sum = 0
  for (const part of parts) {
    const n = part[key]
    if (!count(n) || !count(sum + n)) return
    sum += n
  }
  return sum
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
      for (const o of this.captures.values()) this.releaseStaleGrids(o)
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
      if ((o.value?.kind === 'run' || o.value?.kind === 'batch') && o.history) this.dropHistory(o)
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
      if (o.value && (o.value.schema || o.value.parts?.some(p => p.schema))) {
        o.value = this.withoutSchema(o, o.value)
        this.emit(id)
      }
    }
    this.releaseStaleGrids(o)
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
      if ((o.value.kind === 'run' || o.value.kind === 'batch') && !this.deps.hintOptions(id).historyBatch) return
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
    const next = summary.parts
      ? { ...summary, parts: summary.parts.map(({ schema: _fields, schemaEnd: _partEnd, ...part }) => part) } : summary
    this.budget.shrink(o, next)
    return next
  }

  invalidate(id: string) {
    const origin = this.captures.get(id)
    if (!origin) return
    this.captures.delete(id)
    this.budget.release(origin)
    for (const item of origin.handles.values()) item.stop()
    origin.handles.clear()
    origin.edit?.dispose()
    if (origin.value) this.emit(id)
  }

  unverifiedSession(id: string) {
    const { documents, connections, queries } = this.deps
    const doc = documents.get(id), state = queries.getSnapshot()[id]
    const session = state?.session
    return !!session && !state.running && !!doc && isQueryDocument(doc) && !doc.multiMode
      && (doc.provider ?? 'sqlserver') === 'sqlserver' && doc.connectionId === session.connectionId
      && connections.isLive(session.connectionId) && this.deps.hintOptions(id).enabled && !this.epochs.has(session)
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
    const params = provider === 'bigquery' ? this.deps.parameterRevision?.(id) : undefined
    const current = () => {
      const now = queries.getSnapshot()[id], selected = documents.get(id), live = connections.get(connection.id)
      return !!selected && isQueryDocument(selected) && !selected.multiMode && (selected.provider ?? 'sqlserver') === provider && selected.database === doc.database &&
        selected.connectionId === connection.id && selected.targetId === doc.targetId && !!selected.readOnlyLock === !!doc.readOnlyLock &&
        !!live && live.id === selected.connectionId && live.generation === generation && live.bindingRevision === bindingRevision && live.targetId === targetId &&
        live.environment === environment && (live.providerId ?? 'sqlserver') === provider && connections.isLive(connection.id) &&
        connections.bindingRevision(connection) === revision && knownSession(now) && !now?.jobs?.length &&
        activeSession(now, provider) === session && (!session || session.connectionId === live.id && this.epochs.get(session) === epoch) &&
        (provider !== 'bigquery' || params === this.deps.parameterRevision?.(id) &&
          runsFresh(selected, settings.get('queryExecution.bigQuery.queryMode')) === fresh)
    }
    return { current, request }
  }

  capture(tabId: string, queryId: string, sql: string, line: number, column: number, map?: readonly LineMapSegment[],
    { guarded, estimate, parameterRevision }: { guarded?: QueryRunHints; estimate?: EstimatedPlanMode; parameterRevision?: number } = {}) {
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
    const revision = big ? this.deps.parameterRevision?.(tabId) : undefined
    if (parameterRevision !== undefined && parameterRevision !== revision) return
    const project = 'project' in connection.options ? connection.options.project : undefined
    if (big && (!project || (doc.database && !/^\w{1,1024}$/.test(doc.database)))) return
    const state = queries.getSnapshot()[tabId], session = activeSession(state, provider)
    const mode = big && runsFresh(doc, settings.get('queryExecution.bigQuery.queryMode'))
    if (!knownSession(state) || state?.jobs?.length || (session && (mode || session.connectionId !== connection.id))) return
    const epoch = session && this.epochs.get(session)
    const actual = !estimate && !big && options.actual && !!doc.includeActualPlan
    if (estimate && (big || map?.length) || (session && !epoch && (guarded || !estimate && !options.historyBatch && !actual))) return
    // A guarded run owns a single exact source slice. It can advance its
    // session even when a preceding write prevents publishing any result labels.
    const exact = guarded ? sourceOffset(model, sql, line, column, map) : undefined
    if (guarded && !exact) return
    const source = exact ? { start: exact.start, primary: exact.start, shifts: [] }
      : sourceOffsets(model, provider, sql, line, column, map)
    if (!source) return
    const sessionOnly = !!exact && !observable(provider, exact.source, sql, exact.start) || !estimate && !options.enabled && !actual
    if (sessionOnly && (!guarded || mode)) return
    const schema = !estimate && !sessionOnly && options.schema
    const request: QueryRunHints = epoch ? { session: 'reuse', schema, contextEpoch: epoch }
      : { session: mode ? 'fresh' : 'initial', schema }
    if (guarded && (guarded.session !== request.session || guarded.session === 'reuse' && guarded.contextEpoch !== epoch)) return
    const origin: Origin = {
      tabId, queryId, model, source, sessionOnly, length: sql.length, version: model.getVersionId(), execution: queries.executionVersion(tabId),
      estimate, unverifiedSession: !!session && !epoch, history: !sessionOnly && !estimate && options.history, historyBatch: options.historyBatch,
      actual: !sessionOnly && actual, parameterRevision: revision,
      provider, connectionId: connection.id, project, mode, database: doc.database, targetId: doc.targetId,
      binding: connections.bindingRevision(connection), connectionTarget: connection.targetId, generation: connection.generation,
      backendRevision: connection.bindingRevision, region: 'project' in connection.options ? connection.options.location : undefined,
      location: big && session ? queries.sessionLocation(tabId) : undefined, session, request, handles: new Map()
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
    if (provider === 'bigquery' && (o.parameterRevision !== this.deps.parameterRevision?.(id)
      || runsFresh(doc, settings.get('queryExecution.bigQuery.queryMode')) !== o.mode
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
    const start = mapped(o.source, scope.start), end = mapped(o.source, scope.end)
    const source = o.model.getValue()
    if (!hintBoundary(source, start) || !hintBoundary(source, end)) return this.invalidate(id)
    const value: QueryRunEvidence = { queryId: requestId, kind: 'estimate', provider: 'sqlserver', truncated: false, plans,
      span: { start, end } }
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
    if (proof?.kind === 'session') {
      // The backend checked every statement in a failed read-only submission. Keep the verified
      // session for the next execution without publishing any results, timings or links for this one.
      const session = state?.session
      if (o.provider === 'sqlserver' && !o.estimate && o.dispatched && this.matches(o) && summary
        && state?.summary === summary && !state.running && state.provenance?.queryId === queryId
        && (summary.status === 'failed' || summary.status === 'completedWithErrors')
        && summary.error?.code === 'SQL_ERROR' && summary.error.batchNumber > 0 && summary.error.batchNumber <= summary.totalBatches
        && summary.database === o.database && !summary.job && !summary.bigQuerySession
        && summary.spid && session?.spid === summary.spid && session.connectionId === o.connectionId
        && (!o.session || 'spid' in o.session && o.session.spid === summary.spid && o.session.login === session.login))
        this.epochs.set(session, proof.contextEpoch)
      return this.invalidate(id)
    }
    if ((!proof || proof.kind === 'batch') && !o.historyBatch) o.history = false
    if ((!proof && !o.history && !o.actual) || o.estimate || !o.dispatched || !this.matches(o) || !summary || summary.status !== 'completed' || summary.error
      || summary.completedBatches !== summary.totalBatches || summary.totalBatches < 1 || proof && summary.totalBatches !== (proof.batches ?? 1) || summary.database !== o.database
      || state?.provenance?.queryId !== queryId || state.running || !count(summary.elapsedMs)
      || !count(Date.parse(summary.completedAt))) return this.invalidate(id)

    const source = o.model.getValue(), start = mapped(o.source, proof?.start ?? 0), end = mapped(o.source, proof?.end ?? o.length)
    if (start >= end || !hintBoundary(source, start) || !hintBoundary(source, end)) return this.invalidate(id)
    if (o.source.primary !== o.source.start && (proof?.kind !== 'batch' || o.source.primary < start || o.source.primary >= end ||
      proof.parts && !proof.parts.some(part => mapped(o.source, part.start) === o.source.primary))) return this.invalidate(id)
    const session = activeSession(state, o.provider)
    const job = summary.job
    const big = o.provider === 'bigquery'
    if (big) {
      if (job?.project !== o.project || !job || job.parentJobId !== undefined || job.useLegacySql ||
        !jobIdSchema.safeParse(job.jobId).success || !jobProjectSchema.safeParse(job.project).success
        || (job.session !== undefined && job.session === o.mode)
        || proof && (proof.kind === 'batch' ? job.statementType !== 'SCRIPT' || !proof.jobVerified
          : job.childTables?.length || (proof.kind === 'select' ? job.statementType !== 'SELECT'
            : !['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(job.statementType ?? '')))
        || (o.mode ? session || summary.bigQuerySession : !summary.bigQuerySession || state.bigQuerySession?.info !== summary.bigQuerySession)
        || (!o.session && o.region && job.location && job.location.toUpperCase() !== o.region.toUpperCase())
        || (o.location && job.location !== o.location)) return this.invalidate(id)
      o.location = queries.sessionLocation(id)
    } else if (job || proof?.jobVerified || !summary.spid || !session || summary.spid !== state.session?.spid
      || (o.session && 'spid' in o.session && o.session.spid !== summary.spid)) return this.invalidate(id)
    o.session = session
    const plans = o.actual ? actualPlans(this.deps.retainedPlans?.getSnapshot().entries ?? [], o, summary, proof?.kind === 'select') : []
    if (!proof) {
      if (!o.history && !plans.length) return this.invalidate(id)
      o.source.shifts.length = 0
      const value: QueryRunEvidence = { queryId, provider: o.provider, kind: 'run', span: { start, end },
        truncated: false, ...plans.length ? { plans } : {} }
      if (this.retain(o, value)) this.emit(id)
      return
    }
    if (session) this.epochs.set(session, proof.contextEpoch)
    if (o.sessionOnly) return this.invalidate(id)

    const result = results.getSnapshot()[id]
    const identity = { queryId, provider: o.provider }
    const time = { completedAt: Date.parse(summary.completedAt), elapsedMs: summary.elapsedMs }
    const span = ({ start, end }: { start: number; end: number }) => ({ start: mapped(o.source, start), end: mapped(o.source, end) })
    const parent: QueryRunJob | undefined = big && job && proof.jobVerified && job.location && jobLocationSchema.safeParse(job.location).success
      ? { connectionId: o.connectionId, project: job.project, location: job.location, jobId: job.jobId, statement: job.statementType,
          ...proof.kind === 'batch' ? { script: true } : {} } : undefined
    const planStatement = parent && proof.kind !== 'batch' && job && !job.cacheHit
      ? planStatements.find(kind => kind === job.statementType) : undefined
    const retained: ResultSetEntry[] = []
    const schemaEnd = schemaTerminators(o.provider, source)
    const observe = (set: ResultDescriptor | undefined, receipt: Pick<Part, 'start' | 'end' | 'schema' | 'totalVerified'>, columnsTruncated = false) => {
      const { schema, totalVerified } = receipt
      const entry = set && result?.queryId === queryId ? uniqueGrid(result.sets, set) : undefined
      const grid = entry && set ? { entryKey: entry.key, resultId: set.resultId, generation: o.generation } : undefined
      if (grid && entry) retained.push(entry)
      // Capped readers can count unread rows towards rowsRead. A fallback page length can also
      // appear as rowsTotal, so require the original page's report for this exact result.
      const local = set && set.residence !== 'remote'
      const verified = big && set && totalVerified && count(set.rowsTotal) && set.rowsTotal === set.rowsRead
        && set.rowsTotal >= set.rowsStored && set.rowsTotal >= set.rowsAvailable ? set.rowsTotal : undefined
      return {
        truncated: !!set && (!!set.truncated || set.truncatedCells > 0 || columnsTruncated),
        ...set && columnsTruncated ? { columnsTruncated: true as const } : {},
        ...set && set.truncatedCells > 0 ? { cellsTruncated: true as const } : {},
        ...grid ? { grid } : {},
        ...local && count(set.rowsRead) && (!big || !set.truncated && set.rowsRead === set.rowsStored) ? { returnedRows: set.rowsRead } : {},
        ...local && count(set.rowsStored) ? { retainedRows: set.rowsStored } : {},
        ...verified !== undefined ? { remoteRows: verified } : {},
        ...!o.omitSchema && !columnsTruncated && set && schema?.length === set.columns.length
          ? { schema: schema.map(({ ordinal: _ordinal, ...facets }) => facets), schemaEnd: schemaEnd(span(receipt)) } : {}
      }
    }
    const parts = matchingParts(summary, proof, o, parent)?.map((part): RunPart => ({
      ...identity, ...observe(summary.resultSets[part.index], part), kind: 'select', span: span(part), index: part.index,
      ...parent && part.jobId ? { job: { connectionId: parent.connectionId, project: parent.project, location: parent.location,
        jobId: part.jobId, statement: 'SELECT', parentJobId: parent.jobId } } : {}
    }))
    const value: QueryRunEvidence = {
      ...identity, ...time, kind: proof.kind, span: { start, end },
      ...plans.length ? { plans } : {},
      ...parent ? { job: parent } : {},
      ...planStatement ? { planStatement } : {},
      ...proof.kind === 'dml' && count(summary.recordsAffected) ? { affectedRows: summary.recordsAffected } : {},
      ...parts ? { parts, truncated: parts.some(part => part.truncated), returnedRows: total(parts, 'returnedRows'),
        ...parts.some(part => part.cellsTruncated) ? { cellsTruncated: true as const } : {},
        retainedRows: total(parts, 'retainedRows'), remoteRows: total(parts, 'remoteRows') }
        : observe(boundGrid(summary, proof, o.generation), proof, proof.columnsTruncated)
    }
    o.source.shifts.length = 0
    if (!this.retain(o, value)) return
    for (const { key, handle, descriptor } of retained) o.handles.set(key, {
      handle, index: descriptor.index, batch: descriptor.batchNumber, width: descriptor.columns.length,
      stop: handle.subscribe(() => this.releaseStaleGrids(o))
    })
    this.releaseStaleGrids(o)
    this.emit(id)
  }

  private gridLive(o: Origin, grid: Grid) {
    const held = o.handles.get(grid.entryKey), snapshot = this.deps.results.getSnapshot()[o.tabId]
    if (!held || snapshot?.queryId !== o.queryId) return false
    const entry = this.deps.results.currentEntry(o.tabId, grid.entryKey)
    if (!entry || entry.handle !== held.handle || entry.key !== grid.entryKey) return false
    // A later result update can introduce an ambiguous key, handle or result ID too.
    const match = uniqueGrid(snapshot.sets, entry.descriptor)
    return match?.key === grid.entryKey && match.handle === held.handle && entry.descriptor.resultId === grid.resultId
      && entry.descriptor.generation === grid.generation && originalGrid(entry, held.index, held.batch, held.width)
  }

  private releaseStaleGrids(o: Origin) {
    if (!o.value || !o.handles.size || this.captures.get(o.tabId) !== o) return
    let changed = false
    const check = <T extends RunSlice>(value: T): T => {
      if (!value.grid || this.gridLive(o, value.grid)) return value
      const { grid, ...rest } = value
      o.handles.get(grid.entryKey)?.stop()
      o.handles.delete(grid.entryKey)
      changed = true
      return rest as T
    }
    const single = check(o.value), parts = single.parts?.map(check)
    if (!changed) return
    o.value = parts ? { ...single, parts } : single
    this.budget.shrink(o, o.value)
    this.emit(o.tabId)
  }

  evidence(id: string, model: Model): QueryRunEvidence | undefined {
    const o = this.captures.get(id)
    if (!o?.value || model !== o.model || !this.matches(o)) return
    this.budget.touch(o)
    this.releaseStaleGrids(o)
    return o.value
  }

  private slice(o?: Origin, index?: number): RunSlice | undefined {
    return index === undefined ? o?.value : o?.value?.parts?.find(part => part.index === index)
  }

  async openGrid(id: string, queryId: string, allowed: () => boolean = () => true, index?: number): Promise<boolean> {
    const o = this.captures.get(id)
    const grid = this.slice(o, index)?.grid
    if (!o || !grid || !this.deps.revealGrid) return false
    const current = () => {
      if (!allowed() || !this.current(id, queryId) || this.captures.get(id) !== o) return false
      const part = this.slice(o, index)
      return part?.grid === grid && (!part.truncated || this.deps.settings.get('textEditor.queryHints.viewResults.truncated'))
        && this.gridLive(o, grid)
    }
    return current() && this.deps.revealGrid(id, grid.entryKey, current) && current()
  }

  async openJob(id: string, queryId: string, allowed: () => boolean = () => true, index?: number): Promise<boolean> {
    const o = this.captures.get(id)
    const job = this.slice(o, index)?.job
    if (!job || !this.deps.openJob) return false
    const current = () => allowed() && this.current(id, queryId) && this.slice(this.captures.get(id), index)?.job === job
    return current() && await this.deps.openJob(job, current) && current()
  }

  async openJobPlan(id: string, queryId: string, allowed: () => boolean = () => true): Promise<boolean> {
    const o = this.captures.get(id)
    const { job, planStatement } = o?.value ?? {}
    if (!o || !job || job.script || job.parentJobId !== undefined || !planStatement || !this.deps.openJobPlan) return false
    const current = () => allowed() && this.current(id, queryId) && this.captures.get(id) === o
      && o.value?.job === job && o.value.planStatement === planStatement
    return current() && await this.deps.openJobPlan(job, planStatement, current) && current()
  }

  async openHistory(id: string, queryId: string, allowed: () => boolean): Promise<boolean> {
    const o = this.captures.get(id), entryId = o?.value?.historyId
    if (!o || !entryId || !this.deps.revealHistory) return false
    const current = () => allowed() && this.current(id, queryId) && this.captures.get(id) === o && o.value?.historyId === entryId
      && !!this.deps.hintOptions(id).history && ((o.value.kind !== 'run' && o.value.kind !== 'batch') || !!this.deps.hintOptions(id).historyBatch)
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
