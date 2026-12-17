import type { CodiconId } from '../../../shared/icons'
import { queryHintLimits, type QueryHintGraph, type QueryHintItem } from '../../../shared/query-hints/facts'
import { showsHint } from '../../../shared/query-hints/visibility'
import { hintPrefix, type ActiveHintId } from '../../../shared/settings/query-hints'
import { quickInputLimits } from '../quickinput/QuickInputService'
import { hintEvidenceLimit } from './query-hint-layout'
import { quoteHintName } from './query-hint-lineage'
import { activeScope, selectionState, short, type ProjectionContext } from './query-hint-projections'

type Scope = Extract<QueryHintItem, { kind: 'scope' }>
type Source = Extract<QueryHintItem, { kind: 'source' }>
type Output = Extract<QueryHintItem, { kind: 'output' }>
type ObjectId = 'objectKind' | 'objectColumns' | 'objectIndexes' | 'objectPeek'
type InspectionId = Extract<ActiveHintId, `cte${string}` | `temp${string}` | ObjectId>
export type InspectionAction =
  | { kind: 'peek', source: Source }
  | { kind: 'schema', name: string, columns: readonly Output[], types: boolean, inferred: boolean }
  | { kind: 'references', name: string, sources: readonly Source[] }

export interface InspectionLabel {
  readonly id: InspectionId
  readonly anchor: number
  readonly label: string
  readonly evidence: string
  readonly priority: number
  readonly action?: InspectionAction
  readonly icon?: CodiconId
}

function group<T>(map: Map<number, T[]>, id: number, value: T) {
  let list = map.get(id)
  if (!list) map.set(id, list = [])
  list.push(value)
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : noun === 'index' ? 'es' : 's'}`
const objectIds: readonly ObjectId[] = ['objectKind', 'objectColumns', 'objectIndexes', 'objectPeek']

/** Explain omissions without including SQL, identifiers or provider errors in the message. */
export const inspectionReason: Record<QueryHintGraph['reasons'][number], string> = {
  ambiguous: 'Some hints are hidden because a name has more than one possible match.',
  unresolved: 'Some hints are hidden because the editor could not resolve every reference.',
  unsupported: 'Some parts of this SQL do not support hints.',
  incompleteMetadata: 'The object index lacks some of the details needed for these hints.',
  unknownWidth: 'The initial analysis could not determine every wildcard’s column count.',
  budget: 'Some hints are hidden because the query exceeded an analysis limit.'
}

/** These rows never cause a lookup. Every count needs a positive completeness proof for that
 * declaration or object, even when some other parts of the analysis are complete. */
export function inspectionLabels(graph: QueryHintGraph, context: ProjectionContext): InspectionLabel[] {
  const { settings, view, caret, selections } = context
  const labels: InspectionLabel[] = []
  const limit = Math.min(queryHintLimits.items, settings['textEditor.queryHints.maxItems'] ?? queryHintLimits.items)
  if (graph.provider !== view.provider || graph.items.length > limit || !settings['textEditor.queryHints.enabled'] || view.muted) return labels
  const roots = new Map<number, Scope>()
  const declarations: Scope[] = [], objects: Source[] = []
  const uses = new Map<number, Source[]>(), outputs = new Map<number, Output[]>()
  const paths = new Map<string, string>()
  for (const item of graph.items) {
    if (item.kind === 'scope') {
      roots.set(item.id, item.parent === undefined ? item : roots.get(item.parent) ?? item)
      if (item.referencesComplete || item.columnsComplete) declarations.push(item)
    } else if (item.kind === 'output') group(outputs, item.scope, item)
    else if (item.kind === 'source') {
      if (item.definitionId !== undefined && item.usage) group(uses, item.definitionId, item)
      if (item.object) {
        objects.push(item)
        const { path } = item.object
        const key = JSON.stringify(path)
        paths.set(path[2], !paths.has(path[2]) || paths.get(path[2]) === key ? key : '')
      }
    }
  }
  if (!objects.length && !declarations.length) return labels
  const current = activeScope(graph.items.filter((item): item is Scope => item.kind === 'scope' && item.parent === undefined), caret)
  const selection = selectionState(selections)
  const compact = settings['textEditor.queryHints.appearance.compactNames']
  const full = settings['textEditor.queryHints.appearance.statementDensity'] === 'full'
  const detailed = (id: InspectionId) => settings[`${hintPrefix}.${id}.detail`] === 'detailed'
  const accepts = (id: InspectionId, span: Scope['span'], scope: number, inspecting = false) => {
    const active = roots.get(scope)?.id === current
    return showsHint(settings, id, view, {
      current: active, smart: active || inspecting, hasSelection: selection.hasSelection, selected: selection.selected(span)
    })
  }
  const add = (id: InspectionId, anchor: number, label: string, evidence: string, action?: InspectionAction) => {
    const icon = !action || !settings['textEditor.queryHints.appearance.icons'] ? undefined :
      action.kind === 'peek' ? 'eye' : action.kind === 'schema' ? 'list-ordered' : 'references'
    labels.push({ id, anchor, label: short(label, quickInputLimits.label), evidence: short(evidence, hintEvidenceLimit),
      priority: settings[`${hintPrefix}.${id}.priority`] ?? 50, action, icon })
  }
  const byStart = (a: Source, b: Source) => a.span.start - b.span.start
  for (const definition of declarations) {
    if (!definition.identifier || !definition.declaration) continue
    const { id, declaration: name, identifier, declarationKind: kind } = definition
    const cte = kind === 'cte'
    const title = cte ? 'CTE' : kind === 'tableVariable' ? 'Table variable' : 'Temporary table'
    const refs = (uses.get(id) ?? []).sort(byStart)
    const inspecting = refs.some(r => r.span.start <= caret && caret <= r.span.end && roots.get(r.scope)?.id === current)
    const columns = outputs.get(id) ?? []
    const names = columns.slice(0, 6).map(col => col.name && 'value' in col.name ? col.name.value : '?')
    const preview = names.join(', ') + (columns.length > names.length ? '…' : '')
    const reads = refs.filter(r => r.usage === 'read'), writes = refs.filter(r => r.usage === 'write')
    const readStatements = new Set(reads.map(r => roots.get(r.scope))).size
    const writeStatements = new Set(writes.map(r => roots.get(r.scope))).size
    const ids = cte ? ['cteColumns', 'cteReferences', 'cteSchema'] as const :
      ['tempColumns', 'tempReads', 'tempWrites', 'tempSchema'] as const
    for (const family of ids) {
      const sites = [{ span: identifier, scope: id }]
      if (family !== 'cteColumns' && family !== 'cteReferences' && family !== 'cteSchema') {
        if (kind === 'tableVariable' && !settings[`${hintPrefix}.${family}.tableVariables`]) continue
        if (!settings[`${hintPrefix}.${family}.atDeclaration`]) sites.length = 0
        if (settings[`${hintPrefix}.${family}.atUses`]) sites.push(...refs)
      }
      for (const { span, scope } of sites) {
        if (!accepts(family, span, scope, scope === id && inspecting)) continue
        const named = short(name, compact ? 48 : 256)
        const prefix = detailed(family) || full ? `${title} ${named} · ` : `${named} · `
        const evidence = `${title} ${short(name, 96)} · Script analysis`
        if (family === 'cteColumns' || family === 'tempColumns') {
          if (!definition.columnsComplete || !columns.length) continue
          const detail = settings[`${hintPrefix}.${family}.countDetail`]
          add(family, span.start, prefix + count(columns.length, 'column'), detail ? `${evidence} · ${preview}` : evidence)
        } else if (family === 'cteSchema' || family === 'tempSchema') {
          if (!definition.columnsComplete || !columns.length) continue
          add(family, span.start, prefix + 'View schema', evidence, {
            kind: 'schema', name, columns, types: !!settings[`${hintPrefix}.${family}.typeDetail`],
            inferred: !!settings['textEditor.queryHints.localInference']
          })
        } else {
          const sources = family === 'cteReferences' ? refs : family === 'tempReads' ? reads : writes
          if (!definition.referencesComplete) continue
          const noun = family === 'cteReferences' ? 'reference' : family === 'tempReads' ? 'read' : 'write'
          const statements = family !== 'cteReferences' && settings[`${hintPrefix}.${family}.countBy`] === 'statement'
          const n = statements ? family === 'tempReads' ? readStatements : writeStatements : sources.length
          const list = family !== 'cteReferences' || settings['textEditor.queryHints.cteReferences.list']
          add(family, span.start, prefix + count(n, statements ? noun + ' statement' : noun), evidence,
            list && sources.length ? { kind: 'references', name, sources } : undefined)
        }
      }
    }
  }
  const seen = new Set<string>()
  for (const source of objects.sort(byStart)) {
    const object = source.object!
    const { kind, path, alias, columns, indexes } = object
    const root = roots.get(source.scope)
    if (!root) continue
    const qualified = path.map(quoteHintName).join('.')
    const key = JSON.stringify([root.id, kind, path])
    const anchor = settings['textEditor.queryHints.appearance.objectSite'] === 'source' ? source.span.start : root.span.start
    for (const family of objectIds) {
      if (!accepts(family, source.span, source.scope)) continue
      if (kind === 'table' ? !settings[`${hintPrefix}.${family}.tables`] : kind === 'view' ?
        !settings[`${hintPrefix}.${family}.views`] : family === 'objectIndexes' || !settings[`${hintPrefix}.${family}.routines`]) continue
      if (family === 'objectColumns' && columns === undefined || family === 'objectIndexes' && indexes === undefined) continue
      if (settings[`${hintPrefix}.${family}.firstOnly`]) {
        if (seen.has(family + key)) continue
        seen.add(family + key)
      }
      const qualification = settings[`${hintPrefix}.${family}.qualification`]
      const base = qualification === 'full' || !paths.get(path[2]) ? qualified : quoteHintName(path[2])
      const name = qualification === 'alias' && alias ? `${base} AS ${quoteHintName(alias)}` : base
      const label = short(name, compact && qualification !== 'full' ? 64 : 360)
      const evidence = `Object index · ${qualified}`
      const long = detailed(family) || full
      if (family === 'objectPeek') add(family, anchor, `${long ? 'Peek at' : 'Peek'} ${label}`, evidence, { kind: 'peek', source })
      else if (family === 'objectKind') add(family, anchor, `${label} · ${long ? 'Object kind · ' : ''}${kind}`, evidence)
      else {
        const indexesOnly = family === 'objectIndexes'
        const n = indexesOnly ? indexes : columns
        if (n === undefined) continue
        const description = indexesOnly ? 'Physical indexes' : graph.provider === 'bigquery' ? 'Top-level fields' : 'Catalog columns, including hidden columns'
        const detail = settings[`${hintPrefix}.${family}.countDetail`]
        add(family, anchor, `${label} · ${long ? 'Indexed metadata · ' : ''}${count(n, indexesOnly ? 'index' : 'column')}`,
          detail ? `${description} · ${evidence}` : evidence)
      }
    }
  }
  return labels
}
