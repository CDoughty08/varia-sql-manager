import type { ApiResult } from '../../../shared/contracts'
import type { ResultKey } from '../results/worker-protocol'
import { maxQueryPlanDocuments, planLimits, type PlanDocument } from '../../../shared/plans'
import type { Disposable } from '../core/types'
import type { Camera, PlanLayout } from './geometry'
import { loadPlanSources, parseSourceXml, PlanInputBudgetError, PlanSourceParseError, type PlanSource, type SourceStatement } from './sources'
import type { OperatorRanking } from './diagnostics'
import type { PlanXmlTarget } from './navigation'
import { MountedPlans } from './mounted-plans'
import { PlanLayoutWorkers } from './layout-workers'

export const preparationLimits = { entries: 64, nodes: 20_000, units: 16 * 1024 * 1024, layouts: 32, layoutNodes: 20_000, layoutUnits: 4 * 1024 * 1024 } as const
export interface PreparedSource { document: PlanDocument; characters: number; units?: number }
export interface SavedPlanView {
  camera?: Camera; selected: string; statement?: Pick<SourceStatement, 'id' | 'sourceKey'>; xmlSource?: string; query: string; collapsed?: string[]
  capture?: Pick<SourceStatement, 'sourceKey' | 'sourceRevision' | 'sourceStatementIndex' | 'id'> & { nodeId?: string } | null
  scroll?: number; running?: boolean; mode?: 'live' | 'actual'; warningsOnly?: boolean; ranking?: OperatorRanking; compactInspector?: boolean; showSql?: boolean; consumedXml?: PlanXmlTarget
}
interface Cached<T> { scope: string; value: T; nodes: number; units: number; results: string[] }
const resultKey = (key: ResultKey) => `${key.generation}:${key.resultId}`
const abort = () => new DOMException('Plan preparation was cancelled.', 'AbortError')

class Budget<T> {
  private readonly entries = new Map<string, Cached<T>>()
  private nodes = 0
  private units = 0
  constructor(private readonly limit: { entries: number; nodes: number; units: number }) {}
  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (entry) { this.entries.delete(key); this.entries.set(key, entry) }
    return entry?.value
  }
  set(key: string, entry: Cached<T>): void {
    this.drop((_, id) => id === key)
    if (entry.nodes > this.limit.nodes || entry.units > this.limit.units) return
    this.entries.set(key, entry); this.nodes += entry.nodes; this.units += entry.units
    while (this.entries.size > this.limit.entries || this.nodes > this.limit.nodes || this.units > this.limit.units) {
      const oldest = this.entries.keys().next().value
      this.drop((_, id) => id === oldest)
    }
  }
  drop(matches: (entry: Cached<T>, key: string) => boolean): void {
    for (const [key, entry] of this.entries) if (matches(entry, key)) {
      this.entries.delete(key); this.nodes -= entry.nodes; this.units -= entry.units
    }
  }
  get stats() { return { entries: this.entries.size, nodes: this.nodes, units: this.units } }
}
// Limit complete model assembly independently of the underlying XML reads. Otherwise every
// queued multi-source viewer can retain partial models while waiting for its next parse.
class PreparationQueue {
  private active = 0
  private readonly waiting = new Set<() => void>()
  get pending() { return this.active + this.waiting.size }

  // Reserve a slot before reading XML. A cancelled IPC still occupies it until the backend responds.
  run<T>(signal: AbortSignal, produce: () => Promise<T>): Promise<T> {
    const start = () => {
      this.active++
      return produce().finally(() => {
        this.active--
        this.waiting.values().next().value?.()
      })
    }
    if (this.active < planLimits.preparations) return start()
    return new Promise((resolve, reject) => {
      const cancel = () => { this.waiting.delete(next); reject(abort()) }
      const next = () => {
        this.waiting.delete(next)
        signal.removeEventListener('abort', cancel)
        resolve(start())
      }
      this.waiting.add(next)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
}

interface Reader { remaining: number; finish(value?: PreparedSource, error?: unknown): void }
interface Pending { scope: string; results: string[]; stop: AbortController; users: Set<Reader>; parsing: boolean; evicted?: boolean }

/** Rendering preparation has its own budgets and lifetime, independent of saved/retained snapshots. No XML is retained. */
export class PlanPreparationCache implements Disposable {
  readonly mounted = new MountedPlans()
  readonly layoutWorkers = new PlanLayoutWorkers()
  private readonly parsed = new Budget<PreparedSource>(preparationLimits)
  private readonly layouts = new Budget<PlanLayout>({ entries: preparationLimits.layouts, nodes: preparationLimits.layoutNodes, units: preparationLimits.layoutUnits })
  private readonly pending = new Map<string, Pending>()
  private readonly loads = new Set<{ scope: string; results: string[]; stop: AbortController }>()
  private readonly assemblies = new PreparationQueue()
  private readonly reads = new PreparationQueue()
  private readonly views = new Map<string, { scope: string; view: SavedPlanView }>()
  private readonly xmlTargets = new Map<string, PlanXmlTarget>()
  private readonly documents = new Map<string, Disposable>()
  private disposed = false
  epoch = 0
  private sourceId(scope: string, source: PlanSource): string { return JSON.stringify([scope, source.key, source.revision]) }
  // Keep the whole load invalidatable, including gaps between sources and already resolved cache hits.
  async load(scope: string, sources: readonly PlanSource[], parse: (xml: string) => Promise<ApiResult<PlanDocument>>, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.disposed) throw abort()
    if (this.assemblies.pending >= preparationLimits.entries) throw new Error('Too many open execution plans. Retry when the current plans finish.')
    const stop = new AbortController(), cancel = () => stop.abort()
    const results = sources.slice(0, maxQueryPlanDocuments).flatMap(source => source.result ? [resultKey(source.result)] : [])
    const load = { scope, results, stop }
    this.loads.add(load)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const model = await this.assemblies.run(stop.signal, async () => {
        let units = 0
        const model = await loadPlanSources(sources, parse, stop.signal, async (source, current, remaining) => {
          const prepared = await this.prepare(scope, source, parse, current, remaining)
          units += prepared.units ?? 0
          return prepared
        })
        stop.signal.throwIfAborted()
        this.mounted.measure(model.statements, units)
        return model
      })
      stop.signal.throwIfAborted()
      return model
    } finally {
      this.loads.delete(load)
      signal.removeEventListener('abort', cancel)
    }
  }
  async prepare(scope: string, source: PlanSource, parse: (xml: string) => Promise<ApiResult<PlanDocument>>, signal: AbortSignal, remaining = planLimits.characters * 2): Promise<PreparedSource> {
    signal.throwIfAborted()
    if (this.disposed) throw abort()
    const key = this.sourceId(scope, source), cached = this.parsed.get(key)
    if (cached) { if (cached.characters > remaining) throw new PlanInputBudgetError(); return cached }
    let pending = this.pending.get(key)
    if (!pending) {
      if (this.reads.pending >= preparationLimits.entries) throw new Error('Too many execution plan preparations are already in progress. Retry when the current plans finish.')
      const stop = new AbortController(), results = source.result ? [resultKey(source.result)] : []
      pending = { scope, results, stop, users: new Set(), parsing: false }
      const entry = pending
      this.pending.set(key, entry)
      const settle = (value?: PreparedSource, error?: unknown) => {
        if (this.pending.get(key) === entry) this.pending.delete(key)
        for (const reader of entry.users) reader.finish(value, error)
      }
      void this.reads.run(stop.signal, async () => {
        const xml = await source.read(stop.signal)
        stop.signal.throwIfAborted()
        if (![...entry.users].some(user => user.remaining >= xml.length)) {
          // A later reader may have a larger budget. No parse was submitted for this read.
          if (this.pending.get(key) === entry) this.pending.delete(key)
          throw new PlanInputBudgetError()
        }
        entry.parsing = true
        const document = await parseSourceXml(xml, parse, stop.signal)
        stop.signal.throwIfAborted()
        const value = { document, characters: xml.length, units: JSON.stringify(document).length }
        if (!entry.evicted && this.pending.get(key) === entry) this.parsed.set(key, { scope, value, results,
          nodes: document.statements.reduce((sum, s) => sum + s.nodes.length, 0), units: value.units + key.length })
        return value
      }).then(value => settle(value), error => settle(undefined, error))
    }
    const entry = pending
    return new Promise<PreparedSource>((resolve, reject) => {
      const reader: Reader = { remaining, finish(value, error) {
        signal.removeEventListener('abort', cancelled)
        entry.users.delete(reader)
        if (entry.stop.signal.aborted || signal.aborted) reject(abort())
        else if ((value?.characters ?? (error instanceof PlanSourceParseError ? error.characters : 0)) > remaining) reject(new PlanInputBudgetError())
        else if (value) resolve(value)
        else reject(error)
      } }
      const cancelled = () => {
        reader.finish()
        // A submitted parse can be rejoined until settlement. A read with no readers can stop immediately.
        if (!entry.users.size && !entry.parsing && this.pending.get(key) === entry) {
          this.pending.delete(key)
          entry.stop.abort()
        }
      }
      entry.evicted = false
      entry.users.add(reader)
      signal.addEventListener('abort', cancelled, { once: true })
      if (signal.aborted) cancelled()
    })
  }
  layout(scope: string, topology: string): PlanLayout | undefined { return this.layouts.get(JSON.stringify([scope, topology])) }
  rememberLayout(scope: string, topology: string, value: PlanLayout, sources: readonly PlanSource[], epoch = this.epoch): void {
    if (this.disposed || epoch !== this.epoch) return
    const key = JSON.stringify([scope, topology])
    this.layouts.set(key, { scope, value, nodes: value.nodes.length, units: key.length + value.nodes.length * 80 + value.edges.length * 160,
      results: sources.flatMap(source => source.result ? [resultKey(source.result)] : []) })
  }
  view(identity: string): SavedPlanView | undefined { return this.views.get(identity)?.view }
  requestXml(documentId: string, target: PlanXmlTarget): void {
    this.xmlTargets.delete(documentId); this.xmlTargets.set(documentId, { ...target })
    if (this.xmlTargets.size > 64) this.xmlTargets.delete(this.xmlTargets.keys().next().value!)
  }
  takeXml(documentId: string): PlanXmlTarget | undefined { const target = this.xmlTargets.get(documentId); this.xmlTargets.delete(documentId); return target }
  rememberView(scope: string, identity: string, view: SavedPlanView): void {
    if (this.disposed) return
    this.views.delete(identity); this.views.set(identity, { scope, view })
    if (this.views.size > 64) this.views.delete(this.views.keys().next().value!)
  }
  watchDocument(scope: string, watch: (changed: () => void) => Disposable): void {
    if (!this.documents.has(scope)) this.documents.set(scope, watch(() => this.forgetScope(scope)))
  }
  private invalidate(matches: (entry: { scope: string; results: string[] }) => boolean): void {
    this.epoch++
    this.parsed.drop(matches); this.layouts.drop(matches)
    for (const load of this.loads) if (matches(load)) load.stop.abort()
    for (const [key, entry] of this.pending) if (matches(entry)) { this.pending.delete(key); entry.stop.abort() }
  }
  // Hidden comparisons release materialized models but can rejoin a parse already submitted.
  evict(scope: string): void {
    this.epoch++
    for (const entry of this.pending.values()) if (entry.scope === scope) entry.evicted = true
    this.parsed.drop(entry => entry.scope === scope); this.layouts.drop(entry => entry.scope === scope)
  }
  forgetScope(scope: string): void { this.invalidate(entry => entry.scope === scope) }
  close(scope: string): void {
    this.xmlTargets.delete(scope)
    this.forgetScope(scope)
    this.documents.get(scope)?.dispose(); this.documents.delete(scope)
    for (const [key, entry] of this.views) if (entry.scope === scope) this.views.delete(key)
  }
  release(keys: readonly ResultKey[]): void {
    const released = new Set(keys.map(resultKey))
    this.invalidate(entry => entry.results.some(key => released.has(key)))
  }
  clear(): void { this.invalidate(() => true) }
  get stats() { return { parsed: this.parsed.stats, layouts: this.layouts.stats, pending: this.reads.pending } }
  dispose(): void { this.disposed = true; this.layoutWorkers.dispose(); this.clear(); this.views.clear(); this.xmlTargets.clear(); for (const watcher of this.documents.values()) watcher.dispose(); this.documents.clear() }
}
