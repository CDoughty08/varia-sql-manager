import type { editor } from 'monaco-editor'
import type { QueryResult, ResultDescriptor } from '../../../shared/contracts'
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
export interface QueryRunJob { readonly connectionId: string; readonly project: string; readonly location: string; readonly jobId: string; readonly parentJobId?: string; readonly script?: true }
export interface QueryRunEvidence extends RunSlice {
  readonly completedAt: number
  readonly elapsedMs: number
  readonly parts?: readonly RunPart[]
}
export interface RunPart extends RunSlice { readonly kind: 'select'; readonly index: number }
interface RunSlice {
  readonly queryId: string
  readonly provider: Provider
  readonly kind: 'select' | 'dml' | 'batch'
  readonly span: { readonly start: number; readonly end: number }
  readonly returnedRows?: number
  readonly retainedRows?: number
  readonly remoteRows?: number
  readonly affectedRows?: number
  readonly truncated: boolean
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
  hintOptions(tabId: string): { enabled: boolean; schema: boolean }
  hintBudget?: HintCacheBudget
  revealGrid?(tabId: string, entryKey: string, current: () => boolean): boolean
  openJob?(job: QueryRunJob, current: () => boolean): Promise<boolean>
}

interface Origin {
  tabId: string; queryId: string; provider: Provider; connectionId: string; generation: number
  project?: string; location?: string; mode: boolean; database: string; targetId?: string; connectionTarget?: string
  binding: number; model: Model; version: number; execution: number; source: SourceOffsets; length: number
  session?: object; request: QueryRunHints; dispatched?: boolean; omitSchema?: boolean
  value?: QueryRunEvidence
  handles: Map<string, { handle: ResultSetEntry['handle']; index: number; batch: number; width: number; stop: () => void }>
}

const count = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0
const maximum = 262_144
const tokenize = (provider: Provider, text: string) => provider === 'bigquery' ? scanGoogleSql(text) : lexSql(text)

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
  if (!map?.length) return offset(model, provider, sql, line, column) === undefined ? undefined : { start: primary, primary, shifts: [] }
  if (map.length > maxLineMapSegments) return
  const source = model.getValue(), first = map[0], shifts: SourceOffsets['shifts'] = []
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
        if (source.slice(end, at).trim() || (j === 0 && !source.slice(end, at).includes('\n') && source[end - 1] !== ';')) return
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
    offset(model, provider, original, first.sourceStartLine, first.sourceStartColumn ?? 1) !== start) return
  return { start, primary, shifts }
}

/** Whitespace or complete, earlier SELECTs may precede a selection. Prove its boundaries in the source.
 * Never splice together fragments, infer a missing preamble or treat a substring of a token as a statement. */
function offset(model: Model, provider: Provider, sql: string, line: number, column: number) {
  const start = model.getOffsetAt({ lineNumber: line, column }), source = model.getValue()
  if (!source.startsWith(sql, start)) return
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
  if (suffix && suffix[0] !== ';') {
    const trimmed = sql.trimEnd(), last = tokenize(provider, trimmed).at(-1)
    if (!last || trimmed.slice(last.start) !== ';') return
  }
  return start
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
    if (!options.schema && o.request.schema) {
      o.omitSchema = true
      if (!o.dispatched) o.request = { ...o.request, schema: false }
      if (o.value && (o.value.schema || o.value.parts?.some(p => p.schema))) {
        const { schema: _schema, ...summary } = o.value
        o.value = summary.parts ? { ...summary, parts: summary.parts.map(({ schema: _fields, ...part }) => part) } : summary
        this.budget.shrink(o, o.value)
        this.emit(id)
      }
    }
    this.releaseStaleGrids(o)
  }

  invalidate(id: string) {
    const origin = this.captures.get(id)
    if (!origin) return
    this.captures.delete(id)
    this.budget.release(origin)
    for (const item of origin.handles.values()) item.stop()
    origin.handles.clear()
    if (origin.value) this.emit(id)
  }

  capture(tabId: string, queryId: string, sql: string, line: number, column: number, map?: readonly LineMapSegment[]) {
    this.invalidate(tabId)
    const { documents, connections, queries, settings } = this.deps
    const options = this.deps.hintOptions(tabId)
    if (!options.enabled) return
    const doc = documents.get(tabId), model = documents.getModel(tabId)
    if (!doc?.connectionId || !model || model.isDisposed() || !isQueryDocument(doc) || doc.multiMode || !connections.isLive(doc.connectionId)) return
    const connection = connections.get(doc.connectionId), provider = doc.provider ?? 'sqlserver'
    if (!connection || (connection.providerId ?? 'sqlserver') !== provider) return
    const big = provider === 'bigquery'
    const project = 'project' in connection.options ? connection.options.project : undefined
    if (big && (!project || (doc.database && !/^\w{1,1024}$/.test(doc.database)))) return
    const state = queries.getSnapshot()[tabId], session = activeSession(state, provider)
    const mode = big && runsFresh(doc, settings.get('queryExecution.bigQuery.queryMode'))
    if (!knownSession(state) || state?.jobs?.length || (mode && session)) return
    const epoch = session && this.epochs.get(session)
    if (session && !epoch) return
    const source = sourceOffsets(model, provider, sql, line, column, map)
    if (!source) return
    const request: QueryRunHints = epoch ? { session: 'reuse', schema: options.schema, contextEpoch: epoch }
      : { session: mode ? 'fresh' : 'initial', schema: options.schema }
    this.captures.set(tabId, {
      tabId, queryId, model, source, length: sql.length, version: model.getVersionId(), execution: queries.executionVersion(tabId),
      provider, connectionId: connection.id, project, mode, database: doc.database, targetId: doc.targetId,
      binding: connections.bindingRevision(connection), connectionTarget: connection.targetId, generation: connection.generation,
      location: big && session ? queries.sessionLocation(tabId) : undefined, session, request, handles: new Map()
    })
  }

  private matches(o: Origin) {
    const { queries, settings, connections, documents } = this.deps
    const { tabId: id, model, connectionId, provider } = o
    const doc = documents.get(id), connection = connections.get(connectionId), state = queries.getSnapshot()[id]
    const options = this.deps.hintOptions(id)
    if (!doc || !isQueryDocument(doc) || doc.multiMode || !connection || !connections.isLive(connectionId) || doc.connectionId !== connectionId
      || doc.targetId !== o.targetId || connection.targetId !== o.connectionTarget || connections.bindingRevision(connection) !== o.binding
      || connection.generation !== o.generation || doc.database !== o.database || (doc.provider ?? 'sqlserver') !== provider
      || (connection.providerId ?? 'sqlserver') !== provider || model.isDisposed() || documents.getModel(id) !== model
      || model.getVersionId() !== o.version || queries.executionVersion(id) !== o.execution || !knownSession(state)
      || !options.enabled) return false
    if (provider === 'bigquery' && (runsFresh(doc, settings.get('queryExecution.bigQuery.queryMode')) !== o.mode
      || !('project' in connection.options) || connection.options.project !== o.project
      || (o.location !== undefined && queries.sessionLocation(id) !== o.location))) return false
    if (state?.running && state.running.queryId !== o.queryId) return false
    if (o.value && (state?.provenance?.queryId !== o.queryId || state.running)) return false
    return (!o.value && o.dispatched) || activeSession(state, provider) === o.session
  }

  dispatch(id: string, queryId: string, fresh: boolean) {
    const o = this.captures.get(id), state = this.deps.queries.getSnapshot()[id]
    if (!o || queryId !== o.queryId || o.dispatched || state?.running?.queryId !== queryId || o.mode !== fresh || !this.matches(o)) return
    o.dispatched = true
    return o.request
  }

  complete(id: string, queryId: string, summary?: QueryResult, raw?: QueryRunProof) {
    const o = this.captures.get(id)
    if (!o || queryId !== o.queryId || o.value) return
    const proof = raw && validatedRunProof(raw, { queryId, length: o.length, runHints: o.request })
    const { queries, results } = this.deps
    const state = queries.getSnapshot()[id]
    if (!proof || !o.dispatched || !this.matches(o) || !summary || summary.status !== 'completed' || summary.error
      || summary.completedBatches !== (proof.batches ?? 1) || summary.totalBatches !== summary.completedBatches || summary.database !== o.database
      || state?.provenance?.queryId !== queryId || state.running || !count(summary.elapsedMs)
      || !count(Date.parse(summary.completedAt))) return this.invalidate(id)

    if (o.source.primary !== o.source.start && !proof.parts?.some(part => mapped(o.source, part.start) === o.source.primary))
      return this.invalidate(id)
    const source = o.model.getValue(), start = mapped(o.source, proof.start), end = mapped(o.source, proof.end)
    if (start >= end || !hintBoundary(source, start) || !hintBoundary(source, end)) return this.invalidate(id)
    const session = activeSession(state, o.provider)
    const job = summary.job
    const big = o.provider === 'bigquery'
    if (big) {
      if (job?.project !== o.project || !job || job.parentJobId !== undefined || job.useLegacySql ||
        !jobIdSchema.safeParse(job.jobId).success || !jobProjectSchema.safeParse(job.project).success
        || (proof.kind === 'select' ? job.statementType !== 'SELECT' : proof.kind === 'batch' ? job.statementType !== 'SCRIPT' || !proof.jobVerified : !['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(job.statementType ?? ''))
        || (o.mode ? session || summary.bigQuerySession : !summary.bigQuerySession || state.bigQuerySession?.info !== summary.bigQuerySession)
        || (o.location && job.location !== o.location)) return this.invalidate(id)
      o.location = queries.sessionLocation(id)
    } else if (job || proof.jobVerified || !summary.spid || !session || summary.spid !== state.session?.spid
      || (o.session && 'spid' in o.session && o.session.spid !== summary.spid)) return this.invalidate(id)
    o.session = session
    if (session) this.epochs.set(session, proof.contextEpoch)

    const result = results.getSnapshot()[id]
    const identity = { queryId, provider: o.provider }
    const time = { completedAt: Date.parse(summary.completedAt), elapsedMs: summary.elapsedMs }
    const span = ({ start, end }: { start: number; end: number }) => ({ start: mapped(o.source, start), end: mapped(o.source, end) })
    const parent: QueryRunJob | undefined = big && job && proof.jobVerified && job.location && jobLocationSchema.safeParse(job.location).success
      ? { connectionId: o.connectionId, project: job.project, location: job.location, jobId: job.jobId,
          ...proof.kind === 'batch' ? { script: true } : {} } : undefined
    const retained: ResultSetEntry[] = []
    const observe = (set: ResultDescriptor | undefined, schema: Part['schema']) => {
      const entry = set && result?.queryId === queryId ? uniqueGrid(result.sets, set) : undefined
      const grid = entry && set ? { entryKey: entry.key, resultId: set.resultId, generation: o.generation } : undefined
      if (grid && entry) retained.push(entry)
      return {
        truncated: !!set && (!!set.truncated || set.truncatedCells > 0),
        ...grid ? { grid } : {},
        ...set && set.residence !== 'remote' && count(set.rowsRead) ? { returnedRows: set.rowsRead } : {},
        ...set && set.residence !== 'remote' && count(set.rowsStored) ? { retainedRows: set.rowsStored } : {},
        ...big && set && count(set.rowsTotal) ? { remoteRows: set.rowsTotal } : {},
        ...!o.omitSchema && set && schema?.length === set.columns.length
          ? { schema: schema.map(({ ordinal: _ordinal, ...facets }) => facets) } : {}
      }
    }
    const parts = matchingParts(summary, proof, o, parent)?.map((part): RunPart => ({
      ...identity, ...observe(summary.resultSets[part.index], part.schema), kind: 'select', span: span(part), index: part.index,
      ...parent && part.jobId ? { job: { connectionId: parent.connectionId, project: parent.project, location: parent.location,
        jobId: part.jobId, parentJobId: parent.jobId } } : {}
    }))
    const value: QueryRunEvidence = {
      ...identity, ...time, kind: proof.kind, span: { start, end },
      ...parent ? { job: parent } : {},
      ...proof.kind === 'dml' && count(summary.recordsAffected) ? { affectedRows: summary.recordsAffected } : {},
      ...parts ? { parts, truncated: parts.some(part => part.truncated), returnedRows: total(parts, 'returnedRows'),
        retainedRows: total(parts, 'retainedRows'), remoteRows: total(parts, 'remoteRows') }
        : observe(boundGrid(summary, proof, o.generation), proof.schema)
    }
    o.source.shifts.length = 0
    if (!this.budget.retain(o, value, () => this.invalidate(id))) return this.invalidate(id)
    o.value = value
    for (const { key, handle, descriptor } of retained) o.handles.set(key, {
      handle, index: descriptor.index, batch: descriptor.batchNumber, width: descriptor.columns.length,
      stop: handle.subscribe(() => this.releaseStaleGrids(o))
    })
    this.emit(id)
  }

  private gridLive(o: Origin, grid: Grid) {
    const held = o.handles.get(grid.entryKey)
    if (!held || this.deps.results.getSnapshot()[o.tabId]?.queryId !== o.queryId) return false
    const entry = this.deps.results.currentEntry(o.tabId, grid.entryKey)
    return entry?.handle === held.handle && entry.descriptor.resultId === grid.resultId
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
    const current = () => allowed() && this.current(id, queryId) && this.captures.get(id) === o && this.slice(o, index)?.grid === grid && this.gridLive(o, grid)
    return current() && this.deps.revealGrid(id, grid.entryKey, current) && current()
  }

  async openJob(id: string, queryId: string, allowed: () => boolean = () => true, index?: number): Promise<boolean> {
    const o = this.captures.get(id)
    const job = this.slice(o, index)?.job
    if (!job || !this.deps.openJob) return false
    const current = () => allowed() && this.current(id, queryId) && this.slice(this.captures.get(id), index)?.job === job
    return current() && await this.deps.openJob(job, current) && current()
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
