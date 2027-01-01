import { z } from 'zod'
import { maxSafetyScriptCharacters, safetyCategories, type ClassifySafetyResult } from '../shared/safety/guardrails'
import { ctePreviewLimits, verifiedCteRead } from '../shared/query-hints/cte-preview'
import { queryRunHintsSchema, validateRunResult } from '../shared/query-hints/run-evidence'
import { lineMapSchema, resolveStatementResultSchema } from '../shared/statement-scope'
import { deleteProfileRequestSchema, formatSqlRequestSchema, formatSqlResultSchema, setScopedDefaultRequestSchema, sqlFormatProfileSchema } from '../shared/formatting'
import { planParseSchema, planDocumentSchema } from '../shared/plans'
import { estimatedPlanRequestSchema, estimatedPlanResultSchema, validateEstimateScope } from '../shared/estimated-plans'
import { queryParseRequestSchema, queryParseResultSchema, tooLargeParseScript } from '../shared/query-parse'
import { indexChangedMaxItems, indexStoreConfigureModes, type RpcMethod } from '../shared/contracts'
import { bigQueryDryRunRequestSchema, bigQueryDryRunResultSchema, editorEstimateSchema } from '../shared/bigquery/dry-run'
import { bigQueryQueryParametersSchema } from '../shared/bigquery/parameters'
import { resultsRemoteQuerySchema } from '../shared/bigquery/remote-view'
import { bigQueryPreviewTargetSchema, bigQueryPropertiesRequestSchema, bigQueryPropertiesSchema } from '../shared/bigquery/objects'
import { jobKeySchema, queryAttachParamsSchema } from '../shared/bigquery/jobs'
import { bigQuerySessionInfoSchema } from '../shared/bigquery/session'
import { jobHistoryCancelResultSchema, jobHistoryDetailsSchema, jobHistoryGetParamsSchema, jobHistoryJobParamsSchema } from '../shared/bigquery/history'
import { bigQueryJobPlanParamsSchema, bigQueryJobPlanResultSchema } from '../shared/bigquery/plan'
import { bigQueryCopyToTableParamsSchema, bigQueryCopyToTableResultSchema } from '../shared/bigquery/copy'
import { bigQueryWindowedProfileParamsSchema, bigQueryWindowedProfileResultSchema } from '../shared/bigquery/windowed-profile'
import { bigQueryAccountSchema, bigQueryConnectionProjectsParamsSchema, bigQueryDatasetSchema, bigQueryCredentialParamsSchema, bigQueryProjectListSchema, bigQueryProjectsParamsSchema, changePasswordParamsSchema, connectionOptionsSchema, providerConnectionOptionsSchema } from '../shared/connections'
import { environmentSchema } from '../shared/environments'
import { networkLimits, normalizeProxyServer, proxySignInLimits } from '../shared/network'
import { providerIds } from '../shared/providers'
import { connectionPrincipalIdSchema } from './connection-principal'
import { maxScriptCharacters } from '../shared/files/session'
import { limits } from '../shared/ipc/wire/protocol'
import { backendDescriptorSchema, refusedResultNameChars, resultNameChars } from '../shared/ipc/descriptors'
import { localTableLimits } from '../shared/results/local-table'
import { dependenciesParamsSchema, explorerChildrenParamsSchema, peekDefinitionParamsSchema, peekDependenciesParamsSchema, peekParamsSchema } from '../shared/explorer/schema.ts'
import { bigQueryIndexEstimateRequestSchema, bigQueryIndexEstimateResultSchema, objectIndexParamsSchema, objectIndexStatusParamsSchema, objectSearchCloseParamsSchema, objectSearchLimits, objectSearchMoreParamsSchema, objectSearchParamsSchema } from '../shared/explorer/search.ts'
import { languageHydrateRequestSchema, languageHydrateResultSchema, languageLookupRequestSchema, languageLookupResultSchema } from '../shared/language-lookup.ts'
import { scriptRequestSchema } from '../shared/scripting/schema.ts'
import { actionDescribeSchema, actionExecuteRequestSchema, actionExecuteResultSchema, actionScriptRequestSchema } from '../shared/actions/schema.ts'
import { ssisCatalogSetupSchema, ssisDescribeSchema, ssisExecuteSchema, ssisExecutionSchema, ssisPackageRunsSchema } from '../shared/ssis/schema.ts'
import { activityBufferPoolSnapshotRequestSchema, activityDetailsRequestSchema, activityKillRequestSchema, activitySessionPlanRequestSchema } from '../shared/activity/schema.ts'
import { queryStoreQueryRequestSchema } from '../shared/query-store/schema.ts'
import { deadlocksGetRequestSchema, deadlocksGetResultSchema, deadlocksListRequestSchema, deadlocksListResultSchema } from '../shared/deadlocks/schema.ts'
import { agentProfileResultSchema, agentProfileSchema } from '../shared/agent/profile.ts'
import { agentHistoryMessageResultSchema, agentHistoryMessageSchema } from '../shared/agent/history.ts'
import { agentCounterValuesResultSchema, agentCounterValuesSchema } from '../shared/actions/agent-alert.ts'
import { agentErrorLogsResultSchema, agentErrorLogsSchema } from '../shared/agent/error-log.ts'
import { languageParseResultSchema, languageParseSchema } from '../shared/agent/parse.ts'
import { languageCloseSchema, languageRequestSchema, languageCompleteRequestSchema, languageHoverRequestSchema, languageDiagnosticsRequestSchema, languageCompletionsSchema, languageHoverSchema, languageStatusSchema, languageRefreshRequestSchema, languageRefreshResultSchema, languageDiagnosticResultSchema, languageDefinitionSchema } from '../shared/language-service'
import { matchesQueryHintsRequest, queryHintsRequestSchema, queryHintsResultSchema, type QueryHintsResult } from '../shared/query-hints/ipc'
import { describeOutputRequestSchema, describeOutputResultSchema, matchesDescribeRequest, type DescribeOutputResult } from '../shared/query-hints/describe'
export {
  queryHistoryClearSchema,
  queryHistoryDeleteSchema,
  queryHistoryEntryIdSchema,
  queryHistoryGetSchema,
  queryHistoryListSchema,
  queryHistoryRecordSchema,
  queryHistoryTogglePinSchema
} from '../shared/query-history'

// Identifiers are used verbatim by the backend, so they are never trimmed here (a database may be named ' x').
const name = z.string().min(1).max(128).refine(value => value.trim().length > 0)
export { maxScriptCharacters, deleteProfileRequestSchema, formatSqlRequestSchema, formatSqlResultSchema, setScopedDefaultRequestSchema, sqlFormatProfileSchema }
const tooLargeScript = 'The script is too large to execute (limit: 1,000,000 characters). Execute a smaller selection.'
const connectionId = z.uuid()
const database = name
// A BigQuery dataset id (src/shared/connections.ts); SQL Server refuses one (methods.ts, queryOptionsAllow).
const dataset = bigQueryDatasetSchema
const lineNumber = z.number().int().min(1).max(1_000_000)
const hiddenMultiControl = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const multiQueryTargetSchema = z.object({
  targetKey: z.string().min(1).max(64).refine(value => value.trim().length > 0 && !hiddenMultiControl.test(value)),
  connectionId,
  label: z.string().min(1).max(128).refine(value => value.trim().length > 0 && !hiddenMultiControl.test(value)),
  environment: environmentSchema.optional(),
  database: database.optional(),
  dataset: dataset.optional(),
  noDefaultDataset: z.literal(true).optional(),
  maximumBytesBilled: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional()
}).strict()
  .refine(target => target.database === undefined || (target.dataset === undefined && target.noDefaultDataset === undefined && target.maximumBytesBilled === undefined), 'A target cannot mix SQL Server and BigQuery options.')
  .refine(target => !(target.dataset !== undefined && target.noDefaultDataset), 'A target cannot name both a dataset and no default dataset.')

const multiQueryScriptsSchema = z.object({
  sqlserver: z.string().min(1).max(maxScriptCharacters, tooLargeScript).refine(value => value.trim().length > 0),
  bigquery: z.string().min(1).max(maxScriptCharacters, tooLargeScript).refine(value => value.trim().length > 0)
}).strict().refine(scripts => Buffer.byteLength(scripts.sqlserver, 'utf8') + Buffer.byteLength(scripts.bigquery, 'utf8') <= 3_000_000, tooLargeScript)

const multiQueryStartLinesSchema = z.object({
  sqlserver: lineNumber.optional(),
  bigquery: lineNumber.optional()
}).strict()

const queryExecuteMultiSchema = z.object({
  queryId: z.uuid(),
  sessionId: z.uuid(),
  jobKey: jobKeySchema.optional(),
  mode: z.enum(['transaction', 'fireAndForget', 'crossEngineReadOnly']),
  targets: z.array(multiQueryTargetSchema).min(1).max(32)
    .refine(targets => new Set(targets.map(target => target.connectionId)).size === targets.length, 'Targets must use distinct connections.')
    .refine(targets => new Set(targets.map(target => target.targetKey)).size === targets.length, 'Target keys must be distinct.'),
  sql: z.string().min(1).max(maxScriptCharacters, tooLargeScript).refine(value => value.trim().length > 0).optional(),
  startLine: lineNumber.optional(),
  startColumn: lineNumber.optional(),
  scripts: multiQueryScriptsSchema.optional(),
  startLines: multiQueryStartLinesSchema.optional(),
  sequential: z.boolean().optional(),
  preflightDryRun: z.boolean().optional(),
  autoCombine: z.boolean().optional(),
  stopOnError: z.boolean().optional(),
  timeoutSeconds: z.number().int().min(0).max(86400),
  maxRows: z.number().int().min(0).max(limits.maxRows),
  maxResultSets: z.number().int().min(limits.maxResultSets.min).max(limits.maxResultSets.max).optional(),
  maxTextChars: z.number().int().min(limits.cell.min).max(limits.cell.maxText).optional(),
  maxDocumentChars: z.number().int().min(limits.cell.min).max(limits.cell.maxDocument).optional(),
  maxBinaryBytes: z.number().int().min(limits.cell.min).max(limits.cell.maxBinary).optional(),
  discardResults: z.boolean().optional(),
  prices: z.boolean().optional(),
  residence: z.enum(['automatic', 'memory', 'windowed']).optional(),
  windowCacheMiB: z.number().int().min(16).max(4096).optional(),
  readOnly: z.boolean().optional(),
  allowDeclareInReadOnly: z.boolean().optional()
}).strict()
  .refine(params => params.mode === 'crossEngineReadOnly'
    ? params.scripts !== undefined && params.sql === undefined && params.startLine === undefined && params.startColumn === undefined
    : params.sql !== undefined && params.scripts === undefined && params.startLines === undefined, 'Execution payload must match the multi-server mode.')
  .refine(params => params.sequential === undefined || params.mode === 'fireAndForget', 'Sequential execution applies only to Fire and Forget.')
  .refine(params => params.stopOnError === undefined || params.mode === 'fireAndForget', 'Stop on error applies only to Fire and Forget.')

export const requestSchemas = {
  'language.status': z.object({}).strict(),
  'language.complete': languageCompleteRequestSchema,
  'language.hover': languageHoverRequestSchema,
  'language.diagnostics': languageDiagnosticsRequestSchema,
  'language.queryHints': queryHintsRequestSchema,
  'language.describeOutput': describeOutputRequestSchema,
  'language.refresh': languageRefreshRequestSchema,
  'language.close': languageCloseSchema,
  'language.definition': languageRequestSchema,
  'plans.parse': planParseSchema,
  'plans.estimate': estimatedPlanRequestSchema,
  'system.health': z.object({}).strict(),
  // Either engine's options; main adds BigQuery's credential material before sending (never from the renderer).
  'connections.connect': providerConnectionOptionsSchema,
  'connections.databases': providerConnectionOptionsSchema,
  'connections.changePassword': changePasswordParamsSchema,
  'connections.preview': connectionOptionsSchema,
  'connections.discover': z.object({ scope: z.enum(['local', 'network']) }).strict(),
  'connections.disconnect': z.object({ connectionId }).strict(),
  'bigquery.account': bigQueryCredentialParamsSchema,
  'bigquery.projects': bigQueryProjectsParamsSchema,
  'bigquery.connectionProjects': bigQueryConnectionProjectsParamsSchema,
  'bigquery.dryRun': bigQueryDryRunRequestSchema,
  'bigquery.properties': bigQueryPropertiesRequestSchema,
  'bigquery.jobs.get': jobHistoryGetParamsSchema,
  'bigquery.jobs.cancel': jobHistoryJobParamsSchema,
  'bigquery.jobs.plan': bigQueryJobPlanParamsSchema,
  'bigquery.copyToTable': bigQueryCopyToTableParamsSchema,
  'bigquery.windowedProfile': bigQueryWindowedProfileParamsSchema,
  'bigquery.resetSessionDefaults': z.object({ connectionId, sessionId: z.uuid() }).strict(),
  'bigquery.indexEstimate': bigQueryIndexEstimateRequestSchema,
  'connections.identity': z.object({}).strict(),
  'databases.list': z.object({ connectionId }).strict(),
  'tables.columns': z.object({ connectionId, database, schema: name, name }).strict(),
  'query.execute': z.object({
    runHints: queryRunHintsSchema.optional(),
    connectionId, sessionId: z.uuid(), database: database.optional(), dataset: dataset.optional(), noDefaultDataset: z.literal(true).optional(), sql: z.string().min(1).max(maxScriptCharacters, tooLargeScript), queryId: z.uuid(),
    startLine: z.number().int().min(1).max(1_000_000).optional(), startColumn: z.number().int().min(1).max(1_000_000).optional(),
    maxRows: z.number().int().min(0).max(limits.maxRows), maxResultSets: z.number().int().min(limits.maxResultSets.min).max(limits.maxResultSets.max).optional(),
    maxTextChars: z.number().int().min(limits.cell.min).max(limits.cell.maxText).optional(), maxDocumentChars: z.number().int().min(limits.cell.min).max(limits.cell.maxDocument).optional(), maxBinaryBytes: z.number().int().min(limits.cell.min).max(limits.cell.maxBinary).optional(),
    timeoutSeconds: z.number().int().min(0).max(86400), stopOnError: z.boolean().optional(), includeActualPlan: z.boolean().optional(), includeClientStatistics: z.boolean().optional(), includeLivePlan: z.boolean().optional(), discardResults: z.boolean().optional(),
    maximumBytesBilled: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(), prices: z.boolean().optional(), preview: bigQueryPreviewTargetSchema.optional(),
    residence: z.enum(['automatic', 'memory', 'windowed']).optional(), windowCacheMiB: z.number().int().min(16).max(4096).optional(), jobKey: jobKeySchema.optional(),
    noSession: z.literal(true).optional(), probeTransactionFallback: z.boolean().optional(), readOnly: z.boolean().optional(), allowDeclareInReadOnly: z.boolean().optional(), lineMap: lineMapSchema.optional(),
    parameters: bigQueryQueryParametersSchema.optional()
  }).strict().refine(params => !(params.dataset !== undefined && params.noDefaultDataset), 'A query cannot name both a dataset and no default dataset.'),
  'query.executeMulti': queryExecuteMultiSchema,
  'query.parse': queryParseRequestSchema,
  'query.cancel': z.object({ queryId: z.uuid(), detach: z.literal(true).optional(), closeId: z.uuid().optional() }).strict().refine(args => !args.detach || !args.closeId),
  // A BigQuery job by its reference (docs/bigquery.md, Re-attaching to jobs); C# checks the bounds again.
  'query.attach': queryAttachParamsSchema.refine(params => params.maxRows <= limits.maxRows && params.maxResultSets >= limits.maxResultSets.min && params.maxResultSets <= limits.maxResultSets.max, 'Row limits are out of range.'),
  // A tab holding a job gets a job answer (keepJob or cancelJob) only, never with a transaction.
  'query.session.close': z.object({ sessionId: z.uuid(), transaction: z.enum(['commit', 'rollback']).optional(), abortOnRefusedCommit: z.boolean().optional(), keepJob: z.literal(true).optional(), cancelJob: z.literal(true).optional() }).strict()
    .refine(params => !(params.keepJob && params.cancelJob) && !((params.keepJob || params.cancelJob) && params.transaction), 'A job is left running or canceled, and its transaction is not asked about.'),
  // Main checks the renderer owns the result, and every value list its filters name, in that generation before sending it.
  'results.remoteQuery': resultsRemoteQuerySchema,
  'query.session.state': z.object({ sessionId: z.uuid(), inspectXactState: z.boolean().optional() }).strict(),
  'query.transactionAction': z.object({
    connectionId, sessionId: z.uuid().optional(), tabId: z.string().min(1).max(128).optional(), action: z.enum(['commit', 'commitAll', 'rollback'])
  }).strict().refine(params => params.sessionId !== undefined || params.tabId !== undefined, 'A sessionId or tabId is required.'),
  // Distinct, as C# checks (SqlService.SetVisibility); an empty set says no result is shown.
  'results.visibility': z.object({ source: z.uuid(), seq: z.number().int().min(1).max(2 ** 31 - 1), visible: z.array(z.number().int().min(1).max(0xffffffff)).max(limits.visibility.maxResults).refine(ids => new Set(ids).size === ids.length, 'Result ids must be distinct.') }).strict(),
  // Pinned baselines: bounded label, validated generation & resultId ownership in main before reaching backend.
  'results.pinBaseline': z.object({
    generation: z.number().int().min(1).max(2 ** 31 - 1),
    resultId: z.number().int().min(1).max(0xffffffff),
    label: z.string().max(512).trim().min(1).max(resultNameChars).refine(value => !refusedResultNameChars.test(value), 'Baseline label contains invalid characters.').optional()
  }).strict(),
  'results.unpinBaseline': z.object({
    generation: z.number().int().min(1).max(2 ** 31 - 1),
    resultId: z.number().int().min(1).max(0xffffffff)
  }).strict(),
  'results.renameBaseline': z.object({
    generation: z.number().int().min(1).max(2 ** 31 - 1),
    resultId: z.number().int().min(1).max(0xffffffff),
    label: z.string().max(512).trim().min(1).max(resultNameChars).refine(value => !refusedResultNameChars.test(value), 'Baseline label contains invalid characters.')
  }).strict(),
  'explorer.children': explorerChildrenParamsSchema,
  'explorer.index': objectIndexParamsSchema,
  'explorer.indexStatus': objectIndexStatusParamsSchema,
  'explorer.search': objectSearchParamsSchema,
  'explorer.search.more': objectSearchMoreParamsSchema,
  'explorer.search.close': objectSearchCloseParamsSchema,
  'explorer.peek': peekParamsSchema,
  'explorer.peekDependencies': peekDependenciesParamsSchema,
  'explorer.peekDefinition': peekDefinitionParamsSchema,
  'explorer.dependencies': dependenciesParamsSchema,
  'scripting.script': scriptRequestSchema,
  'actions.describe': actionDescribeSchema,
  'actions.script': actionScriptRequestSchema,
  'actions.execute': actionExecuteRequestSchema,
  'ssis.describe': ssisDescribeSchema,
  'ssis.execute': ssisExecuteSchema,
  'ssis.catalogSetup': ssisCatalogSetupSchema,
  'ssis.execution': ssisExecutionSchema,
  'ssis.packageRuns': ssisPackageRunsSchema,
  'activity.details': activityDetailsRequestSchema,
  'activity.kill': activityKillRequestSchema,
  'activity.sessionPlan': activitySessionPlanRequestSchema,
  'activity.bufferPoolSnapshot': activityBufferPoolSnapshotRequestSchema,
  'queryStore.query': queryStoreQueryRequestSchema,
  'deadlocks.list': deadlocksListRequestSchema,
  'deadlocks.get': deadlocksGetRequestSchema,
  'agent.profile': agentProfileSchema,
  'agent.historyMessage': agentHistoryMessageSchema,
  'agent.counterValues': agentCounterValuesSchema,
  'agent.errorLogs': agentErrorLogsSchema,
  'language.parse': languageParseSchema,
  'language.lookup': languageLookupRequestSchema,
  'language.hydrate': languageHydrateRequestSchema,
  'language.classifySafety': z.object({
    sql: z.string().max(maxSafetyScriptCharacters, tooLargeScript),
    dialect: z.enum(['sqlserver', 'bigquery']).optional(),
    connectionId: connectionId.optional(),
    startLine: lineNumber.optional(),
    allowDeclareInReadOnly: z.boolean().optional(),
    ctePreviewRows: z.int().min(1).max(ctePreviewLimits.rows).optional()
  }).strict().refine(p => p.ctePreviewRows === undefined || (
    !!p.dialect && !!p.connectionId && !p.allowDeclareInReadOnly && (p.startLine ?? 1) === 1 &&
    p.sql.length > 0 && p.sql.length <= ctePreviewLimits.characters
  )),
  'language.resolveStatement': z.object({
    sql: z.string().max(maxScriptCharacters, tooLargeScript),
    line: lineNumber,
    column: lineNumber,
    dialect: z.enum(['sqlserver', 'bigquery']).optional(),
    connectionId: connectionId.optional(),
    includeBatchSetPreamble: z.boolean().optional(),
    requestId: z.uuid().optional(),
    mode: z.enum(['execute', 'format']).optional()
  }).strict(),
  'language.formatSql': formatSqlRequestSchema
} satisfies Record<RpcMethod, z.ZodType>

/** Databases, or BigQuery's datasets with their locations (BigQueryService.ListDatasetsAsync bounds them the same). */
const databaseListSchema = z.array(z.object({
  name: z.string().min(1).max(1024), isSystem: z.boolean(), isSnapshot: z.boolean(), location: z.string().min(1).max(64).regex(/^[A-Za-z\d-]+$/).optional()
}).strict()).max(32_767)
// Shown as the dialog's User name: one line of at most 256 characters without control or formatting characters (C#: KerberosProbe.Bounded).
const principal = z.string().min(1).max(256).regex(/^[^\p{Cc}\p{Cf}]+$/u)
/** Answers main checks before the renderer sees them: the backend is trusted, but these come from native code. */
export const resultSchemas: Partial<Record<RpcMethod, z.ZodType>> = {
  'connections.connect': z.object({
    // A BigQuery dataset name may be 1,024 characters; SQL Server's database names stay at 128.
    id: z.uuid(), server: z.string().max(256), database: z.string().max(1024), serverVersion: z.string().max(256), generation: z.number().int().min(0),
    displayName: z.string().max(128).optional(), color: z.string().regex(/^#[\da-f]{6}$/i).optional(), commandTimeout: z.number().int().min(0).max(86400).optional(),
    productVersion: z.string().max(32).optional(), login: principal.optional(), engineEdition: z.number().int().optional(), linux: z.boolean().optional(), providerId: z.enum(providerIds).optional(),
    principalId: connectionPrincipalIdSchema.optional(), bindingRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(), defaultSchema: z.string().max(128).optional()
  }).strict().refine(value => value.providerId === 'bigquery' ? value.principalId?.startsWith('bigquery:') !== false : value.database.length <= 128 && !value.principalId?.startsWith('bigquery:'),
    'A connection answer must match its provider.'),
  'bigquery.account': bigQueryAccountSchema,
  'bigquery.projects': bigQueryProjectListSchema,
  'bigquery.connectionProjects': bigQueryProjectListSchema,
  'bigquery.dryRun': bigQueryDryRunResultSchema,
  'bigquery.properties': bigQueryPropertiesSchema,
  'bigquery.jobs.get': jobHistoryDetailsSchema,
  'bigquery.jobs.cancel': jobHistoryCancelResultSchema,
  'bigquery.jobs.plan': bigQueryJobPlanResultSchema,
  'bigquery.copyToTable': bigQueryCopyToTableResultSchema,
  'bigquery.windowedProfile': bigQueryWindowedProfileResultSchema,
  'bigquery.resetSessionDefaults': bigQuerySessionInfoSchema,
  'bigquery.indexEstimate': bigQueryIndexEstimateResultSchema,
  'connections.databases': databaseListSchema,
  'connections.changePassword': z.object({ changed: z.boolean() }).strict(),
  'databases.list': databaseListSchema,
  'language.status': languageStatusSchema,
  'language.complete': languageCompletionsSchema,
  'language.hover': languageHoverSchema,
  'language.diagnostics': languageDiagnosticResultSchema,
  'language.queryHints': queryHintsResultSchema,
  'language.describeOutput': describeOutputResultSchema,
  'language.refresh': languageRefreshResultSchema,
  'language.close': z.object({ closed: z.boolean() }).strict(),
  'language.definition': languageDefinitionSchema,
  'plans.parse': planDocumentSchema,
  'plans.estimate': estimatedPlanResultSchema,
  'query.parse': queryParseResultSchema,
  'connections.identity': z.object({ principal: principal.optional() }).strict(),
  'connections.disconnect': z.object({ disconnected: z.boolean(), failedAborts: z.number().int().min(0).max(2 ** 31 - 1).optional() }).strict(),
  'query.session.state': z.object({
    transactionCount: z.number().int().min(0).max(2 ** 31 - 1), checked: z.boolean(),
    job: z.enum(['running', 'none']).optional(), xactState: z.enum(['committable', 'uncommittable', 'none', 'unknown']).optional()
  }).strict(),
  'query.transactionAction': z.object({
    tranCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    tranState: z.enum(['none', 'open', 'uncommittable', 'unknown']),
    xactState: z.enum(['committable', 'uncommittable', 'none', 'unknown']),
    tranOpenedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
  }).strict(),
  // Steps carry SQL Server's text and names: bounded here as in C# (ActionSteps.Bound).
  'actions.execute': actionExecuteResultSchema,
  'agent.profile': agentProfileResultSchema,
  'agent.historyMessage': agentHistoryMessageResultSchema,
  'agent.counterValues': agentCounterValuesResultSchema,
  'agent.errorLogs': agentErrorLogsResultSchema,
  'language.parse': languageParseResultSchema,
  'language.lookup': languageLookupResultSchema,
  'language.hydrate': languageHydrateResultSchema,
  'language.classifySafety': z.object({
    dialect: z.enum(['sqlserver', 'bigquery']),
    statements: z.array(z.object({
      category: z.enum(safetyCategories),
      kind: z.string().min(1).max(128),
      startLine: z.number().int().min(1),
      startColumn: z.number().int().min(1),
      endLine: z.number().int().min(1),
      endColumn: z.number().int().min(1),
      batchNumber: z.number().int().min(1),
      tempOnly: z.boolean(),
      readOnlyAllowed: z.boolean(),
      summary: z.string().min(1).max(1024),
      targetName: z.string().max(256).optional(),
      readOnlyReason: z.string().max(1024).optional()
    }).strict()).max(100_000),
    hasSyntaxErrors: z.boolean(),
    readOnlySafe: z.boolean(),
    verifiedCteRead: z.literal(true).optional()
  }).strict(),
  'language.resolveStatement': resolveStatementResultSchema,
  'language.formatSql': formatSqlResultSchema,
  'deadlocks.list': deadlocksListResultSchema,
  'deadlocks.get': deadlocksGetResultSchema,
  'results.pinBaseline': z.object({
    descriptor: backendDescriptorSchema.extend({ kind: z.literal('rows') }),
    label: z.string().min(1).max(resultNameChars),
    createdAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    sourceResultId: z.number().int().min(1).max(0xffffffff),
    baselineUsedBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    baselineLimitBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
  }).strict(),
  'results.unpinBaseline': z.object({
    unpinned: z.boolean(),
    usedBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    baselineUsedBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    baselineLimitBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
  }).strict(),
  'results.renameBaseline': z.object({
    resultId: z.number().int().min(1).max(0xffffffff),
    label: z.string().min(1).max(resultNameChars)
  }).strict()
}

export function validateResult(method: RpcMethod, value: unknown, params?: unknown): unknown {
  if (method === 'query.execute') return validateRunResult(value, params)
  if (method === 'plans.estimate') value = validateEstimateScope(value, params)
  const hintRequest = method === 'bigquery.dryRun' ? (params as { hintEvidence?: unknown } | undefined)?.hintEvidence : undefined
  const schema = hintRequest === 'estimate' || hintRequest === 'schema' || hintRequest === 'execute'
    ? editorEstimateSchema(hintRequest) : resultSchemas[method]
  if (!schema) return value
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new Error('The backend sent an invalid answer.')
  if (method === 'language.classifySafety' && (parsed.data as ClassifySafetyResult).verifiedCteRead) {
    const request = requestSchemas[method].safeParse(params)
    if (!request.success || !verifiedCteRead(request.data, parsed.data as ClassifySafetyResult)) throw new Error('The backend sent an invalid answer.')
  }
  if (method === 'language.describeOutput') {
    const request = describeOutputRequestSchema.safeParse(params)
    if (!request.success || !matchesDescribeRequest(parsed.data as DescribeOutputResult, request.data)) throw new Error('The backend sent an invalid answer.')
  }
  if (method === 'language.queryHints') {
    const request = queryHintsRequestSchema.safeParse(params)
    if (!request.success || !matchesQueryHintsRequest(parsed.data as QueryHintsResult, request.data)) throw new Error('The backend sent an invalid answer.')
  }
  return parsed.data
}

export function validateRequest(method: string, params: unknown): unknown {
  if (typeof method !== 'string' || !Object.hasOwn(requestSchemas, method)) throw new Error('Unsupported backend method.')
  const parsed = requestSchemas[method as RpcMethod].safeParse(params)
  if (!parsed.success) {
    const tooLarge = parsed.error.issues.find(issue => issue.message === tooLargeScript || issue.message === tooLargeParseScript)?.message
    throw new Error(tooLarge ?? 'Invalid request. Check the connection or query settings.')
  }
  return parsed.data
}

/** varia:connections-cancel: the Connect dialog's Stop, by the ids its connect and Load databases carried. */
export const connectionCancelSchema = z.object({ requestIds: z.array(z.uuid()).min(1).max(16) }).strict()
/** varia:connections-accept acknowledges one delivered authenticated receipt; it never opens or authenticates. */
export const connectionAcceptSchema = z.object({ requestId: z.uuid() }).strict()
export const connectionPruneSchema = z.object({ targetIds: z.array(z.uuid()).min(1).max(200) }).strict()

const u31 = z.number().int().min(1).max(2 ** 31 - 1)
const u32 = z.number().int().min(1).max(0xffffffff)
/** 1–64 inclusive [first, last] pairs, ascending and disjoint. */
const rangesSchema = (max: number) => z.array(z.tuple([z.number().int().min(0).max(max), z.number().int().min(0).max(max)])).min(1).max(64)
  .refine(ranges => ranges.every(([first, last], index) => first <= last && (index === 0 || first > ranges[index - 1][1])), 'Ranges must be ascending and disjoint.')
export const copyPartSchema = z.object({ rows: rangesSchema(Number.MAX_SAFE_INTEGER), columns: rangesSchema(limits.page.maxColumns - 1) }).strict()
/** varia:results-copy. Ownership and the generation are checked against the results port before anything runs. */
/** A grid drawn transposed copies and saves as drawn; only such a request names the column whose values head its fields. */
const turned = { transposed: z.boolean().optional(), headerColumn: z.number().int().min(0).max(limits.page.maxColumns - 1).optional() }
const turnedRule = [(request: { transposed?: boolean; headerColumn?: number }) => request.headerColumn === undefined || request.transposed === true, 'Only a transposed request has a header column.'] as const
const sqlDialectSchema = z.enum(['sqlserver', 'bigquery'])
const copyFormatSchema = z.enum(['tsv', 'raw', 'quotedTsv', 'csv', 'json', 'sqlIn', 'sqlInsert', 'markdown'])
const copyTableNameSchema = z.string().max(256).refine(value => !value.includes('\0') && value.trim().length > 0, 'Table name must not be empty or contain NUL.')
export const resultsCopyRequestSchema = z.object({ jobId: z.uuid(), generation: u31, resultId: u32, headers: z.boolean(), parts: z.array(copyPartSchema).min(1).max(64), format: copyFormatSchema.optional(), dialect: sqlDialectSchema.optional(), tableName: copyTableNameSchema.optional(), distinct: z.boolean().optional(), viewId: u32.optional(), ...turned }).strict().refine(...turnedRule)
/** varia:results-save-local: a local table's rows, held to localTableLimits (rows as wide as the columns, 4 Mi characters in all). */
export const localSaveRequestSchema = z.object({
  suggestedName: z.string().min(1).max(limits.jobs.suggestedName),
  columns: z.array(z.object({ name: z.string().max(localTableLimits.nameChars), kind: z.enum(['text', 'number']).optional() }).strict()).min(1).max(localTableLimits.columns),
  rows: z.array(z.array(z.string().max(localTableLimits.cellChars).nullable()).max(localTableLimits.columns)).max(localTableLimits.rows)
}).strict()
  .refine(request => request.rows.every(row => row.length === request.columns.length), 'Every row has a cell per column.')
  .refine(request => request.rows.reduce((sum, row) => sum + row.reduce((chars, cell) => chars + (cell?.length ?? 0), 0), 0) <= localTableLimits.textChars, 'The table is too large.')
/** bigquery.setDefaultDataset, which only main sends (a reused BigQuery connect naming another default dataset), and its
 *  answer. The backend checks the dataset id again (BigQueryLimits). */
export const bigQuerySetDefaultDatasetSchema = z.object({ connectionId: z.uuid(), dataset: bigQueryDatasetSchema.optional() }).strict()
export const bigQuerySetDefaultDatasetResultSchema = z.object({ dataset: z.union([z.literal(''), bigQueryDatasetSchema]) }).strict()
/** The request main sends for a handle: no `dataset` key clears it. */
export const bigQuerySetDefaultDatasetParams = (connectionId: string, dataset: string | undefined) =>
  bigQuerySetDefaultDatasetSchema.parse({ connectionId, ...dataset ? { dataset } : {} })
/** results.setMemoryLimit, which only main sends (Tools › Options' result memory limit): whole GiB, 0 automatic, at most
 *  1024 as the setting allows. The backend clamps it as at launch (ResultStore.GlobalBytesFor) and checks the same bounds. */
export const resultsMemoryLimitSchema = z.object({ limitGiB: z.number().int().min(0).max(1024) }).strict()
const proxyAddress = z.string().min(1).max(networkLimits.proxyChars).regex(/^(?:https?|socks[45]):\/\/[^\s/?#@]+$/)
const networkRouteSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('system') }).strict(),
  z.object({ mode: z.literal('direct') }).strict(),
  z.object({ mode: z.literal('manual'), proxy: proxyAddress, bypass: z.array(z.string().min(1).max(networkLimits.bypassEntryChars)).max(networkLimits.bypassEntries) }).strict(),
  z.object({ mode: z.literal('automatic'), proxy: proxyAddress.optional() }).strict()
])
/** network.configure, which only main sends (Tools › Options › Environment › Network): each backend use's route and the
 *  proxy sign-in, within the bounds the backend checks again (NetworkRoutes.Apply). */
export const networkConfigureSchema = z.object({
  routes: z.object({ bigQuery: networkRouteSchema, bigQueryStorage: networkRouteSchema, entra: networkRouteSchema }).strict(),
  credentials: z.object({ integrated: z.boolean(), user: z.string().min(1).max(proxySignInLimits.userChars).optional(), password: z.string().max(proxySignInLimits.passwordChars).optional(), proxy: proxyAddress.optional() }).strict()
}).strict()
/** The renderer's Save on the proxy sign-in: a user name, and a password unless it keeps the one held. */
export const proxySignInSaveSchema = z.object({
  user: z.string().trim().min(1).max(proxySignInLimits.userChars).refine(value => !/[\u0000-\u001f\u007f]/.test(value)),
  password: z.string().max(proxySignInLimits.passwordChars).optional(),
  /** The Proxy server it is for, as normalizeProxyServer gives it. */
  proxy: z.string().max(networkLimits.proxyChars).refine(value => normalizeProxyServer(value) === value).optional()
}).strict()
/** explorer.index.setMemoryLimit, which only main sends (Tools › Options' index memory limit): whole MiB within
 *  objectSearchLimits.memoryMiB (512 to 16,384). The backend checks the same bounds (SqlService.SetIndexMemoryLimit). */
export const indexMemoryLimitSchema = z.object({ limitMiB: z.number().int().min(objectSearchLimits.memoryMiB.min).max(objectSearchLimits.memoryMiB.max) }).strict()
/** explorer.indexStore.configure, which only main sends (the saved Search Objects index): the folder is main's own, at most
 *  2,048 characters; the key is 32 bytes in base64, present exactly when the mode saves; the limit is within the setting's
 *  bounds. The backend checks all of it again (IndexStore.Configure). */
export const indexStoreConfigureSchema = z.object({
  mode: z.enum(indexStoreConfigureModes),
  folder: z.string().min(1).max(objectSearchLimits.store.folderChars).refine(value => !value.includes('\0'), 'The folder holds no NUL.'),
  limitMiB: z.number().int().min(objectSearchLimits.store.diskMiB.min).max(objectSearchLimits.store.diskMiB.max),
  key: z.base64().length(objectSearchLimits.store.keyChars).refine(value => Buffer.from(value, 'base64').length === 32, 'The key is 32 bytes.').optional(),
  /** Main made a new key because the old one could no longer be read: the saved indexes were reset. */
  keyReset: z.literal(true).optional(),
  /** Legacy `userData/SearchIndex` folder to clean up safely under `IndexDbLock` when the default store moved to the OS cache root. */
  legacyFolder: z.string().min(1).max(objectSearchLimits.store.folderChars).refine(value => !value.includes('\0'), 'The legacy folder holds no NUL.').optional()
}).strict().refine(value => (value.key !== undefined) === (value.mode === 'encrypted' || value.mode === 'clearText'), 'A key comes exactly with a mode that saves.')
  .refine(value => value.keyReset === undefined || value.mode === 'encrypted', 'A key reset comes only with an encrypted store.')
/** Whether the system has a key store, as main tells the page (varia:index-store-storage). */
export const secretStorageStateSchema = z.object({ available: z.boolean(), reason: z.enum(['no-keyring', 'unknown-backend', 'unavailable']).optional() }).strict()
/** explorer.indexStore.clear's answer as main hands it to the page: three counts, nothing else. */
export const indexStoreClearedSchema = z.object({ files: z.number().int().min(0), bytes: z.number().int().min(0), kept: z.number().int().min(0) }).strict()
// Names as the backend's index holds them, bounded as the backend's IndexChangedNotifier bounds them (a name past them is not
// sent, and the event says truncated): no stricter rule, so a name the index holds can never make main drop a whole edge.
const changedDatabase = z.string().min(1).max(128)
const changedProject = z.string().min(1).max(128)
const changedDataset = z.string().min(1).max(1024)
const changedHead = { type: z.literal('explorer.index.changed'), connectionId, sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }
/** The global explorer.index.changed EVENT (id 0) as the backend sends it (docs/ipc.md, Global index events). */
export const indexChangedEventSchema = z.discriminatedUnion('reason', [
  z.object({
    ...changedHead, reason: z.literal('attached'),
    databases: z.array(changedDatabase).max(indexChangedMaxItems).optional(),
    datasets: z.array(z.object({ project: changedProject, dataset: changedDataset }).strict()).max(indexChangedMaxItems).optional(),
    truncated: z.literal(true).optional()
  }).strict(),
  z.object({
    ...changedHead, reason: z.literal('evicted'),
    targets: z.array(z.object({ project: changedProject, dataset: changedDataset, name: z.string().min(1).max(1024) }).strict()).max(indexChangedMaxItems),
    truncated: z.literal(true).optional()
  }).strict(),
  z.object({ ...changedHead, reason: z.literal('invalidated') }).strict()
])
/** varia:results-save. The name only suggests the file; the path comes from main's save dialog. `suggestedSuffix`, the end
 *  of the name that tells results apart ('-Result2-Pivot'), is kept whole when main shortens the name. */
const sheetNameSchema = z.string().max(128).refine(value => !value.includes('\0'), 'Sheet name must not contain NUL.')
export const resultsSaveRequestSchema = z.object({
  jobId: z.uuid(),
  generation: u31,
  resultId: u32,
  resultIds: z.array(u32).min(1).max(64).optional(),
  sheetNames: z.array(sheetNameSchema).min(1).max(64).optional(),
  viewIds: z.array(u32.nullable()).min(1).max(64).optional(),
  sheetTransposed: z.array(z.boolean()).min(1).max(64).optional(),
  sheetHeaderColumns: z.array(z.number().int().min(0).max(limits.page.maxColumns - 1).nullable()).min(1).max(64).optional(),
  format: z.enum(['csv', 'tsv', 'json', 'xlsx']).optional(),
  suggestedName: z.string().min(1).max(limits.jobs.suggestedName),
  suggestedSuffix: z.string().min(1).max(limits.jobs.suggestedName).optional(),
  viewId: u32.optional(),
  windowed: z.boolean().optional(),
  ...turned
}).strict().refine(...turnedRule)
  .refine(request => request.suggestedSuffix === undefined || request.suggestedName.endsWith(request.suggestedSuffix), 'The suffix ends the suggested name.')
  .refine(request => request.resultIds === undefined || (request.resultIds[0] === request.resultId && new Set(request.resultIds).size === request.resultIds.length), 'Result IDs must be distinct and start with resultId.')
  .refine(request => request.resultIds === undefined || request.format === undefined || request.format === 'xlsx', 'Multi-result export requires Excel (.xlsx) format.')
  .refine(request => request.resultIds === undefined || request.resultIds.length === 1 || (request.viewId === undefined && !request.transposed), 'Multi-sheet export does not support scalar viewId or transposed mode.')
  .refine(request => request.sheetNames === undefined || request.sheetNames.length === (request.resultIds?.length ?? 1), 'Sheet names must match the exported result count.')
  .refine(request => request.viewIds === undefined || (request.viewId === undefined && (request.format === 'xlsx' || request.resultIds !== undefined) && request.viewIds.length === (request.resultIds?.length ?? 1)), 'Per-sheet view IDs require Excel format or resultIds, match the exported result count, and cannot be combined with viewId.')
  .refine(request => request.sheetTransposed === undefined || (!request.transposed && request.headerColumn === undefined && (request.format === 'xlsx' || request.resultIds !== undefined) && request.sheetTransposed.length === (request.resultIds?.length ?? 1)), 'Per-sheet transposed flags require Excel format or resultIds, match the exported result count, and cannot be combined with transposed.')
  .refine(request => request.sheetHeaderColumns === undefined || (request.sheetTransposed !== undefined && request.sheetHeaderColumns.length === request.sheetTransposed.length && request.sheetHeaderColumns.every((col, idx) => col === null || request.sheetTransposed![idx])), 'Per-sheet header columns require matching transposed sheets.')
  .refine(request => !request.windowed || (request.format !== 'xlsx' && request.resultIds === undefined && request.sheetNames === undefined && request.viewIds === undefined && request.sheetTransposed === undefined && request.sheetHeaderColumns === undefined), 'Windowed results cannot be exported as Excel (.xlsx).')
