import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { IndexChangedEvent } from '../../../shared/contracts'
import { languageLimits } from '../../../shared/language-service'
import { queryHintCatalog, type QueryHintId } from '../../../shared/query-hints/catalog'
import { hintBoundary, queryHintLimits, validHintGraph } from '../../../shared/query-hints/facts'
import { hintAnalysisLimits, type QueryHintsResult } from '../../../shared/query-hints/ipc'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { BackendStateService } from '../services/backend'
import type { ConnectionService } from '../services/connections'
import { isWelcomeQuery, type DocumentService } from '../services/documents'
import { HintCacheBudget } from './HintCacheBudget'
import type { IndexStateStore } from './IndexCompletionService'
import type { HintBinding, SqlLanguageService } from './SqlLanguageService'

type Model = editor.ITextModel
type Attach = Extract<IndexChangedEvent, { reason: 'attached' }>

/** Read the bounded document only at dispatch or explicit invocation, never for menu enablement. */
export function hasHintText(model: Model): boolean {
  if (model.getValueLength() > languageLimits.documentCharacters) return false
  const text = model.getValue()
  return !!text.trim() && !isWelcomeQuery(text)
}

/** The editor integration supplies demand only after main has returned validated settings. Presentation stays out of the key. */
export interface QueryHintDemand {
  subscribe(listener: () => void): () => void
  read(documentId: string): {
    readonly settingsRevision: number
    readonly typingPause?: number
    readonly families: readonly QueryHintId[]
    /** Effective session, management, DDL and analysis option changes. Omit demand while suspended. */
    readonly analysisKey: string
  } | undefined
}

interface Plan {
  readonly key: string
  readonly binding: HintBinding
  readonly families: readonly QueryHintId[]
  typingPause: number
}

type Span = { start: number, end: number }
interface Focus {
  readonly view: object
  readonly caret: number
  readonly span: Span
  readonly promise: Promise<boolean>
  readonly resolve: (accepted: boolean) => void
}

// Focus a whole character, using the preceding one at a line or document end.
function focusSpan(text: string, caret: number): Span | undefined {
  if (!text || !Number.isSafeInteger(caret) || caret < 0 || !hintBoundary(text, caret)) return
  if (caret && (caret === text.length || /[\s;]/.test(text[caret]))) {
    return { start: hintBoundary(text, caret - 1) ? caret - 1 : caret - 2, end: caret }
  }
  return { start: caret, end: hintBoundary(text, caret + 1) ? caret + 1 : caret + 2 }
}

function contains(outer: Span, inner: Span) {
  return outer.start <= inner.start && inner.end <= outer.end
}

// These two actions can be the only requested facts. Both have validated statement
// anchors independent of the projection graph, including for a request with no items.
function actionStatement(result: QueryHintsResult, focus: Span, family: QueryHintId): Span | undefined {
  if (family === 'ctePreview') return result.ctePreviews?.find(a => contains(a.statement, focus))?.statement
  if (family === 'run') return result.executions?.find(a => contains(a.span, focus))?.span
}

// A focused graph cannot certify whole-script reference counts. If the original already
// covers the statement, keep its graph intact and page only the missing action groups.
function supplementalActions(full: QueryHintsResult, page: QueryHintsResult, statement: Span, plan: Plan, text: string) {
  if (page.version !== full.version || page.provider !== full.provider || page.attachSequence !== full.attachSequence) return
  const exact = (span: Span) => span.start === statement.start && span.end === statement.end
  const actions: Pick<QueryHintsResult, 'executions' | 'ctePreviews'> = {}
  if (page.executions?.length === 1 && exact(page.executions[0].span) && !actionStatement(full, statement, 'run'))
    actions.executions = page.executions
  if (page.ctePreviews?.length && page.ctePreviews.every(a => exact(a.statement)) && !actionStatement(full, statement, 'ctePreview'))
    actions.ctePreviews = page.ctePreviews
  if (!actions.executions && !actions.ctePreviews) return
  const result = { ...full, ...actions }
  if (result.items.length + (result.executions?.length ?? 0) + (result.ctePreviews?.length ?? 0) > queryHintLimits.items) return
  if (actions.ctePreviews) {
    // Unlike Run anchors, a replacement preview group can increase the metadata cost.
    const encoder = new TextEncoder()
    let metadataBytes = full.coldDatabases?.reduce((n, key) => n + encoder.encode(key).length, 0) ?? 0
    for (const anchor of actions.ctePreviews) metadataBytes += anchor.name.length + 8 * anchor.definitions.length
    if (!validHintGraph(result, text, { connected: !!plan.binding.context.connectionId, metadataBytes, families: plan.families })) return
  }
  return { result, charge: actions }
}

// A single database can attach names and children in separate waves. Charge one recheck per
// snapshot and unit, with a separate bounded allowance for events that omit some unit names.
function attachHistory() {
  return { names: new Map<string, { sequence: number, attempts: number }>(), bytes: 0, pending: false, lastSequence: 0, truncated: 0, limit: 0 }
}

interface Entry {
  readonly model: Model
  readonly subscriptions: Disposable[]
  views: number
  version: number
  plan?: Plan
  result?: QueryHintsResult
  focus?: Focus
  slice?: { view: object, first: number, last: number, result: QueryHintsResult }
  timer?: ReturnType<typeof setTimeout>
  active?: AbortController
  retried: boolean
  readonly attached: Attach[]
  rechecked: ReturnType<typeof attachHistory>
}

/** One dormant scheduler per workbench. Only visible, ordinary query views acquire a reference to their model. */
export class QueryHintsService extends SnapshotStore<number> implements Disposable {
  private readonly entries = new Map<Model, Entry>()
  private readonly editedAt = new WeakMap<Model, number>()
  private readonly ready = new Set<Entry>()
  private readonly budget: HintCacheBudget
  // A view can be parked and reacquired while its last cancelled request still occupies a slot.
  private readonly running = new Set<string>()
  private disposed = false
  private readonly unsubscribe: (() => void)[]
  constructor(private readonly language: SqlLanguageService, private readonly documents: DocumentService,
    connections: ConnectionService, private readonly backend: Pick<BackendStateService, 'getSnapshot' | 'subscribe'>,
    private readonly demand: QueryHintDemand, private readonly indexes?: IndexStateStore, supplements?: { readonly hintBudget: HintCacheBudget }) {
    super(0)
    this.budget = supplements?.hintBudget ?? new HintCacheBudget()
    const reconcile = () => {
      for (const entry of this.entries.values()) this.reconcile(entry)
    }
    this.unsubscribe = [documents.subscribe(reconcile), connections.subscribe(reconcile), backend.subscribe(reconcile),
      language.subscribe(reconcile), demand.subscribe(reconcile), language.onForegroundChange((id, busy) => {
        for (const entry of this.entries.values()) {
          if (entry.plan?.binding.documentId !== id) continue
          if (busy && entry.active && !entry.active.signal.aborted) {
            if (entry.focus) this.cancelFocus(entry)
            else {
              entry.active.abort()
              this.retry(entry)
            }
          }
        }
        if (!busy) this.drain()
      })]
    if (indexes) this.unsubscribe.push(indexes.subscribe(reconcile))
  }

  /** An On demand editor may receive edits while it has no active watch. */
  noteEdit(model: Model): void {
    this.editedAt.set(model, Date.now())
  }

  watch(model: Model): Disposable {
    if (this.disposed || model.isDisposed()) return { dispose() {} }
    let entry = this.entries.get(model)
    if (!entry) {
      const created: Entry = { model, version: model.getVersionId(), views: 0, subscriptions: [], retried: false, attached: [], rechecked: attachHistory() }
      this.entries.set(model, created)
      created.subscriptions.push(model.onDidChangeContent(() => this.reconcile(created)), model.onWillDispose(() => this.remove(created)))
      if (model.onDidChangeLanguage) created.subscriptions.push(model.onDidChangeLanguage(() => this.reconcile(created)))
      entry = created
    }
    entry.views++
    this.reconcile(entry)
    let released = false
    return { dispose: () => {
      if (released) return
      released = true
      if (--entry.views === 0) this.remove(entry)
    } }
  }

  get(model: Model, view?: object): QueryHintsResult | undefined {
    const entry = this.entries.get(model)
    if (!entry) return
    if (entry.result) this.budget.touch(entry)
    return entry.slice && entry.slice.view === view ? entry.slice.result : entry.result
  }

  /** Whether an analysis of this model is running or about to. Without one, no new facts will replace the old. */
  pending(model: Model): boolean {
    const entry = this.entries.get(model)
    return !!entry && this.busy(entry)
  }

  private busy(entry: Entry): boolean {
    return entry.timer !== undefined || this.ready.has(entry) || !!entry.active && !entry.active.signal.aborted
  }

  /** Explicit inspection only. Share admission with ordinary analysis, never replace a queued full refresh. */
  requestFocus(model: Model, caret: number, view: object): Promise<boolean> | undefined {
    const entry = this.entries.get(model)
    if (!entry?.plan || !entry.result?.reasons.includes('budget') || entry.timer !== undefined ||
      !entry.focus && (this.ready.has(entry) || entry.active && !entry.active.signal.aborted) ||
      this.plan(model)?.key !== entry.plan.key) return
    if (entry.focus?.view === view && entry.focus.caret === caret) return entry.focus.promise
    if (entry.slice?.view === view && entry.slice.first <= caret && caret <= entry.slice.last) return
    const span = focusSpan(model.getValue(), caret)
    const full = entry.result
    if (!span || entry.plan.families.every(id => actionStatement(full, span, id))) return
    this.cancelFocus(entry)
    let resolve!: Focus['resolve']
    const promise = new Promise<boolean>(complete => { resolve = complete })
    entry.focus = { view, caret, span, promise, resolve }
    this.ready.add(entry)
    this.releaseSlice(entry)
    this.drain()
    return promise
  }

  /** Movement can only retire work. A split editor has no authority over its sibling's slice. */
  focusChanged(model: Model, caret: number | undefined, view: object): void {
    const entry = this.entries.get(model)
    if (!entry) return
    if (entry.focus?.view === view && entry.focus.caret !== caret) this.cancelFocus(entry)
    const slice = entry.slice
    if (slice?.view === view && (caret === undefined || caret < slice.first || caret > slice.last)) this.releaseSlice(entry)
  }

  private cancelFocus(entry: Entry): void {
    const focus = entry.focus
    if (!focus) return
    entry.focus = undefined
    this.ready.delete(entry)
    entry.active?.abort()
    focus.resolve(false)
  }

  private releaseSlice(entry: Entry): void {
    if (!entry.slice || !entry.result) return
    entry.slice = undefined
    this.budget.shrink(entry, entry.result)
    this.publish(this.getSnapshot() + 1)
  }

  /** A new command may retry a failed analysis without resetting the automatic retry budget. */
  requestMissing(model: Model): void {
    const entry = this.entries.get(model)
    if (!entry?.plan || entry.active || entry.timer !== undefined || this.ready.has(entry) || entry.result) return
    this.schedule(entry, true)
  }

  /** The existing, generation-checked index event fanout calls this once for each change. */
  indexChanged(event: IndexChangedEvent): void {
    for (const entry of this.entries.values()) {
      const binding = entry.plan?.binding
      if (binding?.context.connectionId !== event.connectionId || binding.generation !== event.generation) continue
      if (event.reason !== 'attached') { this.reconcile(entry, true); continue }
      if (entry.active && !entry.active.signal.aborted) {
        entry.attached.push(event)
        // Preserve an overflow as a single truncated event. Never keep an unbounded history while the worker runs.
        if (entry.attached.length > languageLimits.coldDatabases) {
          entry.attached.shift()
          entry.attached[0] = { ...entry.attached[0], truncated: true }
        }
        continue
      }
      this.reattach(entry, event)
    }
  }

  private reattach(entry: Entry, event: Attach) {
    // One attachment can be irrelevant to the full graph but cover a truncated cold list
    // in its slice. Compare both to the same previous sequence before coalescing.
    const fresh = event.sequence > entry.rechecked.lastSequence
    if (entry.result && this.matched(entry, entry.result, event, fresh) ||
      entry.slice && this.matched(entry, entry.slice.result, event, fresh)) {
      this.cancelFocus(entry)
      this.schedule(entry)
    }
  }

  private matched(entry: Entry, result: QueryHintsResult, event: Attach, fresh: boolean): boolean {
    if (!result.coldDatabases || result.attachSequence === undefined || event.sequence <= result.attachSequence) return false
    // Match SQL Server attach notifications the same way as diagnostics. BigQuery dataset keys are case sensitive.
    const normalize = (key: string) => result.provider === 'sqlserver' ? key.toLowerCase() : key
    const names = result.provider === 'bigquery'
      ? event.datasets?.map(({ project, dataset }) => project + '.' + dataset)
      : event.databases?.map(normalize)
    const history = entry.rechecked
    const matched = result.coldDatabases.map(normalize).filter(key => names?.includes(key))
    let newlyReady = false
    for (const key of matched) {
      const previous = history.names.get(key)
      if (previous) {
        if (previous.sequence > result.attachSequence || previous.attempts >= 3) continue
      } else {
        // A later snapshot can reveal dependencies that didn't fit the first cold list.
        const bytes = new TextEncoder().encode(key).length
        if (history.names.size >= queryHintLimits.items || history.bytes + bytes > queryHintLimits.metadataBytes) continue
        history.bytes += bytes
      }
      history.names.set(key, { sequence: event.sequence, attempts: (previous?.attempts ?? 0) + 1 })
      newlyReady = true
    }
    const uncertain = event.truncated || result.coldTruncated && !matched.length
    history.lastSequence = Math.max(history.lastSequence, event.sequence)
    if (history.pending) return false
    if (!newlyReady) {
      if (!uncertain || !fresh || history.truncated >= history.limit) return false
      history.truncated++
    }
    history.pending = true
    return true
  }

  private plan(model: Model): Plan | undefined {
    const backend = this.backend.getSnapshot().state
    if (backend.status !== 'ready') return
    const binding = this.language.hintBinding(model)
    if (!binding || (binding.generation !== undefined && binding.generation !== backend.generation)) return
    const demand = this.demand.read(binding.documentId)
    if (!demand || !Number.isSafeInteger(demand.settingsRevision) || demand.settingsRevision <= 0) return
    const families = [...new Set(demand.families)].filter(id => queryHintCatalog[id].providers.some(p => p === binding.context.providerId)).sort()
    if (!families.length) return
    const doc = this.documents.get(binding.documentId)
    const connection = binding.context.connectionId
    const index = connection && this.indexes ? this.indexes.getSnapshot().indexes[connection] : undefined
    const status = index?.status
    const key = JSON.stringify([binding.documentId, model.getVersionId(), binding.key, binding.epoch, backend.generation,
      doc?.targetId, doc?.bigQueryMode, demand.analysisKey, families, index?.requestId, status?.state, status?.builtAt,
      status?.indexed, status?.objects, status?.stale, status?.staleMark])
    const pause = demand.typingPause
    const typingPause = pause !== undefined && Number.isSafeInteger(pause) ? Math.max(100, Math.min(pause, 5000)) : hintAnalysisLimits.editMs
    return { key, binding, families, typingPause }
  }

  private reconcile(entry: Entry, force = false): void {
    if (this.entries.get(entry.model) !== entry) return
    // A document notification can arrive before the model's own content event.
    const version = entry.model.getVersionId()
    if (version !== entry.version) {
      entry.version = version
      this.noteEdit(entry.model)
    }
    const plan = this.plan(entry.model)
    if (!force && plan?.key === entry.plan?.key) {
      // Retiming queued work must leave a running request and any cached graph intact.
      if (entry.plan && plan && entry.plan.typingPause !== plan.typingPause) {
        entry.plan.typingPause = plan.typingPause
        if (!entry.focus && (entry.timer !== undefined || this.ready.has(entry))) this.schedule(entry, true)
      }
      return
    }
    const demandChanged = plan?.families.join() !== entry.plan?.families.join()
    entry.plan = plan
    entry.retried = false
    entry.rechecked = attachHistory()
    const dropped = this.cancel(entry)
    if (plan) this.schedule(entry, demandChanged)
    // After scheduling, so that listeners see whether new facts are on their way.
    if (dropped) this.publish(this.getSnapshot() + 1)
  }

  private schedule(entry: Entry, prompt = false): void {
    if (!entry.plan || this.entries.get(entry.model) !== entry) return
    const { typingPause } = entry.plan
    // A reveal, hold or family change on idle SQL should not incur another typing pause.
    const lastEdit = this.editedAt.get(entry.model)
    const remaining = lastEdit === undefined ? 0 : typingPause - Math.max(0, Date.now() - lastEdit)
    const delay = Math.max(remaining, prompt ? 100 : Math.min(typingPause, hintAnalysisLimits.editMs))
    this.ready.delete(entry)
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      this.ready.add(entry)
      this.drain()
    }, delay)
  }

  private retry(entry: Entry): void {
    if (entry.retried) return
    entry.retried = true
    this.schedule(entry)
  }

  private drain(): void {
    for (const entry of this.ready) {
      if (this.running.size >= hintAnalysisLimits.concurrent) return
      const plan = entry.plan
      if (!plan || entry.active || this.running.has(plan.binding.documentId) || this.language.isForegroundBusy(plan.binding.documentId)) continue
      this.ready.delete(entry)
      if (this.plan(entry.model)?.key !== plan.key) { this.reconcile(entry); continue }
      if (!hasHintText(entry.model)) { this.cancelFocus(entry); continue }
      const controller = entry.active = new AbortController()
      // Attachments are buffered while active. A failed pass must not block later cold units.
      entry.rechecked.pending = false
      this.running.add(plan.binding.documentId)
      void this.run(entry, plan, controller, entry.focus)
    }
  }

  private async run(entry: Entry, plan: Plan, controller: AbortController, focus?: Focus): Promise<void> {
    try {
      const result = await this.language.queryHints(entry.model, plan.families, controller.signal, focus?.span)
      if (controller.signal.aborted || !result || entry.plan !== plan || this.plan(entry.model)?.key !== plan.key) return
      if (result === 'preempted') {
        if (!focus) this.retry(entry)
        return
      }
      const installed = focus ? this.installSlice(entry, plan, focus, result) : result
      if (!installed) return
      if (!focus) {
        if (!this.retain(entry, result)) return
        entry.slice = undefined
        entry.result = result
      }
      entry.rechecked.limit = Math.max(entry.rechecked.limit, Math.min(installed.coldCount ?? 0, languageLimits.coldDatabases))
      this.publish(this.getSnapshot() + 1)
      focus?.resolve(entry.slice?.result === installed)
    } catch {
      // Passive analysis is best effort. A failure neither raises a toast nor starts a retry loop.
    } finally {
      this.running.delete(plan.binding.documentId)
      if (focus && entry.focus === focus) {
        entry.focus = undefined
        focus.resolve(false)
      }
      // A failed recheck leaves a partial snapshot. Match events that raced the worker
      // against whichever snapshot is current, without polling or reviving a retired plan.
      if (entry.plan === plan) for (const event of entry.attached) this.reattach(entry, event)
      entry.attached.length = 0
      entry.active = undefined
      this.drain()
      // A view can keep its previous labels while this pass runs. Say that it brought none.
      if (entry.plan === plan && !entry.result && !this.busy(entry)) this.publish(this.getSnapshot() + 1)
    }
  }

  private retain(entry: Entry, value: object) {
    return this.budget.retain(entry, value, () => {
      if (this.drop(entry)) this.publish(this.getSnapshot() + 1)
    })
  }

  private installSlice(entry: Entry, plan: Plan, focus: Focus, page: QueryHintsResult): QueryHintsResult | undefined {
    const full = entry.result
    if (entry.focus !== focus || !full) return
    const text = entry.model.getValue()
    const root = (graph: QueryHintsResult) => graph.items.find(item =>
      item.kind === 'scope' && item.parent === undefined && contains(item.span, focus.span))?.span
    const projected = root(page)
    const projection = projected && page.items.some(item => item.kind !== 'scope' && contains(projected, item.span)) ? projected : undefined
    const action = (graph: QueryHintsResult) => actionStatement(graph, focus.span, 'ctePreview') ?? actionStatement(graph, focus.span, 'run')
    const covered = root(full) ?? (projection ? undefined : action(full))
    const statement = covered ?? projection ?? action(page)
    if (!statement) return
    // All IDs and edges belong to one response. Charge shared objects only once.
    const slice = covered ? supplementalActions(full, page, statement, plan, text) : { result: page, charge: page }
    if (!slice || !this.retain(entry, [full, slice.charge])) return
    // Evicting other owners can synchronously change the active editor.
    if (entry.focus !== focus) {
      if (entry.result) this.budget.shrink(entry, entry.result)
      return
    }
    const { start, end } = statement
    const last = end === text.length || /[\s;]/.test(text[end]) ? end : end - 1
    entry.slice = { view: focus.view, first: start, last, result: slice.result }
    entry.focus = undefined
    return slice.result
  }

  private drop(entry: Entry): boolean {
    this.cancelFocus(entry)
    entry.slice = undefined
    this.budget.release(entry)
    if (!entry.result) return false
    entry.result = undefined
    return true
  }

  private cancel(entry: Entry): boolean {
    clearTimeout(entry.timer)
    entry.timer = undefined
    this.ready.delete(entry)
    entry.active?.abort()
    entry.attached.length = 0
    return this.drop(entry)
  }

  private remove(entry: Entry): void {
    if (this.entries.get(entry.model) !== entry) return
    this.entries.delete(entry.model)
    for (const subscription of entry.subscriptions) subscription.dispose()
    if (this.cancel(entry)) this.publish(this.getSnapshot() + 1)
  }

  dispose(): void {
    this.disposed = true
    for (const unsubscribe of this.unsubscribe) unsubscribe()
    this.clearListeners()
    for (const entry of this.entries.values()) this.remove(entry)
  }
}
