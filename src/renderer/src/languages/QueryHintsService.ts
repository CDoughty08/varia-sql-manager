import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { IndexChangedEvent } from '../../../shared/contracts'
import { languageLimits } from '../../../shared/language-service'
import { queryHintCatalog, type QueryHintId } from '../../../shared/query-hints/catalog'
import { queryHintLimits } from '../../../shared/query-hints/facts'
import { hintAnalysisLimits, type QueryHintsResult } from '../../../shared/query-hints/ipc'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { BackendStateService } from '../services/backend'
import type { ConnectionService } from '../services/connections'
import { isWelcomeQuery, type DocumentService } from '../services/documents'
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
  private readonly cache = new Map<Entry, { result: QueryHintsResult; bytes: number }>()
  private bytes = 0
  // A view can be parked and reacquired while its last cancelled request still occupies a slot.
  private readonly running = new Set<string>()
  private disposed = false
  private readonly unsubscribe: (() => void)[]
  constructor(private readonly language: SqlLanguageService, private readonly documents: DocumentService,
    connections: ConnectionService, private readonly backend: Pick<BackendStateService, 'getSnapshot' | 'subscribe'>,
    private readonly demand: QueryHintDemand, private readonly indexes?: IndexStateStore) {
    super(0)
    const reconcile = () => {
      for (const entry of this.entries.values()) this.reconcile(entry)
    }
    this.unsubscribe = [documents.subscribe(reconcile), connections.subscribe(reconcile), backend.subscribe(reconcile),
      language.subscribe(reconcile), demand.subscribe(reconcile), language.onForegroundChange((id, busy) => {
        for (const entry of this.entries.values()) {
          if (entry.plan?.binding.documentId !== id) continue
          if (busy && entry.active && !entry.active.signal.aborted) {
            entry.active.abort()
            this.retry(entry)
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

  get(model: Model): QueryHintsResult | undefined {
    const entry = this.entries.get(model)
    if (!entry) return
    const hit = this.cache.get(entry)
    if (!hit) return
    this.cache.delete(entry)
    this.cache.set(entry, hit)
    return hit.result
  }

  /** A new command may retry a failed analysis without resetting the automatic retry budget. */
  requestMissing(model: Model): void {
    const entry = this.entries.get(model)
    if (!entry?.plan || entry.active || entry.timer !== undefined || this.ready.has(entry) || this.cache.has(entry)) return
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
      const cached = this.cache.get(entry)
      if (cached && this.matched(entry, cached.result, event)) this.schedule(entry)
    }
  }

  private matched(entry: Entry, result: QueryHintsResult, event: Attach): boolean {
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
    const fresh = event.sequence > history.lastSequence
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
      doc?.targetId, doc?.bigQueryMode, demand.analysisKey, families, index?.requestId, status?.state, status?.builtAt, status?.indexed, status?.objects])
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
        if (entry.timer !== undefined || this.ready.has(entry)) this.schedule(entry, true)
      }
      return
    }
    const demandChanged = plan?.families.join() !== entry.plan?.families.join()
    entry.plan = plan
    entry.retried = false
    entry.rechecked = attachHistory()
    this.cancel(entry)
    if (plan) this.schedule(entry, demandChanged)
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
      if (!hasHintText(entry.model)) continue
      const controller = entry.active = new AbortController()
      // Attachments are buffered while active. A failed pass must not block later cold units.
      entry.rechecked.pending = false
      this.running.add(plan.binding.documentId)
      void this.run(entry, plan, controller)
    }
  }

  private async run(entry: Entry, plan: Plan, controller: AbortController): Promise<void> {
    try {
      const result = await this.language.queryHints(entry.model, plan.families, controller.signal)
      if (controller.signal.aborted || !result || entry.plan !== plan || this.plan(entry.model)?.key !== plan.key) return
      if (result === 'preempted') { this.retry(entry); return }
      entry.rechecked.limit = Math.max(entry.rechecked.limit, Math.min(result.coldCount ?? 0, languageLimits.coldDatabases))
      this.drop(entry)
      const bytes = new TextEncoder().encode(JSON.stringify(result)).length
      if (bytes > hintAnalysisLimits.cacheBytes) return
      while (this.bytes + bytes > hintAnalysisLimits.cacheBytes) this.drop(this.cache.keys().next().value!)
      this.cache.set(entry, { result, bytes })
      this.bytes += bytes
      this.publish(this.getSnapshot() + 1)
    } catch {
      // Passive analysis is best effort. A failure neither raises a toast nor starts a retry loop.
    } finally {
      this.running.delete(plan.binding.documentId)
      // A failed recheck leaves a partial snapshot. Match events that raced the worker
      // against whichever snapshot is current, without polling or reviving a retired plan.
      const cached = entry.plan === plan && this.cache.get(entry)
      if (cached) {
        for (const event of entry.attached) if (this.matched(entry, cached.result, event)) this.schedule(entry)
      }
      entry.attached.length = 0
      entry.active = undefined
      this.drain()
    }
  }

  private drop(entry: Entry): boolean {
    const cached = this.cache.get(entry)
    if (!cached) return false
    this.cache.delete(entry)
    this.bytes -= cached.bytes
    return true
  }

  private cancel(entry: Entry): void {
    clearTimeout(entry.timer)
    this.ready.delete(entry)
    entry.active?.abort()
    entry.attached.length = 0
    if (this.drop(entry)) this.publish(this.getSnapshot() + 1)
  }

  private remove(entry: Entry): void {
    if (this.entries.get(entry.model) !== entry) return
    this.entries.delete(entry.model)
    for (const subscription of entry.subscriptions) subscription.dispose()
    this.cancel(entry)
  }

  dispose(): void {
    this.disposed = true
    for (const unsubscribe of this.unsubscribe) unsubscribe()
    this.clearListeners()
    for (const entry of this.entries.values()) this.remove(entry)
  }
}
