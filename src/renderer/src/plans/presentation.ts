import type { PlanNode } from '../../../shared/plans'
import type { SvgIconId } from '../../../shared/icons'
import { estimatedTotalRows, formatPlanMetric } from './diagnostics'
import type { SourceStatement } from './sources'
import type { CanvasColors } from './PlanCanvas'
import { unquoteShowplanIdentifier } from './missing-index-script'
import { alpha, contrast, hexColor, composite, opaqueHex } from '../../../shared/theme/color'

export function operatorIcon(operator: string, logical = ''): SvgIconId {
  if (/aggregate/i.test(operator + ' ' + logical)) return 'plan-aggregate'
  if (/join|nested loops|apply|hash match/i.test(operator + ' ' + logical)) return 'plan-join'
  if (/sort/i.test(operator)) return 'plan-sort'
  if (/filter|assert|top|bitmap/i.test(operator)) return 'plan-filter'
  if (/parallel|distribute|repartition|gather/i.test(operator)) return 'plan-parallel'
  if (/seek|lookup/i.test(operator)) return 'key'
  if (/scan|insert|update|delete|merge/i.test(operator)) return 'table'
  if (/compute|constant/i.test(operator)) return 'plan-compute'
  if (/spool/i.test(operator)) return 'database'
  return 'execution-plan'
}

export function rowFlowMetrics(node: PlanNode, partial = false): { kind: 'actual' | 'estimated' | 'partial' | 'unavailable'; value: number | null; total: number | undefined; width: number } {
  const total = estimatedTotalRows(node), estimate = total ?? node.estimatedRows
  const value = partial ? node.actualRows : node.actualRows ?? estimate
  const kind = partial ? 'partial' : node.actualRows !== null ? 'actual' : node.executions !== null || node.cpuMs !== null || node.elapsedMs !== null ? 'unavailable' : estimate !== null ? 'estimated' : 'unavailable'
  return { kind, value, total, width: kind === 'unavailable' || value === null ? 1 : Math.min(6, 1 + Math.log10(1 + value)) }
}

export function rowFlow(node: PlanNode, partial = false): { kind: 'actual' | 'estimated' | 'partial' | 'unavailable'; label: string; width: number } {
  const { kind, value, total, width } = rowFlowMetrics(node, partial)
  const label = kind === 'partial' ? `Live partial ${formatPlanMetric(value)}` : kind === 'actual' ? `Actual ${formatPlanMetric(value)}` : kind === 'estimated' ? `Est. ${formatPlanMetric(value)}` : 'Rows unavailable'
  return { kind, label: label + (kind === 'unavailable' ? '' : kind === 'estimated' && total === undefined ? ' rows/exec' : ' rows'), width }
}

/** "[Sales].[dbo].[Orders].[IX_Status]" as "Orders.IX_Status": the end that tells operators apart in a narrow list.
 *  A name of one or two parts (a table variable and its index), and one cut short by the parser, stays whole. */
export function outlineObjectName(object: string): string {
  const parts = object.match(/\[(?:[^\]]|\]\])*\]|[^.[\]]+/g) ?? []
  if (parts.join('.') !== object) return object
  return (parts.length > 2 ? parts.slice(2) : parts).map(unquoteShowplanIdentifier).join('.')
}

/** Keep models intact. Only the layout projection hides descendants; search and outline still find every operator. */
export function visibleOperators(statements: readonly SourceStatement[], collapsed: ReadonlySet<string>): Set<string> {
  const visible = new Set<string>()
  for (const statement of statements) {
    const children = new Map<string | null, string[]>()
    for (const node of statement.nodes) { const inputs = children.get(node.parentId) ?? []; inputs.push(node.id); children.set(node.parentId, inputs) }
    const stack = [...children.get(null) ?? []]
    while (stack.length) { const id = stack.pop()!; visible.add(id); if (!collapsed.has(id)) for (const child of children.get(id) ?? []) stack.push(child) }
  }
  return visible
}

export function revealAncestors(id: string, parents: ReadonlyMap<string, string | null>, collapsed: ReadonlySet<string>): Set<string> {
  const next = new Set(collapsed), visited = new Set<string>()
  let parent = parents.get(id)
  while (parent && !visited.has(parent)) { visited.add(parent); next.delete(parent); parent = parents.get(parent) }
  return next
}

/**
 * The plan canvas's colours from the theme. Operator cards take the input colours, unless the input fill is next to
 * indistinguishable from the canvas (Light: both white), when they take the hover fill so they stay visible, mostly at
 * low zoom, where cards are drawn without outlines.
 */
export function planCanvasColors(colors: Readonly<Record<string, string>>): CanvasColors {
  const background = colors['panel.background']!, input = colors['input.background']!
  // A custom theme may make the panel or the fills translucent; editor.background is always opaque, so it is the surface
  // beneath. The card is flattened onto it because the canvas draws matched cards over dimmed ones and must hide them.
  const surface = composite(hexColor(background), hexColor(colors['editor.background']!))
  const fill = contrast(hexColor(input), surface) < 1.03 ? colors['list.hoverBackground']! : input
  const card = opaqueHex(composite(hexColor(fill), surface))
  // Mixed here, not drawn translucent, so blocks that touch or overlap on the map keep one color.
  const overview = opaqueHex(composite(alpha(hexColor(colors.descriptionForeground!), 60), surface))
  return { background, card, overview, text: colors.foreground!, muted: colors.descriptionForeground!, border: colors['panel.border']!, accent: colors.focusBorder!, warning: colors.warningForeground! }
}
