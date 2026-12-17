import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { CostHygieneHint } from '../../../shared/googlesql/cost-hygiene'
import { showsHint, type HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { BigQueryCostHygieneService } from '../bigquery/BigQueryCostHygieneService'
import type { QueryHintAction } from './query-hint-actions'
import type { QueryHintLabel } from './query-hint-layout'

type Span = { start: number; end: number }
type Hygiene = Pick<BigQueryCostHygieneService, 'editableStars' | 'expandStarHint'>

interface Context {
  id: string; model: editor.ITextModel; editor: editor.ICodeEditor; view: HintView; settings: SettingsValues
  unverifiedDefaults?: boolean
  existing(span: Span): boolean
}

function visible(context: Context, hint: CostHygieneHint, caret: number, selections: readonly Span[]) {
  const { settings, view, model } = context
  const site = hint.starSite, { start, end } = hint.span
  if (!site || site.usesDefaults && context.unverifiedDefaults || site.start > start || site.end < end ||
    site.end > model.getValueLength() || start < 0 || start >= end ||
    !settings[`textEditor.queryHints.starAction.${site.qualified ? 'qualified' : 'bare'}`] || context.existing(hint.span)) return false
  const atStatementBoundary = () => {
    const { lineNumber, column } = model.getPositionAt(caret)
    return column === model.getLineMaxColumn(lineNumber) || /\s/.test(model.getLineContent(lineNumber).charAt(column - 1))
  }
  return showsHint(settings, 'starAction', view, {
    smart: true, current: site.start <= caret && (caret < site.end || caret === site.end && atStatementBoundary()),
    selected: selections.some(s => s.start !== s.end && s.start < end && s.end > start),
    hasSelection: selections.some(s => s.start !== s.end)
  })
}

/** Check the current selection without constructing a second set of labels or edit grants. */
export function hasWideStarAction(hygiene: Hygiene, context: Context, candidate?: CostHygieneHint) {
  const { id, model, editor, settings, view } = context
  if (view.provider !== 'bigquery' || !settings['textEditor.googleSql.costHygieneHints']) return false
  const position = editor.getPosition()
  if (!position || model.isDisposed() || editor.getModel() !== model) return false
  const caret = model.getOffsetAt(position)
  const selections = (editor.getSelections() ?? []).map(range => ({
    start: model.getOffsetAt(range.getStartPosition()), end: model.getOffsetAt(range.getEndPosition())
  }))
  return hygiene.editableStars(id, model, editor).some(hint =>
    (!candidate || hint === candidate) && visible(context, hint, caret, selections))
}

/** The cost service has already parsed these blocks and fetched the table facts for its own
 * badges. Do not ask it to analyze on behalf of hints. A wide source count is not an output width. */
export function wideStarActions(hygiene: Hygiene, context: Context & {
  caret: number; selections: readonly Span[]; actions: QueryHintAction[]
  current(): boolean
}): QueryHintLabel[] {
  const { id, model, editor, view, settings, selections, caret } = context
  if (view.provider !== 'bigquery' || !settings['textEditor.googleSql.costHygieneHints']) return []
  const labels: QueryHintLabel[] = []
  const seen = new Set<number>()
  for (const hint of hygiene.editableStars(id, model, editor)) {
    const { start, end } = hint.span
    if (seen.has(start) || !visible(context, hint, caret, selections)) continue
    seen.add(start)
    const at = model.getPositionAt(end)
    labels.push({
      kind: 'starAction', line: at.lineNumber, column: at.column, statement: true, priority: settings['textEditor.queryHints.starAction.priority'],
      label: settings['textEditor.queryHints.starAction.detail'] === 'detailed' ? 'Expand * · wide table' : 'Expand *',
      icon: settings['textEditor.queryHints.appearance.icons'] ? 'replace' : undefined,
      evidence: 'Choose columns using the BigQuery cost advisory’s Expand SELECT * action',
      action: context.actions.push(async () => {
        // Cursor changes paint on the next frame. Recheck scope here and again at confirmation.
        const owned = () => context.current() && hasWideStarAction(hygiene, context, hint)
        if (owned()) await hygiene.expandStarHint(id, hint, owned)
      }) - 1
    })
  }
  return labels
}
