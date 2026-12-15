import { hintLabelSchema, queryHintLimits, type QueryHintEdge, type QueryHintItem } from '../../../shared/query-hints/facts'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import type { QueryHintStar } from './query-hint-stars'

type Item<K extends QueryHintItem['kind']> = Extract<QueryHintItem, { kind: K }>
type Output = Item<'output'>
const expandedNodes = new WeakSet<Output>()
export const isWildcardOutput = (node: Output) => expandedNodes.has(node)
type Source = Item<'source'>
const sourceKey = (s: Source) => [s.scope, s.span.start, s.span.end].join('/')
const value = (s: Item<'expression' | 'output' | 'source'>) => s.name && 'value' in s.name ? s.name.value : undefined
const append = <T>(map: Map<number, T[]>, key: number, item: T) => {
  let list = map.get(key)
  if (!list) map.set(key, list = [])
  list.push(item)
}
const nameKey = (node: Output) => {
  const name = value(node)
  return name && /^[\x20-\x7e]+$/.test(name) ? name.toLowerCase() : undefined
}

/** A render-only view. The validated broker graph remains the owner and the only source of permissions.
 * Never infer widths from a prefix, a replacement string, a source's spelling or a parser recovery. */
export function stitchWildcardMappings(facts: QueryHintsResult, sites: readonly QueryHintStar[], limit: number): QueryHintsResult {
  if (!sites.length || facts.items.length >= limit) return facts
  const nodes = new Map(facts.items.map(node => [node.id, node]))
  const projections = new Map<number, Item<'output' | 'star'>[]>()
  const targets = new Map<number, Item<'target'>[]>()
  const groups = new Map<number, Item<'scope'>[]>()
  const locals = new Map<string, Source | undefined>()
  const resolved = new Map(sites.map(site => [site.star.id, site]))
  let next = 0
  for (const item of facts.items) {
    next = Math.max(next, item.id + 1)
    if (item.kind === 'scope' && item.parent !== undefined && item.wildcardMatch) append(groups, item.parent, item)
    if (item.kind === 'target') append(targets, item.scope, item)
    if (item.kind === 'output' || item.kind === 'star') append(projections, item.scope, item)
    if (item.kind === 'source' && item.definitionId !== undefined && item.usage !== 'write') {
      const key = sourceKey(item)
      locals.set(key, locals.has(key) ? undefined : item)
    }
  }
  const complete = new Map<number, Output[]>()
  const replacements = new Map<number, Output[]>()
  const edges = [...facts.edges]
  const origins: { node: Output, star: QueryHintStar['star'], column: QueryHintStar['columns'][number] }[] = []
  let size = facts.items.length
  const cap = Math.min(queryHintLimits.items, limit)
  for (const [scope, slots] of projections) {
    const row: Output[] = []
    for (const slot of slots) {
      const ordinal = row.length + 1
      if (slot.kind === 'output') {
        const item = slot.ordinal === ordinal ? slot : { ...slot, ordinal }
        row.push(item)
        if (item !== slot) replacements.set(item.id, [item])
        continue
      }
      const site = resolved.get(slot.id)
      if (!site || site.star !== slot || !site.columns.length) { row.length = 0; break }
      size += site.columns.length - 1
      if (size > cap) return facts
      const expanded: Output[] = []
      for (const column of site.columns) {
        if (!hintLabelSchema.safeParse(column.name).success) return facts
        const node: Output = { id: next++, kind: 'output', span: slot.span, scope, ordinal: row.length + 1,
          name: { value: column.name, evidence: 'syntax' } }
        expandedNodes.add(node)
        row.push(node)
        expanded.push(node)
        origins.push({ node, star: slot, column })
      }
      replacements.set(slot.id, expanded)
    }
    if (row.length) complete.set(scope, row)
  }
  if (!origins.length) return facts
  let work = queryHintLimits.edges * 4
  const link = (from: number, to: number, kind: QueryHintEdge['kind'] = 'contributes') => {
    edges.push({ from, to, kind, evidence: 'syntax' })
  }
  for (const { node, star, column } of origins) {
    if (column.replaced) {
      const span = column.replacementSpan
      if (!span) continue
      for (const id of star.replacements ?? []) {
        if (--work < 0) return facts
        const expr = nodes.get(id)
        if (expr?.kind === 'expression' && expr.span.start === span.start && expr.span.end === span.end &&
          expr.scope === node.scope && value(expr) === column.name) { link(id, node.id); break }
      }
      continue
    }
    const ids = star.sources ?? [star.source]
    const inputs = column.inputs ?? []
    const seen = new Set<number>()
    const contributors: number[] = []
    for (const input of inputs) {
      if (--work < 0) return facts
      const id = ids[input.sourceIndex]
      const source = id === undefined ? undefined : nodes.get(id)
      if (source?.kind !== 'source' || source.scope !== star.scope || !input.span || seen.has(source.id) ||
        source.span.start !== input.span.start || source.span.end !== input.span.end) break
      seen.add(source.id)
      const local = source.definitionId === undefined ? locals.get(sourceKey(source)) : source
      const inner = local?.definitionId === undefined ? undefined : complete.get(local.definitionId)
      const origin = inner?.[input.ordinal - 1]
      if (origin && value(origin) === input.name) contributors.push(origin.id)
      else contributors.push(source.id)
    }
    // A USING column can have multiple contributors. Do not imply a unique source when one is missing.
    if (contributors.length && contributors.length === inputs.length) {
      for (const from of new Set(contributors)) link(from, node.id)
    }
    if (edges.length > queryHintLimits.edges) return facts
  }
  for (const [root, arms] of groups) {
    const first = complete.get(arms[0].id)
    const destination = targets.get(root)
    if (!first || arms[0].setOperator || destination && destination.length !== first.length ||
      arms.some((arm, i) => arm.wildcardMatch !== arms[0].wildcardMatch || i && !arm.setOperator ||
        complete.get(arm.id)?.length !== first.length)) continue
    const named = arms[0].wildcardMatch === 'name'
    const route: [number, number][] = []
    const index = new Map<string, number>()
    let valid = true
    for (const [i, arm] of arms.entries()) {
      const row = complete.get(arm.id)!
      const seen = new Set<string>()
      for (const [j, slot] of row.entries()) {
        let to = first[j].id
        if (named) {
          const name = nameKey(slot)
          if (!name || seen.has(name)) { valid = false; break }
          seen.add(name)
          if (!i) index.set(name, slot.id)
          const match = index.get(name)
          if (match === undefined) { valid = false; break }
          to = match
        }
        if (i) route.push([slot.id, to])
      }
      if (!valid) break
    }
    if (!valid) continue
    for (const [from, to] of route) link(from, to, named ? 'branchByName' : 'branch')
    destination?.forEach((target, i) => link(first[i].id, target.id, 'assigns'))
    if (edges.length > queryHintLimits.edges) return facts
  }
  if (edges.length > queryHintLimits.edges) return facts
  return { ...facts, items: facts.items.flatMap(item => replacements.get(item.id) ?? [item]), edges }
}
