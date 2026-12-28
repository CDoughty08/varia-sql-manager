import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { VariaApi } from '../../../shared/contracts'
import { DEFAULT_EXPAND_STAR_CAP, expandStarTarget, findStarsInQuery } from '../../../shared/completion/expand-star'
import { LookupCache } from '../../../shared/completion/lookup-cache'
import type { IndexLookup } from '../../../shared/completion/model'
import { analyzeBigQueryCostHygieneResult, resolveTablePath, type CostHygieneAnalysisResult, type CostHygieneHint } from '../../../shared/googlesql/cost-hygiene'
import type { LanguageLookupAnswer, LanguageLookupPath } from '../../../shared/language-lookup'
import { languageLimits } from '../../../shared/language-service'
import type { SettingKey, SettingValue } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { documentProvider, isQueryDocument } from '../documents'
import { bigQueryStarSession, captureStarEditor, isModelReadOnly, prepareStarEdit, starEditor, type BigQueryStarQueries, type ExpandStarConfirmArgs, type QuickFixMonaco } from '../editor/sql-quick-fixes'
import type { IndexStateStore } from '../languages/IndexCompletionService'
import type { ConnectionService, LiveConnection } from '../services/connections'
import { isBigQueryConnection, isLiveConnection } from '../services/connection-availability'
import type { DocumentService } from '../services/documents'

export const costHygieneMarkerOwner = 'varia.googlesql.costHygiene'
export const costHygieneDebounceMs = 500

export type TabCostHygieneState = CostHygieneAnalysisResult
export type CostHygieneSnapshot = ReadonlyMap<string, TabCostHygieneState>

type Settings = { get<K extends SettingKey>(key: K): SettingValue<K>; subscribe(listener: () => void): () => void }
type HygieneMonaco = Pick<typeof Monaco, 'MarkerSeverity'> & QuickFixMonaco & {
  editor: Pick<typeof Monaco.editor, 'setModelMarkers'> & QuickFixMonaco['editor']
}

export interface BigQueryCostHygieneDeps {
  readonly queries?: BigQueryStarQueries
  readonly api: Pick<VariaApi, 'languageLookup'>
  readonly documents: Pick<DocumentService, 'get' | 'getModel' | 'getSnapshot' | 'subscribe' | 'revealLine' | 'revision'> & Partial<Pick<DocumentService, 'modelFor' | 'activeEditors'>>
  readonly connections: Pick<ConnectionService, 'get' | 'isLive' | 'subscribe'> & Partial<Pick<ConnectionService, 'bindingRevision'>>
  readonly settings: Settings
  readonly monaco: HygieneMonaco
  readonly indexState?: IndexStateStore
  readonly confirmExpandStar?: (args: ExpandStarConfirmArgs) => Promise<unknown> | void
  readonly notify?: (message: string, severity?: 'info' | 'warning' | 'error') => void
  readonly schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  /** Whether the query waits at its own prompt (taking the focus to it): its text and caret stay as they are,
   *  for the run it asks about sends the text it had. */
  readonly holds?: (tabId: string) => boolean
}

interface Entry {
  readonly id: string
  readonly model: Monaco.editor.ITextModel
  readonly content: Disposable
  key: string
  timer?: ReturnType<typeof setTimeout>
  revision: number
  published?: { revision: number; version: number; answers: WeakSet<LanguageLookupAnswer> }
  attachment: number
  lastMarkersSig: string
}

function statesEqual(a: TabCostHygieneState | undefined, b: TabCostHygieneState | undefined): boolean {
  const lenA = a?.hints.length ?? 0
  const lenB = b?.hints.length ?? 0
  if (lenA !== lenB || a?.limited !== b?.limited) return false
  if ((a?.totalHints ?? 0) !== (b?.totalHints ?? 0)) return false
  if (lenA === 0) return true
  for (let i = 0; i < lenA; i++) {
    const x = a!.hints[i], y = b!.hints[i]
    if (x.code !== y.code || x.severity !== y.severity || x.span.start !== y.span.start || x.span.end !== y.span.end
      || x.message !== y.message || x.detail !== y.detail || x.editorDetail !== y.editorDetail || x.tableName !== y.tableName
      || x.column !== y.column || x.leadingColumn !== y.leadingColumn || x.starLabel !== y.starLabel
      || x.starSite?.start !== y.starSite?.start || x.starSite?.end !== y.starSite?.end
      || x.starSite?.qualified !== y.starSite?.qualified || x.starSite?.usesDefaults !== y.starSite?.usesDefaults) {
      return false
    }
  }
  return true
}

/**
 * Watches BigQuery query tabs and runs free metadata-based cost-hygiene analysis against Varia's cached
 * `language.lookup` index (0 bytes billed). Emits calm Monaco `Hint`/`Info` markers under
 * `varia.googlesql.costHygiene` and publishes per-tab hints for `BigQueryCostChip`'s popover.
 */
export class BigQueryCostHygieneService extends SnapshotStore<CostHygieneSnapshot> implements Disposable {
  private readonly entries = new Map<string, Entry>()
  private readonly caches = new Map<string, LookupCache>()
  private readonly indexSignatures = new Map<string, string>()
  private readonly subscriptions: (() => void)[] = []
  private disposed = false

  constructor(private readonly deps: BigQueryCostHygieneDeps) {
    super(new Map())
    const reconcile = () => this.reconcile()
    this.subscriptions.push(
      deps.documents.subscribe(reconcile),
      deps.connections.subscribe(reconcile),
      deps.settings.subscribe(reconcile)
    )
    if (deps.queries) this.subscriptions.push(deps.queries.subscribe(reconcile))
    if (deps.indexState) {
      this.syncIndexState()
      this.subscriptions.push(deps.indexState.subscribe(() => this.syncIndexState()))
    }
    this.reconcile()
  }

  private enabled(): boolean {
    return this.deps.settings.get('textEditor.googleSql.costHygieneHints') !== false
  }

  private target(id: string) {
    const doc = this.deps.documents.get(id)
    if (!doc || !isQueryDocument(doc) || doc.multiMode || documentProvider(doc) !== 'bigquery') return undefined
    if (!doc.connectionId || !this.deps.connections.isLive(doc.connectionId)) return undefined
    const connection = this.deps.connections.get(doc.connectionId)
    if (!connection || !isLiveConnection(connection) || !isBigQueryConnection(connection)) return undefined
    const project = connection.options.provider === 'bigquery' ? connection.options.project : connection.server
    const dataset = /^\w{1,1024}$/.test(doc.database) ? doc.database : undefined
    // Only whether the defaults hold changes what the check finds: a key with the runs in it would clear the badge and marks at each one.
    const { implicit } = bigQueryStarSession(this.deps.queries, id, doc.bigQueryMode ?? this.deps.settings.get('queryExecution.bigQuery.queryMode'))
    return { connection, project, dataset, implicit, defaults: implicit ? { project, dataset } : {}, uncertain: implicit ? undefined : { project, dataset } }
  }

  private cacheKey(connection: LiveConnection): string {
    return `${connection.id}:${connection.generation}:${this.deps.connections.bindingRevision?.(connection) ?? 0}`
  }

  private keyFor(tabId: string, target: NonNullable<ReturnType<BigQueryCostHygieneService['target']>>): string {
    const doc = this.deps.documents.get(tabId)
    return JSON.stringify([this.cacheKey(target.connection), target.project, target.dataset, doc?.targetId, target.implicit])
  }

  private syncIndexState(): void {
    if (this.disposed || !this.deps.indexState) return
    const indexes = this.deps.indexState.getSnapshot().indexes
    for (const connectionId of this.indexSignatures.keys()) {
      if (!indexes[connectionId]) {
        this.indexSignatures.delete(connectionId)
        this.clearConnectionCache(connectionId)
      }
    }
    for (const [connectionId, entry] of Object.entries(indexes)) {
      const sig = JSON.stringify([entry?.requestId, entry?.status?.state, entry?.status?.objects, entry?.status?.builtAt,
        entry?.status?.stale, entry?.status?.staleMark, entry?.error])
      if (this.indexSignatures.get(connectionId) !== sig) {
        this.indexSignatures.set(connectionId, sig)
        this.clearConnectionCache(connectionId)
      }
    }
  }

  clearConnectionCache(connectionId: string): void {
    const prefix = `${connectionId}:`
    for (const [key, cache] of this.caches) {
      if (key.startsWith(prefix)) cache.clear()
    }
    if (this.disposed || !this.enabled()) return
    for (const entry of this.entries.values()) {
      if (this.target(entry.id)?.connection.id === connectionId) this.scheduleAnalysis(entry, 150)
    }
  }

  private lookupFor(connection: LiveConnection, cacheOnly = false): IndexLookup {
    const key = this.cacheKey(connection)
    let cache = this.caches.get(key)
    if (!cache) {
      cache = new LookupCache(async (requests: LanguageLookupPath[]) => {
        if (this.disposed || !this.deps.connections.isLive(connection.id)) return undefined
        const res = await this.deps.api.languageLookup({ connectionId: connection.id, requests }).catch(() => undefined)
        return res?.ok ? res.value : undefined
      })
      this.caches.set(key, cache)
    }
    return requests => cache!.lookup(requests, undefined, { cacheOnly })
  }

  private reconcile(): void {
    if (this.disposed) return
    const on = this.enabled()
    const open = new Set<string>()
    const liveKeys = new Set<string>()

    for (const doc of this.deps.documents.getSnapshot().documents) {
      const target = this.target(doc.id)
      const model = this.deps.documents.modelFor?.(doc.id, 'bigquery') ?? this.deps.documents.getModel(doc.id)
      if (!target || !model || model.isDisposed()) continue
      liveKeys.add(this.cacheKey(target.connection))
      if (!on) {
        this.clearTab(doc.id, model)
        continue
      }
      open.add(doc.id)
      let entry = this.entries.get(doc.id)
      if (entry?.model !== model) {
        if (entry) this.remove(entry)
        const id = doc.id
        const attached = model.onDidChangeAttached?.(() => {
          const cur = this.entries.get(id)
          if (cur?.model === model) cur.attachment++
        })
        const content = model.onDidChangeContent(() => {
          const cur = this.entries.get(id)
          if (cur?.model === model) this.scheduleAnalysis(cur, costHygieneDebounceMs)
        })
        entry = {
          id,
          model,
          key: '',
          revision: 0,
          lastMarkersSig: '',
          attachment: 0,
          content: { dispose() { attached?.dispose(); content.dispose() } }
        }
        this.entries.set(id, entry)
      }
      const key = this.keyFor(doc.id, target)
      if (entry.key !== key) {
        entry.key = key
        this.scheduleAnalysis(entry, 50)
      }
    }

    for (const entry of [...this.entries.values()]) {
      if (!open.has(entry.id)) this.remove(entry)
    }
    for (const key of [...this.caches.keys()]) {
      if (!liveKeys.has(key)) this.caches.delete(key)
    }
  }

  private scheduleAnalysis(entry: Entry, delayMs: number): void {
    entry.revision++
    if (entry.published) {
      entry.published = undefined
      this.clearTab(entry.id, entry.model)
    }
    clearTimeout(entry.timer)
    entry.timer = undefined
    if (!this.enabled()) {
      this.clearTab(entry.id, entry.model)
      return
    }
    const schedule = this.deps.schedule ?? ((cb, ms) => setTimeout(cb, ms))
    const timer = schedule(() => {
      if (entry.timer !== timer) return
      entry.timer = undefined
      void this.analyzeNow(entry)
    }, delayMs)
    entry.timer = timer
  }

  /** Runs analysis immediately for `tabId` (also useful in tests/smoke). */
  async refreshTab(tabId: string): Promise<readonly CostHygieneHint[]> {
    const entry = this.entries.get(tabId)
    if (!entry) return []
    return this.analyzeNow(entry)
  }

  private async analyzeNow(entry: Entry): Promise<readonly CostHygieneHint[]> {
    if (this.disposed || this.entries.get(entry.id) !== entry || entry.model.isDisposed()) return []
    if (!this.enabled()) {
      this.clearTab(entry.id, entry.model)
      return []
    }
    const target = this.target(entry.id)
    if (!target) {
      this.clearTab(entry.id, entry.model)
      return []
    }
    if (this.keyFor(entry.id, target) !== entry.key) return []
    const sql = entry.model.getValue()
    if (!sql.trim() || sql.length > languageLimits.documentCharacters) {
      this.clearTab(entry.id, entry.model)
      return []
    }
    const revision = entry.revision
    const version = entry.model.getVersionId()
    const lookup = this.lookupFor(target.connection)
    // Another tab can repopulate the same path after expiry. Only the answers behind this
    // publication can authorize an editor action. Keep no metadata alive beyond the cache.
    const answers = new WeakSet<LanguageLookupAnswer>()
    let result: CostHygieneAnalysisResult
    try {
      result = await analyzeBigQueryCostHygieneResult(sql, target.defaults, async requests => {
        const batch = await lookup(requests)
        for (const answer of batch ?? []) answers.add(answer)
        return batch
      }, target.uncertain)
    } catch {
      if (!this.disposed && this.entries.get(entry.id) === entry && !entry.model.isDisposed() && entry.revision === revision && entry.model.getVersionId() === version) {
        this.clearTab(entry.id, entry.model)
      }
      return []
    }
    if (this.disposed || this.entries.get(entry.id) !== entry || entry.model.isDisposed() || entry.revision !== revision || entry.model.getVersionId() !== version) {
      return []
    }
    const live = this.target(entry.id)
    if (!live || this.keyFor(entry.id, live) !== entry.key) return []
    entry.published = { revision, version, answers }
    this.applyMarkers(entry, result.hints, version)
    this.put(entry.id, result)
    // Identical results keep the previous snapshot. Actions are bound to its published entries.
    return this.getSnapshot().get(entry.id)?.hints ?? []
  }

  private applyMarkers(entry: Entry, hints: readonly CostHygieneHint[], version: number): void {
    const model = entry.model
    const markers: Monaco.editor.IMarkerData[] = hints.map(hint => {
      const start = model.getPositionAt(hint.span.start)
      const end = model.getPositionAt(Math.max(hint.span.end, hint.span.start + 1))
      return {
        startLineNumber: start.lineNumber,
        startColumn: start.column,
        endLineNumber: end.lineNumber,
        endColumn: end.column,
        message: [hint.message, hint.detail, hint.editorDetail].filter(Boolean).join(' '),
        severity: hint.severity === 'info' ? this.deps.monaco.MarkerSeverity.Info : this.deps.monaco.MarkerSeverity.Hint,
        source: 'BigQuery cost hygiene',
        code: hint.code,
        modelVersionId: version
      }
    })
    const sig = markers.length === 0
      ? ''
      : markers.map(m => `${m.code}:${m.severity}:${m.startLineNumber}:${m.startColumn}:${m.endLineNumber}:${m.endColumn}:${m.message}`).join('\u0000')
    if (sig === entry.lastMarkersSig) return
    entry.lastMarkersSig = sig
    this.deps.monaco.editor.setModelMarkers(model, costHygieneMarkerOwner, markers)
  }

  /** Jumps the editor cursor to `hint`'s location in `tabId`. */
  revealHint(tabId: string, hint: CostHygieneHint): void {
    if (this.deps.holds?.(tabId)) return
    const entry = this.entries.get(tabId)
    if (!entry || entry.model.isDisposed()) return
    const pos = entry.model.getPositionAt(hint.span.start)
    this.deps.documents.revealLine(tabId, pos.lineNumber, this.deps.documents.revision(tabId), 'bigquery')
  }

  // A lookup can still serve a detailed table from a dataset marked stale after DDL.
  // The renderer has only a connection-wide stale count, so require a settled index.
  private freshIndex(connection: LiveConnection): boolean {
    const state = this.deps.indexState?.getSnapshot().indexes[connection.id]
    return state?.status?.state === 'ready' && !state.status.stale && !state.status.staleMark &&
      !state.requestId && !state.error && this.caches.get(this.cacheKey(connection))?.index === 'ready'
  }

  /** Read an existing publication only. Never refresh the advisory to satisfy an editor hint. */
  editableStars(tabId: string, model: Monaco.editor.ITextModel, editor: Monaco.editor.ICodeEditor): readonly CostHygieneHint[] {
    const entry = this.entries.get(tabId)
    if (this.disposed || !this.enabled() || !entry?.published || entry.model !== model || model.isDisposed() ||
      entry.revision !== entry.published.revision || model.getVersionId() !== entry.published.version ||
      editor.getModel() !== model || starEditor(this.deps.monaco, model) !== editor || isModelReadOnly(this.deps.monaco, model)) return []
    const bound = this.target(tabId)
    if (!bound || this.keyFor(tabId, bound) !== entry.key || !this.freshIndex(bound.connection)) return []
    return this.getSnapshot().get(tabId)?.hints.filter(hint => hint.code === 'select-star-wide' && hint.starSite) ?? []
  }

  /** One-click `Expand SELECT *` for a `select-star-wide` hint, reusing `src/shared/completion/expand-star.ts`.
   *  Routes `capExceeded` (>200 columns) through confirmation rather than blindly splicing, and notifies on any failure. */
  async expandStarHint(tabId: string, hint: CostHygieneHint, owner?: () => boolean): Promise<boolean> {
    const entry = this.entries.get(tabId)
    const target = this.target(tabId)
    if (!entry || !target || entry.model.isDisposed()) {
      this.deps.notify?.('Cannot expand SELECT *: the BigQuery tab is not connected.', 'warning')
      return false
    }
    const model = entry.model, editor = starEditor(this.deps.monaco, model)
    if (!editor) return false
    const sameEditor = captureStarEditor(editor)
    const { published, attachment } = entry
    const current = () => {
      // A prompt can open while the columns are looked up or the confirmation awaits a reply.
      if (this.disposed || this.deps.holds?.(tabId) || !published || !sameEditor() || !this.enabled() || model.isDisposed() ||
        owner && (!owner() || entry.published !== published) ||
        this.entries.get(tabId) !== entry || entry.attachment !== attachment ||
        entry.revision !== published.revision || model.getVersionId() !== published.version ||
        this.deps.documents.activeEditors && !this.deps.documents.activeEditors(tabId).some(owner => owner === editor) ||
        editor.getModel() !== model || !this.deps.monaco.editor.getEditors?.().includes(editor) ||
        (this.deps.documents.modelFor?.(tabId, 'bigquery') ?? this.deps.documents.getModel(tabId)) !== model ||
        !this.getSnapshot().get(tabId)?.hints.includes(hint) || isModelReadOnly(this.deps.monaco, model)) return false
      const bound = this.target(tabId)
      return !!bound && this.keyFor(tabId, bound) === entry.key && (!owner || this.freshIndex(bound.connection))
    }
    if (hint.code !== 'select-star-wide' || owner && !hint.starSite || !current()) return false
    const sql = model.getValue()
    if (sql.length > languageLimits.documentCharacters) return false
    const star = findStarsInQuery(sql, 'bigquery').find(s => s.span.start === hint.span.start && s.span.end === hint.span.end)
    if (!star) {
      this.deps.notify?.('Could not locate SELECT * in the query because the text changed.', 'info')
      return false
    }
    // Only the ordinary cost menu may refresh metadata. The editor shortcut consumes the
    // advisory's cache, even when the user leaves the query open beyond the cache lifetime.
    const lookup = this.lookupFor(target.connection, !!owner)
    let expired = false
    const expanded = await expandStarTarget(star, {
      dialect: 'bigquery',
      defaults: target.defaults,
      lookup: async requests => {
        if (!current()) return
        const answers = await lookup(requests)
        if (owner && (!answers || !answers.every(answer => published?.answers.has(answer)))) {
          expired = true
          return
        }
        return answers
      },
      maxColumns: DEFAULT_EXPAND_STAR_CAP,
      maxReplacementCharacters: languageLimits.documentCharacters - sql.length + star.span.end - star.span.start
    })
    if (!current()) return false
    // Preserve the normal confirmation window even when the lookup TTL elapses. A replacement
    // or eviction of any contributing table, including an alias disambiguator, voids the edit.
    const retained = () => {
      if (!owner) return true
      const cache = this.caches.get(this.cacheKey(target.connection))
      return !!published && !!cache && star.sources.every(source => {
        const path = source.kind === 'object' && resolveTablePath(source.parts, target.defaults)
        return !!path && cache.retainsLatest(path, published.answers)
      })
    }
    if (expired || !retained()) {
      this.deps.notify?.('The cached column list is no longer available. Use the editor Quick Fix to expand SELECT *.', 'info')
      return false
    }
    if ((expanded.status !== 'ok' && expanded.status !== 'capExceeded') || !expanded.replacement || expanded.budgetExceeded) {
      this.deps.notify?.(expanded.message ?? 'Could not expand SELECT * right now.', 'warning')
      return false
    }
    const valid = () => current() && retained()
    const handle = prepareStarEdit(this.deps.monaco, model, editor, star, sql.slice(star.span.start, star.span.end), expanded, valid)
    if (!this.deps.confirmExpandStar) {
      this.deps.notify?.('Use the editor Quick Fix to expand SELECT *.', 'warning')
      return false
    }
    // Both sizes take the regular Quick Fix path. Its deferred callback rechecks this owner before editing.
    const result = await this.deps.confirmExpandStar(handle)
    return result === 'applied' || result === true
  }

  private clearTab(id: string, model?: Monaco.editor.ITextModel): void {
    const entry = this.entries.get(id)
    if (model && !model.isDisposed() && (!entry || entry.lastMarkersSig !== '')) {
      if (entry) entry.lastMarkersSig = ''
      this.deps.monaco.editor.setModelMarkers(model, costHygieneMarkerOwner, [])
    }
    this.put(id, undefined)
  }

  private remove(entry: Entry): void {
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.content.dispose()
    this.entries.delete(entry.id)
    if (entry.lastMarkersSig !== '' && !entry.model.isDisposed()) {
      entry.lastMarkersSig = ''
      this.deps.monaco.editor.setModelMarkers(entry.model, costHygieneMarkerOwner, [])
    }
    this.put(entry.id, undefined)
  }

  private put(id: string, state: TabCostHygieneState | undefined): void {
    if (this.disposed) return
    const current = this.getSnapshot()
    const prev = current.get(id)
    if (statesEqual(prev, state)) return
    const next = new Map(current)
    if (state && (state.hints.length > 0 || state.limited)) next.set(id, state)
    else next.delete(id)
    this.publish(next)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const stop of this.subscriptions) stop()
    this.subscriptions.length = 0
    for (const entry of [...this.entries.values()]) this.remove(entry)
    this.caches.clear()
    this.clearListeners()
  }
}
