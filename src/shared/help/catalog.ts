import type { CommandId } from '../commands/catalog'
import type { GestureId } from '../commands/gestures'
import type { SettingKey } from '../settings/catalog'

export type LessonContext = 'workbench' | 'explorerServer' | 'queryEditor' | 'resultsGrid' | 'comparisonGrid' | 'ssisOperationsGrid' | 'ssisStudio' | 'ssisDataViewer'
export interface GuideMetadata {
  readonly title: string
  readonly summary: string
  readonly keywords: readonly string[]
  readonly sections: readonly { readonly id: string; readonly title: string }[]
  readonly related: readonly string[]
  readonly commands: readonly { readonly id: CommandId; readonly context: LessonContext }[]
  readonly settings: readonly SettingKey[]
  readonly gestures: readonly GestureId[]
  /** Advisory documentation-impact map; not every code change requires a prose edit. */
  readonly sourceAreas: readonly string[]
}

/** One registration per page. Its lazy component has the same file name in renderer/help/guides. */
export const guideCatalog = {
  connect: {
    title: 'Connect to SQL Server', summary: 'Choose a server and sign-in method, then find your databases.',
    keywords: ['connection', 'authentication', 'login', 'password', 'Entra', 'TLS', 'pins', 'pinned', 'favorites', 'folders', 'connection folders'],
    sections: [{ id: 'prepare', title: 'Before you connect' }, { id: 'sign-in', title: 'Choose your sign-in' }, { id: 'next', title: 'Connect and explore' }, { id: 'trouble', title: 'If connecting fails' }],
    related: ['run-query', 'bigquery'], commands: [{ id: 'connection.connect', context: 'workbench' }, { id: 'connection.reconnect', context: 'workbench' }, { id: 'connection.reconnectAll', context: 'workbench' }, { id: 'connection.removeFromExplorer', context: 'workbench' }, { id: 'explorer.groupConnectionsByFolder', context: 'workbench' }, { id: 'explorer.pinObject', context: 'workbench' }, { id: 'explorer.unpinObject', context: 'workbench' }, { id: 'explorer.clearPinnedObjects', context: 'workbench' }, { id: 'explorer.viewDependencies', context: 'workbench' }], settings: ['environment.connections.autoReconnect', 'objectExplorer.search.saveIndex', 'objectExplorer.groupConnectionsByFolder'], gestures: [],
    sourceAreas: ['src/renderer/src/ConnectDialog.tsx', 'src/renderer/src/search/', 'backend/Varia.Backend/Search/', 'src/renderer/src/explorer/', 'src/renderer/src/services/connections.ts', 'src/shared/auth.ts', 'src/renderer/src/services/startup-reconnect.ts', 'src/shared/explorer/pins.ts', 'src/shared/connection-folders.ts', 'src/main/explorer-pins-store.ts', 'src/main/connection-folders-store.ts']
  },
  bigquery: {
    title: 'Connect to BigQuery', summary: 'Sign in with Google credentials, browse projects and datasets, and keep cost and large results in view.',
    keywords: ['BigQuery', 'Google', 'GoogleSQL', 'gcloud', 'ADC', 'service account', 'key file', 'federation', 'project', 'dataset', 'cost', 'bytes', 'windowed', 'job history', 'parameters', '@param', 'cost hygiene', 'partition filter', 'today spend', 'query plan', 'slot timeline', 'skew', 'shuffle spill', 'save to table', 'time travel', 'system_time', 'clone', 'push-down profile'],
    sections: [{ id: 'prepare', title: 'Before you connect' }, { id: 'sign-in', title: 'Choose your sign-in' }, { id: 'connect', title: 'Connect and explore' }, { id: 'cost', title: 'Run queries and watch cost' }, { id: 'large', title: 'Large results' }, { id: 'trouble', title: 'If connecting fails' }],
    related: ['connect', 'run-query', 'results', 'query-output'],
    commands: [{ id: 'connection.connect', context: 'workbench' }, { id: 'bigquery.starProjectPrompt', context: 'workbench' }, { id: 'file.new', context: 'workbench' }, { id: 'explorer.previewRows', context: 'workbench' }, { id: 'explorer.bigQueryTimeTravelQuery', context: 'workbench' }, { id: 'explorer.bigQueryTimeTravelClone', context: 'workbench' }, { id: 'explorer.bigQueryProperties', context: 'workbench' }, { id: 'bigquery.jobHistory', context: 'workbench' }, { id: 'bigquery.viewJobPlan', context: 'workbench' }, { id: 'bigquery.saveResultsToTable', context: 'workbench' }, { id: 'edit.peekDefinition', context: 'queryEditor' }, { id: 'edit.goToDefinition', context: 'queryEditor' }, { id: 'query.execute', context: 'queryEditor' }, { id: 'query.cancel', context: 'queryEditor' }, { id: 'query.askBeforeCostlyQueries', context: 'queryEditor' }, { id: 'bigquery.openParameters', context: 'queryEditor' }, { id: 'bigquery.resetTodaySpend', context: 'workbench' }, { id: 'query.resetBigQuerySessionDefaults', context: 'queryEditor' }, { id: 'query.toggleBigQuerySessionMode', context: 'queryEditor' }, { id: 'output.loadIntoMemory', context: 'resultsGrid' }, { id: 'output.loadSample', context: 'resultsGrid' }],
    settings: ['environment.network.proxy', 'queryExecution.bigQuery.queryMode', 'objectExplorer.search.bigQueryAccessibleProjects', 'objectExplorer.search.bigQueryMaxProjects', 'objectExplorer.search.bigQuerySkipShortLived', 'objectExplorer.search.memoryLimitMiB', 'objectExplorer.search.saveIndex', 'objectExplorer.search.diskLimitMiB', 'queryExecution.bigQuery.costThreshold', 'queryExecution.bigQuery.maximumBytesBilled', 'queryExecution.bigQuery.showCost', 'textEditor.googleSql.costHygieneHints', 'queryResults.bigQuery.residence', 'environment.connections.autoReconnect'], gestures: [],
    sourceAreas: ['src/renderer/src/BigQueryConnectFields.tsx', 'src/renderer/src/bigquery-connect-form.ts', 'src/main/bigquery-credentials.ts', 'src/shared/bigquery-connections.ts', 'src/renderer/src/services/bigquery-cost.ts', 'src/renderer/src/services/bigquery-cost-prompt.ts', 'src/renderer/src/BigQueryCostPrompt.tsx', 'src/renderer/src/services/cost-prompt-notices.ts', 'src/renderer/src/bigquery/', 'src/shared/googlesql/parameters.ts', 'src/shared/googlesql/cost-hygiene.ts', 'src/shared/settings/bigquery.ts', 'src/shared/bigquery/', 'backend/Varia.Backend/BigQuery/', 'src/renderer/src/languages/bigquery-definition.ts']
  },
  'run-query': {
    title: 'Run your first query', summary: 'Create a query, choose its database and understand what Execute runs.',
    keywords: ['SQL', 'selection', 'statement', 'caret', 'execute', 'parse', 'editor', 'font', 'zoom', 'messages', 'cancel', 'name', '#Name', 'safety', 'guardrails', 'read-only', 'production', 'history', 'query history', 'plan history', 'compare plans', 'snapshots', 'format', 'formatter', 'profiles', 'varia-format', 'quick fix', 'lightbulb', 'expand star', 'SELECT *'],
    sections: [{ id: 'new', title: 'Open a query' }, { id: 'execute', title: 'Choose what runs' }, { id: 'format', title: 'Format SQL with profiles' }, { id: 'read', title: 'Read the outcome' }, { id: 'safety', title: 'Safety guardrails and Read-Only mode' }, { id: 'history', title: 'Browse local query history' }],
    related: ['connect', 'query-output', 'results', 'multi-server-query'], commands: [{ id: 'file.new', context: 'workbench' }, { id: 'edit.quickFix', context: 'queryEditor' }, { id: 'query.execute', context: 'queryEditor' }, { id: 'query.execute', context: 'resultsGrid' }, { id: 'query.cancel', context: 'queryEditor' }, { id: 'query.executeStatementAtCaret', context: 'queryEditor' }, { id: 'query.parse', context: 'queryEditor' }, { id: 'edit.formatDocument', context: 'queryEditor' }, { id: 'edit.formatSelection', context: 'queryEditor' }, { id: 'edit.formatStatementAtCaret', context: 'queryEditor' }, { id: 'edit.formatWithProfile', context: 'queryEditor' }, { id: 'window.planHistory', context: 'workbench' }, { id: 'query.commitTransaction', context: 'workbench' }, { id: 'query.rollbackTransaction', context: 'workbench' }, { id: 'view.queryHistory', context: 'workbench' }], settings: ['textEditor.statusBar.executionTime', 'queryExecution.statementAtCaret.withSelection', 'queryExecution.statementAtCaret.includeBatchSetPreamble', 'queryExecution.sqlServer.openTransactionWarningMinutes', 'queryExecution.sqlServer.openTransactionFallbackProbe', 'queryExecution.safety.enabled', 'queryExecution.safety.productionPrompt', 'queryExecution.safety.customEnvironmentRules', 'queryExecution.safety.allowDeclareInReadOnly', 'textEditor.sql.errorChecking', 'textEditor.multiCursorModifier', 'textEditor.editorTab.activeTabEmphasis', 'textEditor.editorTab.showDialectIcons', 'textEditor.monaco.wordBasedSuggestions', 'textEditor.sqlFormatting.parseFailurePolicy', 'textEditor.sqlFormatting.verifyFormattingOutput', 'textEditor.sqlFormatting.lintOnlyMode', 'textEditor.sqlFormatting.confirmRewriteDiff', 'textEditor.sqlFormatting.formatOnSave', 'textEditor.sqlFormatting.formatOnPaste', 'textEditor.sqlFormatting.formatOnExecute', 'environment.queryHistory.enabled', 'environment.queryHistory.maxEntries', 'environment.queryHistory.maxPayloadMiB', 'environment.queryHistory.recordFailedQueries'], gestures: ['editor.goToDefinition', 'editor.wheelZoom', 'documentTabs.close'],
    sourceAreas: ['src/renderer/src/contributions/query.ts', 'src/renderer/src/plans/', 'src/renderer/src/services/queries.ts', 'src/renderer/src/services/documents.ts', 'src/renderer/src/services/targets.ts', 'src/renderer/src/services/session.ts', 'src/renderer/src/editor/create-editor.ts', 'src/renderer/src/editor/statement-preview.ts', 'src/renderer/src/editor/sql-quick-fixes.ts', 'src/shared/completion/expand-star.ts', 'src/renderer/src/editor/FormatProfileWidget.ts', 'src/renderer/src/services/sql-formatting.ts', 'src/renderer/src/settings/SqlFormattingStudio.tsx', 'src/renderer/src/settings/SqlFormattingPreview.tsx', 'src/shared/formatting/', 'src/shared/settings/sql-formatting.ts', 'src/main/sql-format-trust.ts', 'src/main/varia-format-config.ts', 'backend/Varia.Backend/Language/StatementScopeResolver.cs', 'backend/Varia.Backend/Language/TsqlDiagnosticService.cs', 'src/renderer/src/OpenTransactionPopover.tsx', 'src/renderer/src/services/safety-guard.ts', 'src/renderer/src/safety/SafetyGuardDialog.tsx', 'src/shared/safety/guardrails.ts', 'src/renderer/src/editor-groups/SqlDocumentTab.tsx', 'src/renderer/src/settings/EditorTabOptionsPreview.tsx', 'src/shared/query-history.ts', 'src/main/query-history-store.ts', 'src/renderer/src/services/query-history.ts', 'src/renderer/src/history/QueryHistoryPanel.tsx']
  },
  'query-hints': {
    title: 'Read query hints and revisit results',
    summary: 'Inspect SQL Server and BigQuery types, trace columns, preview CTEs, explore objects and revisit results, history and plans.',
    keywords: ['query hints', 'codelens', 'inlay', 'inline', 'ordinal', 'ORDER BY', 'GROUP BY', 'visibility', 'GoogleSQL', 'trace', 'INSERT', 'VALUES', 'UNION', 'wildcard', 'Expand *', 'foreign key', 'composite key', 'EXEC', 'CALL', 'arguments', 'decimal', 'outer join', 'window functions', 'ARRAY', 'STRUCT', 'UNNEST', 'implicit conversion', 'narrowing', 'overflow', 'CTE', 'CTE preview', 'temporary table', 'Peek', 'last run', 'duration', 'view results', 'view job', 'result metadata', 'describe output schema', 'dry run', 'scan cost', 'scan size', 'batch', 'script', 'child jobs', 'view in history', 'actual plan', 'estimated plan', 'check plan', 'execution plan',
      'appearance', 'color', 'opacity', 'font size', 'brackets', 'soft fill', 'alignment', 'label detail', 'brief', 'detailed',
      'object information', 'alias', 'JOIN', 'view retained results', 'view in query history', 'view BigQuery job', 'check BigQuery plan'],
    sections: [
      { id: 'read', title: 'Read labels beside a SELECT' },
      { id: 'choose', title: 'Choose which hints appear' },
      { id: 'review', title: 'Review and run one statement' },
      { id: 'revisit', title: 'Revisit a completed run' },
      { id: 'inspect', title: 'Inspect labels from the keyboard' },
      { id: 'schema', title: 'Explore schemas and references' },
      { id: 'trace', title: 'Check the order of imported columns' },
      { id: 'preview', title: 'Preview a common table expression' }
    ],
    related: ['run-query', 'query-output', 'bigquery'],
    commands: [
      { id: 'editor.showQueryHints', context: 'queryEditor' },
      { id: 'query.includeActualPlan', context: 'queryEditor' }, { id: 'query.estimatePlan', context: 'queryEditor' },
      { id: 'query.execute', context: 'queryEditor' },
      { id: 'editor.setQueryHintMode', context: 'queryEditor' },
      { id: 'editor.toggleQueryHints', context: 'queryEditor' },
      { id: 'editor.describeOutputSchema', context: 'queryEditor' },
      { id: 'editor.inspectQueryHints', context: 'queryEditor' },
      { id: 'editor.previewQueryCte', context: 'queryEditor' },
      { id: 'editor.traceQueryColumn', context: 'queryEditor' },
      { id: 'editor.inspectQueryTrace', context: 'queryEditor' },
      { id: 'editor.nextQueryTrace', context: 'queryEditor' },
      { id: 'editor.previousQueryTrace', context: 'queryEditor' },
      { id: 'editor.returnQueryTrace', context: 'queryEditor' },
      { id: 'editor.clearQueryTrace', context: 'queryEditor' },
      { id: 'developer.reloadWindow', context: 'workbench' }
    ],
    settings: ['textEditor.queryHints.enabled', 'textEditor.queryHints.outputType.mode', 'textEditor.queryHints.nullability.mode',
      'textEditor.queryHints.appearance.hideEditing', 'textEditor.queryHints.typingPause',
      'textEditor.queryHints.ordinal.mode', 'textEditor.queryHints.appearance.align', 'textEditor.queryHints.appearance.maxGap',
      'textEditor.queryHints.appearance.style', 'textEditor.queryHints.insertTarget.mode',
      'textEditor.queryHints.setMapping.mode', 'textEditor.queryHints.trace.mode', 'textEditor.queryHints.trace.trigger',
      'textEditor.queryHints.lineage.mode', 'textEditor.queryHints.setMapping.byName',
      'textEditor.queryHints.starCount.mode', 'textEditor.queryHints.starPreview.mode', 'textEditor.queryHints.starAction.mode',
      'textEditor.queryHints.argument.mode', 'textEditor.queryHints.argument.literalsOnly',
      'textEditor.queryHints.relationship.mode', 'textEditor.queryHints.partialKey.mode',
      'textEditor.queryHints.partialKey.predicate', 'textEditor.queryHints.insertTarget.implicit',
      'textEditor.queryHints.localInference', 'textEditor.queryHints.implicitConversion.mode', 'textEditor.queryHints.narrowing.mode',
      'textEditor.queryHints.narrowing.explicitCasts', 'textEditor.queryHints.narrowing.potential',
      'textEditor.queryHints.outputType.computed', 'textEditor.queryHints.outputType.aggregates', 'textEditor.queryHints.outputType.windows',
      'textEditor.queryHints.outputType.depth', 'textEditor.queryHints.nullability.states', 'textEditor.queryHints.nullability.origin', 'textEditor.queryHints.insertTarget.targetType', 'textEditor.queryHints.setMapping.typeDetail',
      'textEditor.queryHints.cteColumns.mode', 'textEditor.queryHints.cteReferences.mode', 'textEditor.queryHints.cteSchema.mode',
      'textEditor.queryHints.tempColumns.mode', 'textEditor.queryHints.tempReads.mode', 'textEditor.queryHints.tempWrites.mode',
      'textEditor.queryHints.tempSchema.mode', 'textEditor.queryHints.tempReads.countBy', 'textEditor.queryHints.objectKind.mode',
      'textEditor.queryHints.objectColumns.mode', 'textEditor.queryHints.objectIndexes.mode', 'textEditor.queryHints.objectPeek.mode',
      'textEditor.queryHints.appearance.objectSite', 'textEditor.queryHints.objectPeek.qualification',
      'textEditor.queryHints.resultSchema',
      'textEditor.queryHints.run.mode', 'textEditor.queryHints.run.readsOnly',
      'textEditor.queryHints.lastRun.mode', 'textEditor.queryHints.duration.mode', 'textEditor.queryHints.duration.detail', 'textEditor.queryHints.rowCount.mode',
      'textEditor.queryHints.viewResults.mode', 'textEditor.queryHints.viewJob.mode',
      'textEditor.queryHints.lastRun.includeBatch', 'textEditor.queryHints.duration.includeBatch', 'textEditor.queryHints.rowCount.includeBatch',
      'textEditor.queryHints.viewResults.includeBatch', 'textEditor.queryHints.viewJob.children', 'environment.queryHistory.enabled',
      'textEditor.queryHints.viewHistory.mode', 'textEditor.queryHints.viewHistory.includeBatch',
      'textEditor.queryHints.viewPlan.mode', 'textEditor.queryHints.viewPlan.kind', 'textEditor.queryHints.viewPlan.showJobId',
      'textEditor.queryHints.describeSchema.mode', 'textEditor.queryHints.describeSchema.inline', 'textEditor.queryHints.describedSchema',
      'textEditor.queryHints.scanBytes.mode', 'textEditor.queryHints.scanCost.mode', 'textEditor.queryHints.estimateDetails.mode',
      'textEditor.queryHints.estimatedSchema',
      'textEditor.queryHints.ctePreview.mode', 'textEditor.queryHints.ctePreview.rows', 'textEditor.queryHints.ctePreview.review'],
    gestures: [],
    sourceAreas: ['backend/Varia.Backend/Language/TsqlQueryHintInference.cs', 'backend/Varia.Backend/Language/GoogleSqlQueryHintExpressions.cs',
      'src/renderer/src/editor/query-hint-conversions.ts', 'backend/Varia.Backend/Language/TsqlQueryHintConversions.cs',
      'backend/Varia.Backend/Language/GoogleSqlQueryHintConversions.cs',
      'src/renderer/src/editor/QueryHintController.ts', 'src/renderer/src/editor/query-hint-projections.ts',
      'src/renderer/src/editor/query-hint-relationships.ts', 'backend/Varia.Backend/Language/QueryHintRelationships.cs',
      'src/renderer/src/editor/query-hint-mappings.ts', 'src/renderer/src/editor/query-hint-trace.ts', 'src/renderer/src/editor/query-hint-trace-view.ts',
      'src/renderer/src/editor/query-hint-inspection.ts', 'src/renderer/src/editor/query-hint-inspection-actions.ts',
      'src/renderer/src/languages/DescribeOutputService.ts', 'src/renderer/src/editor/query-hint-estimates.ts',
      'src/renderer/src/services/query-run-plans.ts', 'src/renderer/src/services/query-history.ts', 'backend/Varia.Backend/SqlService.EstimatedPlans.cs',
      'src/renderer/src/editor/query-hint-runs.ts', 'src/renderer/src/services/query-run-evidence.ts', 'backend/Varia.Backend/QueryRunEvidence.cs', 'backend/Varia.Backend/QueryRunEvidence.Batches.cs',
      'src/renderer/src/editor/query-hint-cte.ts', 'src/shared/query-hints/cte-preview.ts',
      'src/renderer/src/bigquery/BigQueryPlanService.ts', 'backend/Varia.Backend/BigQuery/BigQueryJobPlan.cs',
      'src/renderer/src/editor/query-hint-renderer.ts', 'src/shared/settings/query-hints.ts', 'src/renderer/src/settings/QueryHintOptions.tsx',
      'src/renderer/src/settings/QueryHintAppearance.tsx', 'src/shared/settings/query-hint-appearance.ts', 'src/shared/theme/query-hints.ts']
  },
  'query-output': {
    title: 'Keep each query with its output', summary: 'Show two queries side by side, resize their output and find missing results, messages or plans.',
    keywords: ['per-editor', 'hidden', 'toggle', 'switch', 'focus', 'below', 'right', 'position', 'split', 'window', 'popout', 'divider', 'status bar', 'execution plan', 'client statistics', 'unread'],
    sections: [
      { id: 'find', title: 'Show or hide output' },
      { id: 'arrange', title: 'Arrange editors and resize output' },
      { id: 'views', title: 'Find a missing view' },
      { id: 'release', title: 'Keep a copy or release results' }
    ],
    related: ['run-query', 'results', 'multi-server-query', 'bigquery'],
    commands: [
      { id: 'view.toggleResultsPane', context: 'queryEditor' }, { id: 'window.switchPane', context: 'queryEditor' },
      { id: 'editor.splitRight', context: 'queryEditor' }, { id: 'editor.moveToNewWindow', context: 'queryEditor' },
      { id: 'editor.moveToMainWindow', context: 'queryEditor' }, { id: 'view.toggleOutputPosition', context: 'queryEditor' },
      { id: 'window.results', context: 'queryEditor' }, { id: 'window.messages', context: 'queryEditor' },
      { id: 'query.estimatePlan', context: 'queryEditor' }, { id: 'query.includeActualPlan', context: 'queryEditor' },
      { id: 'query.includeLivePlan', context: 'queryEditor' }, { id: 'window.plan', context: 'queryEditor' },
      { id: 'query.includeClientStatistics', context: 'queryEditor' }, { id: 'window.statistics', context: 'queryEditor' },
      { id: 'output.saveResultsAs', context: 'resultsGrid' }, { id: 'output.copyAsSqlInsert', context: 'resultsGrid' },
      { id: 'output.closeResult', context: 'resultsGrid' },
      { id: 'output.closeResults', context: 'resultsGrid' }, { id: 'window.planHistory', context: 'workbench' }
    ],
    settings: ['textEditor.statusBar.queryWindow', 'textEditor.statusBar.location'], gestures: [],
    sourceAreas: [
      'src/renderer/src/services/query-output.ts', 'src/renderer/src/results/QuerySplit.tsx',
      'src/shared/results/text-writer.ts', 'backend/Varia.Backend/Results/ResultTextWriter.cs', 'backend/Varia.Backend/Results/ResultTextWriter.BigQuery.cs',
      'src/renderer/src/results/OutputPane.tsx', 'src/renderer/src/results/output-split.ts',
      'src/renderer/src/results/output-view.ts', 'src/renderer/src/contributions/output-commands.ts',
      'src/renderer/src/contributions/output-focus.ts', 'src/renderer/src/contributions/output.ts',
      'src/renderer/src/contributions/notifications.ts', 'src/renderer/src/editor-groups/EditorArea.tsx',
      'src/shared/settings/status-bar.ts', 'src/renderer/src/statistics/ClientStatisticsPane.tsx'
    ]
  },
  results: {
    title: 'Work with query results', summary: 'Sort and filter returned rows, select cells and copy with confidence.',
    keywords: ['grid', 'copy', 'headers', 'sort', 'filter', 'selection', 'tabs', 'stacked', 'layout', 'pivot', 'comparison', 'baseline', 'cross-tab', 'name', '#Name', 'SQL IN', 'INSERT INTO', 'Markdown', 'Excel', 'xlsx', 'pin', 'freeze', 'columns', 'hide', 'reorder', 'jump'],
    sections: [{ id: 'browse', title: 'Explore returned rows' }, { id: 'layout', title: 'Move between results' }, { id: 'select', title: 'Select and copy' }, { id: 'limits', title: 'Know the limits' }],
    related: ['run-query', 'query-output', 'bigquery'], commands: [{ id: 'view.toggleResultsPane', context: 'queryEditor' }, { id: 'window.switchPane', context: 'queryEditor' }, { id: 'view.toggleOutputPosition', context: 'queryEditor' }, { id: 'output.nextResult', context: 'workbench' }, { id: 'output.previousResult', context: 'workbench' }, { id: 'output.goToResult', context: 'workbench' }, { id: 'output.goToResult1', context: 'resultsGrid' }, { id: 'output.goToLastResult', context: 'resultsGrid' }, { id: 'output.toggleResultsTabs', context: 'workbench' }, { id: 'output.toggleCellPreview', context: 'workbench' }, { id: 'output.toggleCellPreviewLeft', context: 'workbench' }, { id: 'output.toggleProfileLeft', context: 'workbench' }, { id: 'output.columnPicker', context: 'resultsGrid' }, { id: 'output.pinColumn', context: 'resultsGrid' }, { id: 'output.pinColumnsUpToHere', context: 'resultsGrid' }, { id: 'output.unpinAllColumns', context: 'resultsGrid' }, { id: 'output.hideColumn', context: 'resultsGrid' }, { id: 'output.showAllColumns', context: 'resultsGrid' }, { id: 'output.filterSelection', context: 'resultsGrid' }, { id: 'output.filterColumnValues', context: 'resultsGrid' }, { id: 'output.copy', context: 'resultsGrid' }, { id: 'output.copyWithHeaders', context: 'resultsGrid' }, { id: 'output.saveResultsAs', context: 'resultsGrid' }, { id: 'output.exportAllExcel', context: 'resultsGrid' }, { id: 'output.pinBaseline', context: 'resultsGrid' }, { id: 'output.compareMatch', context: 'workbench' }, { id: 'output.compareNextDifference', context: 'comparisonGrid' }, { id: 'output.comparePreviousDifference', context: 'comparisonGrid' }, { id: 'output.compareGoToPossibleMatch', context: 'workbench' }, { id: 'query.cancel', context: 'queryEditor' }],
    settings: ['queryResults.grid.layout', 'queryResults.grid.columnProfilePosition', 'queryResults.grid.columnProfileWidth', 'queryResults.grid.cellPreviewPosition', 'queryResults.grid.cellPreviewWidth', 'queryResults.compare.layout', 'queryResults.compare.rows', 'queryResults.grid.copyColumnHeaders', 'queryResults.grid.copyMultiline', 'queryResults.grid.saveColumnHeaders', 'queryResults.grid.discardResults', 'queryResults.bigQuery.residence'], gestures: ['grid.addToSelection'],
    sourceAreas: ['src/renderer/src/results', 'src/renderer/src/grid/ResultGrid.tsx', 'src/renderer/src/grid/ResultsTabs.tsx', 'src/renderer/src/grid/ResultsPicker.tsx', 'src/renderer/src/grid/column-layout.ts', 'src/renderer/src/grid/ColumnPickerPopover.tsx', 'src/main/results-jobs.ts', 'src/shared/settings/query-results.ts', 'backend/Varia.Backend/Results/ResultPacker.cs', 'backend/Varia.Backend/Results/ResultStore.Baselines.cs']
  },
  'sql-server-agent': {
    title: 'Schedule work with SQL Server Agent', summary: 'Watch jobs run, read their history, and create or change jobs, schedules and alerts.',
    keywords: ['Agent', 'job', 'jobs', 'schedule', 'step', 'history', 'analytics', 'median', 'p90', 'compare', 'diff', 'promote', 'copy', 'Job Activity Monitor', 'Fleet', 'suspend', 'restore', 'maintenance', 'snapshot', 'alert', 'operator', 'proxy', 'credential', 'error log', 'SQL Server Logs', 'Management', 'msdb', 'overview', 'health check', 'category'],
    sections: [{ id: 'find', title: 'Find SQL Server Agent' }, { id: 'watch', title: 'Watch jobs and read history' }, { id: 'jobs', title: 'Create and change jobs' }, { id: 'objects', title: 'Alerts, operators and proxies' }, { id: 'trouble', title: 'If Agent is unavailable' }],
    related: ['connect', 'run-query'],
    commands: [{ id: 'agent.jobActivity', context: 'workbench' }, { id: 'agent.fleetJobActivity', context: 'workbench' }, { id: 'agent.suspendJobs', context: 'workbench' }, { id: 'agent.viewHistory', context: 'workbench' }, { id: 'server.viewErrorLog', context: 'workbench' }, { id: 'server.recycleErrorLog', context: 'workbench' }, { id: 'agent.newJob', context: 'workbench' }, { id: 'agentJob.save', context: 'workbench' }, { id: 'agent.createJobLike', context: 'workbench' }, { id: 'agent.compareJob', context: 'workbench' }, { id: 'agent.copyJobToServer', context: 'workbench' }, { id: 'agent.changeJobCategory', context: 'workbench' }, { id: 'agent.schedules', context: 'workbench' }, { id: 'agent.newAlert', context: 'workbench' }, { id: 'agent.newOperator', context: 'workbench' }, { id: 'agent.newProxy', context: 'workbench' }, { id: 'explorer.startAgent', context: 'workbench' }, { id: 'agent.overview', context: 'workbench' }],
    settings: ['liveData.fleetMaxServers', 'liveData.fleetPollIntervalSeconds'], gestures: [],
    sourceAreas: ['src/shared/agent/', 'src/shared/actions/agent-job.ts', 'src/renderer/src/agent/', 'src/renderer/src/contributions/agent.ts', 'src/shared/explorer/catalog.ts', 'backend/Varia.Backend/Agent/', 'docs/sql-server-agent.md']
  },
  'activity-monitor': {
    title: 'Watch live workload in Activity Monitor',
    summary: 'Inspect active sessions, blocking, resource waits, file I/O, live and cached execution plans, TempDB space, memory clerks, manual buffer pool snapshots, Query Store regressions and recent deadlock graphs.',
    keywords: ['Activity Monitor', 'processes', 'sessions', 'blocking', 'waits', 'file I/O', 'expensive queries', 'live plan', 'cached plan', 'TempDB', 'memory clerks', 'buffer pool', 'TF 7412', 'MAXDOP 1', 'Query Store', 'regressed queries', 'forced plan', 'plan comparison', 'deadlock', 'deadlocks', 'xdl', 'system_health', 'victim'],
    sections: [
      { id: 'open', title: 'Open and control Activity Monitor' },
      { id: 'plans', title: 'Inspect live and cached execution plans' },
      { id: 'tempdb', title: 'Watch TempDB, memory clerks and buffer pool' },
      { id: 'query-store', title: 'Inspect Query Store regressions and forced plans' },
      { id: 'deadlocks', title: 'Investigate deadlocks and .xdl files' }
    ],
    related: ['connect', 'run-query', 'sql-server-agent'],
    commands: [
      { id: 'activity.open', context: 'workbench' },
      { id: 'activity.togglePause', context: 'workbench' },
      { id: 'activity.refresh', context: 'workbench' },
      { id: 'activity.sessionDetails', context: 'workbench' },
      { id: 'activity.viewLivePlan', context: 'workbench' },
      { id: 'activity.viewCachedPlan', context: 'workbench' },
      { id: 'queryStore.open', context: 'workbench' },
      { id: 'deadlocks.recent', context: 'workbench' },
      { id: 'deadlocks.openFile', context: 'workbench' }
    ],
    settings: ['activityMonitor.refreshIntervalSeconds', 'activityMonitor.primaryPane', 'activityMonitor.secondaryPane'],
    gestures: [],
    sourceAreas: ['src/shared/activity/', 'src/renderer/src/activity/', 'src/renderer/src/contributions/activity.ts', 'backend/Varia.Backend/Activity/', 'src/shared/query-store/', 'src/renderer/src/query-store/', 'src/renderer/src/contributions/query-store.ts', 'backend/Varia.Backend/QueryStore/', 'backend/Varia.Backend/Actions/QueryStoreActions.cs', 'src/shared/deadlocks/', 'src/renderer/src/deadlocks/', 'src/renderer/src/contributions/deadlocks.ts', 'docs/activity-monitor.md', 'docs/query-store.md', 'docs/deadlock-viewer.md']
  },
  'multi-server-query': {
    title: 'Run queries across multiple servers',
    summary: 'Select several SQL Servers or BigQuery projects, pick a run mode, or compare both engines side by side.',
    keywords: ['multi-server', 'multiple servers', 'cross-engine', 'transaction', 'fire and forget', 'combined', 'summary', 'read-only', 'dialect', 'BigQuery', 'SQL Server', 'compare', 'schema diff', 'object diff'],
    sections: [
      { id: 'select', title: 'Select servers in Object Explorer' },
      { id: 'modes', title: 'Choose a run mode' },
      { id: 'cross-engine', title: 'Query SQL Server and BigQuery together' },
      { id: 'results', title: 'Read Summary, Combined and Messages' }
    ],
    related: ['run-query', 'bigquery', 'query-output', 'results'],
    commands: [
      { id: 'explorer.toggleMultiSelect', context: 'explorerServer' },
      { id: 'explorer.newMultiServerQuery', context: 'workbench' },
      { id: 'explorer.newCrossEngineQuery', context: 'workbench' },
      { id: 'explorer.compareWith', context: 'workbench' },
      { id: 'query.execute', context: 'queryEditor' },
      { id: 'query.cancel', context: 'queryEditor' },
      { id: 'output.compare', context: 'resultsGrid' }
    ],
    settings: ['queryExecution.executionTimeout', 'queryExecution.bigQuery.costThreshold', 'queryResults.grid.layout'],
    gestures: ['explorer.addToSelection'],
    sourceAreas: [
      'src/shared/multi-query.ts',
      'src/renderer/src/MultiTargetPopover.tsx',
      'src/renderer/src/CrossEngineEditor.tsx',
      'src/renderer/src/dialogs/MultiExecuteDialog.tsx',
      'src/renderer/src/results/MultiRunSummary.tsx',
      'src/renderer/src/editor-groups/server-drop.ts',
      'src/renderer/src/diff/',
      'backend/Varia.Backend/MultiQuery/',
      'docs/multi-server-query.md'
    ]
  },
  'ssis-studio': {
    title: 'Build and deploy with SSIS Studio',
    summary: 'Follow the visual end-to-end SSIS Studio workflow: create Clean-Git projects, open any package losslessly on Windows/macOS/Linux, design with the Toolbox and Schema Propagation, run via Local Windows, Local .NET Cross-Platform, Remote Windows Host or Hybrid Split, inspect Portability and Plugins, lint and diff changes, and check Visual Studio SSDT compatibility.',
    keywords: [
      'SSIS', 'SSIS Studio', 'SSDT', 'Visual Studio', 'round-trip', 'compatibility', 'DTExec', 'DPAPI', '27123',
      'Toolbox', 'dtsx', 'dtproj', 'sln', 'slnx', 'ispac', 'SSISDB', 'Control Flow', 'Data Flow',
      'Properties', 'Property Grid', 'ProtectionLevel',
      'Column Lineage', 'Schema Propagation', 'Expression Editor', 'Script Task', 'Linked Scripts', 'shared-scripts',
      'Solution Library', 'Blueprint', 'Roslyn', 'Workspace Trust', 'Clean Git', 'Vault',
      'Pause at Start', 'Data Viewer', 'Solution Search', 'Find All References',
      'Environment Matrix', 'Semantic Diff', 'Git Diff', 'PR Diff', 'Heat Map', 'Gantt',
      'Environment Editor', 'Clone Environment', 'Parameter Bindings', 'Execute Package Presets',
      'Timeline', 'Linter', 'Validate Package',
      'cross-platform', 'macOS', 'Linux', 'portability', 'Portability Drawer', 'PORT000',
      'Varia.Ssis.Engine', 'Varia.Ssis.Runner', 'varia-ssis-run', 'VariaRemoteHostService',
      'Remote Execution Host', 'mTLS', 'SSH tunnel', 'Hybrid Split', 'Tier 1', 'Tier 2',
      'Remote Extension', 'RemoteApp', 'WinForms', 'ManagedDTS', 'Plugin', 'plugins.lock.json', 'Tier A', 'Tier B',
      'Multi-Solution', 'Favorites', 'Tab Coloring', 'Split Editor', 'Pinned Tabs', 'Popout Windows', 'Hot Exit', 'Resizable Panels'
    ],
    sections: [
      { id: 'overview', title: 'End-to-end workflow and workspace switch' },
      { id: 'projects', title: '1. Create, load and trust projects' },
      { id: 'design', title: '2. Design with Toolbox and Data Flow' },
      { id: 'reuse', title: '3. Shared scripts and cross-project blueprints' },
      { id: 'run', title: '4. Cross-platform and Remote Host runs' },
      { id: 'analyze', title: '5. Search, Linter, Env Matrix and Git Diff' },
      { id: 'deploy', title: '6. Build .ispac and deploy to SSISDB' },
      { id: 'catalog-ops', title: '7. Manage SSISDB environments, bindings and presets' },
      { id: 'ssdt-compat', title: 'Visual Studio SSDT and cross-platform compatibility' }
    ],
    related: ['connect', 'run-query', 'sql-server-agent'],
    commands: [
      { id: 'workspace.toggle', context: 'ssisStudio' },
      { id: 'ssisStudio.openSolution', context: 'workbench' },
      { id: 'ssisStudio.newProject', context: 'workbench' },
      { id: 'ssisStudio.openStandalone', context: 'workbench' },
      { id: 'ssisStudio.manageVault', context: 'workbench' },
      { id: 'ssisStudio.manageRemoteHosts', context: 'workbench' },
      { id: 'ssisStudio.closeSolution', context: 'workbench' },
      { id: 'ssisStudio.stopPackage', context: 'ssisStudio' },
      { id: 'ssisCanvas.editScript', context: 'ssisStudio' },
      { id: 'ssisWindow.properties', context: 'ssisStudio' },
      { id: 'ssisWindow.columnLineage', context: 'ssisStudio' },
      { id: 'ssisCanvas.saveAsBlueprint', context: 'ssisStudio' },
      { id: 'ssisCanvas.insertBlueprint', context: 'ssisStudio' },
      { id: 'ssisCanvas.detachScriptToLocalCopy', context: 'ssisStudio' },
      { id: 'ssis.findInSolution', context: 'ssisStudio' },
      { id: 'ssis.findAllReferences', context: 'ssisStudio' },
      { id: 'workbench.search', context: 'ssisStudio' },
      { id: 'ssisStudio.compareGitDiff', context: 'ssisStudio' },
      { id: 'ssisCanvas.attachDataViewer', context: 'ssisStudio' },
      { id: 'ssisDataViewer.find', context: 'ssisDataViewer' },
      { id: 'ssis.newFolder', context: 'workbench' },
      { id: 'ssis.newEnvironment', context: 'workbench' },
      { id: 'ssis.cloneEnvironment', context: 'workbench' },
      { id: 'ssis.editParameterBinding', context: 'workbench' },
      { id: 'ssis.executePackage', context: 'workbench' },
      { id: 'ssis.openExecution', context: 'ssisOperationsGrid' },
      { id: 'ssis.openRunTab', context: 'workbench' },
      { id: 'ssis.openRunBeside', context: 'workbench' },
      { id: 'ssis.stopOperation', context: 'workbench' },
      { id: 'ssis.compareExecutions', context: 'workbench' }
    ],
    settings: ['ssisStudio.enabled'],
    gestures: ['ssisLibrary.insertCopy'],
    sourceAreas: [
      'src/shared/ssis-studio/',
      'src/shared/settings/ssis-studio.ts',
      'src/main/ssis-studio/',
      'src/main/ssis-recent.ts',
      'src/main/session-store.ts',
      'src/main/ssis-runner/',
      'src/main/ssis-workspace-trust.ts',
      'src/main/ssis-project-vault.ts',
      'src/renderer/src/ssis-studio/',
      'src/renderer/src/ssis/SsisEnvironmentEditor.tsx',
      'src/renderer/src/ssis/SsisExecutePackage.tsx',
      'src/renderer/src/ssis/SsisExecutePackageService.ts',
      'src/renderer/src/ssis/SsisExecutionCompare.tsx',
      'src/renderer/src/ssis/SsisPropertiesService.ts',
      'src/shared/ssis/execution-compare.ts',
      'src/shared/ssis/presets.ts',
      'src/main/ssis-presets-store.ts',
      'src/renderer/src/help/SsisGuideVisuals.tsx',
      'backend/Varia.Ssis.Core/',
      'backend/Varia.Ssis.Engine/',
      'backend/Varia.Ssis.Engine.DtsFacade/',
      'backend/Varia.Ssis.Runner/',
      'backend/Varia.SsisRemoteHost/',
      'backend/Varia.Ssis.ScriptLangHost/',
      'backend/Varia.SsisHost/',
      'docs/ssis-studio.md',
      'docs/remote-ssis-host.md'
    ]
  }
} as const satisfies Record<string, GuideMetadata>
export type GuideId = keyof typeof guideCatalog
export const guideIds = Object.keys(guideCatalog) as GuideId[]
export const isGuideId = (id: unknown): id is GuideId => typeof id === 'string' && Object.hasOwn(guideCatalog, id)
export const guideMetadata = (id: GuideId): GuideMetadata => guideCatalog[id]
export const matchingGuides = (search: string): readonly GuideId[] => {
  const words = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return guideIds.filter(id => {
    const guide = guideMetadata(id), text = [guide.title, guide.summary, ...guide.keywords, ...guide.sections.map(section => section.title)].join(' ').toLocaleLowerCase()
    return words.every(word => text.includes(word))
  })
}
