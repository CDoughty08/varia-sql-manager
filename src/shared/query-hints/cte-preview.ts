import { z } from 'zod'
import { languageLimits } from '../language-service'
import type { ProviderId } from '../providers'
import type { ClassifySafetyParams, ClassifySafetyResult } from '../safety/guardrails'
import { hintBoundary, hintSpanSchema } from './facts'

export const ctePreviewLimits = { rows: 1_000, definitions: 32, characters: 65_536 } as const

export const queryCteAnchorSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
  identifier: hintSpanSchema,
  span: hintSpanSchema,
  statement: hintSpanSchema,
  definitions: z.array(hintSpanSchema).min(1).max(ctePreviewLimits.definitions),
  verifiedDependencies: z.boolean()
})

export type QueryCteAnchor = z.infer<typeof queryCteAnchorSchema>

export interface QueryCtePreview {
  readonly provider: ProviderId
  readonly sql: string
  readonly rows: number
  readonly anchor: QueryCteAnchor
  readonly verifiedDependencies: boolean
}

type Span = QueryCteAnchor['span']
const same = (a: Span, b: Span): boolean => a.start === b.start && a.end === b.end

function matchesSource(provider: ProviderId, text: string, anchor: QueryCteAnchor): boolean {
  const { identifier, statement, span, name, definitions } = anchor
  if (identifier.start !== span.start || identifier.end >= span.end || !same(definitions[definitions.length - 1], span) ||
      !hintBoundary(text, statement.start) || !hintBoundary(text, statement.end)) return false
  const raw = text.slice(identifier.start, identifier.end)
  if (raw !== name && raw !== (provider === 'sqlserver' ? '[' + name + ']' : '`' + name + '`')) return false
  let end = statement.start
  let length = name.length + 48
  for (const d of definitions) {
    if (d.start <= end || d.end >= statement.end || !hintBoundary(text, d.start) || text[d.end - 1] !== ')') return false
    end = d.end
    length += d.end - d.start + 2
  }
  return length <= ctePreviewLimits.characters
}

/** Main checks every earlier definition against its own validated anchor and transitive dependency set. */
export function validCteAnchors(provider: ProviderId, text: string, anchors: QueryCteAnchor[], focus?: Span): boolean {
  // A verified closure can come only from a single isolated statement. Check the whole
  // list, including when an inspection-only anchor sits on either side of a boundary.
  if (anchors.some(a => a.verifiedDependencies) && anchors.some(a => !same(a.statement, anchors[0].statement))) return false
  const seen = new Map<number, QueryCteAnchor>()
  const names = new Set<string>()
  let previous: QueryCteAnchor | undefined
  for (const anchor of anchors) {
    const { statement, span, definitions, name, verifiedDependencies } = anchor
    if (!matchesSource(provider, text, anchor) || focus && (focus.end <= statement.start || focus.start >= statement.end)) return false
    if (previous && !same(previous.statement, statement)) {
      if (previous.statement.end > statement.start) return false
      seen.clear()
      names.clear()
    }
    if (previous && previous.span.end >= span.start || names.has(name.toUpperCase())) return false
    const included = new Set(definitions.map(d => d.start))
    for (const d of definitions.slice(0, -1)) {
      const prior = seen.get(d.start)
      if (!prior || !same(d, prior.span) || verifiedDependencies && !prior.verifiedDependencies ||
          prior.definitions.some(dependency => !included.has(dependency.start))) return false
    }
    seen.set(span.start, anchor)
    names.add(name.toUpperCase())
    previous = anchor
  }
  return true
}

/** Materialize only on explicit review, using the immutable source for the exact analysis revision.
 * Verified dependencies alone never authorize execution. The generated statement needs a fresh proof. */
export function buildCtePreview(provider: ProviderId, text: string, anchor: QueryCteAnchor, rows: number): QueryCtePreview | undefined {
  if (provider !== 'sqlserver' && provider !== 'bigquery' || text.length > languageLimits.documentCharacters ||
      !Number.isInteger(rows) || rows < 1 || rows > ctePreviewLimits.rows ||
      !queryCteAnchorSchema.safeParse(anchor).success || !matchesSource(provider, text, anchor)) return undefined
  const definitions = anchor.definitions.map(d => text.slice(d.start, d.end)).join(',\n')
  const select = provider === 'sqlserver'
    ? 'SELECT TOP (' + rows + ') * FROM [' + anchor.name + '];'
    : 'SELECT * FROM `' + anchor.name + '` LIMIT ' + rows + ';'
  const sql = 'WITH\n' + definitions + '\n' + select
  return { provider, sql, rows, anchor, verifiedDependencies: anchor.verifiedDependencies }
}

/** A positive response has a single eligible read for this exact dialect and generated row-limit wrapper.
 * Provider-specific AST checks belong to the sidecar. */
export function verifiedCteRead(request: ClassifySafetyParams, result: ClassifySafetyResult): boolean {
  const { sql, dialect, ctePreviewRows: rows } = request
  const [statement] = result.statements
  if (!request.connectionId || !dialect || !rows || !Number.isInteger(rows) || rows > ctePreviewLimits.rows ||
      request.allowDeclareInReadOnly || (request.startLine ?? 1) !== 1 || sql.length > ctePreviewLimits.characters ||
      result.dialect !== dialect || !result.verifiedCteRead ||
      result.hasSyntaxErrors || !result.readOnlySafe || result.statements.length !== 1 || statement.category !== 'readOnly' ||
      !statement.readOnlyAllowed || statement.tempOnly || statement.readOnlyReason !== undefined || statement.targetName !== undefined ||
      statement.batchNumber !== 1 || statement.startLine !== 1 || statement.startColumn !== 1 || !sql.startsWith('WITH\n')) return false
  if (dialect === 'sqlserver') {
    const match = /\)\nSELECT TOP \((\d{1,4})\) \* FROM \[[A-Za-z_][A-Za-z0-9_]{0,127}\];$/.exec(sql)
    return statement.kind === 'SELECT' && match?.[1] === String(rows)
  }
  const match = /\)\nSELECT \* FROM `[A-Za-z_][A-Za-z0-9_]{0,127}` LIMIT (\d{1,4});$/.exec(sql)
  return statement.kind === 'WITH ... SELECT' && match?.[1] === String(rows)
}
