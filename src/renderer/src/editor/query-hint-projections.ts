import { queryHintLimits, type QueryHintGraph, type QueryHintItem, type QueryHintDataType } from '../../../shared/query-hints/facts'
import { showsHint, type HintView } from '../../../shared/query-hints/visibility'
import { hintPrefix, type HintOverrides } from '../../../shared/settings/query-hints'
import type { OutputOverlay } from './query-hint-output-schema'

type Scope = Extract<QueryHintItem, { kind: 'scope' }>
type Output = Extract<QueryHintItem, { kind: 'output' }>
type ProjectionId = 'outputType' | 'nullability' | 'ordinal'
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
  syntax: 'SQL syntax', index: 'Indexed column', inferred: 'Inferred from expression',
  described: 'SQL Server result description', estimated: 'BigQuery estimate', observed: 'Execution result'
} as const

function short(value: string, max: number) {
  if (value.length <= max) return value
  const count = max - 1
  return value.slice(0, /[\uD800-\uDBFF]/.test(value[count - 1]) ? count - 1 : count) + '…'
}

function formatType(type: QueryHintDataType, prefs: HintOverrides) {
  const casing = prefs['textEditor.queryHints.outputType.casing']
  const base = casing === 'upper' ? type.base.toUpperCase() : casing === 'lower' ? type.base.toLowerCase() : type.base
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

function eligibleOutput(item: Output, settings: HintOverrides, verified: boolean) {
  switch (item.form) {
    case 'column': return settings['textEditor.queryHints.outputType.direct']
    case 'literal': return settings['textEditor.queryHints.outputType.literals']
    case 'cast': return settings['textEditor.queryHints.outputType.casts']
    case 'local': return true
    case 'expression': return settings['textEditor.queryHints.outputType.computed'] ?? verified
    default: return false
  }
}

/** Keep selection intersection checks logarithmic even on large multi-cursor edits. */
function selectionState(selections: readonly Span[]) {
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

function activeScope(scopes: Scope[], caret: number, length: number) {
  let current: Scope | undefined
  for (const scope of scopes) {
    const { start, end } = scope.span
    if (start <= caret && (caret < end || caret === end && end === length)
      && (!current || end - start <= current.span.end - current.span.start)) current = scope
  }
  return current?.id
}

/** Take only validated facts for this exact snapshot. Filters never add another family's text to a label or tooltip. */
export function projectionLabels(graph: QueryHintGraph, context: ProjectionContext): ProjectionLabel[] {
  const { settings, view, text, caret } = context
  const labels: ProjectionLabel[] = []
  const limit = Math.min(queryHintLimits.items, settings['textEditor.queryHints.maxItems'] ?? queryHintLimits.items)
  if (graph.provider !== view.provider || graph.items.length > limit || !settings['textEditor.queryHints.enabled'] || view.muted) return labels
  const byId = new Map(graph.items.map(item => [item.id, item]))
  const scopes = graph.items.filter(node => node.kind === 'scope')
  // Validated owners precede their children. Resolve once for the snapshot, including offscreen scopes.
  const roots = new Map<number, number>()
  for (const scope of scopes) {
    const root = scope.parent === undefined ? scope.id : roots.get(scope.parent)
    if (root !== undefined) roots.set(scope.id, root)
  }
  const current = activeScope(scopes, caret, text.length)
  const selection = selectionState(context.selections)
  const compact = settings['textEditor.queryHints.appearance.compactNames']
  const detailed = (id: ProjectionId) => settings[`${hintPrefix}.${id}.detail`] === 'detailed'
  const accept = (id: ProjectionId, item: Output | Extract<QueryHintItem, { kind: 'ordinal' }>, smart: boolean, span: Span) =>
    showsHint(settings, id, view, { smart, current: item.scope === current, hasSelection: selection.hasSelection, selected: selection.selected(span) })
  const add = (id: ProjectionId, span: Span, label: string, evidence: string, scope: number) => {
    const statementScope = roots.get(scope)
    if (statementScope === undefined) return
    labels.push({ id, span, anchor: span.end, label, evidence, statementScope,
      ...id !== 'ordinal' && { projection: scope }, priority: settings[`${hintPrefix}.${id}.priority`] ?? 50 })
  }
  for (const item of graph.items) {
    if (item.kind === 'ordinal') {
      if (!settings[`${hintPrefix}.ordinal.${item.clause}`] || !accept('ordinal', item, true, item.span)) continue
      const output = byId.get(item.output)
      if (output?.kind !== 'output' || output.ordinal === undefined || output.scope !== item.scope) continue
      const name = output.name && 'value' in output.name ? output.name.value : undefined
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
    const smart = item.form !== 'column' || item.aliasEnd !== undefined || item.aliasStart !== undefined ||
      caret >= span.start && caret <= span.end
    const local = settings['textEditor.queryHints.localInference']
    const reported = context.overlay?.get(item.id)
    const type = reported?.type ?? item.type
    if (type && 'value' in type && (local || type.evidence !== 'inferred') && eligibleOutput(item, settings, !!reported?.type)
      && accept('outputType', item, smart, span)) {
      const label = formatType(type.value, settings)
      const changed = reported?.typeConflict && (local || !item.type || !('value' in item.type) || item.type.evidence !== 'inferred')
      const evidence = source[type.evidence] + (changed ? ' · Replaces a conflicting local type' : '')
      add('outputType', span, detailed('outputType') ? `Type ${label}` : label, evidence, item.scope)
    }
    const nullable = reported?.nullable ?? item.nullable
    if (!nullable || !('value' in nullable) || !local && nullable.evidence === 'inferred') continue
    const states = settings['textEditor.queryHints.nullability.states']
    if (states !== 'both' && !nullable.value) continue
    if (!accept('nullability', item, nullable.evidence !== 'index' || smart, span)) continue
    const words = nullable.value ? nullable.evidence === 'described' ? 'may be null' : 'nullable' : 'not null'
    const symbol = nullable.value ? '?' : '!'
    const label = settings['textEditor.queryHints.nullability.style'] === 'symbol' ? symbol : words
    const changed = reported?.nullabilityConflict && (local || !item.nullable || !('value' in item.nullable) || item.nullable.evidence !== 'inferred')
    const evidence = source[nullable.evidence] + (changed ? ' · Replaces a conflicting local nullability' : '')
    add('nullability', span, detailed('nullability') ? `${label} · ${source[nullable.evidence]}` : label,
      `${words} · ${evidence}`, item.scope)
  }
  if (labels.length > limit) {
    labels.sort((a, b) => b.priority - a.priority)
    labels.length = limit
    labels.sort((a, b) => a.anchor - b.anchor)
  }
  return labels
}
