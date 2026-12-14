import {
  bigQueryParameterLimits,
  defaultValueForParameterType,
  validateBigQueryParameter,
  type BigQueryParameterScalarType,
  type BigQueryQueryParameter
} from '../../../shared/bigquery/parameters'
import { extractGoogleSqlParameters, type ExtractedGoogleSqlParameters } from '../../../shared/googlesql/parameters'
import type { LineMapSegment } from '../../../shared/statement-scope'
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
  /** Tab-level error (mixed mode, >128 parameters, or >262,144 total value chars) shown in the popover banner. */
  readonly globalError?: string
  /** Monotonic counter bumped when execution is blocked due to invalid/mixed parameters so the popover opens cleanly. */
  readonly openRequestSeq: number
}

export type TabParametersSnapshot = ReadonlyMap<string, TabBigQueryParametersState>

export type BuiltParametersResult =
  | { readonly ok: true; readonly parameters?: BigQueryQueryParameter[]; readonly signature: string }
  | { readonly ok: false; readonly error: string }

export interface BigQueryParameterSliceContext {
  readonly startLine?: number
  readonly startColumn?: number
  readonly lineMap?: readonly LineMapSegment[]
  readonly positionalOffset?: number
}

interface TabEntry {
  readonly id: string
  connectionId?: string
  model?: { getValue(): string; isDisposed(): boolean; onDidChangeContent(listener: () => void): Disposable }
  content?: Disposable
  /** Session-only value cache keyed by parameter key (lowercased name for named, `'pos:0'` for positional). */
  readonly bindings: Map<string, BigQueryParameterBinding>
  extracted: ExtractedGoogleSqlParameters
  openRequestSeq: number
}

/** Converts 1-based `(line, column)` to a 0-based character offset in `text`. */
function offsetAtLineColumn(text: string, line: number, column: number): number {
  if (line <= 1) return Math.min(text.length, Math.max(0, column - 1))
  let curLine = 1
  let idx = 0
  while (idx < text.length && curLine < line) {
    if (text.charCodeAt(idx) === 10) curLine++
    idx++
  }
  return Math.min(text.length, idx + Math.max(0, column - 1))
}

/** Converts a 0-based character offset in `text` to 1-based `(line, column)`. */
function lineColumnAtOffset(text: string, offset: number): { readonly line: number; readonly column: number } {
  const limit = Math.min(text.length, Math.max(0, offset))
  let line = 1
  let lineStart = 0
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  return { line, column: limit - lineStart + 1 }
}

/** Counts how many GoogleSQL positional `?` parameters appear in `fullSql` strictly before 1-based `(startLine, startColumn)`. */
export function positionalOffsetBefore(fullSql: string, startLine: number, startColumn: number): number {
  if (!fullSql || (startLine <= 1 && startColumn <= 1)) return 0
  const cut = offsetAtLineColumn(fullSql, startLine, startColumn)
  if (cut <= 0) return 0
  return extractGoogleSqlParameters(fullSql.slice(0, cut)).positional.length
}

function mapEffectiveOffsetToDocument(
  fullSql: string,
  sliceSql: string,
  sliceOffset: number,
  lineMap: readonly LineMapSegment[],
  fallbackStartColumn: number
): number | undefined {
  const { line: effLine, column: effCol } = lineColumnAtOffset(sliceSql, sliceOffset)
  for (const seg of lineMap) {
    if (effLine >= seg.effectiveStartLine && effLine < seg.effectiveStartLine + seg.lineCount) {
      const srcLine = seg.sourceStartLine + (effLine - seg.effectiveStartLine)
      const colBias = effLine === seg.effectiveStartLine ? (seg.sourceStartColumn ?? (seg === lineMap[0] ? fallbackStartColumn : 1)) : 1
      const srcCol = effCol + Math.max(0, colBias - 1)
      return offsetAtLineColumn(fullSql, srcLine, srcCol)
    }
  }
  return undefined
}

function wireValueChars(param: BigQueryQueryParameter): number {
  if (param.isNull) return 0
  if (param.isArray) {
    let sum = 0
    for (const item of param.arrayValues ?? []) sum += item.length
    return sum
  }
  return param.value?.length ?? 0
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
  let totalValueChars = 0
  if (extracted.mode === 'named' || extracted.mode === 'mixed') {
    for (const item of extracted.named) {
      const key = `named:${item.key}`
      const binding = entry.bindings.get(key) ?? DEFAULT_BINDING
      const wire = toWireParameter({ key, label: `@${item.name}`, name: item.name, binding })
      totalValueChars += wireValueChars(wire)
      const nameError = item.name.length > bigQueryParameterLimits.maxNameChars
        ? `Parameter name exceeds ${bigQueryParameterLimits.maxNameChars} characters.`
        : undefined
      const error = nameError ?? validateBigQueryParameter(wire)
      rows.push({ key, label: `@${item.name}`, name: item.name, binding, ...error ? { error } : {} })
    }
  }
  if (extracted.mode === 'positional' || extracted.mode === 'mixed') {
    for (const item of extracted.positional) {
      const key = `pos:${item.index}`
      const binding = entry.bindings.get(key) ?? DEFAULT_BINDING
      const wire = toWireParameter({ key, label: item.label, index: item.index, binding })
      totalValueChars += wireValueChars(wire)
      const error = validateBigQueryParameter(wire)
      rows.push({ key, label: item.label, index: item.index, binding, ...error ? { error } : {} })
    }
  }
  const countError = rows.length > bigQueryParameterLimits.maxCount
    ? `At most ${bigQueryParameterLimits.maxCount} query parameters are allowed.`
    : undefined
  const totalError = totalValueChars > bigQueryParameterLimits.maxTotalValueChars
    ? `Total parameter value size exceeds ${bigQueryParameterLimits.maxTotalValueChars.toLocaleString()} characters.`
    : undefined
  const firstRowError = rows.find(r => r.error)?.error
  const globalError = extracted.error ?? countError ?? totalError
  const error = globalError ?? firstRowError
  return {
    tabId: entry.id,
    extracted,
    rows,
    count: rows.length,
    hasErrors: Boolean(error),
    ...error ? { error } : {},
    ...globalError ? { globalError } : {},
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
    const clearedTabs: string[] = []

    for (const doc of this.documents.getSnapshot().documents) {
      if (!isQueryDocument(doc) || doc.multiMode || documentProvider(doc) !== 'bigquery') continue
      const model = this.documents.modelFor?.(doc.id, 'bigquery') ?? this.documents.getModel(doc.id)
      if (!model || model.isDisposed()) continue
      open.add(doc.id)
      let entry = this.entries.get(doc.id)
      if (!entry) {
        entry = {
          id: doc.id,
          connectionId: doc.connectionId,
          bindings: new Map(),
          extracted: extractGoogleSqlParameters(model.getValue()),
          openRequestSeq: 0
        }
        this.entries.set(doc.id, entry)
        changed = true
      } else if (entry.connectionId !== doc.connectionId) {
        // Never carry session-only parameter values across a connection switch or disconnect,
        // while preserving values typed into a disconnected tab before its first connect.
        const wasConnected = entry.connectionId !== undefined
        const hadBindings = entry.bindings.size > 0
        entry.connectionId = doc.connectionId
        if (wasConnected && hadBindings) {
          entry.bindings.clear()
          changed = true
          clearedTabs.push(doc.id)
        }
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
    for (const tabId of clearedTabs) this.emitChange(tabId)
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
   * Builds the bounded wire payload for `sql` (e.g. full document, selection, or statement-at-caret slice) using the
   * tab's in-memory bindings. When `slice` describes a sub-range of the document, positional `?` placeholders map to
   * their true document-level `pos:<index>` binding rather than restarting at `pos:0`.
   * Rejects mixed `NAMED` + `POSITIONAL` mode, bound violations, or invalid scalar/array values before any dry-run or execution leaves the renderer.
   */
  buildForSql(tabId: string, sql: string, slice?: BigQueryParameterSliceContext): BuiltParametersResult {
    const extracted = extractGoogleSqlParameters(sql)
    if (extracted.mode === 'none') {
      return { ok: true, signature: '' }
    }
    if (extracted.mode === 'mixed') {
      return { ok: false, error: extracted.error ?? 'Cannot mix named (@param) and positional (?) parameters.' }
    }
    const count = extracted.mode === 'named' ? extracted.named.length : extracted.positional.length
    if (count > bigQueryParameterLimits.maxCount) {
      return { ok: false, error: `At most ${bigQueryParameterLimits.maxCount} query parameters are allowed.` }
    }
    const entry = this.entries.get(tabId)
    const bindings = entry?.bindings
    const wire: BigQueryQueryParameter[] = []
    let totalValueChars = 0
    if (extracted.mode === 'named') {
      for (const item of extracted.named) {
        if (item.name.length > bigQueryParameterLimits.maxNameChars) {
          return { ok: false, error: `Parameter @${item.name.slice(0, 32)}…: name exceeds ${bigQueryParameterLimits.maxNameChars} characters.` }
        }
        const key = `named:${item.key}`
        const binding = bindings?.get(key) ?? DEFAULT_BINDING
        const param = toWireParameter({ key, label: `@${item.name}`, name: item.name, binding })
        const err = validateBigQueryParameter(param)
        if (err) return { ok: false, error: `Parameter @${item.name}: ${err}` }
        totalValueChars += wireValueChars(param)
        wire.push(param)
      }
    } else {
      const fullSql = entry?.model && !entry.model.isDisposed() ? entry.model.getValue() : undefined
      const docPosByStart = entry?.extracted.positional.length
        ? new Map(entry.extracted.positional.map(p => [p.span.start, p.index]))
        : undefined
      let fallbackOffset: number | undefined
      if (slice?.positionalOffset !== undefined) {
        fallbackOffset = Math.max(0, Math.trunc(slice.positionalOffset))
      } else if (fullSql !== undefined) {
        if (slice?.lineMap?.length) {
          const firstSeg = slice.lineMap[0]
          fallbackOffset = positionalOffsetBefore(fullSql, firstSeg.sourceStartLine, firstSeg.sourceStartColumn ?? slice.startColumn ?? 1)
        } else if ((slice?.startLine ?? 1) > 1 || (slice?.startColumn ?? 1) > 1) {
          fallbackOffset = positionalOffsetBefore(fullSql, slice?.startLine ?? 1, slice?.startColumn ?? 1)
        }
      }
      for (const item of extracted.positional) {
        let docIndex = (fallbackOffset ?? 0) + item.index
        if (slice?.positionalOffset === undefined && fullSql !== undefined && slice?.lineMap?.length && docPosByStart) {
          const mappedStart = mapEffectiveOffsetToDocument(fullSql, sql, item.span.start, slice.lineMap, slice.startColumn ?? 1)
          if (mappedStart !== undefined && docPosByStart.has(mappedStart)) {
            docIndex = docPosByStart.get(mappedStart)!
          }
        }
        const key = `pos:${docIndex}`
        const label = `?${docIndex + 1}`
        const binding = bindings?.get(key) ?? DEFAULT_BINDING
        const param = toWireParameter({ key, label, index: docIndex, binding })
        const err = validateBigQueryParameter(param)
        if (err) return { ok: false, error: `Parameter ${label}: ${err}` }
        totalValueChars += wireValueChars(param)
        wire.push(param)
      }
    }
    if (totalValueChars > bigQueryParameterLimits.maxTotalValueChars) {
      return { ok: false, error: `Total parameter value size exceeds ${bigQueryParameterLimits.maxTotalValueChars.toLocaleString()} characters.` }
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
