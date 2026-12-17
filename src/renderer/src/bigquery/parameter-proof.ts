import type { BigQueryParameterScalarType } from '../../../shared/bigquery/parameters'
import type { ExtractedGoogleSqlParameters } from '../../../shared/googlesql/parameters'
import type { BigQueryParameterSliceContext } from './BigQueryParameterService'

export interface ParameterSlot {
  readonly start: number
  readonly end: number
  readonly ordinal: number
  readonly type: BigQueryParameterScalarType
  readonly array: boolean
}

export interface ParameterProof {
  readonly revision: number
  readonly slots: readonly ParameterSlot[]
  /** The one verified location eligible for a contiguous estimate or Run action. */
  readonly origin?: { readonly line: number; readonly column: number }
}

export function parameterOrigin(slice?: BigQueryParameterSliceContext) {
  if ((slice?.lineMap?.length ?? 0) > 1) return
  const first = slice?.lineMap?.[0]
  return { line: first?.sourceStartLine ?? slice?.startLine ?? 1, column: first?.sourceStartColumn ?? slice?.startColumn ?? 1 }
}

// Bound occurrences independently of the wire's 128 distinct bindings. A single repeated
// name must not retain more slots than the 256 columns permitted for a result observation.
function withinLimit(used: ExtractedGoogleSqlParameters) {
  if (used.named.length + used.positional.length > 128) return false
  let count = used.positional.length
  for (const item of used.named) if ((count += item.spans.length) > 256) return false
  return true
}

/** One transient lookup for all non-overlapping statements in an editor snapshot. Build it
 * only if the effective SQL is small enough to prove. No tab bindings leave the owner. */
export function parameterMapper(all: ExtractedGoogleSqlParameters) {
  let original: Map<number, string | number> | undefined
  return (used: ExtractedGoogleSqlParameters, locate: (offset: number) => number) => {
    if (used.unresolvedAtSign || all.mode === 'mixed' || used.mode === 'mixed' || used.mode !== 'none' && all.mode !== used.mode ||
      !withinLimit(used)) return
    const positions = new Map<number, number>()
    if (used.mode === 'none') return positions
    if (!original) {
      original = new Map()
      for (const item of all.positional) original.set(item.span.start, item.index)
      for (const item of all.named) for (const span of item.spans) original.set(span.start, item.key)
    }
    const seen = new Set<number>()
    for (const item of used.positional) {
      const start = locate(item.span.start), ordinal = original.get(start)
      if (typeof ordinal !== 'number' || seen.has(start)) return
      seen.add(start)
      positions.set(item.index, ordinal)
    }
    for (const item of used.named) for (const span of item.spans) {
      const start = locate(span.start)
      if (original.get(start) !== item.key || seen.has(start)) return
      seen.add(start)
    }
    return positions
  }
}

function lines(text: string) {
  const offsets = [0]
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\r' && text[i + 1] === '\n') i++
    if (text[i] === '\r' || text[i] === '\n') offsets.push(i + 1)
  }
  return offsets
}

/** Map every line in an execution envelope before looking up any bindings. No column clamping,
 * inferred occurrence index or ordinal from the visible parameter page. */
export function mappedParameters(source: string, effective: string, all: ExtractedGoogleSqlParameters,
  used: ExtractedGoogleSqlParameters, slice?: BigQueryParameterSliceContext) {
  if (slice?.positionalOffset !== undefined || effective.length > 250_000 || source.length > 250_000 || !withinLimit(used)) return
  const mapPositions = parameterMapper(all)
  if (used.mode === 'none') return mapPositions(used, offset => offset)
  const start = parameterOrigin(slice)
  if (start && (slice?.startLine !== undefined && start.line !== slice.startLine ||
    slice?.startColumn !== undefined && start.column !== slice.startColumn)) return
  if (!slice?.lineMap?.length) {
    if (source === effective && start?.line === 1 && start.column === 1) return mapPositions(used, offset => offset)
    if (slice?.startLine === undefined && slice?.startColumn === undefined) return
  }
  const original = lines(source), active = lines(effective)
  const map = slice?.lineMap?.length ? slice.lineMap : [{
    effectiveStartLine: 1, sourceStartLine: slice?.startLine ?? 1, sourceStartColumn: slice?.startColumn ?? 1,
    lineCount: active.length
  }]
  const origin: number[] = []
  let previous = -1
  for (const segment of map) {
    const { effectiveStartLine, sourceStartLine, lineCount } = segment
    const column = segment.sourceStartColumn ?? (effectiveStartLine === 1 ? slice?.startColumn ?? 1 : 1)
    if (![effectiveStartLine, sourceStartLine, lineCount, column].every(n => Number.isSafeInteger(n) && n > 0) ||
      effectiveStartLine !== origin.length + 1 || effectiveStartLine - 1 + lineCount > active.length ||
      sourceStartLine - 1 + lineCount > original.length) return
    for (let i = 0; i < lineCount; i++) {
      const from = sourceStartLine - 1 + i, to = effectiveStartLine - 1 + i
      const offset = original[from] + (i === 0 ? column - 1 : 0)
      const content = effective.slice(active[to], active[to + 1] ?? effective.length).replace(/[\r\n]+$/, '')
      // Only the last line in each segment may end in the middle of a source line.
      let end = original[from + 1] ?? source.length
      if (end > original[from] && source[end - 1] === '\n') end--
      if (end > original[from] && source[end - 1] === '\r') end--
      if (offset < previous || offset + content.length > end || i + 1 < lineCount && offset + content.length !== end ||
        !source.startsWith(content, offset)) return
      origin.push(offset)
      previous = offset + content.length
    }
  }
  if (origin.length !== active.length) return
  const locate = (offset: number) => {
    let lo = 0, hi = active.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1
      if (active[mid] > offset) hi = mid - 1
      else lo = mid
    }
    return origin[lo] + offset - active[lo]
  }
  return mapPositions(used, locate)
}
