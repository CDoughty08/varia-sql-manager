import type { CopyPart, ResultColumn, ResultsSelectionStatsResult, WireKind } from '../../../shared/contracts'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { baseTypeName, sortKindOf } from '../../../shared/results/sort-kind'
import { isHiddenColumn } from '../grid/hidden-columns'

export type SelectionNumericKind = 'none' | 'exact' | 'float'

export interface SelectionRowSlab {
  readonly first: number
  readonly last: number
  readonly columns: readonly number[]
}

export interface SelectionPlan {
  readonly totalCells: number
  readonly slabs: readonly SelectionRowSlab[]
}

const extraExactTypes = new Set(['tinyint', 'smallint', 'int', 'bigint', 'int64', 'integer', 'decimal', 'numeric', 'money', 'smallmoney', 'bignumeric', 'bigdecimal'])
const extraFloatTypes = new Set(['real', 'float', 'float64'])
const hexPairs = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'))
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true })

const tenPow: bigint[] = [1n]
function pow10(exp: number): bigint {
  while (tenPow.length <= exp) tenPow.push(tenPow[tenPow.length - 1] * 10n)
  return tenPow[exp]
}

export function classifySelectionNumeric(column: Pick<ResultColumn, 'dataType' | 'sortKind' | 'role'>): SelectionNumericKind {
  if (isHiddenColumn(column)) return 'none'
  const kind = sortKindOf(column)
  if (kind === 'integer' || kind === 'decimal') return 'exact'
  if (kind === 'float') return 'float'
  if (column.sortKind !== undefined) return 'none'
  const base = baseTypeName(column.dataType)
  if (extraExactTypes.has(base)) return 'exact'
  if (extraFloatTypes.has(base)) return 'float'
  return 'none'
}

export function isSelectionTextColumn(column: Pick<ResultColumn, 'dataType' | 'collation' | 'role' | 'sortKind'>): boolean {
  const kind = sortKindOf(column)
  return column.collation !== undefined || column.role === 'xml' || column.role === 'json' || kind === 'text' || kind === 'json'
}

export function parseNonFiniteFloat(raw: string): '#NaN' | '#Infinity' | '#-Infinity' | undefined {
  switch (raw.trim().toLowerCase()) {
    case 'nan':
      return '#NaN'
    case 'infinity':
    case '+infinity':
    case 'inf':
    case '+inf':
      return '#Infinity'
    case '-infinity':
    case '-inf':
      return '#-Infinity'
    default:
      return undefined
  }
}

function normalizeRows(raw: readonly (readonly [number, number])[], limit: number): [number, number][] {
  const list: [number, number][] = []
  for (const [a, b] of raw) {
    if (a > b || a >= limit) continue
    const first = Math.max(0, a)
    const last = Math.min(limit - 1, b)
    if (first <= last) list.push([first, last])
  }
  if (list.length <= 1) return list
  list.sort((x, y) => x[0] - y[0])
  const merged: [number, number][] = [list[0]]
  for (let i = 1; i < list.length; i++) {
    const [f, l] = list[i], tail = merged[merged.length - 1]
    if (f <= tail[1] + 1) tail[1] = Math.max(tail[1], l)
    else merged.push([f, l])
  }
  return merged
}

function normalizeCols(raw: readonly (readonly [number, number])[], columns: readonly Pick<ResultColumn, 'role'>[]): number[] {
  const seen: number[] = []
  for (const [a, b] of raw) {
    if (a > b) continue
    const first = Math.max(0, a), last = Math.min(columns.length - 1, b)
    for (let c = first; c <= last; c++) if (!isHiddenColumn(columns[c])) seen.push(c)
  }
  if (seen.length <= 1) return seen
  seen.sort((x, y) => x - y)
  const unique: number[] = [seen[0]]
  for (let i = 1; i < seen.length; i++) if (seen[i] !== seen[i - 1]) unique.push(seen[i])
  return unique
}

function containsInterval(sorted: readonly (readonly [number, number])[], value: number): boolean {
  let lo = 0, hi = sorted.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (value < sorted[mid][0]) hi = mid - 1
    else if (value > sorted[mid][1]) lo = mid + 1
    else return true
  }
  return false
}

/** Resolves 1..64 CopyParts into non-overlapping elementary row slabs so overlapping multi-selections never double-count. */
export function buildSelectionPlan(
  parts: readonly CopyPart[],
  rowLimit: number,
  columns: readonly Pick<ResultColumn, 'role'>[],
  transposed = false
): SelectionPlan {
  const limit = transposed ? Math.min(rowLimit, wire.transpose.maxRows) : rowLimit
  if (limit <= 0 || columns.length === 0 || parts.length === 0) return { totalCells: 0, slabs: [] }

  const activeRows: [number, number][][] = []
  const activeCols: number[][] = []
  for (let p = 0; p < parts.length && activeRows.length < wire.selectionStats.maxParts; p++) {
    const rows = normalizeRows(parts[p].rows, limit)
    if (rows.length === 0) continue
    const cols = normalizeCols(parts[p].columns, columns)
    if (cols.length === 0) continue
    activeRows.push(rows)
    activeCols.push(cols)
  }
  if (activeRows.length === 0) return { totalCells: 0, slabs: [] }

  const points: number[] = []
  for (const ranges of activeRows) {
    for (const [first, last] of ranges) { points.push(first); points.push(last + 1) }
  }
  points.sort((a, b) => a - b)

  const maskCols = new Map<string, number[]>()
  const slabs: SelectionRowSlab[] = []
  let totalCells = 0
  let prevKey = ''

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1] - 1
    if (a > b) continue
    const active: number[] = []
    for (let p = 0; p < activeRows.length; p++) {
      if (containsInterval(activeRows[p], a)) active.push(p)
    }
    if (active.length === 0) continue
    const key = active.join(',')
    let cols = maskCols.get(key)
    if (!cols) {
      if (active.length === 1) cols = activeCols[active[0]]
      else {
        const set = new Set<number>()
        for (const idx of active) for (const c of activeCols[idx]) set.add(c)
        cols = [...set].sort((x, y) => x - y)
      }
      maskCols.set(key, cols)
    }
    totalCells += (b - a + 1) * cols.length
    if (slabs.length > 0 && prevKey === key && slabs[slabs.length - 1].last + 1 === a) {
      const prev = slabs[slabs.length - 1]
      slabs[slabs.length - 1] = { first: prev.first, last: b, columns: cols }
    } else {
      slabs.push({ first: a, last: b, columns: cols })
      prevKey = key
    }
  }
  return { totalCells, slabs }
}

export function parseScaledDecimalString(raw: string): { value: bigint; scale: number } | undefined {
  const s = raw.trim()
  if (s.length === 0) return undefined
  let i = 0
  let negative = false
  if (s[0] === '-' || s[0] === '+') { negative = s[0] === '-'; i = 1 }
  if (i >= s.length) return undefined
  const dot = s.indexOf('.', i)
  const whole = dot < 0 ? s.slice(i) : s.slice(i, dot)
  let frac = dot < 0 ? '' : s.slice(dot + 1)
  let fracEnd = frac.length
  while (fracEnd > 0 && frac.charCodeAt(fracEnd - 1) === 48) fracEnd--
  if (fracEnd < frac.length) frac = frac.slice(0, fracEnd)
  if (whole.length === 0 && frac.length === 0) return undefined
  for (let k = 0; k < whole.length; k++) { const c = whole.charCodeAt(k); if (c < 48 || c > 57) return undefined }
  for (let k = 0; k < frac.length; k++) { const c = frac.charCodeAt(k); if (c < 48 || c > 57) return undefined }
  const combined = whole + frac
  let value = BigInt(combined)
  if (value === 0n) return { value: 0n, scale: 0 }
  if (negative) value = -value
  return { value, scale: frac.length }
}

export function parseScaledDecimalBytes(bytes: Uint8Array): { value: bigint; scale: number } | undefined {
  let i = 0
  let end = bytes.length
  while (i < end && bytes[i] === 32) i++
  while (end > i && bytes[end - 1] === 32) end--
  if (i >= end) return undefined
  let negative = false
  if (bytes[i] === 45 || bytes[i] === 43) { negative = bytes[i] === 45; i++ }
  if (i >= end) return undefined

  let dot = -1
  for (let k = i; k < end; k++) {
    if (bytes[k] === 46) {
      if (dot >= 0) return undefined
      dot = k
    } else if (bytes[k] < 48 || bytes[k] > 57) {
      return undefined
    }
  }
  const wholeStart = i, wholeEnd = dot < 0 ? end : dot
  let fracEnd = dot < 0 ? end : end
  const fracStart = dot < 0 ? end : dot + 1
  if (dot >= 0) {
    while (fracEnd > fracStart && bytes[fracEnd - 1] === 48) fracEnd--
  }
  const wholeLen = wholeEnd - wholeStart
  const fracLen = fracEnd - fracStart
  if (wholeLen === 0 && fracLen === 0) return undefined
  // Fast decode ASCII digits without allocating intermediate strings for normal-size numbers.
  let digits = ''
  for (let k = wholeStart; k < wholeEnd; k++) digits += String.fromCharCode(bytes[k])
  for (let k = fracStart; k < fracEnd; k++) digits += String.fromCharCode(bytes[k])
  let value = BigInt(digits)
  if (value === 0n) return { value: 0n, scale: 0 }
  if (negative) value = -value
  return { value, scale: fracLen }
}

export function formatScaled(value: bigint, scale: number): string {
  if (value === 0n) return '0'
  const negative = value < 0n
  const abs = negative ? -value : value
  const digits = abs.toString()
  if (scale <= 0) return negative ? '-' + digits : digits
  let raw: string
  if (digits.length <= scale) {
    raw = '0.' + '0'.repeat(scale - digits.length) + digits
  } else {
    const split = digits.length - scale
    raw = digits.slice(0, split) + '.' + digits.slice(split)
  }
  let end = raw.length
  while (end > 0 && raw.charCodeAt(end - 1) === 48) end--
  if (end > 0 && raw.charCodeAt(end - 1) === 46) end--
  raw = raw.slice(0, end)
  return negative ? '-' + raw : raw
}

export function formatExactAverage(sum: bigint, scale: number, count: number): string {
  if (sum === 0n) return '0'
  const targetFrac = 6
  const negative = sum < 0n
  const absSum = negative ? -sum : sum
  let denom = BigInt(count)
  let scaledNum: bigint
  if (scale <= targetFrac) {
    scaledNum = absSum * pow10(targetFrac - scale)
  } else {
    scaledNum = absSum
    denom *= pow10(scale - targetFrac)
  }
  let q = scaledNum / denom
  const r = scaledNum % denom
  if (r * 2n >= denom) q += 1n
  if (q === 0n) return '0'
  const text = formatScaled(q, targetFrac)
  return negative && text !== '0' ? '-' + text : text
}

function compareScaled(a: bigint, aScale: number, b: bigint, bScale: number): number {
  if (aScale === bScale) return a < b ? -1 : a > b ? 1 : 0
  if (aScale < bScale) {
    const left = a * pow10(bScale - aScale)
    return left < b ? -1 : left > b ? 1 : 0
  }
  const right = b * pow10(aScale - bScale)
  return a < right ? -1 : a > right ? 1 : 0
}

function formatFloat(d: number): string {
  if (d === 0) return '0'
  return Number.isFinite(d) ? String(d) : '0'
}

function formatFloatAvg(d: number): string {
  if (!Number.isFinite(d) || d === 0) return '0'
  const abs = Math.abs(d)
  if (abs >= 1e15 || abs < 1e-6) return String(d)
  const rounded = Number(d.toFixed(6))
  return rounded === 0 ? '0' : String(rounded)
}

function boundedBytesKey(wireKind: 0 | 1, bytes: Uint8Array, trimTrailingSpaces: boolean): string {
  let end = bytes.length
  if (trimTrailingSpaces) while (end > 0 && bytes[end - 1] === 32) end--
  const cap = wire.selectionStats.digestMaxBytes
  const prefix = end > cap ? bytes.subarray(0, cap) : bytes.subarray(0, end)
  if (wireKind === 1) {
    let hex = ''
    for (let i = 0; i < prefix.length; i++) hex += hexPairs[prefix[i]]
    return `1:${end}:${hex}`
  }
  return `0:${end}:${utf8Decoder.decode(prefix)}`
}

function boundedTextKey(text: string, trimTrailingSpaces: boolean): string {
  let s = trimTrailingSpaces ? text.replace(/ +$/, '') : text
  const len = s.length
  const cap = wire.selectionStats.digestMaxBytes
  if (len > cap) s = s.slice(0, cap)
  return `0:${len}:${s}`
}

export class SelectionStatsAccumulator {
  readonly totalCells: number
  scannedCells = 0
  nonNull = 0
  numericCount = 0
  nonFinite = 0
  partial = false

  private hasExact = false
  private exactSum = 0n
  private exactScale = 0
  private exactMin = 0n
  private exactMinScale = 0
  private exactMax = 0n
  private exactMaxScale = 0

  private hasFloat = false
  private floatSum = 0
  private floatMin = Infinity
  private floatMax = -Infinity

  private readonly distinctKeys = new Set<string>()
  private distinctOverflow = false

  constructor(totalCells: number) {
    this.totalCells = totalCells
  }

  addNull(): void {
    this.scannedCells++
  }

  addRawCellBytes(wireKind: WireKind, bytes: Uint8Array, numKind: SelectionNumericKind, textCol: boolean, truncated = false): void {
    this.scannedCells++
    this.nonNull++
    if (truncated) this.partial = true
    if (truncated || bytes.length > wire.selectionStats.digestMaxBytes) this.distinctOverflow = true
    if (wireKind === 'binary') {
      this.addDistinct(boundedBytesKey(1, bytes, false))
      return
    }
    if (numKind === 'exact') {
      const parsed = parseScaledDecimalBytes(bytes)
      if (parsed) {
        this.numericCount++
        this.addExact(parsed.value, parsed.scale)
        this.addDistinct('#' + formatScaled(parsed.value, parsed.scale))
        return
      }
    } else if (numKind === 'float') {
      const raw = utf8Decoder.decode(bytes).trim()
      if (raw.length > 0) {
        const nf = parseNonFiniteFloat(raw)
        if (nf) {
          this.nonFinite++
          this.addDistinct(nf)
          return
        }
        const d = Number(raw)
        if (Number.isFinite(d)) {
          this.numericCount++
          this.addFloat(d)
          this.addDistinct('#' + formatFloat(d))
          return
        }
      }
    }
    this.addDistinct(boundedBytesKey(0, bytes, textCol))
  }

  addLocalCell(text: string | null, numKind: SelectionNumericKind, textCol = true): void {
    this.scannedCells++
    if (text === null) return
    this.nonNull++
    if (numKind === 'exact') {
      const parsed = parseScaledDecimalString(text)
      if (parsed) {
        this.numericCount++
        this.addExact(parsed.value, parsed.scale)
        this.addDistinct('#' + formatScaled(parsed.value, parsed.scale))
        return
      }
      const trimmed = text.trim()
      if (trimmed.length > 0) {
        const nf = parseNonFiniteFloat(trimmed)
        if (nf) {
          this.nonFinite++
          this.addDistinct(nf)
          return
        }
        const d = Number(trimmed)
        if (Number.isFinite(d)) {
          this.numericCount++
          this.addFloat(d)
          this.addDistinct('#' + formatFloat(d))
          return
        }
      }
    } else if (numKind === 'float') {
      const trimmed = text.trim()
      if (trimmed.length > 0) {
        const nf = parseNonFiniteFloat(trimmed)
        if (nf) {
          this.nonFinite++
          this.addDistinct(nf)
          return
        }
        const d = Number(trimmed)
        if (Number.isFinite(d)) {
          this.numericCount++
          this.addFloat(d)
          this.addDistinct('#' + formatFloat(d))
          return
        }
      }
    }
    if (text.length > wire.selectionStats.digestMaxBytes) this.distinctOverflow = true
    this.addDistinct(boundedTextKey(text, textCol))
  }

  private addExact(value: bigint, scale: number): void {
    if (!this.hasExact) {
      this.hasExact = true
      this.exactSum = value
      this.exactScale = scale
      this.exactMin = value
      this.exactMinScale = scale
      this.exactMax = value
      this.exactMaxScale = scale
      return
    }
    if (scale === this.exactScale) this.exactSum += value
    else if (scale < this.exactScale) this.exactSum += value * pow10(this.exactScale - scale)
    else {
      this.exactSum = this.exactSum * pow10(scale - this.exactScale) + value
      this.exactScale = scale
    }
    if (compareScaled(value, scale, this.exactMin, this.exactMinScale) < 0) {
      this.exactMin = value; this.exactMinScale = scale
    }
    if (compareScaled(value, scale, this.exactMax, this.exactMaxScale) > 0) {
      this.exactMax = value; this.exactMaxScale = scale
    }
  }

  private addFloat(d: number): void {
    if (!this.hasFloat) {
      this.hasFloat = true
      this.floatSum = d
      this.floatMin = d
      this.floatMax = d
      return
    }
    this.floatSum += d
    if (d < this.floatMin) this.floatMin = d
    if (d > this.floatMax) this.floatMax = d
  }

  private addDistinct(key: string): void {
    if (this.distinctKeys.has(key)) return
    if (this.distinctKeys.size < wire.selectionStats.exactDistinct) this.distinctKeys.add(key)
    else this.distinctOverflow = true
  }

  result(): ResultsSelectionStatsResult {
    let sum: string | undefined, avg: string | undefined, min: string | undefined, max: string | undefined
    if (this.numericCount > 0) {
      if (!this.hasFloat) {
        sum = formatScaled(this.exactSum, this.exactScale)
        min = formatScaled(this.exactMin, this.exactMinScale)
        max = formatScaled(this.exactMax, this.exactMaxScale)
        avg = formatExactAverage(this.exactSum, this.exactScale, this.numericCount)
      } else {
        let totalSum = this.floatSum
        let totalMin = this.floatMin
        let totalMax = this.floatMax
        if (this.hasExact) {
          const dSum = Number(formatScaled(this.exactSum, this.exactScale))
          const dMin = Number(formatScaled(this.exactMin, this.exactMinScale))
          const dMax = Number(formatScaled(this.exactMax, this.exactMaxScale))
          totalSum += dSum
          if (dMin < totalMin) totalMin = dMin
          if (dMax > totalMax) totalMax = dMax
        }
        if (Number.isFinite(totalSum)) {
          sum = formatFloat(totalSum)
          avg = formatFloatAvg(totalSum / this.numericCount)
        } else this.partial = true
        min = formatFloat(totalMin)
        max = formatFloat(totalMax)
      }
    }
    return {
      cells: this.totalCells,
      scannedCells: this.scannedCells,
      nonNull: this.nonNull,
      distinct: this.distinctKeys.size,
      distinctExact: !this.distinctOverflow,
      numericCount: this.numericCount,
      ...(sum !== undefined ? { sum, avg } : {}),
      ...(min !== undefined ? { min, max } : {}),
      ...(this.nonFinite > 0 ? { nonFinite: this.nonFinite } : {}),
      partial: this.partial || this.scannedCells < this.totalCells
    }
  }
}
