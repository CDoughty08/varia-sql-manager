import type { editor } from 'monaco-editor/editor/editor.api.js'
import { matchesRunClassification } from '../../../shared/safety/guardrails'
import type { VariaApi } from '../../../shared/contracts'
import type { QueryRunAnchor } from '../../../shared/query-hints/ipc'
import type { ProviderId } from '../../../shared/providers'
import type { ResolveStatementResult } from '../../../shared/statement-scope'
import type { Workbench } from '../core/workbench'
import type { QueryRunEvidenceService } from '../services/query-run-evidence'
import type { Review, StatementReview } from './QueryRunReview'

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
  // Directional overrides can visually reorder SQL in a text preview. Permit ordinary Unicode,
  // tabs and SQL line breaks, but do not ask for approval of a misleading or lossy rendering.
  if (start < 0 || start >= end || end > text.length || text.slice(start, end) !== result.effectiveSql ||
    /[\p{Bidi_Control}\p{Cs}\u2028\u2029]/u.test(result.effectiveSql) ||
    /\p{Cc}/u.test(result.effectiveSql.replace(/[\t\n\r]/g, '')) ||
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
  editor: editor.IStandaloneCodeEditor, model: Model, anchor: QueryRunAnchor, owned: () => boolean, signal?: AbortSignal) {
  const { documents, queries, connections, settings, notifications } = owner
  const session = runs.executionContext(id), doc = documents.get(id), connectionId = doc?.connectionId
  const live = connectionId && connections.get(connectionId)
  if (!session || !doc || !connectionId || !live || !queries.canExecute(id)) return
  const { values, revision } = settings.getSnapshot()
  const readsOnly = values['textEditor.queryHints.run.readsOnly']
  if (readsOnly && (!anchor.verifiedRead || anchor.kind !== 'select')) return
  const execution = queries.executionVersion(id), version = model.getVersionId()
  const start = model.getPositionAt(anchor.span.start)
  let invalid = false, pending: Review | undefined
  const changed = () => {
    invalid = true
    // Dismiss only this request, never a subsequent review sharing the same dialog.
    if (pending) review.answer(pending, false)
  }
  const current = (dispatch = false) => {
    if (invalid || signal?.aborted || model.isDisposed() || editor.getModel() !== model) return false
    const selections = editor.getSelections()
    return selections?.length === 1 && selections[0].isEmpty() && version === model.getVersionId() &&
      settings.getSnapshot().revision === revision &&
      documents.getSnapshot().activeId === id && session.current() && owned() &&
      queries.executionVersion(id) === execution + Number(dispatch)
  }
  // Latch even transient changes. During dispatch the query service advances its own version.
  const reconcile = () => {
    if (!invalid && (documents.getSnapshot().activeId !== id || !session.current() ||
      settings.getSnapshot().revision !== revision || pending && !current())) changed()
  }
  const watch = editor.onDidChangeCursorSelection(changed)
  const swap = editor.onWillChangeModel(changed)
  const edit = model.onDidChangeContent(changed)
  signal?.addEventListener('abort', changed)
  const stops = [documents, connections, queries, settings].map(store => store.subscribe(reconcile))
  const refuse = () => notifications.notify({ severity: 'info',
    message: 'The statement or its execution context could not be verified. Review the SQL and try again.' })
  try {
    if (!current()) return
    const text = model.getValue()
    // With no space after a semicolon the next keyword also shares a caret with the
    // preceding statement. Probe inside the keyword but check and submit the original span.
    const adjacent = text[anchor.span.start - 1] === ';' && anchor.span.end > anchor.span.start + 1
    const resolved = await tools.statementPreview().resolvePositioned(text, start.lineNumber, start.column + Number(adjacent), provider, connectionId)
    if (!current()) return
    const scope = exactEnvelope(resolved, provider, anchor, model, text)
    if (!scope) { refuse(); return }
    const { formatRange, ...override } = scope
    const formatted = await tools.sqlFormatting.maybeFormatOnExecute(doc, model, editor, formatRange)
    if (formatted === 'aborted') { refuse(); return }
    if (formatted === 'applied' || formatted === 'stale' || !current()) {
      notifications.notify({ severity: 'info', message: 'The statement changed. Review it and choose Run again.' })
      return
    }
    const evidence = await tools.api.classifySafety({ sql: scope.sql, dialect: provider, connectionId, startLine: scope.startLine })
    if (!current()) return
    if (!evidence.ok || !matchesRunClassification(evidence.value, provider, anchor.kind, scope.startLine)) {
      refuse()
      return
    }
    const expanded = values['textEditor.queryHints.run.review'] === 'detailed'
    const kind = anchor.kind.toUpperCase()
    const server = provider === 'bigquery' ? ('project' in live.options ? live.options.project : undefined) : live.server
    const destination = [server, doc.database].filter(Boolean).join(' / ')
    if (!server?.trim() || /[\p{Cc}\p{Bidi_Control}\p{Cs}\u2028\u2029]/u.test(destination)) { refuse(); return }
    pending = {
      tabId: id,
      title: 'Review ' + kind, action: 'Run Statement', target: (provider === 'bigquery' ? 'BigQuery' : 'SQL Server') + ' · ' + destination,
      detail: 'Line ' + start.lineNumber + ', column ' + start.column +
        (expanded ? ' · ' + (anchor.verifiedRead ? 'Verified read' : 'This statement may change data or call external resources.') : ''),
      sql: scope.sql, expanded
    }
    const accepted = await review.ask(pending)
    pending = undefined
    if (!accepted || !current() || !queries.canExecute(id)) return
    await queries.execute(id, undefined, undefined, { ...override,
      lens: { kind: anchor.kind, request: session.request, current: () => current(true) } })
  } catch {
    if (current()) refuse()
  } finally {
    watch.dispose()
    swap.dispose()
    edit.dispose()
    signal?.removeEventListener('abort', changed)
    for (const stop of stops) stop()
  }
}
