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
  unverifiedDefaults?: boolean
  caret: number; selections: readonly Span[]; actions: QueryHintAction[]; existing(span: Span): boolean
  current(): boolean
}): QueryHintLabel[] {
  const { id, model, editor, view, settings, selections, caret } = context
  if (view.provider !== 'bigquery' || !settings['textEditor.googleSql.costHygieneHints']) return []
  const labels: QueryHintLabel[] = []
  const seen = new Set<number>()
  const atLineEnd = (offset: number) => {
    const { lineNumber, column } = model.getPositionAt(offset)
    return column === model.getLineMaxColumn(lineNumber)
  }
  for (const hint of hygiene.editableStars(id, model, editor)) {
    const site = hint.starSite
    const { start, end } = hint.span
    if (!site || site.usesDefaults && context.unverifiedDefaults || site.start > start || site.end < end ||
      site.end > model.getValueLength() || start < 0 || start >= end || seen.has(start) || context.existing(hint.span)) continue
    const visible = (at: number, ranges: readonly Span[]) => showsHint(settings, 'starAction', view, {
      smart: true, current: site.start <= at && (at < site.end || at === site.end && atLineEnd(at)),
      selected: ranges.some(s => s.start !== s.end && s.start < end && s.end > start),
      hasSelection: ranges.some(s => s.start !== s.end)
    })
    if (!settings[`textEditor.queryHints.starAction.${site.qualified ? 'qualified' : 'bare'}`] ||
      !visible(caret, selections)) continue
    seen.add(start)
    const at = model.getPositionAt(end)
    labels.push({
      kind: 'starAction', line: at.lineNumber, column: at.column, statement: true, priority: settings['textEditor.queryHints.starAction.priority'],
      label: settings['textEditor.queryHints.starAction.detail'] === 'detailed' ? 'Expand * · wide table' : 'Expand *',
      evidence: 'Choose columns using the BigQuery cost advisory’s Expand SELECT * action',
      action: context.actions.push(async () => {
        // Cursor changes paint on the next frame. Recheck scope here and again at confirmation.
        const owned = () => {
          if (!context.current() || context.existing(hint.span)) return false
          const position = editor.getPosition()
          return !!position && visible(model.getOffsetAt(position), (editor.getSelections() ?? []).map(range => ({
            start: model.getOffsetAt(range.getStartPosition()), end: model.getOffsetAt(range.getEndPosition())
          })))
        }
        if (owned() && hygiene.editableStars(id, model, editor).includes(hint)) await hygiene.expandStarHint(id, hint, owned)
      }) - 1
    })
  }
  return labels
}
