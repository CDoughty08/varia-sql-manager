import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { ProviderId } from '../../../shared/providers'
import { buildCtePreview, verifiedCteRead, type QueryCteAnchor } from '../../../shared/query-hints/cte-preview'
import type { Workbench } from '../core/workbench'
import type { QueryRunEvidenceService } from '../services/query-run-evidence'
import type { Review, StatementReview } from './QueryRunReview'
import type { RunTools } from './query-hint-execution'

type Owner = Pick<Workbench, 'documents' | 'connections' | 'settings' | 'queries' | 'notifications'>

/** A generated statement has its own coordinates. It never becomes a document, selection, editor
 * estimate or statement-at-caret request. Only the captured tab can own the separate execution. */
export async function reviewCte(owner: Owner, tools: RunTools, review: StatementReview,
  runs: Pick<QueryRunEvidenceService, 'executionContext'>, id: string, provider: ProviderId,
  editor: editor.IStandaloneCodeEditor, model: editor.ITextModel, anchor: QueryCteAnchor, owned: (version: number) => boolean,
  ownerLost?: AbortSignal) {
  const { documents, connections, queries, settings, notifications } = owner
  const { revision, values } = settings.getSnapshot()
  const rows = values['textEditor.queryHints.ctePreview.rows']
  const generated = buildCtePreview(provider, model.getValue(), anchor, rows)
  if (!generated || ownerLost?.aborted) return
  const doc = documents.get(id), connectionId = doc?.connectionId
  const live = connectionId && connections.isLive(connectionId) ? connections.get(connectionId) : undefined
  const big = provider === 'bigquery'
  const namespace = live && (big ? 'project' in live.options && live.options.project : live.server)
  const safeTarget = live && live.id === connectionId && (!doc?.targetId || doc.targetId === live.targetId) &&
    (live.providerId ?? 'sqlserver') === provider && (big || doc?.database?.trim()) &&
    namespace && namespace.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(namespace + (doc?.database ?? ''))
  const target = (big ? 'BigQuery' : 'SQL Server') + ' · ' + (safeTarget
    ? namespace + ' / ' + (doc?.database || (big ? 'No default dataset' : 'Unknown database'))
    : 'No verified connection')
  // A hidden control must never change how a target or the approved statement reads.
  const safeText = !/[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/u.test(generated.sql)
  const session = generated.verifiedDependencies && safeText && safeTarget && queries.canRunCte(id) && (!big || tools.parameters)
    ? runs.executionContext(id) : undefined
  const execution = queries.executionVersion(id), version = model.getVersionId()
  const emptySelection = () => {
    const selections = editor.getSelections()
    return selections?.length === 1 && selections[0].isEmpty()
  }
  const expanded = values['textEditor.queryHints.ctePreview.review'] === 'detailed'
  const amount = rows + (rows === 1 ? ' row' : ' rows')
  const detail = 'Up to ' + amount + (expanded ? ' · ' + anchor.definitions.length +
    (anchor.definitions.length === 1 ? ' definition' : ' definitions') : '')
  const request = { title: 'Preview CTE ' + anchor.name, target, sql: generated.sql, expanded }
  // Only close the review this editor opened. Losing the editor even briefly retires the
  // approval, including while its asynchronous safety and cost checks are in progress.
  let generation = review.generation
  const ask = async (prompt: Review) => {
    const cancel = () => review.answer(prompt, false)
    ownerLost?.addEventListener('abort', cancel)
    try {
      const decision = review.ask(prompt)
      generation = review.generation
      return await decision
    } finally { ownerLost?.removeEventListener('abort', cancel) }
  }
  if (!session || !live || !connectionId || !emptySelection() || !session.current()) {
    await ask({ ...request, detail: detail + '. Inspection only. A verified read needs a connected tab, a known session, local dependencies and an empty selection.' })
    return
  }

  const backendRevision = live.bindingRevision
  const location = 'project' in live.options ? live.options.location : undefined
  let stale = false
  const selection = editor.onDidChangeCursorSelection(() => { stale = true })
  const swap = editor.onWillChangeModel(() => { stale = true })
  const stillBound = () => {
    const selected = documents.get(id), current = connections.get(connectionId)
    return !!current && current.id === connectionId && connections.isLive(connectionId) && current.generation === live.generation &&
      current.bindingRevision === backendRevision && (!big || 'project' in current.options && current.options.location === location) &&
      current.targetId === live.targetId && current.providerId === live.providerId && current.environment === live.environment &&
      (big ? 'project' in current.options && current.options.project : current.server) === namespace &&
      documents.getSnapshot().activeId === id && !documents.getSnapshot().busy && documents.getModel(id) === model &&
      selected?.connectionId === connectionId && selected.readOnlyLock === doc?.readOnlyLock &&
      (selected.provider ?? 'sqlserver') === provider && !queries.getSnapshot()[id]?.transaction && session.current()
  }
  const stops = [documents, connections, queries].map(service => service.subscribe(() => { if (!stillBound()) stale = true }))
  const parameters = big ? tools.parameters?.onDidChangeParameters(tabId => { if (tabId === id) stale = true }) : undefined
  const current = (dispatch = false) => !stale && !ownerLost?.aborted && generation === review.generation &&
    editor.getModel() === model && !model.isDisposed() &&
    model.getVersionId() === version && emptySelection() && stillBound() && settings.getSnapshot().revision === revision &&
    queries.executionVersion(id) === execution + Number(dispatch) && owned(execution)
  const refuse = () => notifications.notify({ severity: 'info',
    message: 'The CTE preview or its target could not be verified. Review it again before running.' })
  try {
    if (!current()) return
    const accepted = await ask({ ...request, action: 'Run preview',
      detail: detail + '. Run as Read-Only and replace this tab’s results.' + (big ? ' A row limit does not cap BigQuery charges.' : '') })
    if (!accepted) return
    if (!current() || !queries.canRunCte(id)) { refuse(); return }
    const params = { sql: generated.sql, dialect: provider, connectionId, startLine: 1, allowDeclareInReadOnly: false, ctePreviewRows: rows }
    const answer = await tools.api.classifySafety(params)
    if (!current() || !queries.canRunCte(id) || !answer.ok || !verifiedCteRead(params, answer.value)) { refuse(); return }
    await queries.execute(id, undefined, undefined, {
      sql: generated.sql, startLine: 1, startColumn: 1,
      notes: ['CTE preview · ' + anchor.name + '. Line numbers refer to the generated query.'],
      lens: {
        kind: 'select', request: session.request, current: () => current(true),
        cte: { provider, rows, anchor, target }
      }
    })
  } catch {
    if (current()) refuse()
  } finally {
    for (const stop of stops) stop()
    swap.dispose()
    parameters?.dispose()
    selection.dispose()
  }
}
