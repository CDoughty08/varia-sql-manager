import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { VariaApi } from '../../../shared/contracts'
import { DEFAULT_EXPAND_STAR_CAP, expandStarTarget, findStarsInQuery } from '../../../shared/completion/expand-star'
import { LookupCache } from '../../../shared/completion/lookup-cache'
import type { IndexLookup } from '../../../shared/completion/model'
import { analyzeBigQueryCostHygieneResult, type CostHygieneAnalysisResult, type CostHygieneHint } from '../../../shared/googlesql/cost-hygiene'
import type { LanguageLookupPath } from '../../../shared/language-lookup'
import { languageLimits } from '../../../shared/language-service'
import type { SettingKey, SettingValue } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { documentProvider, isQueryDocument } from '../documents'
import { applySingleUndoEdit, type ExpandStarConfirmArgs, type QuickFixMonaco } from '../editor/sql-quick-fixes'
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
  readonly api: Pick<VariaApi, 'languageLookup'>
  readonly documents: Pick<DocumentService, 'get' | 'getModel' | 'getSnapshot' | 'subscribe' | 'revealLine' | 'revision'> & Partial<Pick<DocumentService, 'modelFor'>>
  readonly connections: Pick<ConnectionService, 'get' | 'isLive' | 'subscribe'>
  readonly settings: Settings
  readonly monaco: HygieneMonaco
  readonly indexState?: IndexStateStore
  readonly confirmExpandStar?: (args: ExpandStarConfirmArgs) => Promise<unknown> | void
  readonly notify?: (message: string, severity?: 'info' | 'warning' | 'error') => void
  readonly schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  /** Whether the query waits at its BigQuery cost prompt (taking the focus to it): its text and caret stay as they are,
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
  lastMarkersSig: string
}

function statesEqual(a: TabCostHygieneState | undefined, b: TabCostHygieneState | undefined): boolean {
  const lenA = a?.hints.length ?? 0
  const lenB = b?.hints.length ?? 0
  if (lenA !== lenB) return false
  if ((a?.totalHints ?? 0) !== (b?.totalHints ?? 0)) return false
  if (lenA === 0) return true
  for (let i = 0; i < lenA; i++) {
    const x = a!.hints[i], y = b!.hints[i]
    if (x.code !== y.code || x.severity !== y.severity || x.span.start !== y.span.start || x.span.end !== y.span.end
      || x.message !== y.message || x.detail !== y.detail || x.tableName !== y.tableName
      || x.column !== y.column || x.leadingColumn !== y.leadingColumn || x.starLabel !== y.starLabel) {
      return false
    }
  }
  return true
}

function cacheKey(connection: LiveConnection): string {
  return `${connection.id}:${connection.generation}`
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
    if (deps.indexState) {
      this.syncIndexState()
      this.subscriptions.push(deps.indexState.subscribe(() => this.syncIndexState()))
    }
    this.reconcile()
  }

  private enabled(): boolean {
    return this.deps.settings.get('textEditor.googleSql.costHygieneHints') !== false
  }

  private target(id: string): { readonly connection: LiveConnection; readonly project: string; readonly dataset?: string } | undefined {
    const doc = this.deps.documents.get(id)
    if (!doc || !isQueryDocument(doc) || doc.multiMode || documentProvider(doc) !== 'bigquery') return undefined
    if (!doc.connectionId || !this.deps.connections.isLive(doc.connectionId)) return undefined
    const connection = this.deps.connections.get(doc.connectionId)
    if (!connection || !isLiveConnection(connection) || !isBigQueryConnection(connection)) return undefined
    const project = connection.options.provider === 'bigquery' ? connection.options.project : connection.server
    const dataset = /^\w{1,1024}$/.test(doc.database) ? doc.database : undefined
    return { connection, project, ...dataset ? { dataset } : {} }
  }

  private syncIndexState(): void {
    if (this.disposed || !this.deps.indexState) return
    const indexes = this.deps.indexState.getSnapshot().indexes
    let anyChanged = false
    for (const [connectionId, entry] of Object.entries(indexes)) {
      const sig = `${entry?.status?.state ?? ''}:${entry?.status?.objects ?? 0}:${entry?.status?.builtAt ?? ''}`
      if (this.indexSignatures.get(connectionId) !== sig) {
        this.indexSignatures.set(connectionId, sig)
        this.clearConnectionCache(connectionId)
        anyChanged = true
      }
    }
    if (anyChanged) this.reanalyzeAll()
  }

  clearConnectionCache(connectionId: string): void {
    const prefix = `${connectionId}:`
    for (const [key, cache] of this.caches) {
      if (key.startsWith(prefix)) cache.clear()
    }
    this.reanalyzeAll()
  }

  private reanalyzeAll(): void {
    if (this.disposed || !this.enabled()) return
    for (const entry of this.entries.values()) this.scheduleAnalysis(entry, 150)
  }

  private lookupFor(connection: LiveConnection): IndexLookup {
    const key = cacheKey(connection)
    let cache = this.caches.get(key)
    if (!cache) {
      cache = new LookupCache(async (requests: LanguageLookupPath[]) => {
        if (this.disposed || !this.deps.connections.isLive(connection.id)) return undefined
        const res = await this.deps.api.languageLookup({ connectionId: connection.id, requests }).catch(() => undefined)
        return res?.ok ? res.value : undefined
      })
      this.caches.set(key, cache)
    }
    return requests => cache!.lookup(requests)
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
      liveKeys.add(cacheKey(target.connection))
      if (!on) {
        this.clearTab(doc.id, model)
        continue
      }
      open.add(doc.id)
      let entry = this.entries.get(doc.id)
      if (entry?.model !== model) {
        if (entry) this.remove(entry)
        const id = doc.id
        entry = {
          id,
          model,
          key: '',
          revision: 0,
          lastMarkersSig: '',
          content: model.onDidChangeContent(() => {
            const cur = this.entries.get(id)
            if (cur?.model === model) this.scheduleAnalysis(cur, costHygieneDebounceMs)
          })
        }
        this.entries.set(id, entry)
      }
      const key = `${cacheKey(target.connection)}|${target.dataset ?? ''}`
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
    const sql = entry.model.getValue()
    if (!sql.trim() || sql.length > languageLimits.documentCharacters) {
      this.clearTab(entry.id, entry.model)
      return []
    }
    const revision = entry.revision
    const version = entry.model.getVersionId()
    const lookup = this.lookupFor(target.connection)
    let result: CostHygieneAnalysisResult
    try {
      result = await analyzeBigQueryCostHygieneResult(sql, { project: target.project, dataset: target.dataset }, lookup)
    } catch {
      if (!this.disposed && this.entries.get(entry.id) === entry && !entry.model.isDisposed() && entry.revision === revision && entry.model.getVersionId() === version) {
        this.clearTab(entry.id, entry.model)
      }
      return []
    }
    if (this.disposed || this.entries.get(entry.id) !== entry || entry.model.isDisposed() || entry.revision !== revision || entry.model.getVersionId() !== version) {
      return []
    }
    this.applyMarkers(entry, result.hints, version)
    this.put(entry.id, result)
    return result.hints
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
        message: `${hint.message} ${hint.detail}`,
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

  /** One-click `Expand SELECT *` for a `select-star-wide` hint, reusing `src/shared/completion/expand-star.ts`.
   *  Routes `capExceeded` (>200 columns) through confirmation rather than blindly splicing, and notifies on any failure. */
  async expandStarHint(tabId: string, hint: CostHygieneHint): Promise<boolean> {
    if (this.deps.holds?.(tabId)) return false
    const entry = this.entries.get(tabId)
    const target = this.target(tabId)
    if (!entry || !target || entry.model.isDisposed()) {
      this.deps.notify?.('Cannot expand SELECT *: the BigQuery tab is not connected.', 'warning')
      return false
    }
    const model = entry.model
    const version = model.getVersionId()
    const sql = model.getValue()
    const stars = findStarsInQuery(sql, 'bigquery')
    const star = stars.find(s => s.span.start === hint.span.start && s.span.end === hint.span.end)
      ?? stars.find(s => s.span.start <= hint.span.start && s.span.end >= hint.span.end)
    if (!star) {
      this.deps.notify?.('Could not locate SELECT * in the query because the text changed.', 'info')
      return false
    }
    const expanded = await expandStarTarget(star, {
      dialect: 'bigquery',
      defaults: { project: target.project, dataset: target.dataset },
      lookup: this.lookupFor(target.connection),
      maxColumns: DEFAULT_EXPAND_STAR_CAP
    })
    if (this.disposed || model.isDisposed()) return false
    if (model.getVersionId() !== version) {
      this.deps.notify?.('Skipped Expand SELECT * because the query changed.', 'info')
      return false
    }
    // Its prompt may have opened while the columns were looked up.
    if (this.deps.holds?.(tabId)) return false
    const start = model.getPositionAt(star.span.start)
    const end = model.getPositionAt(star.span.end)
    const starRange = {
      startLineNumber: start.lineNumber,
      startColumn: start.column,
      endLineNumber: end.lineNumber,
      endColumn: end.column
    }
    if (expanded.status === 'capExceeded' && expanded.replacement) {
      const label = star.qualifier ? star.label : 'SELECT *'
      const confirmArgs: ExpandStarConfirmArgs = {
        uri: model.uri.toString(),
        version,
        range: starRange,
        replacement: expanded.replacement,
        label,
        columnCount: expanded.columnCount,
        maxColumns: expanded.maxColumns
      }
      if (this.deps.confirmExpandStar) {
        const result = await this.deps.confirmExpandStar(confirmArgs)
        return result === 'applied' || result === true
      }
      this.deps.notify?.(`Expanding ${label} would insert ${expanded.columnCount} columns (above the ${expanded.maxColumns}-column limit). Use the editor Quick Fix (Ctrl+.) to confirm.`, 'warning')
      return false
    }
    if (expanded.status !== 'ok' || !expanded.replacement) {
      this.deps.notify?.(expanded.message ?? 'Could not expand SELECT * right now.', 'warning')
      return false
    }
    const outcome = applySingleUndoEdit(this.deps.monaco, model, version, {
      range: starRange,
      text: expanded.replacement
    })
    if (outcome === 'applied') return true
    if (outcome === 'readonly') this.deps.notify?.('Skipped Expand SELECT * because the editor is read-only.', 'info')
    else if (outcome === 'stale') this.deps.notify?.('Skipped Expand SELECT * because the query changed.', 'info')
    else this.deps.notify?.('Could not expand SELECT * right now.', 'warning')
    return false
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
    if (state && state.hints.length > 0) next.set(id, state)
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
