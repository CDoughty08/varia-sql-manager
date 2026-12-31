import type { ApiResult, ConnectionInfo, DatabaseInfo, VariaApi } from '../../../shared/contracts'
import { environmentTag } from '../../../shared/environments'
import type { Workbench } from '../core/workbench'
import type { CommandArgs, Disposable } from '../core/types'
import type { QuickPickItem } from '../quickinput/QuickInputService'
import { documentProvider, isQueryDocument, runsFresh } from '../documents'
import { cancelingTitle } from '../results/status'
import { executeMultiTab } from '../services/multi-execute'
import { connectionLabels } from '../connection-labels'

const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }

/** One server picker row per connection; `busy` says why one cannot be chosen now (a query running on it), which greys it with that hint. */
export function serverItems(connections: readonly ConnectionInfo[], busy?: (id: string) => string | undefined): QuickPickItem[] {
  const labels = connectionLabels(connections)
  return connections.map(connection => {
    const { shortLabel, detail } = labels.get(connection.id)!
    const hint = busy?.(connection.id)
    const environment = connection.environment ?? (connection as { readonly options?: { readonly environment?: string } }).options?.environment
    const tag = environmentTag(environment)
    const keywords = tag ? [...new Set([environment!.trim(), tag.text, tag.description])] : undefined
    return {
      id: connection.id, label: shortLabel, icon: 'server',
      description: [connection.displayName && connection.server, connection.serverVersion, detail].filter(Boolean).join(' · '),
      ...tag ? { environment: environment!.trim(), keywords } : {},
      ...hint ? { disabled: true, disabledHint: hint } : {}
    }
  })
}
const databaseGroups = ['System databases', 'Databases', 'Database snapshots'] as const
/**
 * Database picker rows: system databases, then user databases, then snapshots, each in the server's order. The few
 * system databases come first (Object Explorer also lists them first), so a server with more databases than the picker
 * shows at once never hides master or tempdb.
 */
export function databaseItems(databases: readonly DatabaseInfo[], datasets = false): QuickPickItem[] {
  // A BigQuery query's datasets, with no default dataset first as a choice (the query bar's box offers it too).
  if (datasets) return [{ id: '', label: noDefaultDataset, icon: 'circle-slash' }, ...databases.map((database): QuickPickItem => ({ id: database.name, label: database.name, icon: 'database', group: 'Datasets' }))]
  const rank = (database: DatabaseInfo) => database.isSnapshot ? 2 : database.isSystem ? 0 : 1
  return [...databases].sort((a, b) => rank(a) - rank(b)).map(database => ({ id: database.name, label: database.name, icon: 'database', group: databaseGroups[rank(database)] }))
}
export const noDefaultDataset = '<no default dataset>'

/**
 * Scans forward from `(startLine, startColumn)` (1-based) past any leading semicolons and whitespace
 * (e.g. a `;` inserted before `;WITH` during formatting) so re-resolution lands on the first code token
 * of the formatted statement rather than on a leading `;` that could resolve to a preceding statement (C-R3-1).
 */
export function advancePastLeadingSemicolonsAndWhitespace(
  sql: string,
  startLine: number,
  startColumn: number
): { readonly line: number; readonly column: number } {
  const lines = sql.split(/\r\n|\r|\n/)
  let lineIdx = Math.max(0, startLine - 1)
  let colIdx = Math.max(0, startColumn - 1)
  while (lineIdx < lines.length) {
    const lineText = lines[lineIdx]
    while (colIdx < lineText.length) {
      const ch = lineText[colIdx]
      if (ch === ';' || ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
        colIdx++
        continue
      }
      return { line: lineIdx + 1, column: colIdx + 1 }
    }
    lineIdx++
    colIdx = 0
  }
  return { line: startLine, column: startColumn }
}

/** Verifies that a re-resolved statement start never moved earlier than the original statement start (C-R3-1). */
export function isMonotonicStatementStart(
  next: { readonly startLine: number; readonly startColumn: number },
  prev: { readonly startLine: number; readonly startColumn: number }
): boolean {
  return next.startLine > prev.startLine
    || (next.startLine === prev.startLine && next.startColumn >= prev.startColumn)
}

export function queryContribution(
  { commands, queries, documents, connections, targets, quickInput, events, backend, databaseList, settings, costOptOut, costPrompts, multiExecutePrompts, safetyPrompts, notifications, bigQueryCost, bigQueryParameters, bigQuerySpend, statementPreview, sqlFormatting }:
    Pick<Workbench, 'commands' | 'queries' | 'documents' | 'connections' | 'targets' | 'quickInput' | 'events' | 'backend'>
    & Partial<Pick<Workbench, 'databaseList' | 'settings' | 'costOptOut' | 'costPrompts' | 'multiExecutePrompts' | 'safetyPrompts' | 'notifications' | 'statementPreview' | 'sqlFormatting' | 'bigQueryParameters' | 'bigQuerySpend'>>
    & { readonly bigQueryCost?: Pick<Workbench['bigQueryCost'], 'getSnapshot'> & Partial<Pick<Workbench['bigQueryCost'], 'incompleteWarnings' | 'optOutForTab' | 'tabPrompt' | 'toggleTabPrompt'>> },
  api: Pick<VariaApi, 'databases'> & Partial<Pick<VariaApi, 'bigQueryDryRun' | 'classifySafety' | 'resolveStatement'>>
): Disposable {
  const canCancel = (args?: CommandArgs) => args?.outputQueryId === undefined
    || !!args.tabId && queries.getSnapshot()[args.tabId]?.running?.queryId === args.outputQueryId
  const canceling = (args?: CommandArgs) => { const tab = targetTab(args?.tabId); return !!tab && !!queries.getSnapshot()[tab.id]?.running?.canceling }
  const targetTab = (tabId?: string) => tabId === undefined ? documents.active : documents.get(tabId)
  /** Only an idle single-server query may request explicit connection. Multi-target tabs never fall through here. */
  const connectsFirst = (tabId?: string) => {
    const tab = targetTab(tabId)
    if (!tab || !isQueryDocument(tab) || tab.multiMode || queries.isRunning(tab.id) || documents.getSnapshot().busy || backend.getSnapshot().state.status !== 'ready') return false
    const target = tab.targetId ? connections.connectionTargets.get(tab.targetId) : undefined
    if (target?.lifecycle.state === 'connecting' || target?.lifecycle.state === 'disconnecting') return false
    // An obsolete handle without a canonical target is not enough evidence to choose a reconnect identity.
    return !tab.connectionId || target?.lifecycle.state === 'disconnected' || target?.lifecycle.state === 'lost'
  }
  const activeMultiGates = new Map<string, AbortSignal>()
  const canExecuteMulti = (tabId?: string) => {
    const tab = targetTab(tabId)
    return !!tab && isQueryDocument(tab) && !!tab.multiMode
      && !queries.isRunning(tab.id) && !documents.getSnapshot().busy
      && backend.getSnapshot().state.status === 'ready'
  }
  const executesAttached = (tabId?: string) => {
    const tab = targetTab(tabId)
    return !!tab && !tab.multiMode && !!tab.connectionId && connections.isLive(tab.connectionId) && queries.canExecute(tab.id)
  }
  const queryTargetState = (args?: CommandArgs) => {
    if (!args?.tabId) return {}
    const tab = documents.get(args.tabId)
    const isQuery = !!tab && isQueryDocument(tab)
    return {
      activeDocumentIsQuery: isQuery,
      activeDocumentConnected: !!tab?.connectionId && connections.isLive(tab.connectionId),
      activeDocumentIsMultiServer: !!tab?.multiMode,
      activeDocumentProvider: documentProvider(tab),
      queryRunning: tab ? queries.isRunning(tab.id) : false
    }
  }
  const registrations = [
    // SSMS's F5 on a disconnected single-server query opens Connect, then runs the query on the server chosen.
    // Multi-server and Cross-Engine tabs route exclusively through executeMultiTab (never single-server connectsFirst).
    commands.register('query.execute', {
      targetState: queryTargetState,
      when: args => canExecuteMulti(args?.tabId) || executesAttached(args?.tabId) || connectsFirst(args?.tabId),
      run: args => {
        const tab = targetTab(args?.tabId)
        if (!tab) return
        if (tab.multiMode) {
          if (!canExecuteMulti(tab.id) || !settings || !costOptOut || !costPrompts || !multiExecutePrompts) return
          const signal = queries.beginMultiGate(tab.id)
          if (!signal) return
          activeMultiGates.set(tab.id, signal)
          return executeMultiTab(tab.id, {
            documents,
            connections,
            targets,
            queries,
            settings,
            api: {
              bigQueryDryRun: api.bigQueryDryRun ?? (async () => ({ ok: false as const, error: 'BigQuery dry run is unavailable.' })),
              ...api.classifySafety ? { classifySafety: api.classifySafety } : {}
            },
            optOut: bigQueryCost?.optOutForTab?.(tab.id) ?? costOptOut,
            costPrompts,
            multiExecutePrompts,
            ...safetyPrompts ? { safetyPrompts } : {},
            notify: (message, severity = 'warning') => { notifications?.notify({ severity, message }) },
            disableIncompleteWarning: () => settings.choose('queryExecution.bigQuery.incompleteEstimateWarning', false),
            ...bigQueryCost?.incompleteWarnings ? { incompleteWarnings: bigQueryCost.incompleteWarnings } : {}
          }, signal).finally(() => {
            if (activeMultiGates.get(tab.id) === signal) activeMultiGates.delete(tab.id)
            queries.endMultiGate(tab.id, true, signal)
          }).then(() => undefined)
        }
        if (executesAttached(tab.id)) {
          if (sqlFormatting && settings?.getSnapshot().values['textEditor.sqlFormatting.formatOnExecute']) {
            const model = documents.getModel(tab.id)
            const editor = documents.editorOf?.(tab.id)
            const hasSelection = !!editor && editor.getModel() === model && !(editor.getSelection()?.isEmpty() ?? true)
            if (!hasSelection) {
              const version = queries.executionVersion(tab.id)
              const modelVersionBefore = model?.getAlternativeVersionId()
              const targetSnap = {
                connectionId: tab.connectionId,
                database: tab.database,
                targetId: tab.targetId
              }
              return sqlFormatting.maybeFormatOnExecute(tab, model, editor).then(fmtStatus => {
                if (documents.get(tab.id) && queries.executionVersion(tab.id) !== version) return
                const latestTab = documents.get(tab.id)
                const currentModel = documents.getModel(tab.id)
                const currentEditor = documents.editorOf?.(tab.id) ?? editor
                const selectionCreatedDuringFormat = !!currentEditor && currentEditor.getModel() === currentModel
                  && !(currentEditor.getSelection()?.isEmpty() ?? true)
                const bufferEditedDuringFormat = fmtStatus === 'stale'
                  || !currentModel
                  || currentModel !== model
                  || currentModel.isDisposed()
                  || (fmtStatus !== 'applied' && modelVersionBefore !== undefined && currentModel.getAlternativeVersionId() !== modelVersionBefore)
                if (
                  !latestTab
                  || !executesAttached(tab.id)
                  || latestTab.connectionId !== targetSnap.connectionId
                  || latestTab.database !== targetSnap.database
                  || latestTab.targetId !== targetSnap.targetId
                  || bufferEditedDuringFormat
                  || selectionCreatedDuringFormat
                ) {
                  if (latestTab) {
                    notifications?.notify({
                      severity: 'info',
                      message: bufferEditedDuringFormat || selectionCreatedDuringFormat
                        ? 'Query execution was canceled because the query or selection changed while formatting. Review the query and run it again.'
                        : 'Query execution was canceled because the connection or database changed while formatting. Review the query and run it again.'
                    })
                  }
                  return
                }
                return queries.execute(tab.id)
              })
            }
          }
          return queries.execute(tab.id)
        }
        if (connectsFirst(tab.id)) events.emit({ type: 'query.connectRequested', tabId: tab.id })
      }
    }),
    commands.register('query.executeStatementAtCaret', {
      targetState: queryTargetState,
      when: args => {
        const tab = targetTab(args?.tabId)
        return !!tab && !tab.multiMode && (executesAttached(tab.id) || connectsFirst(tab.id))
      },
      run: async args => {
        const tab = targetTab(args?.tabId)
        if (!tab || tab.multiMode) return
        if (!executesAttached(tab.id)) {
          if (connectsFirst(tab.id)) events.emit({ type: 'query.connectRequested', tabId: tab.id, mode: 'statement' })
          return
        }
        if (!statementPreview) {
          notifications?.notify({ severity: 'error', message: 'Statement resolution is unavailable.' })
          return
        }
        statementPreview.clear()
        const version = queries.executionVersion(tab.id)
        const choice = await statementPreview.resolveForExecution(tab.id)
        if (choice.kind === 'cancelled' || (documents.get(tab.id) && queries.executionVersion(tab.id) !== version)) return
        const status = choice.kind === 'statement' || choice.kind === 'selection' ? choice.status() : undefined
        if (status === 'superseded') return
        if (choice.kind === 'stale' || status === 'stale' || !executesAttached(tab.id)) {
          notifications?.notify({ severity: 'info', message: 'Execute Current Statement was canceled because the query, target or statement settings changed. Review the query and run it again.' })
          return
        }
        if (choice.kind === 'selection') {
          // Never format before executing an explicit user selection (C-R2-1).
          return queries.execute(tab.id)
        }
        if (choice.kind === 'error') {
          notifications?.notify({ severity: 'error', message: choice.message })
          return
        }
        if (choice.kind === 'refused') {
          notifications?.notify({ severity: 'warning', message: choice.message })
          return
        }
        if (choice.kind === 'empty') {
          if (choice.hasText) notifications?.notify({ severity: 'info', message: 'No executable statement at the caret.' })
          return
        }
        let resolved = choice.resolved
        if (resolved.fallbackToBatch) {
          notifications?.notify({
            severity: 'warning',
            message: resolved.notes.join(' ') || 'Could not isolate the current statement. Select text or press F5 to run the full batch.'
          })
          return
        }
        // Format ONLY the resolved statement's range so lines above startLine never shift into a preceding statement (C-R2-1, C-R3-1, H-R3-1).
        if (sqlFormatting && settings?.getSnapshot().values['textEditor.sqlFormatting.formatOnExecute'] && resolved.primaryRange) {
          const model = documents.getModel(tab.id)
          const editor = documents.editorOf?.(tab.id)
          const r = resolved.primaryRange
          const staleMessage = 'Execute Current Statement was canceled because the query, target or statement settings changed. Review the query and run it again.'
          const targetSnap = {
            connectionId: tab.connectionId,
            database: tab.database,
            targetId: tab.targetId,
            activeId: documents.getSnapshot().activeId
          }
          const targetUnchanged = (latest: typeof tab | undefined): latest is NonNullable<typeof tab> =>
            !!latest
            && executesAttached(tab.id)
            && latest.connectionId === targetSnap.connectionId
            && latest.database === targetSnap.database
            && latest.targetId === targetSnap.targetId
            && documents.getSnapshot().activeId === targetSnap.activeId

          const fmtStatus = await sqlFormatting.maybeFormatOnExecute(tab, model, editor, {
            startLineNumber: r.startLine,
            startColumn: r.startColumn,
            endLineNumber: r.endLine,
            endColumn: r.endColumn
          })
          if ((documents.get(tab.id) && queries.executionVersion(tab.id) !== version) || choice.status() === 'superseded') return
          const latestTab = documents.get(tab.id)
          if (!targetUnchanged(latestTab) || fmtStatus === 'stale') {
            notifications?.notify({ severity: 'info', message: staleMessage })
            return
          }
          if (fmtStatus !== 'applied') {
            if (choice.status() !== 'current') {
              notifications?.notify({ severity: 'info', message: staleMessage })
              return
            }
          } else {
            if (!model || model.isDisposed()) {
              notifications?.notify({ severity: 'info', message: staleMessage })
              return
            }
            const postFormatVersion = model.getVersionId?.() ?? model.getAlternativeVersionId()
            const probe = advancePastLeadingSemicolonsAndWhitespace(model.getValue(), r.startLine, r.startColumn)
            let nextResolved: typeof resolved | undefined
            if (api.resolveStatement) {
              const refreshed = await api.resolveStatement({
                sql: model.getValue(),
                line: probe.line,
                column: probe.column,
                dialect: documentProvider(latestTab) === 'bigquery' ? 'bigquery' : 'sqlserver',
                includeBatchSetPreamble: settings.getSnapshot().values['queryExecution.statementAtCaret.includeBatchSetPreamble'] ?? true
              })
              if ((documents.get(tab.id) && queries.executionVersion(tab.id) !== version) || choice.status() === 'superseded') return
              const postTab = documents.get(tab.id)
              if (!targetUnchanged(postTab) || model.isDisposed() || (model.getVersionId?.() ?? model.getAlternativeVersionId()) !== postFormatVersion) {
                notifications?.notify({ severity: 'info', message: staleMessage })
                return
              }
              if (refreshed.ok && refreshed.value.primaryRange && !refreshed.value.fallbackToBatch) {
                nextResolved = refreshed.value
              }
            } else {
              if (editor && editor.getModel() === model) {
                editor.setPosition?.({ lineNumber: probe.line, column: probe.column })
              }
              const retry = await statementPreview.resolveForExecution(tab.id)
              if (retry.kind === 'cancelled' || (documents.get(tab.id) && queries.executionVersion(tab.id) !== version)) return
              const retryStatus = retry.kind === 'statement' || retry.kind === 'selection' ? retry.status() : undefined
              if (retryStatus === 'superseded') return
              const postTab = documents.get(tab.id)
              if (retry.kind === 'stale' || retryStatus === 'stale' || !targetUnchanged(postTab) || model.isDisposed() || (model.getVersionId?.() ?? model.getAlternativeVersionId()) !== postFormatVersion) {
                notifications?.notify({ severity: 'info', message: staleMessage })
                return
              }
              if (retry.kind === 'statement' && retry.resolved.primaryRange && !retry.resolved.fallbackToBatch) {
                nextResolved = retry.resolved
              }
            }
            if (!nextResolved?.primaryRange || !isMonotonicStatementStart(nextResolved.primaryRange, r)) {
              notifications?.notify({
                severity: 'warning',
                message: 'Execute Current Statement was canceled after formatting because the statement boundary could not be verified safely. Review the query and run it again.'
              })
              return
            }
            resolved = nextResolved
          }
        }
        statementPreview.flashExecuted(tab.id, resolved)
        const startLine = resolved.primaryRange?.startLine ?? 1
        const startColumn = resolved.primaryRange?.startColumn ?? 1
        return queries.execute(tab.id, undefined, undefined, {
          sql: resolved.effectiveSql,
          startLine,
          startColumn,
          lineMap: resolved.lineMap,
          notes: resolved.notes
        })
      }
    }),
    // A results strip's Stop query and a split group's query bar name their own tab; menus and keys cancel the active one.
    // The command waits, unavailable, while the server stops the query: it has nothing more to send.
    commands.register('query.cancel', {
      when: canCancel,
      targetState: args => args?.tabId === undefined ? {} : { queryCanceling: canceling(args) },
      unavailable: args => canceling(args) ? cancelingTitle : undefined,
      run: args => { if (canCancel(args)) return queries.cancel(args?.tabId) }
    }),
    commands.register('query.parse', {
      when: args => { const tab = targetTab(args?.tabId); return executesAttached(args?.tabId) && !!tab && documentProvider(tab) !== 'bigquery' },
      run: args => { const tab = targetTab(args?.tabId); if (executesAttached(args?.tabId) && tab && documentProvider(tab) !== 'bigquery') return queries.parse(args?.tabId) }
    }),
    commands.register('query.estimatePlan', {
      when: args => { const tab = targetTab(args?.tabId); return executesAttached(args?.tabId) && !!tab && documentProvider(tab) !== 'bigquery' },
      run: args => { const tab = targetTab(args?.tabId); if (executesAttached(args?.tabId) && tab && documentProvider(tab) !== 'bigquery') return queries.estimate(args?.tabId) }
    }),
    commands.register('query.estimateSessionPlan', {
      when: args => { const tab = targetTab(args?.tabId); return executesAttached(args?.tabId) && !!tab && documentProvider(tab) !== 'bigquery' },
      run: args => { const tab = targetTab(args?.tabId); if (executesAttached(args?.tabId) && tab && documentProvider(tab) !== 'bigquery') return queries.estimate(args?.tabId, 'session') }
    }),
    // Don't ask again in this tab, or ask again: only while the prompt is on in Options and for one of the tab's connections.
    commands.register('query.askBeforeCostlyQueries', {
      when: args => { const tab = targetTab(args?.tabId), state = tab ? bigQueryCost?.tabPrompt?.(tab.id) : undefined; return state === 'asks' || state === 'skipped' },
      run: args => { const tab = targetTab(args?.tabId); if (tab) bigQueryCost?.toggleTabPrompt?.(tab.id) }
    }),
    commands.register('query.includeActualPlan', {
      when: args => { const tab = targetTab(args?.tabId); return !!tab && isQueryDocument(tab) && !tab.multiMode },
      run: args => {
        const tab = targetTab(args?.tabId)
        if (tab && isQueryDocument(tab) && !tab.multiMode) documents.update(tab.id, { includeActualPlan: !tab.includeActualPlan })
      }
    }),
    commands.register('query.includeLivePlan', {
      when: args => { const tab = targetTab(args?.tabId); return !!tab && isQueryDocument(tab) && !tab.multiMode },
      run: args => {
        const tab = targetTab(args?.tabId)
        if (tab && isQueryDocument(tab) && !tab.multiMode) documents.update(tab.id, { includeLivePlan: !tab.includeLivePlan })
      }
    }),
    commands.register('query.toggleBigQuerySessionMode', {
      when: args => { const tab = targetTab(args?.tabId); return !!tab && isQueryDocument(tab) && !tab.multiMode && documentProvider(tab) === 'bigquery' },
      run: async args => {
        const tab = targetTab(args?.tabId)
        if (!tab || !isQueryDocument(tab) || tab.multiMode || documentProvider(tab) !== 'bigquery') return
        const fresh = runsFresh(tab, settings?.get('queryExecution.bigQuery.queryMode') ?? 'session')
        await targets.setBigQueryMode(tab.id, fresh ? 'session' : 'fresh')
      }
    }),
    commands.register('query.resetBigQuerySessionDefaults', {
      when: args => { const tab = targetTab(args?.tabId); return !!tab && isQueryDocument(tab) && !tab.multiMode && documentProvider(tab) === 'bigquery' && !!tab.connectionId
        // A Fresh each run tab has no session to reset.
        && !runsFresh(tab, settings?.get('queryExecution.bigQuery.queryMode') ?? 'session') },
      run: async args => {
        const tab = targetTab(args?.tabId)
        if (!tab || !isQueryDocument(tab) || tab.multiMode || !tab.connectionId) return
        const error = await queries.resetBigQueryDefaults(tab.id)
        if (error) queries.addSessionMessage(tab.id, `The session's default project and dataset were not reset: ${error}`, 'error', true)
      }
    }),
    commands.register('bigquery.openParameters', {
      when: args => { const tab = targetTab(args?.tabId); return !!tab && isQueryDocument(tab) && !tab.multiMode && documentProvider(tab) === 'bigquery' },
      run: args => {
        const tab = targetTab(args?.tabId)
        if (!tab || !isQueryDocument(tab) || tab.multiMode || documentProvider(tab) !== 'bigquery' || !bigQueryParameters) return
        if (!bigQueryParameters.requestOpen(tab.id)) {
          notifications?.notify({ severity: 'info', key: 'bigquery.parameters.none', message: 'This query has no @param or ? parameters.' })
        }
      }
    }),
    commands.register('bigquery.resetTodaySpend', {
      when: () => (bigQuerySpend?.getSnapshot().jobCount ?? 0) > 0,
      unavailable: () => 'No BigQuery spend has been counted today.',
      run: () => {
        bigQuerySpend?.resetToday()
      }
    }),
    commands.register('query.includeClientStatistics', {
      when: args => { const tab = targetTab(args?.tabId); return !!tab && isQueryDocument(tab) && !tab.multiMode },
      run: args => {
        const tab = targetTab(args?.tabId)
        if (tab && isQueryDocument(tab) && !tab.multiMode) {
          documents.update(tab.id, { includeClientStatistics: !tab.includeClientStatistics })
        }
      }
    }),
    commands.register('query.resetClientStatistics', {
      when: args => { const tab = targetTab(args?.tabId); return !!tab && isQueryDocument(tab) && !tab.multiMode && documentProvider(tab) !== 'bigquery' && !queries.isRunning(tab.id) && !documents.getSnapshot().busy },
      run: args => { const tab = targetTab(args?.tabId); if (tab && isQueryDocument(tab) && !tab.multiMode && documentProvider(tab) !== 'bigquery' && !queries.isRunning(tab.id) && !documents.getSnapshot().busy) queries.statistics.reset(tab.id) }
    }),
    commands.register('query.commitTransaction', {
      when: args => {
        const tab = targetTab(args?.tabId)
        const txn = tab && !tab.multiMode && tab.connectionId && connections.isLive(tab.connectionId) ? queries.getSnapshot()[tab.id]?.transaction : undefined
        return !!tab && isQueryDocument(tab) && !tab.multiMode && !tab.readOnlyLock && !!tab.connectionId && connections.isLive(tab.connectionId)
          && !queries.isRunning(tab.id) && !documents.getSnapshot().busy
          && !!txn && (txn.tranCount > 0 || txn.tranState === 'open') && txn.tranState !== 'uncommittable' && txn.xactState !== 'uncommittable'
      },
      run: async args => {
        const tab = targetTab(args?.tabId)
        if (!tab) return
        if (tab.readOnlyLock) {
          notifications?.notify({ severity: 'error', message: 'Tab is Read-Only — Roll Back or unlock tab to commit' })
          return
        }
        const err = await queries.executeTransactionAction(tab.id, 'commit')
        if (err) notifications?.notify({ severity: 'error', message: err })
      }
    }),
    commands.register('query.rollbackTransaction', {
      when: args => {
        const tab = targetTab(args?.tabId)
        const txn = tab && !tab.multiMode && tab.connectionId && connections.isLive(tab.connectionId) ? queries.getSnapshot()[tab.id]?.transaction : undefined
        return !!tab && isQueryDocument(tab) && !tab.multiMode && !!tab.connectionId && connections.isLive(tab.connectionId)
          && !queries.isRunning(tab.id) && !documents.getSnapshot().busy
          && !!txn && (txn.tranCount > 0 || txn.tranState === 'open' || txn.tranState === 'uncommittable')
      },
      run: async args => {
        const tab = targetTab(args?.tabId)
        if (!tab) return
        const err = await queries.executeTransactionAction(tab.id, 'rollback')
        if (err) notifications?.notify({ severity: 'error', message: err })
      }
    }),
    commands.register('query.changeConnection', { run: () => {
      const tab = documents.active
      if (!tab) return
      const tabId = tab.id
      quickInput.show({
        ariaLabel: 'Change Connection', placeholder: 'Select a server for this query', noun: 'servers', activeId: tab.connectionId ?? '',
        items: [{ id: '', label: 'Disconnected', icon: 'debug-disconnect' }, ...serverItems(connections.live())],
        // The query may have started running while the picker was open.
        onDidAccept: item => queries.isRunning(tabId) ? undefined : targets.changeConnection(tabId, item.id || undefined, true)
      })
    } }),
    // Ends the query's session first, as Change Connection… → Disconnected does.
    commands.register('query.disconnect', { run: async () => { const tab = documents.active; if (tab && !queries.isRunning(tab.id)) await targets.changeConnection(tab.id, undefined, true) } }),
    commands.register('query.disconnectAll', { run: () => targets.disconnectAll() }),
    commands.register('query.changeDatabase', { run: () => {
      const tab = documents.active, connectionId = tab?.connectionId
      if (!tab || !connectionId) return
      const tabId = tab.id, datasets = connections.get(connectionId)?.providerId === 'bigquery'
      const cached = connections.isLive(connectionId) ? databaseList?.getSnapshot().get(connectionId) : undefined
      const loadDatabases = async (signal: AbortSignal): Promise<QuickPickItem[]> => {
        if (signal.aborted) return []
        if (databaseList) {
          const databases = await databaseList.ensure(connectionId, signal)
          return signal.aborted ? [] : databaseItems(databases, datasets)
        }
        const databases = await new Promise<DatabaseInfo[]>((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('Aborted.'), { name: 'AbortError' }))
          signal.addEventListener('abort', onAbort, { once: true })
          api.databases(connectionId).then(
            result => { signal.removeEventListener('abort', onAbort); try { resolve(unwrap(result)) } catch (error) { reject(error) } },
            error => { signal.removeEventListener('abort', onAbort); reject(error) }
          )
        })
        return signal.aborted ? [] : databaseItems(databases, datasets)
      }
      quickInput.show({
        ariaLabel: 'Change Database', placeholder: datasets ? 'Select a default dataset for this query' : 'Select a database for this query', noun: datasets ? 'datasets' : 'databases', activeId: tab.database,
        items: cached ? databaseItems(cached, datasets) : loadDatabases,
        onDidAccept: item => {
          // The query may have moved to another server, started running, or be saving while the list loaded.
          if (documents.get(tabId)?.connectionId !== connectionId || queries.isRunning(tabId) || documents.getSnapshot().busy) return
          targets.changeDatabase(tabId, item.id)
        }
      })
    } })
  ]
  // The notice that a key pressed meanwhile brings goes once nothing is stopping any more.
  const stopWatching = queries.subscribe(() => {
    if (commands.getSnapshot().error === cancelingTitle && !Object.values(queries.getSnapshot()).some(state => state.running?.canceling)) commands.clearError(cancelingTitle)
  })
  return {
    dispose: () => {
      stopWatching()
      for (const [tabId, signal] of [...activeMultiGates]) queries.endMultiGate(tabId, true, signal)
      activeMultiGates.clear()
      registrations.forEach(registration => registration.dispose())
    }
  }
}
