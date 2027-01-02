// Copy and Save Results As text in TypeScript: the twin of the C# ResultTextWriter, held to the same goldens
// (tests/fixtures/results-text/cases.json, checked by tests/results-text.test.ts and Varia.Backend.Tests/TextChecks.cs),
// so the two write byte-identical text. Local tables (src/shared/results/local-table.ts) and the fake backend
// (tests/fixtures/backend.mjs) write through it; query results are written by the C# writer, where their rows are. It
// reads decoded pages (src/shared/ipc/wire/pages.ts) and works on UTF-8 bytes, as the C# writer does. Plain erasable
// TypeScript, so Node runs it unbuilt.
import type { ColumnView, PageView, WireKind } from '../ipc/wire/pages.ts'
import { baseTypeName, sortKindOf, type SortKind } from './sort-kind.ts'

export const MAX_SAFE = Number.MAX_SAFE_INTEGER
export const NO_COLUMN_NAME = '(No column name)'
/** Source rows a transposed copy or save writes: those a transposed grid draws (limits.transpose.maxRows). */
export const MAX_TRANSPOSED_ROWS = 4095
const NAME_FIELD = 'Column'
const FIELD_NAME_CHARS = 128
const encoder = new TextEncoder()
const bytes = (text: string): Uint8Array => encoder.encode(text)
const literals = new Map<string, Uint8Array>()
/** A literal's bytes, encoded once: quotes, separators and escapes are written per cell, some per byte. */
const literal = (text: string): Uint8Array => { let encoded = literals.get(text); if (!encoded) literals.set(text, encoded = encoder.encode(text)); return encoded }
const numberKinds = new Set<SortKind>(['integer', 'decimal', 'float'])
const jsonNumber = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/
// A JSON number keeps its digits through a double (how most readers parse one) at 15 significant digits or fewer, provided it stays finite.
const keepsValue = (text: string) => Number.isFinite(Number(text)) && text.split(/[eE]/)[0].replace(/[-.]/g, '').replace(/^0+/, '').replace(/0+$/, '').length <= 15
const hexDigits = bytes('0123456789ABCDEF')
const B = { tab: 9, lf: 10, cr: 13, quote: 34, comma: 44, backslash: 92 } as const

export type TextFormat = 'tsv' | 'csv' | 'json' | 'sqlIn' | 'sqlInsert' | 'markdown'
export type TsvMode = 'flatten' | 'raw' | 'quoted'
export type SqlDialect = 'sqlserver' | 'bigquery'
export type CopyFormat = 'tsv' | 'raw' | 'quotedTsv' | 'csv' | 'json' | 'sqlIn' | 'sqlInsert' | 'markdown'
export type CopyMultilineMode = 'flatten' | 'quote' | 'raw'
/** Picks the copy format for standard Copy: headers always flatten to TSV; a single cell without headers copies verbatim
 *  raw; multi-cell without headers follows the user's multi-cell copy setting. */
export function resolveCopyFormat(o: { readonly headers: boolean; readonly singleCell: boolean; readonly multiline: CopyMultilineMode }): CopyFormat {
  if (o.headers) return 'tsv'
  if (o.singleCell) return 'raw'
  return o.multiline === 'raw' ? 'raw' : o.multiline === 'quote' ? 'quotedTsv' : 'tsv'
}
export interface TextOptions {
  readonly format: TextFormat
  readonly headers: boolean
  readonly nullAsEmpty: boolean
  readonly crlf: boolean
  readonly trailingEol: boolean
  readonly bom: boolean
  readonly clipboard?: boolean
  readonly tsvMode?: TsvMode
  readonly dialect?: SqlDialect
  readonly tableName?: string
  readonly distinct?: boolean
}
/** A column as the writer needs it: its name, its SQL type (numbers and bits are typed in JSON) and how its cells travel. */
export interface TextColumn { readonly name: string; readonly dataType: string; readonly wire: WireKind; readonly role?: string; readonly sortKind?: SortKind }
/** Inclusive [first, last] ranges of rows and of columns. */
export interface TextPart { readonly rows: readonly (readonly [number, number])[]; readonly columns: readonly (readonly [number, number])[] }
export interface ResolvedPart { readonly rows: readonly (readonly [number, number])[]; readonly columns: readonly number[] }
/** The decoded page containing a row. Writers also supply the end of the range and its selected columns. */
export type PageAt = (row: number, last?: number, selected?: readonly number[]) => PageView
export type WriteChunk = (chunk: Uint8Array) => Promise<void>

export const isCopyFormat = (value: unknown): value is CopyFormat =>
  value === 'tsv' || value === 'raw' || value === 'quotedTsv' || value === 'csv' || value === 'json' || value === 'sqlIn' || value === 'sqlInsert' || value === 'markdown'
export const isSqlDialect = (value: unknown): value is SqlDialect => value === undefined || value === 'sqlserver' || value === 'bigquery'
export interface CopyOptionsExtra { readonly dialect?: SqlDialect; readonly tableName?: string; readonly distinct?: boolean }
/** Copy: tab-separated (flattened, raw or spreadsheet-quoted), CSV, JSON, SQL IN, SQL INSERT or Markdown table, platform EOL between lines and none after the last, NUL as a space. */
export function copyOptions(headers: boolean, crlf: boolean, format: CopyFormat = 'tsv', extra?: CopyOptionsExtra): TextOptions {
  const dialect = extra?.dialect ?? 'sqlserver'
  switch (format) {
    case 'tsv': return { format: 'tsv', headers, nullAsEmpty: false, crlf, trailingEol: false, bom: false, clipboard: true, tsvMode: 'flatten' }
    case 'raw': return { format: 'tsv', headers, nullAsEmpty: false, crlf, trailingEol: false, bom: false, clipboard: true, tsvMode: 'raw' }
    case 'quotedTsv': return { format: 'tsv', headers, nullAsEmpty: false, crlf, trailingEol: false, bom: false, clipboard: true, tsvMode: 'quoted' }
    case 'csv': return { format: 'csv', headers, nullAsEmpty: true, crlf, trailingEol: false, bom: false, clipboard: true }
    case 'json': return { format: 'json', headers: false, nullAsEmpty: false, crlf: false, trailingEol: false, bom: false, clipboard: true }
    case 'sqlIn': return { format: 'sqlIn', headers: false, nullAsEmpty: false, crlf, trailingEol: false, bom: false, clipboard: true, dialect, distinct: extra?.distinct ?? false }
    case 'sqlInsert': return { format: 'sqlInsert', headers: true, nullAsEmpty: false, crlf, trailingEol: false, bom: false, clipboard: true, dialect, tableName: extra?.tableName }
    case 'markdown': return { format: 'markdown', headers: true, nullAsEmpty: false, crlf, trailingEol: false, bom: false, clipboard: true }
  }
}
/** Save: CSV and TSV with a BOM and CRLF after every line; JSON with LF, no BOM and no header. */
export const exportOptions = (format: TextFormat, headers: boolean, nullText: 'empty' | 'NULL'): TextOptions => ({ format, headers: headers && format !== 'json', nullAsEmpty: nullText === 'empty', crlf: format !== 'json', trailingEol: true, bom: format !== 'json' })

/** A growing list of 1 MiB chunks, so large output never needs one huge buffer. */
export class ChunkedBytes {
  readonly size: number
  length = 0
  private full: Uint8Array[] = []
  private chunk: Uint8Array
  private used = 0
  constructor(size = 1024 * 1024) { this.size = size; this.chunk = new Uint8Array(size) }
  write(data: Uint8Array): void {
    const len = data.length
    if (len === 0) return
    if (len <= this.size - this.used) {
      this.chunk.set(data, this.used)
      this.used += len
      this.length += len
      return
    }
    let offset = 0
    while (offset < len) {
      if (this.used === this.size) this.seal()
      const count = Math.min(this.size - this.used, len - offset)
      this.chunk.set(data.subarray(offset, offset + count), this.used)
      this.used += count
      offset += count
    }
    this.length += len
  }
  seal(): void {
    if (this.used === 0) return
    this.full.push(this.used === this.size ? this.chunk : this.chunk.slice(0, this.used))
    this.chunk = new Uint8Array(this.size)
    this.used = 0
  }
  /** Sealed chunks, oldest first; each is taken once. */
  take(): Uint8Array[] { return this.full.splice(0) }
  get hasChunks(): boolean { return this.full.length > 0 }
  /** Await each write before producing more output. The sink borrows each chunk only until its write settles. */
  async drain(write: WriteChunk, final = false): Promise<void> {
    const chunks = this.take()
    if (final && this.used > 0) {
      chunks.push(this.chunk.subarray(0, this.used))
      this.used = 0
    }
    try {
      for (const chunk of chunks) {
        await write(chunk)
        chunk.fill(0)
      }
    } catch (error) {
      for (const chunk of chunks) chunk.fill(0)
      this.chunk.fill(0)
      throw error
    }
  }
  /** Everything written, as one array. */
  bytes(): Uint8Array {
    this.seal()
    const out = new Uint8Array(this.length)
    let at = 0
    for (const chunk of this.full) { out.set(chunk, at); at += chunk.length }
    return out
  }
}

type CellKind = 'binary' | 'bit' | 'number' | 'text'
function kind(column: TextColumn): CellKind {
  if (column.wire === 'binary') return 'binary'
  const sort = sortKindOf(column)
  return sort === 'boolean' ? 'bit' : numberKinds.has(sort) ? 'number' : 'text'
}
type SqlStyle = 'ordinary' | 'temporal' | 'legacyDate' | 'NUMERIC' | 'BIGNUMERIC'
function sqlStyle(column: TextColumn): SqlStyle {
  const sort = sortKindOf(column)
  if (sort === 'datetime' && ['datetime', 'smalldatetime'].includes(baseTypeName(column.dataType))) return 'legacyDate'
  if (sort === 'decimal') {
    const base = baseTypeName(column.dataType)
    if (base === 'numeric') return 'NUMERIC'
    if (base === 'bignumeric') return 'BIGNUMERIC'
  }
  return sort === 'date' || sort === 'time' || sort === 'datetime' || sort === 'timestamp' ? 'temporal' : 'ordinary'
}

/** `name`, or with _2, _3 and so on when it is already used. */
function unique(used: Set<string>, name: string, next = new Map<string, number>()): string {
  if (!used.has(name)) { used.add(name); return name }
  // Each repeated name goes on from its last suffix: a header column of few values repeats one thousands of times.
  let n = next.get(name) ?? 2, key
  do key = `${name}_${n++}`
  while (used.has(key))
  used.add(key)
  next.set(name, n)
  return key
}
function jsonKey(key: string): Uint8Array {
  const out = new ChunkedBytes(64 * 1024)
  jsonString(out, bytes(key))
  return out.bytes()
}
/** JSON keys: a blank name becomes Column{ordinal}; a repeated one gets _2, _3 and so on. */
function jsonKeys(columns: readonly Pick<TextColumn, 'name'>[]): Uint8Array[] {
  const used = new Set<string>(), next = new Map<string, number>()
  return columns.map((column, index) => jsonKey(unique(used, column.name === '' ? `Column${index + 1}` : column.name, next)))
}
/** The bytes of each column's JSON key as a save writes it (quoted and escaped, Column{n} or _n as needed). */
export function jsonKeyBytes(columns: readonly Pick<TextColumn, 'name'>[]): number[] { return jsonKeys(columns).map(key => key.length) }

function bit(bitmap: Uint8Array | undefined, row: number): boolean { return bitmap !== undefined && (bitmap[row >>> 3] & (1 << (row & 7))) !== 0 }

const fieldDecoder = new TextDecoder('utf-8', { ignoreBOM: true })
/** A source row's field name from a header column's value, as a transposed grid's header shows it: NULL, (blank), binary
 *  as 0x hex, and at most 128 characters. */
export function fieldName(page: PageView, row: number, column: number): string {
  const chunk = page.columns[column]
  if (chunk.validity !== undefined && !bit(chunk.validity, row)) return 'NULL'
  const value = chunk.data.subarray(chunk.offsets[row], chunk.offsets[row + 1])
  if (chunk.wire === 'binary') {
    const out = new ChunkedBytes(1024)
    hex(out, value.subarray(0, (FIELD_NAME_CHARS - 2) / 2))
    return '0x' + fieldDecoder.decode(out.bytes())
  }
  if (value.length === 0) return '(blank)'
  let take = Math.min(value.length, 4 * (FIELD_NAME_CHARS + 1))
  while (take < value.length && take > 0 && (value[take] & 0xc0) === 0x80) take--
  // A line break, TAB or NUL is a space, as tab-separated text writes one, so distinct names stay distinct once written.
  const text = fieldDecoder.decode(value.subarray(0, take)).replace(/\r\n|[\t\n\r\0]/g, ' ')
  if (text.length <= FIELD_NAME_CHARS) return text
  const high = text.charCodeAt(FIELD_NAME_CHARS - 1)
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? FIELD_NAME_CHARS - 1 : FIELD_NAME_CHARS)
}
/** Transposed text's field names after "Column", made distinct as JSON keys are, in every format. */
export function uniqueFields(names: readonly string[]): string[] {
  const used = new Set([NAME_FIELD]), next = new Map<string, number>()
  return names.map(name => unique(used, name, next))
}

/** Writes text verbatim, replacing NUL with a space on the clipboard so Windows never truncates at NUL. */
function writeClipboardSafe(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined): void {
  if (!clipboard) { out.write(text); return }
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== 0) continue
    out.write(text.subarray(start, i))
    out.write(literal(' '))
    start = i + 1
  }
  out.write(text.subarray(start))
}

function writeQuoted(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined): void {
  out.write(literal('"'))
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const value = text[i]
    if (value === B.quote) {
      out.write(text.subarray(start, i + 1))
      out.write(literal('"'))
      start = i + 1
    } else if (clipboard && value === 0) {
      out.write(text.subarray(start, i))
      out.write(literal(' '))
      start = i + 1
    }
  }
  out.write(text.subarray(start))
  out.write(literal('"'))
}

/** CRLF, CR, LF and TAB (and NUL on the clipboard, which Windows ends at the first one) each become one space. */
function flattenedTsvText(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined): void {
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const value = text[i]
    if (value !== B.tab && value !== B.lf && value !== B.cr && !(clipboard && value === 0)) continue
    out.write(text.subarray(start, i))
    out.write(literal(' '))
    if (value === B.cr && text[i + 1] === B.lf) i++
    start = i + 1
  }
  out.write(text.subarray(start))
}

/** Spreadsheet-safe TSV: quoted only when it holds a tab, quote, CR or LF. */
function quotedTsvField(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined): void {
  let needsQuotes = false
  for (let i = 0; i < text.length; i++) {
    const value = text[i]
    if (value === B.tab || value === B.quote || value === B.cr || value === B.lf) { needsQuotes = true; break }
  }
  if (!needsQuotes) { writeClipboardSafe(out, text, clipboard); return }
  writeQuoted(out, text, clipboard)
}

function tsvText(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined, mode: TsvMode | undefined): void {
  if (mode === 'raw') writeClipboardSafe(out, text, clipboard)
  else if (mode === 'quoted') quotedTsvField(out, text, clipboard)
  else flattenedTsvText(out, text, clipboard)
}

function tsvHeaderText(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined, mode: TsvMode | undefined): void {
  if (mode === 'quoted') quotedTsvField(out, text, clipboard)
  else flattenedTsvText(out, text, clipboard)
}

/** RFC 4180: quoted only when needed, or when empty so '' differs from NULL. */
function csvField(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined): void {
  if (text.length > 0) {
    let needsQuotes = false
    for (let i = 0; i < text.length; i++) {
      const value = text[i]
      if (value === B.comma || value === B.quote || value === B.cr || value === B.lf) { needsQuotes = true; break }
    }
    if (!needsQuotes) { writeClipboardSafe(out, text, clipboard); return }
  }
  writeQuoted(out, text, clipboard)
}

const escapes: Readonly<Record<number, string>> = { [B.quote]: '\\"', [B.backslash]: '\\\\', [B.lf]: '\\n', [B.cr]: '\\r', [B.tab]: '\\t', 8: '\\b', 12: '\\f' }
/** Quote, backslash, C0, U+2028 and U+2029 escaped; everything else raw UTF-8. */
function jsonString(out: ChunkedBytes, text: Uint8Array): void {
  out.write(literal('"'))
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const value = text[i]
    if (value === 0xe2 && text[i + 1] === 0x80 && (text[i + 2] === 0xa8 || text[i + 2] === 0xa9)) {
      out.write(text.subarray(start, i))
      out.write(literal(text[i + 2] === 0xa8 ? '\\u2028' : '\\u2029'))
      i += 2
      start = i + 1
      continue
    }
    if (value >= 0x20 && value !== B.quote && value !== B.backslash) continue
    out.write(text.subarray(start, i))
    out.write(literal(escapes[value] ?? '\\u00' + value.toString(16).toUpperCase().padStart(2, '0')))
    start = i + 1
  }
  out.write(text.subarray(start))
  out.write(literal('"'))
}

function hex(out: ChunkedBytes, data: Uint8Array): void {
  const text = new Uint8Array(2 * data.length)
  for (let i = 0; i < data.length; i++) { text[2 * i] = hexDigits[data[i] >> 4]; text[2 * i + 1] = hexDigits[data[i] & 15] }
  out.write(text)
}

const sqlNumber = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

function writeSqlServerString(out: ChunkedBytes, text: Uint8Array, style: SqlStyle, clipboard: boolean | undefined): void {
  out.write(literal(style === 'temporal' || style === 'legacyDate' ? "'" : "N'"))
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const value = text[i]
    if (i === 10 && value === 32 && style === 'legacyDate') {
      // The ISO separator keeps datetime and smalldatetime independent of SET DATEFORMAT.
      out.write(text.subarray(start, i))
      out.write(literal('T'))
      start = i + 1
    } else if (value === 39) {
      out.write(text.subarray(start, i))
      out.write(literal("''"))
      start = i + 1
    } else if (clipboard && value === 0) {
      out.write(text.subarray(start, i))
      out.write(literal(' '))
      start = i + 1
    }
  }
  out.write(text.subarray(start))
  out.write(literal("'"))
}

function writeBigQueryString(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined): void {
  out.write(literal("'"))
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const value = text[i]
    let escaped: string | undefined
    if (value === B.backslash) escaped = '\\\\'
    else if (value === 39) escaped = "\\'"
    else if (value === B.lf) escaped = '\\n'
    else if (value === B.cr) escaped = '\\r'
    else if (value === B.tab) escaped = '\\t'
    else if (clipboard && value === 0) escaped = '\\x00'
    if (escaped === undefined) continue
    out.write(text.subarray(start, i))
    out.write(literal(escaped))
    start = i + 1
  }
  out.write(text.subarray(start))
  out.write(literal("'"))
}

function parseAsciiBool(text: Uint8Array): boolean | undefined {
  if (text.length === 1) {
    if (text[0] === 49) return true
    if (text[0] === 48) return false
    return undefined
  }
  if (text.length !== 4 && text.length !== 5) return undefined
  const s = String.fromCharCode(...text).toLowerCase()
  return s === 'true' ? true : s === 'false' ? false : undefined
}

function trimAsciiSpaces(text: Uint8Array): Uint8Array {
  let start = 0, end = text.length
  while (start < end && (text[start] === 32 || text[start] === 9)) start++
  while (end > start && (text[end - 1] === 32 || text[end - 1] === 9)) end--
  return start === 0 && end === text.length ? text : text.subarray(start, end)
}

// Result descriptors are display text. Rebuild constructors from known types and simple field
// names only, so neither a cut descriptor nor an arbitrary field name can become SQL.
interface InsertType { readonly sql: string; readonly element?: InsertType; readonly fields?: readonly { name: string; type: InsertType }[] }
const unsupportedType: InsertType = { sql: '' }
function bigQueryInsertType(column: TextColumn): InsertType | undefined {
  const type = column.dataType.trim()
  if (!/^(JSON|INTERVAL|GEOGRAPHY|RANGE|ARRAY|STRUCT|RECORD)\b/i.test(type)) return undefined
  if (type.length > 256) return unsupportedType
  const words = type.match(/[A-Za-z0-9_]+|\S/g) ?? []
  let at = 0
  const next = () => words[at++] ?? ''
  function read(depth: number): InsertType | undefined {
    if (depth > 32) return
    const sql = next().toUpperCase()
    if (sql === 'ARRAY') {
      if (next() !== '<') return
      const element = read(depth + 1)
      if (!element || element.element || next() !== '>') return
      return { sql: 'ARRAY<' + element.sql + '>', element }
    }
    if (sql === 'STRUCT') {
      if (next() !== '<') return
      const fields: { name: string; type: InsertType }[] = []
      for (;;) {
        const name = next()
        if (!/^[A-Za-z_]/.test(name) || fields.some(field => field.name.toLowerCase() === name.toLowerCase())) return
        const member = read(depth + 1)
        if (!member) return
        fields.push({ name, type: member })
        const separator = next()
        if (separator === '>') break
        if (separator !== ',') return
      }
      return { sql: 'STRUCT<' + fields.map(field => '`' + field.name + '` ' + field.type.sql).join(', ') + '>', fields }
    }
    if (sql === 'RANGE') {
      if (next() !== '<') return
      const bound = next().toUpperCase()
      if (!['DATE', 'DATETIME', 'TIMESTAMP'].includes(bound) || next() !== '>') return
      return { sql: 'RANGE<' + bound + '>' }
    }
    if (words[at] === '(' && /^(STRING|BYTES|NUMERIC|BIGNUMERIC)$/.test(sql)) {
      at++
      if (!/^\d+$/.test(next())) return
      if ((sql === 'NUMERIC' || sql === 'BIGNUMERIC') && words[at] === ',') {
        at++
        if (!/^\d+$/.test(next())) return
      }
      if (next() !== ')') return
    }
    if ((sql === 'JSON' && depth === 0) || /^(STRING|BYTES|BOOL|INT64|FLOAT64|NUMERIC|BIGNUMERIC|DATE|TIME|DATETIME|TIMESTAMP|GEOGRAPHY|INTERVAL)$/.test(sql)) return { sql }
    return
  }
  const parsed = read(0)
  return at === words.length && parsed ? parsed : unsupportedType
}

function writeBigQueryInsert(out: ChunkedBytes, type: InsertType, data: Uint8Array, name: string, truncated: boolean, clipboard: boolean | undefined): void {
  const refuse = (): never => { throw new RangeError("Cannot copy column '" + name + "' as a BigQuery INSERT. Select a complete value or convert this column to a scalar type.") }
  if (truncated || !type.sql) refuse()
  function scalar(sql: string, value: Uint8Array): void {
    const prefix = sql === 'STRING' ? '' : sql === 'JSON' || sql.startsWith('RANGE<') ? sql + ' '
      : sql === 'GEOGRAPHY' ? 'ST_GEOGFROMTEXT(' : sql === 'BYTES' ? 'FROM_BASE64(' : 'CAST('
    out.write(bytes(prefix))
    writeBigQueryString(out, value, clipboard)
    if (prefix === 'CAST(') out.write(bytes(' AS ' + sql + ')'))
    else if (prefix.endsWith('(')) out.write(literal(')'))
  }
  if (!type.element && !type.fields) return scalar(type.sql, data)

  function member(item: InsertType, value: unknown): void {
    if (value === null) { out.write(literal('NULL')); return }
    if (item.element) {
      if (!Array.isArray(value)) return refuse()
      out.write(bytes(item.sql + '['))
      for (let i = 0; i < value.length; i++) {
        if (i) out.write(literal(', '))
        member(item.element, value[i])
      }
      out.write(literal(']'))
    } else if (item.fields) {
      if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== item.fields.length) return refuse()
      out.write(bytes(item.sql + '('))
      for (let i = 0; i < item.fields.length; i++) {
        const field = item.fields[i]
        if (!Object.hasOwn(value, field.name)) return refuse()
        if (i) out.write(literal(', '))
        member(field.type, (value as Record<string, unknown>)[field.name])
      }
      out.write(literal(')'))
    } else if (item.sql === 'BOOL') {
      if (typeof value !== 'boolean') return refuse()
      out.write(literal(value ? 'TRUE' : 'FALSE'))
    } else {
      if (typeof value !== 'string') return refuse()
      if (item.sql === 'INT64') {
        if (!/^[+-]?\d{1,19}$/.test(value)) return refuse()
        const integer = BigInt(value)
        if (BigInt.asIntN(64, integer) !== integer) return refuse()
        out.write(bytes(integer.toString()))
      } else scalar(item.sql, bytes(value))
    }
  }
  // Preserve the exact spelling of JSON numeric tokens. Server-provided INT64 and NUMERIC
  // members already arrive as strings in both REST and Arrow results.
  let parsed: unknown
  try {
    parsed = JSON.parse(fieldDecoder.decode(data), (_key, value: unknown, context?: { source?: string }) =>
      typeof value === 'number' ? context?.source ?? refuse() : value)
  } catch { return refuse() }
  member(type, parsed)
}

function writeSqlValue(out: ChunkedBytes, value: Uint8Array, cellKind: CellKind, style: SqlStyle, dialect: SqlDialect, clipboard: boolean | undefined): void {
  if (cellKind === 'binary') {
    if (dialect === 'bigquery') {
      out.write(literal("FROM_HEX('"))
      hex(out, value)
      out.write(literal("')"))
    } else {
      out.write(literal('0x'))
      hex(out, value)
    }
    return
  }
  if (cellKind === 'bit') {
    const parsed = parseAsciiBool(value)
    if (parsed !== undefined) {
      out.write(literal(dialect === 'bigquery' ? (parsed ? 'TRUE' : 'FALSE') : (parsed ? '1' : '0')))
      return
    }
  }
  if (cellKind === 'number') {
    const trimmed = trimAsciiSpaces(value)
    if (trimmed.length > 0 && trimmed.length <= 128) {
      const ascii = String.fromCharCode(...trimmed)
      const lower = ascii.toLowerCase()
      if (lower === 'nan') { out.write(literal(dialect === 'bigquery' ? "CAST('NaN' AS FLOAT64)" : 'CAST(NULL AS float)')); return }
      if (lower === 'infinity' || lower === '+infinity' || lower === 'inf' || lower === '+inf') { out.write(literal(dialect === 'bigquery' ? "CAST('Infinity' AS FLOAT64)" : 'CAST(NULL AS float)')); return }
      if (lower === '-infinity' || lower === '-inf') { out.write(literal(dialect === 'bigquery' ? "CAST('-Infinity' AS FLOAT64)" : 'CAST(NULL AS float)')); return }
      if (sqlNumber.test(ascii)) {
        if (dialect === 'bigquery' && (style === 'NUMERIC' || style === 'BIGNUMERIC') && /^-?\d{19,}$/.test(ascii)) {
          const integer = BigInt(ascii)
          if (BigInt.asIntN(64, integer) !== integer) {
            out.write(literal(style === 'NUMERIC' ? "NUMERIC '" : "BIGNUMERIC '"))
            out.write(trimmed)
            out.write(literal("'"))
            return
          }
        }
        out.write(trimmed)
        return
      }
    }
  }
  if (dialect === 'bigquery') writeBigQueryString(out, value, clipboard)
  else writeSqlServerString(out, value, style, clipboard)
}

function sanitizeClipboardString(text: string, clipboard: boolean | undefined): string {
  return clipboard ? text.replace(/\0/g, ' ') : text
}

function quoteSqlIdentifier(name: string, dialect: SqlDialect, clipboard: boolean | undefined): string {
  const clean = sanitizeClipboardString(name, clipboard)
  if (dialect === 'bigquery') return '`' + clean.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`'
  return '[' + clean.replace(/\]/g, ']]') + ']'
}

function formatSqlTableName(rawTableName: string | undefined, dialect: SqlDialect, clipboard: boolean | undefined): string {
  const trimmed = sanitizeClipboardString((rawTableName ?? '').trim(), clipboard)
  if (trimmed === '') return dialect === 'bigquery' ? '`dataset.table_name`' : '[dbo].[TableName]'
  if (dialect === 'bigquery') {
    let target = trimmed
    if (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length >= 2) {
      const inner = trimmed.slice(1, -1)
      let unescaped = ''
      let valid = true
      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i]
        if (ch === '\\' && i + 1 < inner.length && (inner[i + 1] === '`' || inner[i + 1] === '\\')) {
          unescaped += inner[i + 1]
          i++
          continue
        }
        if (ch === '`') { valid = false; break }
        unescaped += ch
      }
      if (valid && unescaped.length > 0) target = unescaped
    }
    return '`' + target.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`'
  }
  const parts: string[] = []
  let i = 0
  let ok = !trimmed.endsWith('.')
  while (ok && i < trimmed.length) {
    if (trimmed[i] === '[') {
      i++
      let segment = ''
      let closed = false
      while (i < trimmed.length) {
        if (trimmed[i] === ']') {
          if (i + 1 < trimmed.length && trimmed[i + 1] === ']') { segment += ']'; i += 2; continue }
          closed = true
          i++
          break
        }
        segment += trimmed[i]
        i++
      }
      if (!closed || segment.length === 0) { ok = false; break }
      parts.push(segment)
      if (i < trimmed.length) {
        if (trimmed[i] === '.') i++
        else { ok = false; break }
      }
    } else {
      const start = i
      while (i < trimmed.length && trimmed[i] !== '.') i++
      const segment = trimmed.slice(start, i).trim()
      if (segment.length === 0) { ok = false; break }
      parts.push(segment)
      if (i < trimmed.length && trimmed[i] === '.') i++
    }
  }
  if (!ok || parts.length === 0) return '[' + trimmed.replace(/\]/g, ']]') + ']'
  return parts.map(part => '[' + part.replace(/\]/g, ']]') + ']').join('.')
}

function writeMarkdownText(out: ChunkedBytes, text: Uint8Array, clipboard: boolean | undefined): void {
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const value = text[i]
    if (value === 124) {
      out.write(text.subarray(start, i))
      out.write(literal('\\|'))
      start = i + 1
    } else if (value === 60) {
      out.write(text.subarray(start, i))
      out.write(literal('&lt;'))
      start = i + 1
    } else if (value === 62) {
      out.write(text.subarray(start, i))
      out.write(literal('&gt;'))
      start = i + 1
    } else if (value === B.cr) {
      out.write(text.subarray(start, i))
      if (i + 1 < text.length && text[i + 1] === B.lf) i++
      out.write(literal('<br>'))
      start = i + 1
    } else if (value === B.lf) {
      out.write(text.subarray(start, i))
      out.write(literal('<br>'))
      start = i + 1
    } else if (clipboard && value === 0) {
      out.write(text.subarray(start, i))
      out.write(literal(' '))
      start = i + 1
    }
  }
  out.write(text.subarray(start))
}

export class TextWriter {
  readonly options: TextOptions
  readonly columns: readonly TextColumn[]
  readonly out: ChunkedBytes
  lines = 0
  rows = 0
  records = 0
  /** Transposed: the source columns written (its lines), and the rows left out past those a transposed grid draws. */
  columnsWritten = 0
  capped = 0
  truncatedCells = 0
  nullsOmitted = 0
  private readonly kinds: CellKind[]
  private readonly sqlStyles: SqlStyle[]
  private readonly keys: Uint8Array[] | undefined
  private fieldKeys: Uint8Array[] = []
  private field = 0
  private readonly eol: Uint8Array
  private readonly separator: Uint8Array
  private readonly dialect: SqlDialect
  private readonly maxInsertRows: number
  private readonly insertTypes?: readonly (InsertType | undefined)[]
  private readonly seenInValues: Set<string> | undefined
  private sqlInCount = 0
  private insertPrefix: Uint8Array | undefined
  private insertRowsInChunk = 0
  private insertChunkOpen = false
  private hasInsertOutput = false
  private markdownHasTable = false
  constructor(options: TextOptions, columns: readonly TextColumn[], out = new ChunkedBytes()) {
    this.options = options
    this.columns = columns
    this.out = out
    this.kinds = columns.map(kind)
    if (options.format === 'sqlInsert' && options.dialect === 'bigquery') this.insertTypes = columns.map(bigQueryInsertType)
    this.sqlStyles = columns.map(sqlStyle)
    this.keys = options.format === 'json' ? jsonKeys(columns) : undefined
    this.eol = bytes(options.crlf ? '\r\n' : '\n')
    this.separator = bytes(options.format === 'csv' ? ',' : '\t')
    this.dialect = options.dialect ?? 'sqlserver'
    this.maxInsertRows = this.dialect === 'sqlserver' ? 1000 : Number.MAX_SAFE_INTEGER
    this.seenInValues = options.format === 'sqlIn' && options.distinct ? new Set() : undefined
  }
  get bytes(): number { return this.out.length }
  begin(): void {
    if (this.options.bom) this.out.write(literal('﻿'))
    if (this.options.format === 'json') this.out.write(literal('['))
  }
  header(selected: readonly number[]): void {
    if (this.options.format === 'sqlIn') return
    if (this.options.format === 'sqlInsert') {
      this.closeInsertChunk()
      if (selected.length === 0) { this.insertPrefix = undefined; return }
      const colList = selected.map(column => quoteSqlIdentifier(this.columns[column].name === '' ? `Column${column + 1}` : this.columns[column].name, this.dialect, this.options.clipboard)).join(', ')
      const tableExpr = formatSqlTableName(this.options.tableName, this.dialect, this.options.clipboard)
      const eolText = this.options.crlf ? '\r\n' : '\n'
      this.insertPrefix = bytes(`INSERT INTO ${tableExpr} (${colList})${eolText}VALUES`)
      return
    }
    if (this.options.format === 'markdown') {
      if (selected.length === 0) return
      if (this.markdownHasTable) { this.out.write(this.eol); this.out.write(this.eol) }
      this.markdownHasTable = true
      this.out.write(literal('| '))
      selected.forEach((column, i) => {
        if (i > 0) this.out.write(literal(' | '))
        const name = bytes(this.columns[column].name === '' ? NO_COLUMN_NAME : this.columns[column].name)
        writeMarkdownText(this.out, name, this.options.clipboard)
      })
      this.out.write(literal(' |'))
      this.out.write(this.eol)
      this.out.write(literal('| '))
      selected.forEach((column, i) => {
        if (i > 0) this.out.write(literal(' | '))
        this.out.write(literal(this.kinds[column] === 'number' ? '---:' : '---'))
      })
      this.out.write(literal(' |'))
      this.lines += 2
      return
    }
    if (this.options.format === 'json' || !this.options.headers) return
    this.beginLine()
    selected.forEach((column, i) => {
      if (i > 0) this.out.write(this.separator)
      const name = bytes(this.columns[column].name === '' ? NO_COLUMN_NAME : this.columns[column].name)
      if (this.options.format === 'csv') csvField(this.out, name, this.options.clipboard)
      else tsvHeaderText(this.out, name, this.options.clipboard, this.options.tsvMode)
    })
    this.endLine()
  }
  /** One row of a decoded page (wire/pages.ts PageView). */
  row(page: PageView, row: number, selected: readonly number[]): void {
    if (this.options.format === 'sqlIn') {
      for (const column of selected) this.emitSqlInValue(page, row, column)
      this.rows++
      return
    }
    if (this.options.format === 'sqlInsert') {
      if (selected.length > 0 && this.insertPrefix !== undefined) {
        this.beginInsertRow()
        selected.forEach((column, i) => {
          if (i > 0) this.out.write(literal(', '))
          this.cell(page, row, column)
        })
        this.out.write(literal(')'))
      }
      this.rows++
      return
    }
    if (this.options.format === 'markdown') {
      if (selected.length > 0) {
        this.out.write(this.eol)
        this.out.write(literal('| '))
        selected.forEach((column, i) => {
          if (i > 0) this.out.write(literal(' | '))
          this.cell(page, row, column)
        })
        this.out.write(literal(' |'))
        this.lines++
      }
      this.rows++
      return
    }
    if (this.options.format === 'json') {
      this.out.write(literal(this.records === 0 ? '\n{' : ',\n{'))
      selected.forEach((column, i) => {
        if (i > 0) this.out.write(literal(','))
        this.out.write(this.keys![column])
        this.out.write(literal(':'))
        this.cell(page, row, column)
      })
      this.out.write(literal('}'))
      this.records++
    } else {
      this.beginLine()
      selected.forEach((column, i) => {
        if (i > 0) this.out.write(this.separator)
        this.cell(page, row, column)
      })
      this.endLine()
    }
    this.rows++
  }
  /** Transposed text: names the fields (the rows written); a first line with headers, every object's keys for JSON. */
  transposedHeader(names: readonly string[]): void {
    if (this.options.format === 'sqlIn') return
    if (this.options.format === 'sqlInsert') {
      this.closeInsertChunk()
      const colList = [NAME_FIELD, ...names].map(name => quoteSqlIdentifier(name, this.dialect, this.options.clipboard)).join(', ')
      const tableExpr = formatSqlTableName(this.options.tableName, this.dialect, this.options.clipboard)
      const eolText = this.options.crlf ? '\r\n' : '\n'
      this.insertPrefix = bytes(`INSERT INTO ${tableExpr} (${colList})${eolText}VALUES`)
      return
    }
    if (this.options.format === 'markdown') {
      if (this.markdownHasTable) { this.out.write(this.eol); this.out.write(this.eol) }
      this.markdownHasTable = true
      this.out.write(literal('| '))
      writeMarkdownText(this.out, bytes(NAME_FIELD), this.options.clipboard)
      for (const name of names) { this.out.write(literal(' | ')); writeMarkdownText(this.out, bytes(name), this.options.clipboard) }
      this.out.write(literal(' |'))
      this.out.write(this.eol)
      this.out.write(literal('| ---'))
      for (let i = 0; i < names.length; i++) this.out.write(literal(' | ---'))
      this.out.write(literal(' |'))
      this.lines += 2
      return
    }
    if (this.options.format === 'json') { this.fieldKeys = [NAME_FIELD, ...names].map(jsonKey); return }
    if (!this.options.headers) return
    this.beginLine()
    this.text(bytes(NAME_FIELD))
    for (const name of names) { this.out.write(this.separator); this.text(bytes(name)) }
    this.endLine()
  }
  /** Starts a source column's line (or JSON object), with its name first when headers are on (always for JSON). */
  beginColumn(column: number): void {
    this.field = 0
    if (this.options.format === 'sqlIn') return
    const name = bytes(this.columns[column].name === '' ? NO_COLUMN_NAME : this.columns[column].name)
    if (this.options.format === 'sqlInsert') {
      this.beginInsertRow()
      writeSqlValue(this.out, name, 'text', 'ordinary', this.dialect, this.options.clipboard)
      return
    }
    if (this.options.format === 'markdown') {
      this.out.write(this.eol)
      this.out.write(literal('| '))
      writeMarkdownText(this.out, name, this.options.clipboard)
      return
    }
    if (this.options.format === 'json') {
      this.out.write(literal(this.records === 0 ? '\n{' : ',\n{'))
      this.out.write(this.fieldKeys[0])
      this.out.write(literal(':'))
      jsonString(this.out, name)
      return
    }
    this.beginLine()
    if (this.options.headers) this.text(name)
  }
  /** The line's next field: the column's value for one source row; JSON writes every value as text, NULL as null. */
  columnCell(page: PageView, row: number, column: number): void {
    if (this.options.format === 'sqlIn') { this.emitSqlInValue(page, row, column); this.field++; return }
    if (this.options.format === 'sqlInsert') {
      this.out.write(literal(', '))
      this.field++
      this.cell(page, row, column)
      return
    }
    if (this.options.format === 'markdown') {
      this.out.write(literal(' | '))
      this.field++
      this.cell(page, row, column, false)
      return
    }
    if (this.options.format === 'json') {
      this.out.write(literal(','))
      this.out.write(this.fieldKeys[this.field + 1])
      this.out.write(literal(':'))
    } else if (this.field > 0 || this.options.headers) this.out.write(this.separator)
    this.field++
    this.cell(page, row, column, false)
  }
  endColumn(): void {
    if (this.options.format === 'sqlIn') { this.columnsWritten++; return }
    if (this.options.format === 'sqlInsert') { this.out.write(literal(')')); this.columnsWritten++; return }
    if (this.options.format === 'markdown') { this.out.write(literal(' |')); this.lines++; this.columnsWritten++; return }
    if (this.options.format === 'json') { this.out.write(literal('}')); this.records++ } else this.endLine()
    this.columnsWritten++
  }
  text(name: Uint8Array): void {
    if (this.options.format === 'csv') csvField(this.out, name, this.options.clipboard)
    else tsvHeaderText(this.out, name, this.options.clipboard, this.options.tsvMode)
  }
  end(): void {
    if (this.options.format === 'json') this.out.write(literal(this.records === 0 ? ']\n' : '\n]\n'))
    else if (this.options.format === 'sqlIn' && this.sqlInCount > 0) this.out.write(literal(')'))
    else if (this.options.format === 'sqlInsert') this.closeInsertChunk()
  }
  private beginLine(): void { if (!this.options.trailingEol && this.lines > 0) this.out.write(this.eol) }
  private endLine(): void { if (this.options.trailingEol) this.out.write(this.eol); this.lines++ }
  private closeInsertChunk(): void {
    if (!this.insertChunkOpen) return
    this.out.write(literal(';'))
    this.insertChunkOpen = false
    this.insertRowsInChunk = 0
  }
  private beginInsertRow(): void {
    if (this.insertRowsInChunk >= this.maxInsertRows) this.closeInsertChunk()
    if (!this.insertChunkOpen) {
      if (this.hasInsertOutput) this.out.write(this.eol)
      this.out.write(this.insertPrefix!)
      this.out.write(this.eol)
      this.insertChunkOpen = true
      this.hasInsertOutput = true
      this.insertRowsInChunk = 0
    } else {
      this.out.write(literal(','))
      this.out.write(this.eol)
    }
    this.insertRowsInChunk++
    this.lines++
    this.out.write(literal('('))
  }
  private emitSqlInValue(page: PageView, row: number, column: number): void {
    const chunk: ColumnView = page.columns[column]
    if (chunk.validity !== undefined && !bit(chunk.validity, row)) { this.nullsOmitted++; return }
    if (bit(chunk.truncated, row)) this.truncatedCells++
    const value = chunk.data.subarray(chunk.offsets[row], chunk.offsets[row + 1])
    if (this.seenInValues) {
      const temp = new ChunkedBytes(1024)
      writeSqlValue(temp, value, this.kinds[column], this.sqlStyles[column], this.dialect, this.options.clipboard)
      const encoded = temp.bytes()
      const key = fieldDecoder.decode(encoded)
      if (this.seenInValues.has(key)) return
      this.seenInValues.add(key)
      this.out.write(literal(this.sqlInCount === 0 ? 'IN (' : ', '))
      this.out.write(encoded)
    } else {
      this.out.write(literal(this.sqlInCount === 0 ? 'IN (' : ', '))
      writeSqlValue(this.out, value, this.kinds[column], this.sqlStyles[column], this.dialect, this.options.clipboard)
    }
    this.sqlInCount++
  }
  private cell(page: PageView, row: number, column: number, typed = true): void {
    const chunk: ColumnView = page.columns[column]
    if (chunk.validity !== undefined && !bit(chunk.validity, row)) {
      if (this.options.format === 'json') this.out.write(literal('null'))
      else if (!this.options.nullAsEmpty) this.out.write(literal('NULL'))
      return
    }
    if (bit(chunk.truncated, row)) this.truncatedCells++
    const value = chunk.data.subarray(chunk.offsets[row], chunk.offsets[row + 1])
    if (this.options.format === 'sqlInsert') {
      const type = this.insertTypes?.[column]
      if (type) return writeBigQueryInsert(this.out, type, value, this.columns[column].name || 'Column' + (column + 1), bit(chunk.truncated, row), this.options.clipboard)
      writeSqlValue(this.out, value, this.kinds[column], this.sqlStyles[column], this.dialect, this.options.clipboard)
      return
    }
    if (this.options.format === 'markdown') {
      if (this.kinds[column] === 'binary') {
        this.out.write(literal('0x'))
        hex(this.out, value)
      } else {
        writeMarkdownText(this.out, value, this.options.clipboard)
      }
      return
    }
    const json = this.options.format === 'json'
    switch (this.kinds[column] === 'binary' || typed ? this.kinds[column] : 'text') {
      case 'binary':
        if (json) this.out.write(literal('"'))
        this.out.write(literal('0x'))
        hex(this.out, value)
        if (json) this.out.write(literal('"'))
        return
      case 'number':
        if (json && value.length <= 64 && jsonNumber.test(String.fromCharCode(...value)) && keepsValue(String.fromCharCode(...value))) { this.out.write(value); return }
        break
      case 'bit':
        if (json) {
          if (value.length === 1 && (value[0] === 48 || value[0] === 49)) { this.out.write(literal(value[0] === 49 ? 'true' : 'false')); return }
          if (value.length === 4 && String.fromCharCode(...value) === 'true' || value.length === 5 && String.fromCharCode(...value) === 'false') { this.out.write(value); return }
        }
        break
    }
    if (this.options.format === 'tsv') tsvText(this.out, value, this.options.clipboard, this.options.tsvMode)
    else if (this.options.format === 'csv') csvField(this.out, value, this.options.clipboard)
    else jsonString(this.out, value)
  }
}

type Ranges = readonly (readonly [number, number])[]
/** Validates a copy part and clamps its rows to the rows available; undefined when it is invalid. */
export function resolvePart(part: unknown, columnCount: number, available: number): ResolvedPart | undefined {
  const valid = (ranges: unknown, max: number): ranges is Ranges => Array.isArray(ranges) && ranges.length >= 1 && ranges.length <= 64 && ranges.every((range: unknown, i: number) =>
    Array.isArray(range) && range.length === 2 && Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[0] >= 0 && range[0] <= range[1] && range[1] <= max && (i === 0 || range[0] > (ranges[i - 1] as number[])[1]))
  const candidate = part as { rows?: unknown; columns?: unknown } | undefined
  if (!valid(candidate?.rows, MAX_SAFE) || !valid(candidate?.columns, columnCount - 1)) return undefined
  const rows = candidate.rows as Ranges, columns = candidate.columns as Ranges
  return {
    rows: rows.filter(([first]) => first < available).map(([first, last]) => [first, Math.min(last, available - 1)] as const),
    columns: columns.flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, i) => first + i))
  }
}

/**
 * Writes rows [first, last] through `pageAt(row)`, which returns a decoded page holding the row (with `firstRow` and
 * `rowCount`); `afterPage` runs after each page (the fake backend streams or writes chunks there).
 */
export async function writeRows(writer: TextWriter, pageAt: PageAt, selected: readonly number[], first: number, last: number, afterPage: () => Promise<void> = async () => {}, writeChunk?: WriteChunk): Promise<void> {
  for (let row = first; row <= last;) {
    const page = pageAt(row, last, selected)
    const end = Math.min(last, page.firstRow + page.rowCount - 1)
    for (let r = row; r <= end; r++) {
      writer.row(page, r - page.firstRow, selected)
      if (writeChunk && writer.out.hasChunks) await writer.out.drain(writeChunk)
    }
    row = end + 1
    await afterPage()
  }
}

export interface TurnedPart { readonly positions: readonly number[]; readonly names: readonly string[]; readonly columns: readonly number[]; readonly capped: number }

/** Request only one source column at a time. A gap in the selection ends the current run. */
function* columnPages(pageAt: PageAt, positions: readonly number[], column: number) {
  const selected = [column]
  for (let i = 0; i < positions.length;) {
    let row = positions[i++]
    while (i < positions.length && positions[i] === positions[i - 1] + 1) i++
    const last = positions[i - 1]
    while (row <= last) {
      const page = pageAt(row, last, selected)
      const end = Math.min(last, page.firstRow + page.rowCount - 1)
      yield { page, first: row - page.firstRow, last: end - page.firstRow }
      row = end + 1
    }
  }
}

/**
 * A resolved part as a transposed grid draws it: the rows written (those at positions under MAX_TRANSPOSED_ROWS), their
 * fields' names ("Row N", or `headerColumn`'s values, made distinct), and the rows left out past them.
 */
export function turnPlan(plan: ResolvedPart, pageAt: PageAt, headerColumn: number | undefined, named = true, displayPositions?: readonly number[]): TurnedPart {
  const positions: number[] = []
  let capped = 0
  for (const [first, last] of plan.rows) {
    for (let position = first; position <= Math.min(last, MAX_TRANSPOSED_ROWS - 1); position++) positions.push(position)
    capped += Math.max(0, last - Math.max(first, MAX_TRANSPOSED_ROWS) + 1)
  }
  const names: string[] = []
  if (named && headerColumn === undefined) {
    for (const position of positions) names.push(`Row ${(displayPositions?.[position] ?? position) + 1}`)
  } else if (named && headerColumn !== undefined) {
    for (const { page, first, last } of columnPages(pageAt, positions, headerColumn))
      for (let row = first; row <= last; row++) names.push(fieldName(page, row, headerColumn))
  }
  return { positions, names: uniqueFields(names), columns: plan.columns, capped }
}

/** Writes a transposed part: the line that names its fields, then a line per column; `afterLine` runs after each. */
export async function writeColumns(writer: TextWriter, pageAt: PageAt, turned: TurnedPart, afterLine: () => Promise<void> = async () => {}, writeChunk?: WriteChunk): Promise<void> {
  writer.transposedHeader(turned.names)
  for (const column of turned.columns) {
    writer.beginColumn(column)
    for (const { page, first, last } of columnPages(pageAt, turned.positions, column)) {
      for (let row = first; row <= last; row++) {
        writer.columnCell(page, row, column)
        if (writeChunk && writer.out.hasChunks) await writer.out.drain(writeChunk)
      }
    }
    writer.endColumn()
    await afterLine()
  }
}

/** Columns that are not data (ResultTextWriter.Hidden): a tone, a diff's previous values, marker and row numbers, and a
 *  live table's identity columns. */
const hiddenRoles = new Set(['old', 'mark', 'leftRow', 'rightRow', 'tone', 'hidden'])
export const isHidden = (column: TextColumn | undefined): boolean => hiddenRoles.has(column?.role ?? '')
/** The columns Save writes (ResultJobs.SavedColumns): the visible ones, a diff's marker and row numbers first. */
export function savedColumns(columns: readonly TextColumn[], kind?: string): number[] {
  const visible = columns.flatMap((column, at) => isHidden(column) ? [] : [at])
  if (kind !== 'diff') return visible
  return [...['mark', 'leftRow', 'rightRow'].map(role => columns.findIndex(column => column.role === role)), ...visible]
}

/** A header column names a transposed job's fields, so only such a job has one, and it is a column of the result. */
export function validTurn(transposed: unknown, headerColumn: unknown, columnCount: number): boolean {
  if (transposed !== undefined && typeof transposed !== 'boolean') return false
  return headerColumn === undefined || (transposed === true && Number.isInteger(headerColumn) && (headerColumn as number) >= 0 && (headerColumn as number) < columnCount)
}

export interface CopyRequest {
  readonly columns: readonly TextColumn[]
  readonly pageAt: PageAt
  readonly available: number
  readonly parts: readonly unknown[]
  readonly headers: boolean
  readonly crlf: boolean
  readonly format?: CopyFormat
  readonly dialect?: SqlDialect
  readonly tableName?: string
  readonly distinct?: boolean
  readonly transposed?: boolean
  readonly headerColumn?: number
}
export interface CopiedText { readonly text: Uint8Array; readonly rows: number; readonly bytes: number; readonly truncatedCells: number; readonly capped: number; readonly lines: number; readonly nullsOmitted: number }
/** Copy's text for parts of a result (all of it at once; callers check its size against their limit).
 *  `transposed` writes each part as a transposed grid draws it. */
export async function copyText({ columns, pageAt, available, parts, headers, crlf, format = 'tsv', dialect, tableName, distinct, transposed = false, headerColumn }: CopyRequest, afterPage?: (writer: TextWriter) => Promise<void>): Promise<CopiedText> {
  const plans = parts.map(part => resolvePart(part, columns.length, available)).map(plan => plan && { ...plan, columns: plan.columns.filter(column => !isHidden(columns[column])) })
  if (plans.some(plan => plan === undefined) || !isCopyFormat(format) || !isSqlDialect(dialect) || !validTurn(transposed, headerColumn, columns.length)) throw new RangeError('The copy request is invalid.')
  if (format === 'sqlIn') {
    const selectedColumns = new Set<number>()
    for (const plan of plans as ResolvedPart[]) for (const column of plan.columns) selectedColumns.add(column)
    if (selectedColumns.size > 1) throw new RangeError('SQL IN supports only a single-column selection.')
  }
  const options = copyOptions(headers, crlf, format, { dialect, tableName, distinct })
  const named = headers || options.format === 'json' || options.format === 'sqlInsert' || options.format === 'markdown'
  const emitHeader = headers || options.format === 'sqlInsert' || options.format === 'markdown'
  const writer = new TextWriter(options, columns)
  const after = afterPage && (() => afterPage(writer))
  let rows = 0
  writer.begin()
  for (const plan of plans as ResolvedPart[]) {
    if (transposed) {
      const turned = turnPlan(plan, pageAt, headerColumn, named)
      writer.capped += turned.capped
      rows += turned.positions.length
      if (turned.columns.length > 0 && (named || turned.positions.length > 0)) await writeColumns(writer, pageAt, turned, after)
      continue
    }
    if (emitHeader) writer.header(plan.columns)
    for (const [first, last] of plan.rows) await writeRows(writer, pageAt, plan.columns, first, last, after)
  }
  writer.end()
  return { text: writer.out.bytes(), rows: transposed ? rows : writer.rows, bytes: writer.bytes, truncatedCells: writer.truncatedCells, capped: writer.capped, lines: transposed ? writer.columnsWritten : writer.rows, nullsOmitted: writer.nullsOmitted }
}

export interface ExportRequest {
  /** Original grid positions for default transposed field names when some displayed rows are unavailable. */
  readonly displayPositions?: readonly number[]
  /** Stream output instead of retaining it in writer.out. Each chunk is cleared when the write settles. */
  readonly writeChunk?: WriteChunk
  readonly columns: readonly TextColumn[]
  /** The result's kind: a diff saves its marker and row numbers first (savedColumns). */
  readonly kind?: string
  readonly pageAt: PageAt
  readonly rows: number
  readonly format: TextFormat
  readonly headers: boolean
  readonly nullText: 'empty' | 'NULL'
  readonly transposed?: boolean
  readonly headerColumn?: number
}
/** A whole result as Save Results As writes it; `transposed`, as a transposed grid draws it (the writer's `rows` are then
 *  the source rows written and its `capped` those left out). */
export async function exportText({ columns, kind, pageAt, rows, format, headers, nullText, transposed = false, headerColumn, displayPositions, writeChunk }: ExportRequest, afterPage?: (writer: TextWriter) => Promise<void>): Promise<TextWriter> {
  const writer = new TextWriter(exportOptions(format, headers, nullText), columns)
  const all = savedColumns(columns, kind)
  const after = afterPage && (() => afterPage(writer))
  writer.begin()
  if (transposed) {
    const turned = turnPlan({ rows: rows > 0 ? [[0, rows - 1]] : [], columns: all }, pageAt, headerColumn, headers || format === 'json', displayPositions)
    if (all.length > 0 && (headers || format === 'json' || turned.positions.length > 0)) await writeColumns(writer, pageAt, turned, after, writeChunk)
    writer.rows = turned.positions.length
    writer.capped = turned.capped
  } else {
    writer.header(all)
    if (rows > 0) await writeRows(writer, pageAt, all, 0, rows - 1, after, writeChunk)
  }
  writer.end()
  if (writeChunk) await writer.out.drain(writeChunk, true)
  return writer
}
