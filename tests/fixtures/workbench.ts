import { vi } from 'vitest'
import { documentLossKey, documentToastKey } from '../../src/renderer/src/agent/document-feedback'
import type { BackendState, ConnectionInfo, ConnectionOptions, ExplorerChildrenResult, ExplorerNode as WireNode, QueryResult, RecentFile, RecoveredDocument, RecoveryEntry, RecoveryWrite, VariaApi } from '../../src/shared/contracts'
import { folderSpecs, kindSpecs, type FolderId } from '../../src/shared/explorer/catalog'
import type { ExplorerChildrenParams, ObjectRef } from '../../src/shared/explorer/refs'
import { actsOnTab } from '../../src/shared/commands/catalog'
import type { Platform } from '../../src/shared/commands/keybindings'
import { CommandService } from '../../src/renderer/src/core/commands'
import { ContextKeyService } from '../../src/renderer/src/core/contextkeys'
import { InputModeService, type InputModeName, type MonacoInputMode } from '../../src/renderer/src/core/input-mode'
import { KeybindingService } from '../../src/renderer/src/core/keybindings'
import type { Timers } from '../../src/renderer/src/core/timers'
import { ConnectionService } from '../../src/renderer/src/services/connections'
import { EditorSelectionService } from '../../src/renderer/src/services/editor-status'
import { ConnectionTargetService } from '../../src/renderer/src/services/connection-targets'
import { StartupReconnectService } from '../../src/renderer/src/services/startup-reconnect'
import { bindStartupReconnect } from '../../src/renderer/src/services/connection-startup'
import { bindConnectionPruning } from '../../src/renderer/src/services/connection-pruning'
import { createDisconnectCoordinator } from '../../src/renderer/src/services/disconnect-workbench'
import { DisconnectPromptService } from '../../src/renderer/src/disconnect/DisconnectPromptService'
import { BackendStateService } from '../../src/renderer/src/services/backend'
import { EditorOptionsService } from '../../src/renderer/src/services/editor-options'
import { ShellOptionsService } from '../../src/renderer/src/services/shell-options'
import { settingsDocumentOptions } from '../../src/renderer/src/services/documents'
import { FileService } from '../../src/renderer/src/services/files'
import { keptSession } from '../../src/renderer/src/services/session'
import { RecentFilesService } from '../../src/renderer/src/services/recent-files'
import { RecoveryService, recoveryTargetBindings } from '../../src/renderer/src/services/recovery'
import { UnsavedReviewService } from '../../src/renderer/src/services/unsaved-review'
import { QueryService, type QueryApi } from '../../src/renderer/src/services/queries'
import { SqlFormattingService } from '../../src/renderer/src/services/sql-formatting'
import type { StatementPreviewService } from '../../src/renderer/src/editor/statement-preview'
import { QueryHistoryService } from '../../src/renderer/src/services/query-history'
import { queryHistoryContribution } from '../../src/renderer/src/contributions/query-history'
import { TargetService } from '../../src/renderer/src/services/targets'
import { PaneService, SsisPaneService } from '../../src/renderer/src/services/panes'
import { WorkspaceService } from '../../src/renderer/src/services/workspace'
import { workspaceContribution } from '../../src/renderer/src/contributions/workspace'
import { SsisDocumentService } from '../../src/renderer/src/ssis-studio/SsisDocumentService'
import { SsisStudioService } from '../../src/renderer/src/ssis-studio/SsisStudioService'
import { SsisDbStudioBridge } from '../../src/renderer/src/ssis-studio/services/ssisdb-bridge'
import { ssisStudioContribution } from '../../src/renderer/src/contributions/ssis-studio'
import { ExplorerService } from '../../src/renderer/src/explorer/ExplorerService'
import { ExplorerPinsService } from '../../src/renderer/src/services/explorer-pins'
import { ConnectionFoldersService } from '../../src/renderer/src/services/connection-folders'
import { DatabaseListService } from '../../src/renderer/src/services/database-list'
import { ResultSelectionService } from '../../src/renderer/src/services/result-selection'
import { ResultsService } from '../../src/renderer/src/results/ResultsService'
import type { RemoteViews } from '../../src/renderer/src/results/remote-views'
import { ResultVisibilityService } from '../../src/renderer/src/results/ResultVisibilityService'
import { HighlightsService } from '../../src/renderer/src/results/HighlightsService'
import { CompareService } from '../../src/renderer/src/results/CompareService'
import { PivotService } from '../../src/renderer/src/results/PivotService'
import { highlightsContribution } from '../../src/renderer/src/contributions/highlights'
import { pivotContribution } from '../../src/renderer/src/contributions/pivot'
import { transposeContribution } from '../../src/renderer/src/contributions/transpose'
import { loadIntoMemoryContribution, loadSampleContribution } from '../../src/renderer/src/contributions/load-into-memory'
import { SampleDialogService } from '../../src/renderer/src/results/sample-dialog'
import { plansContribution } from '../../src/renderer/src/contributions/plans'
import { compareContribution } from '../../src/renderer/src/contributions/compare'
import { ResultsSearchService } from '../../src/renderer/src/results/search'
import { browserTimers } from '../../src/renderer/src/core/timers'
import { explorerContribution } from '../../src/renderer/src/contributions/explorer'
import { QueryPlansService } from '../../src/renderer/src/plans/QueryPlansService'
import { QueryOutputService } from '../../src/renderer/src/services/query-output'
import { outputContribution, revealFinishedOutput } from '../../src/renderer/src/contributions/output'
import { outputHeld } from '../../src/renderer/src/contributions/output-target'
import { ObjectDiffService } from '../../src/renderer/src/diff/ObjectDiffService'
import { focusJobDiff, JobDiffService } from '../../src/renderer/src/agent/JobDiffService'
import { messagesContribution } from '../../src/renderer/src/contributions/messages'
import { editorContribution } from '../../src/renderer/src/contributions/editor'
import { editingContribution } from '../../src/renderer/src/contributions/editing'
import { languagesContribution } from '../../src/renderer/src/contributions/languages'
import { BookmarkService } from '../../src/renderer/src/editor/bookmarks'
import { TabRenameService } from '../../src/renderer/src/services/tab-rename'
import { EditorGroupService } from '../../src/renderer/src/services/editor-groups'
import { EditorDialogs } from '../../src/renderer/src/editor/go-to-line'
import type { BridgeMonaco } from '../../src/renderer/src/editor/keybinding-bridge'
import { editContribution } from '../../src/renderer/src/contributions/edit'
import { windowContribution } from '../../src/renderer/src/contributions/window'
import { MenuService } from '../../src/renderer/src/menus/MenuService'
import { MenuTargetService } from '../../src/renderer/src/menus/targets'
import { menusContribution } from '../../src/renderer/src/contributions/menus'
import { filesContribution } from '../../src/renderer/src/contributions/files'
import { paletteContribution } from '../../src/renderer/src/contributions/palette'
import { queryContribution } from '../../src/renderer/src/contributions/query'
import { shellContribution, windowCloseContribution, type LayoutCloseHost, type ShellHost, type SsisShellHost } from '../../src/renderer/src/contributions/shell'
import { themeContribution, type ThemeController } from '../../src/renderer/src/contributions/theme'
import { backendContribution } from '../../src/renderer/src/contributions/backend'
import { helpContribution } from '../../src/renderer/src/contributions/help'
import { scriptingContribution } from '../../src/renderer/src/contributions/scripting'
import { ScriptingService, scriptWarnings } from '../../src/renderer/src/scripting/ScriptingService'
import { objectActionNoticeKey, ObjectActionService } from '../../src/renderer/src/actions/ObjectActionService'
import { databaseRenameHooks } from '../../src/renderer/src/actions/database-rename'
import { databaseGoneHandler } from '../../src/renderer/src/dialogs/database-gone'
import { ObjectDialogService } from '../../src/renderer/src/dialogs/ObjectDialogService'
import { CreateCatalogService } from '../../src/renderer/src/ssis/CreateCatalogService'
import { LongRunService } from '../../src/renderer/src/services/long-runs'
import { actionsContribution } from '../../src/renderer/src/contributions/actions'
import { designerContribution } from '../../src/renderer/src/contributions/designer'
import { TableDesignerService } from '../../src/renderer/src/designer/TableDesignerService'
import { SsisPropertiesService } from '../../src/renderer/src/ssis/SsisPropertiesService'
import { CatalogPropertiesService } from '../../src/renderer/src/ssis/CatalogPropertiesService'
import { SsisPlacesService } from '../../src/renderer/src/ssis/SsisPlacesService'
import { SsisExecutePackageService } from '../../src/renderer/src/ssis/SsisExecutePackageService'
import { SsisExplorerStatusService } from '../../src/renderer/src/ssis/SsisExplorerStatusService'
import { SsisWatchedService } from '../../src/renderer/src/ssis/SsisWatchedService'
import { ssisContribution } from '../../src/renderer/src/contributions/ssis'
import { DatabasePropertiesService } from '../../src/renderer/src/properties/DatabasePropertiesService'
import { TablePropertiesService } from '../../src/renderer/src/properties/TablePropertiesService'
import { focusNewDatabaseProblem, NewDatabaseService } from '../../src/renderer/src/new-database/NewDatabaseService'
import { RestoreService } from '../../src/renderer/src/restore/RestoreService'
import { ActionProgressService } from '../../src/renderer/src/actions/ActionProgressService'
import { ActivityMonitorService } from '../../src/renderer/src/activity/ActivityMonitorService'
import { activityContribution } from '../../src/renderer/src/contributions/activity'
import { QueryStoreService } from '../../src/renderer/src/query-store/QueryStoreService'
import { queryStoreContribution } from '../../src/renderer/src/contributions/query-store'
import { DeadlockService } from '../../src/renderer/src/deadlocks/DeadlockService'
import { deadlocksContribution } from '../../src/renderer/src/contributions/deadlocks'
import { searchContribution } from '../../src/renderer/src/contributions/search'
import { documentOwner, mainWindowPage } from '../../src/renderer/src/live/LiveService'
import { fakeLiveViews } from './live-views'
import { SsisOperationsService } from '../../src/renderer/src/ssis/SsisOperationsService'
import { focusWhenDrawn } from '../../src/renderer/src/core/modal'
import { focusJobActivity, JobActivityService } from '../../src/renderer/src/agent/JobActivityService'
import { SsisCandidateService } from '../../src/renderer/src/agent/SsisCandidateService'
import { LaunchCapacity } from '../../src/renderer/src/services/launch-capacity'
import { AgentRunService, focusAgentRun } from '../../src/renderer/src/agent/AgentRunService'
import { FleetJobActivityService, focusFleetJobs } from '../../src/renderer/src/agent/FleetJobActivityService'
import { SuspendSnapshotService } from '../../src/renderer/src/agent/SuspendSnapshotService'
import { upsertSnapshot, type SuspendSnapshot } from '../../src/shared/agent/suspend-snapshot'
import { focusLogViewer, LogViewerService } from '../../src/renderer/src/agent/LogViewerService'
import { focusAgentObject } from '../../src/renderer/src/agent/AgentObjectDocumentService'
import { AgentOverviewService, focusAgentOverview, type AgentOverviewFixes } from '../../src/renderer/src/agent/AgentOverviewService'
import { stepMenuProviders } from '../../src/renderer/src/agent/step-menus'
import { categoriesChanged, followJobCategories, JobCategoriesService, jobCategoryContribution, jobCategoryMenuProviders } from '../../src/renderer/src/agent/job-categories'
import { AgentJobStatusService } from '../../src/renderer/src/agent/AgentJobStatusService'
import { createAgentJobStarts, followMergedTargets } from '../../src/renderer/src/agent/AgentJobStarts'
import { JobDocumentService } from '../../src/renderer/src/agent/JobDocumentService'
import { AlertOperatorDocumentService, alertSpec, operatorSpec, operatorsSpec } from '../../src/renderer/src/agent/AlertOperatorDocumentService'
import { agentContribution } from '../../src/renderer/src/contributions/agent'
import { agentObjectsContribution } from '../../src/renderer/src/contributions/agent-objects'
import { focusSchedules, SchedulesService } from '../../src/renderer/src/agent/SchedulesService'
import { ProxyDocumentService } from '../../src/renderer/src/agent/ProxyDocumentService'
import { CredentialDocumentService } from '../../src/renderer/src/agent/CredentialDocumentService'
import { bigQueryJobsContribution } from '../../src/renderer/src/contributions/bigquery-jobs'
import { JobHistoryService } from '../../src/renderer/src/bigquery/JobHistoryService'
import { BigQueryPlanService } from '../../src/renderer/src/bigquery/BigQueryPlanService'
import { agentProxyContribution } from '../../src/renderer/src/contributions/agent-proxy'
import { ObjectSearchService } from '../../src/renderer/src/search/ObjectSearchService'
import { fakeLive } from './live-handle'
import { settingsContribution } from '../../src/renderer/src/contributions/settings'
import { notificationsContribution } from '../../src/renderer/src/contributions/notifications'
import { inspectorContribution } from '../../src/renderer/src/contributions/inspector'
import { InspectorService } from '../../src/renderer/src/services/inspector'
import { NotificationService } from '../../src/renderer/src/core/notifications'
import { SafetyPromptService } from '../../src/renderer/src/services/safety-prompts'
import { providerSwitchToast } from '../../src/renderer/src/languages/query-language'
import { UpdateService } from '../../src/renderer/src/updates/UpdateService'
import { PlanPreparationCache } from '../../src/renderer/src/plans/preparation'
import { PlanHistoryService } from '../../src/renderer/src/plans/PlanHistoryService'
import { RetainedPlansService } from '../../src/renderer/src/plans/RetainedPlansService'
import { ReleaseNotesService } from '../../src/renderer/src/release-notes/ReleaseNotesService'
import { HelpService } from '../../src/renderer/src/help/HelpService'
import { GestureService } from '../../src/renderer/src/core/gestures'
import { updatesContribution } from '../../src/renderer/src/contributions/updates'
import type { UpdateState } from '../../src/shared/updates'
import { SettingsService } from '../../src/renderer/src/settings/SettingsService'
import { defaultSettings, scriptingOptionsFrom, type SettingsValues } from '../../src/shared/settings/catalog'
import type { SettingsState } from '../../src/shared/settings/schema'
import { CommandHistory, type HistoryStorage } from '../../src/renderer/src/quickinput/history'
import { QuickInputService, type FocusAdapter } from '../../src/renderer/src/quickinput/QuickInputService'
import { defaultThemePreference } from '../../src/shared/theme/format'
import { resolveBuiltin } from '../../src/shared/theme/resolve'
import { deferred, documentFixture } from './documents'
import { fakeResultClient, summaryOf } from './results'

export const connectionInfo = (id: string, generation = 1): ConnectionInfo => ({ id, server: `${id}.example`, database: 'master', serverVersion: '17.0', generation })
/** What the Connect dialog passes with a connection, password included: the connection service must drop it. */
export const connectionOptions: ConnectionOptions = { server: 'server.example', database: 'master', authentication: 'sql', username: 'reader', password: 'never-keep-this', trustServerCertificate: false }
export const readyBackend = (generation = 1): BackendState => ({ status: 'ready', generation, pid: 100 + generation, runtime: '.NET 11.0.0', platform: 'test' })
/** The backend half of VariaApi, with `push` standing in for main's state pushes. */
export function backendApi(initial: BackendState = { status: 'starting', generation: 1 }) {
  const listeners = new Set<(state: BackendState) => void>()
  // Like main, the request answers with the latest state, so a push made before it settles is not undone: the answer is
  // read when it arrives, not when it is asked for.
  let current = initial
  return {
    getBackendState: vi.fn<VariaApi['getBackendState']>(async () => { await Promise.resolve(); return { ok: true, value: current } }),
    onBackendState: vi.fn<VariaApi['onBackendState']>(callback => { listeners.add(callback); return () => { listeners.delete(callback) } }),
    onIndexChanged: vi.fn<VariaApi['onIndexChanged']>(() => () => {}),
    restartBackend: vi.fn<VariaApi['restartBackend']>(async () => ({ ok: true, value: true })),
    push: (state: BackendState) => { current = state; listeners.forEach(listener => listener(state)) },
    listeners
  }
}
/**
 * Object Explorer's answers in the fixture: a server's three folders; Databases with its two subfolders and AppData;
 * AppData's Tables; Tables with dbo.Orders, which has Columns (Id, CustomerName); Security with Logins, which lists sa.
 * Anything else is empty.
 */
export function explorerAnswer(params: ExplorerChildrenParams): ExplorerChildrenResult {
  const folder = (owner: ObjectRef, id: FolderId): WireNode => ({ ref: { type: 'folder', owner, folder: id }, label: folderSpecs[id].label, icon: 'folder', hasChildren: true })
  const object = (value: ObjectRef, label: string, hasChildren: boolean): WireNode => ({ ref: { type: 'object', object: value }, label, icon: kindSpecs[value.kind].icon, hasChildren })
  const owner = params.node.type === 'object' ? params.node.object : params.node.owner
  const nodes: WireNode[] = params.node.type === 'object'
    ? params.node.object.kind === 'server' ? [folder(owner, 'databases'), folder(owner, 'serverSecurity'), folder(owner, 'serverObjects')]
      : params.node.object.kind === 'database' ? [folder(owner, 'tables')] : params.node.object.kind === 'table' ? [folder(owner, 'columns')] : []
    : params.node.folder === 'databases' ? [folder(owner, 'systemDatabases'), folder(owner, 'databaseSnapshots'), object({ kind: 'database', name: 'AppData' }, 'AppData', true)]
      : params.node.folder === 'tables' ? [object({ kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' }, 'dbo.Orders', true)]
        : params.node.folder === 'serverSecurity' ? [folder(owner, 'logins')]
          : params.node.folder === 'logins' ? [object({ kind: 'login', name: 'sa' }, 'sa', false)]
            : params.node.folder === 'columns' ? ['Id', 'CustomerName'].map(name => object({ kind: 'column', database: owner.database, parent: { kind: 'table', schema: owner.schema!, name: owner.name! }, name }, name, false)) : []
  return { nodes, total: nodes.length, elapsedMs: 1 }
}
export const queryOutput: QueryResult = summaryOf([], { recordsAffected: 0, elapsedMs: 1 })

/**
 * Main's half of settings: `getSettings` answers the stored state, and `updateSettings` merges a patch (null resets),
 * bumps the revision and pushes the new state to `onSettingsChanged` listeners, as main does.
 */
export function settingsApi(seed: Partial<SettingsValues> = {}) {
  const listeners = new Set<(state: SettingsState) => void>()
  let state: SettingsState = { revision: 1, values: { ...defaultSettings, ...seed } }
  return {
    getSettings: vi.fn<VariaApi['getSettings']>(async () => ({ ok: true, value: state })),
    updateSettings: vi.fn<VariaApi['updateSettings']>(async patch => {
      const values: Record<string, unknown> = { ...state.values }
      for (const [key, value] of Object.entries(patch)) values[key] = value ?? defaultSettings[key as keyof SettingsValues]
      state = { revision: state.revision + 1, values: values as SettingsValues }
      listeners.forEach(listener => listener(state))
      return { ok: true, value: state }
    }),
    onSettingsChanged: vi.fn<VariaApi['onSettingsChanged']>(callback => { listeners.add(callback); return () => { listeners.delete(callback) } }),
    get state() { return state }
  }
}
/** Main's half of Recent Files: `push` stands in for main's pushes; opening an entry opens nothing unless a test says so. */
export function recentFilesApi(initial: RecentFile[] = []) {
  const listeners = new Set<(files: RecentFile[]) => void>()
  return {
    recentFiles: vi.fn<VariaApi['recentFiles']>(async () => ({ ok: true, value: initial })),
    onRecentFiles: vi.fn<VariaApi['onRecentFiles']>(callback => { listeners.add(callback); return () => { listeners.delete(callback) } }),
    openRecentFile: vi.fn<VariaApi['openRecentFile']>(async () => ({ ok: true, value: { files: [], errors: [] } })),
    clearRecentFiles: vi.fn<VariaApi['clearRecentFiles']>(async () => { listeners.forEach(listener => listener([])); return { ok: true, value: undefined } }),
    pushRecent: (files: RecentFile[]) => { listeners.forEach(listener => listener(files)) }
  }
}
/**
 * Main's half of AutoRecover, in memory: `written` holds this page's copies by id, `offered` what an earlier page or run
 * left, which `take` hands over (its text is `-- <name>` unless `texts` says otherwise) and `discard` deletes.
 */
export function recoveryApi(offered: RecoveryEntry[] = []) {
  const written = new Map<string, RecoveryWrite>(), texts = new Map<string, Partial<RecoveredDocument>>()
  const state = { offered: [...offered] }
  return {
    writeRecovery: vi.fn<VariaApi['writeRecovery']>(async record => { written.set(record.id, record); return { ok: true, value: undefined } }),
    discardRecovery: vi.fn<VariaApi['discardRecovery']>(async ids => {
      for (const id of ids) written.delete(id)
      state.offered = state.offered.filter(entry => !ids.includes(entry.id))
      return { ok: true, value: undefined }
    }),
    listRecovery: vi.fn<VariaApi['listRecovery']>(async () => ({ ok: true, value: state.offered })),
    takeRecovery: vi.fn<VariaApi['takeRecovery']>(async id => {
      const entry = state.offered.find(item => item.id === id)
      if (!entry) return { ok: false, error: 'This document is no longer offered for recovery.' }
      state.offered = state.offered.filter(item => item.id !== id)
      return { ok: true, value: { text: `-- ${entry.name}`, name: entry.name, kind: entry.kind, eol: 'crlf', ...texts.get(id) } }
    }),
    written, texts, recoveryState: state
  }
}
/** Storage backed by a Map, for the command history. */
export function memoryStorage(initial: Record<string, string> = {}): HistoryStorage & { readonly values: Map<string, string> } {
  const values = new Map(Object.entries(initial))
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) } }
}
/** Focus as a variable: `capture` returns `focused`, and `restore` sets it and records the call. */
export function fakeFocus(initial: unknown = 'editor') {
  const state = { focused: initial, restored: [] as unknown[] }
  const adapter: FocusAdapter = { capture: () => state.focused, restore: target => { state.focused = target; state.restored.push(target) } }
  return { adapter, state }
}
/** Timers that run only when the test says so; `advance` runs every timer due by then, in order. */
export function manualTimers() {
  let now = 0, next = 1
  const pending = new Map<number, { at: number; callback: () => void }>()
  const timers: Timers = { setTimeout: (callback, ms) => { pending.set(next, { at: now + ms, callback }); return next++ }, clearTimeout: handle => { pending.delete(handle as number) } }
  const advance = (ms: number) => {
    const until = now + ms
    for (;;) {
      const due = [...pending].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
      if (!due) break
      pending.delete(due[0])
      now = due[1].at
      due[1].callback()
    }
    now = until
  }
  return { timers, pending, advance }
}

/** A stand-in for Monaco's InputMode, which every editor in a page shares, so tests never change the real one. */
export function fakeInputMode(): MonacoInputMode {
  const listeners = new Set<(mode: InputModeName) => void>()
  const target: MonacoInputMode = {
    _inputMode: 'insert', _onDidChangeInputMode: { fire: mode => listeners.forEach(listener => listener(mode)) }, getInputMode: () => target._inputMode,
    onDidChangeInputMode: listener => { listeners.add(listener); return { dispose: () => { listeners.delete(listener) } } }
  }
  return target
}
/** The update half of VariaApi: `push` stands in for main's state pushes, and the commands answer `answer`. */
export function updatesApi(initial: UpdateState = { status: 'idle', currentVersion: '1.0.0', kind: 'nsis', enabled: true }) {
  const listeners = new Set<(state: UpdateState) => void>()
  let current = initial
  const push = (state: UpdateState) => { current = state; listeners.forEach(listener => listener(state)) }
  return {
    pushUpdate: push,
    getUpdateState: vi.fn<VariaApi['getUpdateState']>(async () => ({ ok: true, value: current })),
    onMainWindowHidden: vi.fn<VariaApi['onMainWindowHidden']>(() => () => {}),
    onUpdateState: vi.fn<VariaApi['onUpdateState']>(callback => { listeners.add(callback); return () => { listeners.delete(callback) } }),
    checkForUpdates: vi.fn<VariaApi['checkForUpdates']>(async () => ({ ok: true, value: current })),
    downloadUpdate: vi.fn<VariaApi['downloadUpdate']>(async () => ({ ok: true, value: current })),
    restartToUpdate: vi.fn<VariaApi['restartToUpdate']>(async () => ({ ok: true, value: current.status === 'ready' })),
    openReleasesPage: vi.fn<VariaApi['openReleasesPage']>(async () => ({ ok: true, value: undefined })),
    openProductLink: vi.fn<VariaApi['openProductLink']>(async () => ({ ok: true, value: undefined })),
    openProductDocument: vi.fn<VariaApi['openProductDocument']>(async () => ({ ok: true, value: undefined })),
    getDiagnostics: vi.fn<VariaApi['getDiagnostics']>(async () => ({
      ok: true,
      value: { appVersion: '0.10.1', electronVersion: '45.0.0', nodeVersion: '24.0.0', platform: process.platform, arch: process.arch, backend: 'Status: ready', events: [], dropped: 0 }
    }))
  }
}

/**
 * The renderer's services and every command contribution, wired as createWorkbench does but with fake IPC and a fake
 * shell host, so command enablement can be tested in Node.
 */
export function workbenchFixture(options: { placeFocus?: (place: () => void) => void; ssisHost?: SsisShellHost; launchCapacity?: LaunchCapacity; platform?: Platform; modal?: () => boolean; storage?: HistoryStorage; timers?: Timers; settings?: Partial<SettingsValues>; recovery?: RecoveryEntry[]; helpFocus?: (id: string) => void; startupReady?: Promise<void>; activeElement?: () => Element | null; windowsClient?: boolean; remote?: RemoteViews; statementPreview?: StatementPreviewService; holds?: (tabId: string) => boolean } = {}) {
  // The app places the focus on the next frame, once the change is drawn; here at once, unless a test holds it back.
  const placeFocus = options.placeFocus ?? (place => place())
  // Settings apply to documents as createWorkbench applies them; `settings` exists before the first document does.
  const doc = documentFixture({ ...settingsDocumentOptions(() => settings.getSnapshot().values), target: id => targets.targetForConnection(id), server: id => connections.get(id)?.server,
    provider: id => { const connection = connections.get(id); return connection ? connection.providerId ?? 'sqlserver' : undefined },
    database: id => connections.get(id)?.database,
    providerChanged: document => { notifications.notify(providerSwitchToast(document)) } })
  /** What query.session.state answers for each tab's session: its @@TRANCOUNT, or 'unchecked'; a tab without one has no session. */
  const sessionStates = new Map<string, number | 'unchecked'>()
  const bindingListeners = new Set<Parameters<VariaApi['onConnectionBindingsChanged']>[0]>()
  const api = {
    ...doc.api,
    onConnectionBindingsChanged: vi.fn<VariaApi['onConnectionBindingsChanged']>(listener => { bindingListeners.add(listener); return () => { bindingListeners.delete(listener) } }),
    pushConnectionBindings: (update: Parameters<Parameters<VariaApi['onConnectionBindingsChanged']>[0]>[0]) => { for (const listener of bindingListeners) listener(update) },
    connect: vi.fn<VariaApi['connect']>(async () => ({ ok: false, error: 'No connection response configured in this fixture.' })),
    changePassword: vi.fn<VariaApi['changePassword']>(async () => ({ ok: false, error: 'No password change response configured in this fixture.' })),
    disconnect: vi.fn<VariaApi['disconnect']>(async () => ({ ok: true, value: { disconnected: true } })),
    cancelConnectionRequests: vi.fn<VariaApi['cancelConnectionRequests']>(async ids => ({ ok: true, value: { cancelled: ids.length } })),
    acceptConnectionRequest: vi.fn<VariaApi['acceptConnectionRequest']>(async () => ({ ok: true, value: { accepted: true, retained: true } })),
    loadConnectionLibrary: vi.fn<VariaApi['loadConnectionLibrary']>(async () => ({
      ok: true,
      value: { library: { version: 1, profiles: [] }, savedPasswords: [], windowsIdentity: 'CONTOSO\\reader', passwordStorage: { available: true }, bigQuery: { profiles: [] } }
    })),
    pruneConnectionTargets: vi.fn<VariaApi['pruneConnectionTargets']>(async ids => ({ ok: true, value: { pruned: ids.length } })),
    execute: vi.fn<QueryApi['execute']>(async () => ({ ok: true, value: queryOutput })),
    parseQuery: vi.fn<VariaApi['parseQuery']>(async () => ({ ok: true, value: { status: 'completed', messages: [{ text: 'Commands completed successfully.', kind: 'info' }], messagesTruncated: false, completedBatches: 1, totalBatches: 1, elapsedMs: 1, completedAt: '2026-01-01T00:00:00.0000000+00:00', database: 'master' } })),
    estimatePlan: vi.fn<VariaApi['estimatePlan']>(async () => ({ ok: true, value: { plans: [], database: 'master' } })),
    copyResults: vi.fn<VariaApi['copyResults']>(async () => ({ ok: true, value: { rows: 0, bytes: 0, truncatedCells: 0, partial: false, capped: 0 } })),
    saveResults: vi.fn<VariaApi['saveResults']>(async () => ({ ok: true, value: null })),
    cancelResultsJob: vi.fn<VariaApi['cancelResultsJob']>(async () => ({ ok: true, value: { cancelled: true } })),
    onResultsJob: vi.fn<VariaApi['onResultsJob']>(() => () => {}),
    onActionProgress: vi.fn<VariaApi['onActionProgress']>(() => () => {}),
    onExplorerIndexProgress: vi.fn<VariaApi['onExplorerIndexProgress']>(() => () => {}),
    explorerIndex: vi.fn<VariaApi['explorerIndex']>(async () => ({ ok: true, value: { status: { state: 'ready', databases: 0, indexed: 0, objects: 0, modules: 0, cut: 0, skipped: [], definitions: true }, elapsedMs: 0 } })),
    explorerIndexStatus: vi.fn<VariaApi['explorerIndexStatus']>(async () => ({ ok: true, value: { status: { state: 'none', databases: 0, indexed: 0, objects: 0, modules: 0, cut: 0, skipped: [], definitions: true }, elapsedMs: 0 } })),
    explorerSearch: vi.fn<VariaApi['explorerSearch']>(async () => ({ ok: true, value: { hits: [], total: 0, partial: false, elapsedMs: 0, index: { state: 'ready', databases: 0, indexed: 0, objects: 0, modules: 0, cut: 0, skipped: [], definitions: true } } })),
    cancel: vi.fn<VariaApi['cancel']>(async () => ({ ok: true, value: { cancelled: true } })),
    openSqlFiles: vi.fn<VariaApi['openSqlFiles']>(async () => ({ ok: true, value: { files: [], errors: [] } })),
    releaseSqlFile: vi.fn<VariaApi['releaseSqlFile']>(async () => ({ ok: true, value: undefined })),
    settleSessionDocument: vi.fn<VariaApi['settleSessionDocument']>(async () => ({ ok: true, value: undefined })),
    confirmClose: vi.fn<VariaApi['confirmClose']>(async () => ({ ok: true, value: 'discard' })),
    confirmOpenConnections: vi.fn<VariaApi['confirmOpenConnections']>(async () => ({ ok: true, value: false })),
    hotExit: false,
    keepSession: vi.fn<VariaApi['keepSession']>(async () => ({ ok: true, value: undefined })),
    closeWindow: vi.fn<VariaApi['closeWindow']>(async () => {}),
    closeWindowCancelled: vi.fn<VariaApi['closeWindowCancelled']>(),
    // Nothing to ask unless a test says otherwise; answers Cancel when asked.
    confirmSessions: vi.fn<VariaApi['confirmSessions']>(async () => ({ ok: true, value: 'cancel' })),
    // Object action confirmations answer Cancel unless a test says otherwise.
    confirmAction: vi.fn<VariaApi['confirmAction']>(async () => ({ ok: true, value: 'cancel' })),
    setLongRuns: vi.fn<VariaApi['setLongRuns']>(async () => ({ ok: true, value: undefined })),
    querySessionState: vi.fn<VariaApi['querySessionState']>(async sessionId => {
      const state = sessionStates.get(sessionId)
      return state === undefined ? { ok: false, error: 'This query has no open SQL session.', code: 'SESSION_CLOSED' } : { ok: true, value: state === 'unchecked' ? { transactionCount: 0, checked: false } : { transactionCount: state, checked: true } }
    }),
    setResultVisibility: vi.fn<VariaApi['setResultVisibility']>(async params => ({ ok: true, value: { visible: params.visible.length, applied: true } })),
    databases: vi.fn<VariaApi['databases']>(async () => ({ ok: true, value: [] })),
    previewTheme: vi.fn<VariaApi['previewTheme']>(async () => ({ ok: true, value: null })),
    setThemePreference: vi.fn<VariaApi['setThemePreference']>(async () => ({ ok: false, error: 'Not in this fixture.' })),
    createCustomTheme: vi.fn<VariaApi['createCustomTheme']>(async () => ({ ok: true, value: undefined })),
    runRole: vi.fn<VariaApi['runRole']>(async () => ({ ok: true, value: undefined })),
    clearEntraTokenCache: vi.fn<VariaApi['clearEntraTokenCache']>(async () => ({ ok: true, value: true })),
    clearSavedSearchIndexes: vi.fn<VariaApi['clearSavedSearchIndexes']>(async () => ({ ok: true, value: { files: 0, bytes: 0, kept: 0 } })),
    searchIndexStorage: vi.fn<VariaApi['searchIndexStorage']>(async () => ({ ok: true, value: { available: true } })),
    writeClipboardText: vi.fn<VariaApi['writeClipboardText']>(async () => ({ ok: true, value: undefined })),
    bigQueryJob: vi.fn<VariaApi['bigQueryJob']>(async () => ({ ok: false, error: 'Not in this fixture.', code: 'BACKEND_ERROR' })),
    bigQueryCancelJob: vi.fn<VariaApi['bigQueryCancelJob']>(async () => ({ ok: true, value: { cancelled: true } })),
    // The Activity Monitor's session actions: an ended session and an untried kill unless a test says otherwise.
    activityDetails: vi.fn<VariaApi['activityDetails']>(async params => ({ ok: true, value: { sessionId: params.sessionId, state: 'ended', elapsedMs: 1 } })),
    activityKill: vi.fn<VariaApi['activityKill']>(async () => ({ ok: true, value: { results: [], elapsedMs: 1 } })),
    activitySessionPlan: vi.fn<VariaApi['activitySessionPlan']>(async params => ({ ok: true, value: { sessionId: params.sessionId, mode: params.mode, state: 'noRequest', elapsedMs: 1 } })),
    activityBufferPoolSnapshot: vi.fn<VariaApi['activityBufferPoolSnapshot']>(async () => ({ ok: true, value: { databases: [], totalCachedMb: 0, totalDirtyMb: 0, totalFreeSpaceMb: 0, totalPages: 0, truncated: false, elapsedMs: 1 } })),
    deadlocksList: vi.fn<VariaApi['deadlocksList']>(async () => ({ ok: true, value: { state: 'empty', entries: [], elapsedMs: 1 } })),
    deadlocksGet: vi.fn<VariaApi['deadlocksGet']>(async params => ({ ok: true, value: { state: 'notFound', deadlockId: params.deadlockId, elapsedMs: 1 } })),
    cancelActivity: vi.fn<VariaApi['cancelActivity']>(async requestIds => ({ ok: true, value: { cancelled: requestIds.length } })),
    queryStoreQuery: vi.fn<VariaApi['queryStoreQuery']>(async params => ({ ok: true, value: { operation: params.operation, database: params.database, elapsedMs: 1 } })),
    cancelQueryStore: vi.fn<VariaApi['cancelQueryStore']>(async requestIds => ({ ok: true, value: { cancelled: requestIds.length } })),
    revealSqlFile: vi.fn<VariaApi['revealSqlFile']>(async () => ({ ok: true, value: undefined })),
    tableColumns: vi.fn<VariaApi['tableColumns']>(async () => ({ ok: true, value: { columns: [{ name: 'Id', dataType: 'int' }, { name: 'CustomerName', dataType: 'nvarchar' }], truncated: false } })),
    explorerChildren: vi.fn<VariaApi['explorerChildren']>(async params => ({ ok: true, value: explorerAnswer(params) })),
    explorerPeek: vi.fn<VariaApi['explorerPeek']>(async () => ({ ok: true, value: { facts: {}, elapsedMs: 1 } })),
    explorerPeekDependencies: vi.fn<VariaApi['explorerPeekDependencies']>(async () => ({ ok: true, value: { uses: [], usedBy: [], elapsedMs: 1 } })),
    explorerCancel: vi.fn<VariaApi['explorerCancel']>(async requestIds => ({ ok: true, value: { cancelled: requestIds.length } })),
    // A script naming the object and verb, from the object's database (master for databases and server objects).
    scriptObjects: vi.fn<VariaApi['scriptObjects']>(async params => {
      const [object] = params.targets
      return { ok: true, value: { text: `-- ${params.verb} ${[object.schema, object.name].filter(Boolean).join('.')}`, database: object.database ?? 'master', warnings: [], commands: 1, elapsedMs: 1 } }
    }),
    cancelScripting: vi.fn<VariaApi['cancelScripting']>(async requestIds => ({ ok: true, value: { cancelled: requestIds.length } })),
    // Delete Object's row for the object, or a database rename's facts (no other session); actions succeed with one done step.
    describeObject: vi.fn<VariaApi['describeObject']>(async params => params.dialog === 'renameDatabase'
      ? { ok: true, value: { renameDatabase: { name: params.target.name!, identity: { id: 7, created: '2026-01-02T03:04:05.000' }, userAccess: 0, sessions: 0, withTransaction: 0, loginsDefaulting: 0, canClose: true, connections: [params.connectionId] }, elapsedMs: 1 } }
      : ({
      ok: true, value: { deleteTarget: { name: [params.target.schema, params.target.name].filter(Boolean).join('.'), type: kindSpecs[params.target.kind].title, owner: 'dbo', warnings: [], dependentsTruncated: false }, elapsedMs: 1 }
    })),
    scriptObjectAction: vi.fn<VariaApi['scriptObjectAction']>(async params => ({ ok: true, value: { text: `-- ${params.action} ${params.target.name}`, database: params.action === 'createTable' ? params.target.name : params.action === 'createDatabase' ? 'master' : params.target.database ?? 'master', warnings: [] } })),
    agentProfile: vi.fn<VariaApi['agentProfile']>(async () => ({ ok: true, value: { elapsedMs: 1, error: { code: 'NOT_SUPPORTED', message: 'No Agent here.', retryable: false } } })),
    agentHistoryMessage: vi.fn<VariaApi['agentHistoryMessage']>(async () => ({ ok: true, value: { message: '', elapsedMs: 1 } })),
    agentErrorLogs: vi.fn<VariaApi['agentErrorLogs']>(async () => ({ ok: true, value: { logs: [{ archive: 0, date: '2026-11-22T14:31:00' }, { archive: 1, date: '2026-11-13T07:48:00' }], archives: true, elapsedMs: 1 } })),
    agentCounterValues: vi.fn<VariaApi['agentCounterValues']>(async () => ({ ok: true, value: { values: [], elapsedMs: 1 } })),
    ...(() => {
      let stored: readonly SuspendSnapshot[] = []
      return {
        loadAgentSuspendSnapshots: vi.fn<VariaApi['loadAgentSuspendSnapshots']>(async () => ({ ok: true, value: { snapshots: [...stored] } })),
        saveAgentSuspendSnapshot: vi.fn<VariaApi['saveAgentSuspendSnapshot']>(async snapshot => {
          const result = upsertSnapshot(stored, snapshot)
          if (!result.ok) return { ok: false as const, error: result.error }
          stored = result.snapshots
          return { ok: true, value: { snapshot, snapshots: [...stored], pruned: result.pruned } }
        }),
        removeAgentSuspendSnapshot: vi.fn<VariaApi['removeAgentSuspendSnapshot']>(async id => {
          stored = stored.filter(item => item.id !== id)
          return { ok: true, value: [...stored] }
        })
      }
    })(),
    executeObjectAction: vi.fn<VariaApi['executeObjectAction']>(async () => ({ ok: true, value: { steps: [{ status: 'done', title: 'Drop the object' }], messages: [], elapsedMs: 1 } })),
    cancelObjectActions: vi.fn<VariaApi['cancelObjectActions']>(async requestIds => ({ ok: true, value: { cancelled: requestIds.length } })),
    // Create Catalog: a server without a catalog and with CLR off; creating it succeeds.
    catalogSetupSsis: vi.fn<VariaApi['catalogSetupSsis']>(async () => ({ ok: true, value: { setup: { catalog: 'SSISDB', clrEnabled: false, startupDefault: false,
      backupFile: 'C:\\SSIS\\Binn\\SSISDBBackup.bak', dataFile: 'C:\\Data\\SSISDB.mdf', logFile: 'C:\\Data\\SSISDB.ldf' }, elapsedMs: 1 } })),
    executeSsis: vi.fn<VariaApi['executeSsis']>(async () => ({ ok: true, value: { steps: [{ status: 'done', title: 'Restore the catalog database' }], elapsedMs: 1 } })),
    // No catalog unless a test says otherwise.
    executionSsis: vi.fn<VariaApi['executionSsis']>(async () => ({ ok: true, value: { elapsedMs: 1, error: { code: 'CATALOG_MISSING', message: 'The SSIS Catalog does not exist on this server.', retryable: false } } })),
    packageRunsSsis: vi.fn<VariaApi['packageRunsSsis']>(async () => ({ ok: true, value: { elapsedMs: 1, error: { code: 'CATALOG_MISSING', message: 'The SSIS Catalog does not exist on this server.', retryable: false } } })),
    describeSsis: vi.fn<VariaApi['describeSsis']>(async () => ({ ok: true, value: { elapsedMs: 1, error: { code: 'CATALOG_MISSING', message: 'The SSIS Catalog does not exist on this server.', retryable: false } } })),
    cancelSsis: vi.fn<VariaApi['cancelSsis']>(async requestIds => ({ ok: true, value: { cancelled: requestIds.length } })),
    listSsisExecutePresets: vi.fn<VariaApi['listSsisExecutePresets']>(async () => ({ ok: true, value: [] })),
    saveSsisExecutePreset: vi.fn<VariaApi['saveSsisExecutePreset']>(async input => ({ ok: true, value: { ...input, id: input.id ?? '00000000-0000-4000-8000-000000000001', updatedAt: new Date().toISOString() } })),
    deleteSsisExecutePreset: vi.fn<VariaApi['deleteSsisExecutePreset']>(async () => ({ ok: true, value: { deleted: true } })),
    checkSqlFiles: vi.fn<VariaApi['checkSqlFiles']>(async () => ({ ok: true, value: [] })),
    reloadSqlFile: vi.fn<VariaApi['reloadSqlFile']>(async () => ({ ok: false, error: 'Not in this fixture.' })),
    confirmReload: vi.fn<VariaApi['confirmReload']>(async () => ({ ok: true, value: 'no' })),
    formatSql: vi.fn<VariaApi['formatSql']>(async req => ({
      ok: true,
      value: {
        dialect: req.dialect === 'bigquery' ? 'bigquery' : 'sqlserver',
        formattedSql: req.sql,
        changed: false,
        wouldChange: false,
        aborted: false,
        report: {
          verified: true,
          idempotent: true,
          changed: false,
          wouldChange: false,
          lintOnly: false,
          aborted: false,
          linesOverWidth: 0,
          changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
          inactiveRules: [],
          conflicts: [],
          skippedSpans: [],
          ambiguousColumns: [],
          directivesSeen: [],
          sentinelsMasked: 0
        }
      }
    })),
    ...recentFilesApi(),
    ...recoveryApi(options.recovery),
    ...settingsApi(options.settings),
    ...backendApi(),
    ...updatesApi()
  }
  const { documents, events } = doc
  // Seeded values apply at once, as if main had answered before the workbench was created.
  const settings = new SettingsService(api, { ...defaultSettings, ...options.settings })
  settings.subscribe(() => documents.refreshOptions())
  const connectionTargets = new ConnectionTargetService(), connections = new ConnectionService(connectionTargets), editorOptions = new EditorOptionsService(settings), shellOptions = new ShellOptionsService(settings), panes = new PaneService(), ssisPanes = new SsisPaneService()
  const editorSelections = new EditorSelectionService(callback => { callback() })
  const bookmarks = new BookmarkService(documents, events), editorDialogs = new EditorDialogs(), tabRename = new TabRenameService(documents)
  const editorGroups = new EditorGroupService(documents)
  // Monaco's command and keybinding registries, for the editor chords the bridge registers.
  const monaco = { editor: { registerCommand: vi.fn<BridgeMonaco['editor']['registerCommand']>(() => ({ dispose: vi.fn() })), addKeybindingRules: vi.fn<BridgeMonaco['editor']['addKeybindingRules']>(() => ({ dispose: vi.fn() })) } }
  const explorerPins = new ExplorerPinsService({})
  const connectionFolders = new ConnectionFoldersService({})
  const explorer = new ExplorerService({
    api, connections, events, schedule: callback => callback(), ...(options.timers ? { timers: options.timers } : {}),
    groupBySchema: { get: () => settings.get('objectExplorer.groupBySchema'), subscribe: settings.subscribe },
    groupConnectionsByFolder: { get: () => settings.get('objectExplorer.groupConnectionsByFolder'), subscribe: settings.subscribe },
    pins: explorerPins,
    connectionFolders,
    // The Agent node's service verbs need Varia on Windows (AG-2); a test asks for it.
    ...(options.windowsClient ? { windowsClient: true } : {})
  })
  const databaseList = new DatabaseListService(api, connections, events)
  const backend = new BackendStateService(api, connections)
  const resultClient = fakeResultClient()
  // Use the native visibility signal for both output and the fixture's generation 1 grids.
  const mainPage = mainWindowPage(api)
  const resultVisibility = new ResultVisibilityService({ send: params => api.setResultVisibility(params), generation: () => 1, onGeneration: listener => resultClient.onGeneration(listener),
    onBackendState: listener => api.onBackendState(listener), mainPage })
  const output = new QueryOutputService()
  const results = new ResultsService({ output, client: resultClient, api, events, documents, remote: options.remote, frame: callback => callback(), timers: options.timers ?? browserTimers, newId: () => crypto.randomUUID(),
    sortText: () => settings.get('queryResults.grid.sortText'), onSortTextChange: settings.subscribe,
    layout: () => settings.get('queryResults.grid.layout'), onLayoutChange: settings.subscribe,
    cellPreview: { get: () => settings.get('queryResults.grid.cellPreview'), subscribe: settings.subscribe } })
  const highlights = new HighlightsService(results, { timers: options.timers ?? browserTimers })
  const compare = new CompareService(results)
  const pivot = new PivotService(results)
  const sampleDialog = new SampleDialogService(results)
  const resultsSearch = new ResultsSearchService({ results, timers: options.timers ?? browserTimers })
  const queries = new QueryService(documents, api, id => connections.get(id), events, results, undefined, undefined, () => settings.getSnapshot().values)
  const unsavedReview = new UnsavedReviewService()
  const files = new FileService(documents, queries, api, {
    reviewUnsaved: unsavedReview.ask,
    autoReload: () => settings.getSnapshot().values['environment.documents.autoReload'],
    hotExit: (final = true) => api.hotExit ? keptSession(documents, id => connections.get(id)?.server, {
      pinnedOnly: !settings.get('environment.documents.hotExit'), connectionTargets, assertConnectionsReady: () => connections.assertCheckpointReady(final)
    }) : undefined
  })
  const recentFiles = new RecentFilesService(api)
  // AutoRecover's timer runs only when a test advances it.
  const recoveryTimers = manualTimers()
  const recovery = new RecoveryService({ api, documents, queries, files, settings, warn: message => commands.reportWarning(message), timers: recoveryTimers.timers, server: id => connections.get(id)?.server,
    ...recoveryTargetBindings(connectionTargets),
    restoredJobs: (tabId, jobs) => queries.restoreJobs(tabId, jobs) })
  const resultSelection = new ResultSelectionService(results)
  const targets = new TargetService(documents, queries, connections, files, connectionTargets)
  const targetIdOf = (connectionId: string) => targets.targetForConnection(connectionId)
  const connectionReady = Promise.resolve()
  const startup = options.startupReady ? bindStartupReconnect({ api, connections, documents, targets, backend, settings, ready: options.startupReady }) : undefined
  const startupReconnect = startup?.scheduler ?? new StartupReconnectService(connectionTargets, async () => ({}), () => settings.get('environment.connections.autoReconnect'))
  const connectionPruning = bindConnectionPruning({ registry: connectionTargets, documents, api, ready: connectionReady })
  const platform = options.platform ?? 'win32', focus = fakeFocus()
  const quickInput = new QuickInputService(focus.adapter, options.timers)
  const focused = { panel: '' as '' | 'explorer' | 'editor' }
  // The focused element is a stand-in whose pane is `focused.panel`, so tests can put focus in Object Explorer.
  const activeElement = options.activeElement ?? (() => focused.panel ? { matches: () => false, closest: (selector: string) => selector === '[data-pane]' ? { getAttribute: () => focused.panel } : null } as unknown as Element : null)
  settings.setReporter((message, kind) => kind === 'warning' ? commands.reportWarning(message) : commands.reportError(message))
  const scriptingOptions = { getSnapshot: () => ({ options: scriptingOptionsFrom(settings.getSnapshot().values) }), subscribe: settings.subscribe }
  const focusEditor = vi.fn()
  const scripting = new ScriptingService({ api, documents, files, connections, options: scriptingOptions, warn: (key, message) => scriptWarnings(notifications)(key, message), focusEditor, schedule: callback => callback(), ...(options.timers ? { timers: options.timers } : {}) })
  // As the workbench wires it: Database Properties documents follow a database a dialog took offline or brought online, or deleted.
  const dialogs = new ObjectDialogService({
    api, get starts() { return starts }, connections, explorer, documents, files, focusEditor,
    databaseState: (connectionId, database, offline) => properties.databaseStateChanged(connectionId, database, offline),
    recheckSessions: (connectionId, database, tabs) => databaseHooks.recheckSessions(connectionId, database, [], tabs),
    databaseGone: gone => databaseGone(gone), tabNames: ids => queries.tabNames(ids)
  })
  const longRuns = new LongRunService({ api })
  const explorerLongRuns = explorer.useLongRuns(longRuns)
  const disconnectPrompts = new DisconnectPromptService()
  const disconnectCoordinator = createDisconnectCoordinator({
    connectionTargets, documents, queries, files, longRuns, api, prompts: disconnectPrompts, closeRunningJob: () => settings.get('queryExecution.bigQuery.closeRunningJob'),
    detached: (targetId, handle) => targets.detached(targetId, handle),
    closeQueries: plan => files.closeDisconnectedQueries(plan, approved => documents.closeDisconnectedQueries(approved))
  })
  const ssisCatalog = new CreateCatalogService({ api, connections, explorer, longRuns })
  const designers = new TableDesignerService({ api, documents, files, connections, explorer, targetIdOf,
    notices: { notify: toast => notifications.notify(toast), dismissByKey: (key, options) => notifications.dismissByKey(key, options) } })
  const ssisProperties = new SsisPropertiesService({ api, documents, connections, targetIdOf, notify: toast => { notifications.notify(toast) } })
  const ssisCatalogProperties = new CatalogPropertiesService({ api, documents, files, connections, targetIdOf, focusEditor })
  const properties = new DatabasePropertiesService({
    recheckSessions: (connectionId, database) => databaseHooks.recheckSessions(connectionId, database),
    api, documents, files, connections, explorer, targetIdOf, focusEditor, close: id => { void files.close(id) }, ...(options.timers ? { timers: options.timers } : {}) })
  const tableProperties = new TablePropertiesService({ api, documents, files, connections, targetIdOf, scriptingOptions, results, focusEditor, ...(options.timers ? { timers: options.timers } : {}) })
  const newDatabase = new NewDatabaseService({ api, documents, files, connections, explorer, longRuns, focusEditor, targetIdOf,
    focusProblem: id => { if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => focusNewDatabaseProblem(id)) }, ...(options.timers ? { timers: options.timers } : {}) })
  const actionProgress = new ActionProgressService(api)
  const restore = new RestoreService({ api, documents, files, connections, longRuns, progress: actionProgress, explorer, transactions: queries,
    recheckSessions: (connectionId, database) => databaseHooks.recheckSessions(connectionId, database), focusEditor, targetIdOf, now: () => new Date(2026, 9, 30, 12, 0, 0), ...(options.timers ? { timers: options.timers } : {}) })
  // Activity Monitors subscribe through a stand-in for LiveService that records each view.
  const liveViews = fakeLiveViews()
  const activity = new ActivityMonitorService({ api, documents, connections, live: liveViews, targetIdOf, owner: id => documentOwner(id, documents, panes), settings: () => settings.getSnapshot().values,
    openJob: (connectionId, name) => { jobDocuments.openJob(connectionId, name, 'history') },
    openPlan: (xml, title, connectionId, database) => {
      documents.openText({ name: title, text: xml, kind: 'sqlplan', connectionId, database })
      documents.focusActive()
    },
    notify: (kind, message) => {
      notifications.notify({ severity: kind, message })
    },
    toast: toast => { notifications.notify(toast) } })
  const workspace = new WorkspaceService({ settings })
  const page = { hidden: () => false, workspaceHidden: workspace.sqlHidden.hidden, subscribe: workspace.sqlHidden.subscribe }
  const live = { ...fakeLive(), page, pageHidden: page.hidden, workspaceHidden: page.workspaceHidden }
  const ssisPlaces = new SsisPlacesService({ api })
  const operations = new SsisOperationsService({
    api, documents, panes, groups: editorGroups, live, places: ssisPlaces, connections, settings, targetIdOf,
    notify: toast => { notifications.notify(toast) }
  })
  const launchCapacity = options.launchCapacity ?? new LaunchCapacity()
  const notifications = new NotificationService(options.timers ? { timers: options.timers } : {})
  const agentJobs = new AgentJobStatusService({ launchCapacity, api, live, connections, notify: toast => { notifications.notify(toast) } })
  const starts = createAgentJobStarts({ launchCapacity, api, status: agentJobs, connections, notifications, workspace }, documents, () => jobActivity)
  const stopTargetMigration = followMergedTargets(targets, starts, () => fleetJobActivity)
  const suspendSnapshots = new SuspendSnapshotService(api)
  const jobActivity = new JobActivityService({ api, documents, panes, live, connections, targetIdOf, explorer, longRuns, suspendSnapshots, starts, focus: id => { if (typeof document !== 'undefined') focusWhenDrawn(placeFocus, () => focusJobActivity(id)) }, jobChanged: (connectionId, id, name) => jobDocuments.jobChanged(connectionId, id, name), categoriesChanged: connectionId => categoriesChanged(explorer, jobCategories, connectionId) })
  const ssisCandidates = new SsisCandidateService({
    api, documents, panes, groups: editorGroups, connections, targetIdOf,
    notify: toast => { notifications.notify(toast) }
  })
  const agentRuns = new AgentRunService({
    api, documents, connections, targetIdOf, live, panes, groups: editorGroups,
    notify: toast => { notifications.notify(toast) },
    viewActivity: (connectionId, jobId, jobName) => jobActivity.viewRunActivity(connectionId, jobId, jobName),
    focus: id => { if (typeof document !== 'undefined') focusAgentRun(id) }
  })
  const fleetJobActivity = new FleetJobActivityService({ api, documents, panes, live, connections, settings, suspendSnapshots, starts, notifications, focus: id => { if (typeof document !== 'undefined') focusFleetJobs(id) } })
  const jobDocuments = new JobDocumentService({ api, starts, documents, files, connections, notices: notifications, live, targetIdOf, openQuery: (sql, name, connectionId, database) => { documents.newQuery(sql, name, connectionId, database) }, ...(options.timers ? { timers: options.timers } : {}) })
  const agentObjectOptions = { api, documents, files, connections, notices: notifications, targetIdOf, ...(options.timers ? { timers: options.timers } : {}) }
  const alertDocuments = new AlertOperatorDocumentService(alertSpec, { ...agentObjectOptions, focus: id => { focusAgentObject('alert', id) } })
  const operatorDocuments = new AlertOperatorDocumentService(operatorSpec, { ...agentObjectOptions, focus: id => { focusAgentObject('operator', id) } })
  const operatorsDocuments = new AlertOperatorDocumentService(operatorsSpec, { ...agentObjectOptions, focus: id => { focusAgentObject('operators', id) } })
  const schedules = new SchedulesService({ api, documents, connections, notices: notifications, targetIdOf, openJob: (connectionId, name) => { jobDocuments.openJob(connectionId, name) }, focus: (id, target) => { if (typeof document !== 'undefined') placeFocus(() => focusSchedules(id, target)) } })
  const proxyDocuments = new ProxyDocumentService({ ...agentObjectOptions, focus: id => { focusAgentObject('proxy', id) } })
  const credentialDocuments = new CredentialDocumentService({ ...agentObjectOptions, focus: id => { focusAgentObject('credential', id) } })
  const logViewerRecycled = vi.fn<(connectionId: string) => void>()
  const logViewerServerRecycled = vi.fn<(connectionId: string) => void>()
  const logViewerAgentProperties = vi.fn<(connectionId: string) => void>()
  const logViewer = new LogViewerService({ api, documents, panes, live, connections, notices: notifications, targetIdOf, focus: focusLogViewer, recycled: logViewerRecycled, serverRecycled: logViewerServerRecycled, agentProperties: logViewerAgentProperties })
  const overviewFixes = {
    failedJobs: vi.fn<AgentOverviewFixes['failedJobs']>(), jobsView: vi.fn<NonNullable<AgentOverviewFixes['jobsView']>>(),
    alerts: vi.fn<NonNullable<AgentOverviewFixes['alerts']>>(), changeOwner: vi.fn<AgentOverviewFixes['changeOwner']>(),
    openJob: vi.fn<AgentOverviewFixes['openJob']>(), agentProperties: vi.fn<AgentOverviewFixes['agentProperties']>(),
    recommendedAlerts: vi.fn<AgentOverviewFixes['recommendedAlerts']>(), schedules: vi.fn<AgentOverviewFixes['schedules']>(),
    startAgent: vi.fn<AgentOverviewFixes['startAgent']>()
  }
  const agentOverview = new AgentOverviewService({ documents, panes, live, connections, notices: notifications, targetIdOf, fixes: overviewFixes, focus: focusAgentOverview })
  const ssisExplorer = new SsisExplorerStatusService({ connections, live, settings, events, visibility: { get: () => panes.getSnapshot().explorer, subscribe: panes.subscribe } })
  const ssisWatched = new SsisWatchedService({ launchCapacity, api, live, connections, operations, notify: toast => { notifications.notify(toast) } })
  const ssisExecute = new SsisExecutePackageService({
    dismissNotice: key => notifications.dismissByKey(key),
    launchCapacity, api, documents, files, connections, targetIdOf, targets, workspace,
    notify: toast => { notifications.notify(toast) },
    onStarted: started => { ssisWatched.watch(started); ssisExplorer.refresh(started.connectionId) },
    onOpenMonitor: (connectionId, executionId, fromNotification) => {
      if (!workspace.switchTo('sql')) throw new Error('Switch to the SQL workspace to view this execution.')
      if (fromNotification) operations.openRunTab(connectionId, executionId)
      else operations.openLaunched(connectionId, executionId)
    }
  })
  const objectSearch = new ObjectSearchService({ api, documents, connections, settings, targetIdOf })
  const inputMode = new InputModeService(fakeInputMode())
  const deadlocks = new DeadlockService(documents, connections, api, notifications, targetIdOf)
  const safetyPrompts = new SafetyPromptService()
  const ssisStudio = new SsisStudioService(api, workspace)
  const ssisDbBridge = new SsisDbStudioBridge({ ssisStudio, workspace, api })
  const ssisDocuments = new SsisDocumentService({ ssisStudio, monaco: monaco as never })
  const ssisEditorGroups = new EditorGroupService(ssisDocuments)
  const ssisCloseSuccessor = ssisDocuments.useCloseSuccessor(id => ssisEditorGroups.successor(id))
  const updates = new UpdateService(api)
  const retainedPlans = new RetainedPlansService()
  const planPreparation = new PlanPreparationCache()
  const planHistory = new PlanHistoryService(documents, retainedPlans, planPreparation, vi.fn())
  const releaseNotes = new ReleaseNotesService(documents, () => updates.getSnapshot().currentVersion, vi.fn())
  const help = new HelpService(documents, options.helpFocus ?? vi.fn()), gestures = new GestureService(platform)
  const releaseHistoryReceipt = vi.fn()
  const queryHistory = new QueryHistoryService({ api, documents, connections, settings, notifications, focus: vi.fn(), releaseReceipt: releaseHistoryReceipt, ...options.holds ? { holds: options.holds } : {} })
  queries.onQueryRecorded = (record, stored) => { void queryHistory.recordExecution(record, stored) }
  const databaseGone = databaseGoneHandler({ documents, properties, notify: toast => { notifications.notify(toast) }, copy: text => { void api.writeClipboardText(text) } })
  const bigQueryPlans = new BigQueryPlanService(documents, { targetIdOf })
  const jobHistory = new JobHistoryService({ api, documents, panes, live, connections, settings, queries, targetIdOf, output, results, notifications, openPlan: params => { bigQueryPlans.open(params); documents.focusActive() } })
  const queryPlans = new QueryPlansService(live, documents, queries, panes, results)
  const unbindOutput = output.bind({
    documents, queries, results, queryPlans, events, editorGroups, workspace, page: mainPage,
    navigate: id => { if (!editorGroups.isPoppedOut(id)) workspace.switchTo('sql'); documents.activate(id); output.raise(id) },
    finish: (id, queryId, show, revision) => revealFinishedOutput({ queries, documents, results }, id, queryId, show, revision)
  })
  panes.bindOutput(output)
  const context = new ContextKeyService({
    platform,
    settings,
    documents,
    queries,
    connections,
    backend,
    editorOptions,
    inputMode,
    output,
    workspace,
    ssisStudio: ssisStudio.context,
    ssisDocuments,
    editorGroups,
    ssisEditorGroups,
    shell: shellOptions,
    quickInput: quickInput.visibility,
    explorer: explorer.context,
    results: results.context,
    resultSets: results.resultSets,
    resultsSteppable: results.steppable,
    resultsTurned: results.turned,
    resultsComparing: results.comparing,
    scripting: scripting.running,
    bookmarks,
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
    startupReconnect,
    activeElement
  })
  const commands = new CommandService({ state: (ws, documentId) => context.getState(ws, documentId), modalOpen: options.modal, held: (id, args) => outputHeld({ documents, menuTargets }, id, args), workspace: () => workspace.active })
  const stopConnectionBindings = api.onConnectionBindingsChanged(update => { if (connections.bindingsChanged(update) && update.warning) commands.reportWarning(update.warning) })
  const bigQueryCost = { getSnapshot: () => new Map(), subscribe: (_listener: () => void) => () => {}, status: (_id: string) => undefined, asksAboveThreshold: (_id: string) => true, thresholdFor: (_id: string) => 10, connectedWith: (_options: unknown, _saved?: boolean) => {}, beforeScript: vi.fn(async (_connectionId: string, _estimate: unknown, _signal?: AbortSignal) => ({ run: true })) }
  const objectDiff = new ObjectDiffService({ api, documents, connections, quickInput, scriptingOptions, notifications, billedGate: (connectionId, estimate, signal) => bigQueryCost.beforeScript(connectionId, estimate, signal), timers: options.timers })
  const queryStore = new QueryStoreService({ documents, connections, targetIdOf, notifications, files, api })
  const databaseHooks = databaseRenameHooks({ documents, queries, connections, targets, properties, followers: [designers, tableProperties, objectSearch, queryStore, objectDiff, explorer] })
  const actions = new ObjectActionService({
    api, explorer, documents, queries, connections, jobDocuments, selectTopCount: () => settings.get('objectExplorer.selectTopRows'),
    report: { error: message => commands.reportError(message), warning: message => commands.reportWarning(message), clear: message => commands.clearError(message), notice: message => notifications.notify({ severity: 'info', message, key: objectActionNoticeKey }) },
    ...(options.timers ? { timers: options.timers } : {}),
    databases: databaseHooks, notify: notice => { notifications.notify(notice) }
  })
  const inspector = new InspectorService({ platform, activeElement })
  const keybindings = new KeybindingService({ platform, commands, context, modalOpen: options.modal ?? (() => false), workspace: () => workspace.active,
    keyArgs: command => {
      if (!actsOnTab(command)) return undefined
      const tabId = (workspace.active === 'ssis' ? ssisEditorGroups : editorGroups).focusedDocument()
      return tabId ? { tabId } : undefined
    },
    editorHasTextFocus: () => false,
    keyDown: event => inspector.keyDown(event.key, event.repeat), keyUp: event => inspector.keyUp(event.key), blur: () => inspector.blur() })
  const host: ShellHost & LayoutCloseHost = {
    disconnect: vi.fn(async () => {}), removeConnection: vi.fn(), reveal: vi.fn(), manageLayouts: vi.fn(), resetLayout: vi.fn(), flushLayout: vi.fn(async () => {}), layoutCloseCancelled: vi.fn(), showConnect: vi.fn(), reconnect: vi.fn(), editEnvironment: vi.fn(), closePane: vi.fn(),
    paneLocation: vi.fn<ShellHost['paneLocation']>(() => 'grid'), dockPaneAt: vi.fn(), tabPaneWith: vi.fn(), movePaneToWindow: vi.fn(), movePaneToMainWindow: vi.fn()
  }
  const history = new CommandHistory(options.storage ?? memoryStorage())
  // tests/theme-picker.test.ts drives a real ThemeService; here the theme commands only need somewhere to go.
  const theme: ThemeController = {
    state: { revision: 0, preference: defaultThemePreference, active: resolveBuiltin('dark'), fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 },
    preview: vi.fn(), endPreview: vi.fn(), receive: vi.fn(), reload: vi.fn(async () => {}), openFolder: vi.fn(async () => {})
  }
  // The menus over these services: resolution, enablement, and activation, without the DOM.
  const menuTargets = new MenuTargetService({ commandEnabled: () => true })
  const jobCategories = new JobCategoriesService({ api })
  const followCategories = followJobCategories(explorer, connections, jobCategories)
  const menus = new MenuService({ platform, commands, context, keybindings, theme, recentFiles, dynamic: { ...stepMenuProviders(jobDocuments), ...jobCategoryMenuProviders(jobCategories, explorer) }, settings: () => settings.getSnapshot().values, focus: focus.adapter, modalOpen: options.modal ?? (() => false), timers: options.timers, keyActsOnTab: event => { const command = keybindings.commandFor(event); return !!command && actsOnTab(command) }, targets: menuTargets, opens: operations.menuOpens, settled: target => target.kind === 'jobHistory' ? jobHistory.readMenuTarget(target) : operations.readMenuTarget(target) })
  const sqlLanguage = { refreshCache: vi.fn(async (_id?: string) => true) }
  const indexCompletion = { refreshCache: vi.fn(async (_id?: string) => true) }
  const sqlDiagnostics = { getSnapshot: () => ({ documents: new Map() }), subscribe: (_listener: () => void) => () => {}, status: (_id: string) => undefined }
  // BigQuery's estimate chip: no estimates (the cost service's own tests cover it).
  const jobDiff = new JobDiffService({ api, documents, connections, quickInput, notifications, focus: focusJobDiff, onPromote: (sourceConnectionId, sourceJobName, destConnectionId, sourceModel, updateDestJobName) => { if (updateDestJobName) jobDocuments.promoteUpdateJob(sourceConnectionId, sourceJobName, destConnectionId, updateDestJobName, sourceModel); else jobDocuments.promoteJob(sourceConnectionId, sourceJobName, destConnectionId, sourceModel) } })
  const sqlFormatting = new SqlFormattingService(
    api,
    settings,
    notifications,
    { pick: opts => quickInput.pick(opts) },
    id => id ? connections.get(id) : undefined,
    undefined,
    () => settings.openDialog('textEditor.sqlFormatting')
  )
  const workbench = {
    sqlFormatting,
    ...options.statementPreview ? { statementPreview: options.statementPreview } : {},
    retainedPlans,
    planHistory,
    sqlLanguage,
    indexCompletion,
    sqlDiagnostics,
    bigQueryCost,
    platform,
    commands,
    context,
    documents,
    queries,
    queryHistory,
    files,
    recentFiles,
    recovery,
    editorOptions,
    shellOptions,
    bookmarks,
    editorDialogs,
    unsavedReview,
    inputMode,
    tabRename,
    editorSelections,
    editorGroups,
    connections,
    backend,
    targets,
    connectionTargets,
    connectionReady,
    startupReconnect,
    disconnectPrompts,
    disconnectCoordinator,
    quickInput,
    keybindings,
    events,
    theme,
    panes,
    output,
    queryPlans,
    ssisPanes,
    ssisDocuments,
    ssisEditorGroups,
    attachLayoutHost: () => ({ dispose: () => {} }),
    ssisStudio,
    menus,
    explorer,
    explorerPins,
    connectionFolders,
    databaseList,
    menuTargets,
    resultSelection,
    results,
    highlights,
    compare,
    pivot,
    sampleDialog,
    resultsSearch,
    settings,
    scripting,
    actions,
    dialogs,
    ssisCatalog,
    longRuns,
    designers,
    ssisProperties,
    ssisCatalogProperties,
    ssisPlaces,
    ssisDbBridge,
    ssisExecute,
    ssisExplorer,
    ssisWatched,
    properties,
    tableProperties,
    newDatabase,
    restore,
    actionProgress,
    notifications,
    updates,
    releaseNotes,
    help,
    gestures,
    activity,
    queryStore,
    deadlocks,
    operations,
    jobHistory,
    bigQueryPlans,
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
    alertDocuments,
    operatorDocuments,
    operatorsDocuments,
    schedules,
    proxyDocuments,
    credentialDocuments,
    objectSearch,
    objectDiff,
    jobDiff,
    inspector,
    workspace
  }
  const contributions = [
    workspaceContribution({ commands, workspace }),
    ssisStudioContribution({ commands, ssisStudio, ssisDocuments }),
    queryContribution(workbench, api),
    filesContribution(workbench, api),
    editorContribution(workbench),
    editingContribution(workbench, monaco),
    languagesContribution(workbench),
    editContribution(workbench, api),
    windowContribution(workbench, api),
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
    windowCloseContribution(workbench, () => host),
    shellContribution(workbench, host, () => options.ssisHost),
    paletteContribution(workbench, history),
    themeContribution(workbench, api, options.timers),
    backendContribution(workbench),
    helpContribution(workbench, api),
    queryHistoryContribution(workbench),
    updatesContribution(workbench, api),
    scriptingContribution(workbench),
    actionsContribution(workbench),
    designerContribution(workbench),
    ssisContribution(workbench),
    activityContribution(workbench),
    queryStoreContribution(workbench),
    deadlocksContribution(workbench),
    agentContribution(workbench),
    jobCategoryContribution({ commands, documents, explorer, jobActivity: workbench.jobActivity, quickInput: workbench.quickInput, categories: jobCategories }),
    bigQueryJobsContribution(workbench),
    agentObjectsContribution(workbench),
    agentProxyContribution(workbench),
    searchContribution(workbench, api),
    settingsContribution(workbench),
    notificationsContribution(workbench),
    inspectorContribution(workbench)
  ]
  /** Starts a query on the active document that stays running until `finish` is called. */
  const startQuery = () => {
    const pending = deferred<Awaited<ReturnType<QueryApi['execute']>>>()
    api.execute.mockReturnValueOnce(pending.promise)
    const running = queries.execute()
    return { finish: async () => { pending.resolve({ ok: true, value: queryOutput }); await running } }
  }
  /** Connects a server as the Connect dialog would. */
  const connect = (info: ConnectionInfo) => connections.add(info, connectionOptions)
  const dispose = () => {
    editorSelections.dispose()
    unbindOutput()
    queryPlans.dispose()
    stopConnectionBindings()
    if (startup) startup.dispose()
    else startupReconnect.dispose()
    connectionPruning.dispose()
    disconnectPrompts.dispose()
    actionProgress.dispose()
    followCategories.dispose()
    jobDocuments.dispose()
    alertDocuments.dispose()
    operatorDocuments.dispose()
    operatorsDocuments.dispose()
    schedules.dispose()
    proxyDocuments.dispose()
    credentialDocuments.dispose()
    recovery.dispose()
    menus.dispose()
    quickInput.dispose()
    contributions.forEach(contribution => contribution.dispose())
    commands.dispose()
    context.dispose()
    files.dispose()
    recentFiles.dispose()
    queries.dispose()
    resultSelection.dispose()
    highlights.dispose()
    compare.dispose()
    pivot.dispose()
    sampleDialog.dispose()
    resultsSearch.dispose()
    results.dispose()
    resultVisibility.dispose()
    explorer.dispose()
    explorerPins.dispose()
    connectionFolders.dispose()
    databaseList.dispose()
    scripting.dispose()
    actions.dispose()
    dialogs.dispose()
    ssisCatalog.dispose()
    explorerLongRuns.dispose()
    longRuns.dispose()
    designers.dispose()
    ssisProperties.dispose()
    ssisCatalogProperties.dispose()
    activity.dispose()
    queryStore.dispose()
    deadlocks.dispose()
    properties.dispose()
    tableProperties.dispose()
    newDatabase.dispose()
    restore.dispose()
    operations.dispose()
    ssisPlaces.dispose()
    ssisDbBridge.dispose()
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
    starts.dispose()
    agentJobs.dispose()
    objectSearch.dispose()
    objectDiff.dispose()
    jobDiff.dispose()
    inspector.dispose()
    bookmarks.dispose()
    editorDialogs.dispose()
    unsavedReview.dispose()
    shellOptions.dispose()
    settings.dispose()
    ssisWatched.dispose()
    ssisExplorer.dispose()
    ssisExecute.dispose()
    notifications.dispose()
    safetyPrompts.dispose()
    ssisCloseSuccessor.dispose()
    ssisDocuments.dispose()
    ssisStudio.dispose()
    workspace.dispose()
    editorGroups.dispose()
    ssisEditorGroups.dispose()
    updates.dispose()
    planHistory.dispose()
    planPreparation.dispose()
    retainedPlans.dispose()
    releaseNotes.dispose()
    help.dispose()
    queryHistory.dispose()
    documents.dispose()
    sqlFormatting.dispose()
    backend.dispose()
    connections.dispose()
    connectionTargets.dispose()
  }
  return {
    ...doc,
    sqlFormatting,
    sqlLanguage,
    indexCompletion,
    bigQueryCost,
    api,
    connections,
    backend,
    editorOptions,
    connectionTargets,
    connectionReady,
    startupReconnect,
    disconnectPrompts,
    disconnectCoordinator,
    editorSelections,
    editorGroups,
    ssisDocuments,
    ssisEditorGroups,
    shellOptions,
    bookmarks,
    editorDialogs,
    unsavedReview,
    monaco,
    panes,
    output,
    queryPlans,
    ssisPanes,
    attachLayoutHost: () => ({ dispose: () => {} }),
    workspace,
    retainedPlans,
    planHistory,
    planPreparation,
    ssisStudio,
    explorer,
    explorerPins,
    connectionFolders,
    databaseList,
    resultSelection,
    results,
    resultsSearch,
    resultClient,
    resultVisibility,
    sampleDialog,
    pivot,
    highlights,
    compare,
    settings,
    scripting,
    actions,
    dialogs,
    ssisCatalog,
    longRuns,
    designers,
    ssisProperties,
    ssisCatalogProperties,
    ssisPlaces,
    ssisDbBridge,
    ssisExecute,
    ssisExplorer,
    ssisWatched,
    properties,
    tableProperties,
    newDatabase,
    restore,
    actionProgress,
    activity,
    queryStore,
    deadlocks,
    liveViews,
    operations,
    jobHistory,
    bigQueryPlans,
    jobActivity,
    ssisCandidates,
    agentRuns,
    fleetJobActivity,
    suspendSnapshots,
    jobDocuments,
    alertDocuments,
    operatorDocuments,
    operatorsDocuments,
    schedules,
    proxyDocuments,
    credentialDocuments,
    logViewer,
    logViewerRecycled,
    logViewerServerRecycled,
    logViewerAgentProperties,
    overviewFixes,
    agentOverview,
    agentJobs,
    starts,
    objectSearch,
    objectDiff,
    jobDiff,
    inspector,
    live,
    focusEditor,
    notifications,
    safetyPrompts,
    updates,
    releaseNotes,
    help,
    gestures,
    queries,
    queryHistory,
    releaseHistoryReceipt,
    files,
    recentFiles,
    recovery,
    recoveryTimers,
    targets,
    context,
    commands,
    keybindings,
    menus,
    menuTargets,
    quickInput,
    focus: focus.state,
    focused,
    history,
    host,
    theme,
    startQuery,
    connect,
    dispose,
    sessionStates
  }
}
/** The contract name sibling tests use: the workbench fixture, with `settings` seeding the stored values. */
export const createTestWorkbench = workbenchFixture

/** What an Agent document's toast says now, if one shows. */
export const documentToast = (notifications: Pick<NotificationService, 'getSnapshot'>, id: string): string | undefined =>
  notifications.getSnapshot().visible.find(toast => toast.key === documentToastKey(id))?.message
/** What it says beside that about unsaved changes a read dropped. */
export const documentLoss = (notifications: Pick<NotificationService, 'getSnapshot'>, id: string): string | undefined =>
  notifications.getSnapshot().visible.find(toast => toast.key === documentLossKey(id))?.message
