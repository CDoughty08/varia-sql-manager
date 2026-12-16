import { queryHintLimits, type QueryHintEdge, type QueryHintGraph, type QueryHintItem } from '../../../shared/query-hints/facts'
import { showsHint, type HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { wildcardDetails } from './query-hint-wildcard-mappings'

type Span = QueryHintItem['span']
type Node = Extract<QueryHintItem, { kind: 'source' | 'expression' | 'output' | 'target' }>
interface Vertex {
  node: Node
  span: Span
  inputs: QueryHintEdge[]
  outputs: QueryHintEdge[]
}
interface TraceContext {
  settings: SettingsValues
  view: HintView
  caret: number
  selection: Span
  explicit: boolean
}
export interface TraceHop {
  span: Span
  label: string
  depth: number
  evidence?: QueryHintEdge['evidence']
}
export interface ColumnTrace {
  hops: TraceHop[]
  truncated: boolean
}

const indexes = new WeakMap<QueryHintGraph, Map<number, Vertex>>()
const maxSites = 100
function vertices(graph: QueryHintGraph) {
  const cached = indexes.get(graph)
  if (cached) return cached
  const entries = new Map<number, Vertex>()
  const derived = new Map<number, Span>()
  if (graph.provider === 'bigquery') {
    for (const node of graph.items) {
      if (node.kind === 'scope' && node.declarationKind === 'derived' && node.identifier) derived.set(node.id, node.identifier)
    }
  }
  for (const node of graph.items) {
    if (node.kind !== 'source' && node.kind !== 'expression' && node.kind !== 'output' && node.kind !== 'target') continue
    // A table name shared by every omitted target cannot serve as a unique navigation destination.
    if (node.kind === 'target' && node.implicit) continue
    let span = node.kind === 'output' ? { start: node.aliasStart ?? node.span.start, end: node.aliasEnd ?? node.span.end } : node.span
    if (node.kind === 'source' && graph.provider === 'bigquery' && (node.usage === 'read' || node.local)) {
      // Wildcard binding needs the full subquery. Only its alias is a trace stop. Anonymous
      // subqueries retain the defining output edges without a source covering unrelated columns.
      if (!node.name && !node.path) continue
      const alias = node.definitionId === undefined ? undefined : derived.get(node.definitionId)
      if (alias) {
        if (alias.start < span.start || alias.end > span.end) continue
        span = alias
      }
    }
    entries.set(node.id, { node, span, inputs: [], outputs: [] })
  }
  for (const edge of graph.edges) {
    const from = entries.get(edge.from), to = entries.get(edge.to)
    if (!from || !to) continue
    from.outputs.push(edge)
    to.inputs.push(edge)
  }
  indexes.set(graph, entries)
  return entries
}

function label(node: Node): string {
  const kind = { target: 'Destination', output: 'Output', source: 'Source', expression: 'Expression' }[node.kind]
  const ordinal = 'ordinal' in node && node.ordinal ? ' ' + node.ordinal : ''
  const name = node.name && 'value' in node.name ? node.name.value : ''
  const compact = name.length > 80 ? [...name].slice(0, 79).join('') + '…' : name
  return kind + ordinal + (compact ? ' · ' + compact : '')
}

/** Follow only proven edges from the selected slot. In particular, walking to an input never turns around
 * to visit other users of that input. The one sideways move is between matching set or VALUES positions. */
export function columnTrace(graph: QueryHintGraph, { settings, view, caret, selection, explicit }: TraceContext): ColumnTrace | undefined {
  if (view.provider !== graph.provider || !graph.edges.length || graph.items.length > settings['textEditor.queryHints.maxItems']
    || graph.items.length > queryHintLimits.items || graph.edges.length > queryHintLimits.edges) return
  const trigger = settings['textEditor.queryHints.trace.trigger']
  const hasSelection = selection.start < selection.end
  if (!explicit && (trigger === 'command' || trigger === 'selection' && !hasSelection)) return
  const entries = vertices(graph)
  const site = hasSelection && (explicit || trigger === 'selection') ? selection : { start: caret, end: caret }
  let root: Vertex | undefined
  let ambiguous = false
  let best = Infinity
  for (const vertex of entries.values()) {
    const { start, end } = vertex.span
    if (start > site.start || site.end > end || !(vertex.inputs.length || vertex.outputs.length)) continue
    // Prefer the innermost operand and the token starting at a shared boundary.
    const score = (site.start === end ? Number.MAX_SAFE_INTEGER / 2 : 0) + end - start
    if (score < best || score === best && vertex.node.kind === 'output') {
      ambiguous = score === best && root?.node.kind === 'output' && root.span.start === start && root.span.end === end
      root = vertex
      best = score
    }
  }
  // An unresolved replacement might be the only other slot. Its missing edges do not disambiguate the star.
  if (!root || ambiguous || root.node.kind === 'output' && (wildcardDetails(root.node)?.width ?? 1) > 1) return
  // Top-level scopes are ordered and disjoint. A derived alias belongs to the outer read,
  // even though its token also lies within the nested declaration's span.
  let statement: Span | undefined
  for (const node of graph.items) {
    if (node.kind === 'scope' && node.parent === undefined && node.span.start <= caret && caret <= node.span.end) statement = node.span
  }
  const current = !!statement && statement.start <= root.span.start && root.span.end <= statement.end
  if (!showsHint(settings, 'trace', explicit ? { ...view, reveal: true } : view, {
    smart: true, current, hasSelection,
    selected: hasSelection && selection.start < root.span.end && selection.end > root.span.start
  })) return

  const direction = settings['textEditor.queryHints.trace.direction']
  const siblings = settings['textEditor.queryHints.trace.siblings']
  const limit = settings['textEditor.queryHints.trace.maxHops']
  const hops: TraceHop[] = []
  const spans = new Map<string, { id: number, hop: TraceHop }>()
  type Walk = 'inputs' | 'outputs'
  const visited = { inputs: new Set<number>(), outputs: new Set<number>() }
  const routed = new Set<number>()
  const queue: { vertex: Vertex; direction: Walk; depth: number }[] = []
  let truncated = false
  function visit(id: number, walk: Walk, depth: number, edge?: QueryHintEdge) {
    const vertex = entries.get(id)
    if (!vertex || visited[walk].has(id)) return
    if (depth > limit) { truncated = true; return }
    const { span, node } = vertex
    const key = span.start + ':' + span.end
    const existing = spans.get(key)
    if (!existing) {
      if (hops.length >= maxSites) { truncated = true; return }
      const hop = { span, label: label(node), depth, evidence: edge?.evidence }
      spans.set(key, { id, hop })
      hops.push(hop)
    } else if (existing.id !== id && node.kind === 'output' && wildcardDetails(node)) {
      // A source can reach several columns at one star, a destination only one.
      existing.hop.label = 'Wildcard columns'
    }
    visited[walk].add(id)
    queue.push({ vertex, direction: walk, depth })
  }
  if (direction !== 'outputs') visit(root.node.id, 'inputs', 0)
  if (direction !== 'inputs') visit(root.node.id, 'outputs', 0)
  for (const { vertex, direction: walk, depth } of queue) {
    if (walk === 'inputs') {
      for (const edge of vertex.inputs) {
        if (!siblings && (edge.kind === 'branch' || edge.kind === 'branchByName')) continue
        visit(edge.from, walk, depth + 1, edge)
      }
    } else {
      // The first arm can supply several consumers as well as a destination. When it is hidden,
      // follow all its outgoing edges once without highlighting it or consuming another hop.
      const routes = siblings ? vertex.outputs : [...vertex.outputs]
      for (const edge of routes) {
        if (!siblings && (edge.kind === 'branch' || edge.kind === 'branchByName')) {
          if (routed.has(edge.to)) continue
          routed.add(edge.to)
          const onward = entries.get(edge.to)
          if (onward) routes.push(...onward.outputs)
          continue
        }
        visit(edge.to, walk, depth + 1, edge)
      }
      if (siblings && direction === 'both' && depth > 0) {
        for (const edge of vertex.inputs) {
          if (edge.kind !== 'contributes') visit(edge.from, 'inputs', depth + 1, edge)
        }
      }
    }
  }
  return hops.length > 1 ? { hops, truncated } : undefined
}
