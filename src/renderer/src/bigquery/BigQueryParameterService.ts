import {
  defaultValueForParameterType,
  validateBigQueryParameter,
  type BigQueryParameterScalarType,
  type BigQueryQueryParameter
} from '../../../shared/bigquery/parameters'
import { extractGoogleSqlParameters, type ExtractedGoogleSqlParameters } from '../../../shared/googlesql/parameters'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { documentProvider, isQueryDocument } from '../documents'
import type { DocumentService } from '../services/documents'

/** One parameter's session-only value binding held strictly in memory (never written to disk, Hot Exit, AutoRecover, or Query History). */
export interface BigQueryParameterBinding {
  readonly type: BigQueryParameterScalarType
  readonly isArray: boolean
  readonly isNull: boolean
  readonly value: string
  readonly arrayValues: readonly string[]
}

export interface TabParameterRow {
  readonly key: string
  readonly label: string
  readonly name?: string
  readonly index?: number
  readonly binding: BigQueryParameterBinding
  readonly error?: string
}

export interface TabBigQueryParametersState {
  readonly tabId: string
  readonly extracted: ExtractedGoogleSqlParameters
  readonly rows: readonly TabParameterRow[]
  readonly count: number
  readonly hasErrors: boolean
  readonly error?: string
  /** Monotonic counter bumped when execution is blocked due to invalid/mixed parameters so the popover opens cleanly. */
  readonly openRequestSeq: number
}

export type TabParametersSnapshot = ReadonlyMap<string, TabBigQueryParametersState>

export type BuiltParametersResult =
  | { readonly ok: true; readonly parameters?: BigQueryQueryParameter[]; readonly signature: string }
  | { readonly ok: false; readonly error: string }

interface TabEntry {
  readonly id: string
  model?: { getValue(): string; isDisposed(): boolean; onDidChangeContent(listener: () => void): Disposable }
  content?: Disposable
  /** Session-only value cache keyed by parameter key (lowercased name for named, `'pos:0'` for positional). */
  readonly bindings: Map<string, BigQueryParameterBinding>
  extracted: ExtractedGoogleSqlParameters
  openRequestSeq: number
}

const DEFAULT_BINDING: BigQueryParameterBinding = {
  type: 'STRING',
  isArray: false,
  isNull: false,
  value: '',
  arrayValues: []
}

function toWireParameter(row: TabParameterRow): BigQueryQueryParameter {
  const b = row.binding
  if (b.isNull) {
    return {
      ...row.name !== undefined ? { name: row.name } : {},
      type: b.type,
      ...b.isArray ? { isArray: true } : {},
      isNull: true
    }
  }
  if (b.isArray) {
    return {
      ...row.name !== undefined ? { name: row.name } : {},
      type: b.type,
      isArray: true,
      arrayValues: [...b.arrayValues]
    }
  }
  return {
    ...row.name !== undefined ? { name: row.name } : {},
    type: b.type,
    value: b.value
  }
}

function buildState(entry: TabEntry): TabBigQueryParametersState {
  const { extracted } = entry
  const rows: TabParameterRow[] = []
  if (extracted.mode === 'named' || extracted.mode === 'mixed') {
    for (const item of extracted.named) {
      const key = `named:${item.key}`
      const binding = entry.bindings.get(key) ?? DEFAULT_BINDING
      const error = validateBigQueryParameter(toWireParameter({ key, label: `@${item.name}`, name: item.name, binding }))
      rows.push({ key, label: `@${item.name}`, name: item.name, binding, ...error ? { error } : {} })
    }
  }
  if (extracted.mode === 'positional' || extracted.mode === 'mixed') {
    for (const item of extracted.positional) {
      const key = `pos:${item.index}`
      const binding = entry.bindings.get(key) ?? DEFAULT_BINDING
      const error = validateBigQueryParameter(toWireParameter({ key, label: item.label, index: item.index, binding }))
      rows.push({ key, label: item.label, index: item.index, binding, ...error ? { error } : {} })
    }
  }
  const firstRowError = rows.find(r => r.error)?.error
  const error = extracted.error ?? firstRowError
  return {
    tabId: entry.id,
    extracted,
    rows,
    count: rows.length,
    hasErrors: Boolean(error),
    ...error ? { error } : {},
    openRequestSeq: entry.openRequestSeq
  }
}

/**
 * Strictly session-only in-memory store for BigQuery `@param` and `?` query parameter values.
 * Parameter values are NEVER persisted to Hot Exit, AutoRecover, Query History, or disk, and are discarded when the tab closes.
 */
export class BigQueryParameterService extends SnapshotStore<TabParametersSnapshot> implements Disposable {
  private readonly entries = new Map<string, TabEntry>()
  private readonly stopDocuments: () => void
  private readonly changeListeners = new Set<(tabId: string) => void>()
  private disposed = false

  constructor(private readonly documents: Pick<DocumentService, 'get' | 'getModel' | 'getSnapshot' | 'subscribe'> & Partial<Pick<DocumentService, 'modelFor'>>) {
    super(new Map())
    this.stopDocuments = documents.subscribe(() => this.reconcile())
    this.reconcile()
  }

  /** Notifies listeners (e.g. `BigQueryCostService`) when a tab's parameter values or types change so dry-run refreshes cleanly. */
  onDidChangeParameters(listener: (tabId: string) => void): Disposable {
    this.changeListeners.add(listener)
    return { dispose: () => { this.changeListeners.delete(listener) } }
  }

  private emitChange(tabId: string): void {
    for (const listener of this.changeListeners) listener(tabId)
  }

  private reconcile(): void {
    if (this.disposed) return
    const open = new Set<string>()
    let changed = false

    for (const doc of this.documents.getSnapshot().documents) {
      if (!isQueryDocument(doc) || doc.multiMode || documentProvider(doc) !== 'bigquery') continue
      const model = this.documents.modelFor?.(doc.id, 'bigquery') ?? this.documents.getModel(doc.id)
      if (!model || model.isDisposed()) continue
      open.add(doc.id)
      let entry = this.entries.get(doc.id)
      if (!entry) {
        entry = {
          id: doc.id,
          bindings: new Map(),
          extracted: extractGoogleSqlParameters(model.getValue()),
          openRequestSeq: 0
        }
        this.entries.set(doc.id, entry)
        changed = true
      }
      if (entry.model !== model) {
        entry.content?.dispose()
        entry.model = model
        const id = doc.id
        entry.content = model.onDidChangeContent(() => {
          const cur = this.entries.get(id)
          if (!cur || cur.model !== model || model.isDisposed()) return
          cur.extracted = extractGoogleSqlParameters(model.getValue())
          this.publishEntry(cur)
        })
        entry.extracted = extractGoogleSqlParameters(model.getValue())
        changed = true
      }
    }

    for (const [id, entry] of [...this.entries]) {
      if (!open.has(id)) {
        entry.content?.dispose()
        entry.bindings.clear()
        this.entries.delete(id)
        changed = true
      }
    }

    if (changed) this.publishAll()
  }

  private publishEntry(entry: TabEntry): void {
    if (this.disposed) return
    const next = new Map(this.getSnapshot())
    next.set(entry.id, buildState(entry))
    this.publish(next)
  }

  private publishAll(): void {
    if (this.disposed) return
    const next = new Map<string, TabBigQueryParametersState>()
    for (const entry of this.entries.values()) {
      next.set(entry.id, buildState(entry))
    }
    this.publish(next)
  }

  stateFor(tabId: string | undefined): TabBigQueryParametersState | undefined {
    return tabId ? this.getSnapshot().get(tabId) : undefined
  }

  /** Updates one parameter binding in memory for `tabId`. */
  updateBinding(tabId: string, key: string, patch: Partial<BigQueryParameterBinding>): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    const prev = entry.bindings.get(key) ?? DEFAULT_BINDING
    let next: BigQueryParameterBinding = { ...prev, ...patch }
    if (patch.type !== undefined && patch.type !== prev.type && patch.value === undefined && !next.isArray && !next.isNull) {
      if (validateBigQueryParameter({ type: patch.type, value: next.value })) {
        next = { ...next, value: defaultValueForParameterType(patch.type) }
      }
    }
    if (patch.isArray === true && !prev.isArray && patch.arrayValues === undefined) {
      next = { ...next, arrayValues: prev.value.trim() ? [prev.value] : [] }
    }
    entry.bindings.set(key, next)
    this.publishEntry(entry)
    this.emitChange(tabId)
  }

  /** Resets all in-memory parameter bindings for `tabId` back to defaults. */
  clearTab(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    entry.bindings.clear()
    this.publishEntry(entry)
    this.emitChange(tabId)
  }

  /** Signals the tab's `ParameterPopover` to open (e.g. when Execute is blocked by mixed-mode or invalid parameter values). */
  requestOpen(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    entry.openRequestSeq++
    this.publishEntry(entry)
  }

  /**
   * Builds the bounded wire payload for `sql` (e.g. full document or selected slice) using the tab's in-memory bindings.
   * Rejects mixed `NAMED` + `POSITIONAL` mode or invalid scalar/array values before any dry-run or execution leaves the renderer.
   */
  buildForSql(tabId: string, sql: string): BuiltParametersResult {
    const extracted = extractGoogleSqlParameters(sql)
    if (extracted.mode === 'none') {
      return { ok: true, signature: '' }
    }
    if (extracted.mode === 'mixed') {
      return { ok: false, error: extracted.error ?? 'Cannot mix named (@param) and positional (?) parameters.' }
    }
    const entry = this.entries.get(tabId)
    const bindings = entry?.bindings
    const wire: BigQueryQueryParameter[] = []
    if (extracted.mode === 'named') {
      for (const item of extracted.named) {
        const key = `named:${item.key}`
        const binding = bindings?.get(key) ?? DEFAULT_BINDING
        const param = toWireParameter({ key, label: `@${item.name}`, name: item.name, binding })
        const err = validateBigQueryParameter(param)
        if (err) return { ok: false, error: `Parameter @${item.name}: ${err}` }
        wire.push(param)
      }
    } else {
      for (const item of extracted.positional) {
        const key = `pos:${item.index}`
        const binding = bindings?.get(key) ?? DEFAULT_BINDING
        const param = toWireParameter({ key, label: item.label, index: item.index, binding })
        const err = validateBigQueryParameter(param)
        if (err) return { ok: false, error: `Parameter ${item.label}: ${err}` }
        wire.push(param)
      }
    }
    return { ok: true, parameters: wire, signature: JSON.stringify(wire) }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopDocuments()
    for (const entry of this.entries.values()) {
      entry.content?.dispose()
      entry.bindings.clear()
    }
    this.entries.clear()
    this.changeListeners.clear()
    this.clearListeners()
  }
}
