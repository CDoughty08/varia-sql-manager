import { queryHintLimits, type QueryHintGraph, type QueryHintItem, type QueryHintDataType } from '../../../shared/query-hints/facts'
import { showsHint, type HintView } from '../../../shared/query-hints/visibility'
import { hintPrefix, type HintOverrides } from '../../../shared/settings/query-hints'
import type { OutputOverlay } from './query-hint-output-schema'
import { mappingLabels } from './query-hint-mappings'
import { mappedConversions, wildcardDetails } from './query-hint-wildcard-mappings'
import { lineageLabels } from './query-hint-lineage'
import { conversionLabels } from './query-hint-conversions'
import { hintEvidenceLimit } from './query-hint-layout'
import { reviewLabel } from './query-hint-relationships'

type Scope = Extract<QueryHintItem, { kind: 'scope' }>
type Output = Extract<QueryHintItem, { kind: 'output' }>
type ProjectionId = 'outputType' | 'nullability' | 'ordinal' | 'insertTarget' | 'setMapping' | 'lineage' | 'argument' | 'relationship' | 'partialKey' | 'implicitConversion' | 'narrowing'
type Span = { start: number, end: number }
export interface ProjectionContext {
  readonly text: string
  readonly caret: number
  readonly selections: readonly Span[]
  readonly settings: HintOverrides
  readonly view: HintView
  readonly overlay?: OutputOverlay
}
export interface ProjectionLabel {
  readonly id: ProjectionId
  readonly span: Span
  readonly anchor: number
  readonly projection?: number
  readonly statementScope?: number
  readonly label: string
  readonly evidence: string
  readonly priority: number
}

const source = {
  parameter: 'BigQuery parameter type',
  syntax: 'SQL syntax', index: 'Indexed column', inferred: 'Inferred from expression',
  described: 'SQL Server result description', estimated: 'BigQuery estimate', observed: 'Execution result'
} as const

export function short(value: string, max: number) {
  if (value.length <= max) return value
  const count = max - 1
  return value.slice(0, /[\uD800-\uDBFF]/.test(value[count - 1]) ? count - 1 : count) + '…'
}

// The adapter sends only container kinds and canonical scalar types. Hide complete
// levels together, retaining delimiters for the visible levels.
function nestedType(base: string, limit: number) {
  if (!base.startsWith('ARRAY<') && !base.startsWith('STRUCT<')) return base
  const outer = base.slice(0, base.indexOf('<'))
  if (limit === 0 || base.length > 192) return outer
  let depth = 0, result = ''
  for (const char of base) {
    if (char === '<' && ++depth > 8) return outer
    if (depth <= limit) result += char
    if (char === '>' && --depth < 0) return outer
  }
  return depth === 0 ? result : outer
}

function formatType(type: QueryHintDataType, prefs: HintOverrides, provider: QueryHintGraph['provider']) {
  const casing = prefs['textEditor.queryHints.outputType.casing']
  const name = provider === 'bigquery' ? nestedType(type.base, prefs['textEditor.queryHints.outputType.depth'] ?? 2) : type.base
  const base = casing === 'upper' ? name.toUpperCase() : casing === 'lower' ? name.toLowerCase() : name
  const full = prefs['textEditor.queryHints.appearance.inlineDensity'] === 'full'
  const facets: (number | string)[] = []
  if (type.capacity && prefs['textEditor.queryHints.outputType.length']) {
    facets.push(type.capacity.size === 'max' && casing === 'upper' ? 'MAX' : type.capacity.size)
  } else if (prefs['textEditor.queryHints.outputType.numericFacets']) {
    if (type.precision !== undefined) facets.push(type.precision)
    if (type.scale !== undefined) facets.push(type.scale)
  }
  return short(base, 256) + (facets.length ? '(' + facets.join(full ? ', ' : ',') + ')' : '')
}

function eligibleOutput(item: Output, settings: HintOverrides) {
  switch (item.form) {
    case 'column': return settings['textEditor.queryHints.outputType.direct']
    case 'literal': return settings['textEditor.queryHints.outputType.literals']
    case 'cast': return settings['textEditor.queryHints.outputType.casts']
    case 'local': return true
    case 'expression':
      if (item.computation === 'aggregate') return settings['textEditor.queryHints.outputType.aggregates']
      if (item.computation === 'window') return settings['textEditor.queryHints.outputType.windows']
      return settings['textEditor.queryHints.outputType.computed']
    default: return false
  }
}

/** Keep selection intersection checks logarithmic even on large multi-cursor edits. */
export function selectionState(selections: readonly Span[]) {
  const ranges: Span[] = []
  for (const { start, end } of selections.filter(s => s.start < s.end).sort((a, b) => a.start - b.start)) {
    const previous = ranges.at(-1)
    if (previous && start <= previous.end) previous.end = Math.max(end, previous.end)
    else ranges.push({ start, end })
  }
  return {
    hasSelection: ranges.length > 0,
    selected({ start, end }: Span) {
      let low = 0, high = ranges.length
      while (low < high) {
        const mid = (low + high) >>> 1
        if (ranges[mid].end <= start) low = mid + 1
        else high = mid
      }
      return low < ranges.length && ranges[low].start < end
    }
  }
}

export function activeScope(scopes: Scope[], caret: number) {
  let current: Scope | undefined, boundary: Scope | undefined
  for (const scope of scopes) {
    if (scope.parent !== undefined) continue
    const { start, end } = scope.span
    if (start <= caret && caret < end && (!current || end - start <= current.span.end - current.span.start)) current = scope
    if (caret === end && (!boundary || start > boundary.span.start)) boundary = scope
  }
  // At the end of a line the caret is just outside the preceding span. A following
  // statement starting at that exact offset still takes precedence.
  return (current ?? boundary)?.id
}

/** Take only validated facts for this exact snapshot. Filters never add another family's text to a label or tooltip. */
export function projectionLabels(graph: QueryHintGraph, context: ProjectionContext): ProjectionLabel[] {
  const { settings, view, text, caret } = context
  const labels: ProjectionLabel[] = []
  const limit = Math.min(queryHintLimits.items, settings['textEditor.queryHints.maxItems'] ?? queryHintLimits.items)
  if (graph.provider !== view.provider || graph.items.length > limit || !settings['textEditor.queryHints.enabled'] || view.muted) return labels
  const byId = new Map(graph.items.map(item => [item.id, item]))
  const roots = new Map<number, number>()
  const scopes = graph.items.filter((node): node is Scope => node.kind === 'scope')
  // Owners precede children. Build these links before sorting the scopes for CTE visibility.
  for (const node of scopes) {
    const root = node.parent === undefined ? node.id : roots.get(node.parent)
    if (root !== undefined) roots.set(node.id, root)
  }
  const current = activeScope(scopes, caret)
  const hiddenTypes = new Set<number>()
  if (!settings['textEditor.queryHints.outputType.ctes'] && scopes.some(node => node.declarationKind === 'cte')) {
    // A declaration spans the whole CTE. Later set arms can be siblings of its first arm,
    // so a parent walk alone would miss them and any subqueries beneath them.
    scopes.sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end)
    let end = -1
    for (const scope of scopes) {
      if (scope.declarationKind === 'cte') end = Math.max(end, scope.span.end)
      if (scope.span.end <= end) hiddenTypes.add(scope.id)
    }
  }

  const mappings = mappingLabels(graph, byId, settings)
  const lineage = lineageLabels(graph, byId, settings)
  const selection = selectionState(context.selections)
  const compact = settings['textEditor.queryHints.appearance.compactNames']
  // Write and set conversions are validated against the exact output site. Do not align an
  // operand before its alias or guess which synthetic output owns a shared wildcard span.
  const site = ({ scope, span }: Pick<Output, 'scope' | 'span'>) => `${scope}/${span.start}/${span.end}`
  const trailing = new Map<string, number | undefined>()
  if (graph.items.some(item => item.kind === 'conversion' && (item.conversion.context === 'write' || item.conversion.context === 'set'))) {
    for (const item of graph.items) {
      if (item.kind !== 'output') continue
      const key = site(item)
      trailing.set(key, item.aliasEnd === undefined && !trailing.has(key) ? item.scope : undefined)
    }
  }
  const combinedScopes = new Set<number>()
  for (const edge of graph.edges) {
    if (edge.kind !== 'branch' && edge.kind !== 'branchByName') continue
    const output = byId.get(edge.to)
    if (output?.kind === 'output') combinedScopes.add(output.scope)
  }
  const detailed = (id: ProjectionId) => settings[`${hintPrefix}.${id}.detail`] === 'detailed'
  const accept = (id: ProjectionId, item: { scope: number }, smart: boolean, span: Span) =>
    roots.has(item.scope) && showsHint(settings, id, view, { smart, current: roots.get(item.scope) === current,
      hasSelection: selection.hasSelection, selected: selection.selected(span) })
  const add = (id: ProjectionId, span: Span, label: string, evidence: string, scope?: number) => {
    const statementScope = scope === undefined ? undefined : roots.get(scope)
    labels.push({ id, span, anchor: span.end, label, evidence, priority: settings[`${hintPrefix}.${id}.priority`] ?? 50,
      ...(statementScope !== undefined && { statementScope, ...(id !== 'ordinal' && { projection: scope }) }) })
  }
  for (const item of graph.items) {
    if (item.kind === 'conversion') {
      const entries = conversionLabels(item.conversion, graph.provider, settings,
        (id, smart) => accept(id, item, smart, item.span))
      const prefix = item.conversion.context === 'write' && combinedScopes.has(item.scope) ? 'Combined set result · ' : ''
      const scope = item.conversion.context === 'write' || item.conversion.context === 'set' ? trailing.get(site(item)) : undefined
      for (const entry of entries) add(entry.id, item.span, entry.label, prefix + entry.evidence, scope)
      continue
    }
    if (item.kind === 'argument' || item.kind === 'relationship' || item.kind === 'partialKey') {
      const review = reviewLabel(item, graph.provider, settings)
      if (review && accept(item.kind, item, review.smart, item.span))
        add(item.kind, item.span, short(review.label, compact ? 96 : 384), review.evidence)
      continue
    }
    if (item.kind === 'ordinal') {
      if (!settings[`${hintPrefix}.ordinal.${item.clause}`] || !accept('ordinal', item, true, item.span)) continue
      const output = byId.get(item.output)
      if (output?.kind !== 'output' || output.ordinal === undefined || output.scope !== item.scope) continue
      const local = item.name ?? output.name
      const name = local && 'value' in local ? local.value : undefined
      const expression = settings['textEditor.queryHints.ordinal.expression'] === 'expression'
      // Don't duplicate a long expression when multiple ORDER BY sites refer to the same output.
      const sourceText = () => short(text.slice(output.span.start, Math.min(output.span.end, output.span.start + 257)),
        expression ? settings['textEditor.queryHints.ordinal.maxLength'] ?? 48 : 48)
      const target = expression || !name ? sourceText() : short(name, compact ? 48 : 256)
      if (!target || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(target)) continue
      const clause = item.clause === 'orderBy' ? 'ORDER BY' : 'GROUP BY'
      add('ordinal', item.span, detailed('ordinal') ? `${clause} ${output.ordinal} → ${target}` : target,
        `Output column ${output.ordinal} · ${clause}`, item.scope)
      continue
    }
    if (item.kind !== 'output') continue
    const span = { start: item.aliasStart ?? item.span.start, end: item.aliasEnd ?? item.span.end }
    // Keep room for the arrow and its destination, even with a long wildcard column name.
    const limit = compact ? 64 : 384
    const wildcard = wildcardDetails(item)
    const input = wildcard && item.name && 'value' in item.name ? item.name.value : undefined
    const prefixed = (label: string) => {
      if (!input) return short(label, limit)
      const name = short(input, Math.max(limit / 2, limit - label.length - 1))
      return short(name + ' ' + label, limit)
    }
    if (settings['textEditor.queryHints.localInference']) {
      for (const change of mappedConversions(item) ?? []) {
        const prefix = change.context === 'write' && combinedScopes.has(item.scope) ? 'Combined set result · ' : ''
        const column = input ? '#' + item.ordinal + ' ' + short(input, compact ? 24 : 96) + ' · ' : ''
        // Keep the full star for mapping and trace. Only conversions follow the replaced operand.
        const operand = wildcard?.replacementSpan ?? item.span
        for (const entry of conversionLabels(change, graph.provider, settings,
          (id, smart) => accept(id, item, smart, wildcard?.starPrefix ?? operand))) {
          add(entry.id, operand, short(column + entry.label, compact ? 96 : 384),
            short(column + prefix + entry.evidence, hintEvidenceLimit), input ? item.scope : undefined)
        }
      }
    }
    if (accept('lineage', item, true, span)) {
      const source = lineage(item)
      if (source && accept('lineage', item, source.smart, span)) {
        add('lineage', span, prefixed(source.label), short(source.evidence, hintEvidenceLimit), item.scope)
      }
    }
    // Let qualification yield to the destination column before the combined label is shortened.
    const available = input ? limit - Math.min(input.length, limit / 2) - 1 : limit
    for (const mapping of mappings(item, available)) {
      if (!mapping || !accept(mapping.id, item, mapping.smart, span)) continue
      const facet = mapping.type
      const typeLabel = facet && 'value' in facet && (facet.evidence !== 'inferred' || settings['textEditor.queryHints.localInference'])
        ? formatType(facet.value, settings, graph.provider) : undefined
      const type = typeLabel ? (mapping.id === 'setMapping' ? ' · result ' : ' · ') + typeLabel : ''
      add(mapping.id, span, prefixed(mapping.label + type), short(mapping.evidence + type, hintEvidenceLimit), item.scope)
    }
    const smart = item.form !== 'column' || item.aliasEnd !== undefined || item.aliasStart !== undefined ||
      caret >= span.start && caret <= span.end
    const local = settings['textEditor.queryHints.localInference']
    const reported = context.overlay?.get(item.id)
    const type = reported?.type ?? item.type
    if (!hiddenTypes.has(item.scope) && type && 'value' in type && (local || type.evidence !== 'inferred') && eligibleOutput(item, settings)
      && accept('outputType', item, smart, span)) {
      const label = formatType(type.value, settings, graph.provider)
      const changed = reported?.typeConflict && (local || !item.type || !('value' in item.type) || item.type.evidence !== 'inferred')
      const description = item.form === 'expression' && type.evidence === 'index' ? 'Indexed metadata' : source[type.evidence]
      const evidence = description + (changed ? ' · Replaces a conflicting local type' : '')
      add('outputType', span, detailed('outputType') ? `Type ${label}` : label, evidence, item.scope)
    }
    const nullable = reported?.nullable ?? item.nullable
    if (!nullable || !('value' in nullable) || !local && nullable.evidence === 'inferred') continue
    const states = settings['textEditor.queryHints.nullability.states']
    const extended = local && item.nullExtended && nullable.value
    if (states === 'changed' ? !extended : states !== 'both' && !nullable.value) continue
    if (!accept('nullability', item, nullable.evidence !== 'index' || smart, span)) continue
    const words = nullable.value ? nullable.evidence === 'described' ? 'may be null' : 'nullable' : 'not null'
    const symbol = nullable.value ? '?' : '!'
    const origin = extended && settings['textEditor.queryHints.nullability.origin'] ? ' · source not null' : ''
    const label = (settings['textEditor.queryHints.nullability.style'] === 'symbol' ? symbol : words) + origin
    const changed = reported?.nullabilityConflict && (local || !item.nullable || !('value' in item.nullable) || item.nullable.evidence !== 'inferred')
    const evidence = source[nullable.evidence] + (changed ? ' · Replaces a conflicting local nullability' : '')
    add('nullability', span, detailed('nullability') ? `${label} · ${source[nullable.evidence]}` : label,
      `${words}${origin} · ${evidence}`, item.scope)
  }
  return labels
}
