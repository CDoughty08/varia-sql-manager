import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { VariaApi } from '../../../shared/contracts'
import type { QueryRunAnchor } from '../../../shared/query-hints/ipc'
import type { ProviderId } from '../../../shared/providers'
import type { ResolveStatementResult } from '../../../shared/statement-scope'
import type { Workbench } from '../core/workbench'
import type { QueryRunEvidenceService } from '../services/query-run-evidence'
import type { StatementReview } from './QueryRunReview'

export interface RunTools {
  readonly api: Pick<VariaApi, 'classifySafety'>
  readonly parameters?: Pick<Workbench['bigQueryParameters'], 'onDidChangeParameters'>
  readonly sqlFormatting: Pick<Workbench['sqlFormatting'], 'maybeFormatOnExecute'>
  statementPreview(): Pick<Workbench['statementPreview'], 'resolvePositioned'>
}

type Owner = Pick<Workbench, 'documents' | 'connections' | 'settings' | 'queries' | 'notifications'>
type Model = editor.ITextModel

/** Both resolvers use a one-past-the-end column. Require an exact slice and source map, including
 * mid-line statements. No anchor is emitted past a context-changing preamble. */
export function exactEnvelope(result: ResolveStatementResult | undefined, provider: ProviderId, anchor: QueryRunAnchor,
  model: { getPositionAt(offset: number): { lineNumber: number; column: number } }, text: string) {
  const range = result?.primaryRange
  if (!result?.found || !range || result.dialect !== provider || result.fallbackToBatch ||
    result.preambleRanges.length || result.lineMap.length !== 1) return
  const { start, end } = anchor.span
  const from = model.getPositionAt(start), to = model.getPositionAt(end)
  const [map] = result.lineMap
  if (start < 0 || start >= end || end > text.length || text.slice(start, end) !== result.effectiveSql ||
    from.lineNumber !== range.startLine || from.column !== range.startColumn ||
    to.lineNumber !== range.endLine || to.column !== range.endColumn ||
    map.effectiveStartLine !== 1 || map.sourceStartLine !== from.lineNumber ||
    (map.sourceStartColumn ?? 1) !== from.column || map.lineCount !== to.lineNumber - from.lineNumber + 1) return
  return { sql: result.effectiveSql, lineMap: result.lineMap, notes: result.notes,
    startLine: from.lineNumber, startColumn: from.column,
    formatRange: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column } }
}

export async function reviewAndRun(owner: Owner, tools: RunTools, review: StatementReview,
  runs: Pick<QueryRunEvidenceService, 'executionContext'>, id: string, provider: ProviderId,
  editor: editor.IStandaloneCodeEditor, model: Model, anchor: QueryRunAnchor, owned: (version: number) => boolean) {
  const { documents, queries, connections, settings, notifications } = owner
  const session = runs.executionContext(id), doc = documents.get(id), connectionId = doc?.connectionId
  const live = connectionId && connections.get(connectionId)
  if (!session || !doc || !connectionId || !live || !queries.canExecute(id)) return
  const { values, revision } = settings.getSnapshot()
  const readsOnly = values['textEditor.queryHints.run.readsOnly']
  if (readsOnly && !anchor.verifiedRead) return
  const execution = queries.executionVersion(id), version = model.getVersionId()
  const start = model.getPositionAt(anchor.span.start)
  let invalid = false
  const changed = () => { invalid = true }
  const watch = editor.onDidChangeCursorSelection(changed)
  const current = (dispatch = false) => {
    const selections = editor.getSelections()
    return !invalid && selections?.length === 1 && selections[0].isEmpty() && editor.getModel() === model &&
      !model.isDisposed() && version === model.getVersionId() && settings.getSnapshot().revision === revision &&
      documents.getSnapshot().activeId === id && session.current() && owned(execution) &&
      queries.executionVersion(id) === execution + Number(dispatch)
  }
  const refuse = () => notifications.notify({ severity: 'info',
    message: 'The statement or its execution context could not be verified. Review the SQL and try again.' })
  try {
    if (!current()) return
    const text = model.getValue()
    const resolved = await tools.statementPreview().resolvePositioned(text, start.lineNumber, start.column, provider, connectionId)
    if (!current()) return
    const scope = exactEnvelope(resolved, provider, anchor, model, text)
    if (!scope) { refuse(); return }
    const { formatRange, ...override } = scope
    const formatted = await tools.sqlFormatting.maybeFormatOnExecute(doc, model, editor, formatRange)
    if (formatted === 'applied' || formatted === 'stale' || !current()) {
      notifications.notify({ severity: 'info', message: 'The statement changed. Review it and choose Run again.' })
      return
    }
    const evidence = await tools.api.classifySafety({ sql: scope.sql, dialect: provider, connectionId, startLine: scope.startLine })
    if (!current()) return
    if (!evidence.ok || evidence.value.dialect !== provider || evidence.value.hasSyntaxErrors ||
      evidence.value.statements.length !== 1 || readsOnly && (!evidence.value.readOnlySafe || !evidence.value.statements[0].readOnlyAllowed)) {
      refuse()
      return
    }
    const expanded = values['textEditor.queryHints.run.review'] === 'detailed'
    const kind = anchor.kind.toUpperCase()
    const destination = [live.server, doc.database].filter(Boolean).join(' / ')
    if (!destination) { refuse(); return }
    const accepted = await review.ask({
      title: 'Review ' + kind, action: 'Run statement', target: (provider === 'bigquery' ? 'BigQuery' : 'SQL Server') + ' · ' + destination,
      detail: 'Line ' + start.lineNumber + ', column ' + start.column +
        (expanded ? ' · ' + (anchor.verifiedRead ? 'Verified read' : 'This statement may change data or call external resources.') : ''),
      sql: scope.sql, expanded
    })
    if (!accepted || !current() || !queries.canExecute(id)) return
    await queries.execute(id, undefined, undefined, { ...override,
      lens: { kind: anchor.kind, request: session.request, current: () => current(true) } })
  } catch {
    if (current()) refuse()
  } finally {
    watch.dispose()
  }
}
