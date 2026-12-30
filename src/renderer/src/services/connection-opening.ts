import type { ProviderConnectionOptions } from '../../../shared/contracts'
import { changedConnectionDetails, type ConnectionDetailField, type ConnectionDetails } from '../../../shared/connection-targets'
import { detailsOf, type ConnectionAssociationHandoff, type ConnectionAttempt, type ConnectionService, type LiveConnection, type TargetConnectionInfo } from './connections'
import type { ConnectionCompletion } from './connection-targets'
import { documentProvider, isQueryDocument } from '../documents'
import type { Workbench } from '../core/workbench'
import type { CommandService } from '../core/commands'
import type { DocumentService } from './documents'
import type { TargetService } from './targets'
import type { QueryService } from './queries'

export interface OpenedConnection {
  readonly association?: ConnectionAssociationHandoff
  readonly id: string
  readonly targetId?: string
  readonly generation: number
  readonly bindingRevision: number
  readonly previousId?: string
  readonly sourceTargetId?: string
  readonly reused: boolean
  readonly current: ConnectionDetails
  readonly selected: ConnectionDetails
}

/** Waiting happens outside document tasks: close captures must refuse an unfinished association, never wait on it. */
export async function whenConnectionDocumentsIdle(documents: Pick<DocumentService, 'getSnapshot' | 'subscribe'>, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted && documents.getSnapshot().busy) {
    const ready = await new Promise<boolean>(resolve => {
      const finish = (ready: boolean) => { stop(); signal.removeEventListener('abort', abort); resolve(ready) }
      const abort = () => finish(false)
      const stop = documents.subscribe(() => { if (!documents.getSnapshot().busy) finish(!signal.aborted) })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) finish(false)
      else if (!documents.getSnapshot().busy) finish(true)
    })
    // An earlier file waiter can start its next task before this continuation resumes.
    if (!ready) return false
  }
  return !signal.aborted
}

/** A successful main receipt is the sole equivalence evidence. Never compare profile keys or submitted settings here. */
export function adoptConnection(connections: ConnectionService, info: TargetConnectionInfo, options: ProviderConnectionOptions, selected = detailsOf(options), attempt?: ConnectionAttempt, rejected?: (completion: ConnectionCompletion) => void): OpenedConnection | undefined {
  if (!info.targetId || !info.authentication) return undefined
  const authoritativeTarget = info.targetId
  const previous = connections.get(authoritativeTarget)
  const current = previous ? connections.details(previous.id)! : selected
  const result = connections.accept(info, options, authoritativeTarget, info.authentication, attempt)
  if (result.status !== 'accepted' && result.status !== 'already-current') { if (attempt) connections.failAttempt(attempt); rejected?.(result); return undefined }
  const connection = connections.get(authoritativeTarget)
  if (!connection || !connections.isLive(connection.id)) return undefined
  const reused = !!previous && !(attempt?.created && previous.targetId === attempt.operation.targetId)
  if (!reused) connections.setDetails(connection.id, selected)
  return { id: connection.id, targetId: connection.targetId, generation: connection.generation, bindingRevision: connections.bindingRevision(connection), previousId: reused ? previous?.id : undefined, sourceTargetId: attempt?.operation.targetId, reused, current, selected }
}

/** Labels the user changed in Connect, and only those, for a reused connection: its other labels (a connection-only
 *  environment) stay. A new connection already has every selected detail. */
export function withChangedDetails(opened: OpenedConnection, fields: readonly ConnectionDetailField[]): OpenedConnection {
  if (!opened.reused) return opened
  return { ...opened, selected: { ...opened.current, ...Object.fromEntries(fields.map(field => [field, opened.selected[field]])) } }
}

export function needsDetailsConfirmation(opened: OpenedConnection): boolean {
  return opened.reused && changedConnectionDetails(opened.current, opened.selected).length > 0
}

/** A dialog may outlive a disconnect, removal, backend loss or replacement connect. None may resurrect its target. */
/** While its details review is open, a close or reload going ahead cancels it as Cancel would, then `hide`s the dialog. */
export function yieldReviewToClose(opened: OpenedConnection, hide: () => void): () => void {
  return opened.association?.yieldTo(() => { opened.association?.abandon(true); hide() }) ?? (() => {})
}
export function finishConnectionDetails(connections: ConnectionService, opened: OpenedConnection, choice: 'selected' | 'current' | 'cancel'): LiveConnection | undefined {
  if (choice === 'cancel' || opened.association?.current() === false) return undefined
  const connection = connections.get(opened.targetId ?? opened.id)
  if (!connection || !connections.isLive(connection.id) || connection.inExplorer === false || connection.id !== opened.id || connection.generation !== opened.generation) return undefined
  if (connections.bindingRevision(connection) !== opened.bindingRevision) return undefined
  if (changedConnectionDetails(connections.details(connection.id)!, opened.current).length && opened.reused) return undefined
  if (choice === 'selected') connections.setDetails(connection.id, opened.selected)
  return connections.get(connection.id)
}

export interface PendingQuery {
  readonly tabId: string
  readonly kind: 'batch' | 'statement'
  cancel(): void
  resume(opened: OpenedConnection): Promise<void>
}

/** Connect is modeless. The group editor may show an entirely different model by the time it accepts. */
export function capturePendingQuery(workbench: Pick<Workbench, 'documents' | 'queries' | 'settings' | 'connections' | 'targets' | 'commands' | 'notifications'>, tabId: string, kind: PendingQuery['kind'] = 'batch'): PendingQuery | undefined {
  const { documents, queries, settings, connections, targets, notifications } = workbench
  const tab = documents.get(tabId), model = documents.getModel(tabId)
  const view = () => documents.editorOf(tabId, 'primary') ?? (documents.getSnapshot().activeId === tabId ? documents.boundEditor : undefined)
  const editor = view(), range = editor?.getSelection()
  const cancel = () => {
    notifications.notify({ severity: 'info', message: 'Query execution was canceled because the query, selection or target changed while connecting. Review the query and its connection before running it again.' })
  }
  if (!tab || !isQueryDocument(tab) || tab.multiMode || !model || model.isDisposed() || !range || editor?.getModel() !== model) {
    cancel()
    return
  }
  const revision = documents.revision(tabId), version = queries.executionVersion(tabId)
  const withSelection = settings.get('queryExecution.statementAtCaret.withSelection')
  const preamble = settings.get('queryExecution.statementAtCaret.includeBatchSetPreamble')
  const selection = !range.isEmpty() && (kind === 'batch' || withSelection === 'runSelection')
    ? { sql: model.getValueInRange(range), startLine: range.startLineNumber, startColumn: range.startColumn }
    : undefined
  const unchanged = () => {
    const current = documents.get(tabId)
    if (!current || !isQueryDocument(current) || current.multiMode || model.isDisposed() || documents.getModel(tabId) !== model
      || documents.revision(tabId) !== revision || queries.executionVersion(tabId) !== version || documentProvider(current) !== documentProvider(tab)) return false
    if (kind === 'statement' && (settings.get('queryExecution.statementAtCaret.withSelection') !== withSelection
      || settings.get('queryExecution.statementAtCaret.includeBatchSetPreamble') !== preamble)) return false
    if (selection) return true
    const now = view()?.getSelection()
    return kind === 'batch' ? !now || now.isEmpty() : !!now && range.equalsSelection(now)
  }
  let consumed = false, canceled = false
  const resume = async (opened: OpenedConnection) => {
    if (consumed || canceled) return
    consumed = true
    const waiting = documents.get(tabId)
    const bound = tab.targetId !== undefined
    // A verified receipt may coalesce the remembered target into its canonical identity.
    if (!waiting || !unchanged() || waiting.database !== tab.database
      || (tab.attachWanted && !waiting.attachWanted)
      || (bound && tab.targetId !== opened.targetId && tab.targetId !== opened.sourceTargetId)
      || (waiting.targetId !== tab.targetId && !(bound && waiting.targetId === opened.targetId))
      || (waiting.connectionId !== tab.connectionId && !(bound && waiting.connectionId === opened.id))
      || (connections.get(opened.id)?.providerId ?? 'sqlserver') !== documentProvider(tab)) return cancel()
    const database = bound ? tab.database : connections.get(opened.id)?.database
    const callbacks = pendingQueryCallbacks(workbench)
    const run = () => {
      if (canceled) return
      if (!unchanged() || documents.get(tabId)?.database !== database) return cancel()
      // Explicit selections skip formatting. QueryService still applies safety, parameter and cost checks.
      if (selection) {
        // Accepting a whitespace request replaces an earlier pending run without sending either.
        if (!selection.sql.trim()) return
        if (!workbench.commands.isEnabled(kind === 'statement' ? 'query.executeStatementAtCaret' : 'query.execute', { tabId })) return cancel()
        return queries.execute(tabId, undefined, undefined, selection)
      }
      return kind === 'statement' ? callbacks.executeStatement(tabId) : callbacks.executeBatch(tabId)
    }
    await executePendingQuery({ tabId, kind, opened, connections, documents, targets, queries, executeBatch: run, executeStatement: run })
  }
  return { tabId, kind, resume, cancel: () => { canceled = true } }
}

/** Shared command callbacks for `executePendingQuery` so App and tests exercise the exact same `'api'` command wiring. */
export function pendingQueryCallbacks(workbench: { readonly commands: Pick<CommandService, 'execute'> }): {
  readonly executeBatch: (tabId: string) => Promise<boolean>
  readonly executeStatement: (tabId: string) => Promise<boolean>
} {
  return {
    executeBatch: id => workbench.commands.execute('query.execute', { tabId: id }, 'api'),
    executeStatement: id => workbench.commands.execute('query.executeStatementAtCaret', { tabId: id }, 'api')
  }
}

/** Only the query whose explicit Execute opened Connect may run after the accepted connection is ready, on either engine: a
 *  BigQuery query still goes through Execute's estimate and cost prompts, so a connect starts a job only as Execute would.
 *  When `kind === 'statement'` (Ctrl+Shift+Enter on a disconnected tab), invokes `executeStatement` so only the caret statement runs, never the whole buffer. */
export async function executePendingQuery({ tabId, kind = 'batch', opened, connections, documents, targets, queries, executeBatch, executeStatement }: {
  tabId: string
  kind?: 'batch' | 'statement'
  opened: OpenedConnection
  connections: Pick<ConnectionService, 'get' | 'isLive' | 'bindingRevision'>
  documents: Pick<DocumentService, 'get' | 'getSnapshot'>
  targets: Pick<TargetService, 'changeConnection'>
  queries: Pick<QueryService, 'isRunning' | 'execute' | 'holdsUnattachedJobs'>
  executeBatch?: (tabId: string) => void | Promise<unknown>
  executeStatement?: (tabId: string) => void | Promise<unknown>
}): Promise<void> {
  const accepted = connections.get(opened.targetId ?? opened.id), waiting = documents.get(tabId)
  if (accepted?.id !== opened.id || accepted.generation !== opened.generation || !connections.isLive(opened.id)) return
  if (connections.bindingRevision(accepted) !== opened.bindingRevision) return
  if (!waiting || !isQueryDocument(waiting) || documents.getSnapshot().busy || queries.isRunning(tabId)) return
  if (waiting.connectionId !== opened.id) {
    // A different explicit connection made while the picker was open must never be silently replaced.
    if (connections.isLive(waiting.connectionId ?? '')) return
    await targets.changeConnection(tabId, opened.id)
  }
  const attached = documents.get(tabId), connection = connections.get(opened.targetId ?? opened.id)
  if (attached?.connectionId === opened.id && attached.targetId === opened.targetId && attached.attachWanted
    && connection?.id === opened.id && connection.generation === opened.generation && connections.isLive(opened.id)
    && connections.bindingRevision(connection) === opened.bindingRevision
    // A restored BigQuery tab whose held job has not re-attached yet only attaches: that job re-attaches next, and a run
    // started first would have its results and session replaced by it.
    && !documents.getSnapshot().busy && !queries.isRunning(tabId) && !queries.holdsUnattachedJobs(tabId)) {
    if (kind === 'statement') {
      if (executeStatement) void executeStatement(tabId)
      return
    }
    if (executeBatch) {
      void executeBatch(tabId)
      return
    }
    void queries.execute(tabId)
  }
}
