import type { QueryHintGraph, QueryHintItem } from '../../../shared/query-hints/facts'
import type { HintOverrides } from '../../../shared/settings/query-hints'

type Output = Extract<QueryHintItem, { kind: 'output' }>
type Target = Extract<QueryHintItem, { kind: 'target' }>
type Scope = Extract<QueryHintItem, { kind: 'scope' }>
type Mapping = { id: 'insertTarget' | 'setMapping', label: string, evidence: string, smart: boolean, type?: Output['type'] }
type SetLink = { first: Output, operation: NonNullable<Scope['setOperator']>, different: boolean, named: boolean }
const nameOf = (item: Output | Target) => item.name && 'value' in item.name ? item.name.value : undefined

/** Follow verified positional and name-based edges. A later branch can feed an INSERT through its first branch,
 * but neither the displayed name nor its local expression type proves the type of the combined set. */
export function mappingLabels(graph: QueryHintGraph, nodes: ReadonlyMap<number, QueryHintItem>, prefs: HintOverrides) {
  const targets = new Map<number, Target>()
  const branches = new Map<number, SetLink>()
  const firsts = new Map<number, SetLink>()
  for (const edge of graph.edges) {
    const item = nodes.get(edge.from), to = nodes.get(edge.to)
    if (item?.kind !== 'output') continue
    if (edge.kind === 'assigns' && to?.kind === 'target') targets.set(item.id, to)
    if ((edge.kind !== 'branch' && edge.kind !== 'branchByName') || to?.kind !== 'output') continue
    const branch = nodes.get(item.scope)
    if (branch?.kind !== 'scope' || !branch.setOperator) continue
    const operation = branch.setOperator
    const named = edge.kind === 'branchByName'
    const different = named ? item.ordinal !== to.ordinal : !!nameOf(item) && !!nameOf(to) && nameOf(item) !== nameOf(to)
    const link = { first: to, operation, different, named }
    branches.set(item.id, link)
    if (!(named ? prefs['textEditor.queryHints.setMapping.byName'] : prefs['textEditor.queryHints.setMapping.positions'])) continue
    if (prefs[`textEditor.queryHints.setMapping.${operation}`] && (different || !firsts.has(to.id))) firsts.set(to.id, link)
  }
  function assignment(item: Output, target: Target): Mapping | undefined {
    if (target.implicit && !prefs['textEditor.queryHints.insertTarget.implicit']) return
    const name = nameOf(target)
    if (!name || prefs['textEditor.queryHints.insertTarget.skipIdentical'] && nameOf(item) === name) return
    const owner = nodes.get(target.scope), scope = nodes.get(item.scope)
    if (scope?.kind !== 'scope' || owner?.kind !== 'scope') return
    if ((scope.valuesRow ?? 1) > 1 && prefs['textEditor.queryHints.insertTarget.rows'] !== 'all') return
    const qualification = prefs['textEditor.queryHints.insertTarget.qualification']
    const path = owner.destination ?? []
    const parts = qualification === 'full' ? path : qualification === 'alias' ? path.slice(-1) : []
    // Keep dots inside quoted identifiers distinct from qualification.
    const pathLabels = [...parts, name].map(part => /[."\s]/.test(part) ? '"' + part.replaceAll('"', '""') + '"' : part)
    const position = prefs['textEditor.queryHints.insertTarget.ordinal'] ? `#${target.ordinal} ` : ''
    const detail = prefs['textEditor.queryHints.insertTarget.detail'] === 'detailed'
    const row = scope.valuesRow ? ` · VALUES row ${scope.valuesRow}` : ''
    const basis = target.implicit
      ? target.name && 'evidence' in target.name && target.name.evidence === 'index' ? 'Indexed column order' : 'Declared column order'
      : 'Explicit target list'
    const evidence = `INSERT column ${target.ordinal}${row} · ${basis}`
    // When qualification exceeds the label budget, retain the distinguishing column.
    const prefix = `→ ${detail ? 'INSERT ' : ''}${position}`
    const qualified = pathLabels.join('.')
    const limit = prefs['textEditor.queryHints.appearance.compactNames'] ? 64 : 384
    const targetName = parts.length && prefix.length + qualified.length > limit ? '….' + pathLabels.at(-1) : qualified
    return { id: 'insertTarget', label: prefix + targetName, smart: true, evidence }
  }
  function set(item: Output, link: SetLink): Mapping | undefined {
    const { operation, first, different } = link
    const initial = item.id === first.id
    if (!(link.named ? prefs['textEditor.queryHints.setMapping.byName'] : prefs['textEditor.queryHints.setMapping.positions'])
      || !prefs[`textEditor.queryHints.setMapping.${operation}`]
      || !(initial ? prefs['textEditor.queryHints.setMapping.first'] : prefs['textEditor.queryHints.setMapping.later'])
      || (!different && prefs['textEditor.queryHints.setMapping.mismatchesOnly'])) return
    const label = nameOf(first) ?? `#${first.ordinal}`
    const detail = prefs['textEditor.queryHints.setMapping.detail'] === 'detailed'
    const kind = operation.toUpperCase()
    const evidence = link.named ? `${kind} · Matched by name to first branch column ${first.ordinal}`
      : `${kind} column ${first.ordinal} · Positional match to the first branch`
    if (link.named) return { id: 'setMapping', label: `${detail ? kind + ' BY NAME ' : ''}${initial ? '' : '→ '}#${first.ordinal} ${label}`,
      smart: initial || different, evidence }
    const position = detail ? `${kind} #${first.ordinal} ` : ''
    return { id: 'setMapping', label: initial ? `${kind} #${first.ordinal}` : `${position}→ ${label}`, evidence,
      smart: initial || !nameOf(item) || !nameOf(first) || different }
  }
  return (item: Output): (Mapping | undefined)[] => {
    const link = branches.get(item.id) ?? firsts.get(item.id)
    const target = targets.get(link?.first.id ?? item.id)
    const assignmentLabel = target && assignment(item, target)
    const branchLabel = link && set(item, link)
    if (assignmentLabel && target && prefs['textEditor.queryHints.insertTarget.targetType']) assignmentLabel.type = target.type
    if (branchLabel && prefs['textEditor.queryHints.setMapping.typeDetail']) branchLabel.type = link?.first.setType
    return [assignmentLabel, branchLabel]
  }
}
