import type { editor } from 'monaco-editor'
import { iconSpec, type CodiconId } from '../../../shared/icons'
import { queryHintLimits } from '../../../shared/query-hints/facts'
import type { HintAppearanceId } from '../../../shared/settings/query-hint-appearance'
import type { HintOverrides, HintValues } from '../../../shared/settings/query-hints'
import { formatHint, queryHintColors } from '../../../shared/theme/query-hints'
import { spaceScale } from '../../../shared/theme/metrics'
import { quickInputLimits } from '../quickinput/QuickInputService'

// The inspector includes a line and column before the explanation.
export const hintEvidenceLimit = quickInputLimits.description - 40

/** An already eligible label with a one-based Monaco anchor. For a projection, anchor after the expression or alias. */
export interface QueryHintLabel {
  /** The local producer owns this identifier. It is never inferred from SQL or label text. */
  readonly kind?: HintAppearanceId
  readonly line: number
  readonly column: number
  readonly label: string
  readonly evidence: string
  readonly projection?: number
  /** Root statement owning this output or ordinal, independent of nested query scopes. */
  readonly statementScope?: number
  readonly statement?: boolean
  readonly icon?: CodiconId
  /** Index into this editor revision's local actions. The language service cannot send an action. */
  readonly action?: number
  readonly priority?: number
}

type AppearanceKey = 'align' | 'maxGap' | 'labels' | 'actionCap' | 'fontSize' | 'maxWidth' | 'hideCaret' | 'style' | 'opacity' | 'hover'
export type QueryHintAppearance = { readonly [K in AppearanceKey]: HintValues[`textEditor.queryHints.appearance.${K}`] } & {
  readonly overrides?: HintOverrides
}
export interface HintRow {
  readonly line: number
  readonly labels: QueryHintLabel[]
  readonly actions: QueryHintLabel[]
  readonly overflow: QueryHintLabel[]
  gap: number
  readonly spaces: number[]
}

const safe = (text: string, max: number) => typeof text === 'string' && text.length <= max && !!text.trim()
  && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text)
const order = (a: QueryHintLabel, b: QueryHintLabel) => (b.priority ?? 50) - (a.priority ?? 50)
const byPosition = (a: QueryHintLabel, b: QueryHintLabel) => a.line - b.line || a.column - b.column || order(a, b)

/** Reserve the per-editor payload once, after clipping. Include both numeric records
 * (slot and validated copy), position text, width/leading and a line offset pair.
 * Count UTF-16 text and hover copies plus the longest possible formatted inline text.
 * This charges even offscreen measurements without metering scroll or font changes. */
export function hintLayoutBytes(items: readonly QueryHintLabel[]): number {
  let bytes = 0
  for (const item of items) {
    bytes += 256 + 4 * (item.label.length + item.evidence.length)
    if (!item.statement) bytes += 2 * (item.label.length + 4)
  }
  return bytes
}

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
    const { line, column, label, evidence, projection, statementScope, statement, priority, action } = item
    if (!safe(label, quickInputLimits.label) || !safe(evidence, hintEvidenceLimit)
      || !Number.isInteger(line) || line < 1 || line > model.getLineCount() || !Number.isInteger(column) || column < 1
      || (priority !== undefined && (!Number.isInteger(priority) || priority < 0 || priority > 100))
      || (projection !== undefined && !Number.isSafeInteger(projection))
      || (statementScope !== undefined && (!Number.isSafeInteger(statementScope) || statementScope < 0))
      || (action !== undefined && (!Number.isSafeInteger(action) || action < 0 || action >= queryHintLimits.items))
      || (statement !== undefined && typeof statement !== 'boolean')) continue
    const text = model.getLineContent(line)
    if (column > text.length + 1 || /[\uDC00-\uDFFF]/.test(text.charAt(column - 1))) continue
    bytes += encoder.encode(label).length + encoder.encode(evidence).length
    if (bytes > queryHintLimits.metadataBytes) return []
    const icon = statement && item.icon && iconSpec(item.icon)?.source === 'codicon' ? item.icon : undefined
    const kind = typeof item.kind === 'string' && Object.hasOwn(queryHintColors, item.kind) ? item.kind : undefined
    labels.push({ line, column, label, evidence, projection, statementScope, statement, priority, action, icon, kind })
  }
  return labels.sort(byPosition)
}

/** The column a label is drawn at. A separator that ends the line stays with its value, before the label. With more SQL
 * after it, a label past the separator would read as the name of the next value, so it goes right after its own. */
export function hintColumn(text: string, item: QueryHintLabel, hashComments = false) {
  let offset = item.column - 1
  while (text[offset] === ' ' || text[offset] === '\t') offset++
  const separator = text[offset] === ',' || text[offset] === ';' && (item.projection !== undefined || item.kind === 'ordinal')
  return separator && trailing(text, offset + 2, hashComments) ? offset + 2 : item.column
}

// A sibling expression may have no visible hint. Never align a label in the middle of SQL.
function trailing(text: string, column: number, hashComments: boolean) {
  let offset = column - 1
  for (;;) {
    while (text[offset] === ' ' || text[offset] === '\t') offset++
    if (offset === text.length || text.startsWith('--', offset) || hashComments && text[offset] === '#') return true
    if (!text.startsWith('/*', offset)) return false
    const end = text.indexOf('*/', offset + 2)
    if (end < 0 || text.slice(offset + 2, end).includes('/*')) return false
    offset = end + 2
  }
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
  readonly offset: (line: number, column: number, visible: boolean) => number
  readonly labelWidth: (item: QueryHintLabel) => number
  readonly leadingWidth: (item: QueryHintLabel) => number
  /** Remaining padding in pixels after all the labels and the rest of the line fit before the wrap column. */
  readonly wrapRoom: (text: string, column: number, labels: readonly QueryHintLabel[]) => number
  readonly hashComments: boolean
}

interface AlignmentSite {
  row: HintRow
  x: number
  column: number
  visible: boolean
}

function alignGroup(group: AlignmentSite[], appearance: QueryHintAppearance, view: Viewport) {
  if (group.length < 2 || !group.some(site => site.visible)) return
  // Monaco rounds visible offsets to CSS pixels. Match its rounding for model estimates.
  const gapLimit = Math.ceil(appearance.maxGap * view.spaceWidth)
  const right = view.width - spaceScale[2]
  // Align the first glyph. The injected leading space is wider in a larger label font.
  // The label cap has already been applied. Each width includes the label's own padding.
  const candidates = group.map(({ row, x, column }) => {
    const widths = row.labels.map(view.labelWidth)
    // A style too wide for even an ellipsis goes to overflow and occupies no column.
    for (let i = widths.indexOf(0); i !== -1; i = widths.indexOf(0, i)) {
      widths.splice(i, 1)
      row.overflow.push(...row.labels.splice(i, 1))
    }
    if (!widths.length) return
    const leading = row.labels.map(view.leadingWidth)
    const total = widths.reduce((a, b) => a + b, 0)
    const room = view.wrappingColumn < 0 ? Infinity : view.wrapRoom(view.text(row.line), column, row.labels)
    const padding = Math.min(gapLimit, right - x - total, room)
    if (padding < 0) return
    return { row, x: x + leading[0], widths, leading, extra: 0, padding, position: 0 }
  }).filter(site => site !== undefined)
  if (candidates.length < 2) return
  // Each row can reach [x, x + padding]. Choose the largest overlap so one long
  // expression cannot cancel alignment throughout a statement or the editor.
  const ends = candidates.map(site => site.x + site.padding).sort((a, b) => a - b)
  candidates.sort((a, b) => a.x - b.x)
  let expired = 0, best = 1, start = 0
  for (let i = 0; i < candidates.length; i++) {
    const { x } = candidates[i]
    while (ends[expired] < x) expired++
    const count = i + 1 - expired
    if (count > best) { best = count; start = x }
  }
  if (best < 2) return
  const sites = candidates.filter(site => site.x <= start && start <= site.x + site.padding)
  const target = Math.min(start + view.spaceWidth, ...sites.map(site => site.x + site.padding))
  for (const site of sites) site.row.gap = target - site.x

  // Keep a secondary column such as nullability aligned across differently sized types.
  // Never move the primary column to fit a secondary one, or pad unrelated label kinds.
  for (let i = 1; i < appearance.labels; i++) {
    const columns = new Map<string, typeof sites>()
    for (const site of sites) {
      const item = site.row.labels[i]
      if (!item) continue
      site.position += site.widths[i - 1] + site.leading[i] - site.leading[i - 1]
      if (!item.kind) continue
      const column = columns.get(item.kind) ?? []
      column.push(site)
      columns.set(item.kind, column)
    }
    if (!columns.size && sites.every(site => site.widths.length <= i)) break
    for (const column of columns.values()) {
      if (column.length < 2) continue
      const start = Math.max(...column.map(site => site.position))
      for (const site of column) {
        const extra = start - site.position
        if (extra <= 0 || site.row.gap + site.extra + extra > site.padding) continue
        site.row.spaces[i] = extra
        site.extra += extra
        site.position = start
      }
    }
  }
}

/** Distant rows inform shared columns without creating offscreen decorations or DOM reads. */
export function hintRows(sorted: readonly QueryHintLabel[], appearance: QueryHintAppearance, view: Viewport): HintRow[] {
  const rows: HintRow[] = []
  const groups = new Map<number, AlignmentSite[]>()
  const scope = appearance.align
  const shared = scope === 'editor' || scope === 'statement'
  let range = 0
  for (let i = 0; i < sorted.length;) {
    const { line } = sorted[i]
    const first = i
    while (sorted[i]?.line === line) i++
    while (view.ranges[range]?.endLineNumber < line) range++
    if (!shared && (!view.ranges[range] || rows.length === 100)) break
    const visible = rows.length < 100 && line >= view.ranges[range]?.startLineNumber && line !== view.hiddenLine
    if (!visible && !shared) continue
    const row: HintRow = { line, labels: [], actions: [], overflow: [], gap: 0, spaces: [] }
    for (let j = first; j < i; j++) {
      const item = sorted[j]
      if (item.statement) row.actions.push(item)
      else row.labels.push(item)
    }
    if (visible) rows.push(row)
    // Distinct expressions on a line must never move each other's anchors, even if one overflows.
    const anchor = scope === 'off' ? undefined : row.labels.find(item =>
      item.projection !== undefined || shared && item.kind === 'ordinal')
    const owner = shared ? anchor?.statementScope : anchor?.projection
    const eligible = anchor && owner !== undefined && row.labels.every(item => item.column === anchor.column &&
      item.projection === anchor.projection && item.statementScope === anchor.statementScope)
    row.overflow.push(...row.labels.sort(order).splice(appearance.labels), ...row.actions.sort(order).splice(appearance.actionCap))
    row.labels.sort(byPosition)
    if (!eligible || !anchor || owner === undefined) continue
    const text = view.text(line)
    if (view.wrappingColumn >= 0 && text.length > view.wrappingColumn) continue
    const column = hintColumn(text, anchor, view.hashComments)
    if (!trailing(text, column, view.hashComments)) continue
    const x = Math.round(view.offset(line, column, visible))
    if (x < 0 || !Number.isFinite(x)) continue
    const key = scope === 'editor' ? 0 : owner
    let group = groups.get(key)
    if (scope === 'projection' && group && group.at(-1)!.row.line + 1 !== line) {
      alignGroup(group, appearance, view)
      group = undefined
    }
    if (!group) {
      group = []
      groups.set(key, group)
    }
    group.push({ row, x, column, visible })
  }
  for (const group of groups.values()) alignGroup(group, appearance, view)
  return rows
}

/** Shorten the display only. Inspection keeps the complete label. */
export function inlineLabel(label: string, appearance: QueryHintAppearance, measure: (text: string) => number, style = appearance.style): string {
  const format = (text: string) => formatHint(text, style)
  // Soft fill includes both surrounding spaces, even though neither is part of the label.
  const width = (text: string) => measure(style === 'softFill' ? '\u00a0' + text + '\u00a0' : text)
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
