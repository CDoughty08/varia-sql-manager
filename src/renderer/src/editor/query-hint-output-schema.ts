import type { ProviderId } from '../../../shared/providers'
import type { QueryHintDataType, QueryHintItem } from '../../../shared/query-hints/facts'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'

type Span = { readonly start: number, readonly end: number }
type Output = Extract<QueryHintItem, { kind: 'output' }>
type Evidence = 'described' | 'estimated' | 'observed' | 'parameter'
interface Column {
  readonly ordinal: number
  readonly span: Span
  readonly name?: string
  readonly type?: QueryHintDataType
  readonly nullable?: boolean
}
interface Schema {
  readonly provider: ProviderId
  readonly version: number
  readonly statement: Span
  readonly columns: readonly Column[]
  readonly evidence: Evidence
}
interface Supplement {
  readonly type?: { value: QueryHintDataType, evidence: Evidence }
  readonly nullable?: { value: boolean, evidence: Evidence }
  readonly typeConflict: boolean
  readonly nullabilityConflict: boolean
}
export type OutputOverlay = ReadonlyMap<number, Supplement>

/** Both inputs already match this graph. Prefer observed facets without hiding a different
 * statement or a facet the result metadata didn't report. */
export function withObservedSchema(other?: OutputOverlay, observed?: OutputOverlay): OutputOverlay | undefined {
  if (!observed || !other) return observed ?? other
  const overlay = new Map(other)
  for (const [id, result] of observed) {
    const fallback = other.get(id)
    overlay.set(id, fallback ? {
      type: result.type ?? fallback.type,
      typeConflict: result.type ? result.typeConflict : fallback.typeConflict,
      nullable: result.nullable ?? fallback.nullable,
      nullabilityConflict: result.nullable ? result.nullabilityConflict : fallback.nullabilityConflict
    } : result)
  }
  return overlay
}

const sameSpan = (a: Span, b: Span) => a.start === b.start && a.end === b.end
function conflicts(local: QueryHintDataType, reported: QueryHintDataType, provider: ProviderId) {
  // SqlClient reports decimal for an expression written as numeric in SQL Server.
  const canonical = (name: string) => provider === 'sqlserver' && name === 'numeric' ? 'decimal' : name
  const a = canonical(local.base.toLowerCase()), b = canonical(reported.base.toLowerCase())
  // Either BigQuery producer can fall back to the outer kind for a large record. Extra
  // detail on the other side does not establish a contradiction.
  const refinement = (short: string, full: string) => short === 'struct' && full.startsWith('struct<') ||
    short === 'array<struct>' && full.startsWith('array<struct<')
  return a !== b && !(provider === 'bigquery' && (refinement(a, b) || refinement(b, a))) ||
    !!local.capacity && !!reported.capacity && (local.capacity.size !== reported.capacity.size || local.capacity.unit !== reported.capacity.unit) ||
    local.precision !== undefined && reported.precision !== undefined && local.precision !== reported.precision ||
    local.scale !== undefined && reported.scale !== undefined && local.scale !== reported.scale
}

/** The caller proves the editor, connection, execution and settings identity. Match every visible output
 * before sharing a facet. A provider can refine the result, never the inputs or the cached local graph. */
export function mergeOutputSchema(facts: QueryHintsResult, schema: Schema): OutputOverlay | undefined {
  const { provider, version, statement, columns, evidence } = schema
  if (provider !== facts.provider || version !== facts.version || !columns.length ||
      evidence === 'described' && provider !== 'sqlserver' || evidence === 'estimated' && provider !== 'bigquery') return
  // Executions and dry runs may target exact slices. SQL Server descriptions cover the whole document.
  const roots = facts.items.filter(item => item.kind === 'scope' && item.parent === undefined && item.returnsRows &&
    (evidence === 'described' || sameSpan(item.span, statement)))
  if (roots.length !== 1 || !sameSpan(roots[0].span, statement)) return
  const scope = roots[0].id
  const outputs: Output[] = []
  for (const item of facts.items) {
    if (item.kind === 'star' && item.scope === scope) return
    if (item.kind === 'output' && item.scope === scope) outputs.push(item)
  }
  if (outputs.length !== columns.length) return
  const overlay = new Map<number, Supplement>()
  for (const [index, item] of outputs.entries()) {
    const column = columns[index]
    const name = item.name && 'value' in item.name ? item.name.value : undefined
    if (item.ordinal !== index + 1 || column.ordinal !== item.ordinal || !sameSpan(item.span, column.span) ||
      name !== undefined && column.name !== name) return
    if (!column.type && column.nullable === undefined) continue
    overlay.set(item.id, {
      type: column.type && { value: column.type, evidence },
      nullable: column.nullable === undefined ? undefined : { value: column.nullable, evidence },
      typeConflict: !!column.type && !!item.type && 'value' in item.type && conflicts(item.type.value, column.type, provider),
      nullabilityConflict: column.nullable !== undefined && !!item.nullable && 'value' in item.nullable && item.nullable.value !== column.nullable
    })
  }
  return overlay.size ? overlay : undefined
}
