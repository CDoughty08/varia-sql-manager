import type { editor } from 'monaco-editor'
import { iconSpec, type CodiconId } from '../../../shared/icons'
import { queryHintLimits } from '../../../shared/query-hints/facts'
import type { HintValues } from '../../../shared/settings/query-hints'
import { spaceScale } from '../../../shared/theme/metrics'
import { quickInputLimits } from '../quickinput/QuickInputService'

// The inspector includes a line and column before the explanation.
export const hintEvidenceLimit = quickInputLimits.description - 40

/** An already eligible label with a one-based Monaco anchor. For a projection, anchor after the expression or alias. */
export interface QueryHintLabel {
  readonly line: number
  readonly column: number
  readonly label: string
  readonly evidence: string
  readonly projection?: number
  readonly statement?: boolean
  readonly icon?: CodiconId
  /** Index into this editor revision's local actions. The language service cannot send an action. */
  readonly action?: number
  readonly priority?: number
}

type AppearanceKey = 'align' | 'maxGap' | 'labels' | 'actionCap' | 'fontSize' | 'maxWidth' | 'hideCaret' | 'brackets' | 'opacity' | 'hover'
export type QueryHintAppearance = { readonly [K in AppearanceKey]: HintValues[`textEditor.queryHints.appearance.${K}`] }
export interface HintRow {
  readonly line: number
  readonly labels: QueryHintLabel[]
  readonly actions: QueryHintLabel[]
  readonly overflow: QueryHintLabel[]
  gap: number
}

const safe = (text: string, max: number) => typeof text === 'string' && text.length <= max && !!text.trim()
  && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text)
const order = (a: QueryHintLabel, b: QueryHintLabel) => (b.priority ?? 50) - (a.priority ?? 50)
const byPosition = (a: QueryHintLabel, b: QueryHintLabel) => a.line - b.line || a.column - b.column || order(a, b)

/** Apply the editor's limits once, including interactive entries. The action table belongs
 * to this snapshot, so a compacted row must keep its original callback. */
export function limitHintLabels<T>(items: QueryHintLabel[], actions: T[], configured: number) {
  const limit = Math.min(configured, queryHintLimits.items)
  const budget = queryHintLimits.metadataBytes
  if (items.length <= limit && actions.length <= limit &&
    items.reduce((size, item) => size + item.label.length + item.evidence.length, 0) * 3 <= budget) return

  const encoder = new TextEncoder()
  const keep: QueryHintLabel[] = []
  const callbacks: T[] = []
  const nextId = new Map<number, number>()
  let remaining: number = budget
  for (const item of items.sort(order)) {
    if (keep.length === limit) break
    if (!safe(item.label, quickInputLimits.label) || !safe(item.evidence, quickInputLimits.description - 40)) continue
    const bytes = encoder.encode(item.label).length + encoder.encode(item.evidence).length
    if (bytes > remaining) continue
    const original = item.action
    if (original === undefined) keep.push(item)
    else {
      if (!Number.isSafeInteger(original) || original < 0 || original >= actions.length) continue
      let action = nextId.get(original)
      if (action === undefined) {
        action = callbacks.push(actions[original]) - 1
        nextId.set(original, action)
      }
      keep.push({ ...item, action })
    }
    remaining -= bytes
  }
  items.splice(0, items.length, ...keep.sort(byPosition))
  actions.splice(0, actions.length, ...callbacks)
}

/** Copy the values, never command IDs, URLs, HTML, or callbacks from the data source. */
export function prepareHints(model: Pick<editor.ITextModel, 'getLineCount' | 'getLineContent'>, items: readonly QueryHintLabel[]): QueryHintLabel[] {
  if (!Array.isArray(items) || items.length > queryHintLimits.items) return []
  const encoder = new TextEncoder()
  let bytes = 0
  const labels: QueryHintLabel[] = []
  for (const item of items) {
    if (!item) continue
    const { line, column, label, evidence, projection, statement, priority, action } = item
    if (!safe(label, quickInputLimits.label) || !safe(evidence, hintEvidenceLimit)
      || !Number.isInteger(line) || line < 1 || line > model.getLineCount() || !Number.isInteger(column) || column < 1
      || (priority !== undefined && (!Number.isInteger(priority) || priority < 0 || priority > 100))
      || (projection !== undefined && !Number.isSafeInteger(projection))
      || (action !== undefined && (!Number.isSafeInteger(action) || action < 0 || action >= queryHintLimits.items))
      || (statement !== undefined && typeof statement !== 'boolean')) continue
    const text = model.getLineContent(line)
    if (column > text.length + 1 || /[\uDC00-\uDFFF]/.test(text.charAt(column - 1))) continue
    bytes += encoder.encode(label).length + encoder.encode(evidence).length
    if (bytes > queryHintLimits.metadataBytes) return []
    const icon = statement && item.icon && iconSpec(item.icon)?.source === 'codicon' ? item.icon : undefined
    labels.push({ line, column, label, evidence, projection, statement, priority, action, icon })
  }
  return labels.sort(byPosition)
}

export function hintColumn(text: string, item: QueryHintLabel) {
  let offset = item.column - 1
  while (text[offset] === ' ' || text[offset] === '\t') offset++
  return text[offset] === ',' ? offset + 2 : item.column
}

/** Preserve AA contrast on the editor and its selection in both built-in themes. */
export const hintOpacity = (percent: number) => Math.max(70, percent)

// Monaco's basic wrapping engine measures UTF-16 units, including combining marks, rather than
// the grapheme clusters returned by getVisibleColumnFromPosition. Budget uncertain units as wide.
export function wrappedCells(text: string, tabSize: number, wide: number) {
  let cells = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === 9) cells += tabSize - cells % tabSize
    else cells += code < 32 || code > 255 ? wide : 1
  }
  return cells
}

interface Viewport {
  readonly ranges: readonly { startLineNumber: number, endLineNumber: number }[]
  readonly hiddenLine?: number
  readonly width: number
  readonly spaceWidth: number
  readonly wrappingColumn: number
  readonly text: (line: number) => string
  readonly offset: (line: number, column: number) => number
}

/** Folded lines fall between the reported ranges. Limit rows, independently of the number of labels in the analysis. */
export function hintRows(sorted: readonly QueryHintLabel[], appearance: QueryHintAppearance, view: Viewport): HintRow[] {
  const rows: HintRow[] = []
  let range = 0
  for (const item of sorted) {
    const { line } = item
    while (view.ranges[range]?.endLineNumber < line) range++
    if (!view.ranges[range]) break
    if (line < view.ranges[range].startLineNumber || line === view.hiddenLine) continue
    let row = rows.at(-1)
    if (!row || row.line !== line) {
      if (rows.length === 100) break
      row = { line, labels: [], actions: [], overflow: [], gap: 0 }
      rows.push(row)
    }
    const target = item.statement ? row.actions : row.labels
    target.push(item)
  }

  let group: { row: HintRow, x: number }[] = []
  const align = () => {
    if (group.length > 1) {
      const target = Math.max(...group.map(site => site.x))
      if (target + appearance.maxWidth + spaceScale[2] <= view.width
        && group.every(site => target - site.x <= appearance.maxGap * view.spaceWidth)) {
        for (const site of group) site.row.gap = target - site.x
      }
    }
    group = []
  }
  for (const row of rows) {
    const text = view.text(row.line)
    const single = row.labels.length === 1 ? row.labels[0] : undefined
    const previous = group.at(-1)?.row
    const x = single && appearance.align && single.projection !== undefined && !text.includes('\t') && view.wrappingColumn < 0
      ? view.offset(row.line, hintColumn(text, single)) : -1
    if (x < 0 || (previous && (row.line !== previous.line + 1 || previous.labels[0].projection !== single?.projection))) align()
    if (x >= 0) group.push({ row, x })
    row.overflow.push(...row.labels.sort(order).splice(appearance.labels), ...row.actions.sort(order).splice(appearance.actionCap))
    row.labels.sort(byPosition)
  }
  align()
  return rows
}

/** Shorten the display only. Inspection keeps the complete label. */
export function inlineLabel(label: string, appearance: QueryHintAppearance, width: (text: string) => number): string {
  const format = (text: string) => appearance.brackets ? `[${text}]` : text
  if (width(format(label)) <= appearance.maxWidth) return format(label)
  if (width(format('…')) > appearance.maxWidth) return ''
  const chars = Array.from(label)
  let lo = 0, hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (width(format(chars.slice(0, mid).join('') + '…')) <= appearance.maxWidth) lo = mid
    else hi = mid - 1
  }
  return format(chars.slice(0, lo).join('') + '…')
}
