import {
  hintLabelSchema, queryHintLimits, queryHintNameKey, replacementLiteral, validProjectionType,
  type QueryHintConversion, type QueryHintDataType, type QueryHintEdge, type QueryHintItem
} from '../../../shared/query-hints/facts'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import { sameName } from '../../../shared/ordinal-casing'
import type { QueryHintStar } from './query-hint-stars'
import { identicalType, projectedType, wildcardConversion, wildcardSetType } from './query-hint-wildcard-conversions'

type Item<K extends QueryHintItem['kind']> = Extract<QueryHintItem, { kind: K }>
type Output = Item<'output'>
type Origin = Pick<Output, 'origin' | 'qualifier' | 'relation'> & { output?: number }
// A USING key can have several nearest relations, including two aliases of the same definition.
const expandedNodes = new WeakMap<Output, {
  width: number, sources: Origin[], replacementSpan?: Output['span'], starPrefix?: Output['span']
}>()
const conversions = new WeakMap<Output, QueryHintConversion[]>()
export const mappedConversions = (node: Output) => conversions.get(node)
export const wildcardDetails = (node: Output) => expandedNodes.get(node)
function typeOf(item: Item<'expression' | 'output' | 'target'>) {
  return item.type && 'value' in item.type ? item.type.value : undefined
}
type Source = Item<'source'>
const sourceKey = (scope: number, span: Source['span']) => [scope, span.start, span.end].join('/')
const unique = <T>(map: Map<string, T | undefined>, key: string, value: T) => map.set(key, map.has(key) ? undefined : value)
const value = (s: Item<'expression' | 'output' | 'source'>) => s.name && 'value' in s.name ? s.name.value : undefined

// After a unique match by scope and FROM span, an inspected read carries the
// catalog spelling. Its star keeps the exact SQL spelling verified by Expand *.
// Never infer a binding from case alone. Reject contradictory names even when the
// graph is structurally sound. Both segments must fit one of the binder's comparers.
const turkish = (s: string) => s.replaceAll('i', 'İ').replaceAll('ı', 'I').replaceAll('ſ', 'S')

function sameSqlRead(read: Source | undefined, source: Source) {
  if (!read || !source.path) return false
  const object = read.object
  if (!object) return value(read) === source.path[2]
  const [, schema, table] = object.path
  const [, writtenSchema, writtenTable] = source.path
  const consistent = sameName(schema, writtenSchema) && sameName(table, writtenTable) ||
    sameName(turkish(schema), turkish(writtenSchema)) && sameName(turkish(table), turkish(writtenTable))
  return consistent && (object.kind === 'table' || object.kind === 'view') && object.path[0] === source.path[0] &&
    !!read.name && 'value' in read.name && read.name.evidence === 'index' && read.name.value === object.path[2] &&
    (object.alias ?? source.path[2]) === value(source)
}

const append = <T>(map: Map<number, T[]>, key: number, item: T) => {
  let list = map.get(key)
  if (!list) map.set(key, list = [])
  list.push(item)
}

/** A render-only view. The validated broker graph remains the owner and the only source of permissions.
 * Never infer widths from a prefix, a replacement string, a source's spelling or a parser recovery. */
export function stitchWildcardMappings(facts: QueryHintsResult, sites: readonly QueryHintStar[], limit: number,
  readText?: () => string): QueryHintsResult {
  if (!sites.length || facts.items.length > limit) return facts
  const nodes = new Map(facts.items.map(node => [node.id, node]))
  const projections = new Map<number, Item<'output' | 'star'>[]>()
  const targets = new Map<number, Item<'target'>[]>()
  const groups = new Map<number, Item<'scope'>[]>()
  const locals = new Map<string, Source | undefined>()
  const reads = new Map<string, Source | undefined>()
  const anonymous = new Map<string, Item<'scope'> | undefined>()
  const resolved = new Map(sites.map(site => [site.star.id, site]))
  let next = 0
  for (const item of facts.items) {
    next = Math.max(next, item.id + 1)
    if (item.kind === 'scope' && item.parent !== undefined && item.wildcardMatch) append(groups, item.parent, item)
    if (item.kind === 'target') append(targets, item.scope, item)
    if (item.kind === 'output' || item.kind === 'star') append(projections, item.scope, item)
    // GoogleSQL permits FROM (SELECT ...) without an alias. Its own direct child scope
    // is the only declaration evidence available, and only at the exact source span.
    if (facts.provider === 'bigquery' && item.kind === 'scope' && item.parent !== undefined &&
      !item.declarationKind && !item.setOperator && !item.valuesRow) {
      unique(anonymous, sourceKey(item.parent, item.span), item)
    }
    if (facts.provider === 'sqlserver' && item.kind === 'source' && item.usage === 'read' &&
      !item.local && !item.path && item.definitionId === undefined) unique(reads, sourceKey(item.scope, item.span), item)
    if (item.kind === 'source' && item.definitionId !== undefined && item.usage !== 'write') {
      // ScriptDom's read spans only a derived alias, but Expand * spans the whole derived table.
      const definition = nodes.get(item.definitionId)
      const derived = definition?.kind === 'scope' && definition.declarationKind === 'derived' && definition.parent === item.scope
      unique(locals, sourceKey(item.scope, derived ? definition.span : item.span), item)
    }
  }
  const complete = new Map<number, Output[]>()
  const replacements = new Map<number, Output[]>()
  // A written name can still occupy a position that depends on an earlier indexed wildcard.
  const indexedPositions = new Set<number>()
  const indexedNames = new Set<number>()
  const edges = [...facts.edges]
  let edgeLimit: number = queryHintLimits.edges
  const origins: { node: Output, star: QueryHintStar['star'], column: QueryHintStar['columns'][number] }[] = []
  let size = facts.items.length
  const cap = Math.min(queryHintLimits.items, limit)
  for (const [scope, slots] of projections) {
    const row: Output[] = []
    let knownWidth = true
    let indexedWidth = false
    for (const slot of slots) {
      const ordinal = knownWidth ? row.length + 1 : undefined
      if (slot.kind === 'output') {
        const item = slot.ordinal === ordinal ? slot : { ...slot, ordinal }
        if (indexedWidth) indexedPositions.add(item.id)
        if (item.name && 'evidence' in item.name && item.name.evidence === 'index') indexedNames.add(item.id)
        row.push(item)
        if (item !== slot) replacements.set(item.id, [item])
        continue
      }
      const site = resolved.get(slot.id)
      // A gap ends positional claims. Later qualified stars can still have independent origins.
      if (!site || site.star !== slot || !site.columns.length) {
        // Unexpanded stars retain their symbolic source and replacement links in the render graph.
        edgeLimit -= (slot.sources?.length ?? (slot.source === undefined ? 0 : 1)) + (slot.replacements?.length ?? 0)
        knownWidth = false
        continue
      }
      size += site.columns.length - 1
      if (size > cap) return facts
      const indexed = (slot.sources ?? [slot.source]).map(id => {
        const input = id === undefined ? undefined : nodes.get(id)
        return input?.kind === 'source' && !!input.path
      })
      const firstIndexed = indexed.indexOf(true)
      const expanded: Output[] = []
      // Selecting a REPLACE operand or alias must not select the untouched columns as well.
      // Projection order can differ from the order written in the REPLACE list.
      const firstReplacement = site.columns.reduce((at, c) => Math.min(at, c.replacementSpan?.start ?? at), slot.span.end)
      const starPrefix = firstReplacement < slot.span.end ? { start: slot.span.start, end: firstReplacement } : undefined
      for (const column of site.columns) {
        if (!hintLabelSchema.safeParse(column.name).success) return facts
        // USING keeps the first input's spelling. REPLACE writes a new alias, but retains the old position.
        const source = column.inputs?.[0]?.sourceIndex
        const indexedName = !column.replaced && source !== undefined && indexed[source]
        const node: Output = { id: next++, kind: 'output', span: slot.span, scope, ordinal: knownWidth ? row.length + 1 : undefined,
          name: { value: column.name, evidence: indexedName ? 'index' : 'syntax' } }
        if (indexedName) indexedNames.add(node.id)
        if (indexedWidth || firstIndexed >= 0 && (source === undefined || source >= firstIndexed)) indexedPositions.add(node.id)
        expandedNodes.set(node, { width: site.columns.length, sources: [], starPrefix: column.replaced ? undefined : starPrefix })
        row.push(node)
        expanded.push(node)
        origins.push({ node, star: slot, column })
      }
      indexedWidth ||= firstIndexed >= 0
      replacements.set(slot.id, expanded)
    }
    if (row.length && knownWidth) complete.set(scope, row)
  }
  if (!origins.length) return facts
  const indexedProjections = new Map(facts.projections?.map(p => [JSON.stringify(p.path), p]))
  const types = new Map<number, QueryHintDataType>()
  const literals = new Map<number, Output['span']>()
  const columns = new Set<number>()
  let work = queryHintLimits.edges * 4
  const link = (from: number, to: number, kind: QueryHintEdge['kind'], evidence: QueryHintEdge['evidence']) => {
    edges.push({ from, to, kind, evidence })
  }
  for (const { node, star, column } of origins) {
    if (column.replaced) {
      const span = column.replacementSpan
      if (!span) continue
      for (const id of star.replacements ?? []) {
        if (--work < 0) return facts
        const expr = nodes.get(id)
        if (expr?.kind === 'expression' && expr.span.start === span.start && expr.span.end === span.end &&
          expr.scope === node.scope && value(expr) === column.name) {
          node.form = 'expression'
          expandedNodes.get(node)!.replacementSpan = expr.span
          link(id, node.id, 'contributes', 'syntax')
          const type = projectedType(facts.provider, typeOf(expr))
          if (type) types.set(node.id, type)
          if (expr.sourceFree) literals.set(node.id, expr.span)
          if (expr.form === 'column') columns.add(node.id)
          break
        }
      }
      continue
    }
    const ids = star.sources ?? [star.source]
    const inputs = column.inputs ?? []
    const seen = new Set<number>()
    const contributors = new Map<number, QueryHintEdge['evidence']>()
    const paths: Origin[] = []
    const inputTypes: QueryHintDataType[] = []
    let unaliased = false
    for (const input of inputs) {
      if (--work < 0) return facts
      const id = ids[input.sourceIndex]
      const source = id === undefined ? undefined : nodes.get(id)
      if (source?.kind !== 'source' || source.scope !== star.scope || !input.span || seen.has(source.id) ||
        source.span.start !== input.span.start || source.span.end !== input.span.end) break
      const key = sourceKey(source.scope, source.span)
      const local = source.definitionId === undefined ? locals.get(key) : source
      const unnamed = facts.provider === 'bigquery' && source.local && source.usage === 'read' && !source.name
      const definition = unnamed ? anonymous.get(key) : local?.definitionId === undefined ? undefined : nodes.get(local.definitionId)
      if (locals.has(key) && (!local || source.path) || unnamed && (!definition || local || inputs.length !== 1)) break
      if (unnamed) unaliased = true
      if (definition?.kind === 'scope') {
        const origin = complete.get(definition.id)?.[input.ordinal - 1]
        if (!origin || value(origin) !== input.name) break
        // Use declaration outputs by ordinal, never the preview string or a same-named source.
        const type = projectedType(facts.provider, typeOf(origin))
        if (type && origin.ordinal === input.ordinal) inputTypes.push(type)
        contributors.set(origin.id, 'syntax')
        // A wildcard's syntax vertex can differ from the shared FROM read in ScriptDom.
        // Keep the alias navigable alongside the defining column, as for explicit reads.
        if (local && definition.declaration) {
          contributors.set(local.id, 'syntax')
          paths.push({ origin: [definition.declaration, input.name], relation: local.id, qualifier: value(source), output: origin.id })
        }
      } else {
        // A shape-only CTE read is a single token. A derived source spans its entire
        // body, so linking it would trace every expression to every destination.
        if (source.local && input.sourceKind !== 'cte') break
        if (source.path) {
          // sourceIndex is relative to the selected inputs, while ordinal is the original
          // one-based position in this projection, before EXCEPT or USING reordered it.
          const path = JSON.stringify(source.path)
          const projection = indexedProjections.get(path)
          if (path !== JSON.stringify(input.path) || projection?.columns[input.ordinal - 1] !== input.name) break
          const type = projection.dataTypes?.[input.ordinal - 1]
          if (type && validProjectionType(facts.provider, type)) inputTypes.push(type)
        }
        // ScriptDom emits separate physical lookup and syntax IDs. Reuse the syntax
        // vertex for traversal so a click on FROM sees both explicit and star outputs.
        const read = reads.get(key)
        if (source.path && reads.has(key) && !sameSqlRead(read, source)) break
        contributors.set(source.path && read ? read.id : source.id, source.path ? 'index' : 'syntax')
        if (source.path) paths.push({ origin: [...source.path, input.name], relation: source.id, qualifier: value(source) })
      }
      seen.add(source.id)
    }
    // A USING column can have multiple contributors. Do not imply a unique source when one is missing.
    if (contributors.size && seen.size === inputs.length) {
      for (const [from, evidence] of contributors) link(from, node.id, 'contributes', evidence)
      if (inputTypes.length === inputs.length && inputTypes.every(t => identicalType(t, inputTypes[0]))) {
        types.set(node.id, inputTypes[0])
        columns.add(node.id)
      }
      if (paths.length === inputs.length || unaliased) {
        node.form = 'column'
        expandedNodes.get(node)!.sources = paths
      }
    }
    if (edges.length > edgeLimit) return facts
  }
  const changes = new Map<number, QueryHintConversion[]>()
  let text: string | undefined
  let literalBudget = 0
  const record = (node: Output, from: QueryHintDataType, to: QueryHintDataType, context: 'write' | 'set', combined = false) => {
    const literal = !combined && facts.provider === 'bigquery' && literals.get(node.id)
    const change = wildcardConversion(facts.provider, from, to, context,
      !combined && (node.form === 'column' || columns.has(node.id)), !!literal)
    if (!change) return
    if (literal && readText) {
      text ??= readText()
      literalBudget += literal.end - literal.start
      if (literalBudget > text.length) return
      append(changes, node.id, replacementLiteral(change, text.slice(literal.start, literal.end)))
    } else append(changes, node.id, change)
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
          const label = value(slot)
          const name = label && queryHintNameKey(label)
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
    const indexed = named ? indexedNames : indexedPositions
    for (const [from, to] of route)
      link(from, to, named ? 'branchByName' : 'branch', indexed.has(from) || indexed.has(to) ? 'index' : 'syntax')
    // Only after all arms have matched. Do not reuse branch one's width for a combined write.
    const other = new Map<number, Output>()
    if (arms.length === 2) {
      const second = complete.get(arms[1].id)!
      route.forEach(([, to], i) => other.set(to, second[i]))
    }
    const sourceType = (node: Output) => types.get(node.id) ??
      (node.form === 'column' || node.form === 'cast' && node.type && 'value' in node.type && node.type.evidence === 'syntax'
        ? projectedType(facts.provider, typeOf(node)) : undefined)
    if (arms.length <= 2) first.forEach((slot, i) => {
      const left = sourceType(slot)
      if (!left) return
      let result = left
      if (arms.length === 2) {
        const slot2 = other.get(slot.id)
        const right = slot2 && sourceType(slot2)
        if (!slot2 || !right) return
        const merged = wildcardSetType(facts.provider, left, right, literals.has(slot.id), literals.has(slot2.id))
        if (!merged) return
        record(slot, left, merged, 'set')
        record(slot2, right, merged, 'set')
        result = merged
      }
      const target = destination && typeOf(destination[i])
      if (target) record(slot, result, target, 'write', arms.length > 1)
    })
    destination?.forEach((target, i) => {
      const indexedTarget = target.implicit && target.name && 'value' in target.name && target.name.evidence === 'index'
      link(first[i].id, target.id, 'assigns', indexedTarget || indexedPositions.has(first[i].id) ? 'index' : 'syntax')
    })
    if (edges.length > edgeLimit) return facts
  }
  if (edges.length > edgeLimit) return facts
  const items = facts.items.flatMap(item => replacements.get(item.id) ?? [item]).map(item => {
    const evidence = changes.get(item.id)
    if (item.kind !== 'output' || !evidence) return item
    // Explicit outputs opposite a wildcard can also be converted. Keep the shared input immutable.
    const output = nodes.get(item.id) === item ? { ...item } : item
    conversions.set(output, evidence)
    return output
  })
  return { ...facts, items, edges }
}
