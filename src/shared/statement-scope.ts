import { z } from 'zod'
import type { ProviderId } from './providers'

export const maxLineMapSegments = 256
export const maxStatementLineNumber = 1_000_000

/** Compact segment mapping 1-based synthesized effective SQL lines back to 1-based source editor lines. */
export interface LineMapSegment {
  readonly effectiveStartLine: number
  readonly sourceStartLine: number
  readonly lineCount: number
  readonly sourceStartColumn?: number
}

/** 1-based inclusive range in the source editor document for a resolved statement, preamble, or batch. */
export interface StatementRange {
  readonly startLine: number
  readonly startColumn: number
  readonly endLine: number
  readonly endColumn: number
  readonly kind?: string
}

export interface ResolveStatementParams {
  readonly sql: string
  readonly line: number
  readonly column: number
  readonly dialect?: ProviderId
  readonly connectionId?: string
  readonly includeBatchSetPreamble?: boolean
  readonly requestId?: string
  readonly mode?: 'execute' | 'format'
}

export interface ResolveStatementResult {
  readonly dialect: ProviderId
  readonly found: boolean
  readonly primaryRange?: StatementRange
  readonly preambleRanges: readonly StatementRange[]
  readonly batchRange?: StatementRange
  readonly effectiveSql: string
  readonly lineMap: readonly LineMapSegment[]
  readonly summary: string
  readonly notes: readonly string[]
  readonly isSingleQuery?: boolean
  readonly fallbackToBatch?: boolean
}

const lineInt = z.number().int().min(1).max(maxStatementLineNumber)

export const lineMapSegmentSchema = z.object({
  effectiveStartLine: lineInt,
  sourceStartLine: lineInt,
  lineCount: lineInt,
  sourceStartColumn: lineInt.optional()
}).strict()

export const lineMapSchema = z.array(lineMapSegmentSchema).max(maxLineMapSegments).superRefine((segments, ctx) => {
  let prevEnd = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const effEnd = seg.effectiveStartLine + seg.lineCount - 1
    const srcEnd = seg.sourceStartLine + seg.lineCount - 1
    if (effEnd > maxStatementLineNumber) {
      ctx.addIssue({ code: 'custom', path: [i, 'lineCount'], message: 'Effective line range exceeds maximum line number.' })
    }
    if (srcEnd > maxStatementLineNumber) {
      ctx.addIssue({ code: 'custom', path: [i, 'sourceStartLine'], message: 'Source line range exceeds maximum line number.' })
    }
    if (i > 0 && seg.effectiveStartLine <= prevEnd) {
      ctx.addIssue({ code: 'custom', path: [i, 'effectiveStartLine'], message: 'Line map segments must be strictly ascending and non-overlapping.' })
    }
    prevEnd = effEnd
  }
})

export const statementRangeSchema = z.object({
  startLine: lineInt,
  startColumn: lineInt,
  endLine: lineInt,
  endColumn: lineInt,
  kind: z.string().min(1).max(64).optional()
}).strict()

export const resolveStatementResultSchema = z.object({
  dialect: z.enum(['sqlserver', 'bigquery']),
  found: z.boolean(),
  primaryRange: statementRangeSchema.optional(),
  preambleRanges: z.array(statementRangeSchema).max(maxLineMapSegments),
  batchRange: statementRangeSchema.optional(),
  effectiveSql: z.string().max(1_000_000),
  lineMap: lineMapSchema,
  summary: z.string().max(256),
  notes: z.array(z.string().max(256)).max(32),
  isSingleQuery: z.boolean().optional(),
  fallbackToBatch: z.boolean().optional()
}).strict()

/** Maps a 1-based line inside synthesized effective SQL back to its 1-based source editor line. */
export function translateLineMap(lineMap: readonly LineMapSegment[] | undefined, effectiveLine: number): number | undefined {
  return translateLineMapPosition(lineMap, effectiveLine, 1)?.line
}

/** Maps a 1-based (line, column) inside synthesized effective SQL back to its 1-based source editor position,
 *  applying each segment's first-line `sourceStartColumn` offset. */
export function translateLineMapPosition(
  lineMap: readonly LineMapSegment[] | undefined,
  effectiveLine: number,
  effectiveColumn: number,
  fallbackFirstLineStartColumn = 1
): { readonly line: number; readonly column: number } | undefined {
  if (!lineMap?.length || effectiveLine < 1 || effectiveColumn < 1) return undefined
  let nearestBefore: LineMapSegment | undefined
  for (const seg of lineMap) {
    if (seg.effectiveStartLine < 1 || seg.sourceStartLine < 1 || seg.lineCount < 1) continue
    const segEnd = seg.effectiveStartLine + seg.lineCount - 1
    if (effectiveLine >= seg.effectiveStartLine && effectiveLine <= segEnd) {
      const line = seg.sourceStartLine + (effectiveLine - seg.effectiveStartLine)
      let column = effectiveColumn
      if (effectiveLine === seg.effectiveStartLine) {
        const segStartCol = seg.sourceStartColumn ?? (effectiveLine === 1 ? fallbackFirstLineStartColumn : 1)
        if (segStartCol > 1) column = segStartCol + effectiveColumn - 1
      }
      return { line, column }
    }
    if (segEnd < effectiveLine && (!nearestBefore || seg.effectiveStartLine > nearestBefore.effectiveStartLine)) {
      nearestBefore = seg
    }
  }
  if (nearestBefore) return { line: nearestBefore.sourceStartLine + nearestBefore.lineCount - 1, column: effectiveColumn }
  const first = lineMap[0]
  return first ? { line: first.sourceStartLine, column: effectiveColumn } : undefined
}
