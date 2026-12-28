// Live SSIS Data Viewer Grid powered directly by Varia's virtualized GridShell + GridView (PR 7B).
// Bypasses LocalGrid's 64-col / 10k-row / 4 Mi-char localTableLimits cap to support up to 512 cols x 50,000 rows,
// live batch updates via GridView.swap(...), Transpose via GridShell.mountKey, header sort/filter funnels,
// in-grid Find via widened GridMarks (handle: GridSource), and dedicated Main export IPC.
// Zero React per cell, zero raw HTML DOM sinks (tests/grid-lint.test.ts), zero inline <svg> (tests/icons.test.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ResultColumn, ResultDescriptor } from '../../../shared/contracts'
import { maxClipboardText } from '../../../shared/contracts'
import { displayText } from '../../../shared/ipc/wire/cells'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import type { LiveFacet } from '../../../shared/live/schema'
import { copyText, resolveCopyFormat, type CopyMultilineMode, type TextColumn } from '../../../shared/results/text-writer'
import type { CopyFormat, SqlDialect } from '../../../shared/contracts'
import type { ColumnView, PageView } from '../../../shared/ipc/wire/pages'
import {
  isNumericSsisDataType,
  ssisBaseType,
  ssisColumnTypeLabel,
  ssisDataViewerLimits,
  type SsisDataViewerColumn
} from '../../../shared/ssis-studio/execution'
import { useWorkbench } from '../core/WorkbenchContext'
import { beginCopy, latestCopy, type CopyGeneration } from '../grid/copy-generation'
import { gridLimits as g } from '../grid/constants'
import GridShell, { GridErrorBoundary, instanceKey, type GridFunnels, type GridShellApi, type GridSpec } from '../grid/GridShell'
import type { GridSource, GridView, HeaderSortKey } from '../grid/GridView'
import { cellKey, type GridMarks } from '../grid/marks'
import { displayColumns, typeHintChars } from '../grid/measure'
import { copyPlan, isSingleCellSelection, isSingleColumnSelection, isTransposedSingleCellSelection, isTransposedSingleColumnSelection, transposedCopyPlan } from '../grid/selection'
import { cycleSortKeys, sortKeysBy } from '../grid/sort-keys'
import { remapSelection } from '../grid/swap'
import { liveFilterSource, type LiveValueFilter } from '../live/live-filter'
import { registerLiveOutput, type LiveOutput } from '../menus/targets'
import type { ResultSnapshot, RowWindow, WindowOptions, WindowShape } from '../results/ResultClient'
import type { GridViewState } from '../results/ResultsService'
import { FLAG_CAPPED, FLAG_NULL, FLAG_TRUNCATED } from '../results/worker-protocol'
import { registerSsisDataViewerFindHandler } from './canvas/canvas-registry'

export type DataViewerRow = readonly (string | null)[]
export interface DataViewerSortKey { readonly column: number; readonly descending: boolean }
export type DataViewerFilters = ReadonlyMap<number, LiveValueFilter>

export interface DataViewerMatch {
  readonly row: number
  readonly column: number
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
const decimalPattern = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const copyBytesLimit = Math.min(maxClipboardText, wire.jobs.copyBytes)
const maxSortKeys = 4
const maxFilterFacetValues = 10_000
export const maxDataViewerMatches = 25_000
const windowCacheSize = 64
const unsortedKeys: readonly DataViewerSortKey[] = []
const emptyFilters: DataViewerFilters = new Map()

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value))

const integerPattern = /^[+-]?\d+$/

function parseNumeric(text: string, wideInteger: boolean): number | bigint {
  const plain = text.replace(/,/g, '').trim()
  if (wideInteger && integerPattern.test(plain)) return BigInt(plain)
  return decimalPattern.test(plain) ? Number(plain) : Number.NaN
}

type ViewerSortValue = string | number | bigint | null

function compareViewerValues(a: ViewerSortValue, b: ViewerSortValue): number {
  if (a === b) return 0
  if (a === null || b === null) return a === null ? -1 : 1
  if (typeof a === 'string') return typeof b === 'string' ? collator.compare(a, b) : 1
  if (typeof b === 'string') return -1
  return a < b ? -1 : a > b ? 1 : 0
}

interface CompiledDataViewerFilter {
  readonly column: number
  readonly filter: LiveValueFilter
  readonly valueSet: ReadonlySet<string> | undefined
}

function compileFilters(filters: DataViewerFilters): readonly CompiledDataViewerFilter[] {
  const compiled: CompiledDataViewerFilter[] = []
  for (const [column, filter] of filters) {
    compiled.push({
      column,
      filter,
      valueSet: filter.values && filter.values.length > 0 ? new Set(filter.values) : undefined
    })
  }
  return compiled
}

function cellPassesCompiledFilter(cell: string | null, compiled: CompiledDataViewerFilter): boolean {
  if (cell === null || cell === '') return !!compiled.filter.blanks
  return compiled.filter.exclude
    ? !compiled.valueSet?.has(cell)
    : !!compiled.filter.nonBlanks || !!compiled.valueSet?.has(cell)
}

function rowPassesCompiledFilters(
  row: DataViewerRow,
  compiled: readonly CompiledDataViewerFilter[],
  except?: number
): boolean {
  for (let i = 0; i < compiled.length; i++) {
    const entry = compiled[i]!
    if (entry.column !== except && !cellPassesCompiledFilter(row[entry.column] ?? null, entry)) return false
  }
  return true
}

export function computeViewerDisplayOrder(
  columns: readonly SsisDataViewerColumn[],
  rows: readonly DataViewerRow[],
  filters: DataViewerFilters,
  keys: readonly DataViewerSortKey[]
): number[] | undefined {
  let indices: number[] | undefined
  if (filters.size > 0) {
    const compiled = compileFilters(filters)
    indices = []
    for (let i = 0; i < rows.length; i++) {
      if (rowPassesCompiledFilters(rows[i]!, compiled)) indices.push(i)
    }
  }
  if (keys.length === 0) return indices
  const kept = indices ?? rows.map((_, i) => i)
  if (kept.length < 2) return kept
  // For sparse filters, sorting compact positions and mapping them back costs less than
  // even one key array indexed by all source rows. Dense sorts can reuse kept directly.
  const sparse = kept.length * 2 < rows.length
  const order = sparse ? kept.map((_, i) => i) : kept
  const capacity = sparse ? kept.length : rows.length
  const reader = (column: number) => {
    const type = ssisBaseType(columns[column]?.dataType ?? '')
    const numeric = isNumericSsisDataType(type)
    const wideInteger = type === 'DT_I8' || type === 'DT_UI8'
    return (index: number): ViewerSortValue => {
      const text = rows[sparse ? kept[index] : index]?.[column] ?? null
      if (!numeric || text === null) return text
      const value = parseNumeric(text, wideInteger)
      // Invalid numbers follow valid values and keep their original text for the collator.
      return Number.isNaN(value) ? text : value
    }
  }
  const first = keys[0]
  const primary = new Array<ViewerSortValue>(capacity)
  const readPrimary = reader(first.column)
  for (const index of order) primary[index] = readPrimary(index)
  // Allocate each secondary cache on its first tie and parse only the tied rows.
  // Undefined means unread because null is a valid key.
  const secondary = keys.slice(1).map(({ column, descending }) => {
    const read = reader(column)
    let cache: ViewerSortValue[] | undefined
    return {
      descending,
      get(index: number): ViewerSortValue {
        cache ??= new Array<ViewerSortValue>(capacity)
        if (cache[index] === undefined) cache[index] = read(index)
        return cache[index]
      }
    }
  })
  order.sort((x, y) => {
    let cmp = compareViewerValues(primary[x], primary[y])
    if (cmp !== 0) return first.descending ? -cmp : cmp
    for (const key of secondary) {
      cmp = compareViewerValues(key.get(x), key.get(y))
      if (cmp !== 0) return key.descending ? -cmp : cmp
    }
    return x - y
  })
  if (sparse) for (let i = 0; i < order.length; i++) order[i] = kept[order[i]]
  return order
}

export function createDataViewerRowMap(
  prev: DataViewerSource,
  next: DataViewerSource
): (oldRow: number) => number {
  if (!prev.order && !next.order) {
    return oldRow => (oldRow >= 0 && oldRow < next.rowCount ? oldRow : -1)
  }
  if (next.order) {
    const maxSource = Math.max(prev.allRows.length, next.allRows.length)
    const sourceToNextDisplay = new Int32Array(maxSource).fill(-1)
    for (let d = 0; d < next.order.length; d++) {
      const src = next.order[d]!
      if (src >= 0 && src < maxSource) sourceToNextDisplay[src] = d
    }
    return oldRow => {
      if (oldRow < 0 || oldRow >= prev.rowCount) return -1
      const src = prev.sourceRowOf(oldRow)
      return src >= 0 && src < maxSource ? sourceToNextDisplay[src]! : -1
    }
  }
  return oldRow => {
    if (oldRow < 0 || oldRow >= prev.rowCount) return -1
    const src = prev.sourceRowOf(oldRow)
    return src >= 0 && src < next.rowCount ? src : -1
  }
}

/** Digits of the whole-number and floating types; numeric has its own precision. */
const typeDigits: Readonly<Record<string, number>> = {
  DT_I1: 3, DT_UI1: 3, DT_I2: 5, DT_UI2: 5, DT_I4: 10, DT_UI4: 10, DT_I8: 19, DT_UI8: 20, DT_R4: 7, DT_R8: 15, DT_CY: 19
}

/** The size a column's type names, which its width starts from: the first rows of a flow are often its shortest values. */
function typeSize(column: SsisDataViewerColumn): Pick<ResultColumn, 'maxLength' | 'precision'> {
  const base = ssisBaseType(column.dataType), sent = Number(/\((\d+)/.exec(ssisColumnTypeLabel(column))?.[1] ?? 0)
  if (base === 'DT_STR' || base === 'DT_WSTR') return sent ? { maxLength: sent } : {}
  const precision = base === 'DT_NUMERIC' ? sent : typeDigits[base]
  return precision ? { precision } : {}
}

/** By column, a text as long as a value of its type usually gets, for the grid's first widths. */
export function dataViewerWidest(columns: readonly ResultColumn[]): readonly (string | undefined)[] {
  return columns.map(column => column.maxLength || column.precision ? '0'.repeat(typeHintChars(column)) : undefined)
}

export function dataViewerDescriptor(
  columns: readonly SsisDataViewerColumn[],
  rowCount: number,
  truncatedCells = 0
): ResultDescriptor {
  const resultCols: ResultColumn[] = columns.map(col => ({
    name: col.name,
    dataType: ssisBaseType(col.dataType) === 'DT_BOOL'
      ? 'bit'
      : isNumericSsisDataType(col.dataType)
        ? 'decimal'
        : 'nvarchar',
    typeLabel: ssisColumnTypeLabel(col),
    ...typeSize(col),
    wire: 'text',
    nullable: true
  }))
  return {
    generation: 0,
    resultId: 0,
    index: 0,
    batchNumber: 0,
    iteration: 0,
    kind: 'rows',
    columns: resultCols,
    rowsRead: rowCount,
    rowsStored: rowCount,
    rowsAvailable: rowCount,
    bytesStored: 0,
    truncatedCells,
    state: 'complete',
    incomplete: false
  }
}

/**
 * Custom GridSource backing live SSIS Data Viewers (up to 512 columns x 50,000 rows).
 * Immutable per snapshot/sort/filter revision; live updates swap in a new DataViewerSource via GridView.swap(...).
 */
export class DataViewerSource implements GridSource {
  readonly columns: readonly SsisDataViewerColumn[]
  readonly allRows: readonly DataViewerRow[]
  /** Maps shown row index -> index into `allRows`, or undefined for natural order. */
  readonly order: readonly number[] | undefined
  readonly rowCount: number
  private readonly snapshot: ResultSnapshot
  private readonly windows = new Map<string, RowWindow>()

  constructor(
    columns: readonly SsisDataViewerColumn[],
    allRows: readonly DataViewerRow[],
    order?: readonly number[],
    truncatedCells = 0
  ) {
    this.columns = columns
    this.allRows = allRows
    this.order = order
    this.rowCount = order ? order.length : allRows.length
    this.snapshot = {
      rowsRead: this.rowCount,
      rowsStored: this.rowCount,
      rowsAvailable: this.rowCount,
      bytesStored: 0,
      truncatedCells,
      state: 'complete',
      incomplete: false
    }
  }

  sourceRowOf(shownRow: number): number {
    return this.order ? (this.order[shownRow] ?? shownRow) : shownRow
  }

  cellAt(shownRow: number, column: number): string | null {
    const src = this.allRows[this.sourceRowOf(shownRow)]
    return src ? (src[column] ?? null) : null
  }

  getSnapshot(): ResultSnapshot {
    return this.snapshot
  }

  subscribe(): () => void {
    return () => {}
  }

  getWindow(first: number, count: number, o: WindowOptions = {}): Promise<RowWindow> {
    return Promise.resolve(this.window(first, count, o))
  }

  peekWindow(first: number, count: number, o: WindowShape = {}): RowWindow {
    return this.window(first, count, o)
  }

  prefetch(): void {}

  measure(first: number, count: number, colStart: number, colEnd: number): Promise<{ rows: number; widths: Uint16Array }> {
    const colCount = this.columns.length
    const start = clamp(colStart, 0, colCount)
    const end = clamp(colEnd, start, colCount)
    const from = clamp(first, 0, this.rowCount)
    const to = clamp(from + Math.max(0, count), from, this.rowCount)
    const widths = new Uint16Array(end - start)
    const cap = g.measureCap
    for (let row = from; row < to; row++) {
      const cells = this.allRows[this.sourceRowOf(row)]
      if (!cells) continue
      for (let column = start; column < end; column++) {
        const at = column - start
        if (widths[at]! >= cap) continue
        const value = cells[column] ?? null
        const wide = value === null ? 4 : displayColumns(displayText(value.slice(0, cap)), cap)
        if (wide > widths[at]!) widths[at] = wide
      }
    }
    return Promise.resolve({ rows: to - from, widths })
  }

  private window(first: number, count: number, o: WindowShape): RowWindow {
    const colCount = this.columns.length
    const colStart = clamp(o.colStart ?? 0, 0, colCount)
    const colEnd = clamp(o.colEnd ?? colCount, colStart, colCount)
    const maxCellChars = Math.min(o.maxCellChars ?? wire.worker.displayCharacters, wire.cell.document)
    const display = !!o.display
    const from = clamp(Math.floor(first), 0, this.rowCount)
    const rows = clamp(Math.floor(count), 0, this.rowCount - from)
    const key = `${from}:${rows}:${colStart}:${colEnd}:${maxCellChars}:${display ? 1 : 0}`
    const cached = this.windows.get(key)
    if (cached) return cached

    const width = colEnd - colStart
    const text = new Array<string>(rows * width)
    const flags = new Uint8Array(rows * width)
    for (let r = 0; r < rows; r++) {
      const cells = this.allRows[this.sourceRowOf(from + r)]
      for (let column = colStart; column < colEnd; column++) {
        const idx = r * width + column - colStart
        const value = cells ? (cells[column] ?? null) : null
        if (value === null) {
          text[idx] = ''
          flags[idx] = FLAG_NULL
          continue
        }
        const cut = value.length > maxCellChars
        const shown = cut ? value.slice(0, maxCellChars) : value
        text[idx] = display ? displayText(shown) : shown
        const overCap = value.length >= ssisDataViewerLimits.maxCellChars
        flags[idx] = (cut ? FLAG_CAPPED : 0) | (overCap ? FLAG_TRUNCATED : 0)
      }
    }

    const rowWindow: RowWindow = { first: from, count: rows, colStart, colEnd, text, flags }
    if (this.windows.size >= windowCacheSize) {
      const oldest = this.windows.keys().next().value
      if (oldest !== undefined) this.windows.delete(oldest)
    }
    this.windows.set(key, rowWindow)
    return rowWindow
  }
}

/**
 * Discovers all matching cells for in-grid Find over a DataViewerSource.
 * Separated from cursor positioning so stepping Next/Prev Match is O(1).
 */
export function findDataViewerMatches(
  source: DataViewerSource,
  rawQuery: string,
  caseSensitive = false
): { readonly matches: readonly DataViewerMatch[]; readonly cells: ReadonlySet<number> } {
  const query = rawQuery.trim()
  if (!query || source.columns.length === 0 || source.rowCount === 0) {
    return { matches: [], cells: new Set<number>() }
  }
  const needle = caseSensitive ? query : query.toLowerCase()
  const matches: DataViewerMatch[] = []
  const cells = new Set<number>()

  for (let row = 0; row < source.rowCount; row++) {
    for (let col = 0; col < source.columns.length; col++) {
      const val = source.cellAt(row, col)
      if (val === null || val.length === 0) continue
      const haystack = caseSensitive ? val : val.toLowerCase()
      if (haystack.includes(needle)) {
        matches.push({ row, column: col })
        cells.add(cellKey(row, col))
        if (matches.length >= maxDataViewerMatches) break
      }
    }
    if (matches.length >= maxDataViewerMatches) break
  }

  return { matches, cells }
}

/**
 * O(1) cursor wrapper turning precomputed matches into native GridMarks.
 */
export function buildDataViewerMarksFromMatches(
  source: DataViewerSource,
  matches: readonly DataViewerMatch[],
  cells: ReadonlySet<number>,
  activeIndex: number
): GridMarks | undefined {
  if (matches.length === 0) return undefined
  const clamped = ((activeIndex % matches.length) + matches.length) % matches.length
  const current = matches[clamped]!
  return {
    handle: source,
    cells,
    current
  }
}

/**
 * Computes native GridMarks (matched cells + active cell) for in-grid Find over a DataViewerSource.
 * Uses GridMarks.handle widened to GridSource in src/renderer/src/grid/marks.ts.
 */
export function buildDataViewerMarks(
  source: DataViewerSource,
  rawQuery: string,
  activeIndex: number,
  caseSensitive = false
): { readonly marks: GridMarks | undefined; readonly matches: readonly DataViewerMatch[] } {
  const { matches, cells } = findDataViewerMatches(source, rawQuery, caseSensitive)
  return {
    matches,
    marks: buildDataViewerMarksFromMatches(source, matches, cells, activeIndex)
  }
}

interface ViewerCopyPage extends PageView {
  readonly columns: ColumnView[]
  empty?: ColumnView
  byteLength: number
}

function buildCopyPage(source: DataViewerSource, first: number, count: number, selected?: readonly number[], reuse?: ViewerCopyPage): ViewerCopyPage {
  const effective = Math.max(0, Math.min(count, source.rowCount - first))
  const width = source.columns.length
  const page: ViewerCopyPage = reuse ?? { resultId: 0, firstRow: first, rowCount: effective, columns: new Array<ColumnView>(width), byteLength: 0 }
  if (!reuse && selected && selected.length < width) {
    page.empty = {
      wire: 'text', validity: new Uint8Array(Math.ceil(effective / 8)), offsets: new Uint32Array(effective + 1),
      data: new Uint8Array(), truncated: undefined, errors: undefined
    }
    page.columns.fill(page.empty)
  }
  for (let index = 0; index < (selected?.length ?? width); index++) {
    const col = selected?.[index] ?? index
    if (reuse && page.columns[col] !== page.empty) continue
    const offsets = new Uint32Array(effective + 1)
    const validity = new Uint8Array(Math.ceil(effective / 8))
    let data = new Uint8Array(Math.max(64, effective * 16))
    let at = 0
    for (let i = 0; i < effective; i++) {
      const value = source.cellAt(first + i, col)
      if (value !== null) {
        validity[i >>> 3] |= 1 << (i & 7)
        if (value.length > 0) {
          if (at + value.length * 3 > data.length) {
            const grown = new Uint8Array(Math.max(data.length * 2, at + value.length * 3))
            grown.set(data.subarray(0, at))
            data = grown
          }
          at += utf8Encoder.encodeInto(value, data.subarray(at)).written
        }
      }
      offsets[i + 1] = at
    }
    const finalData = at === data.length ? data : data.subarray(0, at)
    page.byteLength += at
    page.columns[col] = { wire: 'text', validity, offsets, data: finalData, truncated: undefined, errors: undefined }
  }
  return page
}

function viewerFacet(
  rows: readonly DataViewerRow[],
  column: number,
  filters: DataViewerFilters
): LiveFacet {
  const counts = new Map<string, number>()
  const compiled = filters.size > 0 ? compileFilters(filters) : undefined
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (compiled && !rowPassesCompiledFilters(row, compiled, column)) continue
    const text = row[column] ?? ''
    counts.set(text, (counts.get(text) ?? 0) + 1)
  }
  return { column: String(column), values: [...counts].map(([text, count]) => ({ text, count })) }
}

function columnsSignature(columns: readonly SsisDataViewerColumn[]): string {
  return columns.map(c => `${c.lineageId}:${c.name}:${c.dataType}`).join('\u0000')
}

export interface DataViewerGridProps {
  readonly packageId?: string
  readonly viewerId: string
  readonly label: string
  readonly columns: readonly SsisDataViewerColumn[]
  readonly rows: readonly DataViewerRow[]
  readonly truncatedCells?: number
  readonly transposed: boolean
  readonly headerColumn?: number
  readonly findQuery?: string
  readonly findMatchIndex?: number
  readonly findCaseSensitive?: boolean
  readonly emptyMessage?: string
  readonly stripText?: string
  readonly onFindMatchCountChange?: (count: number) => void
  readonly onOrderChange?: (order: readonly number[] | undefined) => void
  readonly onRequestFind?: () => void
  readonly onRequestExport?: (order: readonly number[] | undefined) => void
}

export interface DataViewerCopyNotice {
  readonly text: string
  readonly error?: boolean
}

export function isDataViewerSingleColumnSelection(
  selection: ReturnType<GridView['currentSelection']>,
  source: Pick<DataViewerSource, 'rowCount' | 'columns'>,
  transposed = false
): boolean {
  return !!selection && (transposed ? isTransposedSingleColumnSelection : isSingleColumnSelection)(selection, source.rowCount, source.columns.length)
}

export async function runDataViewerCopy(params: {
  readonly source: DataViewerSource
  readonly selection: NonNullable<ReturnType<GridView['currentSelection']>>
  readonly headers: boolean
  readonly format?: CopyFormat
  readonly options?: { readonly dialect?: SqlDialect; readonly tableName?: string; readonly distinct?: boolean }
  readonly multiline: CopyMultilineMode
  readonly platform: string
  readonly transposed?: boolean
  readonly headerColumn?: number
  readonly copyBytesLimit?: number
  readonly beginCopy?: () => CopyGeneration
  readonly latestCopy?: (token: CopyGeneration) => boolean
  readonly writeClipboardText: (text: string) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>
  readonly setCopyNotice: (notice: DataViewerCopyNotice | undefined) => void
}): Promise<void> {
  const {
    source: curSource,
    selection,
    headers,
    format,
    options,
    multiline,
    platform,
    transposed = false,
    headerColumn,
    copyBytesLimit: limit = copyBytesLimit,
    beginCopy: startCopy = beginCopy,
    latestCopy: isLatest = latestCopy,
    writeClipboardText,
    setCopyNotice
  } = params
  const parts = (transposed ? transposedCopyPlan : copyPlan)(selection, curSource.columns.length)
  if (parts.length === 0) return
  setCopyNotice(undefined)
  const resolvedFormat = format ?? resolveCopyFormat({
    headers,
    singleCell: (transposed ? isTransposedSingleCellSelection : isSingleCellSelection)(selection, curSource.rowCount, curSource.columns.length),
    multiline
  })
  const singleCol = isDataViewerSingleColumnSelection(selection, curSource, transposed)
  if (resolvedFormat === 'sqlIn' && !singleCol) {
    setCopyNotice({ text: 'Select cells from a single column for SQL IN.', error: true })
    return
  }
  const copyToken = startCopy()
  const textCols: TextColumn[] = curSource.columns.map(col => ({
    name: col.name,
    dataType: isNumericSsisDataType(col.dataType) ? 'decimal' : 'nvarchar',
    wire: 'text'
  }))
  let cachedPage: { page: ViewerCopyPage; cols?: readonly number[] } | undefined
  const pageAt = (row: number, last = row, selected?: readonly number[]) => {
    const count = Math.min(512 - (row % 512), last - row + 1)
    if (cachedPage && row >= cachedPage.page.firstRow && row + count <= cachedPage.page.firstRow + cachedPage.page.rowCount) {
      // A single source row fits in one page. Add only the next requested field, keeping the
      // header and earlier fields without rebuilding a width-sized column array for every cell.
      if (transposed && cachedPage.page.rowCount === 1) return buildCopyPage(curSource, row, count, selected, cachedPage.page)
      const cols = cachedPage.cols
      if (!cols || cols.length === curSource.columns.length || (selected?.length === cols.length && selected.every((c, i) => c === cols[i]))) {
        return cachedPage.page
      }
    }
    const page = buildCopyPage(curSource, row, count, selected)
    cachedPage = { page, cols: selected }
    return page
  }
  try {
    const copied = await copyText({
      columns: textCols,
      pageAt,
      available: curSource.rowCount,
      parts,
      headers,
      crlf: platform === 'win32',
      format: resolvedFormat,
      ...(options?.dialect ? { dialect: options.dialect } : {}),
      ...(options?.tableName !== undefined ? { tableName: options.tableName } : {}),
      ...(options?.distinct ? { distinct: true } : {}),
      transposed,
      ...(transposed && headerColumn !== undefined ? { headerColumn } : {})
    }, async writer => {
      if (writer.bytes > limit) throw new RangeError('COPY_TOO_LARGE')
      await new Promise(resolve => setTimeout(resolve, 0))
      if (!isLatest(copyToken)) throw new Error('COPY_SUPERSEDED')
    })
    if (!isLatest(copyToken)) return
    if (copied.bytes > limit) {
      setCopyNotice({ text: 'Selection is too large to copy. Use Export instead.', error: true })
      return
    }
    if (resolvedFormat === 'sqlIn' && copied.text.length === 0) {
      setCopyNotice({ text: copied.nullsOmitted > 0 ? `Selection contains only NULL values (${copied.nullsOmitted} omitted).` : 'Selection contains no values to copy.' })
      return
    }
    const written = await writeClipboardText(utf8Decoder.decode(copied.text))
    if (!isLatest(copyToken)) return
    if (!written.ok) { setCopyNotice({ text: `Could not copy rows: ${written.error}`, error: true }); return }
    if (resolvedFormat === 'sqlIn' && copied.nullsOmitted > 0) {
      setCopyNotice({ text: `Copied SQL IN list (${copied.nullsOmitted} ${copied.nullsOmitted === 1 ? 'NULL value' : 'NULL values'} omitted).` })
    }
  } catch (err) {
    if (!isLatest(copyToken)) return
    if (err instanceof Error && err.message === 'COPY_SUPERSEDED') return
    if (err instanceof RangeError && err.message === 'COPY_TOO_LARGE') {
      setCopyNotice({ text: 'Selection is too large to copy. Use Export instead.', error: true })
    } else {
      setCopyNotice({ text: `Could not copy rows: ${err instanceof Error ? err.message : String(err)}`, error: true })
    }
  }
}

function DataViewerGridBody({
  packageId,
  viewerId,
  label,
  columns,
  rows,
  truncatedCells = 0,
  transposed,
  headerColumn,
  findQuery = '',
  findMatchIndex = 0,
  findCaseSensitive = false,
  emptyMessage = 'Waiting for Data Flow buffers…',
  stripText,
  onFindMatchCountChange,
  onOrderChange,
  onRequestFind,
  onRequestExport
}: DataViewerGridProps) {
  const { commands, platform, settings } = useWorkbench()
  const colsKey = useMemo(() => columnsSignature(columns), [columns])

  const [sortState, setSortState] = useState<{ readonly colsKey: string; readonly keys: readonly DataViewerSortKey[] }>({
    colsKey,
    keys: unsortedKeys
  })
  const sortKeys = sortState.colsKey === colsKey ? sortState.keys : unsortedKeys
  const setSortKeys = useCallback(
    (updater: (cur: readonly DataViewerSortKey[]) => readonly DataViewerSortKey[]) => {
      setSortState(cur => ({
        colsKey,
        keys: updater(cur.colsKey === colsKey ? cur.keys : unsortedKeys)
      }))
    },
    [colsKey]
  )

  const [filterState, setFilterState] = useState<{ readonly colsKey: string; readonly filters: DataViewerFilters }>({
    colsKey,
    filters: emptyFilters
  })
  const filters = filterState.colsKey === colsKey ? filterState.filters : emptyFilters
  const setFilter = useCallback((column: number | undefined, filter?: LiveValueFilter) => {
    setFilterState(cur => {
      const base = cur.colsKey === colsKey ? cur.filters : emptyFilters
      if (column === undefined) return { colsKey, filters: emptyFilters }
      const next = new Map(base)
      if (filter) next.set(column, filter)
      else next.delete(column)
      return { colsKey, filters: next }
    })
  }, [colsKey])

  useEffect(() => {
    setSortState(cur => (cur.colsKey === colsKey ? cur : { colsKey, keys: unsortedKeys }))
    setFilterState(cur => (cur.colsKey === colsKey ? cur : { colsKey, filters: emptyFilters }))
  }, [colsKey])

  const [copyNotice, setCopyNotice] = useState<{ readonly text: string; readonly error?: boolean } | undefined>()

  const order = useMemo(
    () => computeViewerDisplayOrder(columns, rows, filters, sortKeys),
    [columns, rows, filters, sortKeys]
  )

  useEffect(() => {
    onOrderChange?.(order)
  }, [order, onOrderChange])

  const source = useMemo(
    () => new DataViewerSource(columns, rows, order, truncatedCells),
    [columns, rows, order, truncatedCells]
  )

  const descriptor = useMemo(
    () => dataViewerDescriptor(columns, source.rowCount, truncatedCells),
    [columns, source.rowCount, truncatedCells]
  )

  const [debouncedFindQuery, setDebouncedFindQuery] = useState(findQuery)
  useEffect(() => {
    if (!findQuery.trim()) {
      setDebouncedFindQuery('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedFindQuery(findQuery), 120)
    return () => window.clearTimeout(timer)
  }, [findQuery])

  const { matches, cells: matchCells } = useMemo(
    () => findDataViewerMatches(source, debouncedFindQuery, findCaseSensitive),
    [source, debouncedFindQuery, findCaseSensitive]
  )

  const marks = useMemo(
    () => buildDataViewerMarksFromMatches(source, matches, matchCells, findMatchIndex),
    [source, matches, matchCells, findMatchIndex]
  )

  useEffect(() => {
    onFindMatchCountChange?.(matches.length)
  }, [matches.length, onFindMatchCountChange])

  // Owner-held GridViewState preserved across live batch swaps & Transpose remounts.
  const viewStateRef = useRef<GridViewState>({ topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
  const apiRef = useRef<GridShellApi | undefined>(undefined)
  const mountedSourceRef = useRef<DataViewerSource | undefined>(undefined)
  const findDisposerRef = useRef<(() => void) | undefined>(undefined)
  const latestRef = useRef<{
    readonly source: DataViewerSource
    readonly descriptor: ResultDescriptor
    readonly label: string
    readonly marks: GridMarks | undefined
    readonly transposed: boolean
    readonly headerColumn: number | undefined
    readonly onRequestFind: (() => void) | undefined
    readonly onRequestExport: ((order: readonly number[] | undefined) => void) | undefined
  } | undefined>({ source, descriptor, label, marks, transposed, headerColumn, onRequestFind, onRequestExport })
  latestRef.current = { source, descriptor, label, marks, transposed, headerColumn, onRequestFind, onRequestExport }

  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null)
  const rootElRef = useRef<HTMLDivElement | null>(null)
  rootElRef.current = rootEl

  // Register Ctrl+F Find handler scoped by (packageId, window) with a single ref-backed disposer.
  const registerFindHandler = useCallback(() => {
    findDisposerRef.current?.()
    findDisposerRef.current = undefined
    if (latestRef.current?.onRequestFind) {
      findDisposerRef.current = registerSsisDataViewerFindHandler(
        () => latestRef.current?.onRequestFind?.(),
        { ...(packageId ? { packageId } : {}), element: rootElRef.current }
      )
    }
  }, [packageId])

  const handleFocusIn = useCallback(() => {
    registerFindHandler()
  }, [registerFindHandler])

  useEffect(() => {
    if (!onRequestFind) {
      findDisposerRef.current?.()
      findDisposerRef.current = undefined
      return
    }
    registerFindHandler()
    return () => {
      findDisposerRef.current?.()
      findDisposerRef.current = undefined
    }
  }, [viewerId, packageId, rootEl, onRequestFind, registerFindHandler])

  const mount = useCallback((create: (spec: GridSpec) => GridView) => {
    const cur = latestRef.current
    if (!cur) return () => {}
    const state = viewStateRef.current
    if (state.selection) {
      state.selection = remapSelection(state.selection, row => row, cur.source.rowCount, cur.source.columns.length)
    }
    mountedSourceRef.current = cur.source
    const view = create({
      handle: cur.source,
      descriptor: cur.descriptor,
      state,
      entry: `ssis-dv:${viewerId}`,
      resultNumber: 1,
      resultCount: 1,
      label: cur.label,
      showTypes: true,
      widest: dataViewerWidest(cur.descriptor.columns),
      clipboardKeys: false,
      sortable: true,
      transposed: cur.transposed,
      ...(cur.transposed && cur.headerColumn !== undefined ? { headerColumn: cur.headerColumn } : {}),
      onSelection: () => {},
      onCopy: headers => { void commands.execute(headers ? 'output.copyWithHeaders' : 'output.copy', undefined, 'keybinding') },
      onEscape: () => false
    })
    if (cur.marks) {
      view.setMarks(cur.marks)
    }
    return () => {
      view.dispose()
      mountedSourceRef.current = undefined
    }
  }, [viewerId, commands])

  // Live batch updates, sort, and filter changes swap cleanly in-place via GridView.swap(...) without remounting!
  useEffect(() => {
    const view = apiRef.current?.view()
    const prev = mountedSourceRef.current
    if (!view || !prev || prev === source) return
    mountedSourceRef.current = source
    view.swap(source, descriptor, createDataViewerRowMap(prev, source))
  }, [source, descriptor])

  // Apply native GridMarks highlighting and reveal active match whenever Find query/match changes.
  useEffect(() => {
    const view = apiRef.current?.view()
    if (!view) return
    view.setMarks(marks)
    if (marks?.current) {
      view.revealMark(false)
    }
  }, [marks])

  const sortBy = useCallback((column: number | undefined, descending = false, add = false) => {
    setSortKeys(current =>
      column === undefined
        ? unsortedKeys
        : sortKeysBy(current, column, descending ? 'descending' : 'ascending', add, maxSortKeys, desc => ({ column, descending: desc }))
    )
  }, [setSortKeys])

  const liveOutput = useMemo<LiveOutput>(() => {
    const view = () => apiRef.current?.view()
    const hasRows = () => source.rowCount > 0 && columns.length > 0
    return {
      sortable: true,
      filterable: true,
      hasRows,
      hasSelection: () => hasRows() && !!view()?.currentSelection(),
      hasSingleColumnSelection: () => {
        const curSource = mountedSourceRef.current, selection = view()?.currentSelection()
        return !!curSource && isDataViewerSingleColumnSelection(selection, curSource, transposed)
      },
      activeColumn: () => view()?.currentSelection()?.active.column,
      columnName: col => columns[col]?.name,
      canSort: col => col >= 0 && col < columns.length,
      canFilter: col => col >= 0 && col < columns.length,
      sorted: () => sortKeys.length > 0,
      filtered: () => filters.size > 0,
      copy: (headers, format, options) => {
        const curSource = mountedSourceRef.current
        const selection = view()?.currentSelection()
        if (!curSource || !selection) return
        void runDataViewerCopy({
          source: curSource,
          selection,
          headers,
          format,
          options,
          multiline: settings.getSnapshot().values['queryResults.grid.copyMultiline'],
          platform,
          transposed,
          headerColumn,
          copyBytesLimit,
          beginCopy,
          latestCopy,
          writeClipboardText: text => window.varia.writeClipboardText(text),
          setCopyNotice
        })
      },
      selectAll: () => view()?.selectAll(),
      sort: (column, descending, add) => sortBy(column, descending, add),
      clearSort: () => sortBy(undefined),
      fitColumn: column => view()?.fitColumn(column),
      filterColumn: column => apiRef.current?.openFunnel(column),
      clearFilters: () => setFilter(undefined),
      canSave: () => hasRows() && !!latestRef.current?.onRequestExport,
      save: () => { latestRef.current?.onRequestExport?.(mountedSourceRef.current?.order) },
      canFind: () => !!latestRef.current?.onRequestFind,
      find: () => { latestRef.current?.onRequestFind?.() }
    }
  }, [source, columns, sortKeys, filters, platform, settings, transposed, headerColumn, sortBy, setFilter])

  useEffect(() => (rootEl ? registerLiveOutput(rootEl, liveOutput) : undefined), [rootEl, liveOutput])

  const headerSort = useMemo<HeaderSortKey[]>(
    () => sortKeys.map(k => ({ column: k.column, descending: k.descending })),
    [sortKeys]
  )

  const filterSourceState = useRef({ columns, rows, filters })
  filterSourceState.current = { columns, rows, filters }

  useEffect(() => () => {
    findDisposerRef.current?.()
    findDisposerRef.current = undefined
    latestRef.current = undefined
    mountedSourceRef.current = undefined
    filterSourceState.current = { columns: [], rows: [], filters: emptyFilters }
  }, [])

  const funnels = useMemo<GridFunnels | undefined>(() => {
    if (columns.length === 0) return undefined
    return {
      source: {
        ...liveFilterSource({
          columnId: col => (col >= 0 && col < filterSourceState.current.columns.length ? String(col) : undefined),
          facet: id => viewerFacet(filterSourceState.current.rows, Number(id), filterSourceState.current.filters),
          filterOf: id => filterSourceState.current.filters.get(Number(id)),
          apply: (id, next) => setFilter(Number(id), next),
          maxValues: maxFilterFacetValues
        }),
        note: () => undefined
      },
      filtered: new Set(filters.keys()),
      columnName: col => filterSourceState.current.columns[col]?.name
    }
  }, [columns.length, filters, setFilter])

  const onApi = useCallback((api: GridShellApi | undefined) => { apiRef.current = api }, [])

  // Toggling `transposed` changes `mountKey` cleanly since GridView.transposed is fixed per mount.
  const mountKey = `ssis-dv|${viewerId}|${colsKey}|${transposed ? 'T' : 'N'}|${headerColumn ?? 'none'}|${instanceKey(viewStateRef.current)}`

  const effectiveStrip = copyNotice
    ? { text: copyNotice.text, ...(copyNotice.error ? { error: true } : { plain: true }) }
    : stripText
      ? { text: stripText, quiet: true }
      : undefined

  const goneMessage = columns.length === 0 ? emptyMessage : undefined
  const emptyOverlay = columns.length > 0 && source.rowCount === 0
    ? (filters.size > 0 ? 'No buffered rows match the active column filters.' : emptyMessage)
    : undefined

  return <GridShell
    mountKey={mountKey}
    mount={mount}
    onApi={onApi}
    contents="rows"
    frameProps={{ className: 'ssis-dv-grid-frame', 'data-ssis-data-viewer': viewerId }}
    rootProps={{
      'aria-label': label,
      'data-output-view': 'live',
      'data-ssis-data-viewer-grid': viewerId,
      onFocus: handleFocusIn
    }}
    rootRef={setRootEl}
    sort={headerSort}
    onSort={(column, add) => setSortKeys(current => cycleSortKeys(current, column, add, maxSortKeys, descending => ({ column, descending })))}
    {...(funnels ? { funnels } : {})}
    update={{ resultCount: 1, showTypes: true, headerColumn: transposed ? (headerColumn ?? null) : null }}
    gone={goneMessage}
    empty={emptyOverlay}
    strip={effectiveStrip}
  />
}

export default function DataViewerGrid(props: DataViewerGridProps) {
  return <GridErrorBoundary contents="rows" frameProps={{ className: 'ssis-dv-grid-frame', 'data-ssis-data-viewer': props.viewerId }}>
    <DataViewerGridBody {...props} />
  </GridErrorBoundary>
}
