import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'
import type { ApiResult, BackendState, BigQueryJobSummary, IndexChangedEvent, OpenedFiles, RecentFile, ResultsJobProgress, RpcMethod, RpcMethods, ShortcutsSnapshot, VariaApi } from '../shared/contracts'
import type { ConnectContext } from '../shared/connections'
import type { ConnectionBindingsChanged } from '../shared/connection-bindings'
import type { CommandId } from '../shared/commands/catalog'
import type { ContextMenuCommand } from '../shared/commands/menus'
import { menuStyleFromArgv } from '../shared/menu-style'
import type { ThemeState } from '../shared/theme/types'
import type { ActionProgress } from '../shared/actions/schema'
import type { ObjectIndexProgress } from '../shared/explorer/search'
import type { SettingsState } from '../shared/settings/schema'
import type { UpdateState } from '../shared/updates'
import type { SsisRecentView, SsisWorkspaceSnapshot } from '../shared/ssis-studio/contracts.ts'
import type { SsisWinFormsActiveSession } from '../shared/ssis-studio/winforms.ts'
import type { SsisExecutionEvent } from '../shared/ssis-studio/execution.ts'
import type { SsisExecutionTargetsSnapshot } from '../shared/ssis-studio/portability.ts'
import type { SsisRemoteHostsSnapshot } from '../shared/ssis-studio/remote-hosts.ts'
import type { SsisRemoteWinFormsEvent } from '../shared/ssis-studio/remote-winforms.ts'
// Bundled into this one file: a sandboxed preload can require only electron and a few Node built-ins.
import { installFileDrop } from './drop'

const request = <M extends RpcMethod>(method: M, params: RpcMethods[M]['params']): Promise<ApiResult<RpcMethods[M]['result']>> => ipcRenderer.invoke('varia:request', method, params)
// The connect methods only: main refuses a context with any other method.
const connectRequest = <M extends 'connections.connect' | 'connections.databases' | 'connections.changePassword'>(method: M, params: RpcMethods[M]['params'], context?: ConnectContext): Promise<ApiResult<RpcMethods[M]['result']>> => ipcRenderer.invoke('varia:request', method, params, context)

// Counted here, where every write from the page passes, so a copy still formatting can tell another text was written.
let clipboardWrites = 0
const api: VariaApi = {
  languageStatus: () => request('language.status', {}),
  languageComplete: params => request('language.complete', params),
  languageHover: params => request('language.hover', params),
  languageDiagnostics: params => request('language.diagnostics', params),
  languageQueryHints: params => request('language.queryHints', params),
  languageDescribeOutput: params => request('language.describeOutput', params),
  languageRefresh: params => request('language.refresh', params),
  languageClose: documentId => request('language.close', { documentId }),
  languageDefinition: params => request('language.definition', params),
  languageCancel: requestIds => ipcRenderer.invoke('varia:language-cancel', { requestIds }),
  parsePlan: xml => request('plans.parse', { xml }),
  estimatePlan: params => request('plans.estimate', params),
  platform: process.platform,
  setMenuState: state => { ipcRenderer.send('varia:menu-state', state) },
  runRole: (role, reloadPins, targetWindow) => ipcRenderer.invoke('varia:run-role', reloadPins ? { role, ...reloadPins } : targetWindow ? { role, targetWindow } : role),
  refreshReloadPins: capture => {
    try {
      if (!ipcRenderer.sendSync('varia:reload-pins-pending')) return { ok: true, value: undefined }
      const pins = capture()
      return ipcRenderer.sendSync('varia:reload-pins-refresh', pins ? { role: 'reload', ...pins } : null)
    } catch (error) {
      try { ipcRenderer.sendSync('varia:reload-pins-refresh', undefined) } catch { /* The outgoing page may already be gone. */ }
      return { ok: false, error: error instanceof Error ? error.message : 'The pinned tabs could not be kept.' }
    }
  },
  // Main passes its choice as a renderer argument; anything else there means the platform's default.
  menuStyle: menuStyleFromArgv(process.argv, process.platform),
  showContextMenu: request => ipcRenderer.invoke('varia:context-menu', request),
  onContextMenuCommand: callback => {
    const listener = (_event: Electron.IpcRendererEvent, command: ContextMenuCommand) => callback(command)
    ipcRenderer.on('varia:context-menu-command', listener)
    return () => { ipcRenderer.removeListener('varia:context-menu-command', listener) }
  },
  health: () => request('system.health', {}),
  // Background callers use an exact credential reference and preserve policy; main validates both.
  connect: (options, context) => connectRequest('connections.connect', options, context),
  discoverDatabases: (options, context) => connectRequest('connections.databases', options, context),
  changePassword: (params, context) => connectRequest('connections.changePassword', params, context),
  cancelConnectionRequests: requestIds => ipcRenderer.invoke('varia:connections-cancel', { requestIds }),
  acceptConnectionRequest: requestId => ipcRenderer.invoke('varia:connections-accept', { requestId }),
  pruneConnectionTargets: targetIds => ipcRenderer.invoke('varia:connections-prune', { targetIds }),
  onConnectionBindingsChanged: callback => {
    const listener = (_event: Electron.IpcRendererEvent, event: ConnectionBindingsChanged) => callback({ generation: event.generation, ...event.warning ? { warning: event.warning } : {}, changes: event.changes.map(change => ({ targetId: change.targetId, handle: change.handle, revision: change.revision, options: change.options, authentication: change.authentication })) })
    ipcRenderer.on('varia:connection-bindings-changed', listener)
    return () => { ipcRenderer.removeListener('varia:connection-bindings-changed', listener) }
  },
  clearEntraTokenCache: () => ipcRenderer.invoke('varia:entra-cache-clear'),
  clearSavedSearchIndexes: () => ipcRenderer.invoke('varia:index-store-clear'),
  searchIndexStorage: () => ipcRenderer.invoke('varia:index-store-storage'),
  proxySignIn: () => ipcRenderer.invoke('varia:proxy-sign-in'),
  saveProxySignIn: signIn => ipcRenderer.invoke('varia:proxy-sign-in-save', { user: signIn.user, ...signIn.password !== undefined ? { password: signIn.password } : {}, ...signIn.proxy !== undefined ? { proxy: signIn.proxy } : {} }),
  removeProxySignIn: () => ipcRenderer.invoke('varia:proxy-sign-in-remove'),
  discoverServers: scope => request('connections.discover', { scope }),
  previewConnection: options => request('connections.preview', options),
  loadConnectionLibrary: () => ipcRenderer.invoke('varia:connections-load'),
  integratedIdentity: () => request('connections.identity', {}),
  saveConnectionProfile: profile => ipcRenderer.invoke('varia:connections-save', profile),
  removeConnectionProfile: id => ipcRenderer.invoke('varia:connections-remove', id),
  setConnectionEnvironment: input => ipcRenderer.invoke('varia:connections-environment', input),
  setBigQueryCostPrompt: input => ipcRenderer.invoke('varia:bigquery-cost-prompt', input),
  pickKeyFile: authentication => ipcRenderer.invoke('varia:connections-pick-key-file', { authentication }),
  confirmFederationSource: (keyFile, source) => ipcRenderer.invoke('varia:connections-confirm-source', { keyFile, source }),
  openAgentStepScript: subsystem => ipcRenderer.invoke('varia:agent-step-script-open', { subsystem }),
  disconnect: connectionId => request('connections.disconnect', { connectionId }),
  bigQueryAccount: params => request('bigquery.account', params),
  bigQueryProjects: params => request('bigquery.projects', params),
  bigQueryConnectionProjects: params => request('bigquery.connectionProjects', params),
  loadBigQueryStarredProjects: input => ipcRenderer.invoke('varia:bigquery-starred-projects', input),
  setBigQueryProjectStar: input => ipcRenderer.invoke('varia:bigquery-star-project', input),
  bigQueryDryRun: params => request('bigquery.dryRun', params),
  bigQueryProperties: params => request('bigquery.properties', params),
  bigQueryJob: params => request('bigquery.jobs.get', params),
  bigQueryCancelJob: params => request('bigquery.jobs.cancel', params),
  bigQueryJobPlan: params => request('bigquery.jobs.plan', params),
  bigQueryCopyToTable: params => request('bigquery.copyToTable', params),
  bigQueryWindowedProfile: params => request('bigquery.windowedProfile', params),
  cancelBigQueryWindowedProfile: requestIds => ipcRenderer.invoke('varia:bigquery-profile-cancel', { requestIds }),
  bigQueryResetSessionDefaults: params => request('bigquery.resetSessionDefaults', params),
  bigQueryIndexEstimate: params => request('bigquery.indexEstimate', params),
  databases: connectionId => request('databases.list', { connectionId }),
  tableColumns: (connectionId, database, schema, name) => request('tables.columns', { connectionId, database, schema, name }),
  explorerChildren: params => request('explorer.children', params),
  explorerCancel: requestIds => ipcRenderer.invoke('varia:explorer-cancel', { requestIds }),
  explorerIndex: params => request('explorer.index', params),
  explorerIndexStatus: params => request('explorer.indexStatus', params),
  explorerSearch: params => request('explorer.search', params),
  explorerSearchMore: params => request('explorer.search.more', params),
  explorerSearchClose: params => request('explorer.search.close', params),
  explorerPeek: params => request('explorer.peek', params),
  explorerPeekDependencies: params => request('explorer.peekDependencies', params),
  explorerPeekDefinition: params => request('explorer.peekDefinition', params),
  explorerDependencies: params => request('explorer.dependencies', params),
  // Only the known progress fields cross to the page, whatever main sent.
  onExplorerIndexProgress: callback => {
    const listener = (_event: Electron.IpcRendererEvent, progress: ObjectIndexProgress) => callback({
      requestId: progress.requestId, done: progress.done, total: progress.total, objects: progress.objects, ...progress.phase ? { phase: progress.phase } : {},
      ...progress.growing === true ? { growing: true as const } : {}, ...progress.throttled === true ? { throttled: true as const } : {},
      ...typeof progress.savedAt === 'string' ? { savedAt: progress.savedAt } : {}, ...progress.full === true ? { full: true as const } : {}
    })
    ipcRenderer.on('varia:explorer-index-progress', listener)
    return () => { ipcRenderer.removeListener('varia:explorer-index-progress', listener) }
  },
  scriptObjects: params => request('scripting.script', params),
  cancelScripting: requestIds => ipcRenderer.invoke('varia:scripting-cancel', { requestIds }),
  describeObject: params => request('actions.describe', params),
  scriptObjectAction: params => request('actions.script', params),
  executeObjectAction: params => request('actions.execute', params),
  cancelObjectActions: requestIds => ipcRenderer.invoke('varia:actions-cancel', { requestIds }),
  // Only the three fields cross to the page, whatever main sent.
  onActionProgress: callback => {
    const listener = (_event: Electron.IpcRendererEvent, progress: ActionProgress) => callback({ requestId: progress.requestId, step: progress.step, percent: progress.percent })
    ipcRenderer.on('varia:actions-progress', listener)
    return () => { ipcRenderer.removeListener('varia:actions-progress', listener) }
  },
  describeSsis: params => request('ssis.describe', params),
  executeSsis: params => request('ssis.execute', params),
  catalogSetupSsis: params => request('ssis.catalogSetup', params),
  executionSsis: params => request('ssis.execution', params),
  packageRunsSsis: params => request('ssis.packageRuns', params),
  agentProfile: params => request('agent.profile', params),
  agentHistoryMessage: params => request('agent.historyMessage', params),
  agentCounterValues: params => request('agent.counterValues', params),
  agentErrorLogs: params => request('agent.errorLogs', params),
  languageParse: params => request('language.parse', params),
  classifySafety: params => request('language.classifySafety', params),
  resolveStatement: params => request('language.resolveStatement', params),
  formatSql: params => request('language.formatSql', params),
  formattingProfiles: {
    listState: () => ipcRenderer.invoke('formatting:listState'),
    saveProfile: profile => ipcRenderer.invoke('formatting:saveProfile', profile),
    deleteProfile: req => ipcRenderer.invoke('formatting:deleteProfile', req),
    setScopedDefault: req => ipcRenderer.invoke('formatting:setScopedDefault', req),
    resolveFolderConfig: fileId => ipcRenderer.invoke('formatting:resolveFolderConfig', fileId ? { fileId } : {}),
    trustFolder: (fileId, expectedConfigDir) => ipcRenderer.invoke('formatting:trustFolder', { fileId, expectedConfigDir }),
    listTrustedFolders: () => ipcRenderer.invoke('formatting:listTrustedFolders'),
    revokeFolderTrust: canonicalRoot => ipcRenderer.invoke('formatting:revokeFolderTrust', { canonicalRoot }),
    exportProfile: profile => ipcRenderer.invoke('formatting:exportProfile', profile),
    importProfile: () => ipcRenderer.invoke('formatting:importProfile')
  },
  languageLookup: params => request('language.lookup', params),
  languageHydrate: params => request('language.hydrate', params),
  cancelSsis: requestIds => ipcRenderer.invoke('varia:ssis-cancel', { requestIds }),
  listSsisExecutePresets: filter => ipcRenderer.invoke('varia:ssis-presets-list', filter),
  saveSsisExecutePreset: input => ipcRenderer.invoke('varia:ssis-presets-save', input),
  deleteSsisExecutePreset: id => ipcRenderer.invoke('varia:ssis-presets-delete', { id }),
  activityDetails: params => request('activity.details', params),
  activityKill: params => request('activity.kill', params),
  activitySessionPlan: params => request('activity.sessionPlan', params),
  activityBufferPoolSnapshot: params => request('activity.bufferPoolSnapshot', params),
  queryStoreQuery: params => request('queryStore.query', params),
  cancelQueryStore: requestIds => ipcRenderer.invoke('varia:query-store-cancel', { requestIds }),
  deadlocksList: params => request('deadlocks.list', params),
  deadlocksGet: params => request('deadlocks.get', params),
  cancelActivity: requestIds => ipcRenderer.invoke('varia:activity-cancel', { requestIds }),
  getSettings: () => ipcRenderer.invoke('varia:settings-get'),
  updateSettings: (patch, expected) => ipcRenderer.invoke('varia:settings-update', expected === undefined ? patch : { patch, expected }),
  onSettingsChanged: callback => {
    const listener = (_event: Electron.IpcRendererEvent, state: SettingsState) => callback(state)
    ipcRenderer.on('varia:settings-changed', listener)
    return () => { ipcRenderer.removeListener('varia:settings-changed', listener) }
  },
  shortcuts: {
    get: () => ipcRenderer.invoke('varia:shortcuts-get'),
    save: (file, baseRevision) => ipcRenderer.invoke('varia:shortcuts-save', { file, baseRevision }),
    importFile: () => ipcRenderer.invoke('varia:shortcuts-import'),
    exportFile: file => ipcRenderer.invoke('varia:shortcuts-export', { file }),
    onChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: ShortcutsSnapshot) => callback(snapshot)
      ipcRenderer.on('varia:shortcuts-changed', listener)
      return () => { ipcRenderer.removeListener('varia:shortcuts-changed', listener) }
    }
  },
  execute: options => request('query.execute', options),
  executeMulti: options => request('query.executeMulti', options),
  parseQuery: params => request('query.parse', params),
  cancel: (queryId, options) => request('query.cancel', { queryId, ...options?.detach ? { detach: true as const } : {}, ...options?.closeId !== undefined ? { closeId: options.closeId } : {} }),
  attach: params => request('query.attach', params),
  remoteQuery: params => request('results.remoteQuery', params),
  closeQuerySession: (sessionId, options) => request('query.session.close', {
    sessionId, ...options?.transaction ? { transaction: options.transaction } : {}, ...options?.abortOnRefusedCommit !== undefined ? { abortOnRefusedCommit: options.abortOnRefusedCommit } : {},
    ...options?.keepJob ? { keepJob: true as const } : {}, ...options?.cancelJob ? { cancelJob: true as const } : {}
  }),
  querySessionState: (sessionId, options) => request('query.session.state', { sessionId, ...options?.inspectXactState !== undefined ? { inspectXactState: options.inspectXactState } : {} }),
  transactionAction: params => request('query.transactionAction', params),
  setResultVisibility: params => request('results.visibility', params),
  pinBaseline: params => request('results.pinBaseline', params),
  unpinBaseline: params => request('results.unpinBaseline', params),
  renameBaseline: params => request('results.renameBaseline', params),
  getBackendState: () => ipcRenderer.invoke('varia:backend-state-get'),
  onBackendState: callback => {
    const listener = (_event: Electron.IpcRendererEvent, state: BackendState) => callback(state)
    ipcRenderer.on('varia:backend-state', listener)
    return () => { ipcRenderer.removeListener('varia:backend-state', listener) }
  },
  onIndexChanged: callback => {
    const listener = (_event: Electron.IpcRendererEvent, event: IndexChangedEvent) => callback(event)
    ipcRenderer.on('varia:index-changed', listener)
    return () => { ipcRenderer.removeListener('varia:index-changed', listener) }
  },
  onBigQueryJobSettled: callback => {
    const listener = (_event: Electron.IpcRendererEvent, job: BigQueryJobSummary) => callback(job)
    ipcRenderer.on('varia:bigquery-job-settled', listener)
    return () => { ipcRenderer.removeListener('varia:bigquery-job-settled', listener) }
  },
  restartBackend: () => ipcRenderer.invoke('varia:backend-restart'),
  openResultsPort: () => ipcRenderer.invoke('varia:results-port-open'),
  copyResults: request => ipcRenderer.invoke('varia:results-copy', request),
  saveResults: request => ipcRenderer.invoke('varia:results-save', request),
  saveLocalResults: request => ipcRenderer.invoke('varia:results-save-local', request),
  cancelResultsJob: jobId => ipcRenderer.invoke('varia:results-job-cancel', jobId),
  onResultsJob: callback => {
    const listener = (_event: Electron.IpcRendererEvent, progress: ResultsJobProgress) => callback(progress)
    ipcRenderer.on('varia:results-job', listener)
    return () => { ipcRenderer.removeListener('varia:results-job', listener) }
  },
  testMode: process.argv.includes('--varia-test-mode'),
  followSystemMotion: process.argv.includes('--varia-follow-system-motion'),
  openSqlFiles: preferredKind => ipcRenderer.invoke('varia:files-open', preferredKind),
  saveSqlFile: options => ipcRenderer.invoke('varia:files-save', options),
  releaseSqlFile: fileId => ipcRenderer.invoke('varia:files-release', fileId),
  revealSqlFile: fileId => ipcRenderer.invoke('varia:files-reveal', fileId),
  onFilesOpened: callback => {
    const listener = (_event: Electron.IpcRendererEvent, opened: OpenedFiles) => callback(opened)
    ipcRenderer.on('varia:files-opened', listener)
    return () => { ipcRenderer.removeListener('varia:files-opened', listener) }
  },
  checkSqlFiles: () => ipcRenderer.invoke('varia:files-check'),
  reloadSqlFile: fileId => ipcRenderer.invoke('varia:files-reload', fileId),
  keepSqlFile: fileId => ipcRenderer.invoke('varia:files-keep', fileId),
  confirmReload: prompt => ipcRenderer.invoke('varia:confirm-reload', prompt),
  recentFiles: () => ipcRenderer.invoke('varia:recent-files'),
  openRecentFile: id => ipcRenderer.invoke('varia:recent-files-open', id),
  clearRecentFiles: () => ipcRenderer.invoke('varia:recent-files-clear'),
  onRecentFiles: callback => {
    const listener = (_event: Electron.IpcRendererEvent, files: RecentFile[]) => callback(files)
    ipcRenderer.on('varia:recent-files-changed', listener)
    return () => { ipcRenderer.removeListener('varia:recent-files-changed', listener) }
  },
  writeRecovery: record => ipcRenderer.invoke('varia:recovery-write', record),
  discardRecovery: ids => ipcRenderer.invoke('varia:recovery-discard', { ids }),
  listRecovery: () => ipcRenderer.invoke('varia:recovery-list'),
  takeRecovery: id => ipcRenderer.invoke('varia:recovery-take', { id }),
  hotExit: !process.argv.includes('--varia-no-hot-exit'),
  keepSession: session => ipcRenderer.invoke('varia:session-write', session),
  takeSession: () => ipcRenderer.invoke('varia:session-take'),
  finishSessionRestore: generation => ipcRenderer.invoke('varia:session-restored', generation),
  settleSessionDocument: update => ipcRenderer.invoke('varia:session-settle-document', update),
  dropJobRecords: jobKey => ipcRenderer.invoke('varia:job-records-drop', jobKey),
  keepJobsAtQuit: jobKeys => ipcRenderer.invoke('varia:quit-keep-jobs', jobKeys),
  cancelRestoredJobs: jobKeys => ipcRenderer.invoke('varia:jobs-cancel-restored', jobKeys),
  reviewJobsWithoutTab: request => ipcRenderer.invoke('varia:jobs-without-tab', request),
  onFailedAborts: listener => {
    const handler = (_event: Electron.IpcRendererEvent, count: unknown) => { if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) listener(count) }
    ipcRenderer.on('varia:failed-aborts', handler)
    return () => { ipcRenderer.removeListener('varia:failed-aborts', handler) }
  },
  writeClipboardText: text => { clipboardWrites++; return ipcRenderer.invoke('varia:clipboard-write', text) },
  clipboardWrites: () => clipboardWrites,
  raisePopout: (name, options) => ipcRenderer.invoke('varia:popout-raise', options?.activateEditor === true ? { activateEditor: name } : name),
  closePopout: name => ipcRenderer.invoke('varia:popout-close', name),
  raiseMainWindow: () => ipcRenderer.invoke('varia:main-raise'),
  toggleDialogMaximize: name => ipcRenderer.invoke('varia:dialog-toggle-maximize', name),
  windowRects: () => ipcRenderer.invoke('varia:window-rects'),
  zoomFactor: () => webFrame.getZoomFactor(),
  confirmClose: name => ipcRenderer.invoke('varia:confirm-close', name),
  confirmOpenConnections: () => ipcRenderer.invoke('varia:confirm-open-connections'),
  confirmSessions: request => ipcRenderer.invoke('varia:confirm-sessions', request),
  confirmRunningJob: request => ipcRenderer.invoke('varia:confirm-running-job', request),
  confirmAction: request => ipcRenderer.invoke('varia:confirm-action', request),
  setLongRuns: state => ipcRenderer.invoke('varia:long-runs', state),
  beginClose: () => ipcRenderer.invoke('varia:begin-close'),
  closeWindow: () => ipcRenderer.invoke('varia:close-window'),
  closeWindowCancelled: () => { ipcRenderer.send('varia:close-cancelled') },
  loadLayouts: () => ipcRenderer.invoke('varia:layouts-load'),
  saveLayouts: state => ipcRenderer.invoke('varia:layouts-save', state),
  acknowledgeLayoutUpgrade: value => ipcRenderer.invoke('varia:layout-upgrade-acknowledge', value),
  loadSsisLayouts: () => ipcRenderer.invoke('varia:ssis-layouts-load'),
  saveSsisLayouts: state => ipcRenderer.invoke('varia:ssis-layouts-save', state),
  loadInspectorVitals: () => ipcRenderer.invoke('varia:inspector-vitals-load'),
  saveInspectorVitals: prefs => ipcRenderer.invoke('varia:inspector-vitals-save', prefs),
  loadAgentSuspendSnapshots: () => ipcRenderer.invoke('varia:agent-suspend-load'),
  saveAgentSuspendSnapshot: snapshot => ipcRenderer.invoke('varia:agent-suspend-save', snapshot),
  removeAgentSuspendSnapshot: id => ipcRenderer.invoke('varia:agent-suspend-remove', id),
  loadExplorerPins: () => ipcRenderer.invoke('varia:explorer-pins-load'),
  saveExplorerPins: state => ipcRenderer.invoke('varia:explorer-pins-save', state),
  loadConnectionFolders: () => ipcRenderer.invoke('varia:connection-folders-load'),
  saveConnectionFolders: state => ipcRenderer.invoke('varia:connection-folders-save', state),
  importLayout: () => ipcRenderer.invoke('varia:layout-import'),
  exportLayout: layout => ipcRenderer.invoke('varia:layout-export', layout),
  importSsisLayout: () => ipcRenderer.invoke('varia:ssis-layout-import'),
  exportSsisLayout: layout => ipcRenderer.invoke('varia:ssis-layout-export', layout),
  onCommand: callback => {
    const listener = (_event: Electron.IpcRendererEvent, command: CommandId) => callback(command)
    ipcRenderer.on('varia:command', listener)
    // Main runs the unsaved-query exit flow only while the workbench is subscribed to commands.
    ipcRenderer.send('varia:commands-ready', true)
    return () => {
      ipcRenderer.removeListener('varia:command', listener)
      if (!ipcRenderer.listenerCount('varia:command')) ipcRenderer.send('varia:commands-ready', false)
    }
  },
  getThemeState: () => ipcRenderer.invoke('varia:theme-state'),
  setThemePreference: patch => ipcRenderer.invoke('varia:theme-set', patch),
  previewTheme: selection => ipcRenderer.invoke('varia:theme-preview', selection),
  createCustomTheme: () => ipcRenderer.invoke('varia:themes-create'),
  reloadThemes: () => ipcRenderer.invoke('varia:themes-reload'),
  openThemesFolder: () => ipcRenderer.invoke('varia:themes-open-folder'),
  onThemeChanged: callback => {
    const listener = (_event: Electron.IpcRendererEvent, state: ThemeState) => callback(state)
    ipcRenderer.on('varia:theme-changed', listener)
    return () => { ipcRenderer.removeListener('varia:theme-changed', listener) }
  },
  getUpdateState: () => ipcRenderer.invoke('varia:updates-state'),
  checkForUpdates: () => ipcRenderer.invoke('varia:updates-check'),
  downloadUpdate: () => ipcRenderer.invoke('varia:updates-download'),
  restartToUpdate: () => ipcRenderer.invoke('varia:updates-restart'),
  openReleasesPage: () => ipcRenderer.invoke('varia:updates-releases-page'),
  openProductLink: target => ipcRenderer.invoke('varia:product-link', target),
  openProductDocument: target => ipcRenderer.invoke('varia:product-document', target),
  getDiagnostics: () => ipcRenderer.invoke('varia:diagnostics-get'),
  onUpdateState: callback => {
    const listener = (_event: Electron.IpcRendererEvent, state: UpdateState) => callback(state)
    ipcRenderer.on('varia:updates-changed', listener)
    return () => { ipcRenderer.removeListener('varia:updates-changed', listener) }
  },
  onMainWindowHidden: callback => {
    const listener = (_event: Electron.IpcRendererEvent, hidden: unknown) => callback(hidden === true)
    ipcRenderer.on('varia:window-hidden', listener)
    return () => { ipcRenderer.removeListener('varia:window-hidden', listener) }
  },
  queryHistory: {
    list: params => ipcRenderer.invoke('varia:query-history-list', params),
    get: entryId => ipcRenderer.invoke('varia:query-history-get', { entryId }),
    record: input => ipcRenderer.invoke('varia:query-history-record', input),
    togglePin: (entryId, pinned) => ipcRenderer.invoke('varia:query-history-toggle-pin', { entryId, ...pinned !== undefined ? { pinned } : {} }),
    delete: entryId => ipcRenderer.invoke('varia:query-history-delete', { entryId }),
    clear: options => ipcRenderer.invoke('varia:query-history-clear', options),
    status: () => ipcRenderer.invoke('varia:query-history-status')
  },
  ssisStudio: {
    getWorkspace: () => ipcRenderer.invoke('varia:ssis-studio-get-workspace'),
    openSolutionDialog: options => ipcRenderer.invoke('varia:ssis-studio-open-solution-dialog', options ?? {}),
    openStandaloneDialog: options => ipcRenderer.invoke('varia:ssis-studio-open-standalone-dialog', options ?? {}),
    openLaunchFile: (token, options) => ipcRenderer.invoke('varia:ssis-studio-open-launch', { token, ...(options?.mode ? { mode: options.mode } : {}) }),
    discardLaunchFiles: tokens => ipcRenderer.invoke('varia:ssis-studio-discard-launch', { tokens }),
    restoreSessionWorkspace: token => ipcRenderer.invoke('varia:ssis-studio-restore-session', { token }),
    discardSessionRestore: token => ipcRenderer.invoke('varia:ssis-studio-discard-session-restore', { token }),
    pickProjectFolder: () => ipcRenderer.invoke('varia:ssis-studio-pick-folder'),
    createProject: input => ipcRenderer.invoke('varia:ssis-studio-create-project', input),
    closeSolution: options => ipcRenderer.invoke('varia:ssis-studio-close-solution', options ?? {}),
    loadProject: projectId => ipcRenderer.invoke('varia:ssis-studio-load-project', { projectId }),
    refreshProject: projectId => ipcRenderer.invoke('varia:ssis-studio-refresh-project', { projectId }),
    createPackage: input => ipcRenderer.invoke('varia:ssis-studio-create-package', input),
    addExistingPackageDialog: projectId => ipcRenderer.invoke('varia:ssis-studio-add-existing-package-dialog', { projectId }),
    renamePackage: input => ipcRenderer.invoke('varia:ssis-studio-rename-package', input),
    duplicatePackage: input => ipcRenderer.invoke('varia:ssis-studio-duplicate-package', input),
    deletePackage: input => ipcRenderer.invoke('varia:ssis-studio-delete-package', input),
    setEntryPointPackage: input => ipcRenderer.invoke('varia:ssis-studio-set-entry-point-package', input),
    unloadProject: projectId => ipcRenderer.invoke('varia:ssis-studio-unload-project', { projectId }),
    unlockProject: input => ipcRenderer.invoke('varia:ssis-studio-unlock-project', input),
    setStartupProject: projectId => ipcRenderer.invoke('varia:ssis-studio-set-startup-project', { projectId }),
    trustWorkspace: target => ipcRenderer.invoke('varia:ssis-studio-trust-workspace', typeof target === 'string' ? { projectId: target } : (target ?? {})),
    revokeTrust: target => ipcRenderer.invoke('varia:ssis-studio-revoke-trust', typeof target === 'string' ? { projectId: target } : (target ?? {})),
    listVault: () => ipcRenderer.invoke('varia:ssis-studio-list-vault'),
    forgetProjectPassword: entryId => ipcRenderer.invoke('varia:ssis-studio-forget-project-password', { entryId }),
    clearVault: () => ipcRenderer.invoke('varia:ssis-studio-clear-vault'),
    listRecent: () => ipcRenderer.invoke('varia:ssis-studio-list-recent'),
    openRecent: (id, options) => ipcRenderer.invoke('varia:ssis-studio-open-recent', { id, ...(options?.mode ? { mode: options.mode } : {}), ...(options?.requestId ? { requestId: options.requestId } : {}) }),
    pinRecent: (id, pinned) => ipcRenderer.invoke('varia:ssis-studio-pin-recent', { id, pinned }),
    removeRecent: id => ipcRenderer.invoke('varia:ssis-studio-remove-recent', { id }),
    updateSolutionMeta: input => ipcRenderer.invoke('varia:ssis-studio-update-solution-meta', input),
    restartFailedHost: () => ipcRenderer.invoke('varia:ssis-studio-restart-failed-host'),
    probeHost: () => ipcRenderer.invoke('varia:ssis-studio-probe-host'),
    setSecret: input => ipcRenderer.invoke('varia:ssis-studio-set-secret', input),
    getProjectParams: projectId => ipcRenderer.invoke('varia:ssis-studio-get-project-params', { projectId }),
    saveProjectParams: input => ipcRenderer.invoke('varia:ssis-studio-save-project-params', input),
    getPackageVariables: input => ipcRenderer.invoke('varia:ssis-studio-get-package-variables', input),
    savePackageVariables: input => ipcRenderer.invoke('varia:ssis-studio-save-package-variables', input),
    evaluateExpression: input => ipcRenderer.invoke('varia:ssis-studio-evaluate-expression', input),
    listConnections: projectId => ipcRenderer.invoke('varia:ssis-studio-list-connections', { projectId }),
    saveConnection: input => ipcRenderer.invoke('varia:ssis-studio-save-connection', input),
    deleteConnection: input => ipcRenderer.invoke('varia:ssis-studio-delete-connection', input),
    moveConnectionScope: input => ipcRenderer.invoke('varia:ssis-studio-move-connection-scope', input),
    testConnection: input => ipcRenderer.invoke('varia:ssis-studio-test-connection', input),
    openInSqlWorkbench: input => ipcRenderer.invoke('varia:ssis-studio-open-in-sql-workbench', input),
    loadPackageGraph: packageId => ipcRenderer.invoke('varia:ssis-studio-load-package-graph', { packageId }),
    savePackageGraph: input => ipcRenderer.invoke('varia:ssis-studio-save-package-graph', input),
    savePackageLayout: input => ipcRenderer.invoke('varia:ssis-studio-save-package-layout', input),
    checkPackageFiles: input => ipcRenderer.invoke('varia:ssis-studio-check-package-files', input),
    confirmFileOverwrite: file => ipcRenderer.invoke('varia:ssis-studio-confirm-file-overwrite', file),
    confirmPackageReload: prompt => ipcRenderer.invoke('varia:ssis-studio-confirm-package-reload', prompt),
    getProjectProperties: projectId => ipcRenderer.invoke('varia:ssis-studio-get-project-properties', { projectId }),
    saveProjectProperties: input => ipcRenderer.invoke('varia:ssis-studio-save-project-properties', input),
    getPackageProperties: packageId => ipcRenderer.invoke('varia:ssis-studio-get-package-properties', { packageId }),
    savePackageProperties: input => ipcRenderer.invoke('varia:ssis-studio-save-package-properties', input),
    getWinFormsState: () => ipcRenderer.invoke('varia:ssis-studio-winforms-state'),
    openWinFormsEditor: input => ipcRenderer.invoke('varia:ssis-studio-winforms-open', input),
    bringWinFormsToFront: sessionId => ipcRenderer.invoke('varia:ssis-studio-winforms-bring-to-front', sessionId ? { sessionId } : undefined),
    forceCloseWinFormsHost: sessionId => ipcRenderer.invoke('varia:ssis-studio-winforms-force-close', sessionId ? { sessionId } : undefined),
    loadDataFlow: input => ipcRenderer.invoke('varia:ssis-studio-load-data-flow', input),
    saveDataFlow: input => ipcRenderer.invoke('varia:ssis-studio-save-data-flow', input),
    refreshMetadata: input => ipcRenderer.invoke('varia:ssis-studio-refresh-metadata', input),
    planSchemaPropagation: input => ipcRenderer.invoke('varia:ssis-studio-plan-schema-propagation', input),
    applySchemaPropagation: input => ipcRenderer.invoke('varia:ssis-studio-apply-schema-propagation', input),
    getExecutionState: () => ipcRenderer.invoke('varia:ssis-studio-exec-state'),
    startExecution: input => ipcRenderer.invoke('varia:ssis-studio-exec-start', input),
    resumeExecution: input => ipcRenderer.invoke('varia:ssis-studio-exec-resume', input),
    stopExecution: input => ipcRenderer.invoke('varia:ssis-studio-exec-stop', input),
    controlDataViewer: input => ipcRenderer.invoke('varia:ssis-studio-viewer-control', input),
    scrubDataViewers: input => ipcRenderer.invoke('varia:ssis-studio-viewer-scrub', input ?? {}),
    exportDataViewer: input => ipcRenderer.invoke('varia:ssis-studio-viewer-export', input),
    buildIspac: input => ipcRenderer.invoke('varia:ssis-studio-build-ispac', input),
    listCatalog: input => ipcRenderer.invoke('varia:ssis-studio-list-catalog', input),
    diffDeploy: input => ipcRenderer.invoke('varia:ssis-studio-diff-deploy', input),
    deployProject: input => ipcRenderer.invoke('varia:ssis-studio-deploy-project', input),
    pickIspacFile: () => ipcRenderer.invoke('varia:ssis-studio-pick-ispac-file'),
    importProject: input => ipcRenderer.invoke('varia:ssis-studio-import-project', input),
    listExtensions: input => ipcRenderer.invoke('varia:ssis-studio-list-extensions', input),
    lintPackage: input => ipcRenderer.invoke('varia:ssis-studio-lint-package', input),
    validatePackage: input => ipcRenderer.invoke('varia:ssis-studio-validate-package', input),
    searchSolution: input => ipcRenderer.invoke('varia:ssis-studio-search', input),
    findAllReferences: input => ipcRenderer.invoke('varia:ssis-studio-find-references', input),
    loadEnvMatrix: input => ipcRenderer.invoke('varia:ssis-studio-env-matrix-load', input),
    generateEnvSyncScript: input => ipcRenderer.invoke('varia:ssis-studio-env-matrix-generate-sync', input),
    applyEnvSync: input => ipcRenderer.invoke('varia:ssis-studio-env-matrix-apply-sync', input),
    listBlueprints: input => ipcRenderer.invoke('varia:ssis-studio-blueprints-list', input ?? {}),
    getBlueprint: (name, options) => ipcRenderer.invoke('varia:ssis-studio-blueprints-get', { name, ...(options?.solutionId ? { solutionId: options.solutionId } : {}) }),
    saveBlueprint: input => ipcRenderer.invoke('varia:ssis-studio-blueprints-save', input),
    instantiateBlueprint: input => ipcRenderer.invoke('varia:ssis-studio-blueprints-instantiate', input),
    deleteBlueprint: input => ipcRenderer.invoke('varia:ssis-studio-blueprints-delete', input),
    insertSharedScript: input => ipcRenderer.invoke('varia:ssis-studio-blueprints-insert-shared-script', input),
    checkBlueprintUpdates: input => ipcRenderer.invoke('varia:ssis-studio-blueprints-check-updates', input ?? {}),
    previewBlueprintReapply: input => ipcRenderer.invoke('varia:ssis-studio-blueprints-preview-reapply', input),
    reapplyBlueprint: input => ipcRenderer.invoke('varia:ssis-studio-blueprints-reapply', input),
    getDiffContext: input => ipcRenderer.invoke('varia:ssis-studio-diff-context', input ?? {}),
    listBranchDiffFiles: input => ipcRenderer.invoke('varia:ssis-studio-diff-list-branch-files', input),
    loadPrDiff: input => ipcRenderer.invoke('varia:ssis-studio-diff-load-pr', input),
    pickDiffLocalFile: () => ipcRenderer.invoke('varia:ssis-studio-diff-pick-file'),
    computeSemanticDiff: input => ipcRenderer.invoke('varia:ssis-studio-diff-compare', input),
    listPerfRuns: input => ipcRenderer.invoke('varia:ssis-studio-perf-list-runs', input),
    loadPerfRun: input => ipcRenderer.invoke('varia:ssis-studio-perf-load-run', input),
    listExecutionTargets: options => ipcRenderer.invoke('varia:ssis-studio-list-execution-targets', options ?? {}),
    selectExecutionTarget: input => ipcRenderer.invoke('varia:ssis-studio-select-execution-target', input),
    analyzePortability: input => ipcRenderer.invoke('varia:ssis-studio-portability-analyze', input),
    previewTierBMigration: input => ipcRenderer.invoke('varia:ssis-studio-portability-preview-tier-b', input),
    applyTierBMigration: input => ipcRenderer.invoke('varia:ssis-studio-portability-apply-tier-b', input),
    listRemoteHosts: () => ipcRenderer.invoke('varia:ssis-studio-remote-hosts-list'),
    pairRemoteHost: input => ipcRenderer.invoke('varia:ssis-studio-remote-hosts-pair', input),
    testRemoteHost: hostId => ipcRenderer.invoke('varia:ssis-studio-remote-hosts-test', { hostId }),
    probeRemoteHost: hostId => ipcRenderer.invoke('varia:ssis-studio-remote-hosts-probe', { hostId }),
    renewRemoteHostCert: hostId => ipcRenderer.invoke('varia:ssis-studio-remote-hosts-renew', { hostId }),
    removeRemoteHost: hostId => ipcRenderer.invoke('varia:ssis-studio-remote-hosts-remove', { hostId }),
    getLocalRemoteHostStatus: () => ipcRenderer.invoke('varia:ssis-studio-local-remote-host-status'),
    updateLocalRemoteHostPolicy: input => ipcRenderer.invoke('varia:ssis-studio-local-remote-host-update-policy', input),
    pickLocalRemoteHostExecutable: () => ipcRenderer.invoke('varia:ssis-studio-local-remote-host-pick-executable'),
    armLocalRemoteHostPairing: ttlMinutes => ipcRenderer.invoke('varia:ssis-studio-local-remote-host-arm-pairing', ttlMinutes !== undefined ? { ttlMinutes } : {}),
    revokeLocalRemoteHostClient: thumbprintSha256 => ipcRenderer.invoke('varia:ssis-studio-local-remote-host-revoke-client', { thumbprintSha256 }),
    installLocalRemoteHost: input => ipcRenderer.invoke('varia:ssis-studio-local-remote-host-install', input),
    uninstallLocalRemoteHost: mode => ipcRenderer.invoke('varia:ssis-studio-local-remote-host-uninstall', { mode }),
    inspectRemoteExtension: input => ipcRenderer.invoke('varia:ssis-studio-remote-ext-inspect', input),
    applyRemoteExtension: input => ipcRenderer.invoke('varia:ssis-studio-remote-ext-apply', input),
    openRemoteWinForms: input => ipcRenderer.invoke('varia:ssis-studio-remote-winforms-open', input),
    sendRemoteWinFormsInput: input => ipcRenderer.invoke('varia:ssis-studio-remote-winforms-input', input),
    remoteWinFormsClipboard: input => ipcRenderer.invoke('varia:ssis-studio-remote-winforms-clipboard', input),
    resizeRemoteWinForms: input => ipcRenderer.invoke('varia:ssis-studio-remote-winforms-resize', input),
    cancelRemoteWinForms: sessionId => ipcRenderer.invoke('varia:ssis-studio-remote-winforms-cancel', { sessionId }),
    listPlugins: input => ipcRenderer.invoke('varia:ssis-studio-plugins-list', input ?? {}),
    installPlugin: input => ipcRenderer.invoke('varia:ssis-studio-plugins-install', input ?? {}),
    removePlugin: input => ipcRenderer.invoke('varia:ssis-studio-plugins-remove', input),
    pinPlugin: input => ipcRenderer.invoke('varia:ssis-studio-plugins-pin', input),
    probePluginTools: input => ipcRenderer.invoke('varia:ssis-studio-plugins-probe-tools', input ?? {}),
    cancel: requestIds => ipcRenderer.invoke('varia:ssis-studio-cancel', { requestIds }),
    onWorkspaceChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: SsisWorkspaceSnapshot) => callback(snapshot)
      ipcRenderer.on('varia:ssis-studio-workspace-changed', listener)
      return () => { ipcRenderer.removeListener('varia:ssis-studio-workspace-changed', listener) }
    },
    onRecentChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, items: readonly SsisRecentView[]) => callback(items)
      ipcRenderer.on('varia:ssis-studio-recent-changed', listener)
      return () => { ipcRenderer.removeListener('varia:ssis-studio-recent-changed', listener) }
    },
    onWinFormsChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, session: SsisWinFormsActiveSession | null) => callback(session)
      ipcRenderer.on('varia:ssis-studio-winforms-changed', listener)
      return () => { ipcRenderer.removeListener('varia:ssis-studio-winforms-changed', listener) }
    },
    onExecutionEvent: callback => {
      const listener = (_event: Electron.IpcRendererEvent, event: SsisExecutionEvent) => callback(event)
      ipcRenderer.on('varia:ssis-studio-exec-event', listener)
      return () => { ipcRenderer.removeListener('varia:ssis-studio-exec-event', listener) }
    },
    onExecutionTargetsChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: SsisExecutionTargetsSnapshot) => callback(snapshot)
      ipcRenderer.on('varia:ssis-studio-execution-targets-changed', listener)
      return () => { ipcRenderer.removeListener('varia:ssis-studio-execution-targets-changed', listener) }
    },
    onRemoteHostsChanged: callback => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: SsisRemoteHostsSnapshot) => callback(snapshot)
      ipcRenderer.on('varia:ssis-studio-remote-hosts-changed', listener)
      return () => { ipcRenderer.removeListener('varia:ssis-studio-remote-hosts-changed', listener) }
    },
    onRemoteWinFormsEvent: callback => {
      const listener = (_event: Electron.IpcRendererEvent, event: SsisRemoteWinFormsEvent) => callback(event)
      ipcRenderer.on('varia:ssis-studio-remote-winforms-event', listener)
      return () => { ipcRenderer.removeListener('varia:ssis-studio-remote-winforms-event', listener) }
    },
    scriptLangState: () => ipcRenderer.invoke('varia:ssis-studio-script-lang-state'),
    openScript: input => ipcRenderer.invoke('varia:ssis-studio-script-open', input),
    updateScriptDocument: input => ipcRenderer.invoke('varia:ssis-studio-script-update', input),
    saveScriptFile: input => ipcRenderer.invoke('varia:ssis-studio-script-save', input),
    scriptDiagnostics: input => ipcRenderer.invoke('varia:ssis-studio-script-diagnostics', input),
    scriptComplete: input => ipcRenderer.invoke('varia:ssis-studio-script-complete', input),
    scriptHover: input => ipcRenderer.invoke('varia:ssis-studio-script-hover', input),
    scriptDefinition: input => ipcRenderer.invoke('varia:ssis-studio-script-definition', input),
    closeScriptSession: input => ipcRenderer.invoke('varia:ssis-studio-script-close', input),
    buildScriptTierA: input => ipcRenderer.invoke('varia:ssis-studio-script-build-tiera', input),
    buildScriptTierB: input => ipcRenderer.invoke('varia:ssis-studio-script-build-tierb', input),
    cancelScriptBuild: input => ipcRenderer.invoke('varia:ssis-studio-script-build-cancel', input),
    setScriptTier: input => ipcRenderer.invoke('varia:ssis-studio-script-set-tier', input),
    listSharedScripts: input => ipcRenderer.invoke('varia:ssis-studio-scripts-index-shared', input ?? {}),
    scanScriptContract: input => ipcRenderer.invoke('varia:ssis-studio-scripts-scan-contract', input),
    updateScriptBindings: input => ipcRenderer.invoke('varia:ssis-studio-scripts-update-bindings', input),
    detachSharedScript: input => ipcRenderer.invoke('varia:ssis-studio-scripts-detach', input),
    inspectScriptTarget: input => ipcRenderer.invoke('varia:ssis-studio-scripts-inspect-target', input),
    executionScriptSources: input => ipcRenderer.invoke('varia:ssis-studio-execution-script-sources', input),
    ensureScriptExternalized: input => ipcRenderer.invoke('varia:ssis-studio-scripts-ensure-externalized', input),
    updateScriptConfig: input => ipcRenderer.invoke('varia:ssis-studio-scripts-update-config', input),
    syncScriptWrappers: input => ipcRenderer.invoke('varia:ssis-studio-scripts-sync-wrappers', input),
    linkSharedScript: input => ipcRenderer.invoke('varia:ssis-studio-scripts-link-shared', input),
    promoteScriptToShared: input => ipcRenderer.invoke('varia:ssis-studio-scripts-promote-to-shared', input),
    updateScriptManifestReferences: input => ipcRenderer.invoke('varia:ssis-studio-script-update-refs', input),
    createScriptFile: input => ipcRenderer.invoke('varia:ssis-studio-script-create-file', input),
    listSolutionCSharpLibraries: input => ipcRenderer.invoke('varia:ssis-studio-script-list-libs', input),
    verifyNuGetPackage: input => ipcRenderer.invoke('varia:ssis-studio-script-verify-nuget', input)
  }
}
contextBridge.exposeInMainWorld('varia', api)
// Files dropped on the window open as queries. The paths go straight to main: window.varia has no drop or path method,
// so page script can name no path.
installFileDrop(window, { pathForFile: file => webUtils.getPathForFile(file), send: paths => { ipcRenderer.send('varia:files-dropped', paths) } })
// The results port goes to the page itself (window message, then ResultClient hands it to the results worker); no port,
// postMessage or invoke is ever exposed on window.varia.
ipcRenderer.on('varia:results-port', event => { window.postMessage({ type: 'varia:results-port' }, '*', event.ports) })
