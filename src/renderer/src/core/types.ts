import type { ContextKeys } from '../../../shared/commands/context-keys'
import type { GestureId } from '../../../shared/commands/gestures'
import type { QueryMultiResult, QueryResult } from '../../../shared/contracts'
import type { SsisSqlWorkbenchBridgePlan } from '../../../shared/ssis-studio/connections'
import type { ResultHandle } from '../results/ResultClient'
import type { OutputViewName } from '../results/ResultsService'
import type { ThemePreferencePatch } from '../../../shared/theme/types'
import type { MenuTarget } from '../menus/targets'

/** Identifies the execution, entry and stored rows chosen before the Save Results As dialog opens. */
export interface SavedResultSource {
  readonly tabId: string
  readonly queryId: string
  readonly entry: string
  readonly generation: number
  readonly resultId: number
  readonly viewId?: number
  readonly resultIds?: readonly number[]
}

export type { CommandId } from '../../../shared/commands/catalog'
export interface Disposable { dispose(): void }
/** Renderer-only command arguments; they never cross IPC. */
export interface CommandContext {
  readonly guideId?: string
  readonly settingsPage?: string
  /** The setting Options focuses when it opens, on its own page (`settingsPage` is then not needed). */
  readonly setting?: string
  /** The mouse gesture Options reveals in Shortcuts. */
  readonly gesture?: GestureId
  /** The exact advertised release; omitted when Help opens notes for the running application. */
  readonly releaseVersion?: string
  /** The tab a tab-strip button acts on. */
  readonly tabId?: string
  /** Target SQL Server connection id when invoked from a connection-scoped view (e.g. Activity Monitor). */
  readonly connectionId?: string
  /** The originating results of a save notification's Show results action. */
  readonly savedResult?: SavedResultSource
  /** The execution and focused grid when the Results toolbar or its More menu was opened. A null entry captures Summary. */
  readonly outputQueryId?: string
  readonly outputEntry?: { readonly key: string; readonly result: { readonly generation: number; readonly resultId: number } } | null
  /** New Query's explicit editor group, from that group's header or empty strip. */
  readonly editorGroup?: string
  /** A Messages entry and its execution, captured before another run can replace it. */
  readonly message?: { readonly index: number; readonly queryId: string; readonly line: number }
  /** A File › Recent Files item: the opaque id main gave its path, which is all main accepts to open it. */
  readonly recentFile?: string
  /** The choice of a View › Theme item. */
  readonly theme?: ThemePreferencePatch
  /** What the context menu that runs the command was opened for. */
  readonly target?: MenuTarget
  /** BigQuery: Job History on this connection filtered to these jobs (a Messages job id, the records dialog). */
  readonly bigQueryJobs?: { readonly connectionId: string; readonly jobs: readonly { readonly jobId: string; readonly location?: string }[] }
  /** The results grid cell a click or Enter opens (Open Value in New Tab), in the query tab `tabId`: its result's entry key, row and column. */
  readonly cell?: { readonly entry: string; readonly row: number; readonly column: number; readonly capturedPlan?: true; readonly drawn?: ResultHandle }
  /** What the widget a command opens is placed below: the header's search box, for the Search it opens. */
  readonly anchor?: Element
  /** A command that shows a pane leaves keyboard focus where it is: Search Objects' Reveal, so the arrows keep walking its hits.
   *  Reconnect from the backend's notice gives it to the document rather than to Object Explorer. */
  readonly keepFocus?: boolean
  /** The key that runs the command is still held from an earlier run of it. */
  readonly repeat?: true
  /** State keys the menu's target stands in for the workbench's (a Search Objects result's, for the selection's): preconditions
   *  and menu `when` clauses read them over the workbench's own. */
  readonly state?: Partial<ContextKeys>
  /** The document the command is judged by in place of the active one: a page's own button, which stays as it is while a
   *  document in another group is in use. Menus and keys leave it out. */
  readonly judgedBy?: string
  /** A job step menu's item (Steps › Flow): the action On success › or On failure › sets, or the type Add step after › adds. */
  readonly agentStep?: { readonly which?: 'success' | 'fail'; readonly action?: 1 | 2 | 3 | 4; readonly target?: string; readonly subsystem?: string }
  /** Filter by category ›'s item: the job category to filter the Jobs folder by, or null for All categories. */
  readonly jobCategory?: { readonly name: string | null }
  /** Optional SSISDB execution ID pre-selected for Compare Executions…. */
  readonly ssisExecutionId?: number
}
export type CommandArgs = CommandContext
export type WorkbenchEvent =
  | { type: 'documents.changed' }
  | { type: 'documents.activated'; tabId: string; reveal?: boolean }
  | { type: 'documents.closed'; tabId: string }
  | { type: 'query.started'; tabId: string; queryId: string; passive?: boolean }
  | { type: 'query.note'; tabId: string; direct: boolean }
  | { type: 'query.estimateFinished'; tabId: string; requestId: string }
  | { type: 'query.estimateStarted'; tabId: string }
  | { type: 'query.outputSelected'; tabId: string; view: OutputViewName }
  | { type: 'query.finished'; tabId: string; queryId: string; summary?: QueryResult; multiSummary?: QueryMultiResult; attach?: { readonly adopt: boolean; readonly origin?: 'restore' | 'recover' | 'jobHistory' }; error?: string }
  /** Execute ran on a query with no connection: the Connect dialog opens, and the query (or caret statement when `mode === 'statement'`) runs once connected. */
  | { type: 'query.connectRequested'; tabId: string; mode?: 'batch' | 'statement' }
  /** Activity Monitor ran with no server connected: the Connect dialog opens, and the monitor opens on the new connection. */
  | { type: 'activity.connectRequested' }
  /** A disconnected restored Agent document or Table Designer draft asked to connect to its server. */
  | { type: 'kept.connectRequested'; tabId: string; server: string }
  | { type: 'help.aboutRequested' }
  /** The query's SQL session ended (closed, or found lost), and its open transaction with it. */
  | { type: 'session.ended'; tabId: string }
  /** Save Results As completed or was cancelled after the dialog. An abandoned dialog is silent. */
  | ({ type: 'results.saved'; text: string; cancelled?: true } & SavedResultSource)
  /** Work over a tab's result (a sort, a filter, building Combined again) failed: which work, the whole sentence, and the error's code. */
  | { type: 'results.failed'; tabId: string; entry: string; work: string; text: string; code?: string }
  /** Object Explorer reloaded a server, a databases folder, or another node of the connection, because the user asked. */
  | { type: 'explorer.refreshed'; connectionId: string; scope: 'server' | 'databases' | 'other'; nodeId: number }
  /** SSIS Studio "Open in SQL Workbench" bridge carrying sanitized connection target metadata (never raw passwords). */
  | { type: 'ssis.openInSqlWorkbench'; plan: SsisSqlWorkbenchBridgePlan }
export interface ExternalStore<T> { getSnapshot(): T; subscribe(listener: () => void): () => void }
