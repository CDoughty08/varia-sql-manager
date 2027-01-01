import {
  bigQueryBytesToBase64,
  bigQueryParameterIssue,
  bigQueryParameterLimits,
  type BigQueryParameterScalarType,
  type BigQueryQueryParameter
} from '../../../shared/bigquery/parameters'
import { extractGoogleSqlParameters, type ExtractedGoogleSqlParameters } from '../../../shared/googlesql/parameters'
import { mappedParameters, parameterMapper, parameterOrigin, type ParameterProof, type ParameterSlot } from './parameter-proof'
import { languageLimits } from '../../../shared/language-service'
import type { LineMapSegment } from '../../../shared/statement-scope'
import type { EventBus } from '../core/events'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { documentProvider, isQueryDocument } from '../documents'
import type { ConnectionService } from '../services/connections'
import type { DocumentService } from '../services/documents'

/** Debounce interval for live background parameter extraction on keystrokes. */
export const parameterExtractDebounceMs = 250

/** One parameter's session-only value binding held strictly in memory (never written to disk, Hot Exit, AutoRecover, or Query History). */
export interface BigQueryParameterBinding {
  /** False until the user explicitly enters a scalar value or confirms an empty string. */
  readonly set: boolean
  readonly type: BigQueryParameterScalarType
  readonly isArray: boolean
  readonly isNull: boolean
  readonly value: string
  readonly arrayValues: readonly string[]
  /** True only when the user explicitly confirms sending an empty `ARRAY<T>` (`[]`). */
  readonly allowEmptyArray?: boolean
}

/** Returns whether `binding` carries an explicit user-confirmed value (`NULL`, non-empty or confirmed-empty `ARRAY`, or set scalar). */
export function isBigQueryBindingSet(binding: BigQueryParameterBinding | undefined): boolean {
  if (!binding) return false
  if (binding.isNull) return true
  if (binding.isArray) return binding.arrayValues.length > 0 || binding.allowEmptyArray === true
  return binding.set
}

export interface TabParameterRow {
  readonly key: string
  readonly label: string
  readonly name?: string
  readonly index?: number
  readonly binding: BigQueryParameterBinding
  /** True when the parameter was auto-discovered from SQL and has not yet been given a value by the user. */
  readonly unset: boolean
  /** Why the value cannot be sent. An unset parameter has none until it stops an Execute. */
  readonly error?: string
  readonly invalidItemIndex?: number
}

export interface TabBigQueryParametersState {
  readonly tabId: string
  readonly extracted: ExtractedGoogleSqlParameters
  readonly rows: readonly TabParameterRow[]
  /** Zero-based start of the rendered window in a document larger than the per-query limit. */
  readonly rowOffset: number
  readonly count: number
  /** How many of `rows` have no value yet. */
  readonly unsetCount: number
  readonly hasErrors: boolean
  readonly error?: string
  /** Tab-level error (mixed mode, >128 parameters, or >262,144 total value chars) shown in the popover banner. */
  readonly globalError?: string
  /** True when live background extraction paused above 250K chars after an edit; opening the chip or executing re-extracts on demand. */
  readonly stale?: boolean
  /** Monotonic counter bumped when execution is blocked due to invalid/mixed parameters so the popover opens cleanly. */
  readonly openRequestSeq: number
  /** The blocking row in the executed selection or statement, in document coordinates. */
  readonly openRequestKey?: string
  /** Execution-specific detail when the selection crosses a limit the rendered page cannot validate. */
  readonly openRequestError?: string
  /** Highest `openRequestSeq` acknowledged by a mounted `ParameterPopover` for this tab. */
  readonly consumedOpenSeq: number
}

export type TabParametersSnapshot = ReadonlyMap<string, TabBigQueryParametersState>

export type BuiltParametersResult =
  | { readonly ok: true; readonly parameters?: BigQueryQueryParameter[]; readonly signature: string; readonly proof?: ParameterProof; readonly bindingRevision?: number }
  | { readonly ok: false; readonly error: string; readonly reason?: 'unset' | 'invalid'; readonly parameterKey?: string }

type BindingChecks = Map<string, { error: string | undefined; chars: number }>

export interface BigQueryParameterSliceContext {
  readonly startLine?: number
  readonly startColumn?: number
  readonly lineMap?: readonly LineMapSegment[]
  readonly positionalOffset?: number
}

export interface BigQueryParameterServiceDeps {
  readonly connections?: Pick<ConnectionService, 'get' | 'subscribe'>
  readonly debounceMs?: number
  readonly schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  readonly extract?: (sql: string) => ExtractedGoogleSqlParameters
}

interface TabModel {
  getValue(): string
  getValueLength?(): number
  isDisposed(): boolean
  onDidChangeContent(listener: () => void): Disposable
}

interface TabEntry {
  revision: number
  readonly id: string
  connectionId?: string
  /** Durable target/project key for the tab's connection so reconnects to the same project preserve typed bindings. */
  targetKey?: string
  model?: TabModel
  content?: Disposable
  timer?: ReturnType<typeof setTimeout>
  dirty: boolean
  /** True when live background extraction paused above 250K chars after an edit, so snapshot rows may be out of date. */
  stale: boolean
  /** Session-only value cache keyed by parameter key (lowercased name for named, `'pos:0'` for positional). */
  readonly bindings: Map<string, BigQueryParameterBinding>
  extracted: ExtractedGoogleSqlParameters
  shapeSig: string
  openRequestSeq: number
  openRequestKey?: string
  openRequestError?: string
  /** The unset parameter that stopped the last Execute, until it has a value. */
  refusedKey?: string
  rowOffset: number
  consumedOpenSeq: number
}

const EMPTY_EXTRACTED: ExtractedGoogleSqlParameters = {
  mode: 'none',
  named: [],
  positional: [],
  declaredVariables: []
}

function shapeSignature(ext: ExtractedGoogleSqlParameters): string {
  if (ext.mode === 'none') return 'none'
  const names = ext.named.length ? ext.named.map(n => n.name).join(',') : ''
  return `${ext.mode}|${names}|${ext.positional.length}`
}

function extractLive(
  model: TabModel,
  extract: (sql: string) => ExtractedGoogleSqlParameters = extractGoogleSqlParameters
): ExtractedGoogleSqlParameters | undefined {
  if (typeof model.getValueLength === 'function' && model.getValueLength() > languageLimits.documentCharacters) {
    return undefined
  }
  const sql = model.getValue()
  if (sql.length > languageLimits.documentCharacters) {
    return undefined
  }
  return extract(sql)
}

/** Builds a 0-based start-offset table for each 1-based line in `text` (one O(n) pass per call). */
function buildLineStarts(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

/** Converts 1-based `(line, column)` to a 0-based character offset using a precomputed `lineStarts` table in O(1). */
function offsetAtLineColumnTable(textLength: number, lineStarts: readonly number[], line: number, column: number): number {
  if (line <= 1) return Math.min(textLength, Math.max(0, column - 1))
  if (line > lineStarts.length) return textLength
  return Math.min(textLength, lineStarts[line - 1] + Math.max(0, column - 1))
}

/** Converts a 0-based character offset to 1-based `(line, column)` using a precomputed `lineStarts` table in O(log L). */
function lineColumnAtOffsetTable(textLength: number, lineStarts: readonly number[], offset: number): { readonly line: number; readonly column: number } {
  const limit = Math.min(textLength, Math.max(0, offset))
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= limit) lo = mid
    else hi = mid - 1
  }
  return { line: lo + 1, column: limit - lineStarts[lo] + 1 }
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

/** Counts how many GoogleSQL positional `?` parameters appear in `fullSql` strictly before 1-based `(startLine, startColumn)`. */
export function positionalOffsetBefore(
  fullSql: string,
  startLine: number,
  startColumn: number,
  fullLineStarts?: readonly number[],
  extract: (sql: string) => ExtractedGoogleSqlParameters = extractGoogleSqlParameters
): number {
  if (!fullSql || (startLine <= 1 && startColumn <= 1)) return 0
  const cut = fullLineStarts
    ? offsetAtLineColumnTable(fullSql.length, fullLineStarts, startLine, startColumn)
    : offsetAtLineColumn(fullSql, startLine, startColumn)
  if (cut <= 0) return 0
  return extract(fullSql.slice(0, cut)).positional.length
}

function mapEffectiveOffsetToDocument(
  fullSqlLength: number,
  fullLineStarts: readonly number[],
  sliceSqlLength: number,
  sliceLineStarts: readonly number[],
  sliceOffset: number,
  lineMap: readonly LineMapSegment[],
  fallbackStartColumn: number
): number | undefined {
  const { line: effLine, column: effCol } = lineColumnAtOffsetTable(sliceSqlLength, sliceLineStarts, sliceOffset)
  for (const seg of lineMap) {
    if (effLine >= seg.effectiveStartLine && effLine < seg.effectiveStartLine + seg.lineCount) {
      const srcLine = seg.sourceStartLine + (effLine - seg.effectiveStartLine)
      const colBias = effLine === seg.effectiveStartLine ? (seg.sourceStartColumn ?? (seg === lineMap[0] ? fallbackStartColumn : 1)) : 1
      const srcCol = effCol + Math.max(0, colBias - 1)
      return offsetAtLineColumnTable(fullSqlLength, fullLineStarts, srcLine, srcCol)
    }
  }
  return undefined
}

function inputValueChars(param: BigQueryQueryParameter): number {
  if (param.isNull) return 0
  if (param.isArray) {
    let sum = 0
    for (const item of param.arrayValues ?? []) sum += item.length
    return sum
  }
  return param.value?.length ?? 0
}

const DEFAULT_BINDING: BigQueryParameterBinding = {
  set: false,
  type: 'STRING',
  isArray: false,
  isNull: false,
  value: '',
  arrayValues: [],
  allowEmptyArray: false
}

function inputParameter(row: Pick<TabParameterRow, 'name' | 'binding'>): BigQueryQueryParameter {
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

function toWireParameter(param: BigQueryQueryParameter): BigQueryQueryParameter {
  if (param.type !== 'BYTES' || param.isNull) return param
  return param.isArray
    ? { ...param, arrayValues: param.arrayValues!.map(bigQueryBytesToBase64) }
    : { ...param, value: bigQueryBytesToBase64(param.value!) }
}

function validateRowParameter(param: BigQueryQueryParameter) {
  // An empty editor item needs a value or removal, even when the wire type allows an empty string.
  const items = param.arrayValues
  if (items && items.length <= bigQueryParameterLimits.maxArrayItems) {
    const invalidItemIndex = items.indexOf('')
    if (invalidItemIndex >= 0) return { error: `Item ${invalidItemIndex + 1} is empty: enter a value or remove it.`, invalidItemIndex }
  }
  return bigQueryParameterIssue(param)
}

const totalValueError = () => `Total parameter value size exceeds ${bigQueryParameterLimits.maxTotalValueChars.toLocaleString()} characters.`

function buildState(entry: TabEntry): TabBigQueryParametersState {
  const { extracted } = entry
  const rows: TabParameterRow[] = []
  const totalCount = extracted.named.length + extracted.positional.length
  let totalValueChars = 0
  const maxRows = bigQueryParameterLimits.maxCount
  const rowOffset = entry.rowOffset < totalCount ? entry.rowOffset : 0
  for (let i = rowOffset; i < extracted.named.length && rows.length < maxRows; i++) {
    const item = extracted.named[i]
    const key = `named:${item.key}`
    const binding = entry.bindings.get(key) ?? DEFAULT_BINDING
    const unset = !isBigQueryBindingSet(binding)
    const input = inputParameter({ name: item.name, binding })
    if (!unset) totalValueChars += inputValueChars(input)
    const nameError = item.name.length > bigQueryParameterLimits.maxNameChars
      ? `Parameter name exceeds ${bigQueryParameterLimits.maxNameChars} characters.`
      : undefined
    const issue = nameError ? { error: nameError } : !unset ? validateRowParameter(input) : key === entry.refusedKey ? { error: `Parameter @${item.name} has no value` } : undefined
    rows.push({ key, label: `@${item.name}`, name: item.name, binding, unset, ...issue })
  }
  const positionalStart = Math.max(0, rowOffset - extracted.named.length)
  for (let i = positionalStart; i < extracted.positional.length && rows.length < maxRows; i++) {
    const item = extracted.positional[i]
    const key = `pos:${item.index}`
    const binding = entry.bindings.get(key) ?? DEFAULT_BINDING
    const unset = !isBigQueryBindingSet(binding)
    const input = inputParameter({ binding })
    if (!unset) totalValueChars += inputValueChars(input)
    const issue = !unset ? validateRowParameter(input) : key === entry.refusedKey ? { error: `Positional parameter #${item.index + 1} has no value` } : undefined
    rows.push({ key, label: item.label, index: item.index, binding, unset, ...issue })
  }
  const countError = totalCount > maxRows
    ? `The full query exceeds the limit of ${maxRows} parameters. Run a selection or statement within the limit.`
    : undefined
  const totalError = totalValueChars > bigQueryParameterLimits.maxTotalValueChars
    ? totalValueError()
    : undefined
  const firstRowError = rows.find(r => r.error)?.error
  const globalError = extracted.error ?? countError ?? totalError
  const error = globalError ?? firstRowError
  return {
    tabId: entry.id,
    extracted,
    rows,
    rowOffset,
    count: totalCount,
    unsetCount: rows.reduce((count, row) => count + (row.unset ? 1 : 0), 0),
    hasErrors: Boolean(error),
    ...error ? { error } : {},
    ...globalError ? { globalError } : {},
    ...entry.stale ? { stale: true } : {},
    openRequestSeq: entry.openRequestSeq,
    openRequestKey: entry.openRequestKey,
    openRequestError: entry.openRequestError,
    consumedOpenSeq: entry.consumedOpenSeq
  }
}

/**
 * Strictly session-only in-memory store for BigQuery `@param` and `?` query parameter values.
 * Parameter values are NEVER persisted to Hot Exit, AutoRecover, Query History, or disk, and are discarded when the tab closes.
 */
export class BigQueryParameterService extends SnapshotStore<TabParametersSnapshot> implements Disposable {
  private sequence = 0
  private readonly entries = new Map<string, TabEntry>()
  private readonly stopSubscriptions: (() => void)[] = []
  private readonly changeListeners = new Set<(tabId: string) => void>()
  private readonly debounceMs: number
  private readonly extract: (sql: string) => ExtractedGoogleSqlParameters
  private disposed = false

  constructor(
    private readonly documents: Pick<DocumentService, 'get' | 'getModel' | 'getSnapshot' | 'subscribe'> & Partial<Pick<DocumentService, 'modelFor'>>,
    private readonly deps?: BigQueryParameterServiceDeps
  ) {
    super(new Map())
    this.debounceMs = deps?.debounceMs ?? parameterExtractDebounceMs
    this.extract = deps?.extract ?? extractGoogleSqlParameters
    this.stopSubscriptions.push(documents.subscribe(() => this.reconcile()))
    if (deps?.connections) {
      this.stopSubscriptions.push(deps.connections.subscribe(() => this.reconcile()))
    }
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

  private targetKeyFor(connectionId: string | undefined, docTargetId?: string): string | undefined {
    if (connectionId && this.deps?.connections) {
      const conn = this.deps.connections.get(connectionId)
      if (conn) {
        if (conn.options.provider === 'bigquery') return conn.targetId ?? conn.options.project.toLowerCase()
        return conn.targetId ?? conn.server.toLowerCase()
      }
    }
    if (docTargetId) return docTargetId
    return undefined
  }

  private scheduleExtraction(entry: TabEntry): void {
    entry.openRequestError = undefined
    entry.dirty = true
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (this.debounceMs <= 0) {
      this.runExtraction(entry)
      return
    }
    const schedule = this.deps?.schedule ?? ((cb, ms) => setTimeout(cb, ms))
    const timer = schedule(() => {
      if (entry.timer !== timer || this.disposed) return
      entry.timer = undefined
      this.runExtraction(entry)
    }, this.debounceMs)
    entry.timer = timer
  }

  private runExtraction(entry: TabEntry): void {
    if (this.disposed || this.entries.get(entry.id) !== entry || !entry.model || entry.model.isDisposed()) return
    const nextExtracted = extractLive(entry.model, this.extract)
    if (nextExtracted === undefined) {
      // Live background extraction pauses above 250K chars: keep the previous extracted rows/shape marked stale
      // instead of clearing the chip/popover; opening the chip, requestOpen, and buildForSql extract on demand.
      entry.dirty = true
      if (!entry.stale) {
        entry.stale = true
        this.publishEntry(entry)
      }
      return
    }
    const nextSig = shapeSignature(nextExtracted)
    const wasStale = entry.stale
    entry.extracted = nextExtracted
    entry.dirty = false
    entry.stale = false
    if (nextSig !== entry.shapeSig || wasStale) {
      entry.shapeSig = nextSig
      this.publishEntry(entry)
    }
  }

  /** Flushes any pending debounced extraction for `tabId` immediately (honoring the live 250K cap). */
  flushExtraction(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (entry.dirty) this.runExtraction(entry)
  }

  /**
   * Runs one synchronous on-demand extraction for `tabId` WITHOUT the 250K live-edit cap (used when opening the
   * parameter popover via the palette command or when Execute is blocked on a large document).
   */
  extractOnDemand(tabId: string, publishIfChanged = true): ExtractedGoogleSqlParameters | undefined {
    const entry = this.entries.get(tabId)
    if (!entry || this.disposed) return undefined
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (!entry.model || entry.model.isDisposed()) return entry.extracted
    const nextExtracted = this.extract(entry.model.getValue())
    const nextSig = shapeSignature(nextExtracted)
    const wasStale = entry.stale
    entry.extracted = nextExtracted
    entry.dirty = false
    entry.stale = false
    if (nextSig !== entry.shapeSig || wasStale) {
      entry.shapeSig = nextSig
      if (publishIfChanged) this.publishEntry(entry)
    }
    return nextExtracted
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
      const nextTargetKey = this.targetKeyFor(doc.connectionId, doc.targetId)
      let entry = this.entries.get(doc.id)
      if (!entry) {
        const live = extractLive(model, this.extract)
        const extracted = live ?? EMPTY_EXTRACTED
        entry = {
          revision: ++this.sequence,
          id: doc.id,
          connectionId: doc.connectionId,
          targetKey: nextTargetKey,
          dirty: live === undefined,
          stale: live === undefined,
          bindings: new Map(),
          extracted,
          shapeSig: shapeSignature(extracted),
          openRequestSeq: 0,
          rowOffset: 0,
          consumedOpenSeq: 0
        }
        this.entries.set(doc.id, entry)
        changed = true
      } else if (entry.connectionId !== doc.connectionId || (nextTargetKey !== undefined && entry.targetKey !== nextTargetKey)) {
        entry.revision = ++this.sequence
        // Clear bindings ONLY when the tab's connection target/project actually changes.
        // Preserve bindings across offline-to-first-connect and across reconnect / backend recovery to the same project
        // (where `connectionId` handle GUID changes while target/project stays identical).
        const hadBindings = entry.bindings.size > 0
        const hasTargetTracking = this.deps?.connections !== undefined || entry.targetKey !== undefined || nextTargetKey !== undefined
        const targetChanged = hasTargetTracking
          ? (entry.targetKey !== undefined && nextTargetKey !== undefined && entry.targetKey !== nextTargetKey)
          : (entry.connectionId !== undefined && doc.connectionId !== entry.connectionId)
        entry.connectionId = doc.connectionId
        if (nextTargetKey !== undefined) entry.targetKey = nextTargetKey
        if (targetChanged && hadBindings) {
          entry.openRequestError = undefined
          entry.refusedKey = undefined
          entry.bindings.clear()
          changed = true
          clearedTabs.push(doc.id)
        }
      }
      if (entry.model !== model) {
        entry.content?.dispose()
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer)
          entry.timer = undefined
        }
        entry.openRequestError = undefined
        entry.refusedKey = undefined
        entry.model = model
        entry.revision = ++this.sequence
        const id = doc.id
        entry.content = model.onDidChangeContent(() => {
          const cur = this.entries.get(id)
          if (!cur || cur.model !== model || model.isDisposed()) return
          cur.revision = ++this.sequence
          this.scheduleExtraction(cur)
        })
        const live = extractLive(model, this.extract)
        const extracted = live ?? EMPTY_EXTRACTED
        entry.extracted = extracted
        entry.shapeSig = shapeSignature(extracted)
        entry.dirty = live === undefined
        entry.stale = live === undefined
        changed = true
      }
    }

    for (const [id, entry] of [...this.entries]) {
      if (!open.has(id)) {
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer)
          entry.timer = undefined
        }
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
    // Only a non-empty scalar value edit or an explicit `set` flag marks a scalar bound.
    // Clearing a scalar input back to '' returns the row to unset unless the explicit '' button passes `set: true`.
    // Ticking NULL or ARRAY never mutates scalar `set`, so unchecking restores the prior scalar state.
    const nextSet = patch.set !== undefined
      ? patch.set
      : patch.value !== undefined
        ? patch.value.length > 0
        : prev.set
    let next: BigQueryParameterBinding = {
      ...prev,
      ...patch,
      set: nextSet
    }
    if (patch.isArray === true && !prev.isArray && patch.arrayValues === undefined) {
      next = {
        ...next,
        arrayValues: prev.set && prev.value.trim() ? [prev.value] : [],
        allowEmptyArray: patch.allowEmptyArray ?? false
      }
    } else if (patch.isArray === false && prev.isArray) {
      next = { ...next, allowEmptyArray: false }
    } else if (patch.arrayValues !== undefined && patch.allowEmptyArray === undefined) {
      next = { ...next, allowEmptyArray: false }
    }
    entry.openRequestError = undefined
    if (key === entry.refusedKey && isBigQueryBindingSet(next)) entry.refusedKey = undefined
    entry.bindings.set(key, next)
    entry.revision = ++this.sequence
    this.publishEntry(entry)
    this.emitChange(tabId)
  }

  /** Resets all in-memory parameter bindings for `tabId` back to unset defaults. */
  clearTab(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    entry.openRequestError = undefined
    entry.refusedKey = undefined
    entry.bindings.clear()
    entry.revision = ++this.sequence
    this.publishEntry(entry)
    this.emitChange(tabId)
  }

  /**
   * Signals the tab's `ParameterPopover` to open (e.g. from the palette command or when Execute is blocked by
   * unset/mixed/invalid parameter values), extracting once on demand even above 250K chars.
   * Returns `true` if the document has parameters and the popover was requested to open, or `false` if none exist.
   */
  requestOpen(tabId: string, parameterKey?: string, error?: string): boolean {
    const entry = this.entries.get(tabId)
    if (!entry) return false
    const extracted = this.extractOnDemand(tabId, false)
    if (!extracted || extracted.mode === 'none') {
      this.publishEntry(entry)
      return false
    }
    entry.openRequestSeq++
    entry.openRequestKey = parameterKey
    entry.openRequestError = error
    entry.refusedKey = parameterKey
    // A selection can be valid even when the full document exceeds the per-query limit.
    // Locate its page once per request, never scanning the document on each edit to a value.
    entry.rowOffset = 0
    const limit = bigQueryParameterLimits.maxCount
    if (parameterKey && extracted.named.length + extracted.positional.length > limit) {
      const named = parameterKey.startsWith('named:')
      const item = named ? extracted.named.findIndex(p => `named:${p.key}` === parameterKey)
        : extracted.positional.findIndex(p => `pos:${p.index}` === parameterKey)
      if (item >= 0) {
        const row = named ? item : extracted.named.length + item
        entry.rowOffset = Math.floor(row / limit) * limit
      }
    }
    this.publishEntry(entry)
    return true
  }

  /** Revisit bindings on another page, including those already valid and no longer blocking Execute. */
  movePage(tabId: string, direction: -1 | 1): void {
    const entry = this.entries.get(tabId)
    const state = this.stateFor(tabId)
    if (!entry || !state) return
    const next = state.rowOffset + direction * bigQueryParameterLimits.maxCount
    if (next < 0 || next >= state.count) return
    entry.rowOffset = next
    entry.openRequestKey = undefined
    entry.openRequestError = undefined
    entry.openRequestSeq++
    this.publishEntry(entry)
  }

  /** Marks `openRequestSeq` through `seq` as handled by a mounted `ParameterPopover` so remounts do not re-open it. */
  acknowledgeOpenRequest(tabId: string, seq: number): void {
    const entry = this.entries.get(tabId)
    if (!entry || seq <= entry.consumedOpenSeq) return
    entry.consumedOpenSeq = Math.min(seq, entry.openRequestSeq)
    this.publishEntry(entry)
  }

  /**
   * Builds the bounded wire payload for `sql` (e.g. full document, selection, or statement-at-caret slice) using the
   * tab's in-memory bindings. Always extracts synchronously on demand even for large documents or pending keystroke
   * debounces. Rejects unset parameters, mixed `NAMED` + `POSITIONAL` mode, bound violations, or invalid scalar/array
   * values before any dry-run or execution leaves the renderer.
   */
  buildForSql(tabId: string, sql: string, slice?: BigQueryParameterSliceContext, exact: boolean | 'describe' | 'observe' = false): BuiltParametersResult {
    const extracted = this.extract(sql)
    const owner = exact ? this.entries.get(tabId) : undefined
    // Even a parameter-free selection can outlive a binding edit elsewhere in this tab.
    // Preserve the revision for detached pricing without mapping or retaining any slots.
    if (extracted.mode === 'none' && (!exact || exact === 'observe')) {
      return { ok: true, signature: '', ...owner && { bindingRevision: owner.revision } }
    }
    const source = owner?.model && !owner.model.isDisposed() && (owner.model.getValueLength?.() ?? 0) <= languageLimits.documentCharacters
      ? owner.model.getValue() : undefined
    const full = source === undefined || source.length > languageLimits.documentCharacters ? undefined : source === sql ? extracted
      : owner && !owner.dirty && !owner.stale ? owner.extracted : this.extract(source)
    const mapping = source !== undefined && full ? mappedParameters(source, sql, full, extracted, slice) : undefined
    return this.bind(tabId, sql, slice, exact, extracted, mapping)
  }

  private bind(tabId: string, sql: string, slice: BigQueryParameterSliceContext | undefined, exact: boolean | 'describe' | 'observe',
    extracted: ExtractedGoogleSqlParameters, mapping?: Map<number, number>, checks?: BindingChecks): BuiltParametersResult {
    const owner = exact ? this.entries.get(tabId) : undefined
    if (exact && exact !== 'observe' && (!owner || !mapping)) return { ok: false, reason: 'invalid', error: 'Cannot verify the query parameter positions.' }
    const slots: ParameterSlot[] = []
    const proof = owner && mapping ? { revision: owner.revision, slots, origin: parameterOrigin(slice) } : undefined
    if (extracted.mode === 'none') {
      return { ok: true, signature: '', ...proof && { proof } }
    }
    if (extracted.mode === 'mixed') {
      return { ok: false, error: extracted.error ?? 'Cannot mix named (@param) and positional (?) parameters.', reason: 'invalid' }
    }
    const count = extracted.mode === 'named' ? extracted.named.length : extracted.positional.length
    if (count > bigQueryParameterLimits.maxCount) {
      return { ok: false, error: `At most ${bigQueryParameterLimits.maxCount} query parameters are allowed.`, reason: 'invalid' }
    }
    const entry = this.entries.get(tabId)
    const bindings = entry?.bindings
    const inputs: BigQueryQueryParameter[] = []
    let totalValueChars = 0
    let overLimitKey: string | undefined
    const append = (key: string, binding: BigQueryParameterBinding, name?: string) => {
      let check = checks?.get(key)
      if (!check) {
        const param = inputParameter({ name, binding })
        const error = validateRowParameter(param)?.error
        check = { error, chars: error ? 0 : inputValueChars(param) }
        if (checks) checks.set(key, check)
        else inputs.push(param)
      }
      totalValueChars += check.chars
      if (totalValueChars > bigQueryParameterLimits.maxTotalValueChars) overLimitKey ??= key
      return check.error
    }
    if (extracted.mode === 'named') {
      for (const [ordinal, item] of extracted.named.entries()) {
        const key = `named:${item.key}`
        if (item.name.length > bigQueryParameterLimits.maxNameChars) {
          return { ok: false, error: `Parameter @${item.name.slice(0, 32)}…: name exceeds ${bigQueryParameterLimits.maxNameChars} characters.`, reason: 'invalid', parameterKey: key }
        }
        const binding = bindings?.get(key)
        if (!binding || !isBigQueryBindingSet(binding)) {
          return { ok: false, error: `Parameter @${item.name} has no value`, reason: 'unset', parameterKey: key }
        }
        const err = append(key, binding, item.name)
        if (err) return { ok: false, error: `Parameter @${item.name}: ${err}`, reason: 'invalid', parameterKey: key }
        if (proof) for (const span of item.spans) slots.push({ ...span, ordinal, type: binding.type, array: binding.isArray })
      }
    } else {
      const fullSql = !mapping && entry?.model && !entry.model.isDisposed() ? entry.model.getValue() : undefined
      const hasLineMap = Boolean(slice?.lineMap?.length)
      const wantLineMap = !mapping && slice?.positionalOffset === undefined && hasLineMap
      let docExtracted = wantLineMap ? entry?.extracted : undefined
      if (wantLineMap && fullSql !== undefined && (entry?.dirty || docExtracted?.mode === 'none')) {
        docExtracted = this.extract(fullSql)
      }
      const docPosByStart = wantLineMap && docExtracted?.positional.length
        ? new Map(docExtracted.positional.map(p => [p.span.start, p.index]))
        : undefined
      const needsLineMap = wantLineMap && fullSql !== undefined && !!docPosByStart
      const fullLineStarts = fullSql !== undefined && (needsLineMap || hasLineMap || (slice?.startLine ?? 1) > 1 || (slice?.startColumn ?? 1) > 1)
        ? buildLineStarts(fullSql)
        : undefined
      const sliceLineStarts = needsLineMap ? buildLineStarts(sql) : undefined
      let fallbackOffset: number | undefined
      if (slice?.positionalOffset !== undefined) {
        fallbackOffset = Math.max(0, Math.trunc(slice.positionalOffset))
      } else if (fullSql !== undefined) {
        if (slice?.lineMap?.length) {
          const firstSeg = slice.lineMap[0]
          fallbackOffset = positionalOffsetBefore(fullSql, firstSeg.sourceStartLine, firstSeg.sourceStartColumn ?? slice.startColumn ?? 1, fullLineStarts, this.extract)
        } else if ((slice?.startLine ?? 1) > 1 || (slice?.startColumn ?? 1) > 1) {
          fallbackOffset = positionalOffsetBefore(fullSql, slice?.startLine ?? 1, slice?.startColumn ?? 1, fullLineStarts, this.extract)
        }
      }
      for (const item of extracted.positional) {
        let docIndex = (fallbackOffset ?? 0) + item.index
        if (needsLineMap && fullLineStarts && sliceLineStarts && slice?.lineMap) {
          const mappedStart = mapEffectiveOffsetToDocument(fullSql!.length, fullLineStarts, sql.length, sliceLineStarts, item.span.start, slice.lineMap, slice.startColumn ?? 1)
          if (mappedStart !== undefined && docPosByStart!.has(mappedStart)) {
            docIndex = docPosByStart!.get(mappedStart)!
          }
        }
        if (mapping) docIndex = mapping.get(item.index)!
        const key = `pos:${docIndex}`
        const label = `?${docIndex + 1}`
        const binding = bindings?.get(key)
        if (!binding || !isBigQueryBindingSet(binding)) {
          return { ok: false, error: `Positional parameter #${docIndex + 1} has no value`, reason: 'unset', parameterKey: key }
        }
        const err = append(key, binding)
        if (err) return { ok: false, error: `Parameter ${label}: ${err}`, reason: 'invalid', parameterKey: key }
        if (proof) slots.push({ ...item.span, ordinal: docIndex, type: binding.type, array: binding.isArray })
      }
    }
    if (overLimitKey) return { ok: false, error: totalValueError(), reason: 'invalid', parameterKey: overLimitKey }
    if (checks) return { ok: true, signature: '', proof }
    const wire = inputs.map(toWireParameter)
    // Ordinary Execute can outlive a binding even when its occurrences cannot be mapped.
    // Keep only the revision for detached pricing. It never authorizes hints or Run.
    return { ok: true, parameters: wire, signature: exact === 'describe' ? '' : JSON.stringify(wire), ...proof && { proof },
      ...!proof && exact === 'observe' && owner && { bindingRevision: owner.revision } }
  }

  /** A renderer-only epoch. A recreated tab or binding always gets a new identity. */
  parameterRevision(id: string) { return this.entries.get(id)?.revision }

  /** The binder has already checked the statement spans are ordered and disjoint. Extract
   * pending edits once. Even with an unrelated unset binding, a selected statement may be
   * independently provable, including a positional parameter beyond the popover's first page. */
  describeHintParameters(id: string, source: string, statements: readonly { start: number; end: number }[]):
    { proof?: ParameterProof; verified: ReadonlySet<number> } {
    const owner = this.entries.get(id), verified = new Set<number>()
    if (!owner?.model || owner.model.isDisposed() || source.length > languageLimits.documentCharacters ||
      owner.model.getValue() !== source) return { verified }
    const all = owner.dirty || owner.stale ? this.extract(source) : owner.extracted
    const map = parameterMapper(all)
    // A partially bound script can reuse the same large JSON or array in every statement.
    // Validate once per key in this synchronous pass, counting its size afresh per statement.
    const checks: BindingChecks = new Map()
    const whole = this.bind(id, source, undefined, 'describe', all, map(all, offset => offset), checks)
    if (whole.ok && whole.proof) return { proof: whole.proof, verified }
    if (all.mode === 'mixed') return { verified }
    for (const { start, end } of statements) {
      const sql = source.slice(start, end)
      if (sql === source) continue
      if (!/[@?]/.test(sql)) { verified.add(start); continue }
      const used = this.extract(sql)
      if (this.bind(id, sql, undefined, 'describe', used, map(used, offset => start + offset), checks).ok) verified.add(start)
    }
    return { verified }
  }

  describeParameters(id: string, sql: string, slice?: BigQueryParameterSliceContext) {
    const result = this.buildForSql(id, sql, slice, 'describe')
    return result.ok ? result.proof : undefined
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const stop of this.stopSubscriptions) stop()
    this.stopSubscriptions.length = 0
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
      entry.content?.dispose()
      entry.bindings.clear()
    }
    this.entries.clear()
    this.changeListeners.clear()
    this.clearListeners()
  }
}

export const BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY = 'bigquery.parameters.invalid'

/**
 * Wires Execute's blocked-parameter callback to open the parameter popover (falling back to a keyed error toast
 * only when the popover cannot open) and dismisses any stale toast once bindings validate or execution proceeds.
 */
export function wireBigQueryParameterBlockHandler(deps: {
  readonly queries: { onBigQueryParametersBlocked?: (tabId: string, error: string, parameterKey?: string) => void }
  readonly parameters: Pick<BigQueryParameterService, 'requestOpen' | 'onDidChangeParameters' | 'stateFor'> & Partial<Pick<BigQueryParameterService, 'subscribe'>>
  readonly notifications: {
    notify(input: { readonly severity: 'error'; readonly key: string; readonly message: string }): unknown
    dismissByKey(key: string, options?: { readonly silent?: boolean }): void
  }
  readonly events?: Pick<EventBus, 'subscribe'>
}): Disposable {
  let fallbackTabId: string | undefined
  let fallbackHadState = false
  const dismiss = () => {
    fallbackTabId = undefined
    fallbackHadState = false
    deps.notifications.dismissByKey(BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY, { silent: true })
  }
  deps.queries.onBigQueryParametersBlocked = (tabId, error, parameterKey) => {
    if (deps.parameters.requestOpen(tabId, parameterKey, error)) {
      dismiss()
    } else {
      fallbackTabId = tabId
      fallbackHadState = Boolean(deps.parameters.stateFor(tabId))
      deps.notifications.notify({ severity: 'error', key: BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY, message: error })
    }
  }
  const stopParam = deps.parameters.onDidChangeParameters(tabId => {
    if (!fallbackTabId || tabId !== fallbackTabId) return
    const state = deps.parameters.stateFor(tabId)
    if (!state || !state.hasErrors) dismiss()
  })
  const stopSnapshot = deps.parameters.subscribe?.(() => {
    if (!fallbackTabId) return
    const state = deps.parameters.stateFor(fallbackTabId)
    if (state ? (!state.hasErrors || state.count === 0) : fallbackHadState) dismiss()
  })
  const stopEvents = deps.events?.subscribe(event => {
    if (!fallbackTabId) return
    if ((event.type === 'query.started' || event.type === 'documents.closed') && event.tabId === fallbackTabId) dismiss()
  })
  return {
    dispose: () => {
      stopParam.dispose()
      stopSnapshot?.()
      stopEvents?.dispose()
    }
  }
}
