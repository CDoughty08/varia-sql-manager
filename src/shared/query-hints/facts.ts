import { z } from 'zod'
import { languageLimits } from '../language-service'
import { providerIds, type ProviderId } from '../providers'

export const queryHintLimits = { items: 2_000, edges: 4_000, metadataBytes: 256 * 1024, responseBytes: 1024 * 1024 } as const

// All references are local to one analysis revision. Zero-based half-open offsets count UTF-16 code units.
const id = z.int().min(0).max(2 ** 31 - 1)
const offset = z.int().min(0).max(languageLimits.documentCharacters)
const span = z.strictObject({ start: offset, end: offset }).refine(s => s.start < s.end)
const label = z.string().min(1).max(1024).refine(s => s.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(s))
const evidence = z.enum(['syntax', 'index', 'inferred', 'described', 'estimated', 'observed'])
const reason = z.enum(['ambiguous', 'unresolved', 'unsupported', 'incompleteMetadata', 'unknownWidth', 'budget'])
const facet = <T extends z.ZodType>(value: T) => z.union([
  z.strictObject({ value, evidence }),
  z.strictObject({ unknown: reason })
])

// Storage capacity and expression type parameters are separate from the formatted type label.
const dataType = z.strictObject({
  base: label,
  capacity: z.strictObject({
    size: z.union([z.int().positive(), z.literal('max')]),
    unit: z.enum(['bytes', 'characters', 'utf16'])
  }).optional(),
  precision: z.int().min(1).max(255).optional(),
  scale: z.int().min(0).max(255).optional(),
  collation: label.optional()
}).refine(t => t.precision === undefined || t.scale === undefined || t.scale <= t.precision)

const anchor = { id, span }
const site = { ...anchor, scope: id }
const named = { ...site, name: facet(label).optional() }
const typed = { ...named, type: facet(dataType).optional(), nullable: facet(z.boolean()).optional() }
const ordinal = z.int().positive().max(languageLimits.documentCharacters)
const item = z.discriminatedUnion('kind', [
  z.strictObject({ ...anchor, kind: z.literal('scope'), parent: id.optional() }),
  z.strictObject({ ...named, kind: z.literal('source') }),
  z.strictObject({ ...typed, kind: z.literal('expression') }),
  z.strictObject({ ...typed, kind: z.literal('target'), ordinal }),
  z.strictObject({ ...typed, kind: z.literal('output'), ordinal: ordinal.optional() }),
  // A star is a gap in the projection, never a one-column expression. Hints resolve it through Expand *.
  z.strictObject({ ...site, kind: z.literal('star'), source: id.optional() })
])
const edge = z.strictObject({
  kind: z.enum(['contributes', 'assigns', 'branch', 'branchByName']),
  from: id, to: id, evidence: evidence.extract(['syntax', 'index', 'inferred'])
})

export type QueryHintItem = z.infer<typeof item>
export type QueryHintEdge = z.infer<typeof edge>
export type QueryHintDataType = z.infer<typeof dataType>

const graph = z.strictObject({
  provider: z.enum(providerIds),
  items: z.array(item).max(queryHintLimits.items),
  edges: z.array(edge).max(queryHintLimits.edges),
  isIncomplete: z.boolean(),
  reasons: z.array(reason).max(reason.options.length)
})
export type QueryHintGraph = z.infer<typeof graph>

interface ScopeState {
  root: number
  start: number
  end: number
  projectionEnd: number
  next: number | undefined
  targetEnd: number
  target: number
  names: Map<string, number>
}

// Be conservative for non-ASCII identifiers until the binder can supply a proven comparison key.
const nameKey = (name: string) => /^[\x20-\x7e]+$/.test(name) ? name.toLowerCase() : name

// Only the dialect adapter can prove SQL semantics. Check all structural claims again at the graph boundary.
function legalEdge(from: QueryHintItem, to: QueryHintItem, kind: QueryHintEdge['kind'], scopes: Map<number, ScopeState>): boolean {
  if (from.id === to.id || from.kind === 'scope' || to.kind === 'scope') return false
  const left = scopes.get(from.scope)
  const right = scopes.get(to.scope)
  if (!left || !right || (kind !== 'contributes' && left.root !== right.root)) return false
  switch (kind) {
    case 'assigns':
      return from.kind === 'output' && to.kind === 'target' && from.ordinal === to.ordinal && left.next === right.target
    case 'branch':
      return from.kind === 'output' && to.kind === 'output' && from.scope !== to.scope
        && from.ordinal !== undefined && from.ordinal === to.ordinal && left.next !== undefined && left.next === right.next
    case 'branchByName': {
      if (from.kind !== 'output' || to.kind !== 'output' || from.scope === to.scope || !from.name || !('value' in from.name)) return false
      if (left.next === undefined || right.next === undefined || left.names.size !== left.next - 1 || right.names.size !== right.next - 1) return false
      const key = nameKey(from.name.value)
      return left.names.get(key) === from.id && right.names.get(key) === to.id
    }
    case 'contributes':
      return (from.kind === 'source' || from.kind === 'expression' || from.kind === 'output')
        && (to.kind === 'expression' || to.kind === 'output')
  }
}

function validEvidence(provider: ProviderId, node: QueryHintItem, scope: ScopeState, origin: z.infer<typeof evidence>): boolean {
  if (origin === 'syntax' || origin === 'index' || origin === 'inferred') return true
  if (node.kind !== 'output' || node.scope !== scope.root || node.ordinal === undefined) return false
  return origin === 'observed' || (provider === 'sqlserver' ? origin === 'described' : origin === 'estimated')
}

function validGraph(value: QueryHintGraph, text: string): boolean {
  if (value.isIncomplete !== (value.reasons.length > 0) || new Set(value.reasons).size !== value.reasons.length) return false
  const boundary = (at: number) => at <= text.length && !(at > 0 && at < text.length &&
    ((text.charCodeAt(at - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(at) & 0xfc00) === 0xdc00
      || text[at - 1] === '\r' && text[at] === '\n'))
  const items = new Map<number, QueryHintItem>()
  const scopes = new Map<number, ScopeState>()
  const encoder = new TextEncoder()
  let metadataBytes = 0
  let unknownWidth = false

  // Owners precede children. Within each scope the projection and target lists are complete,
  // even if unrelated scopes are omitted. A gap blocks ordinal claims but leaves later type facts intact.
  for (const node of value.items) {
    const { start, end } = node.span
    if (items.has(node.id) || !boundary(start) || !boundary(end)) return false
    const parent = node.kind === 'scope' ? node.parent : node.scope
    const scope = parent === undefined ? undefined : scopes.get(parent)
    if (parent !== undefined && (!scope || start < scope.start || end > scope.end)) return false
    if (node.kind === 'scope') {
      scopes.set(node.id, { root: scope?.root ?? node.id, start, end, projectionEnd: start, next: 1, targetEnd: start, target: 1, names: new Map() })
    } else if (scope) {
      if (node.kind === 'target') {
        if (node.ordinal !== scope.target || start < scope.targetEnd) return false
        scope.targetEnd = end
        scope.target++
      }
      if (node.kind === 'output' || node.kind === 'star') {
        if (start < scope.projectionEnd) return false
        scope.projectionEnd = end
        if (node.kind === 'star') {
          scope.next = undefined
          unknownWidth = true
        } else {
          if (node.ordinal !== scope.next) return false
          if (scope.next !== undefined) scope.next++
          if (node.name && 'value' in node.name) {
            const key = nameKey(node.name.value)
            scope.names.set(key, scope.names.has(key) ? -1 : node.id)
          }
        }
      }
      for (const fact of ['name' in node && node.name, 'type' in node && node.type, 'nullable' in node && node.nullable]) {
        if (fact && 'evidence' in fact && !validEvidence(value.provider, node, scope, fact.evidence)) return false
      }
      if ('name' in node && node.name && 'value' in node.name) metadataBytes += encoder.encode(node.name.value).length
      if ('type' in node && node.type && 'value' in node.type) {
        const { base, collation } = node.type.value
        metadataBytes += encoder.encode(base).length + (collation ? encoder.encode(collation).length : 0)
      }
      if (metadataBytes > queryHintLimits.metadataBytes) return false
    }
    items.set(node.id, node)
  }
  if (unknownWidth && !value.reasons.includes('unknownWidth')) return false
  for (const node of items.values()) {
    if (node.kind === 'star' && node.source !== undefined) {
      const source = items.get(node.source)
      if (source?.kind !== 'source' || source.scope !== node.scope) return false
    }
  }
  const seen = new Set<string>()
  const branchModes = new Map<string, QueryHintEdge['kind']>()
  const assigned = new Set<number>()
  for (const link of value.edges) {
    const from = items.get(link.from)
    const to = items.get(link.to)
    const branch = link.kind === 'branch' || link.kind === 'branchByName'
    const key = branch && link.from > link.to ? [link.kind, link.to, link.from].join('/') : [link.kind, link.from, link.to].join('/')
    if (link.kind === 'branchByName' && value.provider !== 'bigquery') return false
    if (!from || !to || !legalEdge(from, to, link.kind, scopes) || seen.has(key)) return false
    if (link.kind === 'assigns') {
      if (assigned.has(link.from)) return false
      assigned.add(link.from)
    }
    if (branch && from.kind === 'output' && to.kind === 'output') {
      const pair = [Math.min(from.scope, to.scope), Math.max(from.scope, to.scope)].join('/')
      if (branchModes.has(pair) && branchModes.get(pair) !== link.kind) return false
      branchModes.set(pair, link.kind)
    }
    seen.add(key)
  }
  return true
}

/** Validate against the exact source snapshot before accepting any spans or traversing links. */
export function queryHintGraphSchema(text: string) {
  return graph.refine(value => text.length <= languageLimits.documentCharacters && validGraph(value, text), 'Invalid query hint graph.')
}
