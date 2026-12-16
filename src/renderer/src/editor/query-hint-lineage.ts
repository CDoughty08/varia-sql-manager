import { queryHintLimits, type QueryHintGraph, type QueryHintItem } from '../../../shared/query-hints/facts'
import type { HintOverrides } from '../../../shared/settings/query-hints'
import { wildcardDetails } from './query-hint-wildcard-mappings'

type Operand = Extract<QueryHintItem, { kind: 'output' | 'expression' }>
type Output = Extract<Operand, { kind: 'output' }>
export const quoteHintName = (part: string) => /[.",\s]/.test(part) ? '"' + part.replaceAll('"', '""') + '"' : part

/** Resolve only proven contributor edges. Never collapse a clipped traversal into a single claimed source. */
export function lineageLabels(graph: QueryHintGraph, nodes: ReadonlyMap<number, QueryHintItem>, prefs: HintOverrides) {
  const inputs = new Map<number, Operand[]>()
  const branches = new Map<number, Operand[]>()
  const nearest = prefs['textEditor.queryHints.lineage.source'] === 'nearest'
  const hops = prefs['textEditor.queryHints.lineage.maxHops'] ?? 5
  const max = prefs['textEditor.queryHints.lineage.maxSources'] ?? 3
  const qualification = prefs['textEditor.queryHints.lineage.qualification']
  const detailed = prefs['textEditor.queryHints.lineage.detail'] === 'detailed'
  // Bound the total cost of walking a wide DAG, including repeated uses of a single CTE.
  let budget = queryHintLimits.edges * 8
  for (const edge of graph.edges) {
    if (edge.kind === 'assigns') continue
    const input = nodes.get(edge.from)
    if (input?.kind !== 'expression' && input?.kind !== 'output') continue
    // Explicit table columns are navigable declaration sites, not expressions that
    // produced the rows. Let the consuming column name the temporary object itself.
    if (edge.kind === 'contributes' && input.kind === 'output' && !input.form) {
      const declaration = nodes.get(input.scope)
      if (declaration?.kind === 'scope' && (declaration.declarationKind === 'temp' || declaration.declarationKind === 'tableVariable')) continue
    }
    const map = edge.kind === 'contributes' ? inputs : branches
    const list = map.get(edge.to) ?? []
    list.push(input)
    map.set(edge.to, list)
  }
  return (item: Output) => {
    const alias = item.aliasStart !== undefined || item.aliasEnd !== undefined || item.form === 'expression' && !!wildcardDetails(item)
    if (!item.form || !alias && prefs['textEditor.queryHints.lineage.aliasesOnly']) return
    const sources = new Map<string, { full: string, display: string }>()
    const path = new Set<number>()
    const visit = (node: Operand, depth: number): boolean => {
      if (--budget < 0 || depth > hops || path.has(node.id)) return false
      // The label on an individual branch describes only that input. A consumer of a set
      // depends on all of its proven arms, including the ones matched by name.
      const arms = depth > 0 && branches.get(node.id)
      if (arms) {
        path.add(node.id)
        const complete = arms.every(arm => visit(arm, depth + 1))
        path.delete(node.id)
        if (!complete) return false
      }
      const parents = inputs.get(node.id)
      const expanded = node.kind === 'output' && wildcardDetails(node)
      if (expanded && expanded.sources.length) {
        // A mixed USING key can have both a physical contributor and a local output.
        // Walk the exact contributors in input order, even when only one has a parent.
        if (nearest) return expanded.sources.every(collect)
        path.add(node.id)
        const complete = expanded.sources.every(source => {
          if (source.output === undefined) return collect(source)
          const parent = nodes.get(source.output)
          return parent?.kind === 'output' && visit(parent, depth + 1)
        })
        path.delete(node.id)
        return complete
      }
      if (parents && !(nearest && node.origin)) {
        path.add(node.id)
        const complete = parents.every(input => visit(input, depth + 1))
        path.delete(node.id)
        return complete
      }
      return collect(node)
    }
    const collect = (node: Pick<Operand, 'origin' | 'qualifier' | 'relation' | 'sourceFree'>): boolean => {
      const parts = node.origin
      if (!parts?.length) return node.sourceFree === true
      const relation = node.relation === undefined ? undefined : nodes.get(node.relation)
      if (!nearest && relation?.kind === 'source' && relation.definitionId !== undefined) {
        const scope = nodes.get(relation.definitionId)
        if (scope?.kind !== 'scope' || (scope.declarationKind !== 'temp' && scope.declarationKind !== 'tableVariable')) return false
      }
      // Match the GoogleSQL binder's ASCII-only column identity within a proven range.
      // Keep the first spelling for display and distinguish both sides of a self-join.
      const column = parts.at(-1)!
      const key = graph.provider === 'bigquery' && relation?.kind === 'source'
        ? JSON.stringify([relation.id, /^[\x20-\x7e]+$/.test(column) ? column.toLowerCase() : column])
        : JSON.stringify([node.relation, node.qualifier, ...parts])
      if (sources.has(key)) return true
      const full = parts.map(quoteHintName).join('.')
      const display = qualification === 'full' ? full : qualification === 'alias' && node.qualifier
        ? [node.qualifier, column].map(quoteHintName).join('.') : parts.slice(-2).map(quoteHintName).join('.')
      sources.set(key, { display, full })
      return true
    }
    if (!visit(item, 0) || !sources.size) return
    const multiple = sources.size > 1
    const heading = nearest ? 'Nearest source' : 'Base source'
    const visible = Array.from(sources.values()).slice(0, max)
    const suffix = sources.size > max ? ` +${sources.size - max}` : ''
    const summary = multiple && prefs['textEditor.queryHints.lineage.summarize']
    const label = summary ? `${sources.size} sources` : visible.map(s => s.display).join(', ') + suffix
    const evidence = `${heading}${multiple ? 's' : ''} · ${visible.map(s => s.full).join(', ')}${suffix}`
    return { label: `← ${detailed ? (nearest ? 'Nearest · ' : 'Base · ') : ''}${label}`, evidence,
      smart: alias || multiple || item.form !== 'column' || !!inputs.get(item.id)?.some(input => input.scope !== item.scope) }
  }
}
