import type { NetworkConfigureParams, ProxySignInState } from './network'
import type { MainDiagnosticsSnapshot } from './diagnostics'
import type { LayoutAcknowledgement, LayoutLoad, LayoutState, WorkspaceLayout } from './layouts'
import type { SsisLayoutLoad, SsisLayoutState, SsisWorkspaceLayout } from './ssis-studio/layouts'
import type { InspectorVitalsLoad, InspectorVitalsPrefs } from './inspector-vitals'
import type { ExplorerPinsLoad, ExplorerPinsState } from './explorer/pins'
import type { ConnectionFoldersLoad, ConnectionFoldersState } from './connection-folders'
import type { EstimatedPlanRequest, EstimatedPlanResult } from './estimated-plans'
import type { QueryParseRequest, QueryParseResult } from './query-parse'
import type { ConnectContext, ConnectionEnvironmentInput, ConnectionLibraryView, ConnectionProfileInput, ConnectionSaveView, SecretStorageState } from './connections'
import type { ConnectionAuthentication, ConnectionFailureReason } from './connection-targets'
import type { ConnectionBindingsChanged } from './connection-bindings'
import type { BigQueryLibraryView, BigQueryProfileInput, BigQueryStarProjectInput, BigQueryStarredProjectsView, PickedKeyFile } from './bigquery-connections'
import type { StepScriptSubsystem } from './agent/step-file'
import type { SuspendSnapshot, SuspendSnapshotLoad, SuspendSnapshotSaveResult } from './agent/suspend-snapshot'
import type { BigQueryDryRunRequest, BigQueryDryRunResult } from './bigquery/dry-run'
import type { BigQueryQueryParameter } from './bigquery/parameters'
import type { ResultsRemoteQueryParams } from './bigquery/remote-view'
import type { BigQueryPreviewTarget, BigQueryProperties, BigQueryPropertiesRequest } from './bigquery/objects'
import type { JobHistoryCancelResult, JobHistoryDetails, JobHistoryGetParams, JobHistoryJobParams } from './bigquery/history'
import type { BigQueryJobPlan, BigQueryJobPlanParams } from './bigquery/plan'
import type { BigQueryCopyToTableParams, BigQueryCopyToTableResult } from './bigquery/copy'
import type { BigQueryWindowedProfileParams, BigQueryWindowedProfileResult } from './bigquery/windowed-profile'
import type { CancelJobsResult, JobsWithoutTabRequest, JobsWithoutTabReview, QueryAttachParams, RecordedJobsCancel } from './bigquery/jobs'
import type { ResolvedTheme, ThemePreferencePatch, ThemePreview, ThemeState } from './theme/types'
import type { CommandId, RendererRole } from './commands/catalog'
import type { ContextMenuCommand, ContextMenuRequest, MenuState } from './commands/menus'
import type { MenuStyle } from './menu-style'
import type { ErrorCode, ErrorReason, RefusedField } from './ipc/wire/protocol'
import type { SsisChangedFileRef, SsisCheckPackageFilesInput, SsisFileOverwriteAnswer, SsisPackageFileCheck, SsisPackageReloadPrompt } from './ssis-studio/package-files'
import type { AuthenticationMode, BigQueryAuthenticationMode } from './auth'
import type { ProviderId } from './providers'
import type { ExplorerChildrenParams, ExplorerNodeRef } from './explorer/refs.ts'
import type { BigQueryIndexEstimateRequest, BigQueryIndexEstimateResult, ObjectIndexParams, ObjectIndexProgress, ObjectIndexResult, ObjectIndexStatusParams, ObjectSearchCloseParams, ObjectSearchCloseResult, ObjectSearchMoreParams, ObjectSearchMoreResult, ObjectSearchParams, ObjectSearchResult } from './explorer/search.ts'
import type { LanguageHydrateRequest, LanguageHydrateResult, LanguageLookupRequest, LanguageLookupResult } from './language-lookup.ts'
import type { ExplorerIcon, NodeStatus, NodeSubtype } from './explorer/catalog.ts'
import type { PeekDefinitionParams, PeekDefinitionResult, PeekDependenciesParams, PeekDependenciesResult, PeekParams, PeekResult } from './explorer/peek.ts'
import type { DependenciesParams, DependenciesResult } from './explorer/dependencies.ts'
import type { DatabaseRuntime } from './explorer/status.ts'
import type { ActionPromptAnswer, ActionPromptRequest } from './actions/prompts.ts'
import type { LongRunState } from './long-runs.ts'
import type { ScriptRequest, ScriptResult } from './scripting/schema.ts'
import type { ActionDescribeRequest, ActionDescribeResult, ActionExecuteRequest, ActionExecuteResult, ActionProgress, ActionScriptRequest, ActionScriptResult } from './actions/schema.ts'
import type { SsisCatalogSetupRequest, SsisCatalogSetupResult, SsisDescribeRequest, SsisDescribeResult, SsisExecuteRequest, SsisExecuteResult, SsisExecutionRequest, SsisExecutionResult, SsisPackageRunsRequest, SsisPackageRunsResult } from './ssis/schema.ts'
import type { SsisExecutePreset, SsisListPresetsFilter, SsisSavePresetInput } from './ssis/presets.ts'
import type { AgentProfileRequest, AgentProfileResult } from './agent/profile.ts'
import type { AgentHistoryMessageRequest, AgentHistoryMessageResult } from './agent/history.ts'
import type { AgentCounterValuesRequest, AgentCounterValuesResult } from './actions/agent-alert.ts'
import type { AgentErrorLogsRequest, AgentErrorLogsResult } from './agent/error-log.ts'
import type { LanguageParseRequest, LanguageParseResult } from './agent/parse.ts'
import type { SettingsConflict, SettingsExpected, SettingsLoad, SettingsPatch, SettingsState } from './settings/schema'
import type { RunningJobRequest, SessionAnswer, SessionCloseOptions, SessionCloseResult, SessionEnd, SessionPromptRequest } from './sessions.ts'
import type { RecentFile } from './files/recent'
import type { UpdateState } from './updates'
import type { ProductDocument, ProductLink } from './product'
import type { RecoveredDocument, RecoveryEntry, RecoveryWrite } from './files/recovery'
import type { ReloadPins, RestoredSession, SessionQueryBinding, SessionWrite } from './files/session'
import type { LiveEnd, LiveSubscribeParams, LiveUpdateParams, LiveUpdateResult } from './live/schema'
import type {
  ActivityBufferPoolSnapshotRequest, ActivityBufferPoolSnapshotResult, ActivityDetailsRequest, ActivityDetailsResult, ActivityKillRequest, ActivityKillResult,
  ActivitySessionPlanRequest, ActivitySessionPlanResult
} from './activity/schema.ts'
import type { QueryStoreQueryRequest, QueryStoreQueryResult } from './query-store/schema.ts'
import type { DeadlocksGetRequest, DeadlocksGetResult, DeadlocksListRequest, DeadlocksListResult } from './deadlocks/schema.ts'
import type { PlanDocument } from './plans'
import type { ShortcutFile } from './commands/shortcut-schema'
import type { SortKind } from './results/sort-kind'
import type { LanguageRequest, LanguageCompleteRequest, LanguageHoverRequest, LanguageCompletions, LanguageHover, LanguageStatus, LanguageRefreshRequest, LanguageDiagnosticsRequest, LanguageRefreshResult, LanguageDiagnosticResult, LanguageDefinition } from './language-service'
import type { QueryHintsRequest, QueryHintsResult } from './query-hints/ipc'
import type { DescribeOutputRequest, DescribeOutputResult } from './query-hints/describe'
import type { ClassifySafetyParams, ClassifySafetyResult } from './safety/guardrails'
import type { LineMapSegment, ResolveStatementParams, ResolveStatementResult } from './statement-scope'
import type { DeleteProfileRequest, FolderFormatResolution, FormatSqlParams, FormatSqlResult, SetScopedDefaultRequest, SqlFormatProfile, SqlFormatProfilesState, SqlTrustedFolderEntry } from './formatting'
import type {
  QueryHistoryClearResult,
  QueryHistoryEntry,
  QueryHistoryListParams,
  QueryHistoryListResult,
  QueryHistoryRecord,
  QueryHistoryRecordInput,
  QueryHistoryStatusInfo
} from './query-history'
import type {
  SsisPluginEntry,
  SsisPluginProbeToolsResult,
  SsisPluginsInstallInput,
  SsisPluginsPinInput,
  SsisPluginsProbeToolsInput,
  SsisPluginsRemoveInput,
  SsisPluginsSnapshot
} from './ssis-studio/plugins.ts'
import type {
  SsisLocalRemoteHostPairingCode,
  SsisLocalRemoteHostPolicyUpdateInput,
  SsisLocalRemoteHostStatus,
  SsisRemoteExtApplyInput,
  SsisRemoteExtInspectInput,
  SsisRemoteExtensionApplyResponse,
  SsisRemoteExtensionInspectResponse,
  SsisRemoteHostMode,
  SsisRemoteHostPairInput,
  SsisRemoteHostProfileView,
  SsisRemoteHostsSnapshot,
  SsisRemoteHostTestResult
} from './ssis-studio/remote-hosts.ts'
import type {
  SsisRemoteWinFormsClipboardInput,
  SsisRemoteWinFormsClipboardResult,
  SsisRemoteWinFormsEvent,
  SsisRemoteWinFormsInputCommand,
  SsisRemoteWinFormsInputResult,
  SsisRemoteWinFormsOpenInput,
  SsisRemoteWinFormsOpenResult,
  SsisRemoteWinFormsResizeInput,
  SsisRemoteWinFormsResizeResult
} from './ssis-studio/remote-winforms.ts'
import type {
  SsisCloseSolutionInput,
  SsisCreatePackageInput,
  SsisCreateProjectInput,
  SsisDeletePackageInput,
  SsisDeletePackageResult,
  SsisDuplicatePackageInput,
  SsisHostStatusView,
  SsisOpenDialogOptions,
  SsisPackageCrudResult,
  SsisPickedFolder,
  SsisRecentView,
  SsisRenamePackageInput,
  SsisSetEntryPointPackageInput,
  SsisSetSecretInput,
  SsisStudioMainMethods,
  SsisUnlockProjectInput,
  SsisUnlockProjectResult,
  SsisUpdateSolutionMetaInput,
  SsisUpdateSolutionMetaResult,
  SsisVaultListResult,
  SsisWorkspaceOpenMode,
  SsisWorkspaceSnapshot
} from './ssis-studio/contracts.ts'
import type {
  SsisScriptDetachInput,
  SsisScriptDetachView,
  SsisScriptEnsureExternalizedInput,
  SsisScriptEnsureExternalizedView,
  SsisScriptInspectTargetInput,
  SsisScriptInspectTargetView,
  SsisScriptLinkSharedInput,
  SsisScriptLinkSharedView,
  SsisScriptPromoteToSharedInput,
  SsisScriptPromoteToSharedView,
  SsisScriptScanContractInput,
  SsisScriptScanContractView,
  SsisScriptSyncWrappersInput,
  SsisScriptSyncWrappersView,
  SsisScriptUpdateBindingsInput,
  SsisScriptUpdateBindingsView,
  SsisScriptUpdateConfigInput,
  SsisScriptUpdateConfigView,
  SsisSharedScriptIndexResult,
  SsisStudioScriptMainMethods
} from './ssis-studio/scripts.ts'
import type {
  SsisFindReferencesInput,
  SsisSolutionSearchInput,
  SsisSolutionSearchResult
} from './ssis-studio/search.ts'
import type {
  SsisBlueprintCheckUpdatesInput,
  SsisBlueprintCheckUpdatesResult,
  SsisBlueprintDeleteInput,
  SsisBlueprintDeleteResult,
  SsisBlueprintGetResult,
  SsisBlueprintInstantiateInput,
  SsisBlueprintInstantiateResult,
  SsisBlueprintListResult,
  SsisBlueprintPreviewReapplyInput,
  SsisBlueprintPreviewReapplyResult,
  SsisBlueprintReapplyInput,
  SsisBlueprintReapplyResult,
  SsisBlueprintSaveInput,
  SsisBlueprintSaveResult,
  SsisInsertSharedScriptInput,
  SsisInsertSharedScriptResult,
  SsisStudioBlueprintsMainMethods
} from './ssis-studio/blueprints.ts'
import type {
  SsisBranchDiffListResult,
  SsisDiffCompareInput,
  SsisDiffContextInput,
  SsisDiffListBranchFilesInput,
  SsisDiffLoadPrInput,
  SsisDiffPickedFile,
  SsisGitDiffContextResult,
  SsisPrDiffResolution,
  SsisSemanticDiffResultDto
} from './ssis-studio/diff.ts'
import type {
  SsisPerfListRunsInput,
  SsisPerfListRunsView,
  SsisPerfLoadRunInput,
  SsisPerfLoadRunView
} from './ssis-studio/perf.ts'
import type {
  SsisExecutionSelectTargetInput,
  SsisExecutionTargetsSnapshot,
  SsisPortabilityAnalyzeInput,
  SsisPortabilityReport,
  SsisTierBMigrationApplyInput,
  SsisTierBMigrationApplyResult,
  SsisTierBMigrationPreview,
  SsisTierBMigrationPreviewInput
} from './ssis-studio/portability.ts'
import type {
  SsisOpenWinFormsInput,
  SsisWinFormsBringToFrontResult,
  SsisWinFormsForceCloseResult,
  SsisWinFormsOpenResult,
  SsisWinFormsStatePayload
} from './ssis-studio/winforms.ts'
import type {
  SsisExtensionsCatalogResult,
  SsisListExtensionsInput
} from './ssis-studio/extensions.ts'
import type {
  SsisLintPackageInput,
  SsisLintPackageResult,
  SsisValidatePackageInput,
  SsisValidatePackageResult
} from './ssis-studio/diagnostics.ts'
import type {
  SsisActiveExecutionSnapshot,
  SsisDataViewerControlInput,
  SsisDataViewerControlResult,
  SsisDataViewerExportInput,
  SsisDataViewerExportResult,
  SsisDataViewerScrubInput,
  SsisExecutionEvent,
  SsisResumeExecutionInput,
  SsisResumeExecutionResult,
  SsisStartExecutionInput,
  SsisStartExecutionResult,
  SsisStopExecutionInput,
  SsisStopExecutionResult
} from './ssis-studio/execution.ts'
import type {
  SsisEvaluateExpressionInput,
  SsisEvaluateExpressionResult,
  SsisPackageVariablesSnapshot,
  SsisProjectParamsSnapshot,
  SsisSavePackageVariablesInput,
  SsisSaveProjectParamsInput
} from './ssis-studio/expressions.ts'
import type {
  SsisConnectionManagerView,
  SsisDeleteConnectionManagerInput,
  SsisMoveConnectionScopeInput,
  SsisOpenInSqlWorkbenchInput,
  SsisSaveConnectionManagerInput,
  SsisSqlWorkbenchBridgePlan,
  SsisTestConnectionInput,
  SsisTestConnectionResult
} from './ssis-studio/connections.ts'
import type {
  SsisPackageGraphDto,
  SsisSavePackageGraphInput,
  SsisSavePackageGraphResult,
  SsisSavePackageLayoutInput,
  SsisSavePackageLayoutResult
} from './ssis-studio/graph.ts'
import type {
  SsisPackagePropertiesSnapshot,
  SsisProjectPropertiesDto,
  SsisSavePackagePropertiesInput,
  SsisSavePackagePropertiesResult,
  SsisSaveProjectPropertiesInput,
  SsisSaveProjectPropertiesResult
} from './ssis-studio/properties.ts'
import type {
  ScriptLangState,
  SsisScriptBuildCancelInput,
  SsisScriptBuildTierAInput,
  SsisScriptBuildTierBInput,
  SsisScriptCloseInput,
  SsisScriptCompleteResult,
  SsisScriptCreateFileInput,
  SsisScriptCreateFileResult,
  SsisScriptDefinitionResult,
  SsisScriptDiagnosticsInput,
  SsisScriptDiagnosticsResult,
  SsisScriptEditorSession,
  SsisScriptHoverResult,
  SsisScriptListCSharpLibrariesInput,
  SsisScriptListCSharpLibrariesResult,
  SsisScriptOpenInput,
  SsisScriptPositionInput,
  SsisScriptSaveFileInput,
  SsisScriptSetTierInput,
  SsisScriptTierABuildOutcome,
  SsisScriptUpdateInput,
  SsisScriptUpdateManifestRefsInput,
  SsisScriptUpdateManifestRefsResult,
  SsisScriptVerifyNuGetInput,
  SsisScriptVerifyNuGetResult
} from './ssis-studio/script-lang.ts'
import type {
  SsisApplySchemaPropagationInput,
  SsisApplySchemaPropagationResult,
  SsisDataFlowGraphDto,
  SsisLoadDataFlowInput,
  SsisPlanSchemaPropagationInput,
  SsisPlanSchemaPropagationResult,
  SsisRefreshMetadataInput,
  SsisRefreshMetadataResult,
  SsisSaveDataFlowInput,
  SsisSaveDataFlowResult
} from './ssis-studio/dataflow.ts'
import type {
  SsisBuildIspacInput,
  SsisBuildIspacView,
  SsisDeployProjectInput,
  SsisDeployProjectView,
  SsisDiffDeployInput,
  SsisDiffDeployView,
  SsisImportProjectInput,
  SsisImportProjectView,
  SsisListCatalogInput,
  SsisPickedIspacFile
} from './ssis-studio/deploy.ts'
import type {
  SsisEnvApplySyncInput,
  SsisEnvApplySyncView,
  SsisEnvGenerateSyncScriptInput,
  SsisEnvGenerateSyncScriptView,
  SsisEnvMatrixLoadInput,
  SsisEnvMatrixLoadView
} from './ssis-studio/env-matrix.ts'

/** The longest text `writeClipboardText` takes (main checks it): 8 Mi characters. */
export const maxClipboardText = 8_388_608

export interface AdvancedConnectionOptions {
  commandTimeout: number
  connectTimeout: number
  columnEncryption: boolean
  secureEnclaves: boolean
  attestationProtocol: 'None' | 'HGS' | 'AAS'
  enclaveAttestationUrl: string
  multipleActiveResultSets: boolean
  networkProtocol: 'default' | 'tcp' | 'np' | 'lpc'
  packetSize: number
  transactionBinding: 'Implicit Unbind' | 'Explicit Unbind'
  typeSystemVersion: 'Latest' | 'SQL Server 2008' | 'SQL Server 2005' | 'SQL Server 2000'
  connectRetryCount: number
  connectRetryInterval: number
  applicationName: string
  workstationId: string
  applicationIntent: 'ReadWrite' | 'ReadOnly'
  currentLanguage: string
  replication: boolean
  ipAddressPreference: 'IPv4First' | 'IPv6First' | 'UsePlatformDefault'
  serverCertificate: string
  attachDbFilename: string
  failoverPartner: string
  failoverPartnerSpn: string
  multiSubnetFailover: boolean
  serverSpn: string
  userInstance: boolean
}

/** SQL Server's branch of the connection options union; a missing `provider` means SQL Server, so 0.9.0 files read unchanged. */
export interface ConnectionOptions {
  provider?: 'sqlserver'
  server: string
  database: string
  /** src/shared/auth.ts lists the types and what each needs. */
  authentication: AuthenticationMode
  username?: string
  password?: string
  trustServerCertificate: boolean
  encrypt?: 'optional' | 'mandatory' | 'strict'
  hostNameInCertificate?: string
  displayName?: string
  color?: string
  /** None when absent; a preset (Production, Staging, Test, Development) or a custom label of 1–32 characters (src/shared/environments.ts). */
  environment?: string
  /** Open new query tabs on this connection in Read-Only mode by default. */
  readOnly?: boolean
  advanced?: Partial<AdvancedConnectionOptions>
}

/**
 * BigQuery's branch of the connection options union (src/shared/connections.ts has its rules). `keyFile` is an opaque
 * reference (the token main's picker returned, which a saved entry keeps): only main knows the path, and main sends the backend the file's
 * content instead (BigQueryCredentialMaterial).
 */
export interface BigQueryConnectionOptions {
  provider: 'bigquery'
  project: string
  location?: string
  dataset?: string
  authentication: BigQueryAuthenticationMode
  keyFile?: string
  impersonateServiceAccount?: string
  maximumBytesBilled?: number
  /** false: Execute does not ask above the cost threshold on this connection (Don't ask again). Not part of its identity. */
  costPrompt?: boolean
  /** The connection's own cost-prompt threshold in whole GiB, over Options' (0, sent only: back to Options'). Not part of its identity. */
  costThreshold?: number
  displayName?: string
  color?: string
  environment?: string
  /** Open new query tabs on this connection in Read-Only mode by default. */
  readOnly?: boolean
}
/**
 * The credential a BigQuery request signs in with, which only main builds (docs/bigquery.md, Authentication): a key or
 * federation configuration file's JSON (`file`), the Application Default Credentials file's (`adc`), the metadata
 * server (`metadata`, ADC's last step), or emulator mode's `anonymous`. At most 64 KiB; never stored, logged or shown.
 */
export interface BigQueryCredentialMaterial { source: 'file' | 'adc' | 'metadata' | 'anonymous'; json?: string }
/** What the backend's BigQuery connect takes: the options with main's credential material (sensitive). */
export type BigQueryBackendConnectOptions = BigQueryConnectionOptions & { credential: BigQueryCredentialMaterial; nonInteractive?: boolean }
/** The pre-connect methods' credential (bigquery.account, bigquery.projects): the renderer names the mode and, for a key
 *  or configuration file, its reference; main adds the material. */
export interface BigQueryCredentialParams { authentication: BigQueryAuthenticationMode; keyFile?: string; impersonateServiceAccount?: string }
/** How a BigQuery principal was verified (BigQueryIdentity): its pin's kind. */
export type BigQueryAccountKind = 'serviceAccount' | 'user' | 'computeEngine' | 'external' | 'aws' | 'externalUser' | 'impersonated' | 'emulator'
/** bigquery.account: the account line (one visible line of at most 256 characters) and the impersonated service account. */
export interface BigQueryAccount { kind: BigQueryAccountKind; account: string; impersonated?: string }
/** One project from BigQuery's projects.list; `friendlyName` is one visible line of at most 256 characters. */
export interface BigQueryProject { id: string; friendlyName?: string }
/** A page of at most 1,000 projects and the token (at most 1,024 characters) for the next. */
export interface BigQueryProjectList { projects: BigQueryProject[]; nextPageToken?: string }
/** Connection options of any provider, discriminated on `provider` (missing: SQL Server). */
export type ProviderConnectionOptions = ConnectionOptions | BigQueryConnectionOptions

/**
 * `generation` is the backend generation that holds the connection (stamped by main); a later generation cannot use it.
 * `productVersion` (≤ 32 characters), `login` (≤ 128), `engineEdition` and `linux` (SQL Server on Linux) come from the
 * server profile probed at connect, and are absent when the probe failed.
 */
export interface ConnectionInfo {
  /** Main validates the actual server principal and the exact remembered credential revision. */
  authentication?: ConnectionAuthentication
  /** Main proved unchanged live credentials and applied an explicit user remember/forget choice. */
  credentialUpdated?: true
  /** Main's authoritative reuse coordinator selects this durable target; the backend never supplies it. */
  targetId?: string
  /** The connection's engine, from the backend. An older backend omits it: such a connection is SQL Server. */
  providerId?: ProviderId
  id: string; server: string; database: string; serverVersion: string; displayName?: string; color?: string; commandTimeout?: number; historyWarning?: string; generation: number; defaultSchema?: string
  /** Set by main: the saved entry's environment label, which a connect without one kept. */
  environment?: string
  /** Set by main when the connection profile defaults new tabs to Read-Only mode. */
  readOnly?: boolean
  productVersion?: string; login?: string; engineEdition?: number; linux?: boolean
  /** Backend verified stable identity (SQL/Windows SID or Entra tenant/object IDs), never a display login or token. */
  principalId?: string
  /** Backend ordering of confirmed runtime credential/initial-database mutations. */
  bindingRevision?: number
}
/** connections.changePassword: SQL Server Authentication only (error 18487 expired / 18488 must change at first login). */
export interface ChangePasswordParams {
  options: ConnectionOptions
  newPassword: string
}
export interface ChangePasswordResult {
  changed: boolean
  /** Set by main when the saved password could not be updated or removed after SQL Server changed it. */
  historyWarning?: string
}
export interface DiscoveredServer { server: string; version: string; source: 'local' | 'network' }
/** A database, or for BigQuery a dataset with its location (absent when BigQuery names none). */
export interface DatabaseInfo { name: string; isSystem: boolean; isSnapshot: boolean; location?: string }
/** A table's columns in order; `truncated` means it has more than the 4,096 returned. */
export interface TableColumns { columns: { name: string; dataType: string }[]; truncated: boolean }
export interface BackendHealth {
  protocolVersion: number
  runtime: string
  platform: string
  smoVersion: string
  sqlClientVersion: string
  /** SQLite's `sqlite3_libversion()` from the backend's native e_sqlite3; absent when the library did not load. */
  sqliteVersion?: string
}
export interface QueryOptions {
  runHints?: import('./query-hints/run-evidence').QueryRunHints
  connectionId: string
  sessionId: string
  /** SQL Server's database, required there; a BigQuery query ignores it and uses `dataset`. */
  database?: string
  /** A BigQuery query's default dataset, ≤ 1,024 characters (the connection's when absent); SQL Server refuses it. */
  dataset?: string
  /** BigQuery: run with no default dataset even when the connection sets one (mutually exclusive with `dataset`); SQL Server refuses it. */
  noDefaultDataset?: true
  sql: string
  queryId: string
  /** Rows stored across the script's result sets, 0..2,147,483,647; 0 stores up to the memory budget only. */
  maxRows: number
  timeoutSeconds: number
  startLine?: number
  /** A BigQuery selection's first column on `startLine`, so BigQuery's [line:column] error positions map back to the editor. */
  startColumn?: number
  /** Result sets kept per script, 1..1000 (default 10); later ones are counted, not stored. */
  maxResultSets?: number
  /** Maximum characters kept per non-XML text cell (1..2,097,152; default 65,535). */
  maxTextChars?: number
  /** Maximum characters kept per XML/JSON cell (1..4,194,304; default 2,097,152). */
  maxDocumentChars?: number
  /** Maximum raw bytes kept per binary cell (1..4,194,304; default 32,766). */
  maxBinaryBytes?: number
  /** Stop at the first batch that raises an error (SQLCMD's `:on error exit`). By default the next GO batch still runs, as in SSMS. */
  stopOnError?: boolean
  /** Collect actual execution plans for the statements that run. */
  includeActualPlan?: boolean
  includeLivePlan?: boolean
  includeClientStatistics?: boolean
  /** Read every row and keep none (SSMS's Discard results after execution): sets count in `discardedResultSets` (with those past a limit or the budget), plans are kept. */
  discardResults?: boolean
  /** BigQuery: Tools › Options' maximum bytes billed (Query Execution › BigQuery › Cost), sent as the job's
   *  `maximumBytesBilled` when the connection sets none of its own. SQL Server refuses it. */
  maximumBytesBilled?: number
  /** BigQuery: false for Show cost as Bytes only, so the job's Messages line leaves out the dollars (default true). SQL Server refuses it. */
  prices?: boolean
  /** BigQuery: where a result's rows live (queryResults.bigQuery.residence; docs/bigquery.md, Residence). SQL Server refuses it. */
  residence?: ResidenceSetting
  /** BigQuery: each windowed result's block cache, 16 to 4,096 MiB (queryResults.bigQuery.windowCacheMiB). SQL Server refuses it. */
  windowCacheMiB?: number
  /** BigQuery: Preview Rows of this table through tabledata.list (free, no job) instead of running `sql`, which is the SELECT the tab shows. SQL Server refuses it. */
  preview?: BigQueryPreviewTarget
  /** BigQuery: the tab's job key (docs/bigquery.md, Re-attaching to jobs), which main ties the request's job records to. */
  jobKey?: string
  /** BigQuery: Fresh each run (docs/bigquery.md, Session defaults): the query runs outside any session, creating none, so its
   *  SET, temp tables and variables last for this run only. SQL Server refuses it. */
  noSession?: true
  /** SQL Server: opt-in post-batch fallback probe (SELECT @@TRANCOUNT, XACT_STATE()) when DMV permissions are denied.
   *  Resets @@ROWCOUNT and @@ERROR after the script finishes. BigQuery refuses it. */
  probeTransactionFallback?: boolean
  /** Backend-enforced Read-Only mode (QOL-02): rejects non-read-only statements before and during execution. */
  readOnly?: boolean
  /** Permits local DECLARE / scalar variable assignments when Read-Only mode is enabled. */
  allowDeclareInReadOnly?: boolean
  /** Optional bounded line-mapping segments (max 256) translating synthesized effective SQL lines back to source editor lines. */
  lineMap?: LineMapSegment[]
  /** BigQuery: bounded session-only query parameters (`NAMED` or `POSITIONAL`, never mixed); SQL Server refuses them. */
  parameters?: BigQueryQueryParameter[]
}
/** A BigQuery tab's session as the query bar shows it (docs/bigquery.md, Session defaults): its default project and dataset as
 *  Varia last read them (`defaultProjectSet` when the project is set, even to a value not shown), the temp tables its
 *  statements created (the first 64 named, `tempTableCount` all) and its tracked transaction. */
export interface BigQuerySessionInfo {
  defaultProject?: string
  defaultDataset?: string
  defaultProjectSet?: true
  tempTables: string[]
  tempTableCount: number
  transaction: 'none' | 'open' | 'unknown'
}
export const multiQueryModes = ['transaction', 'fireAndForget', 'crossEngineReadOnly'] as const
export type MultiQueryMode = typeof multiQueryModes[number]
export interface MultiQueryTarget {
  targetKey: string
  connectionId: string
  label: string
  environment?: string
  database?: string
  dataset?: string
  noDefaultDataset?: true
  maximumBytesBilled?: number
}
export interface MultiQueryScripts { sqlserver: string; bigquery: string }
export interface MultiQueryStartLines { sqlserver?: number; bigquery?: number }
export interface MultiQueryOptions {
  queryId: string
  sessionId: string
  jobKey?: string
  mode: MultiQueryMode
  targets: MultiQueryTarget[]
  sql?: string
  startLine?: number
  startColumn?: number
  scripts?: MultiQueryScripts
  startLines?: MultiQueryStartLines
  sequential?: boolean
  preflightDryRun?: boolean
  autoCombine?: boolean
  stopOnError?: boolean
  timeoutSeconds: number
  maxRows: number
  /** Result sets kept across the run, 1..1000 (default 10); later ones are counted, not stored. */
  maxResultSets?: number
  /** Maximum characters kept per non-XML text cell (1..2,097,152; default 65,535). */
  maxTextChars?: number
  /** Maximum characters kept per XML/JSON cell (1..4,194,304; default 2,097,152). */
  maxDocumentChars?: number
  /** Maximum raw bytes kept per binary cell (1..4,194,304; default 32,766). */
  maxBinaryBytes?: number
  discardResults?: boolean
  prices?: boolean
  residence?: ResidenceSetting
  windowCacheMiB?: number
  readOnly?: boolean
  allowDeclareInReadOnly?: boolean
}
/** Tools › Options' result residence for BigQuery: decide by size, always in memory, or always windowed in BigQuery. */
export type ResidenceSetting = 'automatic' | 'memory' | 'windowed'
/** results.remoteQuery (docs/ipc.md): src/shared/bigquery/remote-view.ts. */
export type { ResultsRemoteQueryParams } from './bigquery/remote-view'
/** `text` cells carry their SSMS display text; `binary` cells are shown as 0x plus hexadecimal. */
export type WireKind = 'text' | 'binary'
export interface ResultColumn {
  name: string
  dataType: string
  /** What the header shows as the type where the data is not SQL Server's (an SSIS Data Viewer); only the renderer sets it. */
  typeLabel?: string
  wire: WireKind
  /** `xml`, `json`, `plan`, `udt`, `vector` and `link` (a live table's link column, whose cells open what they name) are data. The rest are hidden (isHiddenColumn) and always come last: `tone`, a
   *  live table's or a diff's row tone (src/shared/live/catalog.ts), and a diff's suffix, `old` (a previous value), `mark`
   *  (the change marker) and `leftRow`/`rightRow` (each input's 1-based row); and `hidden`, a live table's identity column,
   *  which its owner's row actions read but the grid never shows; and `link`, a live table's data column whose cells the grid
   *  draws as links (src/shared/live/catalog.ts). */
  role?: 'xml' | 'json' | 'plan' | 'udt' | 'vector' | 'old' | 'mark' | 'leftRow' | 'rightRow' | 'tone' | 'link' | 'hidden'
  /** A previous-value column's (role `old`) pair index: the data column it belongs to. */
  of?: number
  maxLength?: number
  precision?: number
  scale?: number
  nullable: boolean
  /** char, varchar, text, nchar, nvarchar and ntext: the collation SqlClient read from the result's metadata, when it could. */
  collation?: ResultCollation
  /** How its values compare (docs/ipc.md, Column sort kinds). The backend always sends it; read it only through `sortKindOf`. */
  sortKind?: SortKind
}
/**
 * A character column's collation (docs/ipc.md, Cell lengths): its Windows locale id, SQL sort id (non-zero for SQL_
 * collations), the code page char and varchar values use (0 for a _UTF8 collation), whether it is a _UTF8 collation, and
 * its comparison flags as SqlCompareOptions bits: IgnoreCase 1, IgnoreNonSpace 2, IgnoreKanaType 8, IgnoreWidth 16,
 * BinarySort2 16384, BinarySort 32768.
 */
export interface ResultCollation { lcid: number; sortId: number; codePage: number; utf8: boolean; options: number }
/** Why a result stopped storing rows: execution always continues. */
export type TruncationReason = 'rowLimit' | 'queryBudget' | 'globalBudget' | 'systemMemory'
/**
 * A result set kept in the backend's memory. Rows are read in pages through the results port; `rowsAvailable` counts the
 * rows in sealed pages, which is what can be read now. A result belongs to one backend generation.
 */
export interface ResultDescriptor {
  generation: number
  resultId: number
  index: number
  batchNumber: number
  iteration: number
  /** `diff`: a unified diff of two other results of the query (results.diff); `pivot`: a pivot of one (results.pivot); `combined`: combined rows across targets (results.combine). */
  kind: 'rows' | 'executionPlan' | 'diff' | 'pivot' | 'combined'
  columns: ResultColumn[]
  rowsRead: number
  rowsStored: number
  rowsAvailable: number
  bytesStored: number
  truncatedCells: number
  state: 'open' | 'complete' | 'released'
  truncated?: TruncationReason
  incomplete: boolean
  /** The query's own name for the set, from a `#Name="…"` marker comment before its statement (docs/ipc.md): 1 to 128
   *  characters, no control, line separator or bidirectional characters. Absent when the set has none. */
  name?: string
  /** A BigQuery result's residence (docs/bigquery.md, Residence): `memory`, or `remote` when its rows stay in BigQuery's
   *  destination table and are read in blocks as the grid scrolls. Absent for SQL Server. */
  residence?: ResultResidence
  /** BigQuery's total row count, which may pass `rowsAvailable` (the 2,147,483,647-row cap). */
  rowsTotal?: number
  /** Bumped by each switch between memory and windowed (resultSet.residence): pages read under an older revision are stale. */
  revision?: number
  /** A windowed result's projected size in memory (its measured row cost times its rows): Load into memory is offered
   *  only while it fits the result memory free at that point (docs/bigquery.md, Load into memory). */
  projectedBytes?: number
  /** Multi-server: target key (absent for single-server and combined sets). */
  targetKey?: string
  /** Multi-server: 0-based statement slot across targets. */
  statementSlot?: number
  /** Multi-server: true when this target's transaction was rolled back after producing preview rows. */
  rolledBackPreview?: boolean
}
/** Where a BigQuery result's rows live: `remote` is windowed in BigQuery. */
export type ResultResidence = 'memory' | 'remote'
/**
 * One line of the Messages tab: SQL errors, cancellation and timeout are `error` entries (red, in order); what the script
 * printed (PRINT, RAISERROR with severity 10 or less) is `print`, which opens the Messages strip under the results; SQL
 * Server's other informational messages (warnings such as 8153, SET STATISTICS output, DBCC) are `server`, which show in the
 * strip without opening it; Varia's own lines (row counts, notes) are `info`.
 */
export interface MessageEntry {
  text: string; kind: 'info' | 'server' | 'print' | 'error'
  /** Absolute source line for a submitted SQL batch error. Procedure-relative and non-SQL errors have no query location. */
  line?: number
  targetKey?: string
  dialect?: ProviderId
}
/** `detached`: a BigQuery job left running (Leave it running), which carries on in BigQuery; `superseded`: a later query.attach
 *  took this attachment's job over. */
export type QueryStatus = 'completed' | 'completedWithErrors' | 'failed' | 'cancelled' | 'timedOut' | 'detached' | 'superseded'
/** The query.execute summary: the rows stay in the backend (ResultClient reads them). `completedAt` is the backend's
 *  local time with 7 fractional digits, for SSMS's "Completion time:" line. */
export interface QueryResult {
  runProof?: import('./query-hints/run-evidence').QueryRunProof
  resultSets: ResultDescriptor[]
  /** Toolbar-captured plans are kept separately from the data grids. */
  planSets?: ResultDescriptor[]
  /** Result IDs with a known order across toolbar and SQL-returned plans. */
  planOrder?: number[]
  discardedResultSets: number
  messages: MessageEntry[]
  recordsAffected: number
  elapsedMs: number
  /** `completedWithErrors`: every batch ran and at least one raised an error (`error` names the first such batch).
   *  `failed`: an error stopped execution (before the first batch, with `stopOnError`, or by closing the session). */
  status: QueryStatus
  error?: { code: string; message: string; batchNumber: number; iteration: number }
  completedBatches: number
  totalBatches: number
  database: string
  messagesTruncated: boolean
  /** `stoppedBytes`: the figure the query stopped storing at, past its half or the whole budget, as it was then (the limit
   *  can change while the backend runs); absent when it did not stop for the budget. */
  budget: { usedBytes: number; globalBytes: number; queryBytes: number; stoppedBytes?: number } & MemoryOrder
  completedAt: string
  /** The session's SPID and login (SUSER_SNAME(), ≤ 128 characters), read once when it opened; both are present while it
   *  is still open after the script. Its open transaction is read only when it is about to end (`query.session.state`). */
  spid?: number
  login?: string
  /** Per-script provider counters. Absent unless requested; separate from elapsedMs and rendering. */
  clientStatistics?: import('./client-statistics').ClientStatisticsSample
  /** A BigQuery query's job (docs/bigquery.md, Execution); absent for SQL Server. */
  job?: BigQueryJobSummary
  /** BigQuery: the newest stale mark the connection's Search Objects index has not spent; Object Search asks one stale-only build
   *  per new mark (docs/object-search.md, BigQuery). */
  indexStale?: number
  /** BigQuery: the tab's session after the run, as the query bar shows it; absent for a run outside it (Fresh each run). */
  bigQuerySession?: BigQuerySessionInfo
  /** Live transaction nesting count observed out-of-band after execution (`@@TRANCOUNT` or BigQuery `0 | 1`). */
  tranCount?: number
  /** Observed transaction health (`none` | `open` | `uncommittable` | `unknown`). */
  tranState?: TransactionStateKind
  /** `XACT_STATE()` when inspected or observed via Error 3930 / fallback probe (`unknown` until inspected). */
  xactState?: XactStateKind
  /** UTC epoch milliseconds when the active transaction was first opened/observed; preserved across batches while open. */
  tranOpenedAt?: number
}
export type TransactionStateKind = 'none' | 'open' | 'uncommittable' | 'unknown'
export type XactStateKind = 'committable' | 'uncommittable' | 'none' | 'unknown'
export type TransactionActionKind = 'commit' | 'commitAll' | 'rollback'
export interface TransactionActionParams {
  connectionId: string
  sessionId?: string
  tabId?: string
  action: TransactionActionKind
}
export interface TransactionActionResult {
  tranCount: number
  tranState: TransactionStateKind
  xactState: XactStateKind
  tranOpenedAt?: number
}
export const multiQueryTargetStatuses = ['committed', 'succeeded', 'rolledBack', 'commitInDoubt', 'failed', 'cancelled', 'timedOut', 'skipped'] as const
export type MultiQueryTargetStatus = typeof multiQueryTargetStatuses[number]
export const multiQueryTargetPhases = ['pending', 'preflight', 'running', 'atBarrier', 'committing', 'rollingBack', ...multiQueryTargetStatuses] as const
export type MultiQueryTargetPhase = typeof multiQueryTargetPhases[number]
export const queryMultiStatuses = ['completed', 'completedWithErrors', 'partialFailure', 'rolledBack', 'commitInDoubt', 'failed', 'cancelled', 'timedOut'] as const
export type QueryMultiStatus = typeof queryMultiStatuses[number]
export interface MultiTargetError { code: string; message: string; batchNumber?: number; iteration?: number; line?: number }
export interface MultiTargetOutcome {
  targetKey: string
  provider: ProviderId
  label: string
  environment?: string
  status: MultiQueryTargetStatus
  batchesCompleted: number
  batchesTotal: number
  rowsAffected: number
  elapsedMs: number
  resultSetIds: number[]
  spid?: number
  login?: string
  bytesProcessed?: number
  job?: BigQueryJobSummary
  error?: MultiTargetError
}
export interface QueryMultiResult {
  status: QueryMultiStatus
  mode: MultiQueryMode
  targets: MultiTargetOutcome[]
  resultSets: ResultDescriptor[]
  discardedResultSets: number
  messages: MessageEntry[]
  messagesTruncated: boolean
  elapsedMs: number
  budget: { usedBytes: number; globalBytes: number; queryBytes: number; stoppedBytes?: number } & MemoryOrder
  completedAt: string
  combineWarnings?: string[]
}
/** A BigQuery query job's destination table (an anonymous temporary result table in a `_`-prefixed hidden dataset, or a named table). */
export interface BigQueryDestinationTable {
  project: string
  dataset: string
  table: string
  /** True when BigQuery wrote results to an anonymous temporary table (dataset starts with `_`). */
  temporary: boolean
}
/** A BigQuery script child SELECT job's destination table, mapped to its 1-based result set index and optional `#Name` label. */
export interface BigQueryChildTable {
  resultIndex: number
  name?: string
  jobId: string
  location?: string
  rows?: number
  bytesProcessed?: number
  destination: BigQueryDestinationTable
}
/** A BigQuery job label key/value pair. */
export interface BigQueryJobLabel {
  key: string
  value: string
}
/** A BigQuery query job: its id, statistics, destination table(s), and job information BigQuery reported (each absent when
 *  it did not, as the emulator does not). Bytes are priced on demand by `src/shared/bigquery/cost.ts`. */
export interface BigQueryJobSummary {
  project: string
  jobId: string
  location?: string
  /** BigQuery's statement type, such as SELECT, INSERT, CREATE_TABLE or SCRIPT. */
  statementType?: string
  bytesProcessed?: number
  bytesBilled?: number
  cacheHit?: boolean
  slotMs?: number
  user?: string
  createdAt?: number
  startedAt?: number
  endedAt?: number
  priority?: string
  /** Whether the job ran with Legacy SQL (`false` for GoogleSQL; absent when unknown). */
  useLegacySql?: boolean
  maximumBytesBilled?: number
  /** Whether the job ran inside a BigQuery session (the session id itself stays in the backend). */
  session?: boolean
  labels?: BigQueryJobLabel[]
  destination?: BigQueryDestinationTable
  childTables?: BigQueryChildTable[]
  /** Parent script job id when this job is a script child; absent on top-level jobs. */
  parentJobId?: string
}
/** An idle session's open transaction as `query.session.state` read it: `checked` is false when its SET options (SHOWPLAN_*,
 *  NOEXEC, PARSEONLY or FMTONLY ON) kept the SELECT from returning @@TRANCOUNT, so it may hold one. */
export interface SessionState { transactionCount: number; checked: boolean; /** BigQuery: whether the session holds a job running or detached in BigQuery. */ job?: 'running' | 'none'; /** Lazy `XACT_STATE()` when `inspectXactState: true`. */ xactState?: XactStateKind }
/** Orders each feature's memory reports. Results events and summaries share a sequence within a backend generation. */
export interface MemoryOrder { generation: number; seq: number }
/** One of the largest results a results.memory event names: its rows as read and what holds them now. `progress` (0 to
 *  100) only while it unpacks; `live` for a live view's table, `baseline` for a pinned baseline. */
export interface ResultMemoryEntry { resultId: number; logicalBytes: number; storedBytes: number; state: 'raw' | 'partial' | 'packed' | 'unpacking'; progress?: number; live?: true; baseline?: true }
/** One pinned baseline held in backend memory (at most 8), always reported separately from `largest` so small baselines stay visible. */
export interface ResultMemoryBaseline { resultId: number; label: string; rows: number; logicalBytes: number; storedBytes: number; state: 'raw' | 'partial' | 'packed' | 'unpacking'; createdAt: number }
/** The page codec's counters since the backend started; times in microseconds. `name` and `level` only while compression is on. */
export interface ResultCodecCounters {
  name?: string; level?: number; pagesPacked: number; pagesUnpacked: number; packInputBytes: number; packMicroseconds: number
  unpackOutputBytes: number; unpackMicroseconds: number; cacheHits: number; cacheLookups: number; lastUnpackMicroseconds: number
}
/** What the result store holds, with each results.memory event (the Memory panel's Nerd metrics). `logicalBytes` is the rows as
 *  read, `storedBytes` what holds them (raw plus compressed pages); `compressedBytes` the packed pages, which hold
 *  `packedLogicalBytes` of rows; `cacheBytes` the decompressed pages kept for reads. `largest` is largest as read first.
 *  `baselines` lists every pinned baseline (up to 8) independently of `largest`. */
export interface ResultMemoryDetail {
  logicalBytes: number; storedBytes: number; compressedBytes: number; packedLogicalBytes: number; cacheBytes: number
  largest: ResultMemoryEntry[]; codec: ResultCodecCounters; heap: { committedBytes: number; freeBytes: number }
  /** Windowed BigQuery results' block caches (docs/bigquery.md, Blocks), part of the global budget. */
  windowCacheBytes?: number
  /** Every pinned baseline (at most 8), always included regardless of size. */
  baselines?: ResultMemoryBaseline[]
  /** Bytes currently held by pinned baselines and the baseline budget cap (25% of globalBytes). */
  baselineUsedBytes?: number
  baselineLimitBytes?: number
}
/** What every connection's Search Objects index holds, with each explorer.index.memory event (the Memory panel's Nerd
 *  metrics). Objects and definitions count each held table once (a shared resource set once): `definitions` and
 *  `packedDefinitions` are objects, `definitionTexts` and `packedTexts` the distinct texts behind them. `packedBytes` is what
 *  the packed texts cost and `packedTextBytes` what they would as strings. `texts` and `references` are the shared pool's
 *  distinct texts and the references to them. `recordBytes`, `stubBytes`, `listingBytes`, `nameBytes`, `definitionBytes`,
 *  `leasedEvictedBytes` and `readingBytes` (what reads still running added) add up to the budget's use. `scratchBytes` counts
 *  active cold-scan and read-alone scratch (held back inside the limit); `pendingWriteBytes` counts queued saves and
 *  pendingPass2 bytes (overlapping held units, counter only); `sqliteNativeBytes` reports SQLite's pinned connection caches
 *  outside the budget (~9 MiB while open, 0 store-less). `cut` is definitions left out or cut short, `childrenLeftOut`
 *  databases indexed without their children. The times are absent before the first build or search. */
export interface IndexMemoryDetail {
  connections: number; objects: number; texts: number; references: number; definitions: number; packedDefinitions: number; definitionTexts: number; packedTexts: number
  packedBytes: number; packedTextBytes: number; cut: number; childrenLeftOut: number; recordBytes: number; nameBytes: number; definitionBytes: number; readingBytes: number
  lastBuildMs?: number; lastSearchMs?: number
  stubBytes?: number; listingBytes?: number; leasedEvictedBytes?: number; scratchBytes?: number; pendingWriteBytes?: number; sqliteNativeBytes?: number
}
/** How the saved Search Objects index stands (docs/object-search.md, Saved index): encrypted under the key main holds,
 *  unencrypted by the user's choice where the system has no key store, turned off in Options, off because there is no key
 *  store, unavailable because its folder cannot be used, paused while another process holds the store, off for the
 *  session after a second damaged file, or off because the store's SQLite engine could not load on this system. */
export type IndexStoreMode = IndexStoreConfigureMode | 'unavailable' | 'heldElsewhere' | 'damaged' | 'noEngine'
/** The modes main configures the store in (explorer.indexStore.configure); the rest of IndexStoreMode are states the store reports. */
export const indexStoreConfigureModes = ['encrypted', 'clearText', 'disabled', 'noKeyStore'] as const
export type IndexStoreConfigureMode = typeof indexStoreConfigureModes[number]
/** The saved index as the Memory panel shows it: the units it holds (files, a name kept from the file-per-unit store), their
 *  bytes, and the disk limit, and keyReset
 *  when the saved indexes were reset this run because their key could no longer be read. Never a path, a key or a name. */
export interface IndexStoreStatus { mode: IndexStoreMode; files: number; bytes: number; limitBytes: number; keyReset?: true; pagesBytes?: number; fileBytes?: number }
/** explorer.indexStore.clear: the units the cleared store held, their bytes, and kept (always 0: a file that can't be deleted
 *  goes at the next open). */
export interface IndexStoreCleared { files: number; bytes: number; kept: number }
/** The most databases, datasets or targets one explorer.index.changed event names (the backend's IndexChangedNotifier.MaxItems). */
export const indexChangedMaxItems = 64
export const indexChangedReasons = ['attached', 'evicted', 'invalidated'] as const
export type IndexChangedReason = typeof indexChangedReasons[number]
/** The global explorer.index.changed event as main sends it to the page (`varia:index-changed`; docs/ipc.md, Global index
 *  events), stamped with the backend generation it came from. `attached` names the SQL Server databases, or the BigQuery
 *  datasets, whose tier attached; `evicted` the hydrated targets that left memory; `invalidated` says the index starts over
 *  (Clear, a new key, a mode change, or turning saving off). `sequence` is the connection's attach sequence. A list holds at most
 *  `indexChangedMaxItems` names: `truncated` says there were more (a truncated `evicted` means every target). */
export type IndexChangedEvent = { connectionId: string; generation: number; sequence: number } & (
  | { reason: 'attached'; databases?: string[]; datasets?: { project: string; dataset: string }[]; truncated?: true }
  | { reason: 'evicted'; targets: { project: string; dataset: string; name: string }[]; truncated?: true }
  | { reason: 'invalidated' }
)
/** Rows read so far for one result set of a running script, and why it stopped storing them once it has. */
export interface ResultProgress { resultId: number; rowsRead: number; rowsStored: number; rowsAvailable: number; bytesStored: number; truncated?: TruncationReason }
/** Pushed while a script runs (EVENT frames, then the results port). The summary is authoritative once it arrives. */
export type QueryEvent =
  | { type: 'session.opened'; spid: number; login?: string }
  /** A SQL Server batch is waiting for cancellation, possibly after Execution Time-Out. CloseId expires with that batch. */
  | { type: 'query.stopping'; rollingBack: boolean; closeId?: string; spid?: number; targetKey?: string }
  | { type: 'resultSet.opened'; descriptor: ResultDescriptor }
  | { type: 'resultSet.closed'; descriptor: ResultDescriptor }
  /** A BigQuery result switched between memory and windowed under a new revision (a misestimate, Load into memory). Essential. */
  | { type: 'resultSet.residence'; descriptor: ResultDescriptor }
  /** Non-droppable metadata update for a stored result (e.g. marked as a rolled-back preview after Phase 2 rollback). */
  | { type: 'resultSet.meta'; resultId: number; rolledBackPreview: boolean; generation: number }
  | {
      type: 'multiQuery.targetState'
      targetKey: string
      phase: MultiQueryTargetPhase
      batchesCompleted: number
      batchesTotal: number
      rowsAffected: number
      resultSetCount: number
      elapsedMs: number
      bytesProcessed?: number
      errorCode?: string
      errorMessage?: string
    }
  | { type: 'progress'; completedBatches: number; totalBatches: number; batchNumber: number; iteration: number; results: ResultProgress[] }
  | { type: 'messages'; messages: MessageEntry[] }
  | QueryJobEvent
/** A BigQuery request's top-level job as it starts (`running`) and finishes (`done`): its id, project and location, whether
 *  it is auxiliary, and the session's tracked transaction as the job started. Never the session id. Essential. */
export interface QueryJobEvent { type: 'query.job'; jobId: string; project: string; location?: string; state: 'running' | 'done'; auxiliary: boolean; transaction: 'none' | 'open' | 'unknown'; targetKey?: string }
/** `viewId` reads through a view of the result (results.view); `firstRow` then counts view positions. `viewer` names the grid
 *  reading a windowed BigQuery result, whose read-ahead follows that grid's scrolling. */
export interface ResultsReadParams { resultId: number; firstRow: number; maxRows: number; viewId?: number; viewer?: number }
/** `nextRow` follows the last row sent; `complete` means no rows remain to be read. */
export interface ResultsReadResult { nextRow: number; rowsAvailable: number; complete: boolean; pages: number; rows: number }
export interface ResultsCloseResult { closed: number; usedBytes: number }
/** Up to `limits.rowSizes.maxRows` rows' byte sizes from `firstRow`. */
export interface ResultsRowBytesParams { resultId: number; firstRow: number; count: number; viewId?: number }
/** How a sort key compares a column: by value (its SQL type and collation, NULL lowest), or, for text and binary
 *  columns, by each cell's characters or bytes (other columns sort by value). */
export type ViewSortMode = 'value' | 'chars' | 'bytes'
export interface ViewSortKey { column: number; descending: boolean; mode: ViewSortMode }
/** Selected cells a filter takes its values from: [first, count] ranges of positions in a view (`viewId`) or the result. */
export interface ViewCells { ranges: [number, number][]; viewId?: number }
/** A results.view filter. `in`, `notIn` and `between` compare a column's values, by its type and collation as the sort does,
 *  with those of base `rows` (one per distinct value; `between`'s lowest and highest) and, for `in` and `notIn`, NULL when
 *  `nulls` is set; or with the selected `cells`, which the view resolves to rows. `duplicates` keeps the rows whose values
 *  in `columns` repeat (NULL equal to NULL), each group together. `groups` keeps the rows of the values a distinct
 *  snapshot of `column` ticks (results.distinct), however many; the first view it builds freezes the snapshot. `keepRows`
 *  (Keep Selected Rows) names no column: it keeps the rows the selected `cells` cover, which the view resolves to base
 *  `rows` (1 to `limits.transpose.maxRows`), whatever their values. */
export type ViewFilter =
  | { op: 'in' | 'notIn' | 'between'; column: number; rows: number[]; nulls?: boolean }
  | { op: 'in' | 'notIn' | 'between'; column: number; cells: ViewCells }
  | { op: 'duplicates'; columns: number[] }
  | { op: 'groups'; column: number; snapshotId: number }
  | { op: 'keepRows'; rows: number[] }
  | { op: 'keepRows'; cells: ViewCells }
  | KindFilter
/** A comparison row's kind as a `kind` filter names it; a changed entry's halves are `changed`. */
export type DiffKindName = 'same' | 'changed' | 'added' | 'removed'
/** `kind` keeps a comparison's (kind `diff`) rows of 1 to `limits.diff.maxKinds` distinct kinds, read from its change index;
 *  it names no column, and is refused on any other result. Its resolved form lists the kinds in the order same, changed,
 *  added, removed. */
export interface KindFilter { op: 'kind'; kinds: DiffKindName[] }
/** A `groups` filter as a view applied it: whether it keeps (else drops) the `values` it names and NULL (`nulls`), the
 *  one value's representative `row` when it names exactly one besides NULL, and `digest`, 32 hex digits naming what it
 *  keeps: two value lists over the same rows that tick the same values have the same digest whatever their snapshots. */
export interface ResolvedGroupsFilter { op: 'groups'; column: number; snapshotId: number; keep: boolean; values: number; nulls: boolean; row?: number; digest: string }
/** A filter as a view applied it: cells resolved to base rows, which build the same filter again. A value filter's rows are
 *  each its value's lowest base row, so filters of the same values resolve to the same rows. */
export type ResolvedViewFilter =
  | { op: 'in' | 'notIn' | 'between'; column: number; rows: number[]; nulls: boolean }
  | { op: 'duplicates'; columns: number[] }
  | ResolvedGroupsFilter
  | { op: 'keepRows'; rows: number[] }
  | KindFilter
/** results.view: up to `limits.views.maxKeys` keys on distinct columns and up to `limits.views.maxFilters` filters (at least
 *  one of either), the filters first; `replaces` names a view of the same result that this one supersedes. */
export interface ResultsViewParams { resultId: number; sort: ViewSortKey[]; filters?: ViewFilter[]; replaces?: number }
/** `rows` is the view's row count (the rows sealed when it was built that its filters kept), `baseRows` the result's rows
 *  it was built from (those sealed then), `complete` that those were all the result's rows, `approximate` that a key
 *  compared a truncated value's stored prefix or an estimated length; `filters`, when the request had them, are those
 *  filters resolved. */
export interface ResultsViewResult { viewId: number; rows: number; baseRows: number; complete: boolean; approximate: boolean; filters?: ResolvedViewFilter[] }
export interface ResultsViewCloseParams { resultId: number; viewIds: number[] }
export interface ResultsViewCloseResult { closed: number }
/** How results.identify tells a result's rows apart: a unique key column it picks (else the whole row), a given column,
 *  or every value in the row. */
export type IdentityBy = 'auto' | 'column' | 'row'
/** results.identify (highlights): `column` only with `by: 'column'`. The result must have finished loading. */
export interface ResultsIdentifyParams { resultId: number; by: IdentityBy; column?: number }
/** `column` is the key column, -1 for the whole row; `unique`, that no two rows share an identity; `approximate`, that a
 *  truncated value's stored prefix was hashed. */
export interface ResultsIdentifyResult { column: number; unique: boolean; approximate: boolean; rows: number }
/** Identities (below 2^53; -1 for a row past those identified) of up to `limits.identity.maxRows` rows or view positions. */
export interface ResultsRowIdsParams { resultId: number; firstRow: number; count: number; viewId?: number }
export interface ResultsRowIdsResult { firstRow: number; ids: number[]; rows: number }
/** Every row (view position with `viewId`) whose identity is one of `ids`. */
export interface ResultsFindRowsParams { resultId: number; ids: number[]; viewId?: number }
/** `positions` ascend; `marks[k]` is the index in `ids` of position k's identity; `truncated`, that more rows matched
 *  than `limits.identity.maxMatches`. */
export interface ResultsFindRowsResult { positions: number[]; marks: number[]; truncated: boolean; rows: number }
/** results.diff: compares two complete results (same query, cross-tab, or against a pinned baseline; `left` the earlier and
 *  `right` the later) and stores the unified diff as a new result owned by `owner` (charging its query budget, never BaselineBudget).
 *  `context`: unchanged rows shown around each change (default 1; -1 for all); `exact`: text compared character for character
 *  instead of by collation. `layout`: `unified` (default: a changed entry as a − row and a + row) or `entry` (one row an entry,
 *  each pair's old value in a previous-value column; at most `limits.diff.maxEntryPairs` pairs). `replaces`: a comparison of
 *  the same two inputs (either order) this one replaces, whose whole charge raises the query's memory limit while both are held. */
export interface ResultsDiffParams { left: number; right: number; exact?: boolean; context?: number; match?: DiffMatch; layout?: DiffLayout; replaces?: number; owner?: number }
/** results.pinBaseline: clones a complete in-memory result into the bounded BaselineBudget (max 8, max 25% of globalBytes). */
export interface ResultsPinBaselineParams { generation: number; resultId: number; label?: string }
export interface ResultsPinBaselineResult { descriptor: ResultDescriptor; label: string; createdAt: number; sourceResultId: number; baselineUsedBytes: number; baselineLimitBytes: number }
/** results.unpinBaseline: releases a pinned baseline by id. */
export interface ResultsUnpinBaselineParams { generation: number; resultId: number }
export interface ResultsUnpinBaselineResult { unpinned: boolean; usedBytes: number; baselineUsedBytes: number; baselineLimitBytes: number }
/** results.renameBaseline: renames an active pinned baseline. */
export interface ResultsRenameBaselineParams { generation: number; resultId: number; label: string }
export interface ResultsRenameBaselineResult { resultId: number; label: string }
/** A comparison's stored shape: two rows a change (`unified`) or one row an entry (`entry`). */
export type DiffLayout = 'unified' | 'entry'
/** How results.diff matches rows: `auto` (absent: the first unique key column, else whole rows), `position` (the n-th row
 *  with the n-th), `rows` (whole rows) or `columns` (a composite key of 1 to `limits.diff.maxKeyColumns` distinct pair
 *  indexes; NULL matches NULL, and a key that repeats pairs in order, flagged `dup`). */
export type DiffMatch = { mode: 'auto' } | { mode: 'position' } | { mode: 'rows' } | { mode: 'columns'; columns: number[] }
export type DiffMatchMode = DiffMatch['mode']
/** What matched rows: `auto` with its key column's name, `rows` (asked, or when auto found no key), `position`, or
 *  `columns` with the key columns' names. */
export interface DiffMatchUsed { mode: DiffMatchMode; columns: string[] }
/** `descriptor` is the diff's result (kind `diff`); `match` what matched rows; counts by kind, `soft` the values equal only
 *  by collation; `leftOnly` and `rightOnly` the columns not compared; `repeated` the entries whose key repeats, `possible`
 *  the removed and added row pairs that look alike (`possibleSkipped`: too many unmatched rows to look); `nothingPaired`
 *  that both inputs have rows and none matched; `columnChanges` each pair's changed and soft cells; `trailingHidden` the
 *  unchanged entries left out after the last stored row. */
export interface ResultsDiffResult {
  descriptor: ResultDescriptor; match: DiffMatchUsed; same: number; changed: number; added: number; removed: number; soft: number; approximate: boolean
  leftOnly: string[]; rightOnly: string[]; repeated: number; possible: number; possibleSkipped: boolean; nothingPaired: boolean
  columnChanges: { changed: number; soft: number }[]; trailingHidden: number
  /** Up to `limits.diff.overviewBuckets` even buckets of the stored rows, each the bits of the kinds in it: 1 changed, 2
   *  added, 4 removed (0: unchanged rows only). */
  overview: number[]
  /** The change units over every stored row: each changed cell a tone lists (a cut tone one more) and each added or removed row. */
  units: number
  /** The layout written. */
  layout: DiffLayout
}
/** results.diffSeek on a comparison: the next or previous change unit from `from` (-1: before the first), wrapping round,
 *  or the position of a look-alike row's partner (`partnerOf`). Positions are `viewId`'s when given, else stored rows. */
export type ResultsDiffSeekParams =
  | { resultId: number; viewId?: number; from: number; direction: 'next' | 'previous' }
  | { resultId: number; viewId?: number; partnerOf: number }
/** The position landed on, the pair index (data column) of its cell (0 for an added, removed or cut unit), the unit's number
 *  (`index`, 1 to `total`), the change units in the view and the rows it shows (`rows`, above `row`); or `none` (nothing
 *  found), or `hidden` (the partner exists but the view hides it; `partnerOf` only). */
export type ResultsDiffSeekResult = { row: number; column: number; index: number; total: number; rows: number } | { none: true } | { hidden: true }
/** What a pivot value computes over each cell's rows: COUNT(column) (COUNT(*) without a column), COUNT(DISTINCT column),
 *  SUM, AVG, MIN or MAX. */
export type PivotAggregate = 'count' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max'
/** One pivot value; only `count` may leave out its column (it then counts rows). */
export interface PivotValueSpec { aggregate: PivotAggregate; column?: number }
/** results.pivot: groups a complete result's rows (through `viewId`'s order and filters when given) by up to
 *  `limits.pivot.maxRowFields` distinct `rows` columns and an optional `column` column (not one of them), and stores 1 to
 *  `limits.pivot.maxValues` `values` of each group as a new result of the query. SUM and AVG take only numeric columns. */
export interface ResultsPivotParams { resultId: number; rows: number[]; column?: number; values: PivotValueSpec[]; viewId?: number }
/** results.pivot's answer: the pivot stored as a new result of the source's query (`descriptor`, kind 'pivot'), the source
 *  rows it read, how many row groups and column groups it has (every one shown: a pivot past `limits.pivot` is refused), and
 *  whether a truncated value's stored prefix was grouped or compared. */
export interface ResultsPivotResult { descriptor: ResultDescriptor; rows: number; rowGroups: number; columnGroups: number; approximate: boolean }
/** results.combine: combines 2 to 32 complete `rows` results of one multi-server query into a `combined` result. */
export interface ResultsCombineParams { resultIds: number[]; statementName?: string }
export interface ResultsCombineResult { descriptor: ResultDescriptor; warnings?: string[] }
/** results.search: the cells whose grid text contains `text` (1 to `limits.search.maxText` characters), through `viewId`'s
 *  order when given (rows are then view positions). Up to `maxMatches` of them come back in whole rows: from `fromRow` on,
 *  or with `backward` the last ones before `fromRow`. Text columns compare by their collation; others ignore case. */
export interface ResultsSearchParams { resultId: number; text: string; fromRow: number; maxMatches: number; backward?: boolean; viewId?: number }
/** `rows` searched (the rows sealed so far, or the view's); `total` matches among them; the run's matches as
 *  (`matchRows[k]`, `matchColumns[k]`) in row then column order, `first` the matches before the run's first (when it is empty,
 *  those before `fromRow`). `complete`: those rows were all the result's; `approximate`: a truncated value was searched by
 *  its stored prefix. `matchedColumns`: every distinct column that held at least one match across the searched rows, ascending. */
export interface ResultsSearchResult { rows: number; total: number; first: number; matchRows: number[]; matchColumns: number[]; complete: boolean; approximate: boolean; matchedColumns?: number[] }
/** results.profile: up to `limits.profile.maxColumns` distinct columns of a result, through its view when `viewId` is
 *  given; no columns answers only the rows' byte sizes. */
export interface ResultsProfileParams { resultId: number; columns: number[]; viewId?: number }
/** Lowest, highest and average of a length (characters, DATALENGTH or a row's bytes); `exact` is false when an estimate
 *  took part. */
export interface ProfileLengths { min: number; max: number; average: number; exact: boolean }
/** What a histogram buckets: values (numbers), instants (date and time types, in .NET ticks), characters (text) or bytes
 *  (binary). */
export type ProfileBasis = 'value' | 'time' | 'chars' | 'bytes'
/** `limits.profile.bins` equal buckets from `low` to `high`, both included. */
export interface ProfileHistogram { basis: ProfileBasis; low: number; high: number; counts: number[] }
/** One column's aggregates: `values` non-NULL cells, `nulls` the rest; `distinct` by the column's collation, an estimate
 *  when `distinctExact` is false; `min` and `max` as display text (binary as 0x hex, at most `limits.profile.valueChars`
 *  characters and "…"; absent without values); `approximate` when a truncated cell's stored prefix took part. `chars` and
 *  `bytes` only for text and binary columns, `histogram` only for columns with something to bucket. */
export interface ColumnProfile {
  column: number; values: number; nulls: number; distinct: number; distinctExact: boolean; min?: string; max?: string; approximate: boolean
  chars?: ProfileLengths; bytes?: ProfileLengths; histogram?: ProfileHistogram
}
/** `rows` profiled (the view's, or the rows sealed when it ran) and whether that was all of them; the rows' byte sizes
 *  (absent without rows); the columns asked for, in order. */
export interface ResultsProfileResult { rows: number; complete: boolean; rowBytes?: ProfileLengths; columns: ColumnProfile[] }
/** results.selectionStats: live selection summary over 1..64 cell parts of a result or view (ViewId). */
export interface ResultsSelectionStatsParams { resultId: number; parts: readonly CopyPart[]; viewId?: number; rotated?: boolean; maxScanCells?: number }
/** Aggregated selection summary: exact BigInt/BigInteger scaled decimal sum/min/max when numeric columns are selected,
 *  rounded avg (<= 6 fractional digits trimmed), bounded distinct count, and partial/timedOut indicators. */
export interface ResultsSelectionStatsResult {
  cells: number; scannedCells: number; nonNull: number; distinct: number; distinctExact: boolean
  numericCount: number; sum?: string; avg?: string; min?: string; max?: string; nonFinite?: number
  partial: boolean; timedOut?: boolean
}
/** results.distinct: keeps a column's distinct values through `viewId`'s rows when given (else the rows sealed now) as a
 *  snapshot the funnel's checklist reads by window (results.distinctRead) and ticks (results.distinctTick), closed with
 *  results.distinctClose or its result. Every value and NULL start ticked, or with `keptViewId`, another view of the
 *  result, ticked when a row of that view holds it (rows sealed after that view was built count as held). */
export interface ResultsDistinctParams { resultId: number; column: number; viewId?: number; keptViewId?: number }
/** The snapshot's id; `rows` grouped and whether they were all the result's; `nulls` NULL and unreadable cells; `distinct`
 *  the values; `approximate` when a truncated value compared by its stored prefix; `checked` the values ticked and
 *  `nullsChecked` NULL's tick. */
export interface ResultsDistinctResult { snapshotId: number; rows: number; complete: boolean; nulls: number; distinct: number; approximate: boolean; checked: number; nullsChecked: boolean }
/** results.distinctRead: 1 to `limits.distinct.maxWindow` values from `offset`, most frequent first (ties by value) or by
 *  value, among those whose display text contains `search` (compared as the results search compares a cell) when given. */
export interface ResultsDistinctReadParams { resultId: number; snapshotId: number; order: 'count' | 'value'; offset: number; count: number; search?: string }
/** A distinct value: its `group` (its place in value order, which ticks and filters name), its representative base row (the
 *  lowest holding it), its display text (binary as 0x hex, at most `limits.distinct.valueChars` characters and "…"), its
 *  count and its tick. */
export interface DistinctValue { group: number; row: number; text: string; count: number; checked: boolean }
/** `total` values the search kept (every value without one); `values` the window from `offset`; the ticks as now. */
export interface ResultsDistinctReadResult { total: number; offset: number; values: DistinctValue[]; checked: number; nullsChecked: boolean }
/** results.distinctTick: ticks (`checked`) or clears values in one mode at most: 1 to `limits.distinct.maxWindow` `groups`;
 *  every value (`all`), only those whose text contains `search` with one; 1 to `limits.distinct.maxWindow` sorted, disjoint
 *  `ranges` of `[offset, count]` in the list `order` reads (searched with a `search`), which `toggle` ticks when any of them
 *  (or NULL, when `nulls` is given) is cleared and else clears, ignoring `checked`; or `invert`, which flips every value.
 *  `nulls` sets NULL's tick, alone or with a mode. Refused once a groups filter uses the snapshot. */
export interface ResultsDistinctTickParams {
  resultId: number; snapshotId: number; checked: boolean; groups?: number[]; all?: true; search?: string; nulls?: boolean
  order?: 'count' | 'value'; /** Sorted and disjoint. */ ranges?: [offset: number, count: number][]; toggle?: true; invert?: true
}
export interface ResultsDistinctTickResult { checked: number; nullsChecked: boolean }
export interface ResultsDistinctCloseParams { resultId: number; snapshotIds: number[] }
export interface ResultsDistinctCloseResult { closed: number }
/** `bytes[k]` is row `firstRow + k`'s sum of DATALENGTH over its cells (NULL counts 0; xml and json as their
 *  text, some sql_variant base types estimated: docs/ipc.md, Cell lengths and row sizes); it stops at the rows sealed so
 *  far (`rowsAvailable`), as results.read does. */
export interface ResultsRowBytesResult { firstRow: number; bytes: number[]; rowsAvailable: number; /** Rows, in order, whose sum includes an estimate. */ estimated: number[] }
/** Inclusive row indexes; a last row of 2^53 − 1 runs to the end of the result. */
export type RowRange = readonly [first: number, last: number]
/** Inclusive column indexes, 0..4095. */
export type ColumnRange = readonly [first: number, last: number]
/** One rectangle-like piece of a copy: 1..64 ascending, disjoint row ranges by 1..64 column ranges. */
export interface CopyPart { rows: readonly RowRange[]; columns: readonly ColumnRange[] }
/** The backend's descriptor, before main stamps its generation. */
export type BackendResultDescriptor = Omit<ResultDescriptor, 'generation'>
/** Local table Save Results As formats (Peek, Properties, Live grids): strictly CSV, TSV, and JSON. */
export type LocalSaveFormat = 'csv' | 'tsv' | 'json'
/** Backend Save Results As formats: CSV, tab-delimited text (.txt, .tsv, .tab), JSON, and native Excel (.xlsx). */
export type ResultsExportFormat = LocalSaveFormat | 'xlsx'
/** Backward-compatible alias for backend export formats. */
export type ResultsFormat = ResultsExportFormat
/** Copy a grid selection: main runs results.copy and writes the text to the clipboard. `jobId` names the job for
 *  cancellation and progress. */
/** `viewId` copies through a sorted view (results.view): rows are then view positions. */
/** `transposed` copies a grid drawn transposed as it is drawn: the parts still name the result's rows and columns, and each
 *  is written with a line per column and a field per row, for the rows such a grid draws (view positions under
 *  `limits.transpose.maxRows`). `headerColumn` (with `transposed` only) is the column whose values name the fields. */
/** SQL dialect for SQL Copy Special formats (`sqlIn`, `sqlInsert`). */
export type SqlDialect = 'sqlserver' | 'bigquery'
/** Clipboard copy format: flattened TSV (default), verbatim raw (retains line breaks & tabs), spreadsheet-quoted TSV, CSV, JSON, SQL IN, SQL INSERT, or Markdown table. */
export type CopyFormat = 'tsv' | 'raw' | 'quotedTsv' | 'csv' | 'json' | 'sqlIn' | 'sqlInsert' | 'markdown'
export interface ResultsCopyRequest { jobId: string; generation: number; resultId: number; headers: boolean; parts: readonly CopyPart[]; format?: CopyFormat; dialect?: SqlDialect; tableName?: string; distinct?: boolean; viewId?: number; transposed?: boolean; headerColumn?: number }
/** Save Results As: main shows the save dialog (the renderer never supplies a path) and runs results.export.
 *  `transposed` and `headerColumn` are as a copy's. For multi-sheet Excel export, `resultIds` (1-64 distinct ids, first
 *  equal to `resultId`), optional `sheetNames`, optional per-sheet `viewIds`, and optional per-sheet `sheetTransposed` /
 *  `sheetHeaderColumns` export multiple in-memory result sets into one `.xlsx` workbook. `windowed` marks a remote
 *  BigQuery result whose save dialog excludes Excel (`.xlsx`). */
/** `suggestedSuffix` ends `suggestedName` and tells results apart ('-Result2-Pivot'): main never cuts it when it shortens the name. */
export interface ResultsSaveRequest { jobId: string; generation: number; resultId: number; resultIds?: readonly number[]; sheetNames?: readonly string[]; viewIds?: readonly (number | null)[]; sheetTransposed?: readonly boolean[]; sheetHeaderColumns?: readonly (number | null)[]; format?: ResultsExportFormat; suggestedName: string; suggestedSuffix?: string; viewId?: number; transposed?: boolean; headerColumn?: number; windowed?: boolean }
/** `rows`: the result's rows written. `partial`: the set was still open, so open-ended selections ended at the rows stored
 *  then. `capped`: the rows a transposed copy or save left out, for lying past the rows a transposed grid draws (0 otherwise).
 *  `sheets`, `xlsxRowsTruncated`, and `xlsxColumnsTruncated` report multi-sheet Excel workbooks and Excel sheet bounds. */
export interface ResultsJobResult { rows: number; bytes: number; truncatedCells: number; partial: boolean; capped: number; nullsOmitted?: number; sheets?: number; xlsxRowsTruncated?: number; xlsxColumnsTruncated?: number }
/** Save Results As of a local table (a Peek list, a Properties table: src/shared/results/local-table.ts): main shows the
 *  save dialog, writes the rows given, in their order, with the TypeScript twin of ResultTextWriter, and returns only the
 *  file's name. Bounded by `localTableLimits`. */
export interface LocalSaveRequest { suggestedName: string; columns: { name: string; kind?: 'text' | 'number' }[]; rows: (string | null)[][] }
export interface SavedLocalResults { fileName: string; format: LocalSaveFormat; rows: number }
/** Only the file's name returns to the renderer, never its path. */
export interface SavedResults extends ResultsJobResult { fileName: string; format: ResultsExportFormat }
/** Pushed on `varia:results-job` at most 4 times a second per job. A save reports once as soon as its file is chosen;
 *  its reports carry the file's name (never its path). */
export interface ResultsJobProgress { jobId: string; kind: 'copy' | 'save'; rowsDone: number; rowsTotal: number; bytes: number; fileName?: string }
export interface ResultsCopyParams { resultId: number; parts: readonly CopyPart[]; headers: boolean; eol: 'crlf' | 'lf'; maxBytes: number; format?: CopyFormat; dialect?: SqlDialect; tableName?: string; distinct?: boolean; viewId?: number; transposed?: boolean; headerColumn?: number }
/** `temporaryId` (32 hex digits) names the file written beside the target, `.varia-{temporaryId}.tmp`, which main removes
 *  if the backend dies before it does. */
export interface ResultsExportParams { resultId: number; resultIds?: readonly number[]; sheetNames?: readonly string[]; viewIds?: readonly (number | null)[]; sheetTransposed?: readonly boolean[]; sheetHeaderColumns?: readonly (number | null)[]; path: string; format: ResultsExportFormat; headers: boolean; nullText: 'empty' | 'NULL'; temporaryId: string; viewId?: number; transposed?: boolean; headerColumn?: number }
/** One Object Explorer node. Labels are SSMS's text (≤ 300), sublabels the "(…)" part (≤ 200), detail tooltip-only facts
 *  (≤ 512); `created` is server local time, `yyyy-MM-ddTHH:mm:ss`; `database`, a database node's runtime state as listed;
 *  `connectDenied`, a login denied CONNECT SQL (its status says `disabled` when it is disabled too). */
export interface ExplorerNode {
  readonly ref: ExplorerNodeRef
  readonly label: string
  readonly icon: ExplorerIcon
  readonly hasChildren: boolean
  readonly sublabel?: string
  readonly detail?: string
  readonly subtype?: NodeSubtype
  readonly status?: NodeStatus
  readonly created?: string
  /** The immutable msdb identifier of a SQL Server Agent job. */
  readonly jobId?: string
  /** A SQL Server Agent job's category, as msdb names it (Change Category… shows it as the current one). */
  readonly jobCategory?: string
  readonly database?: DatabaseRuntime
  readonly connectDenied?: boolean
}
// AUTH_KERBEROS and AUTH_UNSUPPORTED: a pool connection off Windows could not sign in with Kerberos (an expired ticket: run kinit, then Retry).
// AUTH_ENTRA: a pool connection's Microsoft Entra sign-in expired or was revoked (connect again to sign in).
// NOT_SUPPORTED: the server cannot have what the folder lists (the SSIS Catalog on SQL Server on Linux); the row says why.
export const explorerErrorCodes = ['PERMISSION_DENIED', 'NO_DB_ACCESS', 'DATABASE_UNAVAILABLE', 'NOT_FOUND', 'BLOCKED', 'TIMEOUT', 'CONNECTION_LOST', 'SQL_ERROR', 'AUTH_KERBEROS', 'AUTH_UNSUPPORTED', 'AUTH_ENTRA', 'AUTH_IDENTITY', 'NOT_SUPPORTED', 'UNSUPPORTED_PROVIDER', 'AUTH_EXPIRED', 'AUTH_KEY_FILE', 'API_DISABLED', 'BILLING_DISABLED', 'QUOTA', 'LEGACY_SQL', 'AGENT_DISABLED'] as const
export type ExplorerErrorCode = typeof explorerErrorCodes[number]
/** A catalog failure, returned as a value so the tree can branch on its code; `refreshParent` means the node itself is gone. */
export interface ExplorerError { readonly code: ExplorerErrorCode; readonly message: string; readonly retryable: boolean; readonly action?: 'retry' | 'refreshParent' }
/**
 * A page of children: on the first page the static folders, then rows. `cursor` asks for the next page, even after a page
 * that came back short or empty (Tables reads candidate keys, some of which another folder lists); `total` (first page
 * only) counts static folders, rows and a Parameters folder's return row. With `error`, `nodes` holds at most the static
 * folders that did not need the failed query.
 */
export interface ExplorerChildrenResult {
  readonly nodes: readonly ExplorerNode[]
  readonly elapsedMs: number
  readonly cursor?: string
  readonly total?: number
  readonly error?: ExplorerError
}
/** The Kerberos principal (such as alice@CONTOSO.COM, at most 256 characters) that integrated authentication would use off
 *  Windows, while the default credential cache holds a valid ticket; absent on Windows and without a ticket or GSSAPI. */
export interface IntegratedIdentity { principal?: string }
export interface RpcMethods {
  'language.status': { params: Record<string, never>; result: LanguageStatus }
  'language.complete': { params: LanguageCompleteRequest; result: LanguageCompletions }
  'language.hover': { params: LanguageHoverRequest; result: LanguageHover }
  'language.diagnostics': { params: LanguageDiagnosticsRequest; result: LanguageDiagnosticResult }
  'language.queryHints': { params: QueryHintsRequest; result: QueryHintsResult }
  'language.describeOutput': { params: DescribeOutputRequest; result: DescribeOutputResult }
  'language.refresh': { params: LanguageRefreshRequest; result: LanguageRefreshResult }
  'language.close': { params: { documentId: string }; result: { closed: boolean } }
  'language.definition': { params: LanguageRequest; result: LanguageDefinition }
  'plans.parse': { params: { xml: string }; result: PlanDocument }
  'plans.estimate': { params: EstimatedPlanRequest; result: EstimatedPlanResult }
  'system.health': { params: Record<string, never>; result: BackendHealth }
  'connections.connect': { params: ProviderConnectionOptions; result: ConnectionInfo }
  'connections.databases': { params: ProviderConnectionOptions; result: DatabaseInfo[] }
  'connections.changePassword': { params: ChangePasswordParams; result: ChangePasswordResult }
  'connections.discover': { params: { scope: 'local' | 'network' }; result: { servers: DiscoveredServer[]; warning?: string } }
  'connections.preview': { params: ConnectionOptions; result: { connectionString: string } }
  /** `failedAborts`: a BigQuery handle's idle sessions whose ABORT_SESSION failed (docs/bigquery.md, Re-attaching to jobs). */
  'connections.disconnect': { params: { connectionId: string }; result: { disconnected: boolean; failedAborts?: number } }
  'bigquery.account': { params: BigQueryCredentialParams; result: BigQueryAccount }
  'bigquery.projects': { params: BigQueryCredentialParams & { pageToken?: string }; result: BigQueryProjectList }
  /** Connected BigQuery handle: one page of projects accessible to the handle's principal (for Star a Project…). */
  'bigquery.connectionProjects': { params: { connectionId: string; pageToken?: string }; result: BigQueryProjectList }
  'bigquery.dryRun': { params: BigQueryDryRunRequest; result: BigQueryDryRunResult }
  'bigquery.properties': { params: BigQueryPropertiesRequest; result: BigQueryProperties }
  /** Job History: one job's details and full SQL, and a script's children (docs/bigquery.md, Job History). */
  'bigquery.jobs.get': { params: JobHistoryGetParams; result: JobHistoryDetails }
  /** Job History's Cancel Job: jobs.cancel, which BigQuery answers at once. */
  'bigquery.jobs.cancel': { params: JobHistoryJobParams; result: JobHistoryCancelResult }
  /** On-demand BigQuery Query Plan stages, slot timeline, and script child-job picker (docs/bigquery.md, Query Plan Stages & Slot Timeline). */
  'bigquery.jobs.plan': { params: BigQueryJobPlanParams; result: BigQueryJobPlan }
  /** Zero-requery copy of an unexpired result destination table to a user-chosen BigQuery table (docs/bigquery.md). */
  'bigquery.copyToTable': { params: BigQueryCopyToTableParams; result: BigQueryCopyToTableResult }
  /** Opt-in push-down column profiling (free dryRun estimate or execution) on a windowed BigQuery result (docs/bigquery.md). */
  'bigquery.windowedProfile': { params: BigQueryWindowedProfileParams; result: BigQueryWindowedProfileResult }
  /** Reset in the query bar: the session's @@dataset_project_id and @@dataset_id back to NULL (docs/bigquery.md, Session defaults). */
  'bigquery.resetSessionDefaults': { params: { connectionId: string; sessionId: string }; result: BigQuerySessionInfo }
  'bigquery.indexEstimate': { params: BigQueryIndexEstimateRequest; result: BigQueryIndexEstimateResult }
  'connections.identity': { params: Record<string, never>; result: IntegratedIdentity }
  'databases.list': { params: { connectionId: string }; result: DatabaseInfo[] }
  'tables.columns': { params: { connectionId: string; database: string; schema: string; name: string }; result: TableColumns }
  'query.execute': { params: QueryOptions; result: QueryResult }
  'query.executeMulti': { params: MultiQueryOptions; result: QueryMultiResult }
  /** SQL Server syntax-only parse (`SET PARSEONLY ON`) on an isolated connection; cancel with query.cancel(requestId). */
  'query.parse': { params: QueryParseRequest; result: QueryParseResult }
  /** `detach` (BigQuery): Leave it running, so the request answers `detached` and its job holds the tab's session. */
  'query.cancel': { params: { queryId: string; detach?: true; closeId?: string }; result: { cancelled: boolean } }
  /** Re-attaches a tab to a BigQuery job by its reference; its EVENTs and summary are a query's (docs/ipc.md). */
  'query.attach': { params: QueryAttachParams; result: QueryResult }
  /** A query over a windowed BigQuery result (Load into memory); its EVENTs and summary are a query's. */
  'results.remoteQuery': { params: ResultsRemoteQueryParams; result: QueryResult }
  /** `transaction` ends the session's open transaction first; a failed commit leaves the session open.
   *  `abortOnRefusedCommit` (default true) lets a BigQuery commit refused on an unchecked session end the session anyway;
   *  the result's `note` says what became of a BigQuery commit or of the session's end. */
  'query.session.close': { params: { sessionId: string; transaction?: SessionEnd; abortOnRefusedCommit?: boolean; keepJob?: true; cancelJob?: true }; result: SessionCloseResult }
  /** An idle session's @@TRANCOUNT (and optionally XACT_STATE() when `inspectXactState` is true); see SessionState. */
  'query.session.state': { params: { sessionId: string; inspectXactState?: boolean }; result: SessionState }
  /** Executes COMMIT TRANSACTION, Commit All, or ROLLBACK TRANSACTION on an idle tab session. */
  'query.transactionAction': { params: TransactionActionParams; result: TransactionActionResult }
  /** The results whose grids are shown in any window now: the whole set each time, replacing the last (an advisory hint for
   *  the backend's memory policy). `visible` is how many ids the backend's visible set holds; `applied` is false for a set
   *  older than one it already applied. */
  'results.visibility': { params: ResultsVisibilityParams; result: ResultsVisibilityResult }
  /** Clones a complete in-memory result set into a bounded pinned baseline (max 8, max 25% globalBytes). */
  'results.pinBaseline': { params: ResultsPinBaselineParams; result: ResultsPinBaselineResult }
  /** Releases a pinned baseline and returns its budget. */
  'results.unpinBaseline': { params: ResultsUnpinBaselineParams; result: ResultsUnpinBaselineResult }
  /** Renames an active pinned baseline. */
  'results.renameBaseline': { params: ResultsRenameBaselineParams; result: ResultsRenameBaselineResult }
  'explorer.children': { params: ExplorerChildrenParams; result: ExplorerChildrenResult }
  /** (Re)builds the connection's object index in backend memory; progress EVENTs, and Stop is varia:explorer-cancel. */
  'explorer.index': { params: ObjectIndexParams; result: ObjectIndexResult }
  'explorer.indexStatus': { params: ObjectIndexStatusParams; result: ObjectIndexResult }
  /** Searches the connection's object index (names and module definitions), in backend memory; a `tab:` surface may start a live on-disk scan. */
  'explorer.search': { params: ObjectSearchParams; result: ObjectSearchResult }
  /** Continues a live Search Objects on-disk scan by its `searchId`, returning the next bounded batch of hits, patches and progress. */
  'explorer.search.more': { params: ObjectSearchMoreParams; result: ObjectSearchMoreResult }
  /** Cancels any slice in flight and releases a live Search Objects on-disk scan on the control lane. */
  'explorer.search.close': { params: ObjectSearchCloseParams; result: ObjectSearchCloseResult }
  /** Peek: a table's, view's or module's properties (and a module's text), on the Object Explorer pool; Stop is varia:explorer-cancel. */
  'explorer.peek': { params: PeekParams; result: PeekResult }
  /** Peek's Dependencies: what the object uses and what uses it (sys.sql_expression_dependencies and foreign keys), read apart from the facts when the tab is chosen, on Peek's slot; Stop is varia:explorer-cancel. */
  'explorer.peekDependencies': { params: PeekDependenciesParams; result: PeekDependenciesResult }
  'explorer.peekDefinition': { params: PeekDefinitionParams; result: PeekDefinitionResult }
  /** View Dependencies: one level of its tree (one of Peek's two Dependencies listings), read when a node is expanded, on Peek's slot; Stop is varia:explorer-cancel. */
  'explorer.dependencies': { params: DependenciesParams; result: DependenciesResult }
  'scripting.script': { params: ScriptRequest; result: ScriptResult }
  /** What an object dialog shows (Delete Object's row and warnings), read in the action's own connection. */
  'actions.describe': { params: ActionDescribeRequest; result: ActionDescribeResult }
  /** An action's script, for the dialog's Script button; it runs nothing. */
  'actions.script': { params: ActionScriptRequest; result: ActionScriptResult }
  /** Runs an action's DDL after a preflight; never re-sent, and only Stop (varia:actions-cancel) ends a lock wait. */
  'actions.execute': { params: ActionExecuteRequest; result: ActionExecuteResult }
  /** What an SSIS Catalog object is (a properties document's read), on the SSIS read pool; Stop is varia:ssis-cancel. */
  'ssis.describe': { params: SsisDescribeRequest; result: SsisDescribeResult }
  /** Changes the SSIS Catalog (Stop Operation, Create Catalog) on its own unpooled connection after a preflight; never re-sent,
   *  and only Stop (varia:ssis-cancel) ends a lock wait. Sensitive: its frame is zeroed once written. */
  'ssis.execute': { params: SsisExecuteRequest; result: SsisExecuteResult }
  /** What Create Catalog would do on the server (its dialog's read), on the SSIS read pool; it changes nothing. */
  'ssis.catalogSetup': { params: SsisCatalogSetupRequest; result: SsisCatalogSetupResult }
  /** One SSIS Catalog execution's overview and newest messages (the execution messages view), on the SSIS read pool; it changes nothing. */
  'ssis.execution': { params: SsisExecutionRequest; result: SsisExecutionResult }
  'ssis.packageRuns': { params: SsisPackageRunsRequest; result: SsisPackageRunsResult }
  /** One session's Details flyout, read on the Activity Monitor's pool under the live gates; closing it cancels the read (varia:activity-cancel). */
  'activity.details': { params: ActivityDetailsRequest; result: ActivityDetailsResult }
  /** Kill Process: each session's identity is checked and KILL runs in one guarded batch on the object actions' own connection; never re-sent. */
  'activity.kill': { params: ActivityKillRequest; result: ActivityKillResult }
  /** Direct plan peek (View Live Plan / View Cached Plan) on the Activity Monitor's pool, bound by (session_id, request_id, connection_id) and capped at 16 MiB. */
  'activity.sessionPlan': { params: ActivitySessionPlanRequest; result: ActivitySessionPlanResult }
  /** Manual one-shot buffer pool snapshot (sys.dm_os_buffer_descriptors, OPTION (MAXDOP 1)) — never sampled on a live timer. */
  'activity.bufferPoolSnapshot': { params: ActivityBufferPoolSnapshotRequest; result: ActivityBufferPoolSnapshotResult }
  /** Database-scoped parameterized Query Store reads (overview, ranked queries, query detail, bounded plan XML). */
  'queryStore.query': { params: QueryStoreQueryRequest; result: QueryStoreQueryResult }
  /** Lists recent deadlocks from SQL Server system_health Extended Events (ring_buffer + bounded latest .xel rollover file; gated off on Azure SQL DB). */
  'deadlocks.list': { params: DeadlocksListRequest; result: DeadlocksListResult }
  /** Fetches a specific deadlock graph XML from system_health (XML only; the renderer parses it). */
  'deadlocks.get': { params: DeadlocksGetRequest; result: DeadlocksGetResult }
  /** What this login may do with SQL Server Agent (roles, permissions, Agent XPs, platform), read in msdb on the Object Explorer pool. */
  'agent.profile': { params: AgentProfileRequest; result: AgentProfileResult }
  'agent.historyMessage': { params: AgentHistoryMessageRequest; result: AgentHistoryMessageResult }
  'agent.counterValues': { params: AgentCounterValuesRequest; result: AgentCounterValuesResult }
  'agent.errorLogs': { params: AgentErrorLogsRequest; result: AgentErrorLogsResult }
  'language.parse': { params: LanguageParseRequest; result: LanguageParseResult }
  'language.lookup': { params: LanguageLookupRequest; result: LanguageLookupResult }
  'language.hydrate': { params: LanguageHydrateRequest; result: LanguageHydrateResult }
  'language.classifySafety': { params: ClassifySafetyParams; result: ClassifySafetyResult }
  'language.resolveStatement': { params: ResolveStatementParams; result: ResolveStatementResult }
  /** Unified SQL formatting for T-SQL and GoogleSQL (QOL-07a1). */
  'language.formatSql': { params: FormatSqlParams; result: FormatSqlResult }
}
export type RpcMethod = keyof RpcMethods
/** results.visibility: distinct result ids of the backend's current generation, at most limits.visibility.maxResults.
 *  `source` (a UUID per renderer load) and `seq` (rising from 1) order the sets: the backend ignores one older than the
 *  last it applied, since control requests may run out of order. */
export interface ResultsVisibilityResult { visible: number; applied: boolean }
export interface ResultsVisibilityParams { source: string; seq: number; visible: number[] }
/** Methods the renderer reaches only through the results port (validated by portRequestSchema, never by invoke). */
export interface PortMethods {
  'results.read': { params: ResultsReadParams; result: ResultsReadResult }
  'results.close': { params: { resultIds: number[] }; result: ResultsCloseResult }
  /** Each row's bytes for a range of a stored result, from the lengths the backend recorded as it read the rows. */
  'results.rowBytes': { params: ResultsRowBytesParams; result: ResultsRowBytesResult }
  'results.view': { params: ResultsViewParams; result: ResultsViewResult }
  'results.viewClose': { params: ResultsViewCloseParams; result: ResultsViewCloseResult }
  /** Row identities for highlights (and the diff): a key column's values or whole rows, hashed by their collation. */
  'results.identify': { params: ResultsIdentifyParams; result: ResultsIdentifyResult }
  'results.rowIds': { params: ResultsRowIdsParams; result: ResultsRowIdsResult }
  'results.findRows': { params: ResultsFindRowsParams; result: ResultsFindRowsResult }
  /** A unified diff of two results of one query, aligned by a key both share or by whole rows, stored as a new result. */
  'results.diff': { params: ResultsDiffParams; result: ResultsDiffResult }
  /** A comparison's next or previous change unit, or a look-alike row's partner, from its change index. */
  'results.diffSeek': { params: ResultsDiffSeekParams; result: ResultsDiffSeekResult }
  'results.search': { params: ResultsSearchParams; result: ResultsSearchResult }
  /** Aggregates over a result's rows or a view's, for the column profile panel: never rows. */
  'results.profile': { params: ResultsProfileParams; result: ResultsProfileResult }
  /** Live selection summary (Cells, Non-NULL, Distinct, Sum, Avg, Min, Max) over multi-range parts of a result or view. */
  'results.selectionStats': { params: ResultsSelectionStatsParams; result: ResultsSelectionStatsResult }
  /** A pivot of a result's rows or a view's, grouped by collation, stored as a new result. */
  'results.pivot': { params: ResultsPivotParams; result: ResultsPivotResult }
  /** Combines 2 to 32 complete rows results of the same query into one stored combined result. */
  'results.combine': { params: ResultsCombineParams; result: ResultsCombineResult }
  /** A column's distinct values and their counts over a result's rows or a view's, for the header funnel's checklist. */
  'results.distinct': { params: ResultsDistinctParams; result: ResultsDistinctResult }
  /** A window of a distinct snapshot's values, narrowed to a search's matches when one is given. */
  'results.distinctRead': { params: ResultsDistinctReadParams; result: ResultsDistinctReadResult }
  /** Ticks or clears some of a distinct snapshot's values, every value, those a search finds, or NULL. */
  'results.distinctTick': { params: ResultsDistinctTickParams; result: ResultsDistinctTickResult }
  'results.distinctClose': { params: ResultsDistinctCloseParams; result: ResultsDistinctCloseResult }
  /** A live subscription (docs/ipc.md): its EVENTs are credited, one unacknowledged at a time, and it ends only by CANCEL,
   *  a disconnect, a backend shutdown, a failure or its source ending. */
  'live.subscribe': { params: LiveSubscribeParams; result: LiveEnd }
  'live.update': { params: LiveUpdateParams; result: LiveUpdateResult }
}
/** Methods only main sends (results jobs): no renderer or port schema accepts them. */
export interface JobMethods {
  'results.copy': { params: ResultsCopyParams; result: ResultsJobResult }
  'results.export': { params: ResultsExportParams; result: ResultsJobResult }
}
/** Microsoft Entra methods only main sends: no renderer schema accepts them. `entra.cache.clear` empties the backend's
 *  token cache (Help › Clear Entra ID Token Cache). */
export interface AuthMethods {
  'entra.cache.clear': { params: Record<string, never>; result: { cleared: boolean } }
}
/** Result memory methods only main sends: no renderer schema accepts them. `results.setMemoryLimit` applies Tools ›
 *  Options' `queryResults.grid.memoryLimitGiB` (0 automatic, 1 to 1024 GiB) to the running backend; `applied` is false
 *  only for the test hooks' fixed budget. */
export interface ResultMemoryMethods {
  'results.setMemoryLimit': { params: { limitGiB: number }; result: { applied: boolean; globalBytes: number; queryBytes: number } }
}
/** network.configure, which only main sends: each backend use's proxy route and the proxy sign-in (Tools › Options ›
 *  Environment › Network, docs/network.md). The request is sensitive: it may carry the proxy password. */
export interface NetworkMethods {
  'network.configure': { params: NetworkConfigureParams; result: { applied: boolean } }
}
/** The saved Search Objects index's methods, which only main sends: no renderer schema accepts them.
 *  `explorer.indexStore.configure` tells each backend where the store is (a folder main names under the user-data
 *  directory), how it is protected (`key`: 32 bytes in base64, the files' key when encrypted, a value that only names files
 *  in clear text) and its disk limit; the request is sensitive. `explorer.indexStore.clear` deletes every saved file
 *  (Clear Saved Search Indexes). `explorer.index.setMemoryLimit` applies Tools › Options' `objectExplorer.search.memoryLimitMiB`
 *  (512 to 16,384 MiB) to the running backend immediately. */
export interface IndexStoreMethods {
  'explorer.indexStore.configure': { params: { mode: IndexStoreConfigureMode; folder: string; limitMiB: number; key?: string; keyReset?: true; legacyFolder?: string }; result: IndexStoreStatus }
  'explorer.indexStore.clear': { params: Record<string, never>; result: IndexStoreCleared }
  'explorer.index.setMemoryLimit': { params: { limitMiB: number }; result: { limitBytes: number } }
}
/** BigQuery's pre-connect methods as main sends them: the renderer's parameters with the credential material main read. */
export interface BigQueryMainMethods {
  'bigquery.account': { params: BigQueryCredentialParams & { credential: BigQueryCredentialMaterial }; result: BigQueryAccount }
  'bigquery.projects': { params: BigQueryCredentialParams & { pageToken?: string; credential: BigQueryCredentialMaterial }; result: BigQueryProjectList }
  /** Before every backend stop main makes: ends idle BigQuery sessions, keeping kept tabs' open transactions. */
  'bigquery.endIdleSessions': { params: { keepJobKeys?: string[] }; result: { failedAborts: number } }
  /** A BigQuery connect main reused for this live handle named another default dataset (none when absent): sets it, with the
   *  location it implies on an Automatic connection. Answers the dataset now set ('' for none). */
  'bigquery.setDefaultDataset': { params: { connectionId: string; dataset?: string }; result: { dataset: string } }
  /** Cancels a saved profile's jobs without a connection handle, ending their sessions. */
  'bigquery.cancelJobs': { params: BigQueryCredentialParams & { project: string; jobs: { jobId: string; location?: string }[]; credential: BigQueryCredentialMaterial }; result: CancelJobsResult }
}
/** Synthetic result shapes (backend SyntheticRows, the fake backend's shapes.mjs). */
export type SyntheticShape = 'W1' | 'B1' | 'N1' | 'X1' | 'L1' | 'M1'
/** Test-only methods: the backend offers them with VARIA_BACKEND_TEST_HOOKS=1, and no renderer schema accepts them. */
export interface DebugMethods {
  /** `pack` packs the stored pages before it answers, as the idle policy would (the packed-sort benchmark). */
  'debug.results.synthesize': { params: { shape: SyntheticShape; rows: number; pack?: boolean }; result: BackendResultDescriptor }
}
/** Every method main sends to the backend. */
/** Main compresses plan input before the existing 4 MiB request boundary. Renderers can supply only raw XML. */
export interface PlanMethods { 'plans.parse': { params: { xml: string; encoding: 'gzip' }; result: PlanDocument } }
export interface BackendMethods extends Omit<RpcMethods, 'plans.parse' | 'connections.connect' | 'connections.databases' | 'bigquery.account' | 'bigquery.projects'>, PlanMethods, PortMethods, JobMethods, AuthMethods, ResultMemoryMethods, NetworkMethods, IndexStoreMethods, BigQueryMainMethods, SsisStudioMainMethods, SsisStudioScriptMainMethods, SsisStudioBlueprintsMainMethods, DebugMethods {
  'connections.connect': { params: (ConnectionOptions & { nonInteractive?: boolean }) | BigQueryBackendConnectOptions; result: ConnectionInfo }
  'connections.databases': { params: (ConnectionOptions & { nonInteractive?: boolean }) | BigQueryBackendConnectOptions; result: DatabaseInfo[] }
}
export type BackendMethod = keyof BackendMethods
/** Facts about a failed connection for the Connect dialog: SQL Server's error number, state and class (level), the
 *  server that answered (at most 256 characters), and `reason` 'certificate' when the server's TLS certificate was not
 *  trusted. `exception` comes only with BACKEND_ERROR: the unexpected exception's types and HRESULTs (at most 512
 *  characters), for Copy details. `row` (from 1) and `field` say which row of an SSIS Studio save was refused, and what
 *  of it. Never the connection string, the password, or an exception's message. */
export interface ErrorDetails {
  number?: number; state?: number; class?: number; server?: string; reason?: ErrorReason; exception?: string; row?: number; field?: RefusedField
  scriptDiagnostics?: readonly import('./ssis-studio/diagnostics').SsisDiagnosticItem[]
}
/** Backend failures carry a code (docs/ipc.md); the message is always a complete sentence to show as is.
 *  `passwordForgotten`: SQL Server rejected the remembered password main filled in, so main forgot it. */
export type ApiResult<T> = { ok: true; value: T } | { ok: false; error: string; code?: ErrorCode; details?: ErrorDetails; passwordForgotten?: true; credentialRejected?: true; connectionFailure?: ConnectionFailureReason }

/** Why a backend generation ended: it exited, crashed, broke the protocol, never said HELLO, or main ended it. */
export type LossReason = 'exit' | 'protocol' | 'helloTimeout' | 'crash' | 'reload' | 'manual'
/** What ended with a generation: its connections and the scripts that were running on it. */
export interface LostSummary { generation: number; reason: LossReason; connections: number; queries: number }
/**
 * The backend as main sees it. `restarting` names the generation that ended; the next one starts after `retryInMs`.
 * A backend that is alive but silent is `unresponsive` and is never restarted automatically.
 */
export type BackendState =
  | { status: 'starting'; generation: number; lastLoss?: { readonly generation: number; readonly details: string } }
  | { status: 'ready'; generation: number; pid: number; runtime: string; platform: string; lastLoss?: { readonly generation: number; readonly details: string } }
  | { status: 'unresponsive'; generation: number; silentMs: number }
  | { status: 'restarting'; generation: number; lost?: LostSummary; retryInMs: number; details?: string }
  | { status: 'failed'; reason: 'crashLoop' | 'spawn' | 'incompatible'; message: string; lost?: LostSummary; details: string }
  | { status: 'stopped' }
export type BackendStatus = BackendState['status']

/** How a file's text is stored: Unicode with or without a byte order mark (`utf16le` and `utf16be` have one), or the
 *  system's ANSI code page (`legacy`, read only). */
export const fileEncodings = ['utf8', 'utf8bom', 'utf16le', 'utf16be', 'utf16leNoBom', 'utf16beNoBom', 'legacy'] as const
export type FileEncoding = typeof fileEncodings[number]
export type LineEnding = 'crlf' | 'lf'
/** A file main registered: `codePage` names a `legacy` encoding ('Windows-1252'); `readOnly` is what the last read or save saw. */
export interface SqlFile { id: string; name: string; path: string; encoding: FileEncoding; codePage?: string; readOnly: boolean }
/** `eol` is the file's dominant line ending (the platform's when it has none); `mixedEol` says it had more than one. */
export interface OpenSqlFile extends SqlFile { content: string; eol: LineEnding; mixedEol: boolean; kind?: 'sqlplan' | 'xdl' }
/** What a document tab holds: a query, or an XML, JSON, execution plan, or deadlock graph value. */
export const documentKinds = ['sql', 'xml', 'json', 'sqlplan', 'xdl'] as const
export type DocumentKind = typeof documentKinds[number]
/** Optional preferred file filter / dialog title for File › Open (`sql` default, or `xdl` for Deadlock Graph entry points). */
export const openFileKinds = ['sql', 'xdl'] as const
export type OpenFileKind = typeof openFileKinds[number]
/** An SSIS Studio file opened from the command line, a second instance, macOS open-file, or drag-and-drop.
 *  `token` is an opaque main-issued handle (or `.ispac` fileId); raw paths are never sent to the renderer. */
export interface OpenSsisLaunchFile {
  readonly token: string
  readonly kind: 'solution' | 'project' | 'package' | 'ispac'
  readonly name: string
  readonly byteLength?: number
}
/** Files main opened for the page (File › Open, the command line, a second instance, macOS's open-file, a drop, Recent Files), with
 *  what could not be opened: at most 32 errors, each "name: message". */
export interface OpenedFiles { files: OpenSqlFile[]; errors: string[]; ssisFiles?: OpenSsisLaunchFile[] }
/** A registered file another program changed or deleted (`varia:files-check`). */
export interface FileChange { fileId: string; change: 'modified' | 'deleted' }
/** File changed's answer; the "All" answers apply to the rest of one check. */
export type ReloadAnswer = 'yes' | 'yesToAll' | 'no' | 'noToAll'
export interface ReloadPrompt { fileId: string; dirty: boolean; more: boolean }
export type { RecentFile }
export type { RecoveredDocument, RecoveryEntry, RecoveryWrite }
export type { ReloadPins, RestoredDocument, RestoredSession, RestoredSsisDocument, RestoredSsisWorkspace, SessionDocumentWrite, SessionWrite, SsisSessionDocumentWrite } from './files/session'
/** `kind` (default 'sql') picks the save dialog's filters and the size limit. */
export interface SaveSqlFile { fileId?: string; name: string; content: string; saveAs: boolean; kind?: DocumentKind }

/** The user's shortcuts as main last saved or read them (`<userData>/shortcuts.json`). `revision` counts the content main
 *  knows in this session; a save names the revision it started from. */
export interface ShortcutsSnapshot { file: ShortcutFile; revision: number }
/** `salvaged`: main set part or all of the file aside on reading it (the original is kept beside it) and `notice` says so,
 *  in fixed words; `notice` also explains a file from a newer version, which is applied as empty and never written. */
export interface ShortcutsLoad extends ShortcutsSnapshot {
  salvaged: boolean
  notice?: string
  /** Comes with `notice`: which notice it is. Main repeats a notice on every get until a save, across revisions, so the
   *  page shows each id once. */
  noticeId?: number
}
export interface ShortcutsSaved { revision: number }
/** A file chosen in main's open dialog, read and validated but not saved; `problems` lists what was left out, in fixed words. */
export type ShortcutsImport = { cancelled: true } | { file: ShortcutFile; problems: readonly string[] }
export interface ShortcutsExport { cancelled: boolean }
/** `window.varia.shortcuts`. Only main reads and writes the file, and it opens the import and export dialogs itself, so no
 *  path ever comes from the page. */
export interface ShortcutsApi {
  get(): Promise<ApiResult<ShortcutsLoad>>
  /** Fails with code `STALE` when the file changed since `baseRevision`: get it again, then save. */
  save(file: ShortcutFile, baseRevision: number): Promise<ApiResult<ShortcutsSaved>>
  importFile(): Promise<ApiResult<ShortcutsImport>>
  exportFile(file: ShortcutFile): Promise<ApiResult<ShortcutsExport>>
  /** Main sends every change it saves or notices; popouts share the page, so one subscription serves them. */
  onChanged(callback: (snapshot: ShortcutsSnapshot) => void): () => void
}

export interface VariaApi {
  languageStatus(): Promise<ApiResult<LanguageStatus>>
  languageComplete(request: LanguageCompleteRequest): Promise<ApiResult<LanguageCompletions>>
  languageHover(request: LanguageHoverRequest): Promise<ApiResult<LanguageHover>>
  languageDiagnostics(request: LanguageDiagnosticsRequest): Promise<ApiResult<LanguageDiagnosticResult>>
  languageQueryHints(request: QueryHintsRequest): Promise<ApiResult<QueryHintsResult>>
  /** Explicit, isolated SQL Server metadata request. Never used by passive language features. */
  languageDescribeOutput(request: DescribeOutputRequest): Promise<ApiResult<DescribeOutputResult>>
  languageRefresh(request: LanguageRefreshRequest): Promise<ApiResult<LanguageRefreshResult>>
  languageDefinition(request: LanguageRequest): Promise<ApiResult<LanguageDefinition>>
  languageCancel(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  languageClose(documentId: string): Promise<ApiResult<{ closed: boolean }>>
  parsePlan(xml: string): Promise<ApiResult<PlanDocument>>
  /** Compile only, on a bounded isolated connection; cancel with cancel(requestId). */
  estimatePlan(params: EstimatedPlanRequest): Promise<ApiResult<EstimatedPlanResult>>
  readonly platform: string
  /** Which native menu items are disabled and checked; main validates the ids against its own catalogue. */
  setMenuState(state: MenuState): void
  /** Runs an Electron role (Cut, Zoom In, Reload, …) on the window, for custom menus and the palette. */
  runRole(role: RendererRole, reloadPins?: ReloadPins, targetWindow?: string): Promise<ApiResult<void>>
  /** Replaces an in-flight Reload Window checkpoint from the outgoing page's synchronous unload handler. */
  refreshReloadPins(capture: () => ReloadPins | undefined): ApiResult<void>
  /** Main's choice of context menus: 'native' (macOS) shows them through `showContextMenu`. */
  readonly menuStyle: MenuStyle
  /** Shows a native context menu of catalogue command ids; resolves when it closes. A chosen item arrives on `onContextMenuCommand`. */
  showContextMenu(request: ContextMenuRequest): Promise<ApiResult<void>>
  onContextMenuCommand(callback: (command: ContextMenuCommand) => void): () => void
  health(): Promise<ApiResult<BackendHealth>>
  /** `context` names the history entry whose remembered password main may use (when Password is empty), whether to
   *  remember the password once connected, and the `requestId` that cancelConnectionRequests stops it by. */
  connect(options: ProviderConnectionOptions, context?: ConnectContext): Promise<ApiResult<ConnectionInfo>>
  /** Load databases, or for BigQuery the project's datasets (with their locations). */
  discoverDatabases(options: ProviderConnectionOptions, context?: ConnectContext): Promise<ApiResult<DatabaseInfo[]>>
  /** Changes an expired (18487) or MUST_CHANGE (18488) SQL Server Authentication password via SqlConnection.ChangePassword. */
  changePassword(params: ChangePasswordParams, context?: ConnectContext): Promise<ApiResult<ChangePasswordResult>>
  /** The Connect dialog's Stop: cancels connects and Load databases by their `requestId`s (1–16), including a Microsoft
   *  Entra sign-in waiting for the web browser; `cancelled` counts those still running. They answer `CANCELLED`. */
  cancelConnectionRequests(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  /** Acknowledge authenticated target adoption. Only retained:false proves the handle is no longer owned by main. */
  acceptConnectionRequest(requestId: string): Promise<ApiResult<{ accepted: boolean; retained: boolean }>>
  /** Forget security pins only after the renderer pruned hidden targets with no remaining document references. */
  pruneConnectionTargets(targetIds: readonly string[]): Promise<ApiResult<{ pruned: number }>>
  onConnectionBindingsChanged(callback: (event: ConnectionBindingsChanged) => void): () => void
  /** Help › Clear Entra ID Token Cache: main asks first; resolves to false when the user cancels. */
  clearEntraTokenCache(): Promise<ApiResult<boolean>>
  /** Clear Saved Search Indexes: main asks first, then has the backend delete every file of the saved index; null when the
   *  user cancels. */
  clearSavedSearchIndexes(): Promise<ApiResult<IndexStoreCleared | null>>
  /** Whether the system has a key store to encrypt the saved Search Objects index with (Options says so when it has none). */
  searchIndexStorage(): Promise<ApiResult<SecretStorageState>>
  /** Options › Environment › Network's proxy sign-in, which main keeps (never the password back). Save without a password
   *  keeps the one held for the same user name. */
  proxySignIn(): Promise<ApiResult<ProxySignInState>>
  saveProxySignIn(signIn: { user: string; password?: string; proxy?: string }): Promise<ApiResult<ProxySignInState>>
  removeProxySignIn(): Promise<ApiResult<ProxySignInState>>
  discoverServers(scope: 'local' | 'network'): Promise<ApiResult<{ servers: DiscoveredServer[]; warning?: string }>>
  previewConnection(options: ConnectionOptions): Promise<ApiResult<{ connectionString: string }>>
  /** Both engines' saved connections: SQL Server's `library`, and BigQuery's (key files by name only). */
  loadConnectionLibrary(): Promise<ApiResult<ConnectionLibraryView & { windowsIdentity: string; warning?: string; passwordStorage: SecretStorageState; passwordWarning?: string; bigQuery: BigQueryLibraryView; /** BigQuery's file could not be read this time: its empty list is not what it holds. */ bigQueryUnreadable?: true }>>
  /** Off Windows, the Kerberos principal Windows Authentication would sign in as (the dialog's User name). */
  integratedIdentity(): Promise<ApiResult<IntegratedIdentity>>
  /** A BigQuery profile answers with BigQuery's library too (`bigQuery`); a SQL Server one leaves it out (unchanged). */
  saveConnectionProfile(profile: ConnectionProfileInput | BigQueryProfileInput): Promise<ApiResult<ConnectionSaveView & { bigQuery?: BigQueryLibraryView }>>
  removeConnectionProfile(id: string): Promise<ApiResult<ConnectionLibraryView & { bigQuery?: BigQueryLibraryView }>>
  /** Set Connection Environment: main changes only the label of the entry the options name (saving it again when it left
   *  history) and returns the library it wrote. */
  setConnectionEnvironment(input: ConnectionEnvironmentInput | { options: BigQueryConnectionOptions; environment?: string }): Promise<ApiResult<ConnectionLibraryView & { bigQuery?: BigQueryLibraryView }>>
  /** connections.pickKeyFile: main's open dialog for a service account key or federation configuration. Resolves the
   *  reference to name it by and its file name (never the path), or null when the user cancelled. */
  pickKeyFile(authentication: 'serviceAccountKey' | 'externalAccount'): Promise<ApiResult<PickedKeyFile | null>>
  /** The user confirmed the token file a picked federation configuration reads. */
  confirmFederationSource(keyFile: string, source: string): Promise<ApiResult<void>>
  /** agentStepScript.open (AG-11): Load from file… on a CmdExec or PowerShell job step. Main shows its open dialog, filtered to the step
   *  type's scripts plus All files, and reads the chosen file under the step command's limit. Resolves its text only (never its path), or
   *  null when the user cancelled. */
  openAgentStepScript(subsystem: StepScriptSubsystem): Promise<ApiResult<string | null>>
  disconnect(connectionId: string): Promise<ApiResult<RpcMethods['connections.disconnect']['result']>>
  /** BigQuery before connecting: the account the credential signs in as, and a page of the projects it can see. */
  bigQueryAccount(params: BigQueryCredentialParams): Promise<ApiResult<BigQueryAccount>>
  bigQueryProjects(params: BigQueryCredentialParams & { pageToken?: string }): Promise<ApiResult<BigQueryProjectList>>
  /** Connected BigQuery handle: one page of accessible projects (free REST projects.list). */
  bigQueryConnectionProjects(params: { connectionId: string; pageToken?: string }): Promise<ApiResult<BigQueryProjectList>>
  /** Per-principal Starred Projects persisted in bigquery-connections.json (separate from connection identity). */
  loadBigQueryStarredProjects(input?: { readonly connectionId?: string }): Promise<ApiResult<BigQueryStarredProjectsView>>
  setBigQueryProjectStar(input: BigQueryStarProjectInput): Promise<ApiResult<BigQueryStarredProjectsView>>
  /** A free dry run of GoogleSQL text on a connected BigQuery handle: the bytes it would process (the estimate chip, the
   *  cost prompts and dry-run diagnostics). It sends the text to Google. */
  bigQueryDryRun(params: BigQueryDryRunRequest): Promise<ApiResult<BigQueryDryRunResult>>
  bigQueryProperties(params: BigQueryPropertiesRequest): Promise<ApiResult<BigQueryProperties>>
  /** Job History's details pane: one job of the connection's billing project (jobs.get, free) and a script's children. */
  bigQueryJob(params: JobHistoryGetParams): Promise<ApiResult<JobHistoryDetails>>
  /** Job History's Cancel Job: asks BigQuery to cancel one job of the connection's billing project. */
  bigQueryCancelJob(params: JobHistoryJobParams): Promise<ApiResult<JobHistoryCancelResult>>
  /** On-demand BigQuery Query Plan stages, slot timeline, and script child jobs. */
  bigQueryJobPlan(params: BigQueryJobPlanParams): Promise<ApiResult<BigQueryJobPlan>>
  /** Zero-requery copy of a BigQuery query result's unexpired destination table to a permanent table. */
  bigQueryCopyToTable(params: BigQueryCopyToTableParams): Promise<ApiResult<BigQueryCopyToTableResult>>
  /** Opt-in push-down quick profile (dryRun estimate or execute) for a windowed BigQuery result. */
  bigQueryWindowedProfile(params: BigQueryWindowedProfileParams): Promise<ApiResult<BigQueryWindowedProfileResult>>
  /** Cancels in-flight BigQuery windowed profile requests (dryRun or billed execute) by their `requestId`s (1–16). */
  cancelBigQueryWindowedProfile(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  bigQueryResetSessionDefaults(params: { connectionId: string; sessionId: string }): Promise<ApiResult<BigQuerySessionInfo>>
  /** The billed bulk index path's estimate: free dry runs of each location's INFORMATION_SCHEMA queries (docs/object-search.md, Bulk index). */
  bigQueryIndexEstimate(params: BigQueryIndexEstimateRequest): Promise<ApiResult<BigQueryIndexEstimateResult>>
  /** "Don't ask again for this connection" (docs/bigquery.md, Cost): sets the saved BigQuery entry's cost-prompt choice;
   *  resolves whether the entry holds it. */
  setBigQueryCostPrompt(input: { options: BigQueryConnectionOptions; costPrompt: boolean }): Promise<ApiResult<boolean>>
  databases(connectionId: string): Promise<ApiResult<DatabaseInfo[]>>
  tableColumns(connectionId: string, database: string, schema: string, name: string): Promise<ApiResult<TableColumns>>
  /** One page of an Object Explorer node's children. */
  explorerChildren(params: ExplorerChildrenParams): Promise<ApiResult<ExplorerChildrenResult>>
  /** Cancels Object Explorer loads by their `requestId`s (1–256); `cancelled` counts those still running. A load cancelled
   *  this way answers `CANCELLED`. */
  explorerCancel(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  /** Builds a connection's object index; it answers once every database was read or skipped. Stop it with explorerCancel. */
  explorerIndex(params: ObjectIndexParams): Promise<ApiResult<ObjectIndexResult>>
  explorerIndexStatus(params: ObjectIndexStatusParams): Promise<ApiResult<ObjectIndexResult>>
  /** Searches a connection's object index; a search replaced by a newer one is cancelled with explorerCancel. */
  explorerSearch(params: ObjectSearchParams): Promise<ApiResult<ObjectSearchResult>>
  /** Fetches the next batch of on-disk hits and patches for a live Search Objects cold scan. */
  explorerSearchMore(params: ObjectSearchMoreParams): Promise<ApiResult<ObjectSearchMoreResult>>
  /** Cancels and releases a live Search Objects cold scan on the control lane. */
  explorerSearchClose(params: ObjectSearchCloseParams): Promise<ApiResult<ObjectSearchCloseResult>>
  /** Peek's read of one object; a card closed before it answers cancels it with explorerCancel. */
  explorerPeek(params: PeekParams): Promise<ApiResult<PeekResult>>
  explorerPeekDependencies(params: PeekDependenciesParams): Promise<ApiResult<PeekDependenciesResult>>
  explorerPeekDefinition(params: PeekDefinitionParams): Promise<ApiResult<PeekDefinitionResult>>
  /** One level of View Dependencies' tree; closing the dialog or changing its choice cancels it with explorerCancel. */
  explorerDependencies(params: DependenciesParams): Promise<ApiResult<DependenciesResult>>
  /** A build's progress, at most 4 a second per build and only for builds this window started; droppable. Returns the unsubscribe. */
  onExplorerIndexProgress(listener: (progress: ObjectIndexProgress) => void): () => void
  /** Scripts one Object Explorer object (Script As). Failures the user can act on come back as `result.error`. */
  scriptObjects(params: ScriptRequest): Promise<ApiResult<ScriptResult>>
  /** Cancels scripting requests by their `requestId`s (1–64); `cancelled` counts those still running. A request
   *  cancelled this way answers `CANCELLED`. */
  cancelScripting(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  /** Reads what an object dialog shows. Failures the user can act on come back as `result.error`. */
  describeObject(params: ActionDescribeRequest): Promise<ApiResult<ActionDescribeResult>>
  /** Scripts an object action (the dialog's Script button) without running it. */
  scriptObjectAction(params: ActionScriptRequest): Promise<ApiResult<ActionScriptResult>>
  /** Runs an object action: Rename, or Delete Object's OK. Its steps report what ran; it is never re-sent. */
  executeObjectAction(params: ActionExecuteRequest): Promise<ApiResult<ActionExecuteResult>>
  /** Cancels object action requests by their `requestId`s (1–16); `cancelled` counts those still running. A request
   *  cancelled this way answers `CANCELLED`. */
  cancelObjectActions(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  /** A long object action's progress (a restore or backup step's STATS percent), at most 4 a second per request and only
   *  for requests this window sent; droppable, so the latest value is all that counts. Returns the unsubscribe. */
  onActionProgress(listener: (progress: ActionProgress) => void): () => void
  /** Reads an SSIS Catalog object (catalog, folder, project, package or environment). Failures come back as `result.error`. */
  describeSsis(params: SsisDescribeRequest): Promise<ApiResult<SsisDescribeResult>>
  /** Runs an SSIS Catalog action (Stop Operation, Create Catalog). Refusals and failures come back as `result.error` with the
   *  steps that ran. */
  executeSsis(params: SsisExecuteRequest): Promise<ApiResult<SsisExecuteResult>>
  /** Reads what Create Catalog would do on a server, or why it cannot (`result.error`). */
  catalogSetupSsis(params: SsisCatalogSetupRequest): Promise<ApiResult<SsisCatalogSetupResult>>
  /** Reads one SSIS Catalog execution and its messages, or why it cannot (`result.error`: NOT_FOUND once the catalog purged it). */
  executionSsis(params: SsisExecutionRequest): Promise<ApiResult<SsisExecutionResult>>
  packageRunsSsis(params: SsisPackageRunsRequest): Promise<ApiResult<SsisPackageRunsResult>>
  /** Reads what this login may do with SQL Server Agent on a server, or why it cannot (`result.error`). */
  agentProfile(params: AgentProfileRequest): Promise<ApiResult<AgentProfileResult>>
  agentHistoryMessage(params: AgentHistoryMessageRequest): Promise<ApiResult<AgentHistoryMessageResult>>
  agentCounterValues(params: AgentCounterValuesRequest): Promise<ApiResult<AgentCounterValuesResult>>
  agentErrorLogs(params: AgentErrorLogsRequest): Promise<ApiResult<AgentErrorLogsResult>>
  /** The job step editor's Parse (AG-6b): ScriptDom only, no connection. */
  languageParse(params: LanguageParseRequest): Promise<ApiResult<LanguageParseResult>>
  /** Static safety & Read-Only classification for T-SQL and GoogleSQL scripts (QOL-02). */
  classifySafety(params: ClassifySafetyParams): Promise<ApiResult<ClassifySafetyResult>>
  /** Resolves the enclosing statement at caret plus pure in-scope preamble (QOL-06). */
  resolveStatement(params: ResolveStatementParams): Promise<ApiResult<ResolveStatementResult>>
  /** Unified SQL formatting for T-SQL and GoogleSQL scripts (QOL-07a1). */
  formatSql(params: FormatSqlParams): Promise<ApiResult<FormatSqlResult>>
  /** Persistent all-dialect SQL formatting profiles, scoped defaults, and hardened folder trust (QOL-07a1 / QOL-07d). */
  formattingProfiles: {
    listState(): Promise<ApiResult<SqlFormatProfilesState>>
    saveProfile(profile: SqlFormatProfile): Promise<ApiResult<SqlFormatProfilesState>>
    deleteProfile(request: DeleteProfileRequest): Promise<ApiResult<SqlFormatProfilesState>>
    setScopedDefault(request: SetScopedDefaultRequest): Promise<ApiResult<SqlFormatProfilesState>>
    resolveFolderConfig(fileId?: string): Promise<ApiResult<FolderFormatResolution | null>>
    trustFolder(fileId: string, expectedConfigDir: string): Promise<ApiResult<FolderFormatResolution | null>>
    listTrustedFolders(): Promise<ApiResult<readonly SqlTrustedFolderEntry[]>>
    revokeFolderTrust(canonicalRoot: string): Promise<ApiResult<{ revoked: boolean }>>
    exportProfile(profile: SqlFormatProfile): Promise<ApiResult<boolean>>
    importProfile(): Promise<ApiResult<SqlFormatProfile | null>>
  }
  /** The Search Objects index by path, for the editor's completion and hover (BigQuery connections; src/shared/language-lookup.ts). */
  languageLookup(params: LanguageLookupRequest): Promise<ApiResult<LanguageLookupResult>>
  /** Free on-demand REST tables.get / routines.get schema hydration for referenced BigQuery objects (src/shared/language-lookup.ts). */
  languageHydrate(params: LanguageHydrateRequest): Promise<ApiResult<LanguageHydrateResult>>
  /** Cancels SSIS requests by their `requestId`s (1–64); `cancelled` counts those still running. A request cancelled this way
   *  answers `CANCELLED`. */
  cancelSsis(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  /** Lists saved Execute Package parameter presets from `<userData>/ssis-execute-presets.json`. */
  listSsisExecutePresets(filter?: SsisListPresetsFilter): Promise<ApiResult<readonly SsisExecutePreset[]>>
  /** Saves a secret-free Execute Package parameter preset atomically to `<userData>/ssis-execute-presets.json`. */
  saveSsisExecutePreset(input: SsisSavePresetInput): Promise<ApiResult<SsisExecutePreset>>
  /** Deletes a saved Execute Package parameter preset by id. */
  deleteSsisExecutePreset(id: string): Promise<ApiResult<{ deleted: boolean }>>
  /** Reads an Activity Monitor session's details (the flyout). Failures the user can act on come back as `result.error`. */
  activityDetails(params: ActivityDetailsRequest): Promise<ApiResult<ActivityDetailsResult>>
  /** Kills sessions (1–64) after checking each one's identity; every session gets an outcome or is reported untried. */
  activityKill(params: ActivityKillRequest): Promise<ApiResult<ActivityKillResult>>
  /** Lists recent deadlocks from system_health Extended Events (SQL Server 2016+ / MI; gated off on Azure SQL DB). */
  deadlocksList(params: DeadlocksListRequest): Promise<ApiResult<DeadlocksListResult>>
  /** Fetches a deadlock graph XML from system_health (XML only; the renderer parses it). */
  deadlocksGet(params: DeadlocksGetRequest): Promise<ApiResult<DeadlocksGetResult>>
  /** Fetches a session's live or cached Showplan XML (up to 16 MiB), strictly bound against SPID reuse. */
  activitySessionPlan(params: ActivitySessionPlanRequest): Promise<ApiResult<ActivitySessionPlanResult>>
  /** Runs a manual one-shot buffer pool breakdown snapshot (sys.dm_os_buffer_descriptors, MAXDOP 1). */
  activityBufferPoolSnapshot(params: ActivityBufferPoolSnapshotRequest): Promise<ApiResult<ActivityBufferPoolSnapshotResult>>
  /** Runs a database-scoped parameterized Query Store read (overview, ranked, detail, or planXml). */
  queryStoreQuery(params: QueryStoreQueryRequest): Promise<ApiResult<QueryStoreQueryResult>>
  /** Cancels in-flight Query Store reads by their `requestId`s (1–16). */
  cancelQueryStore(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  /** Cancels Activity Monitor reads (Details, Plan Peek, Buffer Pool Snapshot) by their `requestId`s (1–16). */
  cancelActivity(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  /** Tools › Options as main stored it, complete; `warning` reports a file that was reset or salvaged (once). */
  getSettings(): Promise<ApiResult<SettingsLoad>>
  /** Known keys only, `null` resets one. With `expected`, any stale key rejects the entire patch. */
  updateSettings(patch: SettingsPatch, expected?: SettingsExpected): Promise<ApiResult<SettingsState> | SettingsConflict>
  /** Main's state after every change, complete and validated. */
  onSettingsChanged(callback: (state: SettingsState) => void): () => void
  shortcuts: ShortcutsApi
  execute(options: QueryOptions): Promise<ApiResult<QueryResult>>
  executeMulti(options: MultiQueryOptions): Promise<ApiResult<QueryMultiResult>>
  /** Syntax-only T-SQL parse (`SET PARSEONLY ON`) on an isolated SQL Server connection; cancel with cancel(requestId). */
  parseQuery(params: QueryParseRequest): Promise<ApiResult<QueryParseResult>>
  /** `detach` (BigQuery): Leave it running instead of cancelling, so the job carries on and holds the tab's session. */
  cancel(queryId: string, options?: { detach?: true; closeId?: string }): Promise<ApiResult<{ cancelled: boolean }>>
  /** query.attach: re-attaches a tab to a BigQuery job (docs/bigquery.md, Re-attaching to jobs); `cancel(queryId)` stops it. */
  attach(params: QueryAttachParams): Promise<ApiResult<QueryResult>>
  /** results.remoteQuery: Load into memory, a sort or filter, or a value list of a windowed BigQuery result this renderer owns; `cancel(queryId)` stops it. */
  remoteQuery(params: ResultsRemoteQueryParams): Promise<ApiResult<QueryResult>>
  /** Ends a query's session; `transaction` commits or rolls back its open transaction first. A commit that fails leaves
   *  the session open, with its transaction. The result's `note` says what became of a BigQuery commit or session end. */
  closeQuerySession(sessionId: string, options?: SessionCloseOptions): Promise<ApiResult<SessionCloseResult>>
  /** Reads an idle query session's open transaction (and optionally XACT_STATE() when opening the TXN popover). */
  querySessionState(sessionId: string, options?: { inspectXactState?: boolean }): Promise<ApiResult<SessionState>>
  /** Commits, commits all nested levels, or rolls back an idle query tab's open transaction. */
  transactionAction(params: TransactionActionParams): Promise<ApiResult<TransactionActionResult>>
  /** Tells the backend which results' grids are shown in any window (the whole set, replacing the last). */
  setResultVisibility(params: ResultsVisibilityParams): Promise<ApiResult<ResultsVisibilityResult>>
  /** Pins a complete in-memory result set as an immutable baseline for cross-tab comparison. */
  pinBaseline(params: ResultsPinBaselineParams): Promise<ApiResult<ResultsPinBaselineResult>>
  /** Releases a pinned baseline by resultId. */
  unpinBaseline(params: ResultsUnpinBaselineParams): Promise<ApiResult<ResultsUnpinBaselineResult>>
  /** Renames a pinned baseline. */
  renameBaseline(params: ResultsRenameBaselineParams): Promise<ApiResult<ResultsRenameBaselineResult>>
  getBackendState(): Promise<ApiResult<BackendState>>
  onBackendState(callback: (state: BackendState) => void): () => void
  /** The backend's explorer.index.changed events, validated by main; returns the unsubscribe. */
  onIndexChanged(callback: (event: IndexChangedEvent) => void): () => void
  onBigQueryJobSettled?(callback: (job: BigQueryJobSummary) => void): () => void
  /** Ends the current backend generation and starts the next one; main asks first when servers are connected.
   *  Resolves to false when the user cancels. */
  restartBackend(): Promise<ApiResult<boolean>>
  /** Asks main for this page's results port. It arrives as a window message { type: 'varia:results-port' } carrying one
   *  MessagePort, which ResultClient hands to the results worker. */
  openResultsPort(): Promise<ApiResult<void>>
  /** Copies result rows to the clipboard; the text is formatted by the backend and written by main. */
  copyResults(request: ResultsCopyRequest): Promise<ApiResult<ResultsJobResult>>
  /** Save Results As; resolves to null when the dialog is cancelled. */
  saveResults(request: ResultsSaveRequest): Promise<ApiResult<SavedResults | null>>
  /** Save Results As of a local table's rows (main formats and writes them); resolves to null when the dialog is cancelled. */
  saveLocalResults(request: LocalSaveRequest): Promise<ApiResult<SavedLocalResults | null>>
  /** Cancels a running copy or save by its job id. */
  cancelResultsJob(jobId: string): Promise<ApiResult<{ cancelled: boolean }>>
  onResultsJob(listener: (progress: ResultsJobProgress) => void): () => void
  /** True only in unpackaged smoke runs (main passed --varia-test-mode). */
  readonly testMode: boolean
  /** True only in unpackaged smoke runs that ask for it (VARIA_TEST_FOLLOW_SYSTEM_MOTION=1): motion follows the system's preference whatever the setting says. */
  readonly followSystemMotion: boolean
  /** File › Open: the files chosen, with what could not be read ("name: message"); one failure does not stop the rest. */
  openSqlFiles(preferredKind?: OpenFileKind): Promise<ApiResult<OpenedFiles>>
  saveSqlFile(options: SaveSqlFile): Promise<ApiResult<SqlFile | null>>
  releaseSqlFile(fileId: string): Promise<ApiResult<void>>
  /** Shows an open query's saved file in the file manager; main looks its path up by id. */
  revealSqlFile(fileId: string): Promise<ApiResult<void>>
  /** Files main opened by itself: from the command line, a second instance, macOS, a drop on the window, or the macOS
   *  menu's Recent Files. The page adopts them as it does an Open's. */
  onFilesOpened(callback: (opened: OpenedFiles) => void): () => void
  /** The registered files changed or deleted outside Varia SQL Manager since main last looked. */
  checkSqlFiles(): Promise<ApiResult<FileChange[]>>
  /** Reads a registered file again, keeping its id. */
  reloadSqlFile(fileId: string): Promise<ApiResult<OpenSqlFile>>
  /** Keeps the tab's text after a reload read its file (No when asked again): main registers the file as before that read. */
  keepSqlFile(fileId: string): Promise<ApiResult<void>>
  /** Visual Studio's "modified outside of the source editor" question about one file, in main's message box. */
  confirmReload(prompt: ReloadPrompt): Promise<ApiResult<ReloadAnswer>>
  /** File › Recent Files, most recent first, as many as Options shows; names and paths are for display only. */
  recentFiles(): Promise<ApiResult<RecentFile[]>>
  /** Opens a Recent Files entry by its id; a file that no longer opens asks whether to remove it. */
  openRecentFile(id: string): Promise<ApiResult<OpenedFiles>>
  clearRecentFiles(): Promise<ApiResult<void>>
  onRecentFiles(callback: (files: RecentFile[]) => void): () => void
  /** AutoRecover: keeps a copy of a query with unsaved changes (main adds its file's path), replacing its earlier copy. */
  writeRecovery(record: RecoveryWrite): Promise<ApiResult<void>>
  /** Deletes copies this page kept or was offered (1–256 ids). */
  discardRecovery(ids: readonly string[]): Promise<ApiResult<void>>
  /** The copies an earlier run or an earlier page left, newest first, without their text. */
  listRecovery(): Promise<ApiResult<RecoveryEntry[]>>
  /** One offered copy with its text, now this page's; its original file is registered again when it still exists. */
  takeRecovery(id: string): Promise<ApiResult<RecoveredDocument>>
  /** Hot exit: false only in smoke runs that keep the close prompts; Restore open queries on startup then does nothing. */
  readonly hotExit: boolean
  /** Hot exit: keeps the open tabs for the next start as this page's close goes ahead (main adds file paths). */
  keepSession(session: SessionWrite): Promise<ApiResult<void>>
  /** The tabs the last close kept, opened again; files that are gone are named in `problems`. */
  takeSession(): Promise<ApiResult<RestoredSession>>
  finishSessionRestore(generation: number): Promise<ApiResult<void>>
  /** A restored tab was saved/reloaded (registered file ID), or explicitly closed (no file). */
  settleSessionDocument(update: { recoveryId: string; fileId?: string; query?: SessionQueryBinding }): Promise<ApiResult<void>>
  /** Drops the BigQuery job records kept under a tab's job key (docs/bigquery.md, Re-attaching to jobs): its tab closed, or
   *  its job was left running or cancelled, so no tab will re-attach to them. */
  dropJobRecords(jobKey: string): Promise<ApiResult<void>>
  /** From the start of a quit: the job keys of the BigQuery tabs it keeps, whose records stay (drops wait) and whose idle
   *  sessions with an open or unknown transaction bigquery.endIdleSessions leaves for the next start. A cancelled quit
   *  (closeWindowCancelled) ends this. */
  keepJobsAtQuit(jobKeys: readonly string[]): Promise<ApiResult<void>>
  /** Idle BigQuery sessions whose ABORT_SESSION failed while main ended them before a Reload or backend restart
   *  (bigquery.endIdleSessions); the backend retries them once the connection next reaches BigQuery. */
  onFailedAborts(listener: (count: number) => void): () => void
  /** session.cancelRestoredJobs: cancels the running jobs recorded under these tabs' job keys through their saved profiles,
   *  without a connection (a restored tab that did not reconnect); main finds the records itself. */
  cancelRestoredJobs(jobKeys: readonly string[]): Promise<ApiResult<RecordedJobsCancel>>
  /** After a restore: asks once about running jobs recorded under no open tab's key (Cancel Jobs or Keep), in main's box;
   *  null when there are none. Finished jobs without a tab are dropped. */
  reviewJobsWithoutTab(request: JobsWithoutTabRequest): Promise<ApiResult<JobsWithoutTabReview | null>>
  /** Writes text to the clipboard through main, which works while the window is unfocused; there is no read. */
  /** At most `maxClipboardText` characters: main refuses a longer text. */
  writeClipboardText(text: string): Promise<ApiResult<void>>
  /** How many times this page has called `writeClipboardText`: a copy still formatting stops once another text was written. */
  clipboardWrites(): number
  /** Brings one of the page's popout windows (by the `varia-popout-<uuid>` or `varia-editor-<uuid>` name it opened it with) to the top, restored, without
   *  activating it by default. Explicit output reveals may activate an editor window. */
  raisePopout(name: string, options?: { readonly activateEditor: true }): Promise<ApiResult<void>>
  /** Restores the main window if minimized or hidden and activates it, for an explicit request to show something there
   *  (a query prompt notice's Show): a page's own `window.focus()` does not restore a minimized window. */
  raiseMainWindow?(): Promise<ApiResult<void>>
  /** Programmatically closes one of the page's popout windows (panel or query editor), bypassing `holdClose` during close prompts. */
  closePopout?(name: string): Promise<ApiResult<void>>
  /** Toggles OS maximize/restore for a maximizable dialog window (`varia-dialog-<kind>-<uuid>`); returns the new maximized state. */
  toggleDialogMaximize?(name: string): Promise<ApiResult<{ readonly maximized: boolean }>>
  /** Geometry of visible Varia OS windows in screen DIPs, in top-to-bottom MRU z-order, for cross-window drag & drop. */
  windowRects(): Promise<ApiResult<WindowRectsSnapshot>>
  /** Current page zoom factor (e.g. 1.0 at 100 %, 1.2 at +1 zoom level), read synchronously from Electron's webFrame. */
  zoomFactor(): number
  confirmClose(name: string): Promise<ApiResult<'save' | 'discard' | 'cancel'>>
  /** Database Properties' Open Connections prompt in main's message box: true only for Yes (No is the default). */
  confirmOpenConnections(): Promise<ApiResult<boolean>>
  /** Asks, in main's message box, what to do with the open transactions and running queries of sessions that are about
   *  to end (src/shared/sessions.ts composes the prompt). */
  confirmSessions(request: SessionPromptRequest): Promise<ApiResult<SessionAnswer>>
  /** Close Results while a BigQuery job runs: `proceed` (Cancel the job), `leave` (Leave it running) or `cancel` (Don't
   *  Close), asked in main's box unless queryExecution.bigQuery.closeRunningJob remembers a choice. */
  confirmRunningJob(request: RunningJobRequest): Promise<ApiResult<SessionAnswer>>
  /** An object action's confirmation (src/shared/actions/prompts.ts) in main's message box: the chosen button's answer. */
  confirmAction(request: ActionPromptRequest): Promise<ApiResult<ActionPromptAnswer>>
  /** The page's long runs (src/shared/long-runs.ts), all of them, whenever they change: main's reload prompt names them. */
  setLongRuns(state: LongRunState): Promise<ApiResult<void>>
  /** Arms main's close state (closePending, closeIntent = 'quit', popouts.holdClose()) before custom-menu Exit/Quit opens renderer prompts. */
  beginClose?(): Promise<void>
  closeWindow(): Promise<void>
  /** The page's close ended without closing (a prompt was cancelled, or a save failed). Main hands a close it asked for
   *  to the next page when this one reloads or crashes first, but not one that ended. */
  closeWindowCancelled(): void
  loadLayouts(): Promise<ApiResult<LayoutLoad>>
  saveLayouts(state: LayoutState): Promise<ApiResult<void>>
  acknowledgeLayoutUpgrade(acknowledgement: LayoutAcknowledgement): Promise<ApiResult<void>>
  loadSsisLayouts(): Promise<ApiResult<SsisLayoutLoad>>
  saveSsisLayouts(state: SsisLayoutState): Promise<ApiResult<void>>
  loadInspectorVitals(): Promise<ApiResult<InspectorVitalsLoad>>
  saveInspectorVitals(prefs: InspectorVitalsPrefs): Promise<ApiResult<InspectorVitalsPrefs>>
  /** Maintenance "Suspend & Restore" Snapshots (`<userData>/agent-suspend-snapshots.json`, bounded to 20, zero secrets). */
  loadAgentSuspendSnapshots(): Promise<ApiResult<SuspendSnapshotLoad>>
  saveAgentSuspendSnapshot(snapshot: SuspendSnapshot): Promise<ApiResult<SuspendSnapshotSaveResult>>
  removeAgentSuspendSnapshot(id: string): Promise<ApiResult<readonly SuspendSnapshot[]>>
  loadExplorerPins(): Promise<ApiResult<ExplorerPinsLoad>>
  saveExplorerPins(state: ExplorerPinsState): Promise<ApiResult<ExplorerPinsState>>
  loadConnectionFolders(): Promise<ApiResult<ConnectionFoldersLoad>>
  saveConnectionFolders(state: ConnectionFoldersState): Promise<ApiResult<ConnectionFoldersState>>
  importLayout(): Promise<ApiResult<WorkspaceLayout | null>>
  exportLayout(layout: WorkspaceLayout): Promise<ApiResult<boolean>>
  importSsisLayout(): Promise<ApiResult<SsisWorkspaceLayout | null>>
  exportSsisLayout(layout: SsisWorkspaceLayout): Promise<ApiResult<boolean>>
  onCommand(callback: (command: CommandId) => void): () => void
  getThemeState(): Promise<ApiResult<ThemeState>>
  /** Options guards a pending mode against a later explicit menu choice. Palette changes remain independent. */
  setThemePreference(patch: ThemePreferencePatch & { expectedModeChoiceId?: number }): Promise<ApiResult<ThemeState>>
  /** Resolves a catalogue theme for the palette's picker to show, and shows it in the window chrome; null ends that. */
  previewTheme(selection: ThemePreview | null): Promise<ApiResult<ResolvedTheme | null>>
  /** Writes a starter theme, selects it, and reveals it in the file manager. */
  createCustomTheme(): Promise<ApiResult<void>>
  reloadThemes(): Promise<ApiResult<ThemeState>>
  openThemesFolder(): Promise<ApiResult<void>>
  onThemeChanged(callback: (state: ThemeState) => void): () => void
  /** Updates (src/shared/updates.ts): main checks, downloads and installs; the page only asks and shows. */
  getUpdateState(): Promise<ApiResult<UpdateState>>
  /** Help › Check for Updates: resolves once the check (and any download it starts) has ended. */
  checkForUpdates(): Promise<ApiResult<UpdateState>>
  downloadUpdate(): Promise<ApiResult<UpdateState>>
  /** Restart to Update: main closes the app as File › Exit does (unsaved queries ask first), then installs. False when nothing is ready. */
  restartToUpdate(): Promise<ApiResult<boolean>>
  /** Opens the releases page in the browser; main names the page, never the renderer. */
  openReleasesPage(): Promise<ApiResult<void>>
  /** Opens a fixed project/support destination; main validates the name and supplies the URL. */
  openProductLink(target: ProductLink): Promise<ApiResult<void>>
  /** Opens Varia's license or its third-party notices in the system's viewer; main validates the name and supplies the file. */
  openProductDocument(target: ProductDocument): Promise<ApiResult<void>>
  /** Help › Copy Diagnostics: returns main's bounded in-memory fixed-format diagnostics snapshot (zero disk writes). */
  getDiagnostics(): Promise<ApiResult<MainDiagnosticsSnapshot>>
  onUpdateState(callback: (state: UpdateState) => void): () => void
  /** Whether the main window is minimized or hidden, as main sees it: popouts turn its background throttling off, so the
   *  page's own visibility stays visible then. Sent on each change. */
  onMainWindowHidden(callback: (hidden: boolean) => void): () => void
  /** Opt-in encrypted local query execution history (main-process owned). */
  queryHistory?: QueryHistoryApi
  /** SSIS Studio: opaque-handle workspace, trust, OS-encrypted vault, recent list, and host readiness API. */
  ssisStudio?: SsisStudioApi
}

export interface QueryHistoryApi {
  list(params?: QueryHistoryListParams): Promise<ApiResult<QueryHistoryListResult>>
  get(entryId: string): Promise<ApiResult<QueryHistoryRecord | null>>
  record(input: QueryHistoryRecordInput): Promise<ApiResult<QueryHistoryEntry | null>>
  togglePin(entryId: string, pinned?: boolean): Promise<ApiResult<QueryHistoryEntry | null>>
  delete(entryId: string): Promise<ApiResult<boolean>>
  clear(options?: { readonly keepPinned?: boolean }): Promise<ApiResult<QueryHistoryClearResult>>
  status(): Promise<ApiResult<QueryHistoryStatusInfo>>
}

export interface SsisStudioApi {
  getWorkspace(): Promise<ApiResult<SsisWorkspaceSnapshot>>
  openSolutionDialog(options?: SsisOpenDialogOptions): Promise<ApiResult<SsisWorkspaceSnapshot | null>>
  openStandaloneDialog(options?: SsisOpenDialogOptions): Promise<ApiResult<SsisWorkspaceSnapshot | null>>
  openLaunchFile?(token: string, options?: { readonly mode?: SsisWorkspaceOpenMode }): Promise<ApiResult<SsisWorkspaceSnapshot | null>>
  discardLaunchFiles?(tokens: readonly string[]): Promise<ApiResult<void>>
  restoreSessionWorkspace?(token: string): Promise<ApiResult<SsisWorkspaceSnapshot | null>>
  discardSessionRestore?(token: string): Promise<ApiResult<void>>
  pickProjectFolder(): Promise<ApiResult<SsisPickedFolder | null>>
  createProject(input: SsisCreateProjectInput): Promise<ApiResult<SsisWorkspaceSnapshot>>
  closeSolution(options?: SsisCloseSolutionInput): Promise<ApiResult<SsisWorkspaceSnapshot>>
  loadProject(projectId: string): Promise<ApiResult<SsisWorkspaceSnapshot>>
  refreshProject?(projectId: string): Promise<ApiResult<SsisWorkspaceSnapshot>>
  createPackage?(input: SsisCreatePackageInput): Promise<ApiResult<SsisPackageCrudResult>>
  addExistingPackageDialog?(projectId: string): Promise<ApiResult<SsisPackageCrudResult | null>>
  renamePackage?(input: SsisRenamePackageInput): Promise<ApiResult<SsisPackageCrudResult>>
  duplicatePackage?(input: SsisDuplicatePackageInput): Promise<ApiResult<SsisPackageCrudResult>>
  deletePackage?(input: SsisDeletePackageInput): Promise<ApiResult<SsisDeletePackageResult>>
  setEntryPointPackage?(input: SsisSetEntryPointPackageInput): Promise<ApiResult<SsisWorkspaceSnapshot>>
  unloadProject(projectId: string): Promise<ApiResult<SsisWorkspaceSnapshot>>
  unlockProject(input: SsisUnlockProjectInput): Promise<ApiResult<SsisUnlockProjectResult>>
  setStartupProject(projectId: string): Promise<ApiResult<SsisWorkspaceSnapshot>>
  trustWorkspace(target?: string | { readonly projectId?: string; readonly solutionId?: string }): Promise<ApiResult<SsisWorkspaceSnapshot>>
  revokeTrust(target?: string | { readonly projectId?: string; readonly solutionId?: string }): Promise<ApiResult<SsisWorkspaceSnapshot>>
  listVault(): Promise<ApiResult<SsisVaultListResult>>
  forgetProjectPassword(entryId: string): Promise<ApiResult<SsisWorkspaceSnapshot>>
  clearVault(): Promise<ApiResult<SsisWorkspaceSnapshot>>
  listRecent(): Promise<ApiResult<readonly SsisRecentView[]>>
  openRecent(id: string, options?: SsisOpenDialogOptions): Promise<ApiResult<SsisWorkspaceSnapshot | null>>
  pinRecent(id: string, pinned: boolean): Promise<ApiResult<readonly SsisRecentView[]>>
  removeRecent(id: string): Promise<ApiResult<readonly SsisRecentView[]>>
  updateSolutionMeta?(input: SsisUpdateSolutionMetaInput): Promise<ApiResult<SsisUpdateSolutionMetaResult>>
  restartFailedHost?(): Promise<ApiResult<SsisHostStatusView>>
  probeHost(): Promise<ApiResult<SsisHostStatusView>>
  setSecret(input: SsisSetSecretInput): Promise<ApiResult<{ stored: boolean }>>
  getProjectParams(projectId: string): Promise<ApiResult<SsisProjectParamsSnapshot>>
  saveProjectParams(input: SsisSaveProjectParamsInput): Promise<ApiResult<SsisProjectParamsSnapshot>>
  getPackageVariables(input: { readonly projectId?: string; readonly packageId: string }): Promise<ApiResult<SsisPackageVariablesSnapshot>>
  savePackageVariables(input: SsisSavePackageVariablesInput): Promise<ApiResult<SsisPackageVariablesSnapshot>>
  evaluateExpression(input: SsisEvaluateExpressionInput): Promise<ApiResult<SsisEvaluateExpressionResult>>
  listConnections?(projectId: string): Promise<ApiResult<readonly SsisConnectionManagerView[]>>
  saveConnection?(input: SsisSaveConnectionManagerInput): Promise<ApiResult<SsisConnectionManagerView>>
  deleteConnection?(input: SsisDeleteConnectionManagerInput): Promise<ApiResult<{ deleted: boolean }>>
  moveConnectionScope?(input: SsisMoveConnectionScopeInput): Promise<ApiResult<SsisConnectionManagerView>>
  testConnection?(input: SsisTestConnectionInput): Promise<ApiResult<SsisTestConnectionResult>>
  openInSqlWorkbench?(input: SsisOpenInSqlWorkbenchInput): Promise<ApiResult<SsisSqlWorkbenchBridgePlan>>
  loadPackageGraph(packageId: string): Promise<ApiResult<SsisPackageGraphDto>>
  savePackageGraph(input: SsisSavePackageGraphInput): Promise<ApiResult<SsisSavePackageGraphResult>>
  savePackageLayout(input: SsisSavePackageLayoutInput): Promise<ApiResult<SsisSavePackageLayoutResult>>
  checkPackageFiles?(input: SsisCheckPackageFilesInput): Promise<ApiResult<readonly SsisPackageFileCheck[]>>
  confirmFileOverwrite?(file: SsisChangedFileRef): Promise<ApiResult<SsisFileOverwriteAnswer>>
  confirmPackageReload?(prompt: SsisPackageReloadPrompt): Promise<ApiResult<ReloadAnswer>>
  getProjectProperties?(projectId: string): Promise<ApiResult<SsisProjectPropertiesDto>>
  saveProjectProperties?(input: SsisSaveProjectPropertiesInput): Promise<ApiResult<SsisSaveProjectPropertiesResult>>
  getPackageProperties?(packageId: string): Promise<ApiResult<SsisPackagePropertiesSnapshot>>
  savePackageProperties?(input: SsisSavePackagePropertiesInput): Promise<ApiResult<SsisSavePackagePropertiesResult>>
  getWinFormsState?(): Promise<ApiResult<SsisWinFormsStatePayload>>
  openWinFormsEditor?(input: SsisOpenWinFormsInput): Promise<ApiResult<SsisWinFormsOpenResult>>
  bringWinFormsToFront?(sessionId?: string): Promise<ApiResult<SsisWinFormsBringToFrontResult>>
  forceCloseWinFormsHost?(sessionId?: string): Promise<ApiResult<SsisWinFormsForceCloseResult>>
  loadDataFlow?(input: SsisLoadDataFlowInput): Promise<ApiResult<SsisDataFlowGraphDto>>
  saveDataFlow?(input: SsisSaveDataFlowInput): Promise<ApiResult<SsisSaveDataFlowResult>>
  refreshMetadata?(input: SsisRefreshMetadataInput): Promise<ApiResult<SsisRefreshMetadataResult>>
  planSchemaPropagation?(input: SsisPlanSchemaPropagationInput): Promise<ApiResult<SsisPlanSchemaPropagationResult>>
  applySchemaPropagation?(input: SsisApplySchemaPropagationInput): Promise<ApiResult<SsisApplySchemaPropagationResult>>
  getExecutionState?(): Promise<ApiResult<readonly SsisActiveExecutionSnapshot[]>>
  startExecution?(input: SsisStartExecutionInput): Promise<ApiResult<SsisStartExecutionResult>>
  resumeExecution?(input: SsisResumeExecutionInput): Promise<ApiResult<SsisResumeExecutionResult>>
  stopExecution?(input: SsisStopExecutionInput): Promise<ApiResult<SsisStopExecutionResult>>
  controlDataViewer?(input: SsisDataViewerControlInput): Promise<ApiResult<SsisDataViewerControlResult>>
  scrubDataViewers?(input?: SsisDataViewerScrubInput): Promise<ApiResult<{ readonly scrubbed: number }>>
  exportDataViewer?(input: SsisDataViewerExportInput): Promise<ApiResult<SsisDataViewerExportResult | null>>
  buildIspac?(input: SsisBuildIspacInput): Promise<ApiResult<SsisBuildIspacView>>
  listCatalog?(input: SsisListCatalogInput): Promise<ApiResult<SsisDiffDeployView>>
  diffDeploy?(input: SsisDiffDeployInput): Promise<ApiResult<SsisDiffDeployView>>
  deployProject?(input: SsisDeployProjectInput): Promise<ApiResult<SsisDeployProjectView>>
  pickIspacFile?(): Promise<ApiResult<SsisPickedIspacFile | null>>
  importProject?(input: SsisImportProjectInput): Promise<ApiResult<SsisImportProjectView>>
  listExtensions?(input?: SsisListExtensionsInput): Promise<ApiResult<SsisExtensionsCatalogResult>>
  lintPackage?(input: SsisLintPackageInput): Promise<ApiResult<SsisLintPackageResult>>
  validatePackage?(input: SsisValidatePackageInput): Promise<ApiResult<SsisValidatePackageResult>>
  searchSolution?(input: SsisSolutionSearchInput): Promise<ApiResult<SsisSolutionSearchResult>>
  findAllReferences?(input: SsisFindReferencesInput): Promise<ApiResult<SsisSolutionSearchResult>>
  loadEnvMatrix?(input: SsisEnvMatrixLoadInput): Promise<ApiResult<SsisEnvMatrixLoadView>>
  generateEnvSyncScript?(input: SsisEnvGenerateSyncScriptInput): Promise<ApiResult<SsisEnvGenerateSyncScriptView>>
  applyEnvSync?(input: SsisEnvApplySyncInput): Promise<ApiResult<SsisEnvApplySyncView>>
  listBlueprints?(input?: { readonly solutionId?: string }): Promise<ApiResult<SsisBlueprintListResult>>
  getBlueprint?(name: string, options?: { readonly solutionId?: string }): Promise<ApiResult<SsisBlueprintGetResult>>
  saveBlueprint?(input: SsisBlueprintSaveInput): Promise<ApiResult<SsisBlueprintSaveResult>>
  instantiateBlueprint?(input: SsisBlueprintInstantiateInput): Promise<ApiResult<SsisBlueprintInstantiateResult>>
  deleteBlueprint?(input: SsisBlueprintDeleteInput): Promise<ApiResult<SsisBlueprintDeleteResult>>
  insertSharedScript?(input: SsisInsertSharedScriptInput): Promise<ApiResult<SsisInsertSharedScriptResult>>
  checkBlueprintUpdates?(input?: SsisBlueprintCheckUpdatesInput): Promise<ApiResult<SsisBlueprintCheckUpdatesResult>>
  previewBlueprintReapply?(input: SsisBlueprintPreviewReapplyInput): Promise<ApiResult<SsisBlueprintPreviewReapplyResult>>
  reapplyBlueprint?(input: SsisBlueprintReapplyInput): Promise<ApiResult<SsisBlueprintReapplyResult>>
  getDiffContext?(input?: SsisDiffContextInput): Promise<ApiResult<SsisGitDiffContextResult>>
  listBranchDiffFiles?(input: SsisDiffListBranchFilesInput): Promise<ApiResult<SsisBranchDiffListResult>>
  loadPrDiff?(input: SsisDiffLoadPrInput): Promise<ApiResult<SsisPrDiffResolution>>
  pickDiffLocalFile?(): Promise<ApiResult<SsisDiffPickedFile | null>>
  computeSemanticDiff?(input: SsisDiffCompareInput): Promise<ApiResult<SsisSemanticDiffResultDto>>
  listPerfRuns?(input: SsisPerfListRunsInput): Promise<ApiResult<SsisPerfListRunsView>>
  loadPerfRun?(input: SsisPerfLoadRunInput): Promise<ApiResult<SsisPerfLoadRunView>>
  listExecutionTargets?(options?: { readonly forceRefresh?: boolean }): Promise<ApiResult<SsisExecutionTargetsSnapshot>>
  selectExecutionTarget?(input: SsisExecutionSelectTargetInput): Promise<ApiResult<SsisExecutionTargetsSnapshot>>
  analyzePortability?(input: SsisPortabilityAnalyzeInput): Promise<ApiResult<SsisPortabilityReport>>
  previewTierBMigration?(input: SsisTierBMigrationPreviewInput): Promise<ApiResult<SsisTierBMigrationPreview>>
  applyTierBMigration?(input: SsisTierBMigrationApplyInput): Promise<ApiResult<SsisTierBMigrationApplyResult>>
  listRemoteHosts?(): Promise<ApiResult<SsisRemoteHostsSnapshot>>
  pairRemoteHost?(input: SsisRemoteHostPairInput): Promise<ApiResult<SsisRemoteHostProfileView>>
  testRemoteHost?(hostId: string): Promise<ApiResult<SsisRemoteHostTestResult>>
  probeRemoteHost?(hostId: string): Promise<ApiResult<SsisRemoteHostProfileView>>
  renewRemoteHostCert?(hostId: string): Promise<ApiResult<SsisRemoteHostProfileView>>
  removeRemoteHost?(hostId: string): Promise<ApiResult<{ readonly removed: boolean }>>
  getLocalRemoteHostStatus?(): Promise<ApiResult<SsisLocalRemoteHostStatus>>
  updateLocalRemoteHostPolicy?(input: SsisLocalRemoteHostPolicyUpdateInput): Promise<ApiResult<SsisLocalRemoteHostStatus>>
  pickLocalRemoteHostExecutable?(): Promise<ApiResult<SsisLocalRemoteHostStatus | null>>
  armLocalRemoteHostPairing?(ttlMinutes?: number): Promise<ApiResult<SsisLocalRemoteHostPairingCode>>
  revokeLocalRemoteHostClient?(thumbprintSha256: string): Promise<ApiResult<SsisLocalRemoteHostStatus>>
  installLocalRemoteHost?(input: { readonly mode: SsisRemoteHostMode; readonly account?: string }): Promise<ApiResult<SsisLocalRemoteHostStatus>>
  uninstallLocalRemoteHost?(mode: SsisRemoteHostMode): Promise<ApiResult<SsisLocalRemoteHostStatus>>
  inspectRemoteExtension?(input: SsisRemoteExtInspectInput): Promise<ApiResult<SsisRemoteExtensionInspectResponse>>
  applyRemoteExtension?(input: SsisRemoteExtApplyInput): Promise<ApiResult<SsisRemoteExtensionApplyResponse>>
  openRemoteWinForms?(input: SsisRemoteWinFormsOpenInput): Promise<ApiResult<SsisRemoteWinFormsOpenResult>>
  sendRemoteWinFormsInput?(input: SsisRemoteWinFormsInputCommand): Promise<ApiResult<SsisRemoteWinFormsInputResult>>
  remoteWinFormsClipboard?(input: SsisRemoteWinFormsClipboardInput): Promise<ApiResult<SsisRemoteWinFormsClipboardResult>>
  resizeRemoteWinForms?(input: SsisRemoteWinFormsResizeInput): Promise<ApiResult<SsisRemoteWinFormsResizeResult>>
  cancelRemoteWinForms?(sessionId: string): Promise<ApiResult<{ readonly cancelled: boolean }>>
  listPlugins?(input?: { readonly solutionId?: string }): Promise<ApiResult<SsisPluginsSnapshot>>
  installPlugin?(input?: SsisPluginsInstallInput): Promise<ApiResult<{ readonly plugin: SsisPluginEntry } | null>>
  removePlugin?(input: SsisPluginsRemoveInput): Promise<ApiResult<{ readonly id: string; readonly version: string; readonly removed: boolean }>>
  pinPlugin?(input: SsisPluginsPinInput): Promise<ApiResult<{ readonly plugin: SsisPluginEntry }>>
  probePluginTools?(input?: SsisPluginsProbeToolsInput): Promise<ApiResult<SsisPluginProbeToolsResult>>
  cancel(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  onWorkspaceChanged(callback: (snapshot: SsisWorkspaceSnapshot) => void): () => void
  onRecentChanged(callback: (items: readonly SsisRecentView[]) => void): () => void
  onWinFormsChanged?(callback: (sessions: SsisWinFormsStatePayload) => void): () => void
  onExecutionEvent?(callback: (event: SsisExecutionEvent) => void): () => void
  onExecutionTargetsChanged?(callback: (snapshot: SsisExecutionTargetsSnapshot) => void): () => void
  onRemoteHostsChanged?(callback: (snapshot: SsisRemoteHostsSnapshot) => void): () => void
  onRemoteWinFormsEvent?(callback: (event: SsisRemoteWinFormsEvent) => void): () => void
  scriptLangState?(): Promise<ApiResult<ScriptLangState>>
  openScript?(input: SsisScriptOpenInput): Promise<ApiResult<SsisScriptEditorSession>>
  updateScriptDocument?(input: SsisScriptUpdateInput): Promise<ApiResult<{ sessionId: string; version: number; fileCount: number }>>
  saveScriptFile?(input: SsisScriptSaveFileInput): Promise<ApiResult<{ saved: true; version: number }>>
  scriptDiagnostics?(input: SsisScriptDiagnosticsInput): Promise<ApiResult<SsisScriptDiagnosticsResult>>
  scriptComplete?(input: SsisScriptPositionInput): Promise<ApiResult<SsisScriptCompleteResult>>
  scriptHover?(input: SsisScriptPositionInput): Promise<ApiResult<SsisScriptHoverResult>>
  scriptDefinition?(input: SsisScriptPositionInput): Promise<ApiResult<SsisScriptDefinitionResult>>
  closeScriptSession?(input: SsisScriptCloseInput): Promise<ApiResult<{ sessionId: string; closed: boolean }>>
  buildScriptTierA?(input: SsisScriptBuildTierAInput): Promise<ApiResult<SsisScriptTierABuildOutcome>>
  buildScriptTierB?(input: SsisScriptBuildTierBInput): Promise<ApiResult<SsisScriptTierABuildOutcome>>
  cancelScriptBuild?(input: SsisScriptBuildCancelInput): Promise<ApiResult<{ readonly buildId: string; readonly cancelled: boolean }>>
  setScriptTier?(input: SsisScriptSetTierInput): Promise<ApiResult<SsisScriptEditorSession>>
  listSharedScripts?(input?: { readonly solutionId?: string }): Promise<ApiResult<SsisSharedScriptIndexResult>>
  scanScriptContract?(input: SsisScriptScanContractInput): Promise<ApiResult<SsisScriptScanContractView>>
  updateScriptBindings?(input: SsisScriptUpdateBindingsInput): Promise<ApiResult<SsisScriptUpdateBindingsView>>
  detachSharedScript?(input: SsisScriptDetachInput): Promise<ApiResult<SsisScriptDetachView>>
  inspectScriptTarget?(input: SsisScriptInspectTargetInput): Promise<ApiResult<SsisScriptInspectTargetView>>
  executionScriptSources?(input: { readonly packageId: string }): Promise<ApiResult<readonly string[]>>
  ensureScriptExternalized?(input: SsisScriptEnsureExternalizedInput): Promise<ApiResult<SsisScriptEnsureExternalizedView>>
  updateScriptConfig?(input: SsisScriptUpdateConfigInput): Promise<ApiResult<SsisScriptUpdateConfigView>>
  syncScriptWrappers?(input: SsisScriptSyncWrappersInput): Promise<ApiResult<SsisScriptSyncWrappersView>>
  linkSharedScript?(input: SsisScriptLinkSharedInput): Promise<ApiResult<SsisScriptLinkSharedView>>
  promoteScriptToShared?(input: SsisScriptPromoteToSharedInput): Promise<ApiResult<SsisScriptPromoteToSharedView>>
  updateScriptManifestReferences?(input: SsisScriptUpdateManifestRefsInput): Promise<ApiResult<SsisScriptUpdateManifestRefsResult>>
  createScriptFile?(input: SsisScriptCreateFileInput): Promise<ApiResult<SsisScriptCreateFileResult>>
  listSolutionCSharpLibraries?(input: SsisScriptListCSharpLibrariesInput): Promise<ApiResult<SsisScriptListCSharpLibrariesResult>>
  verifyNuGetPackage?(input: SsisScriptVerifyNuGetInput): Promise<ApiResult<SsisScriptVerifyNuGetResult>>
}

/** Geometry of a visible Varia OS window in screen DIPs, for zoom- and DPI-exact cross-window drag & drop. */
export interface WindowRect {
  readonly name: string
  readonly contentBounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly zoomFactor: number
}

/** Snapshot returned by `varia:window-rects` for cross-window drag & drop hit-testing and mixed-DPI cursor resolution. */
export interface WindowRectsSnapshot {
  readonly windows: readonly WindowRect[]
  readonly wayland: boolean
  readonly mixedDpi: boolean
  readonly cursor?: { readonly x: number; readonly y: number }
}
