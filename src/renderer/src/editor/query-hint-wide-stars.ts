import type { editor } from 'monaco-editor/editor/editor.api.js'
import { showsHint, type HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { BigQueryCostHygieneService } from '../bigquery/BigQueryCostHygieneService'
import type { QueryHintAction } from './query-hint-actions'
import type { QueryHintLabel } from './query-hint-layout'

type Span = { start: number; end: number }
type Hygiene = Pick<BigQueryCostHygieneService, 'editableStars' | 'expandStarHint'>

/** The cost service has already parsed these blocks and fetched the table facts for its own
 * badges. Do not ask it to analyze on behalf of hints. A wide source count is not an output width. */
export function wideStarActions(hygiene: Hygiene, context: {
  id: string; model: editor.ITextModel; editor: editor.ICodeEditor; view: HintView; settings: SettingsValues
  caret: number; selections: readonly Span[]; actions: QueryHintAction[]; existing(span: Span): boolean
  current(): boolean
}): QueryHintLabel[] {
  const { id, model, editor, view, settings, selections, caret } = context
  if (view.provider !== 'bigquery' || !settings['textEditor.googleSql.costHygieneHints']) return []
  const labels: QueryHintLabel[] = []
  const seen = new Set<number>()
  const hasSelection = selections.some(s => s.start !== s.end)
  for (const hint of hygiene.editableStars(id, model, editor)) {
    const site = hint.starSite
    const { start, end } = hint.span
    if (!site || site.start > start || site.end < end || site.end > model.getValueLength() || start < 0 ||
      start >= end || seen.has(start) || context.existing(hint.span)) continue
    const current = site.start <= caret && (caret < site.end || caret === site.end && caret === model.getValueLength())
    const selected = selections.some(s => s.start !== s.end && s.start < end && s.end > start)
    if (!settings[`textEditor.queryHints.starAction.${site.qualified ? 'qualified' : 'bare'}`] ||
      !showsHint(settings, 'starAction', view, { smart: true, current, selected, hasSelection })) continue
    seen.add(start)
    const at = model.getPositionAt(end)
    labels.push({
      line: at.lineNumber, column: at.column, statement: true, priority: settings['textEditor.queryHints.starAction.priority'],
      label: settings['textEditor.queryHints.starAction.detail'] === 'detailed' ? 'Expand * · wide table' : 'Expand *',
      evidence: 'Choose columns using the BigQuery cost advisory’s Expand SELECT * action',
      action: context.actions.push(async () => {
        if (context.current()) await hygiene.expandStarHint(id, hint, context.current)
      }) - 1
    })
  }
  return labels
}
