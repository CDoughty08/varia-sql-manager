import type { Platform } from './keybindings'
import { comparisons, parseWhen, referencedKeys, type ContextRecord } from './when'
import { actionContextKey, objectActions, objectActionSpecs, type ActionContextKey } from '../actions/catalog.ts'
import { folderIds, nodeKinds, nodeStatuses, serverEngines } from '../explorer/catalog.ts'
import { scriptAsTitleKeys, scriptVerbContextKey, scriptVerbs, scriptVerbSpecs, type ScriptVerbContextKey } from '../scripting/catalog.ts'
import { ssisVerbContextKey, ssisVerbs, ssisVerbSpecs, type SsisVerbContextKey } from '../ssis/catalog.ts'
import { providerIds } from '../providers.ts'
import { workspaceIds } from '../workspace.ts'

/**
 * `static` keys never change while the app runs, `state` keys come from service snapshots, `focus` keys from the
 * focused element, and `target` keys from the item a context menu opens for. Preconditions and toggled state may use
 * only static and state keys, so menus, the toolbar, and the palette agree on enablement wherever focus is; keybinding
 * `when` clauses may use static, state, and focus keys; context-menu placements may use static, state, and target keys.
 */
export type ContextKeyScope = 'static' | 'state' | 'focus' | 'target'
interface Declared { readonly scope: Exclude<ContextKeyScope, 'target'>; readonly description: string; readonly menu?: undefined }
/** A target key describes one kind of context-menu target, so it may appear only in that context menu's placements. */
interface DeclaredTarget { readonly scope: 'target'; readonly description: string; readonly menu: 'explorer.context' | 'explorer.tools' | 'output.context' | 'output.tools' | 'dockTab.context' | 'documentTab.context' | 'search.hit.context' | 'ssisExplorer.context' | 'ssisCanvas.context' }
export type ContextKeyDeclaration =
  | ({ readonly type: 'boolean' } & (Declared | DeclaredTarget))
  | ({ readonly type: 'enum'; readonly values: readonly string[] } & (Declared | DeclaredTarget))

const verbStates = ['', 'disabled', 'enabled'] as const
interface VerbKeyDeclaration { readonly type: 'enum'; readonly scope: 'state'; readonly values: typeof verbStates; readonly description: string }
/** One key per Script As verb, from `scriptMenuState` of the selection. */
const scriptVerbKeys = Object.fromEntries(scriptVerbs.map(verb => [scriptVerbContextKey(verb), {
  type: 'enum', scope: 'state', values: verbStates,
  description: `How the selected Object Explorer node offers Script as › ${scriptVerbSpecs[verb].name} To: 'enabled', 'disabled' (shown greyed), or '' (not offered). Keep it out of keybinding \`when\` clauses.`
}])) as { readonly [K in ScriptVerbContextKey]: VerbKeyDeclaration }
/** One key per object action (Select Top, Rename, Delete), from `actionMenuState` of the selection. */
const actionKeys = Object.fromEntries(objectActions.map(action => [actionContextKey(action), {
  type: 'enum', scope: 'state', values: verbStates,
  description: `How the selected Object Explorer node offers ${objectActionSpecs[action].title}: 'enabled', 'disabled' (shown greyed), or '' (not offered). Keep it out of keybinding \`when\` clauses.`
}])) as { readonly [K in ActionContextKey]: VerbKeyDeclaration }
/** One key per SSIS verb (Folder Properties, …), from `ssisVerbMenuState` of the selection. */
const ssisVerbKeys = Object.fromEntries(ssisVerbs.map(verb => [ssisVerbContextKey(verb), {
  type: 'enum', scope: 'state', values: verbStates,
  description: `How the selected Object Explorer node offers ${ssisVerbSpecs[verb].title}: 'enabled', 'disabled' (shown greyed), or '' (not offered). Keep it out of keybinding \`when\` clauses.`
}])) as { readonly [K in SsisVerbContextKey]: VerbKeyDeclaration }

export const contextKeys = {
  isMac: { type: 'boolean', scope: 'static', description: 'The app runs on macOS.' },
  isWindows: { type: 'boolean', scope: 'static', description: 'The app runs on Windows.' },
  isLinux: { type: 'boolean', scope: 'static', description: 'The app runs on Linux or another platform treated like it.' },
  editorFocus: { type: 'boolean', scope: 'focus', description: 'Focus is in the query editor, including its find widget.' },
  editorTextFocus: { type: 'boolean', scope: 'focus', description: "The query editor's text has focus." },
  inputFocus: { type: 'boolean', scope: 'focus', description: 'Focus is on an input, text area, select, or editable element other than the editor text. The find widget\'s inputs count.' },
  textInputFocus: { type: 'boolean', scope: 'focus', description: '`editorTextFocus || inputFocus || peekEditorFocus`: focus is where keys type or move a caret.' },
  activePanel: { type: 'enum', scope: 'focus', values: ['explorer', 'editor', 'output', ''], description: "The focused area is Object Explorer, the editor, query output including its popovers, or '' for none." },
  outputGridFocus: { type: 'boolean', scope: 'focus', description: "Focus is in a results grid (a query's, or a live view's with Query Output's menu), which copies its selected cells rather than text." },
  liveGridFocus: { type: 'boolean', scope: 'focus', description: "Focus is in a live view's grid (an Activity Monitor pane's, Integration Services Operations', BigQuery Job History's), with Query Output's menu or its owner's own." },
  messagesFocus: { type: 'boolean', scope: 'focus', description: "Focus is in a Messages view; activePanel is then 'output'." },
  resultsFocus: { type: 'boolean', scope: 'focus', description: "Focus is in Results or its overflow picker, outside the Messages strip." },
  searchHitsFocus: { type: 'boolean', scope: 'focus', description: "Focus is on a Search Objects result (the Search Objects tab's or Object Explorer's search), whose Copy copies the object's name." },
  planOutlineFocus: { type: 'boolean', scope: 'focus', description: "Focus is in an execution plan's operator outline, whose Copy copies the selected operator." },
  explorerFocus: { type: 'boolean', scope: 'focus', description: "Focus is in Object Explorer's tree (a row's inline rename box included), not its search box, toolbar or Peek card; activePanel is then 'explorer'." },
  explorerTypeAhead: { type: 'boolean', scope: 'focus', description: "Object Explorer's tree is collecting a type-ahead name, so Space types a space rather than peeking." },
  explorerServerFocus: { type: 'boolean', scope: 'focus', description: "Focus is on a connected top-level server row in Object Explorer's tree." },
  optionsDialogFocus: { type: 'boolean', scope: 'focus', description: 'Focus is in the Options dialog.' },
  designerFocus: { type: 'boolean', scope: 'focus', description: "Focus is in the active table designer; activePanel is then 'editor'." },
  queryBarFocus: { type: 'boolean', scope: 'focus', description: "Focus is in the active query's bar (Execute, Cancel and its server and database lists); activePanel is then 'editor'." },
  agentStepsFocus: { type: 'boolean', scope: 'focus', description: "Focus is in a SQL Server Agent job document's Steps section (its list or the selected step's fields, but not its command editor, whose Monaco keeps Alt+Up/Down)." },
  agentFlowFocus: { type: 'boolean', scope: 'focus', description: "Focus is on the graph of a SQL Server Agent job document's Steps › Flow view, where Enter edits the selected step and Delete deletes it." },
  ssisCanvasFocus: { type: 'boolean', scope: 'focus', description: 'Focus is on an SSIS Studio Control Flow or Event Handlers PixiJS canvas.' },
  ssisCanvasSurfaceFocus: { type: 'boolean', scope: 'focus', description: 'Focus is directly on an SSIS Studio PixiJS canvas surface (not on a toolbar button, tab, or form control inside the designer), where Enter edits and Arrow keys nudge selected nodes.' },
  activityMonitorFocus: { type: 'boolean', scope: 'focus', description: "Focus is in the active Activity Monitor; activePanel is then 'editor'." },
  documentTabFocus: { type: 'boolean', scope: 'focus', description: "Focus is on a document tab in the strip, or in its rename box; activePanel is then 'editor'." },
  peekFocus: { type: 'boolean', scope: 'focus', description: "Focus is in Object Explorer's Peek card, which floats outside every pane (activePanel is then '')." },
  peekTabFocus: { type: 'boolean', scope: 'focus', description: "Focus is in the active Peek tab; activePanel is then 'editor'." },
  peekEditorFocus: { type: 'boolean', scope: 'focus', description: "Focus is in Peek's read-only definition editor (a card's or a Peek tab's), its find widget included. It is not the query editor: editorFocus and editorTextFocus stay false, so query commands (Execute, Parse and the rest) leave it alone." },
  objectInspectorFocus: { type: 'boolean', scope: 'focus', description: 'Focus is inside a unified object inspector (Peek card, Peek tab or Properties document), so Ctrl+1 to Ctrl+9 (⌘1 to ⌘9 on macOS) jump between its sections.' },
  quickInputVisible: { type: 'boolean', scope: 'state', description: 'The command palette or a picker is open.' },
  activeWorkspace: { type: 'enum', scope: 'state', values: [...workspaceIds], description: "The active workspace in the main window: 'sql' for SQL Workbench or 'ssis' for SSIS Studio." },
  ssisStudioEnabled: { type: 'boolean', scope: 'state', description: 'SSIS Studio is enabled in Tools › Options (ssisStudio.enabled).' },
  ssisSolutionOpen: { type: 'boolean', scope: 'state', description: 'An SSIS solution, project, or standalone package is open in SSIS Studio.' },
  ssisPackageShown: { type: 'boolean', scope: 'state', description: 'The SSIS Studio command targets a package designer with a canvas.' },
  ssisActivePackageRunning: { type: 'boolean', scope: 'state', description: 'The targeted package designer has a run in progress, including launch and pause.' },
  ssisWorkspaceTrusted: { type: 'boolean', scope: 'state', description: 'The open SSIS Studio workspace root is trusted (not in Restricted Mode).' },
  backendStatus: { type: 'enum', scope: 'state', values: ['starting', 'ready', 'unresponsive', 'restarting', 'failed', 'stopped', ''], description: "The SQL backend's state; '' before the workbench has heard from main." },
  backendReady: { type: 'boolean', scope: 'state', description: "`backendStatus == 'ready'`." },
  hasActiveDocument: { type: 'boolean', scope: 'state', description: 'A query is open.' },
  activeDocumentProvider: {
    type: 'enum', scope: 'state', values: ['', ...providerIds],
    description: "The engine of the active document (`src/shared/providers.ts`): 'sqlserver' or 'bigquery', or '' with no document open. A command's `providers` is checked against it, except an Object Explorer command's, one run on an Object Explorer node or search result, and one that finds its own object (`commandProviderKey`)."
  },
  activeDocumentIsText: { type: 'boolean', scope: 'state', description: 'The active document has text in the editor: a query or a value opened from the results, not a table designer, Database Properties, SSIS properties or an Activity Monitor.' },
  activeDocumentIsDesigner: { type: 'boolean', scope: 'state', description: 'The active document is a table designer.' },
  activeDocumentIsSsisCatalog: { type: 'boolean', scope: 'state', description: 'The active document is Catalog Properties (SSISDB › Properties).' },
  activeDocumentIsSsis: { type: 'boolean', scope: 'state', description: 'The active document is the properties of an SSIS Catalog folder, project, package or environment.' },
  activeDocumentIsSsisExecute: { type: 'boolean', scope: 'state', description: 'The active document is Execute Package for an SSIS Catalog package.' },
  ssisPackageRunning: { type: 'boolean', scope: 'state', description: 'The selected SSIS Catalog package in Object Explorer currently has a running or pending execution.' },
  activeDocumentIsSsisOperations: { type: 'boolean', scope: 'state', description: "The active document is Integration Services: the catalog's operations, a package's runs or a run's page." },
  ssisPlace: { type: 'enum', scope: 'state', values: ['list', 'package', 'execution', 'compare', ''], description: 'What the active Integration Services document shows: list, package, execution or compare (empty outside it).' },
  ssisCanGoBack: { type: 'boolean', scope: 'state', description: 'The active Integration Services document has a place to go Back to.' },
  ssisCanGoForward: { type: 'boolean', scope: 'state', description: 'The active Integration Services document has a place to go Forward to.' },
  activeDocumentIsJobActivity: { type: 'boolean', scope: 'state', description: "The active document is SQL Server Agent's Job Activity Monitor." },
  activeDocumentIsFleetJobActivity: { type: 'boolean', scope: 'state', description: "The active document is SQL Server Agent's Fleet Job Activity Monitor." },
  activeDocumentIsAgentJob: { type: 'boolean', scope: 'state', description: 'The active document is a SQL Server Agent job (Job Properties, or New Job).' },
  activeDocumentIsAgentAlert: { type: 'boolean', scope: 'state', description: 'The active document is a SQL Server Agent alert (Alert Properties, or New Alert).' },
  activeDocumentIsAgentOperator: { type: 'boolean', scope: 'state', description: 'The active document is a SQL Server Agent operator (Operator Properties, or New Operator).' },
  activeDocumentIsAgentOperators: { type: 'boolean', scope: 'state', description: "The active document is SQL Server Agent's Operators and notifications grid." },
  activeDocumentIsAgentProxy: { type: 'boolean', scope: 'state', description: 'The active document is a SQL Server Agent proxy (Proxy Account Properties, or New Proxy).' },
  activeDocumentIsCredential: { type: 'boolean', scope: 'state', description: 'The active document is a credential (Credential Properties, or New Credential).' },
  activeDocumentIsLogViewer: { type: 'boolean', scope: 'state', description: "The active document is SQL Server Agent's Log File Viewer (job history)." },
  activeDocumentIsJobHistory: { type: 'boolean', scope: 'state', description: 'The active document is BigQuery Job History.' },
  jobHistoryPaused: { type: 'boolean', scope: 'state', description: 'The active Job History document is paused (Pause): it reads nothing until resumed.' },
  jobHistoryRefreshable: { type: 'boolean', scope: 'state', description: 'The active Job History document reads its jobs, or stopped on a failure that Refresh may get past.' },
  jobHistoryPausable: { type: 'boolean', scope: 'state', description: 'The active Job History document has not stopped, so Pause applies.' },
  jobHistoryJobSelected: { type: 'boolean', scope: 'state', description: 'A job is selected in the active Job History document and its connection is live.' },
  jobHistoryCanOpenResults: { type: 'boolean', scope: 'state', description: "The job selected in Job History is a finished query job of the connection's principal (Open Results)." },
  jobHistoryCanReattach: { type: 'boolean', scope: 'state', description: "The job selected in Job History is a running or pending top-level query job of the connection's principal (Re-attach)." },
  jobHistoryCanViewPlan: { type: 'boolean', scope: 'state', description: 'The job selected in Job History is a completed query or script job whose execution plan can be inspected (View Query Plan).' },
  jobHistoryCanOpenSql: { type: 'boolean', scope: 'state', description: 'The job selected in Job History is a query job whose SQL BigQuery shows (Open SQL in New Tab).' },
  jobHistoryCanRerun: { type: 'boolean', scope: 'state', description: 'The job selected in Job History is a top-level query job whose SQL BigQuery shows (Re-run).' },
  jobHistoryCanCancel: { type: 'boolean', scope: 'state', description: 'The job selected in Job History is running or pending, no cancel of it is on its way, and BigQuery has not refused cancelling other users\' jobs on this connection.' },
  activeDocumentIsAgentSchedules: { type: 'boolean', scope: 'state', description: "The active document is SQL Server Agent's Schedules document (Manage Schedules)." },
  activeDocumentIsAgentOverview: { type: 'boolean', scope: 'state', description: "The active document is SQL Server Agent's overview and health checks (Agent Overview)." },
  ssisOperationStoppable: { type: 'boolean', scope: 'state', description: 'The operation selected in the active Integration Services Operations document is an execution or validation that is running or pending, and no stop of it is on its way.' },
  ssisOperationsPaused: { type: 'boolean', scope: 'state', description: 'The active Integration Services Operations document is paused (Pause): it reads nothing until resumed.' },
  ssisOperationsRefreshable: { type: 'boolean', scope: 'state', description: 'The active Integration Services Operations document reads the catalog, or stopped on a failure that Refresh may get past (not a missing catalog).' },
  ssisOperationsPausable: { type: 'boolean', scope: 'state', description: 'The active Integration Services Operations document has not stopped, so Pause applies.' },
  designerEditable: { type: 'boolean', scope: 'state', description: "The active table designer has loaded and is not saving or saved." },
  designerSaving: { type: 'boolean', scope: 'state', description: 'A table designer is saving its table (Stop cancels it).' },
  designerRowSelected: { type: 'boolean', scope: 'state', description: 'The active table designer has a column selected.' },
  designerPrimaryKeyRemovable: { type: 'boolean', scope: 'state', description: "Every column selected in the active table designer is a primary key column, so Remove Primary Key replaces Set Primary Key." },
  activeDocumentIsProperties: { type: 'boolean', scope: 'state', description: 'The active document is Database Properties.' },
  activeDocumentIsTableProperties: { type: 'boolean', scope: 'state', description: 'The active document is Table Properties.' },
  propertiesChanged: { type: 'boolean', scope: 'state', description: 'The active Database Properties or Table Properties document has changes that are not applied yet.' },
  propertiesApplicable: { type: 'boolean', scope: 'state', description: 'The active Database Properties or Table Properties document can apply its changes now: it has loaded and has changes, nothing runs in it, it does not need reading again, and its server is connected.' },
  propertiesApplying: { type: 'boolean', scope: 'state', description: 'The active Database Properties or Table Properties document is applying its changes (Stop cancels them in SQL Server).' },
  propertiesRefreshable: { type: 'boolean', scope: 'state', description: 'The active Database Properties or Table Properties document can read the database or table again: its server is connected, nothing runs in it, and it has no changes that are not applied.' },
  activeDocumentIsNewDatabase: { type: 'boolean', scope: 'state', description: 'The active document is New Database.' },
  newDatabaseCreatable: { type: 'boolean', scope: 'state', description: 'The active New Database document can create its database now: it has read the server, nothing runs in it, and its server is connected.' },
  newDatabaseCreating: { type: 'boolean', scope: 'state', description: 'The active New Database document is creating its database (Stop cancels it in SQL Server).' },
  activeDocumentIsRestore: { type: 'boolean', scope: 'state', description: 'The active document is Restore Database.' },
  restoreRunnable: { type: 'boolean', scope: 'state', description: 'The active Restore Database document can restore now: it has read the backups, its choices form a restore, nothing runs in it, and its server is connected.' },
  restoreRunning: { type: 'boolean', scope: 'state', description: 'The active Restore Database document is restoring (Stop cancels the running statement in SQL Server).' },
  restoreRefreshable: { type: 'boolean', scope: 'state', description: 'The active Restore Database document can read the server and the backups again: nothing runs in it and its server is connected.' },
  activeDocumentIsActivityMonitor: { type: 'boolean', scope: 'state', description: 'The active document is an Activity Monitor.' },
  activeDocumentIsQueryStore: { type: 'boolean', scope: 'state', description: 'The active document is a Query Store Dashboard.' },
  activeDocumentIsPeek: { type: 'boolean', scope: 'state', description: 'The active document is a Peek tab.' },
  activityPaused: { type: 'boolean', scope: 'state', description: 'The active Activity Monitor is paused: it runs no SQL until Resume.' },
  activitySplit: { type: 'boolean', scope: 'state', description: 'The active Activity Monitor shows two panes (Split View).' },
  activeDocumentIsQuery: { type: 'boolean', scope: 'state', description: 'The active document is a query, not an XML, JSON, or execution plan value opened from the results.' },
  activeDocumentIsMultiServer: { type: 'boolean', scope: 'state', description: 'The active document targets two or more servers (Same-Engine Multi-Server or Cross-Engine SELECT).' },
  activeDocumentCrossFile: { type: 'boolean', scope: 'state', description: 'The active document is a Cross-Engine SELECT tab in single-file view, where Transact-SQL and GoogleSQL share one editor.' },
  multipleDocuments: { type: 'boolean', scope: 'state', description: 'Two or more queries are open.' },
  multipleEditorGroups: { type: 'boolean', scope: 'state', description: 'The query editor shows two or more editor groups (split or across OS query windows).' },
  activeDocumentPopout: { type: 'boolean', scope: 'state', description: 'The active document is in a separate OS query window (Move Editor into New Window).' },
  documentBusy: { type: 'boolean', scope: 'state', description: 'A document task is in progress: opening, saving, or closing a query, or changing its connection.' },
  hasConnection: { type: 'boolean', scope: 'state', description: 'At least one server is connected (lost connections do not count).' },
  activeDocumentConnected: { type: 'boolean', scope: 'state', description: "The active query's server is connected and its connection was not lost." },
  hasLostConnection: { type: 'boolean', scope: 'state', description: 'A remembered server is disconnected or was lost and has not been reconnected or removed.' },
  hasReconnectableConnection: { type: 'boolean', scope: 'state', description: 'At least one disconnected or lost server in Object Explorer keeps resume intent and can reconnect without prompts.' },
  activeConnectionLost: { type: 'boolean', scope: 'state', description: "The active query's remembered server is disconnected or was lost." },
  queryRunning: { type: 'boolean', scope: 'state', description: 'The active query is running.' },
  queryCanceling: { type: 'boolean', scope: 'state', description: 'The active query was asked to stop and has not stopped yet.' },
  activeTabHasOpenTransaction: { type: 'boolean', scope: 'state', description: 'The active idle query tab reports an open, uncommittable, or unknown transaction.' },
  activeTabReadOnlyLocked: { type: 'boolean', scope: 'state', description: 'The active query tab has Read-Only Lock enabled.' },
  activeTabCostPrompt: { type: 'enum', scope: 'state', values: ['', 'off', 'asks', 'skipped'], description: "How the active BigQuery query tab's cost-threshold prompt stands: 'asks', 'skipped' (Don't ask again in this tab), 'off' (turned off in Tools › Options or for every connection the tab runs on), or '' (not a connected BigQuery tab)." },
  includeActualPlan: { type: 'boolean', scope: 'state', description: 'The active query will capture actual execution plans.' },
  includeLivePlan: { type: 'boolean', scope: 'state', description: 'The active query will show live execution plans.' },
  includeClientStatistics: { type: 'boolean', scope: 'state', description: 'The active query will collect client statistics.' },
  hasResults: { type: 'boolean', scope: 'state', description: 'The active query has results (result sets or captured execution plans), and they were not closed (Close Results) or lost with a run the SQL backend stopped.' },
  hasResultSets: { type: 'boolean', scope: 'state', description: 'The active query has a result set a grid shows (rows, a Pivot, a plan set or a comparison), not closed or lost with a run the SQL backend stopped. Captured execution plans alone do not count.' },
  multipleResults: { type: 'boolean', scope: 'state', description: 'The active query has two or more results or comparisons to step through (Results takes the browser tab keys only then).' },
  anyDocumentConnected: { type: 'boolean', scope: 'state', description: "Some open query's server is connected." },
  hasExecutionPlan: { type: 'boolean', scope: 'state', description: 'The active query has an Execution plan view, including a pending estimate.' },
  hasClientStatistics: { type: 'boolean', scope: 'state', description: 'The active query has at least one completed, partial or unavailable Client Statistics sample.' },
  outputPaneVisible: { type: 'boolean', scope: 'state', description: 'Output is shown in the active query, even when its document is off screen.' },
  panelTabsVisible: { type: 'boolean', scope: 'state', description: 'Window › Panel Tabs is on: a panel alone in its dock group shows its tab.' },
  ssisSolutionExplorerVisible: { type: 'boolean', scope: 'state', description: 'SSIS Studio Solution Explorer pane is currently visible.' },
  ssisVariablesVisible: { type: 'boolean', scope: 'state', description: 'SSIS Studio Variables pane is currently visible.' },
  ssisSearchVisible: { type: 'boolean', scope: 'state', description: 'SSIS Studio Find in Solution pane is currently visible.' },
  ssisPropertiesVisible: { type: 'boolean', scope: 'state', description: 'SSIS Studio Properties pane is currently visible.' },
  ssisColumnLineageVisible: { type: 'boolean', scope: 'state', description: 'SSIS Studio Column Lineage pane is currently visible.' },
  editorWordWrap: { type: 'boolean', scope: 'state', description: 'Word wrap is on in the query editor.' },
  editorWhitespace: { type: 'boolean', scope: 'state', description: 'View White Space is on in the query editor.' },
  editorLineNumbers: { type: 'boolean', scope: 'state', description: 'Line numbers show in the query editor.' },
  resultsWhitespaceSpaces: { type: 'boolean', scope: 'state', description: 'The results grid marks spaces and tabs (Show Spaces and Tabs in Results).' },
  resultsWhitespaceAll: { type: 'boolean', scope: 'state', description: 'The results grid marks every white space character, line breaks included (Show All White Space in Results).' },
  resultsSortTextChars: { type: 'boolean', scope: 'state', description: 'Sorted results grids order text columns by their length in characters (Sort Text by Length in Characters).' },
  resultsSortTextBytes: { type: 'boolean', scope: 'state', description: 'Sorted results grids order text and binary columns by their length in bytes (Sort Text by Length in Bytes).' },
  resultsCellPreview: { type: 'boolean', scope: 'state', description: 'The cell preview panel shows beside the results (Cell Preview Panel).' },
  resultsCellPreviewLeft: { type: 'boolean', scope: 'state', description: 'The cell preview docks on the left of the results (Cell Preview: Dock on Left).' },
  resultsColumnProfile: { type: 'boolean', scope: 'state', description: 'The column profile panel shows beside the results (Column Profile).' },
  resultsProfileLeft: { type: 'boolean', scope: 'state', description: 'The column profile docks on the left of the results (Column Profile: Dock on Left).' },
  resultsProfileSelectedOnly: { type: 'boolean', scope: 'state', description: 'The column profile lists only the selected columns (Column Profile: Selected Columns Only).' },
  resultsGridTransposed: { type: 'boolean', scope: 'state', description: "The results grid that last had the focus in the active query is drawn transposed (Transpose Results); in a results grid's own menu, that grid is." },
  resultsTabs: { type: 'boolean', scope: 'state', description: 'Results show as tabs, one at a time, rather than stacked (Results as Tabs).' },
  resultsRowSize: { type: 'boolean', scope: 'state', description: 'A bar behind each row number shows the row\'s size (Row Size).' },
  hasBookmarks: { type: 'boolean', scope: 'state', description: 'An open document has a bookmark.' },
  activeDocumentHasBookmarks: { type: 'boolean', scope: 'state', description: 'The active document has a bookmark.' },
  anyDocumentDirty: { type: 'boolean', scope: 'state', description: 'Some open document has unsaved changes.' },
  editorOvertype: { type: 'boolean', scope: 'state', description: 'The editor is in overtype mode (OVR): typing replaces the character after the caret.' },
  hasRecentFiles: { type: 'boolean', scope: 'state', description: 'File › Recent Files lists at least one file.' },
  hasRecoveryFiles: { type: 'boolean', scope: 'state', description: 'AutoRecover kept documents that an earlier run or an earlier workbench did not save, and they were neither recovered nor discarded.' },
  updateBusy: { type: 'boolean', scope: 'state', description: 'An update check or download is running, or a downloaded release is being unpacked.' },
  updateAvailable: { type: 'boolean', scope: 'state', description: 'A newer release that this copy can install waits for Help › Download Update (Automatically download updates is off).' },
  updateReady: { type: 'boolean', scope: 'state', description: 'A newer release was downloaded and verified: Help › Restart to Update installs it.' },
  explorerHasSelection: { type: 'boolean', scope: 'state', description: 'A node is selected in Object Explorer (a loading, error, or progress row is not a node).' },
  explorerSelectionProvider: {
    type: 'enum', scope: 'state', values: ['', ...providerIds],
    description: "The engine of the server the selected Object Explorer node is on: 'sqlserver' or 'bigquery', or '' with no selection. The `providers` of an Object Explorer command, and of any command run on an Object Explorer node or a search result (whose arguments stand the object's engine in), is checked against it (`commandProviderKey`). Keep it out of keybinding `when` clauses."
  },
  explorerSelectionKind: {
    type: 'enum', scope: 'state', values: ['', 'folder', ...nodeKinds],
    description: "The kind of the selected Object Explorer node: 'folder', an object kind from `src/shared/explorer/catalog.ts`, or '' for none. Keep it out of keybinding `when` clauses."
  },
  explorerSelectionFolder: {
    type: 'enum', scope: 'state', values: ['', ...folderIds],
    description: "The selected Object Explorer folder's id from `src/shared/explorer/catalog.ts`, or '' when the selection is not a folder. Keep it out of keybinding `when` clauses."
  },
  explorerSelectionFilterable: { type: 'boolean', scope: 'state', description: 'The selected Object Explorer node is a folder that Filter Settings can filter.' },
  explorerSelectionFiltered: { type: 'boolean', scope: 'state', description: 'The selected Object Explorer folder has a filter.' },
  explorerSelectionInsertable: { type: 'boolean', scope: 'state', description: 'The selected Object Explorer node has a name to copy: a server, an object, or a fully loaded Columns folder.' },
  explorerSelectionStatus: {
    type: 'enum', scope: 'state', values: ['', ...nodeStatuses],
    description: "The selected Object Explorer node's status badge from `src/shared/explorer/catalog.ts` ('disabled' for a disabled login, 'unavailable' for an offline database), or '' for none. Keep it out of keybinding `when` clauses."
  },
  explorerSelectionServerEngine: {
    type: 'enum', scope: 'state', values: ['', ...serverEngines],
    description: "The kind of server the selected Object Explorer node is on: 'box' (SQL Server), 'managedInstance' or 'cloud' (Azure SQL Database and the other cloud editions), or '' with no selection. Keep it out of keybinding `when` clauses."
  },
  explorerSelectionServerLinux: { type: 'boolean', scope: 'state', description: 'The selected Object Explorer node is on SQL Server on Linux.' },
  explorerScriptTitle: {
    type: 'enum', scope: 'state', values: ['', ...scriptAsTitleKeys],
    description: "The selected Object Explorer node's Script submenu title key from `src/shared/scripting/catalog.ts` ('table' shows Script Table as), or '' when it has none. Keep it out of keybinding `when` clauses."
  },
  ...scriptVerbKeys,
  explorerSelectionModifiable: { type: 'boolean', scope: 'state', description: 'The selected Object Explorer node offers Modify: a T-SQL stored procedure, function, or trigger.' },
  explorerSelectionPeekable: { type: 'boolean', scope: 'state', description: 'The selected Object Explorer node is of a kind Peek describes (`peekKinds` in `src/shared/explorer/peek.ts` or `bigQueryPropertyKinds` in `src/shared/bigquery/objects.ts`).' },
  explorerSelectionDependencies: { type: 'boolean', scope: 'state', description: 'The selected Object Explorer node offers View Dependencies (`dependencyKinds` in `src/shared/explorer/dependencies.ts`).' },
  ...actionKeys,
  ...ssisVerbKeys,
  explorerLoading: { type: 'boolean', scope: 'state', description: 'Object Explorer is loading or waiting to load nodes.' },
  explorerGroupBySchema: { type: 'boolean', scope: 'state', description: "Object Explorer groups each database's objects by schema (Group by Schema)." },
  explorerGroupConnectionsByFolder: { type: 'boolean', scope: 'state', description: 'Object Explorer groups server roots under their Connection Folders (Group Connections by Folder).' },
  scriptingRunning: { type: 'boolean', scope: 'state', description: 'A Script As request is running.' },
  hasNotifications: { type: 'boolean', scope: 'state', description: 'A notification toast is showing or waiting to show.' },
  explorerNode: {
    type: 'enum', scope: 'target', menu: 'explorer.context', values: ['background', 'folder', ...nodeKinds, ''],
    description: "The kind of Object Explorer node the menu is for: 'folder', an object kind from `src/shared/explorer/catalog.ts`, or 'background' for the empty area below the servers."
  },
  explorerServerLost: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for a disconnected server, including a connection lost when the SQL backend restarted.' },
  explorerMultiSelected: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for a connected server belonging to a multi-server selection of two or more servers.' },
  explorerSameEngineMultiple: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: "Two or more connected servers of the target server's engine exist in Object Explorer." },
  explorerFolderFilterable: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for an Object Explorer folder that Filter Settings can filter.' },
  explorerFolderFiltered: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for an Object Explorer folder that has a filter.' },
  explorerFolder: {
    type: 'enum', scope: 'target', menu: 'explorer.context', values: ['', ...folderIds],
    description: "The id of the Object Explorer folder the menu is for, from `src/shared/explorer/catalog.ts` ('tables' offers New › Table…), or '' for anything else."
  },
  explorerNodePeekable: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for an Object Explorer node of a kind Peek describes (`peekKinds` in `src/shared/explorer/peek.ts` or `bigQueryPropertyKinds` in `src/shared/bigquery/objects.ts`).' },
  explorerNodeDependencies: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for an Object Explorer node that offers View Dependencies (`dependencyKinds` in `src/shared/explorer/dependencies.ts`).' },
  explorerFolderInsertable: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for a Columns folder whose columns have all loaded, so Copy Name copies their list.' },
  explorerNodeNameless: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for an Object Explorer node other than a server or folder whose kind has no name to copy (its `insert` style is `none`, such as an Agent error log), so Copy Name is hidden.' },
  explorerNodeStatus: {
    type: 'enum', scope: 'target', menu: 'explorer.context', values: ['', ...nodeStatuses],
    description: "The status badge of the Object Explorer node the menu is for ('disabled', 'unavailable', 'readOnly' or 'noAccess'), or '' for none."
  },
  explorerPackageRunning: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The SSIS Catalog package the menu is for currently has a running or pending execution.' },
  explorerServerEngine: {
    type: 'enum', scope: 'target', menu: 'explorer.context', values: ['', ...serverEngines],
    description: "The kind of server the Object Explorer node the menu is for is on: 'box', 'managedInstance' or 'cloud', or '' for the empty area."
  },
  explorerServerLinux: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for a node on SQL Server on Linux.' },
  explorerProvider: {
    type: 'enum', scope: 'target', menu: 'explorer.context', values: ['', ...providerIds],
    description: "The engine of the server the Object Explorer node the menu is for is on: 'sqlserver' or 'bigquery', or '' for the empty area. Items whose `providers` lack it are left out."
  },
  explorerBigQueryProjectRole: {
    type: 'enum', scope: 'target', menu: 'explorer.context', values: ['', 'billing', 'starred', 'session'],
    description: "The role of the BigQuery project node the menu is for: 'billing', 'starred', or 'session' (shown for this session only), or '' for any other node."
  },
  explorerNodePinnable: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for a live Object Explorer object that can be pinned on this server.' },
  explorerNodePinned: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for an Object Explorer object pinned on this server.' },
  explorerPinnedFolder: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for the Pinned folder under a connected server.' },
  explorerConnectionFolder: { type: 'boolean', scope: 'target', menu: 'explorer.context', description: 'The menu is for a Connection Folder group header in Object Explorer.' },
  outputView: { type: 'enum', scope: 'target', menu: 'output.context', values: ['grid', 'messages', 'live', ''], description: "The Query Output view the menu is for: a results grid, the messages, or a grid with its own source: a live view's (an Activity Monitor pane) or a local table's (a Peek list)." },
  outputGridTransposable: { type: 'boolean', scope: 'target', menu: 'output.context', description: "The menu is for a results grid that can be drawn transposed: a query's rows or a pivot, not a comparison or a plan set." },
  outputGridBare: { type: 'boolean', scope: 'target', menu: 'output.context', description: "The menu is for a results grid drawn bare (Peek's rows): Pivot, Compare and the close commands are not offered for it." },
  outputLiveFilterable: { type: 'boolean', scope: 'target', menu: 'output.context', description: "The live view's grid the menu is for filters some columns by value at its source (its headers have funnels)." },
  outputLiveRows: { type: 'enum', scope: 'target', menu: 'output.context', values: ['session', 'ssisReference', 'ssisVariable', ''], description: "What the rows of the live view's grid the menu is for are: 'session' for an Activity Monitor pane of sessions (Details and Kill Process act on the row the menu is for; '' on a column header), 'ssisReference' for Project Properties' References (Add Reference and Remove Reference), 'ssisVariable' for a variable in Environment Properties (Edit Value, Edit Property and Delete Variable), else ''." },
  outputLiveSortable: { type: 'boolean', scope: 'target', menu: 'output.context', description: "The live view's grid the menu is for sorts (its table is a snapshot, not a log that keeps arrival order)." },
  pane: { type: 'enum', scope: 'target', menu: 'dockTab.context', values: ['explorer', 'editor', 'solutionExplorer', 'variables', 'search', 'properties', 'columnLineage', ''], description: "The panel the menu is for (from its tab or its ⋯ button): Object Explorer, the query editor, or an SSIS Studio outer pane (Solution Explorer, Variables, Find in Solution, Properties, Column Lineage)." },
  panePopout: { type: 'boolean', scope: 'target', menu: 'dockTab.context', description: 'The panel the menu is for is in a window of its own (Move into New Window).' },
  explorerToolsLost: { type: 'boolean', scope: 'target', menu: 'explorer.tools', description: 'The selected Object Explorer server in the ⋯ menu is disconnected or lost.' },
  explorerToolsPopout: { type: 'boolean', scope: 'target', menu: 'explorer.tools', description: 'Object Explorer is in a window of its own when its ⋯ menu opens.' },
  documentTabPopout: { type: 'boolean', scope: 'target', menu: 'documentTab.context', description: 'The document tab the menu is for is in a separate OS query window.' },
  searchHitSchema: { type: 'boolean', scope: 'target', menu: 'search.hit.context', description: 'The Search Objects result the menu is for is in a schema (itself, or its parent for a column, key or trigger), so it has schema-qualified and fully qualified names.' },
  searchHitQualified: { type: 'boolean', scope: 'target', menu: 'search.hit.context', description: 'The Search Objects result the menu is for has a fully qualified name (schema-qualified SQL object, BigQuery path, SSIS Catalog path, or Agent job step).' },
  searchHitBracketed: { type: 'boolean', scope: 'target', menu: 'search.hit.context', description: 'The Search Objects result the menu is for has a bracketed T-SQL name.' },
  searchHitBigQuery: { type: 'boolean', scope: 'target', menu: 'search.hit.context', description: 'The Search Objects result the menu is for is a BigQuery object, whose full name is its backtick-quoted path rather than a bracketed one.' },
  ssisNodeKind: { type: 'enum', scope: 'target', menu: 'ssisExplorer.context', values: ['', 'solution', 'project', 'folder', 'package', 'param', 'connection', 'script', 'sidecar', 'blueprint', 'favorite'], description: "The kind of SSIS Studio Solution Explorer node the context menu is for, or '' for none." },
  ssisFolderKind: { type: 'enum', scope: 'target', menu: 'ssisExplorer.context', values: ['', 'packages', 'connections', 'scripts', 'layouts', 'sharedScripts', 'blueprints'], description: "The kind of SSIS Studio Solution Explorer folder the context menu is for ('packages', 'connections', 'scripts', 'layouts', 'sharedScripts', or 'blueprints'), or '' for non-folder nodes." },
  ssisFolderExpanded: { type: 'boolean', scope: 'target', menu: 'ssisExplorer.context', description: 'The SSIS Studio Solution Explorer folder node the context menu is for is currently expanded.' },
  ssisPackageEntryPoint: { type: 'boolean', scope: 'target', menu: 'ssisExplorer.context', description: 'The SSIS package node the context menu is for is marked as the project entry point.' },
  ssisPackageHasRun: { type: 'boolean', scope: 'target', menu: 'ssisExplorer.context', description: 'The SSIS package whose menu was opened has a starting, running or paused execution.' },
  ssisPackageHasProject: { type: 'boolean', scope: 'target', menu: 'ssisExplorer.context', description: 'The SSIS package node the context menu is for belongs to a loaded project (not a standalone package).' },
  ssisProjectState: { type: 'enum', scope: 'target', menu: 'ssisExplorer.context', values: ['', 'loaded', 'unloaded', 'locked', 'error'], description: "The load state of the SSIS project node the context menu is for ('loaded', 'unloaded', 'locked', or 'error'), or '' for non-project nodes." },
  ssisProjectStartup: { type: 'boolean', scope: 'target', menu: 'ssisExplorer.context', description: 'The SSIS project node the context menu is for is the solution startup project.' },
  ssisProjectTrusted: { type: 'boolean', scope: 'target', menu: 'ssisExplorer.context', description: 'The SSIS solution or project node the context menu is for belongs to a trusted workspace folder.' },
  ssisSolutionFavorite: { type: 'boolean', scope: 'target', menu: 'ssisExplorer.context', description: 'The SSIS solution or favorite row the context menu is for is saved in Favorites.' },
  ssisCanvasTargetKind: { type: 'enum', scope: 'target', menu: 'ssisCanvas.context', values: ['', 'canvas', 'task', 'container', 'constraint'], description: "What an SSIS Studio canvas context menu opened on ('canvas', 'task', 'container', or 'constraint'), or '' for none." },
  ssisCanvasMultiSelected: { type: 'boolean', scope: 'target', menu: 'ssisCanvas.context', description: 'Multiple nodes are selected in the SSIS Studio canvas when the context menu opens.' },
  ssisCanvasNodeDisabled: { type: 'boolean', scope: 'target', menu: 'ssisCanvas.context', description: 'The SSIS Studio canvas node or constraint the context menu is for is disabled.' },
  ssisCanvasContainerCollapsed: { type: 'boolean', scope: 'target', menu: 'ssisCanvas.context', description: 'The SSIS Studio container the context menu is for is currently collapsed.' },
  ssisCanvasConstraintValue: { type: 'enum', scope: 'state', values: ['', 'Success', 'Failure', 'Completion'], description: "The outcome value of the SSIS precedence constraint the context menu is for ('Success', 'Failure', or 'Completion'), or ''." },
  ssisCanvasConstraintOr: { type: 'boolean', scope: 'target', menu: 'ssisCanvas.context', description: 'The SSIS precedence constraint the context menu is for uses Logical OR (LogicalAnd is false).' },
  ssisCanvasIsDataFlow: { type: 'boolean', scope: 'target', menu: 'ssisCanvas.context', description: 'The SSIS Studio canvas the context menu opened on is a Data Flow designer canvas rather than Control Flow or Event Handlers.' },
  ssisCanvasTargetIsScript: { type: 'boolean', scope: 'target', menu: 'ssisCanvas.context', description: 'The SSIS Studio canvas node the context menu is for is a Script Task or Data Flow Script Component.' },
  resultsGridComparison: { type: 'boolean', scope: 'state', description: "The results grid that last had the focus in the active query is a comparison (Compare); in a results grid's own menu, that grid is." },
  comparisonInputsOpen: { type: 'boolean', scope: 'state', description: "Both results that comparison compared are still open, so its toolbar and commands can change it; while one is closed they are unavailable." },
  outputToolsBigQuery: { type: 'boolean', scope: 'target', menu: 'output.tools', description: "The results toolbar's menu is for a query that can return BigQuery results: a BigQuery query, one that also runs on a BigQuery connection, or one whose selected result is windowed in BigQuery." },
  outputGridHeader: { type: 'boolean', scope: 'target', menu: 'output.context', description: "The menu was opened on a column's header in a query's results grid: it leaves out Preview Cell, Update Pivot, and the commands for the whole result that More Results Tools also has." },
  outputGridComparison: { type: 'boolean', scope: 'target', menu: 'output.context', description: "The menu is for a comparison's results grid." },
  comparisonExactText: { type: 'boolean', scope: 'state', description: "That comparison compares text exactly: values that differ only by case or trailing spaces count as changed (its Exact text toggle)." },
  comparisonOneRow: { type: 'boolean', scope: 'state', description: "That comparison shows one row per entry (its Layout is One row)." },
  comparisonChangesOnly: { type: 'boolean', scope: 'state', description: "That comparison shows only its changed, added and removed rows (its Rows choice is Changes only)." },
  comparisonRowHasPartner: { type: 'boolean', scope: 'state', description: "That comparison's active row is a removed or added row with a possible match (? in its row header), so Go to Possible Match can select it; false until the row's change marker has loaded. In a results grid's own menu, the row it was opened on." }
} as const satisfies Record<string, ContextKeyDeclaration>

type Declarations = typeof contextKeys
export type ContextKey = keyof Declarations
export type ContextKeyValue<K extends ContextKey> = Declarations[K] extends { readonly values: readonly (infer V)[] } ? V : boolean
export type ContextKeys = { readonly [K in ContextKey]: ContextKeyValue<K> }
type KeysOfScope<S extends ContextKeyScope> = { [K in ContextKey]: Declarations[K]['scope'] extends S ? K : never }[ContextKey]
export type StateKeys = Pick<ContextKeys, KeysOfScope<'static' | 'state'>>
export type FocusKeys = Pick<ContextKeys, KeysOfScope<'focus'>>
export type TargetKeys = Pick<ContextKeys, KeysOfScope<'target'>>

export const contextKeyNames = Object.keys(contextKeys) as ContextKey[]
export const isContextKey = (value: string): value is ContextKey => Object.hasOwn(contextKeys, value)
const declaration = (key: ContextKey): ContextKeyDeclaration => contextKeys[key]
/** The context menu a target key belongs to; undefined for every other scope. */
export const targetKeyMenu = (key: ContextKey): DeclaredTarget['menu'] | undefined => declaration(key).menu
export const keysOfScope = (...scopes: ContextKeyScope[]): ContextKey[] => contextKeyNames.filter(key => scopes.includes(declaration(key).scope))
/** Every value a key can take, for enumerating contexts: both booleans, or the enum's values. */
export const contextKeyValues = (key: ContextKey): readonly (boolean | string)[] => { const info = declaration(key); return info.type === 'enum' ? info.values : [false, true] }

export const staticContextKeys = (platform: Platform): Pick<ContextKeys, 'isMac' | 'isWindows' | 'isLinux'> =>
  ({ isMac: platform === 'darwin', isWindows: platform === 'win32', isLinux: platform === 'linux' })

const defaultBase = (platform: Platform): Record<string, boolean | string> => {
  const record: Record<string, boolean | string> = Object.create(null)
  for (const key of contextKeyNames) { const info = declaration(key); record[key] = info.type === 'enum' ? (info.values.includes('') ? '' : info.values[0]) : false }
  Object.assign(record, staticContextKeys(platform))
  return record
}
const baseRecordByPlatform: Readonly<Record<Platform, Record<string, boolean | string>>> = {
  win32: defaultBase('win32'), linux: defaultBase('linux'), darwin: defaultBase('darwin')
}

/**
 * A complete context record with no prototype (so `__proto__` is an ordinary key): every key at its default (false, or
 * the enum's '' value), then the platform's static keys, then `values`.
 */
export function contextRecord(platform: Platform, values: Partial<ContextKeys> = {}): ContextRecord & ContextKeys {
  const record: Record<string, boolean | string> = Object.assign(Object.create(null), baseRecordByPlatform[platform])
  for (const key of Object.keys(values)) if (isContextKey(key) && values[key] !== undefined) record[key] = values[key]!
  return record as ContextRecord & ContextKeys
}

/**
 * Problems with a when clause: syntax, keys that are not declared or are outside `scopes`, and comparisons whose literal
 * the key can never hold (a string for a boolean key, or a value outside an enum).
 */
export function whenProblems(source: string, scopes: readonly ContextKeyScope[]): string[] {
  let ast
  try { ast = parseWhen(source) } catch (error) { return [`"${source}": ${error instanceof Error ? error.message : String(error)}`] }
  const problems: string[] = []
  for (const key of referencedKeys(ast)) {
    if (!isContextKey(key)) problems.push(`"${source}": unknown context key "${key}"`)
    else if (!scopes.includes(declaration(key).scope)) problems.push(`"${source}": ${declaration(key).scope} key "${key}" is not allowed here`)
  }
  for (const { key, value } of comparisons(ast)) {
    if (!isContextKey(key)) continue
    if (!contextKeyValues(key).includes(value)) problems.push(`"${source}": "${key}" is never ${JSON.stringify(value)}`)
  }
  return problems
}
