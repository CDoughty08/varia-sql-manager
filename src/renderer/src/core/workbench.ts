import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { SqlLanguageService } from '../languages/SqlLanguageService'
import { IndexCompletionService } from '../languages/IndexCompletionService'
import { SqlDiagnosticsService } from '../languages/SqlDiagnosticsService'
import { BigQueryCostService, costOptOut, type CostOptOut } from '../services/bigquery-cost'
import { createCostPrompts, type CostPromptService } from '../services/bigquery-cost-prompt'
import { runModePromptNoticeKey, safetyPromptNoticeKey, showWaitingQuery, watchCostPromptNotices, watchPromptNotices } from '../services/cost-prompt-notices'
import { MultiExecutePromptService } from '../services/multi-execute'
import { SafetyGuardService } from '../services/safety-guard'
import { SafetyPromptService } from '../services/safety-prompts'
import { BigQueryStarredService, bindBigQueryExplorerSync } from '../services/bigquery-starred'
import { ExplorerPinsService } from '../services/explorer-pins'
import { ConnectionFoldersService } from '../services/connection-folders'
import { languagesContribution } from '../contributions/languages'
import { EditorPeekService } from '../languages/EditorPeekService'
import { indexDefinitionOpener } from '../languages/bigquery-definition'
import type { ReloadPins, VariaApi } from '../../../shared/contracts'
import { actsOnTab } from '../../../shared/commands/catalog'
import { toPlatform, type Platform } from '../../../shared/commands/keybindings'
import { platformLineEnding } from '../../../shared/files/encoding'
import { blockPrimaryPaste } from './primary-selection'
import { guardNumberWheel } from './number-wheel'
import { guardModals } from './modal-guard'
import { focusDrawnIn, keepFocusOnChrome } from './keep-focus'
import { startFocus } from './start-focus'
import { documentProvider, isQueryDocument, queryDisplayName } from '../documents'
import { DocumentService, settingsDocumentOptions, welcomeQueryText } from '../services/documents'
import { bigQueryTabTempTables, QueryService } from '../services/queries'
import { QueryHistoryService } from '../services/query-history'
import { queryHistoryContribution } from '../contributions/query-history'
import { ConnectionService } from '../services/connections'
import { ConnectionTargetService } from '../services/connection-targets'
import { bindStartupReconnect } from '../services/connection-startup'
import { connectBigQueryProfile } from '../services/connect-profile'
import { bindConnectionPruning } from '../services/connection-pruning'
import type { StartupReconnectService } from '../services/startup-reconnect'
import { createDisconnectCoordinator } from '../services/disconnect-workbench'
import type { DisconnectCoordinator } from '../services/disconnect'
import { DisconnectPromptService } from '../disconnect/DisconnectPromptService'
import { FileService } from '../services/files'
import { RecentFilesService } from '../services/recent-files'
import { RecoveryService, recoveryTargetBindings } from '../services/recovery'
import { UnsavedReviewService } from '../services/unsaved-review'
import { keptSession, reloadSession, restoreSession } from '../services/session'
import { restoreSsisSession } from '../ssis-studio/services/session-restore'
import { TabRenameService } from '../services/tab-rename'
import { EditorOptionsService } from '../services/editor-options'
import { ShellOptionsService } from '../services/shell-options'
import { EditorSelectionService, EditorStatusService } from '../services/editor-status'
import { TargetService } from '../services/targets'
import { BackendStateService } from '../services/backend'
import { ResultClient } from '../results/ResultClient'
import { ResultVisibilityService } from '../results/ResultVisibilityService'
import { ResultsService } from '../results/ResultsService'
import { RemoteViews } from '../results/remote-views'
import { HighlightsService } from '../results/HighlightsService'
import { CompareService } from '../results/CompareService'
import { PivotService } from '../results/PivotService'
import { pivotFollowHost } from '../results/pivot-follow-host'
import { DerivedJobs } from '../results/derived-jobs'
import { ResultsSearchService } from '../results/search'
import { MemoryUsageService } from '../results/memory'
import { documentOwner, documentPage, eitherHidden, LiveService, mainWindowPage } from '../live/LiveService'
import { QueryPlansService } from '../plans/QueryPlansService'
import { PlanHistoryService } from '../plans/PlanHistoryService'
import { RetainedPlansService } from '../plans/RetainedPlansService'
import { PlanPreparationCache } from '../plans/preparation'
import { ActivityMonitorService } from '../activity/ActivityMonitorService'
import { activityContribution } from '../contributions/activity'
import { focusQueryStorePage, QueryStoreService } from '../query-store/QueryStoreService'
import { queryStoreContribution } from '../contributions/query-store'
import { DeadlockService } from '../deadlocks/DeadlockService'
import { deadlocksContribution } from '../contributions/deadlocks'
import { searchContribution } from '../contributions/search'
import ResultsWorker from '../results/results.worker.ts?worker'
import { GridStats } from '../grid/stats'
import { PaneService, SsisPaneService } from '../services/panes'
import { WorkspaceService, withSqlWorkspace } from '../services/workspace'
import { workspaceContribution } from '../contributions/workspace'
import { SsisStudioService } from '../ssis-studio/SsisStudioService'
import { SsisDocumentService } from '../ssis-studio/SsisDocumentService'
import { SsisDbStudioBridge } from '../ssis-studio/services/ssisdb-bridge'
import { ssisStudioContribution } from '../contributions/ssis-studio'
import { EditorGroupService } from '../services/editor-groups'
import { ExplorerService } from '../explorer/ExplorerService'
import { ServerDropService } from '../editor-groups/server-drop'
import { ExplorerStatusService } from '../explorer/ExplorerStatusService'
import { DatabaseListService } from '../services/database-list'
import { catalogFingerprints } from '../../../shared/ssis/catalog'
import { SsisTreeProbe } from '../ssis/SsisTreeProbe'
import { AgentTreeLive } from '../agent/AgentTreeLive'
import { ResultSelectionService } from '../services/result-selection'
import { PeekService } from '../explorer/PeekService'
import { PeekTabService } from '../explorer/PeekTabService'
import { BigQueryPropertiesService } from '../explorer/BigQueryPropertiesService'
import { ObjectDiffService } from '../diff/ObjectDiffService'
import { focusJobDiff, JobDiffService } from '../agent/JobDiffService'
import { InspectorService } from '../services/inspector'
import { inspectorContribution } from '../contributions/inspector'
import type { ThemeService } from '../services/theme'
import { queryContribution } from '../contributions/query'
import { providerSwitchToast, switchModelLanguage } from '../languages/query-language'
import { filesContribution, watchExternalChanges } from '../contributions/files'
import { editorContribution } from '../contributions/editor'
import { paletteContribution } from '../contributions/palette'
import { themeContribution } from '../contributions/theme'
import { backendContribution } from '../contributions/backend'
import { helpContribution } from '../contributions/help'
import { updatesContribution } from '../contributions/updates'
import { UpdateService } from '../updates/UpdateService'
import { ReleaseNotesService } from '../release-notes/ReleaseNotesService'
import { HelpService } from '../help/HelpService'
import { editContribution } from '../contributions/edit'
import { windowContribution } from '../contributions/window'
import { bindMainChannel, passiveMainChannelCommands, windowCloseContribution, type LayoutCloseHost } from '../contributions/shell'
import { menusContribution } from '../contributions/menus'
import { explorerContribution } from '../contributions/explorer'
import { QueryOutputService } from '../services/query-output'
import { outputContribution, revealFinishedOutput, revealRunGrid } from '../contributions/output'
import { followUser } from '../contributions/output-focus'
import { outputHeld } from '../contributions/output-target'
import { messagesContribution } from '../contributions/messages'
import { highlightsContribution } from '../contributions/highlights'
import { pivotContribution } from '../contributions/pivot'
import { transposeContribution } from '../contributions/transpose'
import { loadIntoMemoryContribution, loadSampleContribution } from '../contributions/load-into-memory'
import { SampleDialogService } from '../results/sample-dialog'
import { plansContribution } from '../contributions/plans'
import { compareContribution } from '../contributions/compare'
import { scriptingContribution } from '../contributions/scripting'
import { settingsContribution } from '../contributions/settings'
import { editingContribution } from '../contributions/editing'
import { BookmarkService } from '../editor/bookmarks'
import { EditorDialogs } from '../editor/go-to-line'
import { StatementPreviewService } from '../editor/statement-preview'
import { QueryRunEvidenceService } from '../services/query-run-evidence'
import { QueryHintController } from '../editor/QueryHintController'
import { DescribeOutputService } from '../languages/DescribeOutputService'
import { createFormatOnSaveGate, revealFormattedDocumentLine, SqlFormattingService } from '../services/sql-formatting'
import { SqlQuickFixService } from '../editor/sql-quick-fixes'
import { scriptingOptionsFrom } from '../../../shared/settings/catalog'
import type { SettingsService } from '../settings/SettingsService'
import { ScriptingService, scriptWarnings } from '../scripting/ScriptingService'
import { objectActionNoticeKey, ObjectActionService } from '../actions/ObjectActionService'
import { databaseRenameHooks } from '../actions/database-rename'
import { databaseGoneHandler } from '../dialogs/database-gone'
import { ActionProgressService } from '../actions/ActionProgressService'
import { ObjectDialogService } from '../dialogs/ObjectDialogService'
import { ServerFilePickerService } from '../server-files/ServerFilePickerService'
import { CreateCatalogService } from '../ssis/CreateCatalogService'
import { DependenciesService } from '../explorer/DependenciesService'
import { LongRunService } from '../services/long-runs'
import { actionsContribution } from '../contributions/actions'
import { designerContribution } from '../contributions/designer'
import { notificationsContribution } from '../contributions/notifications'
import { TableDesignerService } from '../designer/TableDesignerService'
import { ssisFocuser, type SsisFocusHost } from '../ssis/focus'
import { SsisPropertiesService } from '../ssis/SsisPropertiesService'
import { CatalogPropertiesService } from '../ssis/CatalogPropertiesService'
import { ssisContribution } from '../contributions/ssis'
import { DatabasePropertiesService } from '../properties/DatabasePropertiesService'
import { TablePropertiesService } from '../properties/TablePropertiesService'
import { focusNewDatabaseProblem, NewDatabaseService } from '../new-database/NewDatabaseService'
import { RestoreService } from '../restore/RestoreService'
import { focusOperations, SsisOperationsService } from '../ssis/SsisOperationsService'
import { SsisPlacesService } from '../ssis/SsisPlacesService'
import { SsisExecutePackageService } from '../ssis/SsisExecutePackageService'
import { SsisExplorerStatusService } from '../ssis/SsisExplorerStatusService'
import { SsisWatchedService } from '../ssis/SsisWatchedService'
import { focusJobActivity, JobActivityService } from '../agent/JobActivityService'
import { SsisCandidateService } from '../agent/SsisCandidateService'
import { LaunchCapacity } from '../services/launch-capacity'
import { AgentRunService, focusAgentRun } from '../agent/AgentRunService'
import { FleetJobActivityService, focusFleetJobs } from '../agent/FleetJobActivityService'
import { SuspendSnapshotService } from '../agent/SuspendSnapshotService'
import { focusLogViewer, LogViewerService } from '../agent/LogViewerService'
import { AgentJobStatusService } from '../agent/AgentJobStatusService'
import { createAgentJobStarts, followMergedTargets, type AgentJobStarts } from '../agent/AgentJobStarts'
import { focusJobDocument, JobDocumentService } from '../agent/JobDocumentService'
import { stepMenuProviders } from '../agent/step-menus'
import { categoriesChanged, followJobCategories, JobCategoriesService, jobCategoryContribution, jobCategoryMenuProviders } from '../agent/job-categories'
import { focusAgentObject, type AgentObjectKind } from '../agent/AgentObjectDocumentService'
import { AlertOperatorDocumentService, alertSpec, operatorSpec, operatorsSpec, type AlertDocumentService, type OperatorDocumentService, type OperatorsDocumentService } from '../agent/AlertOperatorDocumentService'
import { agentContribution } from '../contributions/agent'
import { AgentOverviewService, focusAgentOverview } from '../agent/AgentOverviewService'
import { createAgentOverviewFixes } from '../agent/agent-overview-fixes'
import { agentObjectsContribution } from '../contributions/agent-objects'
import { focusSchedules, SchedulesService } from '../agent/SchedulesService'
import { ProxyDocumentService } from '../agent/ProxyDocumentService'
import { CredentialDocumentService } from '../agent/CredentialDocumentService'
import { bigQueryJobsContribution } from '../contributions/bigquery-jobs'
import { JobHistoryService } from '../bigquery/JobHistoryService'
import { BigQueryPlanService } from '../bigquery/BigQueryPlanService'
import { clearWindowedProfileCache, releaseWindowedProfiles } from '../bigquery/WindowedProfileCache'
import { SaveToTableService } from '../bigquery/SaveToTableService'
import { TimeTravelService } from '../bigquery/TimeTravelService'
import { BigQueryParameterService, wireBigQueryParameterBlockHandler } from '../bigquery/BigQueryParameterService'
import { BigQueryCostHygieneService } from '../bigquery/BigQueryCostHygieneService'
import { BigQuerySpendService } from '../bigquery/BigQuerySpendService'
import type { JobsWithoutTabReview } from '../../../shared/bigquery/jobs'
import { agentProxyContribution } from '../contributions/agent-proxy'
import { SearchDetailsService } from '../search/SearchDetailsService'
import { ObjectSearchService } from '../search/ObjectSearchService'
import { listenIndexChanged } from '../search/index-changed'
import { MenuService } from '../menus/MenuService'
import { trackWindowFocus } from '../menus/menubar'
import { followReducedMotion, reducedMotionQuery } from '../services/reduced-motion'
import { handlesSelectAll, MenuTargetService, selectsOwnText } from '../menus/targets'
import { QuickInputService } from '../quickinput/QuickInputService'
import { CommandService } from './commands'
import { NotificationService } from './notifications'
import { ContextKeyService } from './contextkeys'
import { onUnexpectedError } from './errors'
import { EventBus } from './events'
import { domFocusAdapter, findInWindows, isNode, promptHoldsTab } from './focus'
import { InputModeService } from './input-mode'
import { KeybindingService } from './keybindings'
import { ProfilePeekService } from '../results/ProfilePeekService'
import { gesturesFor, type GestureService } from './gestures'
import { ShortcutsService } from './ShortcutsService'
import { MenuStatePublisher } from './menu-state'
import { focusHeld, focusWhenDrawn, focusYields, modalOpen, openModal } from './modal'
import { nextFrame as frame } from './frame'
import { registerMonacoWindow } from './monaco-windows'
import { requestFrame, windows, type PopoutWindowKind, type WindowRegistry } from './windows'
import type { WorkspaceId } from '../../../shared/workspace'
import { peekEditorHasTextFocus } from '../explorer/peek-editor'
import type { CommandArgs, CommandId, Disposable } from './types'

export interface Workbench extends Disposable {
  readonly platform: Platform
  readonly monaco: typeof Monaco
  readonly events: EventBus
  readonly commands: CommandService
  readonly context: ContextKeyService
  readonly keybindings: KeybindingService
  /** Pointer gestures' modifiers (src/shared/commands/gestures.ts); handlers ask it instead of reading ctrlKey and the rest. */
  readonly gestures: GestureService
  readonly menuState: MenuStatePublisher
  readonly menus: MenuService
  /** What context menus are for: components register their elements with `useMenuTarget`. */
  readonly menuTargets: MenuTargetService
  readonly quickInput: QuickInputService
  readonly documents: DocumentService
  readonly sqlLanguage: SqlLanguageService
  readonly sqlDiagnostics: SqlDiagnosticsService
  /** BigQuery tabs' completion and hover from the Search Objects index (docs/language-services.md, Completion from the index). */
  readonly indexCompletion: IndexCompletionService
  /** Monaco Lightbulb Quick Fixes for T-SQL and GoogleSQL (Expand SELECT *, Qualify Columns, Normalize AS, Format Statement). */
  readonly sqlQuickFixes: SqlQuickFixService
  /** BigQuery tabs' estimates, dry-run diagnostics and cost prompts (docs/bigquery.md, Cost). */
  readonly bigQueryCost: BigQueryCostService
  /** BigQuery session-only query parameter bindings (never persisted to disk, Hot Exit, or Query History). */
  readonly bigQueryParameters: BigQueryParameterService
  /** BigQuery free cost-hygiene metadata hints & Monaco markers. */
  readonly bigQueryCostHygiene: BigQueryCostHygieneService
  /** BigQuery local-day completed top-level job spend counter. */
  readonly bigQuerySpend: BigQuerySpendService
  readonly costPrompts: CostPromptService
  readonly costOptOut: CostOptOut
  /** Same-engine multi-server Run Mode prompt queue (`MultiExecuteDialog`). */
  readonly multiExecutePrompts: MultiExecutePromptService
  /** Environment-aware safety guardrail confirmation queue (`SafetyGuardDialog`). */
  readonly safetyPrompts: SafetyPromptService
  /** Read-Only tab enforcement & safety pre-flight service. */
  readonly safetyGuard: SafetyGuardService
  /** Per-principal BigQuery Starred Projects shown in Object Explorer. */
  readonly bigQueryStarred: BigQueryStarredService
  /** Per-server pinned objects in Object Explorer. */
  readonly explorerPins: ExplorerPinsService
  /** User-named Connection Folders shared by Connect Dialog and Object Explorer. */
  readonly connectionFolders: ConnectionFoldersService
  readonly queries: QueryService
  /** Opt-in encrypted local query execution history tab and recording service. */
  readonly queryHistory: QueryHistoryService
  readonly connections: ConnectionService
  readonly connectionTargets: ConnectionTargetService
  readonly connectionReady: Promise<void>
  readonly startupReconnect: StartupReconnectService
  readonly disconnectCoordinator: DisconnectCoordinator
  readonly disconnectPrompts: DisconnectPromptService
  readonly backend: BackendStateService
  /** Stored query results, read through the results worker. */
  readonly resultClient: ResultClient
  /** Which results' grids are shown in any window, for the backend (results.visibility). */
  readonly resultVisibility: ResultVisibilityService
  /** Each query tab's results: its result sets, Messages, view state, and copy jobs. */
  readonly results: ResultsService
  /** Rows highlighted in each query tab's grids, found again by identity after sorts and re-runs. */
  readonly highlights: HighlightsService
  readonly compare: CompareService
  /** The window's places for pivot builds and comparisons: four run at once, and a busy backend is asked again. */
  readonly derivedJobs: DerivedJobs
  readonly pivot: PivotService
  /** Search in results: each tab's search box, its matches (found in the backend) and column-name matches. */
  readonly resultsSearch: ResultsSearchService
  /** What the backend holds for results, for the status bar. */
  readonly resultMemory: MemoryUsageService
  readonly indexMemory: MemoryUsageService
  /** Live views (Activity Monitor, SSIS monitoring): their subscriptions, pauses while hidden, and history. */
  readonly live: LiveService
  readonly queryPlans: QueryPlansService
  readonly planHistory: PlanHistoryService
  readonly retainedPlans: RetainedPlansService
  readonly planPreparation: PlanPreparationCache
  /** Test mode only: the grids' frame times and counters (`window.__variaGrid`). */
  readonly gridStats?: GridStats
  readonly files: FileService
  /** File › Recent Files, as main last sent it. */
  readonly recentFiles: RecentFilesService
  /** AutoRecover: copies of unsaved queries, and the Recover dialog for those an earlier run or page left. */
  readonly recovery: RecoveryService
  readonly unsavedReview: UnsavedReviewService
  readonly reloadPins: () => ReloadPins | undefined
  readonly targets: TargetService
  readonly editorOptions: EditorOptionsService
  readonly shellOptions: ShellOptionsService
  /** Edit › Bookmarks: each open query's bookmarks, for this session. */
  readonly bookmarks: BookmarkService
  /** Ctrl+Shift (⌘⇧) statement-at-caret highlight preview, QueryBar pill state, and execution flash (QOL-06). */
  readonly statementPreview: StatementPreviewService
  readonly queryHints: QueryHintController
  /** Unified SQL Formatter profile resolution, commands, and format-on-save/paste/execute lifecycle (QOL-07d). */
  readonly sqlFormatting: SqlFormattingService
  /** The query editor's dialogs (Go To Line). */
  readonly editorDialogs: EditorDialogs
  /** Load sample's dialog for a windowed BigQuery result. */
  readonly sampleDialog: SampleDialogService
  /** The editor caret's Ln, Col and Ch and the line ending, for the IDE status bar. */
  readonly editorStatus: EditorStatusService
  readonly editorSelections: EditorSelectionService
  /** Insert or overtype (the Insert key). */
  readonly inputMode: InputModeService
  /** Rename Tab's inline edit in the document strip. */
  readonly tabRename: TabRenameService
  /** A server or database dragged from Object Explorer onto a query's tab or editor (docs/connections-explorer.md). */
  readonly serverDrop: ServerDropService
  /** The query editor's editor groups (docs/editor-groups.md). */
  readonly editorGroups: EditorGroupService
  /** SSIS Studio's document editor groups (shared `WorkbenchEditorArea` engine). */
  readonly ssisEditorGroups: EditorGroupService
  readonly output: QueryOutputService
  readonly panes: PaneService
  /** Outer dock pane visibility and locations for SSIS Studio (`solutionExplorer`, `editor`, `variables`, `search`). */
  readonly ssisPanes: SsisPaneService
  /** Active workspace root (`'sql'` or `'ssis'`) and SQL-hidden visibility for lossless workspace switching. */
  readonly workspace: WorkspaceService
  /** Local SSIS Studio solution/project tree, Workspace Trust, OS-encrypted vault modals, and dirty close guard. */
  readonly ssisStudio: SsisStudioService
  /** Durable SSIS Studio document tab list and per-surface session stores (survives React unmount). */
  readonly ssisDocuments: SsisDocumentService
  /** Deep link & Heat Map telemetry bridge between SSISDB runs/comparisons and SSIS Studio. */
  readonly ssisDbBridge: SsisDbStudioBridge
  /** Object Explorer's tree: its nodes, loads, selection, and context keys. */
  readonly explorer: ExplorerService
  /** Object Explorer's live status chips: one background live view per connected server while the pane shows. */
  readonly explorerStatus: ExplorerStatusService
  /** The SSIS Catalog's live tree: one catalog probe per connection whose SSISDB node is open, reconciling what changed. */
  readonly ssisTree: SsisTreeProbe
  /** SQL Server Agent's live tree (AG-12): the agent.tree change source while an Agent node is open, and job rows' chips while a Jobs folder is. */
  readonly agentTree: AgentTreeLive
  /** The databases of each connected server, for the toolbar's database picker. */
  readonly databaseList: DatabaseListService
  /** The cells selected in each query's results grid. */
  readonly resultSelection: ResultSelectionService
  /** Tools › Options: the settings main stores, which the services apply, and the Options dialog. */
  readonly settings: SettingsService
  /** The user's keyboard and mouse shortcuts main stores; each change applies to the keys, labels, menus, the editor bridge and gestures. */
  readonly shortcuts: ShortcutsService
  /** Script As requests: their status, cancellation, and destinations. */
  readonly scripting: ScriptingService
  /** Object Explorer's Peek card: the object it shows and its reads. */
  readonly peek: PeekService
  /** Peek promoted to document tabs: each tab's view. */
  readonly peekTabs: PeekTabService
  readonly bigQueryProperties: BigQueryPropertiesService
  /** In-workbench 1-Click Object / Schema Diff across connected servers (QOL-14). */
  readonly objectDiff: ObjectDiffService
  /** Shared ObjectInspectorFrame state: per-surface Vitals persistence, modifier-hold badge state and focused Ctrl+1-9 routing. */
  readonly inspector: InspectorService
  /** The column profile's Ctrl+hover peek at the selected columns: the tab whose panel peeks. */
  readonly profilePeek: ProfilePeekService
  /** Go To and Peek Definition in SQL editors: F12's script, the card at a name (Alt+F12, Ctrl+hover), a Peek tab (Ctrl+click). */
  readonly editorPeek: EditorPeekService
  /** Object Explorer's Select Top, Rename and the other object actions. */
  readonly actions: ObjectActionService
  /** The latest STATS progress of the long object actions (restore, backup) this window runs, by request id. */
  readonly actionProgress: ActionProgressService
  /** The object dialog that is open (Delete Object), its requests and its phase. */
  readonly dialogs: ObjectDialogService
  /** The server file picker (Locate Backup File, Locate Database Files, Locate Folder) that a dialog's "…" button opens. */
  readonly serverFiles: ServerFilePickerService
  /** Integration Services Catalogs › Create Catalog…: its dialog, the server's setup and the create request. */
  readonly ssisCatalog: CreateCatalogService
  /** The long runs (Create Catalog, a restore): they refuse a window close, a Disconnect of their server and Restart. */
  readonly longRuns: LongRunService
  /** Object Explorer › View Dependencies: its dialog and the tree it reads one level at a time. */
  readonly dependencies: DependenciesService
  /** The table designers (New › Table…): their designs, saves and prompts. */
  readonly designers: TableDesignerService
  /** The SSIS Catalog's properties documents (Folder, Project, Package and Environment Properties). */
  readonly ssisProperties: SsisPropertiesService
  /** Catalog Properties (SSISDB › Properties): the catalog's properties, their drafts and Apply. */
  readonly ssisCatalogProperties: CatalogPropertiesService
  /** Database Properties documents: their drafts, Apply, Script previews and frames. */
  readonly properties: DatabasePropertiesService
  /** Table Properties documents: their drafts, Apply in one transaction, Script previews and frames. */
  readonly tableProperties: TablePropertiesService
  /** New Database documents (D1b): their designs, OK as a long run, Script previews and frames. */
  readonly newDatabase: NewDatabaseService
  /** Restore Database documents: read, Script (D1e) and run with Stop (D1f), opened from the Databases folder and a database's Tasks › Restore. */
  readonly restore: RestoreService
  /** The Activity Monitors: one per connection, each a live view of its server. */
  readonly activity: ActivityMonitorService
  /** Query Store Dashboard and 1-click native Pixi Plan Comparison (QOL-18). */
  readonly queryStore: QueryStoreService
  /** Deadlock Graph Viewer tabs (QOL-17): live system_health recent deadlocks per connection. */
  readonly deadlocks: DeadlockService
  /** Integration Services Operations (Active Operations, All Executions…): each connection's document, filters and Stop Operation. */
  readonly operations: SsisOperationsService
  /** The Integration Services document's package and run pages' reads, kept per history step. */
  readonly ssisPlaces: SsisPlacesService
  /** Execute Package documents: parameters, connection managers, logging/Scale Out and T-SQL ScriptDrawer. */
  readonly ssisExecute: SsisExecutePackageService
  /** Object Explorer's live SSIS chips (running counts, package progress, last-failed badges). */
  readonly ssisExplorer: SsisExplorerStatusService
  /** Status bar watcher for SSIS executions started from Varia. */
  readonly ssisWatched: SsisWatchedService
  /** BigQuery Job History: each BigQuery connection's document, its filters, details and row actions. */
  readonly jobHistory: JobHistoryService
  /** BigQuery Query Plan tabs opened from Job History (Pixi stage DAG + slot timeline + steps inspector). */
  readonly bigQueryPlans: BigQueryPlanService
  /** Zero-requery Save Results to BigQuery Table dialog coordinator. */
  readonly bigQuerySaveTable: SaveToTableService
  /** BigQuery Time Travel (`FOR SYSTEM_TIME AS OF`) helper dialog coordinator. */
  readonly bigQueryTimeTravel: TimeTravelService
  /** SQL Server Agent's Job Activity Monitors (AG-3): one per connection, each a live view of its jobs. */
  readonly jobActivity: JobActivityService
  readonly ssisCandidates: SsisCandidateService
  readonly agentRuns: AgentRunService
  /** Multi-Server / Fleet SQL Server Agent Job Activity Monitor (QOL-19). */
  readonly fleetJobActivity: FleetJobActivityService
  /** Persisted Maintenance "Suspend & Restore" Snapshots for SQL Server Agent jobs (QOL-19). */
  readonly suspendSnapshots: SuspendSnapshotService
  readonly logViewer: LogViewerService
  /** SQL Server Agent's overview and health checks (AG-15), one per connection. */
  readonly agentOverview: AgentOverviewService
  /** The status bar's running Agent jobs this window started, followed while hidden (AG-3). */
  readonly agentJobs: AgentJobStatusService
  readonly starts: AgentJobStarts
  readonly jobDocuments: JobDocumentService
  /** Cross-server SQL Server Agent Job Compare (QOL-20). */
  readonly jobDiff: JobDiffService
  /** The alert and operator documents and the Operators and notifications grid (AG-7). */
  readonly alertDocuments: AlertDocumentService
  readonly operatorDocuments: OperatorDocumentService
  readonly operatorsDocuments: OperatorsDocumentService
  readonly schedules: SchedulesService
  /** The proxy and Credential documents (AG-8b). */
  readonly proxyDocuments: ProxyDocumentService
  readonly credentialDocuments: CredentialDocumentService
  /** Search Objects: each connected server's object index (built in the backend) and the Search Objects tabs. */
  readonly objectSearch: ObjectSearchService
  /** The Search Objects tabs' details pane: the selected hit's properties and definition. */
  readonly searchDetails: SearchDetailsService
  readonly theme: ThemeService
  /** Toasts for work that finished out of sight, such as a save whose query is not the active document. */
  readonly notifications: NotificationService
  /** Help › Check for Updates, as main reports it. */
  readonly updates: UpdateService
  readonly releaseNotes: ReleaseNotesService
  readonly help: HelpService
  /** Attaches the React dock workspace's layout-flush hooks while App is mounted; detaches cleanly on unmount/fault. */
  attachLayoutHost(host: LayoutCloseHost): Disposable
  /** Runs when ShellErrorBoundary catches a render fault: flushes AutoRecover and cancels React-only prompts. */
  onShellFault(): void
  /**
   * Makes a popout window a full part of the workbench while it is open: its keys reach `KeybindingService`, its right-clicks
   * and presses `MenuService`, and its focus counts as the user's window (`windows`), scoped to `scope`.
   */
  attachWindow(target: Window, scope?: WorkspaceId, popoutKind?: PopoutWindowKind): Disposable
  /** Tools › Options and Help › About open in dialog windows of their own (popouts/DialogWindow.tsx); unit tests' workbenches leave it out. */
  readonly dialogWindows?: boolean
}
/**
 * The next animation frame, or 50 ms when frames are throttled: a hidden window (the smoke tests') gets one a second,
 * which would hold every Object Explorer update back that long.
 */
function nextFrame(callback: () => void): void {
  let done = false
  const run = () => { if (done) return; done = true; clearTimeout(timer); callback() }
  const timer = setTimeout(run, 50)
  requestFrame(run)
}
/** The query editor's caret line in window coordinates, scrolled into view first: keyboard-opened editor menus open below it. */
function editorCaret(documents: DocumentService, monaco: typeof Monaco) {
  const editor = documents.boundEditor, position = editor?.getPosition()
  if (!editor || !position) return undefined
  editor.revealPosition(position, monaco.editor.ScrollType.Immediate)
  editor.render()
  const caret = editor.getScrolledVisiblePosition(position), box = editor.getContainerDomNode().getBoundingClientRect()
  if (!caret) return undefined
  const left = box.left + caret.left, top = box.top + caret.top
  return { left, top, right: left, bottom: top + caret.height }
}
/** Guards modal dialogs inside a child OS window (popout or dialog window) and disposes cleanly on detach. */
export function guardChildWindowModals(target: Window): Disposable {
  const doc = target.document
  const dialogRoot = doc.querySelector('.dialog-window-root')
  const options = doc.body
    ? { directRoots: [doc.body], ...dialogRoot ? { subtreeRoots: [dialogRoot] } : {} }
    : undefined
  return guardModals(doc, options)
}

/**
 * Keeps `CommandService` workspace-change notifications aligned across both main-window workspace switches
 * and active OS popout focus transitions, so switching Main `sql -> ssis` and then focusing a SQL popout
 * never suppresses `commands.notifyWorkspaceChanged()`.
 */
export function observeWorkspaceFocusChanges(
  registry: Pick<WindowRegistry, 'activeWorkspace' | 'onDidChangeActive'>,
  workspace: Pick<WorkspaceService, 'active' | 'subscribe'>,
  commands: Pick<CommandService, 'notifyWorkspaceChanged'>,
  onMainSsis?: () => void
): Disposable {
  let lastActiveWorkspace = registry.activeWorkspace()
  const popoutSub = registry.onDidChangeActive(() => {
    const nextWorkspace = registry.activeWorkspace()
    if (nextWorkspace === lastActiveWorkspace) return
    lastActiveWorkspace = nextWorkspace
    commands.notifyWorkspaceChanged()
  })
  const stopWorkspace = workspace.subscribe(() => {
    lastActiveWorkspace = registry.activeWorkspace()
    if (workspace.active === 'ssis') onMainSsis?.()
  })
  return { dispose: () => { popoutSub.dispose(); stopWorkspace() } }
}

export function createWorkbench(api: VariaApi, monaco: typeof Monaco, theme: ThemeService, settings: SettingsService, shortcuts?: ShortcutsService): Workbench {
  const platform = toPlatform(api.platform)
  // Normally loaded before the workbench (start.tsx), so the first key already follows the user's shortcuts.
  const userShortcuts = shortcuts ?? new ShortcutsService({ api: api.shortcuts, platform })
  const connectionTargets = new ConnectionTargetService()
  let connectionRestored!: () => void
  const connectionReady = new Promise<void>(resolve => { connectionRestored = resolve })
  const notifications = new NotificationService()
  const events = new EventBus(), connections = new ConnectionService(connectionTargets), editorOptions = new EditorOptionsService(settings), shellOptions = new ShellOptionsService(settings), panes = new PaneService(), ssisPanes = new SsisPaneService(), workspace = new WorkspaceService({ settings }), ssisStudio = new SsisStudioService(api, workspace, events, { detectExternalChanges: () => settings.get('environment.documents.detectExternalChanges') })
  const ssisDocuments = new SsisDocumentService({
    ssisStudio,
    monaco,
    ...(api.ssisStudio ? { scriptApi: api.ssisStudio } : {}),
    getModelOptions: () => settingsDocumentOptions(() => settings.getSnapshot().values).modelOptions(),
    canPopOutDocument: () => true,
    autoReload: () => settings.get('environment.documents.autoReload'),
    notify: input => { notifications.notify(input) },
    dismissNotice: key => notifications.dismissByKey(key, { silent: true })
  })
  const mainWorkspaceBinding = windows.setMainWorkspace(() => workspace.active)
  // Group by Schema & Group Connections by Folder follow their settings.
  const groupBySchema = { get: () => settings.get('objectExplorer.groupBySchema'), subscribe: settings.subscribe }
  const groupConnectionsByFolder = { get: () => settings.get('objectExplorer.groupConnectionsByFolder'), subscribe: settings.subscribe }
  // Smoke runs (followSystemMotion) reduce motion whenever their emulated media asks, whatever the setting says; they
  // re-read the media after each emulateMedia (scripts/fixtures/smoke.mjs).
  const reducedMotion = followReducedMotion(document.documentElement, { enabled: () => api.followSystemMotion || settings.get('environment.reduceMotionWithSystem'), subscribe: settings.subscribe,
    media: typeof matchMedia === 'function' ? matchMedia(reducedMotionQuery) : undefined })
  if (api.testMode) Object.assign(window, { __variaMotion: { refresh: () => reducedMotion.refresh() } })
  const bigQueryStarred = new BigQueryStarredService({ api })
  const explorerPins = new ExplorerPinsService({ api, onWarning: message => notifications.notify({ severity: 'warning', key: 'explorer.pins.io', message }) })
  const connectionFolders = new ConnectionFoldersService({ api, onWarning: message => notifications.notify({ severity: 'warning', key: 'explorer.folders.io', message }) })
  void explorerPins.load()
  void connectionFolders.load()
  let onBigQueryStarredLoaded: (() => void) | undefined
  const loadBigQueryStarred = (connectionId: string, principal: string) => {
    void bigQueryStarred.load(connectionId, principal).then(() => { if (!disposed) onBigQueryStarredLoaded?.() }, onUnexpectedError)
  }
  const explorer = new ExplorerService({
    api, connections, events, schedule: nextFrame, groupBySchema, groupConnectionsByFolder, pins: explorerPins, connectionFolders, targets: connectionTargets, windowsClient: platform === 'win32', bigQueryStarred,
    onMultiSelectNotice: message => { notifications.notify({ severity: 'info', key: 'explorer.multiSelect.engineLock', message }) },
    onMissingPin: ({ label, serverKey, pinKey }) => {
      notifications.notify({
        severity: 'warning',
        key: `explorer.pins.missing.${serverKey}:${pinKey}`,
        message: `Pinned object “${label}” was not found or is currently inaccessible.`,
        actions: [{ label: 'Remove pin', run: () => { explorerPins.unpin(serverKey, pinKey) } }]
      })
    }
  }), databaseList = new DatabaseListService(api, connections, events)
  const backend = new BackendStateService(api, connections)
  const updates = new UpdateService(api)
  const documents = new DocumentService((text, uri, language) => monaco.editor.createModel(text, language, monaco.Uri.parse(uri)), api, events, callback => { frame(callback) },
    { ...settingsDocumentOptions(() => settings.getSnapshot().values), newLineEnding: platformLineEnding(platform), server: id => connections.get(id)?.server, target: id => targets.targetForConnection(id),
      provider: id => { const connection = connections.get(id); return connection ? connection.providerId ?? 'sqlserver' : undefined },
      database: id => connections.get(id)?.database,
      isLive: id => connections.isLive(id),
      setLanguage: (model, language) => switchModelLanguage(monaco, model, language),
      providerChanged: document => notifications.notify(providerSwitchToast(document)),
      readOnly: id => { const conn = connections.get(id); return !!(conn?.readOnly ?? conn?.options?.readOnly) } })
  const editorStatus = new EditorStatusService(callback => frame(callback)), editorSelections = new EditorSelectionService(callback => frame(callback)), inputMode = new InputModeService()
  const wordBasedSuggestions = () => editorOptions.getSnapshot().wordBasedSuggestions
  const sqlLanguage = new SqlLanguageService(monaco, api, documents, connections, backend, undefined, wordBasedSuggestions)
  const sqlDiagnostics = new SqlDiagnosticsService(monaco, sqlLanguage, documents, connections,
    { enabled: () => settings.get('textEditor.sql.errorChecking'), subscribe: listener => settings.subscribe(listener) }, backend)
  const refreshDocuments = settings.subscribe(() => { documents.refreshOptions(); ssisDocuments.scripts.applyModelSettingsAll() })
  const bookmarks = new BookmarkService(documents, events, tabId => promptWaits.shownFor(tabId)), editorDialogs = new EditorDialogs(), tabRename = new TabRenameService(documents)
  const globalEditorWindowCount = () => windows.popoutCount('editor')
  const editorGroups = new EditorGroupService(documents, { globalEditorWindowCount })
  const ssisEditorGroups = new EditorGroupService(ssisDocuments, { globalEditorWindowCount })
  // Closing the active document shows the next one in its own editor group.
  const closeSuccessor = documents.useCloseSuccessor(id => editorGroups.successor(id))
  const ssisCloseSuccessor = ssisDocuments.useCloseSuccessor(id => ssisEditorGroups.successor(id))
  const resultClient = new ResultClient({ api, createWorker: () => new ResultsWorker(), window, schedule: callback => { frame(callback) } })
  // The main window's visibility, for live views and result visibility alike.
  const mainPage = eitherHidden(documentPage(document), mainWindowPage(api))
  // The backend caps live views per server it reaches; a typed name is the closest this side knows.
  const live = new LiveService({ client: resultClient, settings, page: mainPage, workspaceHidden: workspace.sqlHidden, schedule: callback => { frame(callback) }, serverOf: id => connections.get(id)?.server.trim().toLowerCase() })
  const resultVisibility = new ResultVisibilityService({
    send: params => api.setResultVisibility(params), generation: () => resultClient.backendGeneration, onGeneration: listener => resultClient.onGeneration(listener),
    onBackendState: listener => api.onBackendState(listener), backendState: () => api.getBackendState(),
    onLayout: listener => {
      const stopPanes = panes.subscribe(listener), stopWorkspace = workspace.subscribe(listener), stopGroups = editorGroups.subscribe(listener)
      return () => { stopPanes(); stopWorkspace(); stopGroups() }
    },
    mainPage, mainWindow: window
  })
  const retainedPlans = new RetainedPlansService()
  // Sorts, filters and value lists of results windowed in BigQuery, each after its estimate and the cost prompts (the cost
  // service is built further down; the closure reads it when one runs).
  const remoteViews = new RemoteViews({ api, client: resultClient, estimate: (tabId, remote, signal) => bigQueryCost.beforeRemote(tabId, remote, signal),
    messages: (tabId, messages) => results.remoteMessages(tabId, messages),
    onJobSummary: (tabId, summary) => { bigQuerySpend.recordFromSummary(summary, documents.get(tabId)?.connectionId) } })
  const output = new QueryOutputService()
  const results = new ResultsService({ output, client: resultClient, api, events, documents, retainedPlans, frame: callback => { frame(callback) }, sortText: () => settings.get('queryResults.grid.sortText'), memory: () => resultMemory.getSnapshot(),
    remote: remoteViews,
    cellPreview: { get: () => settings.get('queryResults.grid.cellPreview'), subscribe: settings.subscribe },
    // Sorted grids follow Sort text by as it changes, from the toolbar, the palette or Options.
    onSortTextChange: listener => settings.subscribe(listener),
    layout: () => settings.get('queryResults.grid.layout'),
    onLayoutChange: listener => settings.subscribe(listener) })
  const highlights = new HighlightsService(results)
  const sampleDialog = new SampleDialogService(results)
  // The window's places for derived results built in the backend, shared by Pivot builds and comparisons: four at once.
  const derivedJobs = new DerivedJobs()
  // Each counts the other's new results in flight against a run's 1,000.
  // A new comparison takes the layout setting; a change of one carries its highlights over (D15).
  const compare: CompareService = new CompareService(results, {
    jobs: derivedJobs, adding: tabId => pivot.adding(tabId), layout: () => settings.get('queryResults.compare.layout'), rows: () => settings.get('queryResults.compare.rows'), carry: (tabId, key, o) => highlights.carry(tabId, key, o),
    api, client: resultClient,
    documentName: tabId => documents.getSnapshot().documents.find(doc => doc.id === tabId)?.name,
    documentProvider: tabId => { const doc = documents.get(tabId); const p = doc && isQueryDocument(doc) ? documentProvider(doc) : undefined; return p || undefined }
  })
  // A shown Pivot rebuilds by itself when its Table's filters change; what is shown depends on the results' layout.
  const follow = pivotFollowHost({ settings, output })
  const pivot: PivotService = new PivotService(results, {
    jobs: derivedJobs, adding: tabId => compare.adding(tabId), follow
  })
  const resultsSearch = new ResultsSearchService({ results })
  const resultMemory = new MemoryUsageService(resultClient, 'results', events)
  const indexMemory = new MemoryUsageService(resultClient, 'index')
  const explorerStatus = new ExplorerStatusService({ live, connections, panes, settings, schedule: callback => { frame(callback) } })
  // A database's menu follows its live state (Take Offline greys once a sample shows it offline), not only its listing.
  const explorerRuntime = explorer.useStatus(explorerStatus)
  const ssisTree = new SsisTreeProbe({ explorer, live, settings, events, explorerVisible: { visible: () => panes.getSnapshot().explorer, subscribe: panes.subscribe, popout: () => panes.location('explorer') === 'window' } })
  const ssisExplorer = new SsisExplorerStatusService({
    connections, live, settings, events,
    visibility: { get: () => panes.getSnapshot().explorer, subscribe: panes.subscribe, popout: () => panes.location('explorer') === 'window' }
  })
  const agentTree = new AgentTreeLive({ explorer, live, settings, events, explorerVisible: { visible: () => panes.getSnapshot().explorer, subscribe: panes.subscribe, popout: () => panes.location('explorer') === 'window' } })
  // A job's menu follows its live enabled state as its row does (Enable Job once a read shows it disabled elsewhere).
  const explorerJobs = explorer.useJobStatus(agentTree)
  const gridStats = api.testMode ? new GridStats() : undefined
  const queries = new QueryService(documents, api, id => connections.get(id), events, results, undefined, undefined, () => settings.getSnapshot().values, retainedPlans,
    (tabId, requestId) => panes.planOnScreen(tabId, 'estimate', requestId))
  queries.followUser = id => followUser(documents, id)
  // A BigQuery close's note shows in the query's Messages while it stays, else as a notification (docs/bigquery.md, Sessions).
  queries.notify = text => { notifications.notify({ severity: 'warning', message: text }) }
  const txnWarningSettingsSub = settings.subscribe(() => { queries.reconcileTransactionWarnings() })
  // A BigQuery job left running is no tab's any more: its id can be copied to find it in BigQuery's job history.
  queries.notifyJobs = (text, jobIds) => { notifications.notify({ severity: 'info', message: text, actions: [{ label: jobIds.length === 1 ? 'Copy job ID' : 'Copy job IDs', run: () => { void api.writeClipboardText(jobIds.join('\n')) } }] }) }
  const failedAbortsSubscription = api.onFailedAborts?.(count => { queries.failedAborts(count, false) })
  documents.sessionHooks = {
    message: (id, text, kind, direct) => { queries.addSessionMessage(id, text, kind, direct) },
    note: (id, note, direct) => { queries.sessionNote(id, note, undefined, direct) },
    ended: (id, entry) => { queries.sessionClosed(id, entry) },
    bigQuery: id => { const connectionId = documents.get(id)?.connectionId; return !!connectionId && connections.get(connectionId)?.providerId === 'bigquery' }
  }
  // A query tab's prompts (cost, safety, Run Mode) show over its own editor, in whichever window holds it
  // (docs/popout-windows.md); one whose tab is no longer a query moves to the main window, and one that opens out of sight
  // is told in the window the user is in.
  const { costPrompts, dispose: costPromptHomes } = createCostPrompts(documents)
  const hostsTab = (tabId: string) => isQueryDocument(documents.get(tabId))
  const multiExecutePrompts = new MultiExecutePromptService({ hostsTab })
  const safetyPrompts = new SafetyPromptService({ hostsTab })
  const runPromptHomes = documents.subscribe(() => { multiExecutePrompts.rehome(); safetyPrompts.rehome() })
  // Whether a query waits at one of its own prompts: its editor and output wait, inert, behind it.
  const promptWaits = { shownFor: (tabId: string) => !!(safetyPrompts.shownFor(tabId) || multiExecutePrompts.shownFor(tabId) || costPrompts.shownFor(tabId)) }
  const noticeOptions = {
    notifications,
    name: (tabId: string) => queryDisplayName(documents.getSnapshot().documents, tabId),
    show: (tabId: string) => {
      showWaitingQuery({ documents, editorGroups, workspace, raiseMain: () => { if (live.page.hidden()) void api.raiseMainWindow?.().catch(() => {}) } }, tabId)
    }
  }
  const promptNotices = [
    watchCostPromptNotices({ ...noticeOptions, costPrompts }),
    watchPromptNotices({ ...noticeOptions, prompts: safetyPrompts, key: safetyPromptNoticeKey, waitingFor: 'safety confirmation' }),
    watchPromptNotices({ ...noticeOptions, prompts: multiExecutePrompts, key: runModePromptNoticeKey, waitingFor: 'its Run Mode choice' })
  ]
  // The saved choice is read after the service exists, so it re-renders the chips once a choice is known.
  let costChoiceChanged = () => {}
  const optOut = costOptOut(api, () => costChoiceChanged())
  const bigQueryParameters = new BigQueryParameterService(documents, { connections })
  const bigQuerySpend = new BigQuerySpendService({
    events,
    onJobSettled: api.onBigQueryJobSettled ? cb => api.onBigQueryJobSettled!(cb) : undefined,
    connectionForTab: tabId => documents.get(tabId)?.connectionId
  })
  let costHints: QueryHintController | undefined
  const bigQueryCost = new BigQueryCostService({
    queries, hintOptions: id => costHints?.estimateOptions(id) ?? { enabled: false, schema: false },
    api, documents, connections, settings, events, monaco,
    ask: (request, signal, stillAsks, onAnswer) => costPrompts.ask(request, signal, stillAsks, onAnswer),
    recheck: () => costPrompts.recheck(),
    optOut,
    connectionForResult: (tabId, resultId) => results.connectionForResult(tabId, resultId),
    parameters: bigQueryParameters
  })
  costChoiceChanged = () => bigQueryCost.optOutChanged()
  queries.estimateOf = (id, sql, slice, prebuiltParams) => bigQueryCost.estimateFor(id, sql, slice, prebuiltParams)
  queries.bigQueryParametersForSql = (tabId, sql, slice, exact) => bigQueryParameters.buildForSql(tabId, sql, slice, exact ?? 'observe')
  const bigQueryParamBlockSub = wireBigQueryParameterBlockHandler({ queries, parameters: bigQueryParameters, notifications, events })
  queries.setCostGate((tabId, sql, origin, signal, rerunOf, lineMap, prebuiltParams) => bigQueryCost.beforeExecute(tabId, sql, origin, signal, rerunOf, lineMap, prebuiltParams))
  queries.statementEstimate = bigQueryCost.approveStatement.bind(bigQueryCost)
  const safetyGuard = new SafetyGuardService({ api, monaco, documents, connections, queries, settings, safetyPrompts, events })
  queries.setSafetyGate((tabId, sql, origin, signal, lineMap, guard) => safetyGuard.beforeExecute(tabId, sql, origin, signal, lineMap, guard))
  const queryPlans = new QueryPlansService(live, documents, queries, panes, results)
  const unbindOutput = output.bind({
    documents, queries, results, queryPlans, editorGroups, panes, events, workspace, page: mainPage,
    navigate: id => {
      if (!editorGroups.isPoppedOut(id)) workspace.switchTo('sql')
      documents.activate(id)
      output.raise(id)
    },
    finish: (id, queryId, show, revision) => revealFinishedOutput({ queries, results, documents }, id, queryId, show, revision)
  })
  panes.bindOutput(output)
  const planPreparation = new PlanPreparationCache()
  const planReleases = resultClient.onRelease(keys => {
    planPreparation.release(keys)
    releaseWindowedProfiles(keys, api.cancelBigQueryWindowedProfile ? ids => api.cancelBigQueryWindowedProfile!(ids) : undefined)
  })
  const planGenerations = resultClient.onGeneration(() => {
    planPreparation.clear()
    clearWindowedProfileCache(api.cancelBigQueryWindowedProfile ? ids => api.cancelBigQueryWindowedProfile!(ids) : undefined)
  })
  const sqlFormatting = new SqlFormattingService(
    api,
    settings,
    notifications,
    { pick: opts => quickInput.pick(opts) },
    id => id ? connections.get(id) : undefined,
    monaco.editor?.EditorOption?.readOnly,
    () => settings.openDialog('textEditor.sqlFormatting'),
    (id, model, lineNumber) => { revealFormattedDocumentLine({ documents, editorGroups, workspace }, id, model, lineNumber) }
  )
  const planEvents = events.subscribe(event => {
    if (event.type === 'documents.closed') {
      planPreparation.close(event.tabId)
      sqlFormatting.clearDocumentReport(event.tabId)
    }
    if (event.type === 'query.started') planPreparation.forgetScope(event.tabId)
  })
  const unsavedReview = new UnsavedReviewService()
  const files = new FileService(documents, queries, api, {
    reviewUnsaved: unsavedReview.ask,
    autoReload: () => settings.getSnapshot().values['environment.documents.autoReload'],
    ssisDirty: ssisStudio.dirtyCloseGuard,
    onSsisLaunchFiles: launched => ssisStudio.openLaunchFiles(launched),
    beforeSave: createFormatOnSaveGate({ settings, documents, sqlFormatting }),
    // The strict workspace keeps target identity and intent, never passwords or runtime transport/session handles.
    hotExit: (final = true, cache) => {
      if (!api.hotExit) return
      const pinnedOnly = !settings.getSnapshot().values['environment.documents.hotExit']
      const ssisSnap = ssisStudio.getSnapshot()
      const hasOpenSsisWorkspaces = ssisSnap.workspaces.length > 0 || ssisSnap.workspace.kind !== 'none'
      const hasPinnedSsisTabs = ssisDocuments.getSnapshot().documents.some(tab => tab.pinned)
      if (!pinnedOnly || documents.getSnapshot().documents.some(tab => tab.pinned) || hasPinnedSsisTabs || connectionTargets.getSnapshot().length)
        return keptSession(documents, id => connections.get(id)?.server, {
          pinnedOnly,
          recoveryId: (id): string => recovery.sessionId(id),
          groups: editorGroups,
          connectionTargets,
          explorerExpansion: () => explorer.savedExpansion(),
          assertConnectionsReady: () => connections.assertCheckpointReady(final),
          cache,
          ssisDocuments: {
            getSnapshot: () => ssisDocuments.getSnapshot(),
            scriptSessionIdOf: key => ssisDocuments.scripts.get(key)?.session.sessionId
          },
          ssisGroups: ssisEditorGroups,
          hasOpenSsisWorkspaces,
          ...(ssisSnap.workspace.solutionId ? { ssisActiveSolutionId: ssisSnap.workspace.solutionId } : {}),
          ...(pinnedOnly ? {} : { activeWorkspace: workspace.active })
        })
    }
  })
  const recentFiles = new RecentFilesService(api)
  const recovery = new RecoveryService({
    api, documents, queries, files, settings, warn: message => commands.reportWarning(message),
    server: id => connections.get(id)?.server,
    ...recoveryTargetBindings(connectionTargets),
    restoredJobs: (tabId, jobs) => queries.restoreJobs(tabId, jobs)
  })
  // A tab holding BigQuery jobs it does not follow re-attaches once its connection is live (docs/bigquery.md, Re-attaching to jobs).
  let reattachQueued = false
  const reattachSoon = () => { if (reattachQueued) return; reattachQueued = true; queueMicrotask(() => { reattachQueued = false; queries.reattach() }) }
  // Sync open BigQuery query tabs' explicitly referenced projects into Object Explorer's session projects on restore/open/connect
  // and while editing (debounced), and load starred projects bound to each verified live BigQuery connection so legacy migrated
  // projects claimed by main appear immediately without exposing other accounts.
  const bigQueryExplorerSync = bindBigQueryExplorerSync({
    connections, documents, events, explorer,
    loadStarred: (connectionId, principalId) => { loadBigQueryStarred(connectionId, principalId) },
    forgetPrincipal: principalId => { bigQueryStarred.forgetPrincipal(principalId) }
  })
  const reattachSubscriptions = [
    connections.subscribe(reattachSoon),
    documents.subscribe(reattachSoon),
    () => bigQueryExplorerSync.dispose()
  ]
  const resultSelection = new ResultSelectionService(results)
  const targets = new TargetService(documents, queries, connections, files, connectionTargets, (connectionId, dataset) => databaseList.get(connectionId).find(entry => entry.name === dataset)?.location)
  const serverDrop = new ServerDropService({ documents, queries, targets, connections, results, notify: message => notifications.notify({ severity: 'info', key: 'serverDrop.skipped', message }) })
  const targetIdOf = (connectionId: string) => targets.targetForConnection(connectionId)
  const focus = domFocusAdapter(documents, id => {
    const activeView = windows.active()
    if (!activeView) return true
    if (editorGroups.isPoppedOut(id)) {
      const editorView = documents.editorOf(id)?.getContainerDomNode?.()?.ownerDocument?.defaultView
      return !!editorView && editorView === activeView
    }
    return activeView === windows.main
  })
  const quickInput = new QuickInputService(focus)
  // Every Script As request carries the Scripting page's options.
  const scriptingOptions = { getSnapshot: () => ({ options: scriptingOptionsFrom(settings.getSnapshot().values) }), subscribe: settings.subscribe }
  // A document focuses itself once drawn, unless a dialog, the palette or a menu has focus by then (focusWhenDrawn).
  const focusLater = (focus: () => void) => focusWhenDrawn(nextFrame, focus)
  const scripting = new ScriptingService({ api, documents, files, connections, options: scriptingOptions, warn: scriptWarnings(notifications), focusEditor: () => focusLater(() => documents.focusActive()),
    billedGate: (connectionId, estimate, signal) => bigQueryCost.beforeScript(connectionId, estimate, signal) })
  // The column profile's Ctrl+hover peek at the selected columns; the key dispatcher below feeds it held keys.
  const profilePeek = new ProfilePeekService({ gestures: gesturesFor(platform) })
  // Object Explorer's Peek on Hover modifier arms the peek cursor and a press over a resting row; releasing either one
  // (Object Explorer's or the query editor's, as remapped) forgets a pending hover.
  const peek = new PeekService({ api, connections, scriptingOptions, platform, results, gestures: gesturesFor(platform),
    billedGate: (connectionId, estimate, signal) => bigQueryCost.beforeScript(connectionId, estimate, signal),
    hoverModifier: key => gesturesFor(platform).isModifierKey('explorer.peekHover', key) || gesturesFor(platform).isModifierKey('editor.peekHover', key) })
  const serverFiles = new ServerFilePickerService({ api, connections })
  const longRuns = new LongRunService({ api })
  // The Agent node's Start, Stop and Restart grey while one of them runs on its server (agentServiceRules' busy).
  const explorerLongRuns = explorer.useLongRuns(longRuns)
  const ssisLongRuns = ssisStudio.useLongRuns(longRuns)
  const disconnectPrompts = new DisconnectPromptService()
  const disconnectCoordinator = createDisconnectCoordinator({
    connectionTargets, connections, documents, queries, files, longRuns, api, prompts: disconnectPrompts, closeRunningJob: () => settings.get('queryExecution.bigQuery.closeRunningJob'),
    detached: (targetId, handle) => targets.detached(targetId, handle),
    closeQueries: plan => files.closeDisconnectedQueries(plan, approved => documents.closeDisconnectedQueries(approved))
  })
  const startup = bindStartupReconnect({ api, connections, documents, targets, backend, settings, ready: connectionReady })
  const connectionPruning = bindConnectionPruning({ registry: connectionTargets, documents, api, ready: connectionReady })
  const launchCapacity = new LaunchCapacity()
  const agentJobs = new AgentJobStatusService({ launchCapacity, api, live, connections, notify: toast => { notifications.notify(toast) } })
  const starts = createAgentJobStarts({ launchCapacity, api, status: agentJobs, connections, notifications, workspace }, documents, () => jobActivity)
  const stopTargetMigration = followMergedTargets(targets, starts, () => fleetJobActivity)
  const dialogs = new ObjectDialogService({
    api, starts, connections, explorer, documents, files, serverFiles, longRuns, focusEditor: () => focusLater(() => documents.focusActive()),
    // Database Properties documents of a database a dialog took offline or brought online follow it.
    databaseState: (connectionId, database, offline) => properties.databaseStateChanged(connectionId, database, offline),
    recheckSessions: (connectionId, database, tabs) => databaseHooks.recheckSessions(connectionId, database, [], tabs),
    databaseGone: gone => databaseGone(gone), tabNames: ids => queries.tabNames(ids),
    notify: message => notifications.notify({ severity: 'info', message, key: objectActionNoticeKey }),
    refreshStatus: connectionId => explorerStatus.refresh(connectionId)
  })
  const stopDialogMigration = targets.onCoalesced((from, to) => dialogs.coalesceTarget(from, to))
  const ssisCatalog = new CreateCatalogService({ api, connections, explorer, longRuns })
  const layoutHosts = new Set<LayoutCloseHost>()
  const layoutHost: LayoutCloseHost = {
    flushLayout: async () => { await Promise.allSettled([...layoutHosts].map(host => host.flushLayout())) },
    layoutCloseCancelled: () => { for (const host of [...layoutHosts]) host.layoutCloseCancelled() }
  }
  let shellFaulted = false
  const designers = new TableDesignerService({
    api, documents, files, connections, explorer, targetIdOf, notices: notifications,
    canPrompt: () => !shellFaulted,
    focus: id => focusLater(() => findInWindows(`[data-designer="${CSS.escape(id)}"] [data-designer-focus]`)?.focus())
  })
  // Focus goes to the document's current section in its list, else to its first button (Refresh), once its first read
  // has drawn them.
  const ssisFocusHost = (attribute: string): SsisFocusHost => ({
    root: id => findInWindows(`[${attribute}="${CSS.escape(id)}"]`), activeElement: () => windows.activeElement(), body: () => windows.activeDocument()?.body ?? document.body,
    focusHeld, yields: focusYields, input: () => windows.inputRevision, frame
  })
  const ssisFocus = ssisFocuser({ get: id => ssisProperties.get(id), subscribe: listener => ssisProperties.subscribe(listener) }, ssisFocusHost('data-ssis-document'))
  const ssisCatalogFocus = ssisFocuser({
    get: id => { const state = ssisCatalogProperties.get(id); return state && { loading: state.phase === 'loading' } }, subscribe: listener => ssisCatalogProperties.subscribe(listener)
  }, ssisFocusHost('data-ssis-catalog'))
  const ssisProperties = new SsisPropertiesService({
    api, documents, files, connections, targetIdOf,
    notify: toast => { notifications.notify(toast) },
    refreshExplorer: (connectionId, verb) => {
      const fingerprints = catalogFingerprints.filter(fp => verb === 'createFolder' ? fp.id === 'folders' : fp.id === 'environments' || fp.id === 'variables')
      ssisTree.reload(connectionId, fingerprints)
    },
    focus: id => ssisFocus.focus(id)
  })
  const ssisCatalogProperties = new CatalogPropertiesService({
    api, documents, files, connections, targetIdOf,
    notify: toast => { notifications.notify(toast) },
    refreshExplorer: connectionId => ssisTree.reload(connectionId, catalogFingerprints.filter(fp => fp.id === 'folders')),
    focusEditor: () => focusLater(() => documents.focusActive()),
    focus: id => ssisCatalogFocus.focus(id)
  })
  const properties = new DatabasePropertiesService({
    recheckSessions: (connectionId, database) => databaseHooks.recheckSessions(connectionId, database),
    api, documents, files, connections, explorer, targetIdOf, focusEditor: () => focusLater(() => documents.focusActive()), close: id => { void files.close(id) },
    // The current section's item in the list: one tab stop, from which the keys move through the sections.
    focus: id => focusLater(() => findInWindows(`[data-properties="${CSS.escape(id)}"] .document-nav-item[tabindex="0"]`)?.focus())
  })
  const tableProperties = new TablePropertiesService({
    api, documents, files, connections, targetIdOf, scriptingOptions, results,
    focusEditor: () => focusLater(() => documents.focusActive()),
    focus: id => focusLater(() => findInWindows(`[data-table-properties="${CSS.escape(id)}"] [role="tablist"][aria-label="Object sections"] [role="tab"][tabindex="0"]`)?.focus())
  })
  const newDatabase = new NewDatabaseService({
    api, documents, files, connections, explorer, longRuns, serverFiles, targetIdOf, focusEditor: () => focusLater(() => documents.focusActive()),
    // The database name, once the first read has drawn it; until then the document's first section in its list.
    focus: id => focusLater(() => {
      const root = findInWindows(`[data-new-database="${CSS.escape(id)}"]`)
      const name = root?.querySelector<HTMLElement>('[data-new-database-focus]:not(:disabled)')
      ;(name ?? root?.querySelector<HTMLElement>('.document-nav-item[tabindex="0"]'))?.focus()
    }),
    focusProblem: id => focusLater(() => focusNewDatabaseProblem(id))
  })
  // Before Restore Database, whose runs track their STATS progress in it.
  const actionProgress = new ActionProgressService(api)
  const restore = new RestoreService({
    api, documents, files, connections, longRuns, progress: actionProgress, explorer, transactions: queries,
    recheckSessions: (connectionId, database) => databaseHooks.recheckSessions(connectionId, database), targetIdOf, focusEditor: () => focusLater(() => documents.focusActive()),
    focus: id => focusLater(() => findInWindows(`[data-restore="${CSS.escape(id)}"] .document-nav-item[tabindex="0"]`)?.focus())
  })
  // A database Delete or Detach removed: its Properties documents turn orphan and a toast counts the query windows left on it
  // (D3 §8); a detached one's toast offers Copy paths for its files.
  const databaseGone = databaseGoneHandler({
    documents, properties, notify: toast => { notifications.notify(toast) },
    copy: text => { void api.writeClipboardText(text).then(result => { if (!result.ok) commands.reportWarning(result.error) }, onUnexpectedError) }
  })
  const activity = new ActivityMonitorService({
    api, documents, connections, live, targetIdOf, owner: id => documentOwner(id, documents, panes, editorGroups), settings: () => settings.getSnapshot().values,
    focus: id => focusLater(() => findInWindows(`[data-activity-monitor="${CSS.escape(id)}"] [data-activity-focus]`)?.focus()),
    // AG-16: a session's Agent job link opens the job's document at its History (created below; called only later).
    openJob: (connectionId, name) => { jobDocuments.openJob(connectionId, name, 'history') },
    // QOL-16: View Live Plan / View Cached Plan opens Showplan XML directly in Varia's Pixi Execution Plan tab.
    openPlan: (xml, title, connectionId, database) => {
      documents.openText({ name: title, text: xml, kind: 'sqlplan', connectionId, database })
      documents.focusActive()
    },
    notify: (kind, message) => {
      if (kind === 'error') commands.reportError(message)
      else if (kind === 'warning') commands.reportWarning(message)
      else notifications.notify({ severity: 'info', message })
    },
    toast: toast => { notifications.notify(toast) }
  })
  const ssisPlaces = new SsisPlacesService({ api })
  const ssisDbBridge = new SsisDbStudioBridge({ ssisStudio, workspace, api })
  const operations = new SsisOperationsService({
    api, documents, panes, groups: editorGroups, live, places: ssisPlaces, connections, settings, targetIdOf,
    notify: toast => { notifications.notify(toast) },
    focus: (id, options) => focusLater(() => focusOperations(id, options))
  })
  const ssisWatched = new SsisWatchedService({ launchCapacity, api, live, connections, operations, notify: toast => { notifications.notify(toast) } })
  const ssisExecute = new SsisExecutePackageService({
    dismissNotice: key => notifications.dismissByKey(key),
    launchCapacity, api, documents, files, connections, targetIdOf, targets, workspace,
    foreground: id => {
      const root = findInWindows(`[data-ssis-execute="${CSS.escape(id)}"]`)
      const doc = root?.ownerDocument
      return !!doc?.hasFocus() && (doc !== document || workspace.active === 'sql')
        && (doc.activeElement === doc.body || !!root?.contains(doc.activeElement))
    },
    notify: toast => { notifications.notify(toast) },
    onStarted: started => { ssisWatched.watch(started); ssisExplorer.refresh(started.connectionId) },
    onOpenMonitor: (connectionId, executionId, fromNotification) => {
      if (!workspace.switchTo('sql')) throw new Error('Switch to the SQL workspace to view this execution.')
      if (fromNotification) operations.openRunTab(connectionId, executionId)
      else operations.openLaunched(connectionId, executionId)
      documents.focusActive()
    },
    focus: id => focusLater(() => {
      const root = findInWindows(`[data-ssis-execute="${CSS.escape(id)}"]`)
      const focus = root?.querySelector<HTMLElement>('[data-launch-status]') ?? root?.querySelector<HTMLElement>('.ssis-exec-body')
      focus?.focus()
    })
  })
  const bigQueryPlans = new BigQueryPlanService(documents, {
    targetIdOf,
    api,
    revealDocument: id => editorGroups.revealDocument(id),
    unavailable: () => notifications.notify({ severity: 'info', message: 'No execution plan is available for this BigQuery job.' }),
    focus: (id, current) => focusLater(() => {
      if (!current()) return
      const root = findInWindows(`[data-bq-plan-tab="${CSS.escape(id)}"]`)
      const target = root?.querySelector<HTMLElement>('.bq-plan-canvas-host, .bq-plan-script-chooser button, .bq-plan-fallback-card')
        ?? root?.querySelector<HTMLElement>('.bq-plan-viewer')
      target?.focus()
    })
  })
  const liveBigQueryPlanConnections = new Set<string>(connections.liveBigQuery().map(c => c.id))
  const stopBigQueryPlanCacheSync = connections.subscribe(() => {
    const current = new Set(connections.liveBigQuery().map(c => c.id))
    for (const id of [...liveBigQueryPlanConnections]) {
      if (!current.has(id)) {
        liveBigQueryPlanConnections.delete(id)
        bigQueryPlans.disconnected(id)
      }
    }
    for (const id of current) liveBigQueryPlanConnections.add(id)
  })
  const bigQuerySaveTable = new SaveToTableService({ api, notifications, connections })
  const bigQueryTimeTravel = new TimeTravelService()
  const jobHistory = new JobHistoryService({
    output, notifications, results,
    api, documents, panes, groups: editorGroups, live, connections, settings, queries, targetIdOf,
    openPlan: params => { bigQueryPlans.open(params); documents.focusActive() },
    focus: id => focusLater(() => findInWindows(`[data-bq-jobs="${CSS.escape(id)}"] [role="grid"]`)?.focus())
  })
  // The SQL Server Agent job document (AG-6a): its first section's item in the list once loaded, or New Job's start panel.
  const jobDocuments = new JobDocumentService({
    api, starts, documents, files, connections, notices: notifications, live, targetIdOf,
    openQuery: (sql, name, connectionId, database) => { documents.newQuery(sql, name, connectionId, database) },
    focus: (id, part) => focusLater(() => { focusJobDocument(id, part) })
  })
  // The alert, operator, proxy and Credential documents and the operators grid: the first field of a new one, the grid's cell, otherwise the section list.
  const agentObjectFocus = (kind: AgentObjectKind) => (id: string) => focusLater(() => { focusAgentObject(kind, id) })
  const alertDocuments = new AlertOperatorDocumentService(alertSpec, { api, documents, files, connections, notices: notifications, targetIdOf, focus: agentObjectFocus('alert') })
  const operatorDocuments = new AlertOperatorDocumentService(operatorSpec, { api, documents, files, connections, notices: notifications, targetIdOf, focus: agentObjectFocus('operator') })
  const operatorsDocuments = new AlertOperatorDocumentService(operatorsSpec, { api, documents, files, connections, notices: notifications, targetIdOf, focus: agentObjectFocus('operators') })
  // The Schedules document (AG-6c): Manage Schedules, and New › Schedule… with a new schedule in its editor.
  const schedules = new SchedulesService({
    api, documents, connections, notices: notifications, targetIdOf, openJob: (connectionId, name) => { jobDocuments.openJob(connectionId, name) },
    focus: (id, target) => focusLater(() => { focusSchedules(id, target) })
  })
  const proxyDocuments = new ProxyDocumentService({ api, documents, files, connections, notices: notifications, targetIdOf, focus: agentObjectFocus('proxy') })
  const credentialDocuments = new CredentialDocumentService({ api, documents, files, connections, notices: notifications, targetIdOf, focus: agentObjectFocus('credential') })
  const suspendSnapshots = new SuspendSnapshotService(api, {
    onWarning: message => notifications.notify({ severity: 'warning', key: 'agent.suspendSnapshots.warning', message })
  })
  const deadlocks = new DeadlockService(documents, connections, api, notifications, targetIdOf, id => focusLater(() => {
    const root = findInWindows(`[data-deadlocks-document="${CSS.escape(id)}"]`)
    ;(root?.querySelector<HTMLElement>('[role="option"][tabindex="0"]') ?? root?.querySelector<HTMLElement>('button:not(:disabled)'))?.focus()
  }))
  const jobActivity = new JobActivityService({
    api, documents, panes, groups: editorGroups, live, connections, targetIdOf, explorer, longRuns, suspendSnapshots,
    starts,
    focus: id => focusLater(() => { focusJobActivity(id) }),
    jobChanged: (connectionId, id, name) => jobDocuments.jobChanged(connectionId, id, name),
    categoriesChanged: connectionId => categoriesChanged(explorer, jobCategories, connectionId)
  })
  const ssisCandidates = new SsisCandidateService({
    api, documents, panes, groups: editorGroups, connections, targetIdOf,
    notify: toast => { notifications.notify(toast) },
    focus: id => focusLater(() => findInWindows(`[data-ssis-candidate="${CSS.escape(id)}"] [role="grid"]`)?.focus())
  })
  const agentRuns = new AgentRunService({
    api, documents, connections, targetIdOf, live, panes, groups: editorGroups,
    focus: id => focusLater(() => { focusAgentRun(id) }),
    notify: toast => { notifications.notify(toast) },
    viewActivity: (connectionId, jobId, jobName) => jobActivity.viewRunActivity(connectionId, jobId, jobName)
  })
  const fleetJobActivity = new FleetJobActivityService({
    api, documents, panes, groups: editorGroups, live, connections, settings, suspendSnapshots, notifications,
    starts,
    focus: id => focusLater(() => { focusFleetJobs(id) })
  })
  const agentFixes = createAgentOverviewFixes({ jobActivity, jobDocuments, documents, dialogs, operatorsDocuments, schedules, explorer, commands: () => commands })
  const logViewer = new LogViewerService({
    api, documents, panes, groups: editorGroups, live, connections, notices: notifications, targetIdOf,
    focus: id => focusLater(() => { focusLogViewer(id) }),
    // A Recycle renames every Agent error log: Object Explorer's Error Logs folder of that server, if listed, reloads.
    recycled: connectionId => { const folder = explorer.folderNode(connectionId, { kind: 'agent' }, 'agentErrorLogs'); if (folder !== undefined) explorer.reconcile(folder) },
    // A SQL Server Recycle renames every SQL Server error log: Management › SQL Server Logs reloads if listed.
    serverRecycled: connectionId => { const folder = explorer.folderNode(connectionId, { kind: 'server' }, 'sqlServerLogs'); if (folder !== undefined) explorer.reconcile(folder) },
    // Removed last runs point at Agent's history limits: SQL Server Agent Properties on History, as the overview's fix opens it.
    agentProperties: connectionId => agentFixes.agentProperties(connectionId, 'history')
  })
  // SQL Server Agent's overview (AG-15): each check's fix runs through the surface that owns it; the overview itself writes nothing.
  const agentOverview = new AgentOverviewService({
    documents, panes, groups: editorGroups, live, connections, notices: notifications, targetIdOf,
    focus: id => focusLater(() => { focusAgentOverview(id) }),
    fixes: agentFixes
  })
  const objectSearch = new ObjectSearchService({
    api, documents, connections, settings, targetIdOf, events,
    starredProjects: connectionId => {
      const connection = connections.get(connectionId)
      const principal = connection?.authentication?.principal.provider === 'bigquery' ? connection.authentication.principal.principal : connection?.principalId
      return principal ? bigQueryStarred.starredFor(principal) : []
    },
    billedGate: (connectionId, estimate, signal) => bigQueryCost.beforeScript(connectionId, estimate, signal),
    focus: id => focusLater(() => findInWindows(`[data-object-search="${CSS.escape(id)}"] [data-object-search-focus]`)?.focus())
  })
  onBigQueryStarredLoaded = () => {
    for (const connection of connections.liveBigQuery()) objectSearch.syncBigQueryStarred(connection.id)
  }
  sqlLanguage.bindIndexState(objectSearch)
  sqlDiagnostics.bindIndexState(objectSearch)
  // BigQuery tabs' completion and hover, from the Search Objects index; the first lookup that finds none starts it as a search would.
  const indexCompletion = new IndexCompletionService(monaco, api, documents, connections, {
    wordBasedSuggestions,
    ensureIndex: id => objectSearch.ensureIndex(id),
    refreshScopes: (id, scopes) => objectSearch.refreshBigQueryScopes(id, scopes),
    refreshScopesOutcome: (id, scopes) => objectSearch.refreshBigQueryScopesOutcome(id, scopes),
    indexState: objectSearch,
    jitHydrateEnabled: () => settings.get('textEditor.googleSql.jitHydrate'),
    reportError: message => commands.reportError(message),
    sessionTempTables: id => bigQueryTabTempTables(id, documents, queries.getSnapshot(), connections, settings.get('queryExecution.bigQuery.queryMode')),
    starProject: async (connectionId, project) => {
      const connection = connections.get(connectionId)
      const principal = connection?.authentication?.principal.provider === 'bigquery' ? connection.authentication.principal.principal : connection?.principalId
      if (!connection || !principal) return false
      const result = await bigQueryStarred.setStarred(connectionId, principal, project, true)
      if (!result.ok) { commands.reportError(result.error); return false }
      objectSearch.refreshBigQuery(connectionId, { scope: { project } })
      return true
    }
  })
  const sqlQuickFixes = new SqlQuickFixService({
    monaco,
    queries,
    settings,
    api,
    documents,
    connections,
    indexState: objectSearch,
    notify: toast => { notifications.notify(toast) },
    refreshIntelliSense: documentId => commands.execute('edit.refreshIntelliSense', { tabId: documentId }, 'api'),
    refreshShortcut: () => keybindings.lookup('edit.refreshIntelliSense')?.text,
    rulerColumn: () => editorOptions.getSnapshot().rulerColumn,
    sqlFormatting
  })
  const bigQueryCostHygiene = new BigQueryCostHygieneService({
    api,
    queries,
    documents,
    connections,
    settings,
    monaco,
    indexState: objectSearch,
    confirmExpandStar: args => sqlQuickFixes.runExpandStarConfirm(args),
    notify: (message, severity = 'warning') => notifications.notify({ severity, key: 'bigquery.costHygiene.expandStar', message }),
    // Its Query Bar stays usable while its query waits at its own prompt: Show in editor and Expand SELECT * go to the prompt.
    holds: tabId => promptHoldsTab(promptWaits, tabId)
  })
  // explorer.index.changed: evictions un-record hydrate targets; attaches clear lookup caches & re-run cold SQL diagnostics; invalidations clear and rebuild.
  const bigQueryProperties = new BigQueryPropertiesService({
    api, documents, connections, results, scriptingOptions, targetIdOf,
    billedGate: (connectionId, estimate, signal) => bigQueryCost.beforeScript(connectionId, estimate, signal),
    focus: id => focusLater(() => {
      const root = findInWindows(`[data-bigquery-properties="${CSS.escape(id)}"]`)
      ;(root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? root?.querySelector<HTMLElement>('button'))?.focus()
    })
  })
  const objectDiff = new ObjectDiffService({
    api, documents, connections, quickInput, scriptingOptions, notifications,
    billedGate: (connectionId, estimate, signal) => bigQueryCost.beforeScript(connectionId, estimate, signal),
    focus: id => focusLater(() => {
      const root = findInWindows(`[data-object-diff="${CSS.escape(id)}"]`)
      root?.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
    }),
    focusQueryEditor: () => focusLater(() => documents.focusActive())
  })
  const queryStore = new QueryStoreService({
    documents, connections, targetIdOf, notifications, files,
    focus: id => focusLater(() => { focusQueryStorePage(id) })
  })
  const jobDiff = new JobDiffService({
    api, documents, connections, quickInput, notifications,
    onPromote: (sourceConnectionId, sourceJobName, destConnectionId, sourceModel, updateDestJobName) => {
      if (updateDestJobName) {
        jobDocuments.promoteUpdateJob(sourceConnectionId, sourceJobName, destConnectionId, updateDestJobName, sourceModel)
      } else {
        jobDocuments.promoteJob(sourceConnectionId, sourceJobName, destConnectionId, sourceModel)
      }
    },
    focus: id => focusLater(() => { focusJobDiff(id) })
  })
  const peekTabs = new PeekTabService({
    peek, documents, connections, targetIdOf, tableProperties, bigQueryProperties,
    focus: id => focusLater(() => findInWindows(`[data-peek-tab="${CSS.escape(id)}"] [role="tab"][aria-selected="true"]`)?.focus())
  })
  const inspector = new InspectorService({ api, platform })
  const editorPeek = new EditorPeekService({
    sqlLanguage, connections, scripting, peek, peekTabs, indexDefinition: indexCompletion,
    openIndexDefinition: indexDefinitionOpener({ api, documents, connections, opened: () => focusLater(() => documents.focusActive()) })
  })
  const hintBudget = bigQueryCost.hintBudget
  const runs: QueryRunEvidenceService = new QueryRunEvidenceService({
    parameterRevision: id => bigQueryParameters.parameterRevision(id),
    documents, connections, queries, results, settings, events, hintBudget,
    retainedPlans,
    hintOptions: id => ({ ...queryHints.runOptions(id), ...queryHints.runLinks(id) }),
    revealHistory: (entryId, current) => queryHistory.openRecorded(entryId, current),
    revealPlan: (id, current) => planHistory.openSnapshot(id, current),
    revealGrid: (tabId, entryKey, current) => revealRunGrid({ output, results, settings, documents, queries, editorGroups }, tabId, entryKey, current),
    openJob: (job, current) => jobHistory.openOwnJob(job, current),
    openJobPlan: (job, statement, current) => bigQueryPlans.openOwnPlan(job, statement, current)
  })
  const queryHints = new QueryHintController({
    parameters: bigQueryParameters,
    hygiene: bigQueryCostHygiene,
    execution: { api, sqlFormatting, parameters: bigQueryParameters, statementPreview: () => statementPreview },
    bigQueryCost, sqlQuickFixes,
    commands: () => commands, runs, notifications,
    describeOutput: new DescribeOutputService({
      api, documents, queries, connections, backend, sqlLanguage, objectSearch, settings, quickInput, notifications
    }, hintBudget),
    monaco, documents, connections, backend, sqlLanguage, objectSearch, settings, quickInput, editorPeek, editorGroups, panes, workspace, queries, events
  })
  queries.showGeneratedLine = data => { void queryHints.runReview.ask({ ...data, expanded: true, detail: 'Generated preview · line ' + data.line }) }
  costHints = queryHints
  const indexChanged = listenIndexChanged({ api, connections, completion: indexCompletion, sqlLanguage, sqlDiagnostics, sqlQuickFixes, bigQueryCostHygiene, queryHints, search: objectSearch })
  // A dependency is shown as Search Objects' Reveal shows a hit; a failed walk says why in the command banner.
  const dependencies = new DependenciesService({
    api, connections, explorer,
    reveal: (connectionId, hit) => { void objectSearch.reveal(explorer, connectionId, hit).then(outcome => { if (!outcome.ok && !outcome.cancelled) commands.reportError(outcome.message) }, onUnexpectedError) },
    peek: node => { peekTabs.open(node) }
  })
  const planHistory = new PlanHistoryService(documents, retainedPlans, planPreparation, id => focusLater(() => {
    if (workspace.active !== 'sql' || documents.getSnapshot().activeId !== id) return
    const root = findInWindows(`[data-plan-history="${CSS.escape(id)}"]`)
    root?.querySelector<HTMLElement>('select:not(:disabled), button:not(:disabled)')?.focus()
  }))
  const releaseNotes = new ReleaseNotesService(documents, () => updates.getSnapshot().currentVersion,
    id => focusLater(() => {
      const target = findInWindows(`[data-release-notes="${CSS.escape(id)}"] [data-release-version]`)
      if (!target) return
      const view = target.ownerDocument.defaultView
      if (view && windows.active() !== view) view.focus()
      target.focus()
    }))
  const help = new HelpService(documents, id => focusLater(() => {
    const root = findInWindows(`[data-help-document="${CSS.escape(id)}"]`)
    const target = root?.querySelector<HTMLElement>('[data-help-focus]') ?? root?.querySelector<HTMLElement>('button')
    if (!target || documents.getSnapshot().activeId !== id) return
    const view = target.ownerDocument.defaultView
    if (view && windows.active() !== view) view.focus()
    target.focus()
  }))
  const queryHistory = new QueryHistoryService({
    api, documents, connections, settings, notifications,
    // A query waiting at its own prompt: Insert at Caret goes to the prompt (the run sends the text it had).
    holds: tabId => promptHoldsTab(promptWaits, tabId),
    releaseReceipt: entryId => runs.releaseHistory(entryId),
    focus: id => focusLater(() => {
      const root = findInWindows(`[data-query-history="${CSS.escape(id)}"]`)
      const target = root?.querySelector<HTMLElement>('[data-query-history-search]') ?? root?.querySelector<HTMLElement>('input, button')
      if (!target || documents.getSnapshot().activeId !== id) return
      const view = target.ownerDocument.defaultView
      if (view && windows.active() !== view) view.focus()
      target.focus()
    })
  })
  queries.onQueryRecorded = (record, stored) => { void queryHistory.recordExecution(record, stored) }
  const searchDetails = new SearchDetailsService({ api, peek, connections, searches: objectSearch, scriptingOptions, billedGate: (connectionId, estimate, signal) => bigQueryCost.beforeScript(connectionId, estimate, signal) })
  const context = new ContextKeyService({
    platform,
    settings,
    documents,
    queries,
    connections,
    backend,
    editorOptions,
    output,
    workspace,
    ssisStudio: ssisStudio.context,
    ssisDocuments,
    ssisEditorGroups,
    ssisPanes,
    shell: shellOptions,
    quickInput: quickInput.visibility,
    explorer: explorer.context,
    results: results.context,
    resultSets: results.resultSets,
    resultsSteppable: results.steppable,
    resultsTurned: results.turned,
    resultsComparing: results.comparing,
    comparisonToggles: compare.toggles,
    scripting: scripting.running,
    bookmarks,
    inputMode,
    recentFiles,
    recovery,
    designer: designers.context,
    properties: properties.context,
    tableProperties: tableProperties.context,
    newDatabase: newDatabase.context,
    restore: restore.context,
    notifications,
    updates,
    activity: activity.context,
    ssis: operations.context,
    ssisExplorer,
    ssisPackageRunning: () => {
      const node = explorer.menuNode(explorer.getSnapshot().selected)
      const obj = node?.kind === 'ssisPackage' && node.ref.type === 'object' ? node.ref.object : undefined
      return !!(node && obj?.ssisFolder && obj.ssisProject && obj.name && ssisExplorer.runningExecutionId(node.connectionId, obj.ssisFolder, obj.ssisProject, obj.name) !== undefined)
    },
    jobHistory: jobHistory.context,
    tabCostPrompts: bigQueryCost.tabPrompts,
    editorGroups,
    startupReconnect: startup.scheduler,
    editors: () => documents.activeEditors()
  })
  const commands = new CommandService({
    state: (ws, documentId) => context.getState(ws, documentId),
    modalOpen,
    // Query Output commands for a query that waits behind its own prompt (safety, Run Mode or cost) go to the prompt, as its editor's do
    // (`promptHolds`): its output waits, inert, and opens nothing over the prompt.
    held: (id, args) => outputHeld({ documents, menuTargets }, id, args),
    workspace: () => windows.activeWorkspace()
  })
  const stopConnectionBindings = api.onConnectionBindingsChanged(update => { if (connections.bindingsChanged(update) && update.warning) commands.reportWarning(update.warning) })
  const menuTargets = new MenuTargetService({ editor: element => {
    const hit = element ? documents.editorContaining(element) : undefined
    const editor = hit?.editor ?? documents.boundEditor
    const tabId = hit?.tabId ?? documents.getSnapshot().activeId
    return editor && tabId ? {
      container: editor.getContainerDomNode(),
      tabId,
      focus: () => {
        if (hit) {
          if (hit.tabId !== documents.getSnapshot().activeId) documents.activate(hit.tabId)
          documents.setActivePane(hit.tabId, hit.pane)
        }
        editor.focus()
      }
    } : undefined
  } })
  // Menus label items with keys and the dispatcher routes keys to the menus; neither looks the other up before both exist.
  // Job categories (Filter by category ›): read once as a connection's Jobs folder first shows in the tree, and again as it is selected (when
  // stale), so its menu lists them when it opens: a menu is resolved as it opens and an open one is not resolved again.
  const jobCategories = new JobCategoriesService({ api })
  const followCategories = followJobCategories(explorer, connections, jobCategories)
  const windowGroupCommands: ReadonlySet<CommandId> = new Set(['editor.splitRight', 'editor.splitDown', 'editor.joinGroups'])
  const windowGroupArgs = (id: CommandId, ws: WorkspaceId | undefined, requireMainActive: boolean): CommandArgs | undefined => {
    if (!windowGroupCommands.has(id)) return undefined
    if (requireMainActive && windows.main && windows.active() !== windows.main) return undefined
    const tabId = (ws === 'ssis' ? ssisEditorGroups : editorGroups).mainShownDocument()
    return tabId ? { tabId } : undefined
  }
  const activateMainForCommand = (id: CommandId) => {
    const force = windowGroupCommands.has(id)
    editorGroups.activateMainWindow({ force })
    ssisEditorGroups.activateMainWindow({ force })
  }
  const menus = new MenuService({ platform, commands, context, mainWorkspace: () => windows.workspaceOf(windows.main), keybindings: { lookup: id => keybindings.lookup(id) }, theme, recentFiles, dynamic: { ...stepMenuProviders(jobDocuments), ...jobCategoryMenuProviders(jobCategories, explorer) }, settings: () => settings.getSnapshot().values, focus, modalOpen,
    focusBeside: ({ id, element }) => { if (element.ownerDocument === windows.activeDocument()) { editorGroups.focusDocument(id); ssisEditorGroups.focusDocument(id) } },
    keyActsOnTab: event => { const command = keybindings.commandFor(event); return !!command && actsOnTab(command) },
    findWidgetFocused: () => !!windows.activeElement()?.closest('.monaco-editor .find-widget'),
    menubarRect: id => document.getElementById('menubar-' + id)?.getBoundingClientRect(), targets: menuTargets, opens: operations.menuOpens, settled: target => target.kind === 'jobHistory' ? jobHistory.readMenuTarget(target) : operations.readMenuTarget(target), editorCaret: () => editorCaret(documents, monaco),
    modalContains: element => openModal()?.contains(element) ?? false, style: api.menuStyle, api,
    onMenubarOpen: id => { if (id !== 'window') { editorGroups.activateMainWindow(); ssisEditorGroups.activateMainWindow() } },
    onMenubarCommand: id => { if (!passiveMainChannelCommands.has(id)) activateMainForCommand(id) },
    menubarCommandArgs: (menu, id, ws) => menu === 'window' ? windowGroupArgs(id, ws, false) : undefined })
  const statementPreview = new StatementPreviewService({
    platform,
    api,
    documents,
    connections,
    settings,
    modalOpen,
    menuOpen: () => menus.ownsKeyboard(),
    quickInputOpen: () => context.getState().quickInputVisible,
    isSqlWorkspace: () => windows.activeWorkspace() === 'sql',
    queryBarHasFocus: () => context.getState().queryBarFocus,
    onPreviewChange: (tabId, resolved) => {
      if (resolved && resolved.found && !resolved.fallbackToBatch && resolved.effectiveSql.trim() && resolved.dialect === 'bigquery') {
        bigQueryCost.previewStatement(tabId, resolved.effectiveSql, resolved.lineMap, resolved.primaryRange?.startColumn, resolved.primaryRange?.startLine)
      } else {
        bigQueryCost.clearStatementPreview(tabId)
      }
    }
  })
  const keybindings = new KeybindingService({ platform, commands, context, modalOpen, menus,
    workspace: () => windows.activeWorkspace(),
    keyArgs: command => {
      if (!actsOnTab(command)) return undefined
      const groups = windows.activeWorkspace() === 'ssis' ? ssisEditorGroups : editorGroups
      const tabId = groups.focusedDocument()
      return tabId ? { tabId } : undefined
    }, // Peek's editor waits for a chord's second key after Ctrl+K as a query's does (folding works there; the bridge's chords do not).
    editorHasTextFocus: () => {
      const activeDoc = windows.activeDocument()
      const sameWindow = (editor: { getContainerDomNode?(): HTMLElement }) => {
        const containerDoc = editor.getContainerDomNode?.()?.ownerDocument
        return !activeDoc || !containerDoc || containerDoc === activeDoc
      }
      return documents.activeEditors().some(editor => editor.hasTextFocus() && sameWindow(editor))
        || (!!documents.boundEditor && documents.boundEditor.hasTextFocus() && sameWindow(documents.boundEditor))
        || ssisDocuments.scripts.hasEditorTextFocus(activeDoc)
        || peekEditorHasTextFocus(windows.activeElement())
    },
    editorContains: target => {
      if (!isNode(target)) return false
      const element = target.nodeType === 1 ? target as Element : target.parentElement
      return (!!element && !!documents.editorContaining(element))
        || documents.activeEditors().some(editor => editor.getContainerDomNode().contains(target))
        || !!documents.boundEditor?.getContainerDomNode().contains(target)
        || ssisDocuments.scripts.containsTarget(target)
    },
    browserSelectsAll: () => selectsOwnText(windows.activeElement()),
    surfaceSelectsAll: () => handlesSelectAll(windows.activeElement()),
    keyDown: event => {
      peek.keyDown(event.key, event.repeat); profilePeek.keyDown(event.key, event.repeat); inspector.keyDown(event.key, event.repeat)
      statementPreview.handleKeyDown(event)
      if (event.key !== 'Escape' || !(menus.ownsKeyboard() || modalOpen() || quickInput.visible || keybindings.capturing)) {
        queryHints.handleKeyDown(event, event.view ?? undefined)
      }
    },
    keyUp: event => {
      peek.keyUp(event.key); profilePeek.keyUp(event.key); inspector.keyUp(event.key)
      statementPreview.handleKeyUp(event)
      queryHints.handleKeyUp(event, event.view ?? undefined)
    },
    blur: owner => { peek.blur(); profilePeek.blur(); inspector.blur(); statementPreview.clear(); queryHints.blur(owner) } })
  const shortcutsBinding = userShortcuts.bind({ keybindings, gestures: gesturesFor(platform) })
  if (!shortcuts) void userShortcuts.load()
  const menuState = new MenuStatePublisher({ commands, context, mainWorkspace: () => windows.workspaceOf(windows.main), commandArgs: (id, ws) => windowGroupArgs(id, ws, true), send: state => api.setMenuState(state) })
  const databaseHooks = databaseRenameHooks({ documents, queries, connections, targets, properties, followers: [designers, tableProperties, objectSearch, queryStore, objectDiff, explorer] })
  const actions = new ObjectActionService({
    api, explorer, documents, queries, connections, jobDocuments, selectTopCount: () => settings.get('objectExplorer.selectTopRows'),
    report: { error: message => commands.reportError(message), warning: message => commands.reportWarning(message), clear: message => commands.clearError(message), notice: message => notifications.notify({ severity: 'info', message, key: objectActionNoticeKey }) },
    databases: databaseHooks,
    notify: notice => { notifications.notify(notice) }
  })
  const cleanup = events.subscribe(event => { if (event.type === 'documents.closed') queries.forget(event.tabId) })
  let disposed = false
  // Connects Show in Job History started end with the workbench.
  const lifetime = new AbortController()
  const reloadPins = (): ReloadPins | undefined => {
    if (!api.hotExit) return
    // Beforeunload refreshes this checkpoint even after main's confirmation. A new draft vetoes that reload.
    if (settings.pendingOptions) throw new Error('Options changed while reloading. Review your changes, then choose Reload Window again.')
    const restoreQueries = settings.get('environment.documents.hotExit')
    const ssisSnap = ssisStudio.getSnapshot()
    const hasOpenSsisWorkspaces = ssisSnap.workspaces.length > 0 || ssisSnap.workspace.kind !== 'none'
    return reloadSession(documents, id => connections.get(id)?.server, {
      restoreQueries,
      recoveryId: id => recovery.reloadId(id),
      groups: editorGroups,
      connectionTargets,
      explorerExpansion: () => explorer.savedExpansion(),
      assertConnectionsReady: () => connections.assertCheckpointReady(),
      ssisDocuments: {
        getSnapshot: () => ssisDocuments.getSnapshot(),
        scriptSessionIdOf: key => ssisDocuments.scripts.get(key)?.session.sessionId
      },
      ssisGroups: ssisEditorGroups,
      hasOpenSsisWorkspaces,
      ...(ssisSnap.workspace.solutionId ? { ssisActiveSolutionId: ssisSnap.workspace.solutionId } : {}),
      ...(restoreQueries ? { activeWorkspace: workspace.active, hasSsisWorkspace: hasOpenSsisWorkspaces } : {})
    })
  }
  const workbench: Workbench = {
    reloadPins,
    platform,
    monaco,
    events,
    commands,
    context,
    keybindings,
    gestures: gesturesFor(platform),
    menuState,
    menus,
    menuTargets,
    quickInput,
    documents,
    sqlLanguage,
    sqlDiagnostics,
    indexCompletion,
    sqlQuickFixes,
    bigQueryCost,
    bigQueryParameters,
    bigQueryCostHygiene,
    bigQuerySpend,
    costPrompts,
    costOptOut: optOut,
    multiExecutePrompts,
    safetyPrompts,
    safetyGuard,
    bigQueryStarred,
    explorerPins,
    connectionFolders,
    queries,
    connections,
    backend,
    resultClient,
    connectionTargets,
    connectionReady,
    startupReconnect: startup.scheduler,
    disconnectPrompts,
    disconnectCoordinator,
    resultVisibility,
    results,
    highlights,
    compare,
    derivedJobs,
    pivot,
    resultsSearch,
    resultMemory,
    indexMemory,
    live,
    queryPlans,
    retainedPlans,
    planHistory,
    planPreparation,
    ...gridStats ? { gridStats } : {},
    files,
    recentFiles,
    recovery,
    targets,
    editorOptions,
    shellOptions,
    bookmarks,
    statementPreview,
    queryHints,
    sqlFormatting,
    editorDialogs,
    unsavedReview,
    sampleDialog,
    editorStatus,
    editorSelections,
    inputMode,
    tabRename,
    serverDrop,
    editorGroups,
    ssisEditorGroups,
    panes,
    output,
    ssisPanes,
    workspace,
    ssisStudio,
    ssisDocuments,
    ssisDbBridge,
    explorer,
    explorerStatus,
    ssisTree,
    agentTree,
    databaseList,
    resultSelection,
    settings,
    shortcuts: userShortcuts,
    scripting,
    peek,
    peekTabs,
    bigQueryProperties,
    objectDiff,
    queryStore,
    inspector,
    profilePeek,
    editorPeek,
    actions,
    actionProgress,
    dialogs,
    serverFiles,
    ssisCatalog,
    longRuns,
    dependencies,
    designers,
    ssisProperties,
    ssisCatalogProperties,
    properties,
    tableProperties,
    newDatabase,
    restore,
    activity,
    deadlocks,
    operations,
    ssisPlaces,
    ssisExecute,
    ssisExplorer,
    ssisWatched,
    jobHistory,
    bigQueryPlans,
    bigQuerySaveTable,
    bigQueryTimeTravel,
    jobActivity,
    ssisCandidates,
    agentRuns,
    fleetJobActivity,
    suspendSnapshots,
    logViewer,
    agentOverview,
    agentJobs,
    starts,
    jobDocuments,
    jobDiff,
    alertDocuments,
    operatorDocuments,
    operatorsDocuments,
    schedules,
    proxyDocuments,
    credentialDocuments,
    objectSearch,
    searchDetails,
    theme,
    notifications,
    updates,
    releaseNotes,
    help,
    queryHistory,
    dialogWindows: true,
    attachLayoutHost: host => {
      layoutHosts.add(host)
      return { dispose: () => { layoutHosts.delete(host) } }
    },
    onShellFault: () => {
      shellFaulted = true
      designers.cancelPrompts()
      disconnectPrompts.cancelAll()
      costPrompts.dispose()
      multiExecutePrompts.dispose()
      safetyPrompts.dispose()
      unsavedReview.dispose()
      void recovery.flush()
    },
    attachWindow: (target, scope = 'sql', popoutKind) => {
      const attached = [windows.add(target, { workspace: scope, ...(popoutKind ? { popoutKind } : {}) }), keybindings.attach(target), menus.attach(target), blockPrimaryPaste(target, platform), guardNumberWheel(target), keepFocusOnChrome(target, () => focusDrawnIn(target, documents, editorGroups)), guardChildWindowModals(target), trackWindowFocus(target, target.document.documentElement), registerMonacoWindow(target), watchExternalChanges(target, files, () => settings.get('environment.documents.detectExternalChanges')), watchExternalChanges(target, ssisDocuments, () => settings.get('environment.documents.detectExternalChanges')), reducedMotion.watch(target)]
      return { dispose: () => attached.forEach(item => item.dispose()) }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      lifetime.abort()
      stopConnectionBindings()
      startup.dispose()
      connectionPruning.dispose()
      disconnectPrompts.dispose()
      // Before the documents close: a page that unloads leaves its AutoRecover copies to be offered.
      recovery.dispose()
      unsavedReview.dispose()
      reattachSubscriptions.forEach(unsubscribe => unsubscribe())
      failedAbortsSubscription?.()
      txnWarningSettingsSub()
      costPromptHomes()
      runPromptHomes()
      promptNotices.forEach(stop => stop())
      // Hiding the quick input first aborts its loads and ends any theme preview before the services they use go away.
      listeners.forEach(listener => listener.dispose()); menus.dispose(); quickInput.dispose(); menuState.dispose(); keybindings.dispose()
      contributions.forEach(contribution => contribution.dispose())
      cleanup.dispose()
      refreshDocuments()
      closeSuccessor.dispose()
      ssisCloseSuccessor.dispose()
      commands.dispose()
      context.dispose()
      files.dispose()
      recentFiles.dispose()
      unbindOutput()
      queryPlans.dispose()
      planHistory.dispose()
      retainedPlans.dispose()
      planReleases.dispose(); planGenerations.dispose(); planEvents.dispose(); planPreparation.dispose()
      stopBigQueryPlanCacheSync()
      queryHints.dispose()
      runs.dispose()
      queries.dispose()
      highlights.dispose()
      compare.dispose()
      pivot.dispose()
      resultsSearch.dispose()
      // Before the results: each tab's view and Table Properties release their Preview Rows there (the card's are released with it below, or by the results).
      peekTabs.dispose()
      tableProperties.dispose()
      bigQueryProperties.dispose()
      objectDiff.dispose()
      queryStore.dispose()
      inspector.dispose()
      results.dispose()
      resultMemory.dispose()
      indexMemory.dispose()
      actionProgress.dispose()
      // Before the live views: its documents' views and stops are cancelled while the service still runs them.
      // Before Search Objects and Peek, whose reads its details pane shares.
      searchDetails.dispose()
      indexChanged.dispose()
      objectSearch.dispose()
      operations.dispose()
      ssisPlaces.dispose()
      ssisDbBridge.dispose()
      ssisWatched.dispose()
      jobHistory.dispose()
      bigQueryPlans.dispose()
      ssisCandidates.dispose()
      agentRuns.dispose()
      jobActivity.dispose()
      fleetJobActivity.dispose()
      suspendSnapshots.dispose()
      logViewer.dispose()
      agentOverview.dispose()
      stopTargetMigration()
      stopDialogMigration()
      starts.dispose()
      agentJobs.dispose()
      jobDocuments.dispose()
      jobDiff.dispose()
      alertDocuments.dispose()
      operatorDocuments.dispose()
      operatorsDocuments.dispose()
      schedules.dispose()
      proxyDocuments.dispose()
      credentialDocuments.dispose()
      // Before the live views: each monitor disposes its own; then the client, while the port is still there.
      activity.dispose()
      deadlocks.dispose()
      // Before the client: its views cancel their subscriptions while the port is still there.
      ssisTree.dispose()
      ssisExplorer.dispose()
      explorerJobs.dispose()
      agentTree.dispose()
      explorerRuntime.dispose()
      explorerLongRuns.dispose()
      ssisLongRuns.dispose()
      explorerStatus.dispose()
      live.dispose()
      resultVisibility.dispose()
      resultClient.dispose()
      // Before the documents: its prompts resolve as Cancel and its requests are cancelled while their tabs still exist.
      designers.dispose()
      ssisFocus.dispose()
      ssisCatalogFocus.dispose()
      ssisProperties.dispose()
      ssisExecute.dispose()
      ssisCatalogProperties.dispose()
      properties.dispose()
      newDatabase.dispose()
      restore.dispose()
      sqlDiagnostics.dispose()
      bigQueryCost.dispose()
      bigQueryParamBlockSub.dispose()
      bigQueryParameters.dispose()
      bigQueryCostHygiene.dispose()
      bigQuerySpend.dispose()
      costPrompts.dispose()
      multiExecutePrompts.dispose()
      safetyGuard.dispose()
      safetyPrompts.dispose()
      sqlLanguage.dispose()
      indexCompletion.dispose()
      sqlQuickFixes.dispose()
      documents.dispose()
      backend.dispose()
      explorer.dispose()
      bigQueryStarred.dispose()
      explorerPins.dispose()
      connectionFolders.dispose()
      databaseList.dispose()
      scripting.dispose()
      actions.dispose()
      dialogs.dispose()
      serverFiles.dispose()
      ssisCatalog.dispose()
      dependencies.dispose()
      longRuns.dispose()
      connections.dispose()
      connectionTargets.dispose()
      editorOptions.dispose()
      shellOptions.dispose()
      bookmarks.dispose()
      statementPreview.dispose()
      sqlFormatting.dispose()
      editorDialogs.dispose()
      sampleDialog.dispose()
      editorStatus.dispose()
      editorSelections.dispose()
      inputMode.dispose()
      panes.dispose()
      ssisPanes.dispose()
      bigQuerySaveTable.dispose()
      mainWorkspaceBinding.dispose()
      ssisDocuments.dispose()
      ssisStudio.dispose()
      workspace.dispose()
      editorGroups.dispose()
      ssisEditorGroups.dispose()
      resultSelection.dispose()
      peek.dispose()
      profilePeek.dispose()
      settings.dispose()
      shortcutsBinding.dispose()
      userShortcuts.dispose()
      notifications.dispose()
      releaseNotes.dispose()
      help.dispose()
      queryHistory.dispose()
      updates.dispose()
      theme.dispose()
      events.dispose()
    }
  }
  const contributions = [
    workspaceContribution({ commands, workspace }),
    ssisStudioContribution({ commands, ssisStudio, ssisDocuments, quickInput }),
    queryContribution(workbench, api),
    filesContribution(workbench, api),
    editorContribution(workbench),
    editingContribution(workbench, monaco),
    languagesContribution(workbench),
    editContribution(workbench, api),
    windowContribution(workbench, api, reloadPins),
    windowCloseContribution(workbench, () => layoutHost),
    menusContribution(workbench),
    explorerContribution(workbench, api),
    outputContribution(workbench, api),
    messagesContribution(workbench),
    highlightsContribution(workbench),
    compareContribution(workbench),
    pivotContribution(workbench),
    transposeContribution(workbench),
    loadIntoMemoryContribution(workbench),
    loadSampleContribution(workbench),
    plansContribution(workbench, api),
    paletteContribution(workbench),
    themeContribution(workbench, api),
    backendContribution(workbench),
    helpContribution({
      commands, events, notifications,
      help: { open: withSqlWorkspace(workspace, guideId => help.open(guideId)) }
    }, api),
    updatesContribution({
      commands, notifications, updates,
      releaseNotes: { open: withSqlWorkspace(workspace, version => releaseNotes.open(version)) } as typeof releaseNotes
    }, api),
    scriptingContribution(workbench),
    actionsContribution(workbench),
    designerContribution(workbench),
    ssisContribution(workbench),
    activityContribution(workbench),
    queryStoreContribution(workbench),
    deadlocksContribution(workbench),
    agentContribution(workbench),
    jobCategoryContribution({ commands, documents, explorer, jobActivity, quickInput, categories: jobCategories }),
    followCategories,
    bigQueryJobsContribution(workbench),
    agentObjectsContribution(workbench),
    agentProxyContribution(workbench),
    searchContribution(workbench, api),
    queryHistoryContribution({
      commands,
      queryHistory: { open: withSqlWorkspace(workspace, () => queryHistory.open()) }
    }),
    settingsContribution(workbench),
    notificationsContribution(workbench),
    inspectorContribution(workbench)
  ]
  // Main hands over files from the command line and drops once the page subscribes to commands, so onFilesOpened comes
  // first; both stay subscribed for the workbench's lifetime so a React render fault never drops rendererReady or window.close.
  // Capture on window runs before Monaco's own listeners and React's handlers.
  const workspaceFocusListeners = observeWorkspaceFocusChanges(windows, workspace, commands, () => {
    const bar = menus.controller.view.menubar
    if (bar.open === 'query' || bar.focused === 'query') menus.close('command')
  })
  const hintPaletteCommands = new Set([
    'editor.inspectQueryHints', 'editor.showQueryHints', 'editor.previewQueryCte',
    'editor.traceQueryColumn', 'editor.inspectQueryTrace',
    'editor.nextQueryTrace', 'editor.previousQueryTrace', 'editor.returnQueryTrace', 'editor.clearQueryTrace'
  ])
  const firstFocus = startFocus(() => workspace.getSnapshot().active === 'ssis' ? { groups: ssisEditorGroups, panes: ssisPanes } : { groups: editorGroups, panes })
  const listeners = [
    firstFocus,
    workspaceFocusListeners,
    queryHints.trackMenus(menus),
    commands.onWillExecute(({ id, source }) => {
      if (source === 'palette' && !hintPaletteCommands.has(id)) queryHints.blur()
    }),
    bindMainChannel(api, { commands, files, documents, onMenuCommand: id => activateMainForCommand(id) }, () => shellFaulted),
    menuState.start(),
    keybindings.attach(window),
    menus.attach(window),
    // On Linux a middle-click would paste the PRIMARY selection outside the gated Paste role.
    blockPrimaryPaste(window, platform),
    guardNumberWheel(window),
    keepFocusOnChrome(window, () => focusDrawnIn(window, documents, editorGroups)),
    trackWindowFocus(window, document.documentElement),
    reducedMotion,
    watchExternalChanges(window, files, () => settings.getSnapshot().values['environment.documents.detectExternalChanges']),
    watchExternalChanges(window, ssisDocuments, () => settings.getSnapshot().values['environment.documents.detectExternalChanges'])
  ]
  // SettingsService.create started the load: services use the defaults until main's settings arrive. A warning about the
  // file, or a failed load, shows in the command banner, including one from before the workbench existed.
  settings.setReporter((message, kind) => kind === 'warning' ? commands.reportWarning(message) : commands.reportError(message))
  userShortcuts.setReporter((message, kind) => kind === 'warning' ? commands.reportWarning(message) : commands.reportError(message))
  inspector.setReporter((message, kind) => kind === 'warning' ? commands.reportWarning(message) : commands.reportError(message))
  void inspector.load()
  // The tabs the last close kept (hot exit), else the welcome query; what an earlier run or page left unsaved is offered
  // once the workbench is up.
  const welcome = () => { if (!disposed) documents.restorePassively(() => documents.create('SQLQuery1.sql', welcomeQueryText, 'master')) }
  // Show in Job History (docs/bigquery.md, Job History): a connected project opens at once; another connects the saved
  // connection that started its jobs, with no Connect dialog, and opens once connected; one without says why.
  const showJobsWithoutTab = (projects: NonNullable<JobsWithoutTabReview['show']>) => {
    for (const { project, jobs, profileId, unavailable } of projects) {
      try {
        if (jobHistory.show(project, jobs)) continue
        if (!profileId) { jobHistory.forget(project); notifications.notify({ severity: 'info', message: unavailable ?? `Connect to BigQuery project ${project} to see its jobs in Job History.` }); continue }
        void connectBigQueryProfile({ api, connections, targets, backend, documents, startupReconnect: startup.scheduler, signal: lifetime.signal }, profileId).then(result => {
          if (result.ok) return
          jobHistory.forget(project)
          if (!result.cancelled && !lifetime.signal.aborted) commands.reportError(`BigQuery project ${project} could not be connected for Job History: ${result.error}`)
        }, onUnexpectedError)
      } catch (error) { commands.reportError(error instanceof Error ? error.message : 'Job History could not open.') }
    }
  }
  if (api.hotExit) void restoreSession({
    api,
    documents,
    files,
    groups: editorGroups,
    connectionTargets,
    resumeRecovery: (tabId, id, state) => recovery.resumeSession(tabId, id, state),
    restoredJobs: (tabId, jobs) => queries.restoreJobs(tabId, jobs),
    restoreWorkspace: next => { if (next === 'ssis') workspace.switchTo('ssis') },
    restoreSsisSession: payload => restoreSsisSession(payload, {
      ssisStudio,
      ssisDocuments,
      ssisEditorGroups,
      discardToken: api.ssisStudio?.discardSessionRestore,
      notify: message => { notifications.notify({ severity: 'warning', key: 'ssis.sessionRestore.skipped', message }) },
      isSsisEnabled: () => workspace.ssisEnabled !== false,
      isDisposed: () => disposed
    }),
    otherwise: welcome
  })
    .then(opened => opened >= 0, () => false).then(restored => {
      connectionRestored()
      if (disposed) return
      firstFocus.begin()
      void recovery.start()
      // A session that could not be restored may still reopen its tabs (previous.json): their jobs are not asked about.
      if (restored) void queries.reviewJobsWithoutTab(api, showJobsWithoutTab, () => jobHistory.liveProjects())
    })
  else { welcome(); connectionRestored(); firstFocus.begin(); void recovery.start(); void queries.reviewJobsWithoutTab(api, showJobsWithoutTab, () => jobHistory.liveProjects()) }
  return workbench
}
