import { app, BrowserWindow, clipboard, ipcMain, Menu, MessageChannelMain, dialog, nativeTheme, powerMonitor, protocol, safeStorage, screen, session, shell, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle } from 'electron'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { stat, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { BackendSupervisor } from './backend/supervisor'
import { MainDiagnostics } from './diagnostics'
import { configureDevelopmentProfile } from './development-profile'
import { BackendError, sentences } from './backend/errors'
import { backendSpawnSpec, resultMemoryEnvironment } from './backend/spawn-spec'
import { SsisHostExecutionClient, SsisHostExtensionsClient, SsisHostMetadataClient, SsisHostSupervisor, SsisHostValidateClient, WinFormsModalCoordinator, grantWin32ForegroundPermission, runWillQuitShutdown, shutdownRemoteSsisResources, ssisHostSpawnSpec } from './ssis-host'
import { ssisRunnerSpawnSpec } from './ssis-runner'
import { ScriptLangSupervisor, scriptLangSpawnSpec } from './ssis-lang-host'
import { SsisRecentStore } from './ssis-recent'
import { SsisPresetsStore } from './ssis-presets-store'
import { ssisDeletePresetSchema, ssisListPresetsFilterSchema } from '../shared/ssis/presets'
import { SsisWorkspaceRegistry, type RegisteredSsisHandle } from './ssis-workspace-registry'
import { SsisWorkspaceTrustStore } from './ssis-workspace-trust'
import { SsisProjectVault } from './ssis-project-vault'
import { GitDiffRunner, HybridExecutionCoordinator, LocalCrossPlatformExecutionProvider, LocalWindowsExecutionProvider, LocalWindowsRemoteHostManager, RemoteHostRegistry, RemoteWinFormsClient, ScriptBuildRunner, SsisConnectionsService, SsisDeployCoordinator, SsisDiagnosticsService, SsisDiffService, SsisExecutionRouter, SsisExecutionService, SsisExtensionsService, SsisPluginsService, SsisPortabilityService, SsisRemoteExtensionEditorService, SsisScriptEditorHost, SsisStudioSessionService, SsisWinFormsService, confirmSsisFileOverwrite, createRoutedSsisHostTransport, promptExternalProjectAuthorization, registerSsisScriptLangIpc, registerSsisStudioIpc, syncRemoteHostsToRouter, type SsisOutsideChangeCheck, type SsisTrustRequest } from './ssis-studio'
import { ResultMemoryLimit } from './backend/result-memory'
import { IndexMemoryLimit, stampIndexMemoryLimit } from './backend/index-memory'
import { IndexStoreConfig, indexStoreFolder, indexStoreSettingKeys, indexStoreSettings, legacyIndexStoreFolder } from './backend/index-store'
import { SearchIndexKeyStore, searchIndexKeyFile } from './search-index-key'
import { QueryHistoryKeyStore, queryHistoryKeyFile } from './query-history-key'
import { QueryHistoryStore } from './query-history-store'
import { rendererUrlVerifier } from './trusted-renderer'
import { appIndexUrl, appProtocolHandler, appScheme, appSchemePrivileges } from './app-protocol'
import { installTestHooks, type BackendTestHooks, type RendererLossSource } from './backend/test-hooks'
import { baselineRequestFor, checkBaselineOwnership, ownedBigQueryResultFor, ResultsPortHost, settleBaselineOwnership, supervisorResults } from './backend/results-port'
import { ExplorerRequests } from './backend/explorer-requests'
import { ResultsJobHost, saveHeaders, supervisorJobs } from './results-jobs'
import { ScriptingRequests } from './backend/scripting-requests'
import { ActionRequests } from './backend/action-requests'
import { actionProgressRelay } from './action-progress'
import { indexProgressRelay } from './index-progress'
import { forwardIndexChanged } from './index-changed'
import { forwardBigQueryJobSettled } from './bigquery-job-settled'
import { clearSavedIndexes, clearSavedIndexesPrompt } from './index-store-clear'
import { SsisRequests } from './backend/ssis-requests'
import { ActivityRequests } from './backend/activity-requests'
import { LanguageRequests } from './backend/language-requests'
import { cancellableRequests, connectionRequestLimits, RendererRequests } from './backend/renderer-requests'
import { dialogQueue } from './dialog-queue'
import { saveDefaultPath } from './file-names'
import { bigQuerySetDefaultDatasetParams, bigQuerySetDefaultDatasetResultSchema, connectionAcceptSchema, connectionCancelSchema, connectionPruneSchema, indexStoreClearedSchema, proxySignInSaveSchema, queryHistoryClearSchema, queryHistoryDeleteSchema, queryHistoryGetSchema, queryHistoryListSchema, queryHistoryRecordSchema, queryHistoryTogglePinSchema, secretStorageStateSchema, validateRequest, validateResult } from './validation'
import { SqlFileStore, fileKinds, openDialogOptions, openFileKindSchema, reloadPromptSchema, saveDocument, saveFileError, saveFileSchema, type TargetCache } from './sql-files'
import { isKeptCustomKind } from '../shared/files/session'
import { openRecentEntry, RecentFilesStore, systemRecentDocuments } from './recent-files-store'
import { deliverLaunchFiles as deliverWaiting, droppedPathsSchema, fileArguments, LaunchQueue, maxLaunchFiles, openEach, secondInstanceSchema, ssisLaunchKind, validateDroppedPath, type SecondInstanceData } from './launch-files'
import { recentFilesMenuModel } from '../shared/files/recent'
import { legacyCodePage } from './text-encoding'
import { LayoutStore } from './layout-store'
import { SqlLayoutStore } from './sql-layout-store'
import { SqlFormattingProfileStore } from './sql-formatting-profiles'
import { SqlFormatTrustStore } from './sql-format-trust'
import { registerFormattingIpc } from './formatting-ipc'
import { InspectorVitalsStore } from './inspector-vitals-store'
import { SuspendSnapshotStore } from './suspend-snapshot'
import { ExplorerPinsStore } from './explorer-pins-store'
import { ConnectionFoldersStore } from './connection-folders-store'
import { ConnectionStore } from './connection-store'
import { SavedPasswordStore } from './saved-passwords'
import { ProxyCredentialStore, proxyCredentialsFile } from './proxy-credentials'
import { NetworkProxy, updaterProxyConfig, usesNetworkRoutes } from './network-proxy'
import { ConnectionAuthenticationGuard } from './connection-authentication'
import { ConnectionOpenService, validateOpenedConnection } from './connection-open'
import { ConnectionSessionCheckpoint } from './connection-session-checkpoint'
import { ConnectionWorkspaceSealer, unprovenWithoutAccount } from './connection-workspace-seal'
import { lockedCipher, safeStorageCipher, testCipher } from './secret-cipher'
import { hasPendingCredentialRequests, prepare as prepareConnection, settle as settleConnection, type Settled } from './connection-requests'
import { connectionLibrary } from './connection-library'
import { clearEntraPrompt, clearEntraTokenCache } from './entra'
import { SettingsStore } from './settings-store'
import { launchFilesRefused, packagedSmokeVariable, profilePathsRefused, sandboxRefusal, smokeDebuggingProfile, stripRemoteDebugging } from './sandbox-guard'
import { refuseDownloads } from './download-guard'
import { ShortcutStore, shortcutHandlers } from './shortcut-store'
import { effectiveRules } from '../shared/commands/effective'
import { toPlatform } from '../shared/commands/keybindings'
import { RecoveryStore, recoveryDiscardSchema, recoveryTakeSchema, recoveryWriteSchema, retentionDays } from './recovery-store'
import { sanitizeRecoveryWriteTarget, writePageRecovery } from './recovery-write'
import { migrateProfile, profileFiles } from './profile-migration'
import { prepareWorkbenchProfile, workbenchProfile } from './workbench-profile'
import { JobRecordStore, noteJobConnection, profileDeleteJobs } from './job-records'
import { cancelJobsResultSchema, jobKeySchema, jobLimits, jobsByProject, jobsWithoutTabRequestSchema, restoredJobs, type JobRecord, type RecordedJobsCancel } from '../shared/bigquery/jobs'
import { connectionKey } from '../shared/connections'
import { encodeReloadSession, legacyBigQueryExtraProjects, restoreSessionDocuments, SessionStore, sessionQueryBindingSchema, sessionWriteSchema, type SessionInput, type SessionRecord, type SessionRecordDocument } from './session-store'
import { sessionLimits, type ReloadPins, type RestoredDocument, type RestoredSession, type RestoredSsisDocument, type RestoredSsisWorkspace, type SessionWrite } from '../shared/files/session'
import { remapEditorGroups, type EditorGroupsLayout } from '../shared/editor-groups'
import { lossDetails } from '../shared/files/recovery'
import { commandTitle } from '../shared/settings/catalog'
import { SettingsConflictError } from '../shared/settings/schema'
import { anyPopoutWindowName, dialogWindowKind, dialogWindowName, editorPopoutWindowName } from '../shared/popouts'
import { scaledOverlayHeight, windowControls } from '../shared/theme/metrics'
import { AppearanceService, windowChromeFor } from './appearance'
import { applicationMenuTemplate, dispatchApplicationCommand, type ApplicationMenuActions, type ZoomRole } from './application-menu'
import { NativeMenuBridge } from './native-menu'
import { nextActivationSequence, rendererRoleSchema, runRole, UserActivation } from './window-roles'
import { installPermissionHandlers } from './permissions'
import { PopoutWindows, settledNativeTheme, zoomFactor } from './popout-windows'
import { closeAction, holdsSessionEnd, mergeCloseIntent, type CloseIntent } from './close-intent'
import { processAlive, RendererWatchdog } from './renderer-watchdog'
import { ContextMenuPopups } from './context-menu'
import { menuStyleArgument, menuStyleFor } from '../shared/menu-style'
import { stepScriptFileKinds, stepScriptOpenSchema } from '../shared/agent/step-file'
import { readStepScript } from './step-script-file'
import { contentSecurityPolicy } from '../shared/csp'
import { homedir, userInfo } from 'node:os'
import { parseWorkspaceLayout } from '../shared/layouts'
import { emptySsisLayoutState, parseSsisLayout, parseSsisLayoutFile, parseSsisLayoutState, ssisLayoutFile, type SsisLayoutState, type SsisWorkspaceLayout } from '../shared/ssis-studio/layouts'
import { cancelNotesText, jobPromptAnswer, rememberedJobAnswer, runningJobPrompt, runningJobRequestSchema, sessionPrompt, sessionPromptRequestSchema } from '../shared/sessions'
import { confirmOpenConnectionsSchema, openConnectionsAnswer, openConnectionsBox } from './open-connections'
import { actionMessageBox, actionPromptAnswer, confirmActionBox, noLongRuns, parseLongRuns, reloadDetail, restartDetail, ssisReloadWarningSuffix } from './action-prompts'
import type { LongRunState } from '../shared/long-runs.ts'
import { isBigQueryOptions } from '../shared/connections'
import { maxClipboardText, type ApiResult, type BigQueryConnectionOptions, type ConnectionOptions, type OpenedFiles, type OpenSqlFile, type OpenSsisLaunchFile, type ProviderConnectionOptions, type QueryEvent, type QueryMultiResult, type QueryResult, type RecoveredDocument, type ReloadAnswer, type RpcMethod, type RpcMethods } from '../shared/contracts'
import { QueryCloseOffers } from './query-close-offers'
import { preparePlan } from './plan-request'
import { memoryEventSchema, memoryReport } from '../shared/ipc/port-messages'
import { explorerCancelParamsSchema } from '../shared/explorer/schema.ts'
import { scriptCancelSchema } from '../shared/scripting/schema.ts'
import { actionCancelSchema } from '../shared/actions/schema.ts'
import { ssisCancelSchema } from '../shared/ssis/schema.ts'
import { ssisLaunch } from './ssis-launch'
import { activityCancelSchema } from '../shared/activity/schema.ts'
import { queryStoreCancelSchema } from '../shared/query-store/schema.ts'
import { bigQueryWindowedProfileCancelSchema } from '../shared/bigquery/windowed-profile'
import { languageCancelSchema } from '../shared/language-service'
import type { CommandId } from '../shared/commands/catalog'
import { sanitizeLabel } from '../shared/theme/format'
import type { ResolvedTheme, ThemeState } from '../shared/theme/types'
import { createUpdateRequestGuard, UpdateFailure, Updater } from './updater'
import { applyUpdate, installTargetFor, relaunchEnv, removeReplaced, testUpdateTarget, type InstallTarget } from './update-install'
import { applyStaged, helperStaging } from './update-staging'
import { assetUrl, releasesPageUrl, updateErrors, updateFeedUrl, updateLimits, updateManifestName, type InstallKind } from '../shared/updates'
import { productAppId, productDocumentFile, productLinkUrl, productName } from '../shared/product'
import { onWayland, placeWindow, WindowStateStore, WindowStateTracker, type WindowPlacement } from './window-state'
import { windowIconPath } from './window-icon'
import { BigQueryCredentials, BigQueryKeyFiles, federationSource, readCredentialFile } from './bigquery-credentials'
import { BigQueryConnectionStore } from './bigquery-connection-store'
import { connectionHistory } from './connection-history'
import { bigQueryStarProjectInputSchema, bigQueryStarredProjectsInputSchema, confirmSourceParamsSchema, pickKeyFileParamsSchema } from '../shared/bigquery-connections'
import { remoteResultIds, type RemoteDryRun } from '../shared/bigquery/remote-view'
import { bigQueryEmulatorEndpoint } from './backend/spawn-spec'

// First, before Chromium reads its command line for the DevTools handler: a packaged build never opens a debugging port,
// except for its own smoke tests on a throwaway profile, where it decrypts no saved password (sandbox-guard.ts).
const smokeProfile = smokeDebuggingProfile({ packaged: app.isPackaged, env: process.env, commandLine: app.commandLine, defaultProfile: join(app.getPath('appData'), app.getName()), platform: process.platform })
const remoteDebugging = stripRemoteDebugging(app.commandLine, app.isPackaged, smokeProfile)
// Bounded in-memory fixed-format diagnostics (zero disk writes): never captures rejection messages or sensitive values.
const diagnostics = new MainDiagnostics()
process.on('unhandledRejection', reason => { diagnostics.recordUnhandledRejection(reason) })
// Match electron-builder.yml's appId so Windows taskbar shortcuts, pinning and running windows share one AUMID.
if (process.platform === 'win32') app.setAppUserModelId(productAppId)
const here = dirname(fileURLToPath(import.meta.url))
const rendererDir = join(here, '../renderer')
const windowIcon = windowIconPath({ platform: process.platform, packaged: app.isPackaged, resourcesPath: process.resourcesPath, mainDir: here })
const developmentUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
const isRendererUrl = rendererUrlVerifier(developmentUrl)
// Built pages load from app://varia/ (app-protocol.ts), never file:, whose origin would reach every local file.
protocol.registerSchemesAsPrivileged([{ scheme: appScheme, privileges: appSchemePrivileges }])
let mainWindow: BrowserWindow | null = null
let backend: BackendSupervisor
let ssisHost: SsisHostSupervisor | undefined
let ssisRunner: LocalCrossPlatformExecutionProvider | undefined
let scriptLang: ScriptLangSupervisor | undefined
let ssisScriptEditorHost: SsisScriptEditorHost | undefined
let ssisStudioSession: SsisStudioSessionService | undefined
let ssisWinForms: SsisWinFormsService | undefined
let ssisExecution: SsisExecutionService | undefined
let ssisScriptBuildRunner: ScriptBuildRunner | undefined
let queryHistoryStoreRef: QueryHistoryStore | undefined
let gitDiffRunner: GitDiffRunner | undefined
let ssisDiff: SsisDiffService | undefined
let ssisDeployCoordinator: SsisDeployCoordinator | undefined
let ssisHostExtensions: SsisHostExtensionsClient | undefined
let resultsPort: ResultsPortHost | undefined
let resultsJobs: ResultsJobHost | undefined
// Test seams (fake backend, liveness override, __variaTest, the renderer test-mode flag) exist only in unpackaged smoke runs.
const testSeams = process.env.VARIA_SMOKE_TEST === '1' && !app.isPackaged
// The dev server has its own page origin and must consume only its own pending upgrades.
if (developmentUrl && !testSeams) {
  try { configureDevelopmentProfile(app, developmentUrl) }
  catch {
    // Fail synchronously before any store can open the installed profile.
    console.error('Varia cannot start. Check access to local application data and launch development with npm run dev from this checkout.')
    process.exit(1)
  }
}
let testHooks: BackendTestHooks | undefined
// How long a reload waits for Chromium to see a renderer only the watchdog saw go before the page gets a new window.
const lostRendererGraceMs = 5000
// The ANSI code page is read when a file needs it: the system locale is known only once the app is ready.
const fileStoreOptions = { legacyLabel: () => legacyCodePage(app.getSystemLocale()) }
let files = new SqlFileStore(fileStoreOptions)
// Main's file dialogs and prompts, one at a time: a dialog asked for while another is open waits for it. A renderer reset
// drops those not yet shown, and `rendererGeneration` tells a handler whose dialog was open then that its page is gone.
const oneDialog = dialogQueue()
let rendererGeneration = 0
// The generation of the page the main frame shows. A reload's reset moves `rendererGeneration` as navigation starts, but
// the page being replaced runs until the next one commits, and what it sends then (an AutoRecover write) is still its own.
let pageGeneration = 0
// The outgoing page's file registrations until `did-navigate` commits its replacement (resetRendererState replaces `files` earlier).
let pageFiles = files
// Restart SQL Backend while one is pending (a double-click on the banner's Restart) shares it.
let restarting: Promise<boolean> | undefined
// The answer to "Workbench not responding", while it waits or shows; repeated closes share it.
let unresponsivePrompt: Promise<void> | undefined
// The user chose Reload in the reload prompt: the next unload is allowed.
let reloadApproved = false
// The confirmed unload still needs a fresh checkpoint from the outgoing page.
let reloadRefresh: 'waiting' | 'ready' | 'failed' = 'waiting'
// Startup and Reload Window keep a checkpoint until a renderer acknowledges the restored tabs.
type SessionCheckpoint = { generation: number } & (
  { kind: 'disk'; record: Promise<SessionRecord | undefined> } |
  { kind: 'reload'; record: SessionRecord; sourceGeneration: number; recoveryIds: readonly (string | null)[] }
)
let sessionCheckpoint: SessionCheckpoint | undefined
const connectionAuthentication = new ConnectionAuthenticationGuard()
let credentialRequestsPending = () => false
let connectionOpen: ConnectionOpenService | undefined
// A packaged smoke run on its debugging port reads no file its profile names (sandbox-guard.ts): every store that
// keeps file paths, plus BigQuery credentials, refuses profile/env paths.
const pathsRefused = profilePathsRefused(smokeProfile)
// BigQuery's credential material (docs/bigquery.md, Authentication): key files by reference, and ADC found and read here.
const bigQueryKeyFiles = new BigQueryKeyFiles()
// BigQuery's saved connections (bigquery-connections.json), created with the other stores once the app is ready.
let bigQueryStore: BigQueryConnectionStore | undefined
const bigQueryCredentials = new BigQueryCredentials(bigQueryKeyFiles, {
  env: process.env, platform: process.platform, home: homedir(), emulator: bigQueryEmulatorEndpoint({ packaged: app.isPackaged, env: process.env }) !== undefined,
  pathsRefused,
  sourceConfirmed: async (keyPath, source) => !!bigQueryStore && await bigQueryStore.sourceConfirmed(keyPath, source),
  // The token-file confirmation for gcloud's ADC file: Connect's own question, asked here since no file was picked. Use It is remembered.
  askSource: async (keyPath, source) => {
    const store = bigQueryStore
    if (!store) return false
    // A second Connect that asked while the first box was open waits its turn: the first's Use It answers it too.
    const { response } = await pageDialog(async (window, signal) => await store.sourceConfirmed(keyPath, source) ? { response: 0, checkboxChecked: false } : dialog.showMessageBox(window, {
      type: 'question', title: 'Use this token file?', message: 'Your Application Default Credentials sign in with a token that Varia reads from this file each time it connects:',
      detail: `${source}\n\nUse it only if you know what writes this file. Varia asks again if the credentials name another file.`,
      buttons: ['Use It', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, signal
    }), { response: 1, checkboxChecked: false }, true)
    if (response !== 0) return false
    await store.confirmSource(keyPath, source)
    return true
  },
  restoreKeyFiles: async () => { await bigQueryStore?.peek() }
})
/** BigQuery's options as the backend takes them: main adds the credential material the renderer never holds. */
const withBigQueryCredential = async (params: unknown): Promise<unknown> => isBigQueryOptions(params as { provider?: string })
  ? { ...params as BigQueryConnectionOptions, credential: await bigQueryCredentials.material(params as BigQueryConnectionOptions, { interactive: !(params as { nonInteractive?: boolean }).nonInteractive }) } : params
const reloadRequest = z.object({
  role: z.literal('reload'), session: sessionWriteSchema,
  recoveryIds: z.array(recoveryTakeSchema.shape.id.nullable()).max(sessionLimits.documents)
}).strict().refine(value => value.recoveryIds.length === value.session.documents.length)
const targetedRoleRequest = z.object({
  role: rendererRoleSchema,
  targetWindow: z.string().refine(name => name === 'main' || anyPopoutWindowName(name) || !!dialogWindowKind(name), 'Invalid target window name.')
}).strict()
let closeApproved = false
// Methods that open connections, run queries/DDL/SSIS/kills or touch BigQuery credentials must not start once close is approved.
const closeBlockedMethods = new Set([
  'connections.connect', 'connections.databases', 'connections.changePassword', 'language.describeOutput', 'actions.execute',
  'ssis.execute', 'activity.kill', 'bigquery.account', 'bigquery.projects',
  'bigquery.copyToTable', 'bigquery.windowedProfile',
  'query.execute', 'query.executeMulti', 'query.attach', 'results.remoteQuery'
])
function assertOpenForMethod(method: string): void {
  if (closeApproved && closeBlockedMethods.has(method)) throw new BackendError('BACKEND_UNAVAILABLE', 'The application is closing.')
}
// Main asked the page to close (a quit or the window's close button) and the page has not said that its close ended
// without closing. A page that reloads or crashes first cannot finish it, so it goes to the next page.
let closePending = false
// Whether that close is a quit or only the window's (which on macOS leaves the app running).
let closeIntent: CloseIntent | undefined
/** The app is quitting (before-quit went ahead), so a closed window needs no new backend. */
let quitting = false
let backendStopped = false
let ssisHostStopped = false
let ssisRunnerStopped = false
let scriptLangStopped = false
let scriptBuildsStopped = false
let remoteHostsStopped = false
let ssisRemoteHostRegistry: RemoteHostRegistry | undefined
let ssisRemoteWinFormsClient: RemoteWinFormsClient | undefined
let ssisExecutionRouterRef: SsisExecutionRouter | undefined
let quitShutdown: Promise<void> | undefined
// The title bar starts active, so a window that never gets OS focus (smoke tests) keeps the active colors.
let windowActive = true
// The user's last click or key press in the window: the page may run Paste only just after one.
let userActivation = new UserActivation()
let mainFocusSeq = 0
let mainZSeq = 0
// The page's popped-out panels, each in its own window (popout-windows.ts). While one is open, the main page keeps its
// timers and frames running when its own window is minimized or hidden: the popouts' content runs in it.
const popouts = new PopoutWindows<BrowserWindow>({
  platform: process.platform,
  workAreas: () => screen.getAllDisplays().map(display => display.workArea),
  zoomLevel: () => mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() ? mainWindow.webContents.getZoomLevel() : 0,
  setZoomLevel: level => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.setZoomLevel(level)
      applyWindowChrome()
    }
  },
  changed: open => { if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.setBackgroundThrottling(open === 0 && !testSeams) },
  parent: () => mainWindow ?? undefined,
  parentFocusSeq: () => mainFocusSeq,
  holdClose: () => closePending && !closeApproved && !!mainWindow && !mainWindow.isDestroyed() && rendererCanConfirm(mainWindow),
  ...windowIcon ? { icon: windowIcon } : {}
})
/** The window the user is working in: a popout or main with newer trusted input (e.g. background right-click on macOS), else the focused window. */
function activeWindow(): { window: BrowserWindow; activation: UserActivation } | undefined {
  const main = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
  const focused = popouts.focused()
  const recent = popouts.recent()
  if (focused) {
    const focusedSeq = Math.max(focused.focusSeq, focused.activation.sequence)
    if (recent && recent.window !== focused.window && recent.activation.sequence > focusedSeq && (!main || !userActivation.recent() || recent.activation.sequence > userActivation.sequence)) return recent
    if (main && userActivation.recent() && userActivation.sequence > focusedSeq) return { window: main, activation: userActivation }
    return focused
  }
  if (recent && (!main || (recent.activation.sequence > userActivation.sequence && recent.activation.sequence > mainFocusSeq))) return recent
  return main ? { window: main, activation: userActivation } : undefined
}
let layouts: SqlLayoutStore
let ssisLayouts: LayoutStore<SsisWorkspaceLayout, SsisLayoutState>
let appearance: AppearanceService
// Help › Check for Updates; created once the app is ready (its network session needs that).
let updater: Updater | undefined
let updateTarget: InstallTarget | undefined
// Smoke runs point updates at their own loopback feed; their install writes a marker instead of running anything.
const testUpdateFeed = testSeams && /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/.test(process.env.VARIA_TEST_UPDATE_FEED ?? '') ? process.env.VARIA_TEST_UPDATE_FEED : undefined
// Tests use their own profile so layout checks never modify the user's workspace preferences.
if (testSeams && process.env.VARIA_TEST_USER_DATA) app.setPath('userData', process.env.VARIA_TEST_USER_DATA)
if (smokeProfile) {
  app.setPath('userData', smokeProfile)
  console.error(`Remote debugging is on for a packaged smoke run (${packagedSmokeVariable}=1) on its own profile; saved passwords are locked.`)
}
// The main window's place between runs (window-state.ts). Smoke suites open at the default place unless they ask for it
// (VARIA_TEST_WINDOW_STATE=1), so one suite's resized window never carries into its next launch.
const windowStateKept = !testSeams || process.env.VARIA_TEST_WINDOW_STATE === '1'
const windowStates = new WindowStateStore(join(app.getPath('userData'), 'window-state.json'))
// Read at once, so the first window waits for nothing more than a small file read already done.
const windowStateRead = windowStateKept ? windowStates.load().catch(() => undefined) : Promise.resolve(undefined)
const canPositionWindow = () => !onWayland(process.platform, { ozonePlatform: app.commandLine.getSwitchValue('ozone-platform'), ozonePlatformHint: app.commandLine.getSwitchValue('ozone-platform-hint') }, process.env)
let windowTracker = new WindowStateTracker({ platform: process.platform, canPosition: canPositionWindow(), save: state => windowStates.save(state) })
// Tools › Options. Constructing it reads nothing; code that acts on a value awaits load(), and current() is for menu titles.
const profileDirectory = workbenchProfile(app.getPath('userData'))
const settings = new SettingsStore(join(profileDirectory, 'settings.json'), join(profileDirectory, 'scripting-options.json'))
// File › Recent Files. macOS's Dock menu follows it, except in smoke runs, which must not add to the user's.
const systemRecent = testSeams || smokeProfile ? undefined : systemRecentDocuments(process.platform, app)
const recent = new RecentFilesStore(join(app.getPath('userData'), 'recent-files.json'), { ...systemRecent ? { system: systemRecent } : {}, pathsRefused })
// AutoRecover's copies of unsaved queries, user-only, in the profile; see recovery-store.ts.
const recovery = new RecoveryStore(join(profileDirectory, profileFiles.autoRecover.current), { pathsRefused })
// Hot exit's copy of the open tabs, user-only, in the profile; see session-store.ts.
const openSession = new SessionStore(join(profileDirectory, profileFiles.session.current), { pathsRefused })
// BigQuery jobs main heard of, under their tabs' job keys (docs/bigquery.md, Re-attaching to jobs); never their SQL or secrets.
const jobRecords = new JobRecordStore(join(profileDirectory, profileFiles.session.current), { onWriteError: () => console.error('The BigQuery job records could not be written.') })
// Each running BigQuery request's job key and the jobs it reported, so Leave it running (query.cancel detach) marks only those.
const requestJobKeys = new Map<string, { jobKey: string, seen: ReadonlySet<string> }>()
const closeOffers = new QueryCloseOffers()
// From the start of a quit: the kept tabs' job keys, which bigquery.endIdleSessions leaves (keepJobKeys).
let quitKeepJobKeys: readonly string[] | undefined
// Idle BigQuery sessions bigquery.endIdleSessions could not end before a Reload or restart, until a ready page shows them.
let pendingFailedAborts = 0
// Each BigQuery connection's saved profile, so its jobs' records can be cancelled after a restart without a connection.
const connectionProfiles = new Map<string, string>()
// The connection the backend reported each job on, so deleting a profile leaves the jobs of tabs still connected through it alone.
const jobConnections = new Map<string, string>()
/** Up to ten job ids as a box's bullet list, counting the rest. */
function listedIds(jobIds: readonly string[]): string {
  return [...jobIds.slice(0, 10).map(jobId => `• ${jobId}`), ...jobIds.length > 10 ? [`… and ${jobIds.length - 10} more`] : []].join('\n')
}
/** Remembers the saved BigQuery profile a new connection was opened from (matched by its identity, as the library does). */
async function rememberConnectionProfile(connectionId: string, options: ProviderConnectionOptions, context: unknown): Promise<void> {
  if (options.provider !== 'bigquery' || !bigQueryStore) return
  // The entry Connect chose wins over another saved with the same settings (the library allows twins).
  const selected = z.object({ selectedProfileId: z.uuid() }).safeParse(context).data?.selectedProfileId
  const key = connectionKey(options), matching = (await bigQueryStore.peek()).library.profiles.filter(item => connectionKey(item.options) === key)
  // A handle Connect handed back again (same settings) keeps the profile it was first opened from while that still exists.
  const kept = connectionProfiles.get(connectionId)
  if (kept !== undefined && matching.some(item => item.id === kept)) return
  const profile = matching.find(item => item.id === selected) ?? matching[0]
  if (!profile) return
  connectionProfiles.set(connectionId, profile.id)
  // Bounded: the least recently used handles go first (profileOf moves a handle to the end).
  while (connectionProfiles.size > 512) connectionProfiles.delete(connectionProfiles.keys().next().value!)
}
/** The saved profile of a connection that runs a job, marked as recently used so the bound evicts idle handles first. */
function profileOf(connectionId: string): string | undefined {
  const profile = connectionProfiles.get(connectionId)
  if (profile !== undefined) { connectionProfiles.delete(connectionId); connectionProfiles.set(connectionId, profile) }
  return profile
}
/**
 * Cancels recorded jobs through their saved profiles' credentials (bigquery.cancelJobs: no connection handle; it waits for
 * DONE and ends each job's session). A job whose profile is gone, or that ran on an ad-hoc connection, cannot be cancelled
 * so; it is listed by id. Cancelled jobs' records go.
 */
async function cancelRecordedJobs(records: readonly JobRecord[]): Promise<RecordedJobsCancel> {
  const jobs: RecordedJobsCancel['jobs'][number][] = [], uncancellable: string[] = []
  let profiles: Awaited<ReturnType<NonNullable<typeof bigQueryStore>['load']>>['library']['profiles']
  try {
    profiles = bigQueryStore ? (await bigQueryStore.peek()).library.profiles : []
  } catch (error) {
    // Profiles unread: every job is listed as not cancelled, with why, rather than the answer failing without a word.
    const message = error instanceof Error ? error.message.slice(0, 1000) : 'The saved BigQuery connections could not be read.'
    return { jobs: records.map(record => ({ jobId: record.jobId, cancelled: false, error: message })), uncancellable: [] }
  }
  const groups = new Map<string, { profile: typeof profiles[number]; project: string; records: JobRecord[] }>()
  for (const record of records) {
    const profile = record.profileId ? profiles.find(item => item.id === record.profileId) : undefined
    if (!profile) { uncancellable.push(record.jobId); continue }
    const key = `${profile.id}\n${record.project}`
    const group = groups.get(key) ?? { profile, project: record.project, records: [] }
    group.records.push(record)
    groups.set(key, group)
  }
  for (const { profile, project, records: group } of groups.values()) {
    const { authentication, keyFile, impersonateServiceAccount } = profile.options
    const params = { authentication, ...keyFile ? { keyFile } : {}, ...impersonateServiceAccount ? { impersonateServiceAccount } : {} }
    for (let next = 0; next < group.length; next += jobLimits.cancel) {
      const chunk = group.slice(next, next + jobLimits.cancel)
      try {
        const credential = await bigQueryCredentials.material(params)
        const result = cancelJobsResultSchema.parse(await backend.request('bigquery.cancelJobs', { ...params, project, jobs: chunk.map(record => ({ jobId: record.jobId, ...record.location ? { location: record.location } : {} })), credential }))
        jobs.push(...result.jobs)
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 1000) : 'The jobs could not be canceled.'
        for (const record of chunk) jobs.push({ jobId: record.jobId, cancelled: false, error: message })
      }
    }
  }
  jobRecords.dropJobs(jobs.filter(job => job.cancelled).map(job => job.jobId))
  return { jobs, uncancellable }
}
const agoText = (ms: number) => { const minutes = Math.max(0, Math.floor(ms / 60_000)); return minutes < 1 ? 'just now' : minutes === 1 ? '1 minute ago' : minutes < 120 ? `${minutes} minutes ago` : `${Math.floor(minutes / 60)} hours ago` }
function deliverFailedAborts(): void {
  if (!pendingFailedAborts || !rendererReady || !mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('varia:failed-aborts', Math.min(pendingFailedAborts, 2 ** 31 - 1))
  pendingFailedAborts = 0
}
const connectionSession = new ConnectionSessionCheckpoint(connectionAuthentication, openSession, () => credentialRequestsPending(), async () => {
  await connectionOpen?.whenCancelledWorkDrained()
}, generation => {
  if (generation !== pageGeneration || generation !== rendererGeneration) throw new Error('The workbench changed while keeping the session.')
}, async workspace => workspaceSealer?.seal(workspace))
// Seals the session's silent connection targets with the OS key once the app is ready (connection-workspace-seal.ts).
let workspaceSealer: ConnectionWorkspaceSealer | undefined
let indexStore: IndexStoreConfig | undefined
// Whether a page of this process has taken the session: only the first also reopens what a crashed run restored.
let sessionTaken = false
// Smoke suites keep the quit prompts they check unless they ask for hot exit (VARIA_TEST_HOT_EXIT=1).
const hotExitAvailable = !(testSeams && process.env.VARIA_TEST_HOT_EXIT === '0')
// Smoke suites read colours and boxes as soon as a state changes, so they reduce motion under emulated media without the setting.
const followSystemMotion = testSeams && process.env.VARIA_TEST_FOLLOW_SYSTEM_MOTION === '1'
/** The crash, hang and reload prompts' details for `generation`'s page: AutoRecover's wording once it kept that page's
 *  queries. A page has records only after a write, which waited for settings, so `current()` holds the loaded values. */
// Taken before a crash's reset restarts the backend (which forgets its providers), so the prompt still says what became of BigQuery jobs.
function lossDetailsFor(generation: number, restores?: 'pins' | 'session', bigQuery = backend?.hasProvider('bigquery') ?? false) {
  const values = settings.current()
  return lossDetails({ enabled: values['environment.autoRecover.enabled'], minutes: values['environment.autoRecover.intervalMinutes'], saved: recovery.hasRecords(generation) }, restores, bigQuery)
}
// Tools › Options › Environment › Shortcuts. Only main reads and writes the file; menus read current() (empty until the first load).
const shortcuts = new ShortcutStore(join(app.getPath('userData'), 'shortcuts.json'))
/** The effective rules main's menus show: the catalogue ⊕ scheme ⊕ the user's file, as the renderer computes them. */
const shortcutRules = () => effectiveRules(toPlatform(process.platform), shortcuts.current()).rules
/** A command's title with its setting filled in (Select Top <n> Rows), from validated settings only. */
const menuTitle = (id: CommandId, title: string) => commandTitle(id, settings.current(), title)
// The palette's theme picker shows themes before one is chosen; the window chrome follows the shown theme.
// The page's long runs (a restore, Create Catalog), which the reload prompt names; a new page starts with none.
let longRuns: LongRunState = noLongRuns
let previewTheme: ResolvedTheme | null = null
let previewSeq = 0
// Renderer lifecycle: exit confirmation needs a live workbench that has subscribed to commands.
let rendererLoaded = false
let rendererReady = false
let rendererUnresponsive = false
// Native context menus on macOS; smoke tests may choose either style on any platform. Either condition shows one: a
// right-click on an inactive macOS window does not focus it but is input, and VoiceOver's VO+Shift+M is no input but
// comes from the focused window. Hidden smoke windows are never focused, so their menus need a click or key: no bypass.
const menuStyle = menuStyleFor(process.platform, testSeams ? process.env : {})
const contextMenus = new ContextMenuPopups<BrowserWindow>({
  style: menuStyle, platform: process.platform, userCanAct: () => (!!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) || userActivation.recent() || !!popouts.focused() || !!popouts.recent(), build: template => Menu.buildFromTemplate(template),
  title: (id, title) => menuTitle(id, title), rules: shortcutRules
})
// Files named on the command line, from a second instance, by macOS (open-file) or by a drop, until the page takes them.
// A packaged smoke run on its debugging port takes none of them, and hands none to another instance.
const launchFiles = new LaunchQueue(launchFilesRefused(smokeProfile))
const commandLineFiles = (argv: readonly string[], cwd: string) => fileArguments(argv, { cwd, defaultApp: !!process.defaultApp })
const ownFiles = launchFilesRefused(smokeProfile) ? [] : commandLineFiles(process.argv, process.cwd())
launchFiles.add(ownFiles)
// A second instance would overwrite this instance's layouts and connection library, so it hands its files to this one
// as additional data (which Chromium passes on as it was, while it may reorder the command line) and quits.
const primaryInstance = app.requestSingleInstanceLock({ files: ownFiles } satisfies SecondInstanceData)
if (!primaryInstance) app.quit()
app.on('second-instance', (_event, argv, workingDirectory, data) => {
  const handed = secondInstanceSchema.safeParse(data)
  launchFiles.add(handed.success ? handed.data.files : commandLineFiles(argv, workingDirectory))
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
  deliverLaunchFiles()
})
// macOS opens documents through the app (a double-click in Finder, a drop on the Dock icon), even before it is ready.
let started = false
app.on('open-file', (event, path) => {
  event.preventDefault()
  launchFiles.add([path])
  if (started && !mainWindow) createWindow()
  else deliverLaunchFiles()
})

// Ids come from main's compiled catalogue; the renderer checks them again before executing.
function command(id: CommandId): void { dispatchApplicationCommand(id, mainWindow, () => app.showAboutPanel()) }

function trusted(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return false
  const senderUrl = event.senderFrame?.url
  return !!senderUrl && isRendererUrl(senderUrl)
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof z.ZodError) return error.issues[0]?.message ?? fallback
  return error instanceof Error ? error.message : fallback
}

/** A backend failure keeps its code and, for a failed connection, its details (never the connection string or password). */
function failure(error: unknown, fallback: string): ApiResult<never> {
  if (error instanceof SettingsConflictError) return error.response
  if (!(error instanceof BackendError)) return { ok: false, error: errorMessage(error, fallback) }
  return { ok: false, error: errorMessage(error, fallback), code: error.code, ...(error.details ? { details: error.details } : {}) }
}

function handle<T>(channel: string, action: (value: unknown) => Promise<T> | T): void {
  ipcMain.handle(channel, async (event, value: unknown): Promise<ApiResult<T>> => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try { return { ok: true, value: await action(value) } }
    catch (error) { return failure(error, 'The operation failed.') }
  })
}

/** A quit that stopped or whose page was replaced keeps no tab's job records any more: the drops it held apply. */
function releaseQuitJobs(apply = true): void {
  quitKeepJobKeys = undefined
  jobRecords.releaseHolds(apply)
}

/** End the old page's sessions. A replacement page can still retry an unacknowledged restore. */
function resetRendererState({ relaunch = true, replacePage = false } = {}): void {
  // A quit abandoned by a crash or reload: its kept keys belong to a page that is gone.
  if (!closeApproved) releaseQuitJobs()
  rendererReady = false
  reloadApproved = false
  reloadRefresh = 'waiting'
  rendererGeneration++
  const checkpoint = sessionCheckpoint
  sessionCheckpoint = replacePage && checkpoint && (
    checkpoint.kind === 'disk'
    || checkpoint.record.documents.length
    || checkpoint.record.workspace?.targets.length
    || checkpoint.record.activeWorkspace === 'ssis'
    || Boolean(checkpoint.record.ssisWorkspaces?.length)
    || Boolean(checkpoint.record.ssisDocuments?.length)
  )
    ? { ...checkpoint, generation: rendererGeneration } : undefined
  longRuns = noLongRuns
  // Close any open native context menu and abort any open message box before destroying popouts that may parent them.
  menuBridge.reset()
  contextMenus.close()
  oneDialog.reset()
  // A popout's content belongs to the page that opened it.
  popouts.closeAll()
  endPreview()
  resultsPort?.reset()
  resultsJobs?.reset()
  connectionOpen?.reset({ replaceRenderer: true })
  if (!hotExitAvailable) connectionOpen?.retainTargets([])

  void (relaunch ? backend?.restart('reload') : backend?.stop())
  void ssisWinForms?.reset()
  void ssisExecution?.reset()
  void (relaunch ? ssisHost?.reset() : ssisHost?.stop())
  void (relaunch ? ssisRunner?.reset() : ssisRunner?.stop())
  void (relaunch ? scriptLang?.reset() : scriptLang?.stop())
  const remoteProviders = ssisExecutionRouterRef?.listProviders() ?? []
  void shutdownRemoteSsisResources({
    hybridProviders: remoteProviders.filter((provider): provider is HybridExecutionCoordinator => provider instanceof HybridExecutionCoordinator),
    remoteWinForms: ssisRemoteWinFormsClient,
    remoteProviders: remoteProviders.filter(provider => provider.kind === 'remoteWindows'),
    tunnels: ssisRemoteHostRegistry?.tunnels
  })
  ssisScriptEditorHost?.reset()
  ssisHostExtensions?.clearCache()
  void ssisScriptBuildRunner?.killAll(!relaunch)
  void gitDiffRunner?.killAll()
  ssisDiff?.reset()
  ssisDeployCoordinator?.clear()
  pendingSsisLaunchFiles.clear()
  for (const entry of pendingSsisSessionRestores.values()) {
    ssisStudioSession?.discardPreparedHandle(entry.handle.id)
  }
  pendingSsisSessionRestores.clear()
  ssisStudioSession?.reset()
  // Reads still finishing for the old page can only register files in its own store.
  files = new SqlFileStore(fileStoreOptions)
}

/** A dialog the page asked for, on the active non-dialog window (popout or main), in turn. If the page reloads or
 *  crashes before the user answers, the answer is `cancelled`: that page is gone, and what it asked for must not happen
 *  for the next one. A message box is `abortable`: it gets a signal, and the reset closes it then, so the crash prompt
 *  and the next page's dialogs do not wait behind it (a file chooser cannot be closed from main). */
function pageDialog<T>(show: (window: BrowserWindow, signal?: AbortSignal) => Promise<T>, cancelled: T, abortable = false): Promise<T> {
  const asked = rendererGeneration
  return oneDialog(async signal => {
    const main = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    const parent = popouts.dialogParent(main ? { window: main, activation: userActivation, focusSeq: mainFocusSeq } : undefined)
    if (!parent || parent.isDestroyed()) return cancelled
    if (parent.isMinimized()) parent.restore()
    const release = parent === main ? undefined : popouts.attachDialog(parent)
    let settled = false
    let onClosed: (() => void) | undefined
    try {
      return await new Promise<T>((resolve, reject) => {
        onClosed = () => { if (!settled) { settled = true; resolve(cancelled) } }
        parent.once('closed', onClosed)
        show(parent, signal).then(
          value => { if (!settled) { settled = true; resolve(value) } },
          error => { if (!settled) { settled = true; reject(error) } }
        )
      })
    } finally {
      if (onClosed && !parent.isDestroyed()) parent.removeListener('closed', onClosed)
      release?.()
    }
  }, cancelled, abortable).then(answer => asked === rendererGeneration ? answer : cancelled)
}

/** Visual Studio's Save of Read-Only File, for a plain Save. Cancel, and a page that reloads meanwhile, save nothing. */
async function askReadOnly(path: string): Promise<'saveAs' | 'overwrite' | 'cancel'> {
  const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
    type: 'warning', title: 'Save of Read-Only File', message: `The file ${path} cannot be saved because it is write-protected.`,
    detail: 'You can either save the file in a different location or Varia SQL Manager can attempt to remove the write-protection and overwrite the file in its current location.',
    buttons: ['Save As…', 'Overwrite', 'Cancel'], defaultId: 0, cancelId: 2, noLink: true, signal
  }), { response: 2, checkboxChecked: false }, true)
  return response === 0 ? 'saveAs' : response === 1 ? 'overwrite' : 'cancel'
}

/** A file read in the ANSI code page is saved only as Unicode, and only once the user agrees. */
async function askUnicode(name: string, codePage: string): Promise<boolean> {
  const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
    type: 'question', title: 'Save as Unicode', message: `${name} was read as ${codePage}.`,
    detail: 'Varia SQL Manager saves only Unicode. Save it as UTF-8 with a byte order mark, which other tools read correctly?',
    buttons: ['Save as UTF-8', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true, signal
  }), { response: 1, checkboxChecked: false }, true)
  return response === 0
}

/** File changed, before a Save replaces a change another program made to the file. */
async function askChanged(path: string): Promise<boolean> {
  const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
    type: 'warning', title: 'File changed', message: `The file ${path} was changed outside Varia SQL Manager.`, detail: 'Saving replaces those changes with this query.',
    buttons: ['Save', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, signal
  }), { response: 1, checkboxChecked: false }, true)
  return response === 0
}

/** File changed, before an SSIS Studio save replaces a change another program made to a package or connection manager. */
async function askSsisOverwrite(path: string): Promise<'overwrite' | 'reload' | 'cancel'> {
  const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
    type: 'warning', title: 'File changed', message: `The file ${path} was changed outside Varia SQL Manager.`,
    detail: 'Overwrite saves your version over those changes. Reload reads the file again and loses your unsaved edits to it.',
    buttons: ['Overwrite', 'Reload', 'Cancel'], defaultId: 2, cancelId: 2, noLink: true, signal
  }), { response: 2, checkboxChecked: false }, true)
  return response === 0 ? 'overwrite' : response === 1 ? 'reload' : 'cancel'
}

/** Before an SSIS folder leaves Restricted Mode. Cancel is the default: Enter or a second click may land on a dialog that has just opened. */
async function askTrustFolder({ name, folder }: SsisTrustRequest): Promise<boolean> {
  const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
    type: 'warning', title: 'Trust Folder', message: `Do you trust the files in the folder of "${name}"?`,
    detail: `${folder}\n\nTrusting it lets Varia build and run its packages, compile its C# scripts and test its connections. Trust a folder only if you know where its files come from.`,
    buttons: ['Trust Folder', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, signal
  }), { response: 1, checkboxChecked: false }, true)
  return response === 0
}

/** Visual Studio's question about an open file another program changed; the "All" answers cover the rest of one check. */
async function askReload(path: string, dirty: boolean, more: boolean): Promise<ReloadAnswer> {
  const answers: ReloadAnswer[] = more ? ['yes', 'yesToAll', 'no', 'noToAll'] : ['yes', 'no']
  const no = more ? 2 : 1
  const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
    type: 'question', title: 'File changed', message: path,
    detail: dirty ? 'This file has been modified outside of the source editor. Do you want to reload it and lose the changes made in the source editor?' : 'This file has been modified outside of the source editor. Do you want to reload it?',
    buttons: more ? ['Yes', 'Yes to All', 'No', 'No to All'] : ['Yes', 'No'], defaultId: 0, cancelId: no, noLink: true, signal
  }), { response: no, checkboxChecked: false }, true)
  return answers[response] ?? 'no'
}

/** Why a file did not open, in a sentence rather than the system's wording, which repeats the path. */
function openError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' ? 'The file does not exist.' : code === 'EACCES' || code === 'EPERM' ? 'Access to the file was denied.' : errorMessage(error, 'The file could not be opened.')
}

/**
 * Reads and registers files main was handed, never ones the page named: absolute paths to regular files, folders
 * skipped without a word, and each opened file put first in Recent Files. What fails is reported as "name: reason",
 * and the rest still open (File › Open's selection too). With `folder`, a folder is reported with it instead (a macOS
 * package the Open dialog returned).
 */
const pendingSsisLaunchFiles = new Map<string, { readonly path: string; readonly kind: 'solution' | 'project' | 'package' }>()
const pendingSsisSessionRestores = new Map<string, {
  readonly handle: RegisteredSsisHandle
  readonly batchEpoch: number
  readonly batchUserOpenEpoch: number
}>()
const ssisLaunchTokenSchema = z.object({
  token: z.string().min(1).max(128),
  mode: z.enum(['add', 'replace']).optional()
}).strict()
const ssisRestoreTokenSchema = z.object({ token: z.string().min(1).max(128) }).strict()
const ssisDiscardLaunchSchema = z.object({ tokens: z.array(z.string().min(1).max(128)).max(64) }).strict()

const droppedPathPolicy = () => ({ userData: app.getPath('userData'), home: homedir(), env: process.env, platform: process.platform })
async function openPaths(paths: readonly string[], folderOrDropped?: string | ReadonlySet<string>): Promise<OpenedFiles> {
  const folder = typeof folderOrDropped === 'string' ? folderOrDropped : undefined
  const dropped = typeof folderOrDropped === 'string' ? undefined : folderOrDropped
  const targets = files.targets()
  const ssisFiles: OpenSsisLaunchFile[] = []
  const result = await openEach(paths, async rawPath => {
    const path = dropped?.has(rawPath) ? await validateDroppedPath(rawPath, droppedPathPolicy()) : rawPath
    const ssisKind = ssisLaunchKind(path, process.platform)
    if (ssisKind) {
      if (!isAbsolute(path)) throw new Error('The path is not absolute.')
      if ((await stat(path)).isDirectory()) {
        if (folder) throw new Error(folder)
        return undefined
      }
      if (ssisKind === 'ispac') {
        if (!ssisDeployCoordinator) throw new Error('SSIS Studio is unavailable in this session.')
        const picked = await ssisDeployCoordinator.registerPickedIspacFile(path)
        ssisFiles.push({ token: picked.fileId, kind: 'ispac', name: picked.displayName, byteLength: picked.sizeBytes })
        return undefined
      }
      const token = randomUUID()
      pendingSsisLaunchFiles.set(token, { path, kind: ssisKind })
      if (pendingSsisLaunchFiles.size > 64) {
        const oldest = pendingSsisLaunchFiles.keys().next().value
        if (oldest !== undefined) pendingSsisLaunchFiles.delete(oldest)
      }
      ssisFiles.push({ token, kind: ssisKind, name: basename(path) })
      return undefined
    }
    const file = await openPath(path, targets)
    if (!file && folder) throw new Error(folder)
    return file
  }, openFailure)
  return ssisFiles.length ? { ...result, ssisFiles } : result
}
/** One file main was handed, read as Open reads it and put first in Recent Files; undefined for a folder. */
async function openPath(path: string, targets: TargetCache = files.targets()): Promise<OpenSqlFile | undefined> {
  if (!isAbsolute(path)) throw new Error('The path is not absolute.')
  if ((await stat(path)).isDirectory()) return undefined
  const file = await files.read(path, { targets })
  void recent.add(file.path).catch(() => {})
  return file
}
const openFailure = (path: string, error: unknown) => `${basename(path)}: ${openError(error)}`.slice(0, 600)

/** Resolves file ids to main's paths and the disk versions under the buffers before the registry is reset. */
function sessionInput(request: SessionWrite): SessionInput {
  const documents = request.documents.map(({ fileId, ...document }) => ({
    ...document, ...fileId ? files.sessionFile(fileId) : undefined
  }))
  const ssis = ssisStudioSession?.resolveSessionWrite(request, id => ssisScriptEditorHost?.getSessionSourceInfo(id))
  return {
    documents,
    activeIndex: request.activeIndex,
    ...request.groups ? { groups: request.groups } : {},
    ...request.workspace ? { workspace: connectionAuthentication.project(request.workspace) } : {},
    ...request.activeWorkspace ? { activeWorkspace: request.activeWorkspace } : {},
    ...ssis?.ssisWorkspaces?.length ? { ssisWorkspaces: ssis.ssisWorkspaces } : {},
    ...ssis?.ssisActiveWorkspaceIndex !== undefined ? { ssisActiveWorkspaceIndex: ssis.ssisActiveWorkspaceIndex } : {},
    ...ssis?.ssisDocuments?.length ? { ssisDocuments: ssis.ssisDocuments } : {},
    ...ssis?.ssisActiveIndex !== undefined ? { ssisActiveIndex: ssis.ssisActiveIndex } : {},
    ...ssis?.ssisGroups ? { ssisGroups: ssis.ssisGroups } : {}
  }
}

function reloadCheckpoint(pins?: ReloadPins): Extract<SessionCheckpoint, { kind: 'reload' }> {
  const session = pins?.session ?? { documents: [], activeIndex: -1 }
  return {
    kind: 'reload', generation: rendererGeneration + 1, sourceGeneration: rendererGeneration,
    ...encodeReloadSession(sessionInput(session), pins?.recoveryIds ?? [], id => recovery.reserved(id, rendererGeneration))
  }
}

function pendingReload(): boolean {
  return pageGeneration === rendererGeneration && sessionCheckpoint?.kind === 'reload' && sessionCheckpoint.generation === rendererGeneration + 1
}

/** Reopens a kept tab. A clean file reads from disk again, and a dirty tab has its saved text even if the file is gone. */
async function reopenDocument(document: SessionRecordDocument, targets: TargetCache, restoreFiles: SqlFileStore = files): Promise<RestoredDocument> {
  const { path, text, fileSha256, ...rest } = document
  if (text !== undefined) {
    // A kept custom document's text is its kept state: it never has a file.
    const file = path && !isKeptCustomKind(document.kind) ? await restoreFiles.register(path, document.kind, { baseSha256: fileSha256 }, targets) : undefined
    return { ...rest, text, ...file ? { file } : {} }
  }
  if (!path || isKeptCustomKind(document.kind)) throw new Error(`${document.name} could not be reopened.`)
  try {
    const file = await restoreFiles.read(path, { kind: document.kind, targets })
    return { ...rest, eol: file.eol, text: file.content, dirty: false, file: { id: file.id, name: file.name, path: file.path, encoding: file.encoding, ...file.codePage ? { codePage: file.codePage } : {}, readOnly: file.readOnly } }
  } catch (error) { throw new Error(`${basename(path)} could not be reopened: ${openError(error)}`.slice(0, 600)) }
}

function sendOpened(opened: OpenedFiles): void {
  if (mainWindow && !mainWindow.isDestroyed() && (opened.files.length || opened.errors.length || opened.ssisFiles?.length)) mainWindow.webContents.send('varia:files-opened', opened)
}

/** Opens the files waiting for the page, once it is ready. */
function deliverLaunchFiles(): void {
  deliverWaiting(launchFiles, { ready: () => rendererReady && !!mainWindow, generation: () => rendererGeneration, open: openPaths, send: sendOpened })
}

/** Items shown in recently used file lists; the default while settings.json cannot be read. */
const recentCount = async () => (await settings.load().catch(() => ({ values: settings.current() }))).values['environment.recentFiles.count']
async function recentFiles() {
  await recent.load()
  return recent.list(await recentCount())
}
function publishRecentFiles(): void {
  void recentFiles().then(list => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:recent-files-changed', list) }, () => {})
}
/** A Recent Files entry: opened as an Open would; a file that is gone offers to leave the list, and any other failure says why. */
function openRecent(id: string): Promise<OpenedFiles> {
  return openRecentEntry(recent, id, {
    open: openPath, describe: openFailure,
    askRemove: async path => (await pageDialog((window, signal) => dialog.showMessageBox(window, {
      type: 'warning', title: 'Recent Files', message: `${basename(path)} cannot be opened.`, detail: `${path} no longer exists. Remove it from the Recent Files list?`,
      buttons: ['Remove', 'Keep'], defaultId: 0, cancelId: 1, noLink: true, signal
    }), { response: 1, checkboxChecked: false }, true)).response === 0
  })
}

function armClose(intent: CloseIntent): void {
  closePending = true
  closeIntent = mergeCloseIntent(closeIntent, intent)
}

/** Asks the page to close, as the window's close button and a quit do; the request outlives a reload or crash. */
function requestClose(intent: CloseIntent): void {
  armClose(intent)
  if (rendererReady) command('window.close')
}

/** Restarting closes every connection and rolls back open transactions, and stops a long run part way (the page lets
 *  Restart through while the backend does not answer), so main asks first when there are any, naming the run. They are
 *  counted when the prompt's turn comes (another dialog may be open first), and a request made while one is pending
 *  shares its answer, so a double-click restarts once. */
/**
 * A BigQuery request's job records (docs/bigquery.md, Re-attaching to jobs): each `query.job` event is recorded under the
 * request's job key before it is forwarded, so no renderer port need be open. Once the summary reached the tab, the
 * finished jobs it read are dropped (their results are in the tab), and a stopped request's jobs too. A request that ends
 * without a summary (BACKEND_LOST) or left running (`detached`, `superseded`) keeps them for a re-attach.
 */
function jobRecorder(queryId: string, jobKey: string, profileId?: string, connectionId?: string, attachJobId?: string) {
  const seen = new Set<string>()
  const entry = { jobKey, seen }
  requestJobKeys.set(queryId, entry)
  // A summary answered after a reload or crash replaced the page (a restart waits for bigquery.endIdleSessions first) never
  // reached a tab: its records stay for the kept tab to re-attach.
  const generation = rendererGeneration
  return {
    event(event: QueryEvent): void {
      if (event.type !== 'query.job') return
      seen.add(event.jobId); jobRecords.record(jobKey, event, profileId)
      if (connectionId !== undefined) noteJobConnection(jobConnections, event.jobId, connectionId, () => jobRecords.list().map(record => record.jobId), jobLimits.records)
    },
    summary(result: QueryResult): void {
      // Leave it running on Close Results: marked from the answer itself, which may arrive before query.cancel's does.
      if (result.status === 'detached') { jobRecords.markDetached(jobKey, seen); return }
      if (result.status === 'superseded' || generation !== rendererGeneration) return
      // A re-attach refused by its identity check (another account's job, or one gone): the tab drops it, and so does its
      // record, which would otherwise hand it back at every restore.
      // One reported before failing passed its check (a sign-in check failing mid-poll): its record stays.
      if (attachJobId !== undefined && !seen.has(attachJobId) && result.status === 'failed' && result.error?.code === 'AUTH_IDENTITY') jobRecords.drop(jobKey, record => record.jobId === attachJobId)
      jobRecords.drop(jobKey, record => seen.has(record.jobId) && (record.state === 'done' || result.status === 'cancelled' || result.status === 'timedOut'))
    },
    end(): void { if (requestJobKeys.get(queryId) === entry) requestJobKeys.delete(queryId) }
  }
}

function multiJobRecorder(_queryId: string, jobKey: string, targets: RpcMethods['query.executeMulti']['params']['targets']) {
  const seenScoped = new Set<string>()
  const targetOfJob = new Map<string, string>()
  const targetConnections = new Map(targets.map(target => [target.targetKey, target.connectionId] as const))
  const generation = rendererGeneration
  const scopedKey = (project: string, jobId: string) => `${project}:${jobId}`
  return {
    event(event: QueryEvent): void {
      if (event.type !== 'query.job') return
      const targetConnectionId = event.targetKey !== undefined ? targetConnections.get(event.targetKey) : undefined
      const scoped = scopedKey(event.project, event.jobId)
      if (event.targetKey !== undefined) targetOfJob.set(scoped, event.targetKey)
      const resolvedProfileId = event.targetKey !== undefined ? profileOf(targetConnectionId ?? '') : undefined
      seenScoped.add(scoped); jobRecords.record(jobKey, event, resolvedProfileId)
      if (targetConnectionId !== undefined) noteJobConnection(jobConnections, event.jobId, targetConnectionId, () => jobRecords.list().map(record => record.jobId), jobLimits.records)
    },
    summary(result: QueryMultiResult): void {
      if (generation !== rendererGeneration) return
      const targetStatus = new Map(result.targets.map(target => [target.targetKey, target.status] as const))
      jobRecords.drop(jobKey, record => {
        const scoped = scopedKey(record.project, record.jobId)
        if (!seenScoped.has(scoped)) return false
        const key = targetOfJob.get(scoped)
        const status = key === undefined ? undefined : targetStatus.get(key)
        if (status === undefined) return record.state === 'done' || result.status === 'cancelled' || result.status === 'timedOut'
        if (status === 'failed' || status === 'commitInDoubt') return record.state === 'done'
        return record.state === 'done' || status === 'cancelled' || status === 'timedOut' || status === 'rolledBack'
      })
    },
    end(): void {}
  }
}

function restartBackend(): Promise<boolean> {
  restarting ??= (async () => {
    try {
      if (backend.connectionCount() > 0 || longRuns.serverTotal > 0) {
        const { response } = await pageDialog((window, signal) => {
          const count = backend.connectionCount()
          return count === 0 && longRuns.serverTotal === 0 ? Promise.resolve({ response: 0 }) : dialog.showMessageBox(window, { type: 'warning', title: 'Restart SQL backend', message: 'Restart the SQL backend?', detail: restartDetail(longRuns, count, backend.hasProvider('bigquery')), buttons: ['Restart', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, signal })
        }, { response: 1 }, true)
        if (response !== 0) return false
      }
      await backend.restart('manual')
      return true
    } finally { restarting = undefined }
  })()
  return restarting
}

/** Closing while the workbench does not respond skips its unsaved-query prompts, so main asks first, after any open
 *  dialog. A workbench that recovered by then is asked to close as usual instead. Close goes on with a quit if one was
 *  under way. */
function confirmUnresponsiveClose(window: BrowserWindow, quit: boolean): void {
  unresponsivePrompt ??= oneDialog(async () => window.isDestroyed() ? { response: 1 } : !rendererUnresponsive ? { response: -1 }
    : dialog.showMessageBox(window, { type: 'warning', title: 'Workbench not responding', message: 'Close Varia SQL Manager?', detail: lossDetailsFor(pageGeneration).unresponsive, buttons: ['Close', 'Wait'], defaultId: 1, cancelId: 1, noLink: true }),
  { response: 1 }).then(({ response }) => {
    // Wait (answered in a window that is still there): a Restart to Update that started this quit installs nothing at a
    // later exit.
    if (response === 1 && !window.isDestroyed() && rendererUnresponsive) updater?.disarm()
    if (window.isDestroyed() || response === 1) return
    if (response === 0) closeApproved = true
    if (quit) app.quit()
    else window.close()
  }, () => {}).finally(() => { unresponsivePrompt = undefined })
}

function rendererCanConfirm(window: BrowserWindow): boolean {
  // A close during a restore waits for the replacement to reopen its tabs before the ordinary quit flow.
  return (rendererReady || sessionCheckpoint?.generation === rendererGeneration) && !rendererUnresponsive && !window.webContents.isCrashed()
}

function applyZoomRole(role: ZoomRole): void {
  const main = mainWindow
  if (!main || main.isDestroyed() || main.webContents.isDestroyed()) return
  runRole(role, main, () => true)
  popouts.zoom(main.webContents.getZoomLevel())
  applyWindowChrome()
}

const menuActions: ApplicationMenuActions = {
  command,
  zoom: applyZoomRole,
  isChecked: id => menuBridge.isChecked(id),
  pageHasKeyFocus: () => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && !mainWindow.webContents.isDevToolsFocused()) return true
    const focused = popouts.focused()
    return !!focused && !focused.window.webContents.isDevToolsFocused()
  },
  sendActionToFirstResponder: action => Menu.sendActionToFirstResponder(action),
  // A failed choice leaves Electron's radio item checked, so the menu is rebuilt from the unchanged state.
  setTheme: patch => { chooseTheme(patch).catch(error => { void appearance.notify(errorMessage(error, 'The theme could not be changed.')); buildMenu() }) },
  // The menu has no other way to report a failure, so it becomes the theme notice; the messages are fixed sentences.
  createTheme: () => {
    appearance.createStarterTheme().then(path => shell.showItemInFolder(path), error => { void appearance.notify(errorMessage(error, 'The custom theme could not be created.')) })
  },
  openThemesFolder: () => { openThemesFolder().catch(error => { void appearance.notify(errorMessage(error, 'The themes folder could not be opened.')) }) },
  reloadThemes: () => { void appearance.reload() },
  // The macOS menu bar's Recent Files: main opens the file and hands it to the page, as it does a drop.
  openRecent: id => { if (rendererReady) openRecent(id).then(sendOpened, error => sendOpened({ files: [], errors: [errorMessage(error, 'The file could not be opened.')] })) },
  clearRecent: () => { void recent.clear().catch(() => {}) }
}

// The renderer owns enablement and checkboxes; it sends them on varia:menu-state and every rebuild re-applies them.
const menuBridge = new NativeMenuBridge({
  build: workspace => Menu.buildFromTemplate(applicationMenuTemplate({
    theme: appearance.state, title: menuTitle, recentFiles: recentFilesMenuModel(recent.list(settings.current()['environment.recentFiles.count']), process.platform), rules: shortcutRules(), workspace
  }, menuActions, process.platform)),
  install: menu => Menu.setApplicationMenu(menu)
})

function buildMenu(): void {
  menuBridge.rebuild()
}

/** Shared by the menu and the notice's button; the notice shows the IPC error itself, so only the menu notifies. */
async function openThemesFolder(): Promise<void> {
  const failure = await shell.openPath(await appearance.ensureFolder())
  if (failure) throw new Error('The themes folder could not be opened: ' + sanitizeLabel(failure, 200))
}

function applyWindowChrome(): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  const chrome = windowChromeFor(previewTheme ?? appearance.state.active, { active: windowActive })
  window.setBackgroundColor(chrome.backgroundColor)
  if (process.platform !== 'darwin') {
    const height = window.webContents.isDestroyed() ? windowControls().overlayHeight : scaledOverlayHeight(zoomFactor(window.webContents.getZoomLevel()))
    try { window.setTitleBarOverlay({ ...chrome.overlay, height }) } catch { /* Cosmetic; some window managers reject overlay updates. */ }
  }
}

/** Drops any preview, including one still being resolved, and shows the active theme's chrome again. */
function endPreview(): void {
  previewSeq++
  if (!previewTheme) return
  previewTheme = null
  applyWindowChrome()
}

/** A choice ends the preview only once it has applied, so the chrome never flashes the previous theme in between. */
async function chooseTheme(value: unknown): Promise<ThemeState> {
  const seq = ++previewSeq
  try { return await appearance.setPreference(value) } finally {
    // Options may already be previewing a pending palette in the new mode while the preference finishes saving.
    if (seq === previewSeq) endPreview()
  }
}

/** Native chrome, the renderer, and the menu follow every published theme state; nothing reloads. */
function applyAppearance(state: ThemeState): void {
  applyWindowChrome()
  const window = mainWindow
  if (window && !window.isDestroyed()) window.webContents.send('varia:theme-changed', state)
  buildMenu()
}

/** `bounds` and `maximized` place a window that replaces one whose renderer was lost. */
function createWindow(place: { bounds?: Rectangle; maximized?: boolean } = {}): void {
  // Lifecycle state belongs to one window; on macOS a forced close keeps the app running for the next window.
  // A macOS window close kept its tabs' records through the backend stop. They reopen in this window, so the drops it held
  // are discarded, not applied; this window's page settles the records itself.
  releaseQuitJobs(!closeApproved)
  closeApproved = false
  closePending = false
  closeIntent = undefined
  windowActive = true
  rendererLoaded = false
  rendererReady = false
  rendererUnresponsive = false
  const chrome = appearance.windowChrome(), controls = windowControls()
  // A replacement window takes its predecessor's place as it is; a new one, the saved place checked against the displays now.
  const placement = place.bounds || !windowStateKept ? undefined : restoredPlacement()
  mainWindow = new BrowserWindow({
    title: 'Varia SQL Manager', width: 1440, height: 960, ...place.bounds, ...placement?.bounds, minWidth: 1024, minHeight: 700,
    backgroundColor: chrome.backgroundColor, show: !testSeams,
    ...windowIcon ? { icon: windowIcon } : {},
    titleBarStyle: 'hidden',
    // The header is one --varia-header row; the traffic lights and the window-controls overlay are centred in it.
    ...(process.platform === 'darwin' ? { trafficLightPosition: controls.trafficLights } : { titleBarOverlay: { ...chrome.overlay, height: controls.overlayHeight } }),
    webPreferences: { preload: join(here, '../preload/index.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: !testSeams, additionalArguments: [menuStyleArgument(menuStyle), ...(testSeams ? ['--varia-test-mode'] : []), ...(hotExitAvailable ? [] : ['--varia-no-hot-exit']), ...(followSystemMotion ? ['--varia-follow-system-motion'] : [])],
      // Every build has developer tools, as VS Code does; the page keeps its sandbox, isolation and CSP under them.
      devTools: true }
  })
  const window = mainWindow, contents = window.webContents
  // Windows can size a window created on a display of another scale factor by the wrong factor; placing it again once it
  // is on that display corrects it.
  const placed = placement?.bounds
  if (process.platform === 'win32' && placed?.x !== undefined && placed.y !== undefined) {
    const actual = window.getBounds()
    if (actual.x !== placed.x || actual.y !== placed.y || actual.width !== placed.width || actual.height !== placed.height) window.setBounds({ x: placed.x, y: placed.y, width: placed.width, height: placed.height })
  }
  // A hidden smoke window stays hidden: maximize() would show it.
  if (place.maximized || (placement?.maximized && !testSeams)) window.maximize()
  if (windowStateKept) windowTracker.track(window, placed?.x !== undefined && placed.y !== undefined ? { x: placed.x, y: placed.y, width: placed.width, height: placed.height } : undefined)
  if (testSeams && placement) Object.assign(globalThis, { __variaWindowPlacement: placement })
  if (process.platform !== 'darwin') {
    // The application menu stays hidden: the renderer draws the title-bar menus and handles F10 and Alt itself.
    mainWindow.setAutoHideMenuBar(false)
    mainWindow.setMenuBarVisibility(false)
    const activate = (active: boolean) => { windowActive = active; applyWindowChrome() }
    window.on('focus', () => activate(true))
    window.on('blur', () => activate(false))
  }
  window.on('focus', () => { if (mainWindow !== window) return; mainFocusSeq = nextActivationSequence(); mainZSeq = mainFocusSeq })
  // The page may open only its own popout and dialog windows: same-origin about:blank children with Varia's names, on a display.
  contents.setWindowOpenHandler(details => popouts.open(details, { ...appearance.windowChrome(), show: !testSeams }))
  contents.on('did-create-window', (child, details) => popouts.adopt(child, details.frameName))
  // With popouts open the page's own visibility stays visible (no background throttling): main tells it instead.
  const sendHidden = () => { if (!window.isDestroyed()) contents.send('varia:window-hidden', window.isMinimized() || !window.isVisible()) }
  window.on('minimize', sendHidden); window.on('restore', sendHidden); window.on('hide', sendHidden); window.on('show', sendHidden)
  window.on('restore', () => { if (mainWindow !== window) return; mainZSeq = nextActivationSequence() })
  window.on('show', () => { if (mainWindow !== window) return; mainZSeq = nextActivationSequence() })
  // Chromium's own zoom (Ctrl+wheel, a pinch) in the main window reaches the popouts and updates the overlay height too.
  contents.on('zoom-changed', () => setImmediate(() => {
    if (!contents.isDestroyed()) {
      popouts.zoom(contents.getZoomLevel())
      applyWindowChrome()
    }
  }))
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-frame-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  mainZSeq = nextActivationSequence()
  mainFocusSeq = window.isFocused() ? mainZSeq : 0
  const activation = userActivation = new UserActivation()
  contents.on('input-event', (_event, input) => activation.note(input.type))
  installPermissionHandlers(contents.session, () => mainWindow?.webContents)
  // Production pages also carry this policy in a <meta> (electron.vite.config.ts).
  const policy = contentSecurityPolicy(developmentUrl)
  contents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [policy] } })
  })
  contents.on('did-finish-load', () => {
    rendererLoaded = true
    if (mainWindow === window) applyWindowChrome()
  })
  // will-navigate cancels navigation elsewhere, so only a same-URL main-frame navigation is a reload (View › Reload Window, the palette, or dev HMR).
  contents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument && rendererLoaded && details.url === contents.getURL()) resetRendererState({ replacePage: true })
  })
  contents.on('did-navigate', () => { pageGeneration = rendererGeneration; pageFiles = files })
  // The renderer blocks unload only while queries are unsaved or servers are connected. This reload waits; the prompt
  // takes its turn after any open dialog, and Reload starts it again, allowed this time.
  contents.on('will-prevent-unload', event => {
    if (!closeApproved && (reloadRefresh === 'failed' || (reloadApproved && pendingReload() && reloadRefresh !== 'ready'))) {
      reloadRefresh = 'waiting'
      reloadApproved = false
      sessionCheckpoint = undefined
      return
    }
    if (closeApproved || reloadApproved) { reloadApproved = false; event.preventDefault(); return }
    const generation = rendererGeneration
    // A raw reload (for example after a render fault) has no fresh checkpoint. A restore could finish while the
    // consent dialog is open, so cancel this unload and let Reload Window capture the complete session first.
    if (rendererReady && sessionCheckpoint?.generation === generation) {
      void contents.executeJavaScript('0').catch(() => {}).then(() => {
        if (!window.isDestroyed() && rendererReady && generation === rendererGeneration && !closePending) command('developer.reloadWindow')
      })
      return
    }
    const checkpoint = sessionCheckpoint?.generation === generation + 1 ? sessionCheckpoint : undefined
    const keepsPins = checkpoint?.kind === 'reload' && checkpoint.record.documents.length > 0
    const keepsQueries = checkpoint?.kind === 'reload' && checkpoint.record.documents.some(tab => !tab.pinned)
    const abandon = () => { if (sessionCheckpoint === checkpoint) sessionCheckpoint = undefined }
    const ssisReloadSuffix = ssisReloadWarningSuffix(!!ssisStudioSession?.hasOpenWorkspace())
    void oneDialog(signal => window.isDestroyed() ? Promise.resolve({ response: 1 }) : dialog.showMessageBox(window, { type: 'warning', title: 'Reload workbench', message: 'Reload Varia SQL Manager?', detail: reloadDetail(longRuns, lossDetailsFor(pageGeneration, keepsQueries ? 'session' : keepsPins ? 'pins' : undefined).reload) + ssisReloadSuffix, buttons: ['Reload', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, signal }),
      { response: 1 }, true).then(({ response }) => {
      if (response !== 0 || window.isDestroyed() || generation !== rendererGeneration) { abandon(); return }
      reloadApproved = true
      // Once the page has finished cancelling this unload (a round trip to it): a reload asked for before then is dropped.
      void contents.executeJavaScript('0').catch(() => {}).then(() => {
        if (window.isDestroyed() || generation !== rendererGeneration) return
        reloadRefresh = 'waiting'
        contents.reload()
      })
    }, abandon)
  })
  // A lost renderer, from Chromium's report or the watchdog's (when Chromium cannot see it go), is handled once; the
  // next page's navigation starts a new renderer to watch. The prompt waits for any open dialog (a Save dialog the page
  // asked for just before it stopped); the reset drops those it asked for that were not shown yet.
  let rendererLost = false
  const lost = (source: RendererLossSource) => {
    // A window that is closing loses its renderer on purpose.
    const handled = !rendererLost && !window.isDestroyed() && !(source === 'watchdog' && (closeApproved || quitting))
    testHooks?.rendererLoss(source, handled)
    if (!handled) return
    rendererLost = true
    // This reset is the crash's: the reload that follows must not reset (restart the backend) again. It would spawn the
    // backend while Chromium launches the new renderer, and on Windows the backend then inherits that renderer's channel
    // handle, so Chromium never sees the new renderer die and its crash leaves the window frozen.
    rendererLoaded = false
    const lostPage = pageGeneration
    const hadBigQuery = backend?.hasProvider('bigquery') ?? false
    resetRendererState({ replacePage: true })
    // What this process restored is in no other copy until a close keeps the tabs again (AutoRecover waits for its
    // interval), so the replacement page reopens previous.json as the next process would.
    sessionTaken = false
    const restores = sessionCheckpoint?.kind === 'reload' && sessionCheckpoint.record.documents.every(tab => tab.pinned) ? 'pins' : sessionCheckpoint ? 'session' : undefined
    void oneDialog(() => window.isDestroyed() ? Promise.resolve({ response: -1 }) : dialog.showMessageBox(window, { type: 'error', title: 'Workbench stopped', message: 'The workbench stopped unexpectedly.', detail: lossDetailsFor(lostPage, restores, hadBigQuery).stopped, buttons: ['Reload', 'Close'], defaultId: 0, cancelId: 1, noLink: true }),
      { response: -1 }).then(({ response }) => {
      if (window.isDestroyed()) return
      if (response === 0) reloadLostRenderer(window)
      else if (response === 1) { closeApproved = true; window.close() }
    }, () => {})
  }
  contents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit') {
      diagnostics.recordRendererGone('event', details)
      lost('event')
    }
  })
  const watchdog = new RendererWatchdog(contents, { alive: processAlive, gone: () => { diagnostics.recordRendererGone('watchdog'); lost('watchdog') } })
  contents.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument) return
    rendererLost = false
    testHooks?.navigationStarted()
  })
  window.on('unresponsive', () => { rendererUnresponsive = true })
  window.on('responsive', () => { rendererUnresponsive = false })
  if (developmentUrl) void window.loadURL(developmentUrl)
  else void window.loadURL(appIndexUrl)
  window.on('close', event => {
    // A renderer only the watchdog saw go would never answer the unload Chromium sends it, so the window goes at once.
    if (rendererLost && !contents.isCrashed()) {
      closeApproved = true
      event.preventDefault()
      setImmediate(() => { if (!window.isDestroyed()) window.destroy() })
      return
    }
    if (closeApproved) return
    if (rendererCanConfirm(window)) { event.preventDefault(); requestClose('window'); return }
    // A crashed, hung, or unmounted workbench cannot run the unsaved-query prompts, so never trap the user. A hung one
    // is asked about first; the close (and a quit under way) waits for the answer.
    if (rendererUnresponsive) {
      event.preventDefault()
      confirmUnresponsiveClose(window, quitting)
      quitting = false
      return
    }
    closeApproved = true
  })
  // Windows ends its session (shut down, restart, log off, an installer's Restart Manager) without before-quit, so the close
  // that keeps unsaved work starts here: AutoRecover's copies at once, then the quit's close (hot exit keeps the tabs, or
  // the unsaved-query prompts ask) while the end waits, unless Windows will not wait. The close quits once it is done.
  window.on('query-session-end', event => {
    if (closeApproved || !rendererCanConfirm(window)) return
    command('file.autoRecoverNow')
    if (holdsSessionEnd(event.reasons)) event.preventDefault()
    requestClose('quit')
  })
  // The end can no longer wait (forced, or after Shut down anyway): only AutoRecover's copies can still be written.
  window.on('session-end', () => { if (!closeApproved && rendererReady) command('file.autoRecoverNow') })
  // A closed window can no longer address its sessions. Only macOS keeps the app running after its last window closes,
  // so only there does a later window need a new backend.
  // A window replaced after its renderer was lost has already been reset.
  window.on('closed', () => {
    watchdog.stop()
    if (mainWindow !== window) return
    mainWindow = null
    resetRendererState({ relaunch: process.platform === 'darwin' && !quitting })
  })
}

/** The main window's saved place (the latest this run, after a macOS reopen), checked against the displays connected now. */
function restoredPlacement(): WindowPlacement {
  const displays = { workAreas: screen.getAllDisplays().map(display => display.workArea), primary: screen.getPrimaryDisplay().workArea }
  const wayland = onWayland(process.platform, { ozonePlatform: app.commandLine.getSwitchValue('ozone-platform'), ozonePlatformHint: app.commandLine.getSwitchValue('ozone-platform-hint') }, process.env)
  return placeWindow(windowTracker.current(), displays, { canPosition: !wayland })
}

/**
 * Chromium starts a new renderer only once it has seen the old one go. When only the watchdog saw it (a process that
 * inherited the renderer's channel still holds it open), a reload would go to the dead renderer and leave the window
 * frozen, so main waits for Chromium to notice (the holder is usually a backend generation, which the reset ended) and
 * otherwise opens the workbench in a new window where this one was.
 */
function reloadLostRenderer(window: BrowserWindow): void {
  const contents = window.webContents
  if (contents.isCrashed()) { window.reload(); return }
  const seen = () => { clearTimeout(timer); setImmediate(() => { if (!window.isDestroyed()) window.reload() }) }
  const timer = setTimeout(() => {
    contents.off('render-process-gone', seen)
    if (window.isDestroyed()) return
    const bounds = window.getNormalBounds(), maximized = window.isMaximized(), pending = closePending, intent = closeIntent
    createWindow({ bounds, maximized })
    // A close the lost page could not finish goes to the new one.
    closePending = pending
    closeIntent = intent
    window.destroy()
  }, lostRendererGraceMs)
  contents.once('render-process-gone', seen)
}

app.whenReady().then(async () => {
  app.setAboutPanelOptions({ applicationName: productName, applicationVersion: app.getVersion() })
  if (!primaryInstance) return
  const refusal = sandboxRefusal({ packaged: app.isPackaged, platform: process.platform, noSandbox: app.commandLine.hasSwitch('no-sandbox'), remoteDebugging })
  if (refusal) {
    // Also on stderr: after ready, Linux's error box waits for the user, and scripts/appimage-check.mjs reads this line.
    console.error(refusal)
    dialog.showErrorBox('Varia cannot start', refusal)
    app.exit(1)
    return
  }
  // The page and its popouts share the default session; any download there is the page's own (download-guard.ts).
  refuseDownloads(session.defaultSession)
  const userData = app.getPath('userData')
  // Before opening even Settings, publish all the stores together. Never fall back to writing an older profile.
  try { await prepareWorkbenchProfile(userData) }
  catch {
    dialog.showErrorBox('Varia cannot start', 'Varia could not prepare the workbench profile. Check available disk space and access to your user data folder, then restart Varia. Your previous workbench files have not been changed.')
    app.exit(1)
    return
  }
  // Resume outstanding 0.9 steps in the new profile while unrelated stores and the backend start.
  const migrated = migrateProfile(profileDirectory, { legacyDirectory: userData })
  migrated.catch(() => {})
  if (!developmentUrl) protocol.handle(appScheme, appProtocolHandler(rendererDir, contentSecurityPolicy(), { keepServed: !app.isPackaged }))
  const root = app.getAppPath()
  // Smoke tests shorten the silence that counts as unresponsive; PING then runs often enough for a healthy backend.
  const livenessMs = testSeams ? Number(process.env.VARIA_BACKEND_LIVENESS_MS) : NaN
  const liveness = Number.isInteger(livenessMs) && livenessMs >= 200 ? { unresponsiveMs: livenessMs, limits: { pingMs: Math.floor(livenessMs / 4) } } : {}
  // Read early, but never awaited before the window: the renderer waits at most 1.5 s for it.
  const loaded = settings.load()
  loaded.catch(() => {})
  // The window's first paint uses the chosen theme; initialize() gives up waiting after 1.5 s and applies late results live.
  appearance = new AppearanceService({ userData, nativeTheme: settledNativeTheme(nativeTheme, popouts) })
  const appearanceReady = appearance.initialize()
  appearanceReady.catch(() => {})
  backend = new BackendSupervisor(backendSpawnSpec({ packaged: app.isPackaged, root, resourcesPath: process.resourcesPath, platform: process.platform, smokeTest: testSeams, env: process.env, locale: app.getSystemLocale(), userData: app.getPath('userData') }), {
    appVersion: app.getVersion(),
    // The backend starts with the result memory limit as it is at each launch: its first launch waits for the settings
    // (a read of one small file). Changes after that go to the running backend (ResultMemoryLimit).
    before: loaded,
    keepJobKeys: () => quitKeepJobKeys,
    // Shown by the page as a notification; one that reloads meanwhile gets it once it is ready.
    onFailedAborts: count => { pendingFailedAborts += count; deliverFailedAborts() },
    onBackendError: event => diagnostics.recordBackendError('backend', event),
    environment: () => resultMemoryEnvironment(settings.current()['queryResults.grid.memoryLimitGiB']),
    // Frame kinds, ids and lengths only; never bodies.
    trace: !app.isPackaged && process.env.VARIA_IPC_TRACE === '1' ? line => console.error(line) : undefined,
    power: powerMonitor,
    onGlobalEvent: (event, generation) => {
      // An edge, not a sample: its own channel to the main window, never the results port's keep-latest memory replay.
      if (forwardIndexChanged(event, generation, { state: () => backend.state, send: changed => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:index-changed', changed) } })) return
      if (forwardBigQueryJobSettled(event, mainWindow ? { isDestroyed: () => mainWindow!.isDestroyed(), send: (channel, job) => mainWindow!.webContents.send(channel, job) } : null)) return
      const memory = memoryEventSchema.safeParse(event)
      if (!memory.success) return
      const { feature, report } = memoryReport(memory.data, generation)
      resultsPort?.memory(feature, report)
    },
    ...liveness
  })
  // Isolated Windows .NET Framework 4.8 SSIS host: stays in Standby (0 MB) until an SSIS Studio operation needs it.
  ssisHost = new SsisHostSupervisor(ssisHostSpawnSpec({ packaged: app.isPackaged, root, resourcesPath: process.resourcesPath, platform: process.platform, smokeTest: testSeams, env: process.env }), {
    appVersion: app.getVersion(),
    platform: process.platform,
    trace: !app.isPackaged && process.env.VARIA_IPC_TRACE === '1' ? line => console.error(line) : undefined,
    power: powerMonitor,
    onHostError: event => diagnostics.recordBackendError('ssisHost', event)
  })
  // Isolated .NET 11 Roslyn C# script language host: lazy-spawned (0 MB idle until a C# script opens).
  scriptLang = new ScriptLangSupervisor(scriptLangSpawnSpec({ packaged: app.isPackaged, root, resourcesPath: process.resourcesPath, platform: process.platform, smokeTest: testSeams, env: process.env }), {
    appVersion: app.getVersion(),
    trace: !app.isPackaged && process.env.VARIA_IPC_TRACE === '1' ? line => console.error(line) : undefined,
    power: powerMonitor
  })
  const memoryLimit = new ResultMemoryLimit({
    request: (params, generation) => backend.request('results.setMemoryLimit', params, { generation }),
    onState: listener => backend.onState(listener), read: () => settings.current()['queryResults.grid.memoryLimitGiB']
  })
  const indexMemoryLimit = new IndexMemoryLimit({
    request: (params, generation) => backend.request('explorer.index.setMemoryLimit', params, { generation }),
    onState: listener => backend.onState(listener), read: () => settings.current()['objectExplorer.search.memoryLimitMiB']
  })
  // A first read slower than the first launch's wait, or one that failed and was read again later (Tools › Options reads
  // it), leaves that backend on the defaults, and a read fires no change.
  // Registered before the first read can finish (no await since settings.load() above); the first read is also followed
  // directly, which sends nothing more when the value is already applied.
  settings.onDidLoad(() => memoryLimit.settingsChanged())
  loaded.then(() => memoryLimit.settingsChanged(), () => {})
  settings.onDidLoad(() => indexMemoryLimit.settingsChanged())
  loaded.then(() => indexMemoryLimit.settingsChanged(), () => {})
  // Test-only live sources (debug.synthetic) are accepted only in unpackaged smoke runs, whose backend has its test hooks.
  // A derived result's answer main refuses reaches the page as a generic sentence: the members that failed (schema paths
  // and zod codes, never values or names) go to stderr, so a schema mismatch is not silent.
  const onRefused = (method: string, issues: readonly string[]) => console.error(`Refused a ${method} answer that failed its schema: ${issues.join(', ')}`)
  const results = resultsPort = new ResultsPortHost({ backend: supervisorResults(backend), onRefused, createChannel: () => new MessageChannelMain(), testSources: testSeams })
  const explorerRequests = new ExplorerRequests(backend)
  settings.onDidLoad(() => updater?.settingsChanged())
  settings.onDidChange(state => {
    updater?.settingsChanged()
    memoryLimit.settingsChanged()
    indexMemoryLimit.settingsChanged()
    indexStore?.settingsChanged()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:settings-changed', state)
    buildMenu()
    // Items shown in recently used file lists may have changed.
    publishRecentFiles()
  })
  // The menus show the user's keys once the file is read; a failed read leaves the catalogue's, and the page reports it.
  void shortcuts.load().then(() => buildMenu(), () => {})
  shortcuts.onDidChange(snapshot => {
    buildMenu()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:shortcuts-changed', snapshot)
  })
  void recent.load()
  recent.onDidChange(() => { buildMenu(); publishRecentFiles() })
  startUpdater(loaded)
  const jobs = resultsJobs = new ResultsJobHost({
    backend: supervisorJobs(backend), owns: (generation, resultId) => results.owns(generation, resultId), liveNewest: (generation, resultId) => results.liveNewest(generation, resultId), platform: process.platform,
    writeClipboard: text => clipboard.writeText(text), documentsDir: () => app.getPath('documents'),
    showSaveDialog: options => pageDialog<{ canceled: boolean; filePath?: string }>(window => dialog.showSaveDialog(window, options), { canceled: true }),
    progress: progress => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:results-job', progress) },
    // While settings.json cannot be read, Options cannot open either, so the defaults apply.
    exportHeaders: async () => saveHeaders((await settings.load().catch(() => ({ values: settings.current() }))).values)
  })
  const scriptingRequests = new ScriptingRequests(backend)
  const actionRequests = new ActionRequests(backend)
  const ssisRequests = new SsisRequests(backend)
  const activityRequests = new ActivityRequests(backend)
  const queryStoreRequests = new RendererRequests(backend, { tombstones: 128, tombstoneMs: 60_000, running: 32, cancelBatch: 16 }, 'Query Store')
  const bigQueryProfileRequests = new RendererRequests(backend, { tombstones: 128, tombstoneMs: 60_000, running: 32, cancelBatch: 16 }, 'BigQuery profile')
  const languageRequests = new LanguageRequests(backend)
  // The Connect dialog's connect and Load databases, which its Stop cancels (a Microsoft Entra sign-in waits for the browser).
  const connectionRequests = new RendererRequests(backend, connectionRequestLimits, 'connection')
  backend.onState(state => {
    diagnostics.recordBackendState(state)
    connectionOpen?.backendState(state)
    results.backendState(state)
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:backend-state', state)
  })
  if (testSeams) testHooks = installTestHooks(backend, results)
  backend.start()
  layouts = new SqlLayoutStore(userData, migrated, { pathsRefused })
  ssisLayouts = new LayoutStore<SsisWorkspaceLayout, SsisLayoutState>(join(app.getPath('userData'), 'ssis-layouts.json'), {
    emptyState: emptySsisLayoutState,
    parseState: parseSsisLayoutState,
    parseFile: parseSsisLayoutFile,
    formatFile: ssisLayoutFile,
    invalidStateWarning: 'Saved SSIS Studio layout preferences were invalid. The original file was preserved; the default SSIS Studio layout has been restored.',
    invalidFileError: 'Invalid or unsupported Varia SSIS Studio layout file.',
    smokeProfile
  })
  const inspectorVitals = new InspectorVitalsStore(join(app.getPath('userData'), 'inspector-vitals.json'))
  const suspendSnapshots = new SuspendSnapshotStore(join(app.getPath('userData'), 'agent-suspend-snapshots.json'), { smokeProfile })
  const explorerPins = new ExplorerPinsStore(join(app.getPath('userData'), 'explorer-pins.json'), { pathsRefused })
  const connectionFolders = new ConnectionFoldersStore(join(app.getPath('userData'), 'connection-folders.json'), { pathsRefused })
  const formattingProfiles = new SqlFormattingProfileStore(join(app.getPath('userData'), 'sql-formatting-profiles.json'), { smokeProfile })
  const formattingTrust = new SqlFormatTrustStore(join(app.getPath('userData'), 'sql-format-trust.json'), { smokeProfile })
  const connectionStore = new ConnectionStore(join(profileDirectory, profileFiles.connections.current))
  bigQueryStore = new BigQueryConnectionStore(join(profileDirectory, profileFiles.bigQueryConnections.current), bigQueryKeyFiles, undefined, { pathsRefused })
  const history = connectionHistory(connectionStore, bigQueryStore)
  // Remember password: OS-protected ciphertext beside the connections file, read and decrypted only here (saved-passwords.ts).
  // Smoke runs choose a reversible test cipher (test) or a system without a key store (none); every other build uses the operating system's.
  const testStorage = testSeams ? process.env.VARIA_TEST_SAFE_STORAGE : undefined
  const secretCipher = smokeProfile ? lockedCipher() : testStorage === 'test' ? testCipher() : testStorage === 'none' ? lockedCipher('no-keyring') : safeStorageCipher(safeStorage, process.platform)
  const savedPasswords = new SavedPasswordStore(join(profileDirectory, profileFiles.savedPasswords.current), secretCipher)
  // SSIS Studio: opaque workspace handle registry, exact-root trust store, OS-encrypted project password vault, and recent list.
  const ssisRecent = new SsisRecentStore(join(app.getPath('userData'), 'ssis-recent.json'), { smokeProfile })
  const ssisPresets = new SsisPresetsStore(join(app.getPath('userData'), 'ssis-execute-presets.json'), { smokeProfile })
  const ssisRegistry = new SsisWorkspaceRegistry({ smokeProfile })
  const ssisTrust = new SsisWorkspaceTrustStore(join(app.getPath('userData'), 'ssis-workspace-trust.json'), { smokeProfile })
  ssisScriptBuildRunner = new ScriptBuildRunner({ isWorkspaceTrusted: rootPath => ssisTrust.isTrusted(rootPath) })
  gitDiffRunner = new GitDiffRunner({ isWorkspaceTrusted: rootPath => ssisTrust.isTrusted(rootPath) })
  const ssisVault = new SsisProjectVault(join(app.getPath('userData'), 'ssis-project-passwords.json'), secretCipher)
  let ssisConnections: SsisConnectionsService | undefined
  ssisStudioSession = new SsisStudioSessionService({
    backend: {
      request: (method, params, options) => backend.request(method, params, options),
      cancel: (generation, id) => backend.cancel(generation, id, 1),
      onState: listener => backend.onState(listener)
    },
    registry: ssisRegistry,
    trust: ssisTrust,
    vault: ssisVault,
    recent: ssisRecent,
    host: ssisHost,
    authorizeExternalProject: request => promptExternalProjectAuthorization(() => mainWindow, request),
    onWorkspaceChanged: snapshot => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:ssis-studio-workspace-changed', snapshot) },
    onRecentChanged: items => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:ssis-studio-recent-changed', items) },
    onConnectionSecretSet: (projectId, ownerId, value) => ssisConnections?.rememberSessionSecret(projectId, ownerId, value),
    onProjectSecretsCleared: projectId => projectId ? ssisConnections?.scrubProjectSecrets(projectId) : ssisConnections?.scrubAllSecrets(),
    getConnectionSecretEntries: () => ssisConnections?.sessionSecretEntries() ?? [],
    onSolutionClosed: async (solutionId, projectIds, packageIds, remainingSolutions) => {
      if (remainingSolutions === 0) {
        const remoteProviders = ssisExecutionRouterRef?.listProviders() ?? []
        await Promise.allSettled([
          ssisExecution?.reset(),
          ssisRunner?.reset(),
          shutdownRemoteSsisResources({
            hybridProviders: remoteProviders.filter((provider): provider is HybridExecutionCoordinator => provider instanceof HybridExecutionCoordinator),
            remoteWinForms: ssisRemoteWinFormsClient,
            remoteProviders: remoteProviders.filter(provider => provider.kind === 'remoteWindows')
          }),
          ssisWinForms?.reset(),
          ssisScriptBuildRunner?.killAll(false)
        ])
        ssisExecution?.scrubDataViewers()
        ssisDiff?.reset()
        ssisDeployCoordinator?.clear()
        ssisScriptEditorHost?.reset()
        return
      }
      const pkgSet = new Set(packageIds)
      const tasks: Promise<unknown>[] = []
      if (pkgSet.size > 0 && ssisExecution) {
        const runs = ssisExecution.getActiveRuns().filter(run => pkgSet.has(run.packageId))
        tasks.push(...runs.map(run => ssisExecution!.stop(run.runId)))
        for (const pkgId of pkgSet) ssisExecution.scrubDataViewers({ packageId: pkgId })
      }
      if (projectIds.length > 0 && ssisScriptBuildRunner) {
        tasks.push(ssisScriptBuildRunner.killForProjects(projectIds))
      }
      if (pkgSet.size > 0 && ssisWinForms) {
        tasks.push(ssisWinForms.resetIfPackageIn(pkgSet))
      }
      if (pkgSet.size > 0 && ssisRemoteWinFormsClient) {
        tasks.push(ssisRemoteWinFormsClient.cleanupForPackages(pkgSet))
      }
      if (tasks.length > 0) await Promise.allSettled(tasks)
      for (const pid of projectIds) ssisScriptEditorHost?.closeSessionsForProject(pid)
      if (projectIds.length > 0) ssisDeployCoordinator?.clearForProjects(projectIds)
      ssisDiff?.resetForSolution(solutionId)
    },
    onProjectUnloaded: async (projectId, packageIds) => {
      const pkgSet = new Set(packageIds)
      const tasks: Promise<unknown>[] = []
      if (pkgSet.size > 0 && ssisExecution) {
        const runs = ssisExecution.getActiveRuns().filter(run => pkgSet.has(run.packageId))
        tasks.push(...runs.map(run => ssisExecution!.stop(run.runId)))
        for (const pkgId of pkgSet) ssisExecution.scrubDataViewers({ packageId: pkgId })
      }
      if (ssisScriptBuildRunner) tasks.push(ssisScriptBuildRunner.killForProjects([projectId]))
      if (pkgSet.size > 0 && ssisWinForms) tasks.push(ssisWinForms.resetIfPackageIn(pkgSet))
      if (pkgSet.size > 0 && ssisRemoteWinFormsClient) tasks.push(ssisRemoteWinFormsClient.cleanupForPackages(pkgSet))
      if (tasks.length > 0) await Promise.allSettled(tasks)
      ssisDeployCoordinator?.clearForProjects([projectId])
      ssisScriptEditorHost?.closeSessionsForProject(projectId)
    }
  })
  const winFormsCoordinator = new WinFormsModalCoordinator({
    host: ssisHost,
    onSessionsChanged: sessions => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:ssis-studio-winforms-changed', sessions) },
    getOwnerBounds: () => {
      const target = BrowserWindow.getFocusedWindow() ?? mainWindow
      if (!target || target.isDestroyed()) return undefined
      const dipBounds = target.getBounds()
      // M4: Normalize Electron Per-Monitor DIPs into DPI-unaware WinForms coordinates (physical / primary scaleFactor)
      // so mixed-DPI multi-monitor setups center WinForms dialogs over the right display.
      if (process.platform === 'win32') {
        try {
          const primaryScale = screen.getPrimaryDisplay().scaleFactor || 1
          const phys = screen.dipToScreenRect(target, dipBounds)
          return {
            x: Math.round(phys.x / primaryScale),
            y: Math.round(phys.y / primaryScale),
            width: Math.max(1, Math.round(phys.width / primaryScale)),
            height: Math.max(1, Math.round(phys.height / primaryScale))
          }
        } catch {
          return dipBounds
        }
      }
      return dipBounds
    },
    allowSetForegroundWindow: async pid => {
      const focused = BrowserWindow.getFocusedWindow()
      const command = ssisHost?.spawnCommand
      if (process.platform !== 'win32' || !command || !focused || focused.isDestroyed() || !focused.isFocused()) return
      await grantWin32ForegroundPermission(command, pid)
    },
    captureFocusOwner: () => {
      const target = BrowserWindow.getFocusedWindow() ?? mainWindow
      if (!target || target.isDestroyed()) return undefined
      return () => {
        if (!target.isDestroyed() && !target.isMinimized()) target.focus()
      }
    }
  })
  const ssisExecutionRouter = new SsisExecutionRouter({
    solutionSelections: () => (ssisStudioSession?.getOpenSessionEntries() ?? []).map(({ solutionId, path }) => ({
      solutionId, targetId: ssisRecent.executionTarget(path)
    })),
    onTargetsChanged: snapshot => {
      ssisHostExtensions?.clearCache()
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:ssis-studio-execution-targets-changed', snapshot)
    }
  })
  ssisExecutionRouterRef = ssisExecutionRouter
  ssisExecutionRouter.register(new LocalWindowsExecutionProvider(ssisHost))
  // Cross-platform .NET SSIS runner (Varia.Ssis.Runner --rpc): 0 MB Standby until the user runs/validates on Local (.NET).
  ssisRunner = new LocalCrossPlatformExecutionProvider(
    ssisRunnerSpawnSpec({ packaged: app.isPackaged, root, resourcesPath: process.resourcesPath, platform: process.platform, smokeTest: testSeams, env: process.env }),
    {
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      trace: !app.isPackaged && process.env.VARIA_IPC_TRACE === '1' ? line => console.error(line) : undefined,
      power: powerMonitor,
      onHostError: event => diagnostics.recordBackendError('ssisHost', event)
    }
  )
  ssisExecutionRouter.register(ssisRunner)
  const remoteHostRegistry = new RemoteHostRegistry({
    filePath: join(app.getPath('userData'), 'ssis-remote-hosts.json'),
    cipher: secretCipher,
    smokeProfile,
    onHostsChanged: snapshot => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:ssis-studio-remote-hosts-changed', snapshot)
    }
  })
  ssisRemoteHostRegistry = remoteHostRegistry
  const localRemoteHostManager = new LocalWindowsRemoteHostManager({
    platform: process.platform,
    stateFilePath: join(app.getPath('userData'), 'ssis-local-remote-host.json'),
    smokeProfile
  })
  const ssisFileChangePrompts = { overwrite: askSsisOverwrite, reload: askReload }
  const confirmPasswordRemoval = async (names: string) => (await pageDialog((window, signal) => dialog.showMessageBox(window, {
    type: 'warning', title: 'Remove Connection Passwords', message: 'Saving will remove passwords from these connections.',
    detail: names + '\n\nThe selected protection level leaves passwords out of the saved files.',
    buttons: ['Remove Passwords and Save', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, signal
  }), { response: 1, checkboxChecked: false }, true)).response === 0
  const outsideChanges: SsisOutsideChangeCheck = {
    confirmPasswordRemoval,
    detect: async () => (await settings.load().catch(() => ({ values: settings.current() }))).values['environment.documents.detectExternalChanges'],
    ask: packageId => confirmSsisFileOverwrite({ session: ssisStudioSession!, connections: ssisConnections, fileChangePrompts: ssisFileChangePrompts }, { packageId })
  }
  const ssisRemoteExtensionEditor = new SsisRemoteExtensionEditorService({
    session: ssisStudioSession,
    trust: ssisTrust,
    router: ssisExecutionRouter,
    outsideChanges
  })
  const ssisRemoteWinForms = new RemoteWinFormsClient({
    session: ssisStudioSession,
    trust: ssisTrust,
    router: ssisExecutionRouter,
    registry: remoteHostRegistry,
    outsideChanges,
    onEvent: event => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:ssis-studio-remote-winforms-event', event)
    }
  })
  ssisRemoteWinFormsClient = ssisRemoteWinForms
  ssisWinForms = new SsisWinFormsService({
    session: ssisStudioSession,
    trust: ssisTrust,
    coordinator: winFormsCoordinator,
    hostSupported: () => ssisHost?.supported ?? false,
    router: ssisExecutionRouter,
    remoteWinForms: ssisRemoteWinForms,
    outsideChanges
  })
  // Register cached profiles before SSIS tabs restore their targets. This reads the local list without probing hosts.
  const initialSsisTargets = syncRemoteHostsToRouter(remoteHostRegistry, ssisExecutionRouter).catch(() => {})
  const routedSsisHost = createRoutedSsisHostTransport(ssisExecutionRouter)
  ssisConnections = new SsisConnectionsService({
    session: ssisStudioSession,
    backend: {
      request: (method, params, options) => backend.request(method, params, options),
      cancel: (generation, id) => backend.cancel(generation, id, 1)
    },
    trust: ssisTrust,
    host: routedSsisHost,
    sqlConnections: connectionStore,
    savedPasswords,
    providerOfConnection: id => backend.providerOf(id)
  })
  const ssisHostMetadata = new SsisHostMetadataClient({ host: routedSsisHost })
  const ssisHostExecution = new SsisHostExecutionClient({
    host: routedSsisHost,
    onEvent: event => {
      ssisExecution?.recordExecutionEvent(event)
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:ssis-studio-exec-event', event)
    }
  })
  const compileScripts: SsisDeployCoordinator['compileForExecution'] = (...args) => deployCoordinator.compileForExecution(...args)
  ssisExecution = new SsisExecutionService({
    compileScripts,
    session: ssisStudioSession,
    trust: ssisTrust,
    client: ssisHostExecution,
    hostSupported: () => Boolean(ssisExecutionRouter.resolveExecutableProvider()),
    router: ssisExecutionRouter,
    getWindow: () => mainWindow
  })
  ssisHostExtensions = new SsisHostExtensionsClient({ host: routedSsisHost })
  const ssisExtensions = new SsisExtensionsService({
    client: ssisHostExtensions,
    findProjectSummary: projectId => ssisStudioSession!.findProjectSummary(projectId),
    getWorkspace: () => ssisStudioSession!.getWorkspace()
  })
  const ssisBundledSdkDir = app.isPackaged ? join(process.resourcesPath, 'ssis-sdk') : join(root, 'artifacts', 'ssis-sdk')
  const ssisHostValidate = new SsisHostValidateClient({ host: routedSsisHost })
  const ssisDiagnostics = new SsisDiagnosticsService({
    compileScripts,
    session: ssisStudioSession,
    trust: ssisTrust,
    validateClient: ssisHostValidate,
    hostSupported: () => Boolean(ssisExecutionRouter.resolveExecutableProvider()),
    router: ssisExecutionRouter
  })
  ssisDiff = new SsisDiffService({
    session: ssisStudioSession,
    gitRunner: gitDiffRunner,
    getWindow: () => mainWindow
  })
  const ssisPortability = new SsisPortabilityService({
    session: ssisStudioSession,
    recent: ssisRecent,
    router: ssisExecutionRouter,
    trust: ssisTrust,
    scriptLang
  })
  const ssisPlugins = new SsisPluginsService({
    session: ssisStudioSession,
    trust: ssisTrust,
    getWindow: () => mainWindow
  })
  ssisScriptEditorHost = new SsisScriptEditorHost({
    scriptLang,
    registry: ssisRegistry,
    trust: ssisTrust,
    buildRunner: ssisScriptBuildRunner,
    bundledSdkDir: ssisBundledSdkDir,
    backend: {
      request: (method, params) => backend.request(method, params)
    }
  })
  const { deployCoordinator } = registerSsisStudioIpc({
    ipcMain,
    trusted,
    getWindow: () => mainWindow,
    session: ssisStudioSession,
    connections: ssisConnections,
    winforms: ssisWinForms,
    execution: ssisExecution,
    extensions: ssisExtensions,
    diagnostics: ssisDiagnostics,
    diff: ssisDiff,
    portability: ssisPortability,
    plugins: ssisPlugins,
    scriptEditor: ssisScriptEditorHost,
    remoteHosts: {
      registry: remoteHostRegistry,
      router: ssisExecutionRouter,
      localHostManager: localRemoteHostManager,
      extensionEditor: ssisRemoteExtensionEditor,
      remoteWinForms: ssisRemoteWinForms
    },
    trust: ssisTrust,
    buildRunner: ssisScriptBuildRunner,
    bundledSdkDir: ssisBundledSdkDir,
    hostMetadata: ssisHostMetadata,
    providerOfConnection: id => backend.providerOf(id),
    fileChangePrompts: ssisFileChangePrompts,
    confirmTrust: askTrustFolder,
    confirmPasswordRemoval
  })
  ssisDeployCoordinator = deployCoordinator
  registerSsisScriptLangIpc({ ipcMain, trusted, host: ssisScriptEditorHost })
  ipcMain.handle('varia:ssis-studio-open-launch', async (event, arg) => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const { token, mode } = ssisLaunchTokenSchema.parse(arg)
      const entry = pendingSsisLaunchFiles.get(token)
      pendingSsisLaunchFiles.delete(token)
      if (!entry || !ssisStudioSession) return { ok: false, error: 'The SSIS file launch handle is no longer valid.' }
      const snapshot = entry.kind === 'package'
        ? await ssisStudioSession.openStandaloneFromDialogPath(entry.path, undefined, mode)
        : await ssisStudioSession.openFromDialogPath(entry.path, undefined, mode)
      return { ok: true, value: snapshot }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined
      return { ok: false, error: errorMessage(error, 'Could not open the SSIS file.'), ...(code ? { code } : {}) }
    }
  })
  ipcMain.handle('varia:ssis-studio-discard-launch', async (event, arg) => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const { tokens } = ssisDiscardLaunchSchema.parse(arg)
      for (const token of tokens) pendingSsisLaunchFiles.delete(token)
      return { ok: true, value: undefined }
    } catch (error) {
      return { ok: false, error: errorMessage(error, 'Could not discard SSIS launch handles.') }
    }
  })
  ipcMain.handle('varia:ssis-studio-restore-session', async (event, arg) => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const { token } = ssisRestoreTokenSchema.parse(arg)
      const entry = pendingSsisSessionRestores.get(token)
      pendingSsisSessionRestores.delete(token)
      if (!entry || !ssisStudioSession) return { ok: true, value: null }
      const snapshot = await ssisStudioSession.openPreparedRestoreHandle(entry.handle, entry.batchEpoch, entry.batchUserOpenEpoch)
      return { ok: true, value: snapshot }
    } catch (error) {
      return { ok: false, error: errorMessage(error, 'Could not restore the previous SSIS Studio workspace.') }
    }
  })
  ipcMain.handle('varia:ssis-studio-discard-session-restore', async (event, arg) => {
    if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
    try {
      const { token } = ssisRestoreTokenSchema.parse(arg)
      const entry = pendingSsisSessionRestores.get(token)
      pendingSsisSessionRestores.delete(token)
      if (entry) ssisStudioSession?.discardPreparedHandle(entry.handle.id)
      return { ok: true, value: undefined }
    } catch (error) {
      return { ok: false, error: errorMessage(error, 'Could not discard SSIS session restore handle.') }
    }
  })
  // Tools › Options › Environment › Network (docs/network.md): each backend use's proxy route, with Automatic resolved by
  // Chromium on a session of its own that follows the system's settings, and the proxy sign-in, which only main reads.
  const proxyCredentials = new ProxyCredentialStore(join(app.getPath('userData'), proxyCredentialsFile), secretCipher)
  const proxyResolver = session.fromPartition('varia-network', { cache: false })
  const networkProxy = new NetworkProxy({
    request: (params, generation) => backend.request('network.configure', params, { generation }),
    onState: listener => backend.onState(listener), read: () => settings.current(),
    resolve: url => proxyResolver.resolveProxy(url), signIn: () => proxyCredentials.current()
  })
  settings.onDidLoad(() => networkProxy.settingsChanged())
  settings.onDidChange(() => networkProxy.settingsChanged())
  proxyCredentials.onDidChange(() => networkProxy.credentialsChanged())
  // A laptop that slept may wake on another network: Chromium is asked again.
  powerMonitor.on('resume', () => networkProxy.networkChanged())
  // The saved Search Objects index: its key is OS-protected ciphertext in a file of its own, read only here, and each
  // backend is told the key, the folder and the limit in memory (IndexStoreConfig). No renderer sees any of the three.
  let indexSettingsRead = false
  const searchIndexKeys = new SearchIndexKeyStore(join(app.getPath('userData'), searchIndexKeyFile), secretCipher)
  const storeFolder = indexStoreFolder(app.getPath('userData'), {
    defaultUserData: join(app.getPath('appData'), app.getName()), platform: process.platform, env: process.env, homeDir: homedir(),
    customUserDataDir: app.commandLine.hasSwitch('user-data-dir')
  })
  const legacyStoreFolder = legacyIndexStoreFolder(app.getPath('userData'), storeFolder, process.platform)
  indexStore = new IndexStoreConfig({
    request: (params, generation) => backend.request('explorer.indexStore.configure', params, { generation }),
    onState: listener => backend.onState(listener), state: () => backend.state,
    settings: () => indexSettingsRead && !indexStoreSettingKeys.some(key => settings.wasReset(key)) ? indexStoreSettings(settings.current()) : undefined,
    folder: storeFolder, ...legacyStoreFolder ? { legacyFolder: legacyStoreFolder } : {}, keys: searchIndexKeys
  })
  // Dedicated encrypted local query execution history store (never shares search-index-key's lifecycle; honors pathsRefused).
  const queryHistoryKeys = new QueryHistoryKeyStore(join(app.getPath('userData'), queryHistoryKeyFile), secretCipher, { pathsRefused })
  const queryHistoryStore = new QueryHistoryStore(join(app.getPath('userData'), 'query-history'), queryHistoryKeys, {
    pathsRefused,
    enabled: settings.current()['environment.queryHistory.enabled']
  })
  queryHistoryStoreRef = queryHistoryStore
  const syncQueryHistoryLimits = (): void => {
    const current = settings.current()
    const limits: { enabled?: boolean; maxEntries?: number; maxPayloadBytes?: number } = {
      enabled: settings.wasReset('environment.queryHistory.enabled') ? false : current['environment.queryHistory.enabled']
    }
    if (!settings.wasReset('environment.queryHistory.maxEntries')) {
      limits.maxEntries = current['environment.queryHistory.maxEntries']
    }
    if (!settings.wasReset('environment.queryHistory.maxPayloadMiB')) {
      limits.maxPayloadBytes = current['environment.queryHistory.maxPayloadMiB'] * 1024 * 1024
    }
    void queryHistoryStore.configure(limits).catch(() => {})
  }
  settings.onDidChange(syncQueryHistoryLimits)
  // Nothing is configured until the settings are read: the first read fires no change, so the store is configured then.
  const indexSettingsLoaded = (): void => { indexSettingsRead = true; indexStore?.settingsChanged(); syncQueryHistoryLimits() }
  settings.onDidLoad(indexSettingsLoaded)
  void loaded.then(indexSettingsLoaded, () => {})
  // A smoke profile disables secret storage on purpose, as a keyring-less desktop does.
  workspaceSealer = new ConnectionWorkspaceSealer(secretCipher, { trustUnsealed: !!smokeProfile })
  credentialRequestsPending = () => hasPendingCredentialRequests(savedPasswords) || !!connectionOpen?.mutationPending
  connectionOpen = new ConnectionOpenService({
    authentication: connectionAuthentication, savedPasswords, connections: history,
    generation: () => backend.readyGeneration,
    open: async (params, generation, signal) => {
      const requestId = randomUUID(), load = connectionRequests.begin(requestId)
      const cancel = () => { connectionRequests.cancel([requestId]) }
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      try {
        const payload = await withBigQueryCredential(params) as ConnectionOptions
        assertOpenForMethod('connections.connect')
        const opened = await backend.request('connections.connect', payload, { generation, onSent: load.sent }).catch(error => {
          if (error instanceof BackendError && error.code === 'RESULT_UNAVAILABLE') throw new BackendError('BACKEND_UNAVAILABLE', 'Wait for the SQL backend to become ready.')
          throw error
        })
        return await validateOpenedConnection(opened, generation, handle => backend.request('connections.disconnect', { connectionId: handle.id }, { generation: handle.generation }))
      }
      finally { signal.removeEventListener('abort', cancel); load.end() }
    },
    close: handle => backend.request('connections.disconnect', { connectionId: handle.id }, { generation: handle.generation }),
    bindingsChanged: event => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:connection-bindings-changed', event) },
    setBigQueryDataset: async (handle, dataset) => bigQuerySetDefaultDatasetResultSchema.parse(await backend.request('bigquery.setDefaultDataset',
      bigQuerySetDefaultDatasetParams(handle.id, dataset), { generation: handle.generation }))
  })
  connectionOpen.backendState(backend.state)
  const library = connectionLibrary({ connections: connectionStore, savedPasswords, bigQuery: bigQueryStore })
  // Wait for profile migration and initial theme before any store reads migrated files or the window/menu is created.
  await Promise.all([migrated, appearanceReady, initialSsisTargets])
  // Resolve retention once outside both stores' serial locks so startup reads/takes never queue behind settings.json I/O.
  // AutoRecover's copies older than Keep AutoRecover information for go once settings resolve; with settings unreadable
  // or retention reset, nothing is deleted under a retention the user may have changed.
  const startupRetention = retentionDays(settings).catch(() => undefined)
  void startupRetention.then(days => days === undefined ? undefined : recovery.purge(Promise.resolve(days))).catch(() => {})
  // Defer hot-exit leftover purge off the varia:session-take critical path so session restoration does not wait behind
  // directory scans; only remove temp files older than startupTime so live jobRecords atomic writes are never touched.
  const startupTime = Date.now()
  let releaseSessionPurge: (() => void) | undefined
  const readyForSessionPurge = hotExitAvailable ? new Promise<void>(resolve => {
    const fallbackTimer = setTimeout(() => releaseSessionPurge?.(), 5_000)
    fallbackTimer.unref?.()
    releaseSessionPurge = () => { clearTimeout(fallbackTimer); releaseSessionPurge = undefined; resolve() }
  }) : Promise.resolve()
  void Promise.all([readyForSessionPurge, startupRetention]).then(([, days]) =>
    days === undefined ? undefined : openSession.purge(Promise.resolve(days), { tempBeforeMs: startupTime })
  ).catch(() => {}).then(() => jobRecords.load()).catch(() => {})
  appearance.onDidChange(applyAppearance)
  nativeTheme.on('updated', () => appearance.systemChanged())
  handle('varia:backend-state-get', () => backend.state)
  handle('varia:backend-restart', () => restartBackend())
  // The port reaches only the trusted main frame; its messages are validated by ResultsPortHost.
  ipcMain.handle('varia:results-port-open', (event): ApiResult<void> => {
    if (!trusted(event) || !event.senderFrame) return { ok: false, error: 'Untrusted IPC sender.' }
    try { results.open(event.senderFrame); return { ok: true, value: undefined } }
    catch (error) { return { ok: false, error: errorMessage(error, 'The results connection could not be opened.') } }
  })
  handle('varia:theme-state', () => appearance.state)
  handle('varia:theme-set', value => chooseTheme(value))
  // Results that arrive after a later preview, a choice, or a renderer reset are dropped.
  handle('varia:theme-preview', async value => {
    const seq = ++previewSeq
    const theme = await appearance.preview(value)
    if (seq === previewSeq) { previewTheme = theme; applyWindowChrome() }
    return theme
  })
  handle('varia:themes-reload', () => appearance.reload())
  handle('varia:themes-open-folder', () => openThemesFolder())
  handle('varia:themes-create', async () => { shell.showItemInFolder(await appearance.createStarterTheme()) })
  ipcMain.on('varia:commands-ready', (event, ready: unknown) => {
    if (!trusted(event)) return
    rendererReady = ready === true
    deliverFailedAborts()
    // A close or quit that the previous page could not finish (it reloaded or crashed first) goes to this one; a page
    // whose close is already under way shares it.
    if (rendererReady && closePending) command('window.close')
    deliverLaunchFiles()
  })
  // The preload's drop listener sends the paths of files dropped on the window: trusted drops only, which page script
  // can neither make nor read paths from. Main still restricts drops to allowed extensions outside protected folders.
  ipcMain.on('varia:files-dropped', (event, value: unknown) => {
    if (!trusted(event)) return
    const dropped = droppedPathsSchema.safeParse(value)
    if (!dropped.success) return
    launchFiles.add(dropped.data.filter(path => isAbsolute(path)), 'drop')
    deliverLaunchFiles()
  })
  // Only the live page can end a close: a page being unloaded (not ready since the reset) may still report its own.
  // A Restart to Update whose quit was cancelled (a query kept) installs nothing at a later exit.
  ipcMain.on('varia:close-cancelled', event => {
    if (!trusted(event)) return
    // Even during startup: a close that kept the session and was then cancelled no longer stands behind that file.
    connectionSession.release(pageGeneration)
    void openSession.release(pageGeneration).catch(() => {})
    // The quit stopped: the kept tabs' record drops it held apply now.
    releaseQuitJobs()
    if (rendererReady) { closePending = false; closeIntent = undefined; updater?.disarm() }
  })
  // Custom-menu Exit/Quit starts in the renderer; arm the same closePending, closeIntent and popouts.holdClose()
  // state as requestClose('quit') before renderer prompts open. If main already started a close (e.g. macOS window
  // close), preserve its intent.
  ipcMain.handle('varia:begin-close', event => {
    if (!trusted(event)) return
    if (closeApproved || !rendererReady || closePending) return
    armClose('quit')
  })
  handle('varia:updates-state', () => requireUpdater().state)
  handle('varia:updates-check', () => requireUpdater().check(true))
  handle('varia:updates-download', () => requireUpdater().download())
  // The app closes as File › Exit does, so unsaved queries ask first; the update installs once it has closed.
  handle('varia:updates-restart', async () => {
    if (!await requireUpdater().arm()) return false
    app.quit()
    return true
  })
  handle('varia:updates-releases-page', () => shell.openExternal(releasesPageUrl))
  handle('varia:product-link', value => shell.openExternal(productLinkUrl(value)))
  // The license and third-party notices open in the system's text viewer, from the resources folder of a package.
  handle('varia:product-document', async value => {
    const failure = await shell.openPath(join(app.isPackaged ? process.resourcesPath : app.getAppPath(), productDocumentFile(value, app.isPackaged)))
    if (failure) throw new Error('The document could not be opened.')
  })
  handle('varia:diagnostics-get', () => diagnostics.snapshot({ appVersion: app.getVersion(), backend: backend.diagnostics() }))
  // Invalid payloads are dropped: the menu keeps its last valid state, and every command re-checks enablement when it runs.
  ipcMain.on('varia:menu-state', (event, state: unknown) => { if (trusted(event)) menuBridge.applyState(state) })
  handle('varia:connections-load', async () => ({ ...await library.load(), windowsIdentity: process.platform === 'win32' ? [process.env.USERDOMAIN, userInfo().username].filter(Boolean).join('\\') : userInfo().username }))
  handle('varia:connections-save', value => library.save(value))
  // A saved BigQuery profile whose jobs still run asks first: its jobs cannot be cancelled once it is gone.
  handle('varia:connections-remove', async value => {
    const id = z.uuid().parse(value)
    // Only a BigQuery profile has job records: a SQL Server delete reads none and never fails with BigQuery's files.
    const bigQuery = !!bigQueryStore && !!(await bigQueryStore.peek().catch(() => undefined))?.library.profiles.some(profile => profile.id === id)
    const unread = bigQuery && await jobRecords.load().then(() => false, () => true)
    // Records that cannot be read now may name this connection's jobs: it asks before it goes.
    if (unread) {
      const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
        type: 'warning', title: 'Delete connection', message: 'Varia could not read its BigQuery job records.',
        detail: 'Jobs run on this connection may still be running, and once it is deleted Varia cannot cancel them. Delete it anyway?',
        buttons: ['Delete Anyway', 'Keep Connection'], defaultId: 1, cancelId: 1, noLink: true, signal
      }), { response: 1, checkboxChecked: false }, true)
      if (response !== 0) throw new Error('The connection was kept: its BigQuery job records could not be read.')
    }
    // A job running on a connection still open through this profile is its tab's to stop (profileDeleteJobs).
    const running = bigQuery ? profileDeleteJobs(jobRecords.forProfile(id), id, jobId => jobConnections.get(jobId), connectionId => backend.hasConnection(connectionId), connectionId => connectionProfiles.get(connectionId)) : []
    if (running.length) {
      const one = running.length === 1, ids = listedIds(running.map(record => record.jobId))
      const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
        type: 'warning', title: 'Delete connection', message: one ? 'A BigQuery job run on this connection is still running.' : `${running.length} BigQuery jobs run on this connection are still running.`,
        detail: `${ids}\n\nOnce the connection is deleted, Varia cannot cancel ${one ? 'it' : 'them'}. Cancel ${one ? 'it' : 'them'} first, or keep the connection. Jobs in tabs still connected through it are not affected.`,
        buttons: [one ? 'Cancel Job and Delete' : 'Cancel Jobs and Delete', 'Keep Connection'], defaultId: 1, cancelId: 1, noLink: true, signal
      }), { response: 1, checkboxChecked: false }, true)
      if (response !== 0) throw new Error('The connection was kept: its BigQuery jobs are still running.')
      const cancel = await cancelRecordedJobs(running)
      const failed = [...cancel.uncancellable, ...cancel.jobs.filter(job => !job.cancelled).map(job => job.jobId)]
      // A commit before the cancel, an unknown outcome or a session not ended: said whether the connection goes or stays.
      const notes = cancelNotesText('BigQuery', cancel.jobs)
      // A record may describe a job that finished long ago, and broken credentials (often why a connection goes) fail
      // every cancel: Delete Anyway leaves those jobs to BigQuery's job history.
      if (failed.length) {
        const error = cancel.jobs.find(job => !job.cancelled && job.error)?.error
        const { response: anyway } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
          type: 'warning', title: 'Delete connection', message: failed.length === 1 ? 'A BigQuery job could not be canceled.' : `${failed.length} BigQuery jobs could not be canceled.`,
          detail: `${listedIds(failed)}${error ? `\n\n${error}` : ''}\n\nDelete Anyway leaves ${failed.length === 1 ? 'it' : 'them'} to BigQuery's job history, where ${failed.length === 1 ? 'it' : 'they'} can be canceled.`,
          buttons: ['Delete Anyway', 'Keep Connection'], defaultId: 1, cancelId: 1, noLink: true, signal
        }), { response: 1, checkboxChecked: false }, true)
        if (anyway !== 0) throw new Error(`The connection was kept: BigQuery job ${failed.slice(0, 5).join(', ')} could not be canceled.${notes.length ? ` ${notes.slice(0, 5).join(' ')}` : ''}`)
      }
      if (notes.length) await pageDialog((window, signal) => dialog.showMessageBox(window, { type: 'info', title: 'Delete connection', message: 'What became of the canceled BigQuery jobs:', detail: [...notes.slice(0, 10), ...notes.length > 10 ? [`… and ${notes.length - 10} more`] : []].join('\n\n'), buttons: ['OK'], noLink: true, signal }), { response: 0, checkboxChecked: false }, true)
    }
    // The records go only once the profile is gone: a failed remove keeps the profile that can still cancel them.
    const removed = await library.remove(id)
    if (running.length) jobRecords.dropJobs(running.map(record => record.jobId))
    // Open handles stop naming the deleted profile: their later jobs are recorded under whichever profile connects them next.
    for (const [connectionId, profileId] of [...connectionProfiles]) if (profileId === id) connectionProfiles.delete(connectionId)
    return removed
  })
  handle('varia:connections-environment', value => library.setEnvironment(value))
  handle('varia:bigquery-cost-prompt', value => library.setBigQueryCostPrompt(value))
  handle('varia:bigquery-starred-projects', async value => {
    const input = bigQueryStarredProjectsInputSchema.parse(value)
    if (!connectionOpen) return { byPrincipal: Object.create(null) }
    if (input?.connectionId) {
      const bq = connectionOpen.bigQueryHandle(input.connectionId)
      if (!bq || bq.principal.startsWith('bigquery:anonymous:')) return { byPrincipal: Object.create(null) }
      return bigQueryStore!.loadStarredProjects(new Set([bq.principal]))
    }
    const live = new Set([...connectionOpen.liveBigQueryPrincipals()].filter(principal => !principal.startsWith('bigquery:anonymous:')))
    if (!live.size) return { byPrincipal: Object.create(null) }
    return bigQueryStore!.loadStarredProjects(live)
  })
  handle('varia:bigquery-star-project', async value => {
    const input = bigQueryStarProjectInputSchema.parse(value)
    const bq = connectionOpen?.bigQueryHandle(input.connectionId)
    if (!bq || bq.principal.startsWith('bigquery:anonymous:')) throw new Error('Connect to BigQuery with a verified account to star projects.')
    if (input.project === bq.billingProject) throw new Error('The billing project is always shown in Object Explorer.')
    const live = new Set([...connectionOpen!.liveBigQueryPrincipals()].filter(principal => !principal.startsWith('bigquery:anonymous:')))
    return bigQueryStore!.setProjectStarForPrincipal(bq.principal, input.project, input.starred, live)
  })
  // connections.pickKeyFile (docs/bigquery.md, Connect dialog): main's open dialog; the renderer gets a reference and the file's
  // name, never its path, and for a federation configuration the token file it reads, for the user to confirm.
  handle('varia:connections-pick-key-file', async value => {
    const { authentication } = pickKeyFileParamsSchema.parse(value)
    const what = authentication === 'serviceAccountKey' ? 'The key file' : 'The federation configuration file'
    const selection = await pageDialog(window => dialog.showOpenDialog(window, { title: authentication === 'serviceAccountKey' ? 'Choose a service account key' : 'Choose a federation configuration', filters: [{ name: 'JSON files', extensions: ['json'] }], properties: ['openFile'] }), { canceled: true, filePaths: [] })
    const path = selection.canceled ? undefined : selection.filePaths[0]
    if (!path) return null
    // Read now, under the same rules as a connect, so a file Varia cannot use is refused at once with its reason.
    const json = await readCredentialFile(path, { json: true, what })
    const keyFile = bigQueryKeyFiles.register(path), source = authentication === 'externalAccount' ? await federationSource(json) : undefined
    return { keyFile, name: basename(path), ...source !== undefined ? { source, sourceConfirmed: await bigQueryStore!.sourceConfirmed(path, source) } : {} }
  })
  // The user confirmed the token file a picked configuration reads. Main re-reads the configuration, so only
  // the source it names now is confirmed, never a path the page supplied.
  handle('varia:connections-confirm-source', async value => {
    const { keyFile, source } = confirmSourceParamsSchema.parse(value)
    const path = bigQueryKeyFiles.path(keyFile)
    if (!path) throw new Error('The configuration file is no longer available. Choose it again.')
    const current = await federationSource(await readCredentialFile(path, { json: true, what: 'The federation configuration file' }))
    if (current === undefined || current !== source) throw new Error('The configuration file changed. Choose it again.')
    await bigQueryStore!.confirmSource(path, source)
  })
  // agentStepScript.open (AG-11, Load from file… on a CmdExec or PowerShell step): main's open dialog, and only the chosen file's text goes
  // back, never its path; the page names the step type and nothing else.
  handle('varia:agent-step-script-open', async value => {
    const kind = stepScriptFileKinds[stepScriptOpenSchema.parse(value).subsystem]
    const selection = await pageDialog(window => dialog.showOpenDialog(window, { title: kind.title, filters: [{ name: kind.filter.name, extensions: [...kind.filter.extensions] }, { name: 'All files', extensions: ['*'] }], properties: ['openFile'] }), { canceled: true, filePaths: [] })
    const path = selection.canceled ? undefined : selection.filePaths[0]
    return path ? readStepScript(path, { legacyLabel: fileStoreOptions.legacyLabel() }) : null
  })
  handle('varia:settings-get', () => settings.load({ showsWarning: true }))
  handle('varia:settings-update', value => settings.update(value))
  // Import and export take no path from the page: main opens the dialogs and uses only the paths they return.
  const shortcutIpc = shortcutHandlers(shortcuts, {
    chooseImport: async () => {
      const selection = await pageDialog(window => dialog.showOpenDialog(window, { title: 'Import shortcuts', filters: [{ name: 'Varia shortcuts', extensions: ['json'] }], properties: ['openFile'] }), { canceled: true, filePaths: [] })
      return selection.canceled ? undefined : selection.filePaths[0]
    },
    chooseExport: async () => {
      const selection = await pageDialog(window => dialog.showSaveDialog(window, { title: 'Export shortcuts', defaultPath: join(app.getPath('documents'), 'shortcuts.varia-shortcuts.json'), filters: [{ name: 'Varia shortcuts', extensions: ['json'] }], properties: ['showOverwriteConfirmation', 'createDirectory'] }), { canceled: true, filePath: '' })
      return selection.canceled || !selection.filePath ? undefined : selection.filePath
    }
  })
  handle('varia:shortcuts-get', shortcutIpc.get)
  handle('varia:shortcuts-save', shortcutIpc.save)
  handle('varia:shortcuts-import', shortcutIpc.importFile)
  handle('varia:shortcuts-export', shortcutIpc.exportFile)
  handle('varia:layouts-load', () => layouts.load())
  handle('varia:layouts-save', value => layouts.save(value))
  handle('varia:layout-upgrade-acknowledge', value => layouts.acknowledge(value))
  handle('varia:ssis-layouts-load', () => ssisLayouts.load())
  handle('varia:ssis-layouts-save', value => ssisLayouts.save(value))
  handle('varia:ssis-presets-list', value => ssisPresets.list(ssisListPresetsFilterSchema.parse(value)))
  handle('varia:ssis-presets-save', value => ssisPresets.save(value as Parameters<SsisPresetsStore['save']>[0]))
  handle('varia:ssis-presets-delete', async value => ({ deleted: await ssisPresets.delete(ssisDeletePresetSchema.parse(value).id) }))
  handle('varia:inspector-vitals-load', () => inspectorVitals.load())
  handle('varia:inspector-vitals-save', value => inspectorVitals.save(value))
  handle('varia:agent-suspend-load', () => suspendSnapshots.load())
  handle('varia:agent-suspend-save', value => suspendSnapshots.save(value))
  handle('varia:agent-suspend-remove', value => suspendSnapshots.remove(value))
  handle('varia:explorer-pins-load', () => explorerPins.load())
  handle('varia:explorer-pins-save', value => explorerPins.save(value))
  handle('varia:connection-folders-load', () => connectionFolders.load())
  handle('varia:connection-folders-save', value => connectionFolders.save(value))
  registerFormattingIpc(handle, {
    formattingProfiles,
    formattingTrust,
    getFiles: () => files,
    smokeProfile,
    documentsDir: () => app.getPath('documents'),
    showSaveDialog: opts => pageDialog(window => dialog.showSaveDialog(window, opts), { canceled: true, filePath: '' }),
    showOpenDialog: opts => pageDialog(window => dialog.showOpenDialog(window, opts), { canceled: true, filePaths: [] })
  })
  handle('varia:layout-import', async () => {
    const selection = await pageDialog(window => dialog.showOpenDialog(window, { title: 'Load window layout', filters: [{ name: 'Varia layout', extensions: ['json'] }], properties: ['openFile'] }), { canceled: true, filePaths: [] })
    return selection.canceled || !selection.filePaths[0] ? null : layouts.import(selection.filePaths[0])
  })
  handle('varia:layout-export', async value => {
    const layout = parseWorkspaceLayout(value)
    const selection = await pageDialog(window => dialog.showSaveDialog(window, { title: 'Save window layout', defaultPath: join(app.getPath('documents'), 'workspace.varia-layout.json'), filters: [{ name: 'Varia layout', extensions: ['json'] }], properties: ['showOverwriteConfirmation', 'createDirectory'] }), { canceled: true, filePath: '' })
    if (selection.canceled || !selection.filePath) return false
    await layouts.export(selection.filePath, layout)
    return true
  })
  handle('varia:ssis-layout-import', async () => {
    const selection = await pageDialog(window => dialog.showOpenDialog(window, { title: 'Load SSIS Studio layout', filters: [{ name: 'Varia SSIS layout', extensions: ['json'] }], properties: ['openFile'] }), { canceled: true, filePaths: [] })
    return selection.canceled || !selection.filePaths[0] ? null : ssisLayouts.import(selection.filePaths[0])
  })
  handle('varia:ssis-layout-export', async value => {
    const layout = parseSsisLayout(value)
    const selection = await pageDialog(window => dialog.showSaveDialog(window, { title: 'Save SSIS Studio layout', defaultPath: join(app.getPath('documents'), 'ssis.varia-layout.json'), filters: [{ name: 'Varia SSIS layout', extensions: ['json'] }], properties: ['showOverwriteConfirmation', 'createDirectory'] }), { canceled: true, filePath: '' })
    if (selection.canceled || !selection.filePath) return false
    await ssisLayouts.export(selection.filePath, layout)
    return true
  })
  // Custom menus and the palette run Electron's roles on the trusted window: a fixed set of window methods, never quit.
  // Paste needs the focused window (smoke-test windows are hidden, so never focused) and a click or key just before.
  // The editing, developer tools and full screen roles act on the window the user is in (a focused popout); Reload and
  // zoom on the main window, whose zoom every popout follows.
  handle('varia:run-role', value => {
    const isObject = typeof value === 'object' && value !== null
    const targeted = isObject && 'targetWindow' in value ? targetedRoleRequest.parse(value) : undefined
    const request = isObject && !targeted ? reloadRequest.parse(value) : undefined
    const role = targeted?.role ?? request?.role ?? rendererRoleSchema.parse(value), main = mainWindow
    if (!main || main.isDestroyed()) return
    if (role === 'reload' && sessionCheckpoint) {
      if (sessionCheckpoint.generation === rendererGeneration + 1) return
      throw new Error('Wait for the saved tabs to reopen before reloading.')
    }
    if (request || (role === 'reload' && hotExitAvailable)) {
      if (!hotExitAvailable || pageGeneration !== rendererGeneration) throw new Error('The queries cannot be kept by this page.')
      sessionCheckpoint = reloadCheckpoint(request)
      reloadRefresh = 'waiting'
    }
    const zoom = role === 'zoomIn' || role === 'zoomOut' || role === 'resetZoom'
    if (zoom) {
      applyZoomRole(role)
      return
    }
    const target = role === 'reload'
      ? { window: main, activation: userActivation }
      : targeted
        ? (targeted.targetWindow === 'main' ? { window: main, activation: userActivation } : popouts.byName(targeted.targetWindow))
        : activeWindow()
    if (!target) return
    const windowFocused = target.window.isFocused() || main.isFocused() || !!popouts.focused() || testSeams
    const recentInput = target.activation.recent() || userActivation.recent() || !!popouts.recent()
    try { runRole(role, target.window, () => windowFocused && recentInput) }
    catch (error) { if (role === 'reload') sessionCheckpoint = undefined; throw error }
  })
  // Beforeunload cannot wait for an async handoff. Only the trusted page with a pending reload can replace its
  // checkpoint here, and the handler does only bounded validation and encoding in memory.
  ipcMain.on('varia:reload-pins-pending', event => { event.returnValue = trusted(event) && pendingReload() })
  ipcMain.on('varia:reload-pins-refresh', (event, value: unknown) => {
    if (!trusted(event) || !pendingReload()) {
      event.returnValue = { ok: false, error: 'The queries cannot be kept by this page.' }
      return
    }
    try {
      sessionCheckpoint = reloadCheckpoint(value === null ? undefined : reloadRequest.parse(value))
      reloadRefresh = 'ready'
      event.returnValue = { ok: true, value: undefined }
    } catch (error) {
      reloadRefresh = 'failed'
      event.returnValue = failure(error, 'The queries could not be kept.')
    }
  })
  handle('varia:context-menu', value => { const target = activeWindow(); if (!target || !mainWindow) throw new Error('The window is unavailable.'); return contextMenus.show(value, target.window, mainWindow) })
  // `context` (ConnectContext) only for connections.connect and .databases: the history entry whose remembered
  // password main may fill in (connection-requests.ts), and whether to remember the password.
  ipcMain.handle('varia:request', async (event, method: string, params: unknown, context: unknown): Promise<ApiResult<unknown>> => {
    if (!trusted(event)) {
      return { ok: false, error: 'Untrusted IPC sender.' }
    }
    const launch = ssisLaunch(method, params)
    try {
      const validated = validateRequest(method, params)
      assertOpenForMethod(method)
      if (method === 'query.cancel') {
        const { queryId, closeId } = validated as RpcMethods['query.cancel']['params']
        if (closeId && !await closeOffers.confirm(queryId, closeId, async session => {
          const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
            type: 'warning', title: 'Close Connection', message: `Close ${session}?`,
            detail: 'This sends KILL. Any open transaction, temporary tables and SET options will be lost. Committed work stays committed. SQL Server may still need time to roll back.',
            buttons: ['Close Connection', 'Keep Waiting'], defaultId: 1, cancelId: 1, noLink: true, signal
          }), { response: 1, checkboxChecked: false }, true)
          return response === 0
        })) return { ok: true, value: { cancelled: false } }
      }
      // A connection goes out on the routes as they stand (Options › Environment › Network), never the ones from before.
      if (usesNetworkRoutes(method, validated)) {
        await networkProxy.ensure()
        assertOpenForMethod(method)
      }
      if (method === 'connections.connect') {
        assertOpenForMethod(method)
        if (!connectionOpen) throw new Error('The connection owner is unavailable.')
        // Either engine: BigQuery's credential material is added when the owner sends it (withBigQueryCredential).
        const outcome = await connectionOpen.connect(validated as ProviderConnectionOptions, context)
        if (outcome.ok) await rememberConnectionProfile((outcome.value as { id: string }).id, validated as ProviderConnectionOptions, context).catch(() => {})
        if (!outcome.ok) return { ...failure(outcome.error, 'Connection failed.'), ...(outcome.passwordForgotten ? { passwordForgotten: true as const } : {}), ...(outcome.credentialRejected ? { credentialRejected: true as const } : {}), ...(outcome.connectionFailure ? { connectionFailure: outcome.connectionFailure } : {}) }
        return { ok: true, value: outcome.value }
      }
      if (method === 'connections.databases') {
        if (!connectionOpen) throw new Error('The connection owner is unavailable.')
        const outcome = await connectionOpen.databases(validated as ProviderConnectionOptions, context, async (params, signal) => {
          const requestId = randomUUID(), load = connectionRequests.begin(requestId)
          const cancel = () => { connectionRequests.cancel([requestId]) }
          signal.addEventListener('abort', cancel, { once: true })
          if (signal.aborted) cancel()
          try {
            const payload = await withBigQueryCredential(params) as ConnectionOptions
            assertOpenForMethod('connections.databases')
            return validateResult('connections.databases', await backend.request('connections.databases', payload, { onSent: load.sent }))
          }
          finally { signal.removeEventListener('abort', cancel); load.end() }
        })
        if (!outcome.ok) return { ...failure(outcome.error, 'Backend request failed.'), ...(outcome.passwordForgotten ? { passwordForgotten: true as const } : {}), ...(outcome.credentialRejected ? { credentialRejected: true as const } : {}) }
        return { ok: true, value: outcome.value }
      }
      if (method === 'connections.changePassword') {
        if (!connectionOpen) throw new Error('The connection owner is unavailable.')
        const outcome = await connectionOpen.changePassword(validated as RpcMethods['connections.changePassword']['params'], context, async (params, signal) => {
          const requestId = randomUUID(), load = connectionRequests.begin(requestId)
          const cancel = () => { connectionRequests.cancel([requestId]) }
          signal.addEventListener('abort', cancel, { once: true })
          if (signal.aborted) cancel()
          try {
            assertOpenForMethod('connections.changePassword')
            return validateResult('connections.changePassword', await backend.request('connections.changePassword', params, { onSent: load.sent })) as RpcMethods['connections.changePassword']['result']
          }
          finally { signal.removeEventListener('abort', cancel); load.end() }
        })
        if (!outcome.ok) return { ...failure(outcome.error, 'Password change failed.'), ...(outcome.passwordForgotten ? { passwordForgotten: true as const } : {}), ...(outcome.credentialRejected ? { credentialRejected: true as const } : {}) }
        return { ok: true, value: outcome.value }
      }
      // BigQuery before connecting: main adds the credential material the renderer never holds.
      if (method === 'bigquery.account' || method === 'bigquery.projects') {
        const params = validated as RpcMethods['bigquery.projects']['params']
        // The account line reads itself as the dialog's fields change, so only Browse (bigquery.projects) may ask about a federation token file.
        const credential = await bigQueryCredentials.material(params, { interactive: method === 'bigquery.projects' })
        assertOpenForMethod(method)
        return { ok: true, value: validateResult(method, await backend.request(method, { ...params, credential })) }
      }

      if (method === 'connections.disconnect') {
        if (!connectionOpen) throw new Error('The connection owner is unavailable.')
        const connectionId = (validated as { connectionId: string }).connectionId, value = await connectionOpen.disconnect(connectionId)
        if (value.disconnected) connectionProfiles.delete(connectionId)
        return { ok: true, value }
      }
      const prepared = await prepareConnection(method, validated, context, { savedPasswords, authentication: connectionAuthentication })
      let bindingMutation: string | undefined
      try {
      // Only main creates the compressed wire form; the renderer cannot supply compressed data or an encoding.
      if (method === 'plans.parse') prepared.params = await preparePlan((validated as { xml: string }).xml)
      // Enforce persisted stars from main for BigQuery indexing and bulk estimates so unstarred projects never receive billed queries.
      if ((method === 'bigquery.indexEstimate' || method === 'explorer.index') && bigQueryStore) {
        const connectionId = (validated as { connectionId: string }).connectionId
        const bq = connectionOpen?.bigQueryHandle(connectionId)
        if (bq) {
          const persisted = (await bigQueryStore.starredProjectsFor(bq.principal)).filter(project => project !== bq.billingProject)
          const params = { ...(prepared.params as Record<string, unknown>) }
          if (method === 'explorer.index') {
            params.starredProjects = persisted
            if (params.bulk) {
              const bulk = params.bulk as NonNullable<RpcMethods['explorer.index']['params']['bulk']>
              const allowed = new Set([bq.billingProject, ...persisted])
              const locations = bulk.locations.filter(item => allowed.has(item.project))
              if (locations.length) params.bulk = { ...bulk, locations }
              else delete params.bulk
            }
          } else {
            if (persisted.length) params.starredProjects = persisted
            else delete params.starredProjects
          }
          prepared.params = params
        } else if (method === 'explorer.index' && (prepared.params as { bulk?: unknown }).bulk) {
          const { bulk: _bulk, ...rest } = prepared.params as Record<string, unknown>
          prepared.params = rest
        }
      }
      if (method === 'explorer.index') {
        prepared.params = stampIndexMemoryLimit(prepared.params as Record<string, unknown>, settings.current()['objectExplorer.search.memoryLimitMiB'])
      }
      // A script's events reach the results worker; its results become readable by this renderer.
      // A remote query (Load into memory, a sort or filter, a value list) is a query over a result: its events and summary go the
      // same way, and only results this renderer owns in the current generation may be named, the source and every value list
      // its filters name (the generation goes with it, so a restart refuses it). A remote estimate is checked the same way.
      const remote = method === 'results.remoteQuery' ? validated as RpcMethods['results.remoteQuery']['params'] : undefined
      const remoteEstimate = method === 'bigquery.dryRun' && 'remote' in (validated as object) ? (validated as { remote: RemoteDryRun }).remote : undefined
      const ownedBigQueryResult = ownedBigQueryResultFor(method, validated)
      const named = remote ?? remoteEstimate
      if (named && !remoteResultIds(named).every(id => results.owns(named.generation, id))) return failure(new BackendError('RESULT_UNAVAILABLE', sentences.resultUnavailable), 'Backend request failed.')
      if (ownedBigQueryResult && !results.owns(ownedBigQueryResult.generation, ownedBigQueryResult.resultId)) return failure(new BackendError('RESULT_UNAVAILABLE', sentences.resultUnavailable), 'Backend request failed.')
      const baselineReq = baselineRequestFor(method, validated)
      if (baselineReq && !checkBaselineOwnership(results, baselineReq)) return failure(new BackendError('RESULT_UNAVAILABLE', sentences.resultUnavailable), 'Backend request failed.')
      // A re-attached BigQuery job (query.attach) is a query too: its events and summary go the same way.
      const queryId = method === 'query.execute' || method === 'query.attach' ? (validated as RpcMethods['query.execute' | 'query.attach']['params']).queryId : remote?.queryId
      const effectiveQueryId = queryId ?? (method === 'query.executeMulti' ? (validated as RpcMethods['query.executeMulti']['params']).queryId : undefined)
      // A BigQuery request's job key: its query.job events become job records under it, before they are forwarded.
      const jobKey = effectiveQueryId === undefined ? undefined : (validated as { jobKey?: string }).jobKey
      const jobs = jobKey === undefined ? undefined : method === 'query.executeMulti'
        ? multiJobRecorder(effectiveQueryId!, jobKey, (validated as RpcMethods['query.executeMulti']['params']).targets)
        : jobRecorder(queryId!, jobKey, profileOf((validated as { connectionId?: string }).connectionId ?? ''), (validated as { connectionId?: string }).connectionId, method === 'query.attach' ? (validated as { jobId?: string }).jobId : undefined)
      // An Object Explorer load, a script, an object action, an SSIS Catalog read or write, a session's Details, a waiting
      // language lookup/completion/hover with a requestId, or a connect with a requestId is registered before it is sent, so its cancel
      // channel can always find it.
      const languageRequestId = method === 'language.complete' || method === 'language.hover' || method === 'language.lookup' || method === 'language.resolveStatement' || method === 'language.formatSql' || method === 'language.queryHints' || method === 'language.describeOutput' ? (validated as { requestId?: string }).requestId : undefined
      const cancellable = cancellableRequests(method, { explorer: explorerRequests, scripting: scriptingRequests, actions: actionRequests, ssis: ssisRequests, activity: activityRequests, connections: connectionRequests, language: languageRequests, queryStore: queryStoreRequests, bigQueryProfile: bigQueryProfileRequests }, prepared.context?.requestId, languageRequestId)
      const load = cancellable?.begin(prepared.context?.requestId ?? languageRequestId ?? (validated as RpcMethods['explorer.children' | 'explorer.index' | 'explorer.search' | 'explorer.peek' | 'explorer.peekDependencies' | 'explorer.peekDefinition' | 'explorer.dependencies' | 'scripting.script' | 'actions.describe' | 'actions.script' | 'actions.execute' | 'ssis.describe' | 'ssis.execute' | 'ssis.catalogSetup' | 'ssis.execution' | 'ssis.packageRuns' | 'activity.details' | 'activity.sessionPlan' | 'activity.bufferPoolSnapshot' | 'deadlocks.list' | 'deadlocks.get' | 'queryStore.query' | 'bigquery.windowedProfile']['params']).requestId)
      // A long action's STATS progress goes back only to the window that sent it (varia:actions-progress).
      const progress = method === 'actions.execute' ? actionProgressRelay((validated as RpcMethods['actions.execute']['params']).requestId, event.sender) : undefined
      // An object index build's progress goes back only to the window that started it (varia:explorer-index-progress).
      const indexing = method === 'explorer.index' ? indexProgressRelay((validated as RpcMethods['explorer.index']['params']).requestId, event.sender) : undefined
      const onSent = launch?.track(load?.sent) ?? load?.sent
      const closeIds: string[] = []
      let result: unknown
      let outcome: Settled
      try {
        try {
          assertOpenForMethod(method)
          if (method === 'actions.execute') bindingMutation = connectionOpen?.beginBindingMutation(validated as RpcMethods['actions.execute']['params'])
          const mutationGeneration = bindingMutation ? backend.readyGeneration : undefined
          result = await backend.request(method as RpcMethod, prepared.params as never, { ...effectiveQueryId !== undefined ? { onEvent: (queryEvent: QueryEvent) => {
            if (queryEvent.type === 'query.stopping' && queryEvent.closeId && !closeIds.includes(queryEvent.closeId)) {
              closeIds.push(queryEvent.closeId)
              closeOffers.record(effectiveQueryId, queryEvent, method === 'query.executeMulti' ? (validated as RpcMethods['query.executeMulti']['params']).targets : undefined)
            }
            jobs?.event(queryEvent)
            results.queryEvent(effectiveQueryId, queryEvent)
          } }
            : load ? { onSent, ...progress ? { onActionProgress: progress.event } : {}, ...indexing ? { onIndexProgress: indexing.event } : {} } : {}, ...bindingMutation ? { generation: mutationGeneration } : named ? { generation: named.generation } : ownedBigQueryResult ? { generation: ownedBigQueryResult.generation } : baselineReq ? { generation: baselineReq.generation } : {} }).catch(error => {
            if (bindingMutation && error instanceof BackendError && error.code === 'RESULT_UNAVAILABLE') throw new BackendError('BACKEND_UNAVAILABLE', 'The SQL backend is not running.')
            throw error
          })
        } finally {
          closeOffers.end(closeIds)
          jobs?.end()
          load?.end()
          progress?.close()
          indexing?.close()
        }
        result = validateResult(method as RpcMethod, result, validated)
        if (bindingMutation) {
          const ticket = bindingMutation
          bindingMutation = undefined
          await connectionOpen?.finishBindingMutation(ticket, result as RpcMethods['actions.execute']['result'])
        }
        outcome = { ok: true, value: result }
      } catch (error) {
        if (launch) throw error
        if (bindingMutation) { const ticket = bindingMutation; bindingMutation = undefined; await connectionOpen?.finishBindingMutation(ticket).catch(() => {}) }
        outcome = { ok: false, error }
      }
      // History and remembered passwords for the connect methods; other methods pass through.
      outcome = await settleConnection(prepared, outcome, { savedPasswords, authentication: connectionAuthentication, connections: history, disconnect: connectionId => backend.request('connections.disconnect', { connectionId }) })
      if (!outcome.ok) return { ...failure(outcome.error, 'Backend request failed.'), ...(outcome.passwordForgotten ? { passwordForgotten: true as const } : {}), ...(outcome.credentialRejected ? { credentialRejected: true as const } : {}) }
      if (effectiveQueryId !== undefined) {
        results.querySummary(result as QueryResult | QueryMultiResult)
        if (method === 'query.executeMulti') (jobs as ReturnType<typeof multiJobRecorder> | undefined)?.summary(result as QueryMultiResult)
        else (jobs as ReturnType<typeof jobRecorder> | undefined)?.summary(result as QueryResult)
      }
      if (baselineReq) result = settleBaselineOwnership(results, baselineReq, result)
      if (method === 'query.cancel' && (validated as RpcMethods['query.cancel']['params']).detach && (result as { cancelled: boolean }).cancelled) {
        const request = requestJobKeys.get((validated as RpcMethods['query.cancel']['params']).queryId)
        if (request !== undefined) jobRecords.markDetached(request.jobKey, request.seen)
      }
      return { ok: true, value: result }
      } finally { if (bindingMutation) await connectionOpen?.finishBindingMutation(bindingMutation).catch(() => {}); prepared.release?.() }
    } catch (error) {
      const refusal = launch?.refusal(error)
      return refusal ? { ok: true, value: refusal } : failure(error, 'Backend request failed.')
    }
  })
  handle('varia:explorer-cancel', value => ({ cancelled: explorerRequests.cancel(explorerCancelParamsSchema.parse(value).requestIds) }))
  // Copy and Save Results As: the renderer names a result it owns; the backend formats the text, main writes the
  // clipboard or chooses the file, and only the file's name goes back.
  handle('varia:results-copy', value => jobs.copy(value))
  handle('varia:results-save', value => jobs.save(value))
  handle('varia:results-save-local', value => jobs.saveLocal(value))
  handle('varia:results-job-cancel', value => jobs.cancel(value))
  handle('varia:scripting-cancel', value => ({ cancelled: scriptingRequests.cancel(scriptCancelSchema.parse(value).requestIds) }))
  // Stop in an object dialog: the backend cancels the statement in SQL Server (an attention), so a DROP waiting on a lock ends.
  handle('varia:actions-cancel', value => ({ cancelled: actionRequests.cancel(actionCancelSchema.parse(value).requestIds) }))
  // Stop on an SSIS Catalog read: the backend sends SQL Server an attention, so a read waiting on SSISDB ends.
  handle('varia:ssis-cancel', value => ({ cancelled: ssisRequests.cancel(ssisCancelSchema.parse(value).requestIds) }))
  // Closing an Activity Monitor session's Details: its read stops in SQL Server (an attention) and answers CANCELLED.
  handle('varia:activity-cancel', value => ({ cancelled: activityRequests.cancel(activityCancelSchema.parse(value).requestIds) }))
  handle('varia:query-store-cancel', value => ({ cancelled: queryStoreRequests.cancel(queryStoreCancelSchema.parse(value).requestIds) }))
  handle('varia:bigquery-profile-cancel', value => ({ cancelled: bigQueryProfileRequests.cancel(bigQueryWindowedProfileCancelSchema.parse(value).requestIds) }))
  // Cancelling a waiting language completion, hover or lookup stops its backend wait at once while any cold load in flight continues.
  handle('varia:language-cancel', value => ({ cancelled: languageRequests.cancel(languageCancelSchema.parse(value).requestIds) }))
  // The Connect dialog's Stop: a connect waiting for SQL Server or for a Microsoft Entra sign-in in the browser ends at once.
  handle('varia:connections-cancel', async value => {
    const ids = connectionCancelSchema.parse(value).requestIds
    const draining = connectionOpen?.cancelAndDrain(ids)
    const cancelled = connectionRequests.cancel(ids)
    return { cancelled: (await draining ?? 0) + cancelled }
  })
  handle('varia:connections-accept', value => {
    if (!connectionOpen) throw new Error('The connection owner is unavailable.')
    return connectionOpen.accept(connectionAcceptSchema.parse(value).requestId)
  })
  handle('varia:connections-prune', value => {
    if (!connectionOpen) throw new Error('The connection owner is unavailable.')
    return { pruned: connectionOpen.pruneTargets(connectionPruneSchema.parse(value).targetIds) }
  })
  handle('varia:entra-cache-clear', () => clearEntraTokenCache({
    confirm: async () => (await pageDialog((window, signal) => dialog.showMessageBox(window, { ...clearEntraPrompt, buttons: [...clearEntraPrompt.buttons], signal }), { response: 1, checkboxChecked: false }, true)).response === 0,
    clear: () => backend.request('entra.cache.clear', {})
  }))
  // The page learns only the counts and whether a key store exists: never the key, its ciphertext or the folder.
  handle('varia:index-store-clear', () => clearSavedIndexes({
    confirm: async () => (await pageDialog((window, signal) => dialog.showMessageBox(window, { ...clearSavedIndexesPrompt, buttons: [...clearSavedIndexesPrompt.buttons], signal }), { response: 1, checkboxChecked: false }, true)).response === 0,
    clear: async () => indexStoreClearedSchema.parse(await backend.request('explorer.indexStore.clear', {}))
  }))
  handle('varia:index-store-storage', async () => secretStorageStateSchema.parse(await searchIndexKeys.storage()))
  handle('varia:proxy-sign-in', () => proxyCredentials.state())
  handle('varia:proxy-sign-in-save', value => { const signIn = proxySignInSaveSchema.parse(value); return proxyCredentials.save(signIn.user, signIn.password, signIn.proxy) })
  handle('varia:proxy-sign-in-remove', () => proxyCredentials.remove())
  handle('varia:query-history-list', value => queryHistoryStore.list(queryHistoryListSchema.parse(value)))
  handle('varia:query-history-get', value => queryHistoryStore.get(queryHistoryGetSchema.parse(value)))
  handle('varia:query-history-record', async value => {
    const parsed = queryHistoryRecordSchema.parse(value)
    const values = (await settings.load().catch(() => ({ values: settings.current() }))).values
    if (!values['environment.queryHistory.enabled']) return null
    return queryHistoryStore.record(parsed)
  })
  handle('varia:query-history-toggle-pin', value => queryHistoryStore.togglePin(queryHistoryTogglePinSchema.parse(value)))
  handle('varia:query-history-delete', value => queryHistoryStore.delete(queryHistoryDeleteSchema.parse(value)))
  handle('varia:query-history-clear', value => queryHistoryStore.clear(queryHistoryClearSchema.parse(value)))
  handle('varia:query-history-status', () => queryHistoryStore.status())
  handle('varia:files-open', async value => {
    const preferredKind = openFileKindSchema.parse(value)
    const selected = await pageDialog(window => dialog.showOpenDialog(window, openDialogOptions(preferredKind)), { canceled: true, filePaths: [] })
    if (selected.canceled) return { files: [], errors: [] }
    if (selected.filePaths.length > maxLaunchFiles) throw new Error(`Select at most ${maxLaunchFiles} files at a time.`)
    // One file that cannot be read is reported by name; the others still open.
    return openPaths(selected.filePaths, 'It is a folder, not a file.')
  })
  handle('varia:files-save', async value => {
    const options = saveFileSchema.parse(value), kind = fileKinds[options.kind ?? 'sql']
    // While settings.json cannot be read, Options cannot open either, so the defaults apply.
    const values = (await settings.load().catch(() => ({ values: settings.current() }))).values
    const encoding = values['environment.documents.saveWithSpecificEncoding'] ? values['environment.documents.saveEncoding'] : undefined
    let before: string | undefined
    try { before = options.fileId ? files.get(options.fileId).path : undefined } catch { /* saveDocument reports it. */ }
    let saved
    try {
      saved = await saveDocument(files, options, encoding, {
        readOnly: askReadOnly, changed: askChanged, unicode: askUnicode,
        saveDialog: async registeredPath => {
          const defaultPath = saveDefaultPath(registeredPath, options.name, app.getPath('documents'), kind.filters[0]?.extensions[0] ?? 'sql')
          const selection = await pageDialog(window => dialog.showSaveDialog(window, { title: kind.title, defaultPath, filters: kind.filters, properties: ['showOverwriteConfirmation', 'createDirectory'] }), { canceled: true, filePath: '' })
          return selection.canceled || !selection.filePath ? undefined : selection.filePath
        }
      }, values['environment.documents.detectExternalChanges'])
    } catch (error) {
      throw new Error(saveFileError(error))
    }
    // Saved under a new name: Recent Files lists it, as Visual Studio's does.
    if (saved && saved.path !== before) void recent.add(saved.path).catch(() => {})
    return saved
  })
  handle('varia:files-check', () => files.check())
  handle('varia:files-reload', value => files.reload(z.uuid().parse(value)))
  handle('varia:files-keep', value => { files.keep(z.uuid().parse(value)) })
  // The question names the file by main's registration.
  handle('varia:confirm-reload', async value => {
    const { fileId, dirty, more } = reloadPromptSchema.parse(value)
    return askReload(files.get(fileId).path, dirty, more)
  })
  // AutoRecover. Main adds the path from its own registration of the query's file; nothing is written while AutoRecover is
  // off (settings that cannot be read leave it on, as Options shows), or once the window is closing or replaced.
  handle('varia:recovery-write', async value => {
    const parsed = recoveryWriteSchema.parse(value)
    const request = sanitizeRecoveryWriteTarget(parsed, parsed.targetId ? connectionAuthentication.evidence(parsed.targetId) : undefined)
    await writePageRecovery(recovery, request, {
      pageGeneration: () => pageGeneration,
      pageFiles: () => pageFiles,
      autoRecoverEnabled: async () => (await settings.load().catch(() => ({ values: settings.current() }))).values['environment.autoRecover.enabled'],
      closeApproved: () => closeApproved
    })
  })
  handle('varia:recovery-discard', value => recovery.discard(recoveryDiscardSchema.parse(value).ids, pageGeneration))
  handle('varia:recovery-list', () => recovery.list(pageGeneration))
  handle('varia:recovery-take', async (value): Promise<RecoveredDocument> => {
    const generation = pageGeneration, record = await recovery.take(recoveryTakeSchema.parse(value).id, generation)
    if (record.targetId && record.target && isKeptCustomKind(record.kind) && generation === rendererGeneration && generation === pageGeneration) connectionAuthentication.recover(record.targetId, record.target)
    const file = record.path && !isKeptCustomKind(record.kind) && generation === rendererGeneration
      ? (record.restoredFileId ? files.resumeRecovery(record.restoredFileId, record.path, record.kind, record.fileSha256) : undefined)
        ?? await files.register(record.path, record.kind, { baseSha256: record.fileSha256 })
      : undefined
    // A BigQuery copy brings its job key back, with the jobs main still has records of under it, to re-attach to.
    const jobs = record.jobKey ? await jobRecords.load().then(() => restoredJobs(jobRecords.forKeys([record.jobKey!])), () => []) : []
    return { text: record.text, name: record.name, kind: record.kind, eol: record.eol, ...file ? { file } : {}, ...record.provider ? { provider: record.provider } : {},
      ...record.server ? { server: record.server } : {}, ...record.database ? { database: record.database } : {},
      ...record.jobKey ? { jobKey: record.jobKey } : {}, ...jobs.length ? { jobs } : {}, ...record.targetId ? { targetId: record.targetId } : {},
      ...record.target ? { target: record.target } : {},
      ...record.multiMode ? { multiMode: record.multiMode } : {}, ...record.multiTargets ? { multiTargets: record.multiTargets } : {},
      ...record.crossView ? { crossView: record.crossView } : {} }
  })
  // Hot exit: the page's tabs as its close goes ahead, with main's paths in place of file ids, and the next start's restore.
  handle('varia:session-write', async value => {
    if (!hotExitAvailable) throw new Error('Restore open queries on startup is off.')
    const generation = pageGeneration
    await connectionSession.write(sessionInput(sessionWriteSchema.parse(value)), generation)
    if (generation !== pageGeneration || generation !== rendererGeneration) throw new Error('The workbench changed while keeping the session.')
  })
  handle('varia:session-take', async (): Promise<RestoredSession> => {
    const generation = pageGeneration
    if (generation !== rendererGeneration || !hotExitAvailable) return { documents: [], activeIndex: -1, problems: [] }
    let checkpoint = sessionCheckpoint
    if (checkpoint?.generation !== generation) {
      checkpoint = sessionCheckpoint = { kind: 'disk', generation, record: openSession.take(!sessionTaken) }
      sessionTaken = true
    }
    let record: SessionRecord | undefined
    try { record = await checkpoint.record } catch (error) {
      // The same disk read may already have been handed to a replacement page.
      if (sessionCheckpoint?.record === checkpoint.record) sessionCheckpoint = undefined
      // Nothing was restored, so a previous page's pins are reachable only through a live handle or pending request.
      if (generation === rendererGeneration && generation === pageGeneration) connectionOpen?.retainTargets([])
      throw error
    } finally { releaseSessionPurge?.() }
    if (generation !== rendererGeneration || generation !== pageGeneration) return { documents: [], activeIndex: -1, problems: [] }
    connectionOpen?.retainTargets(record?.workspace?.targets.map(target => target.id) ?? [])
    if (record?.workspace) {
      // A disk file is pinned only as far as its seal proves main wrote it; an unsealed silent target waits for Reconnect.
      const originalTargets = record.workspace.targets
      let workspace = record.workspace
      if (checkpoint.kind === 'disk') {
        const legacyExtra = legacyBigQueryExtraProjects(record)
        workspace = workspaceSealer ? await workspaceSealer.trusted(workspace, record.seal, legacyExtra) : workspace
        if (generation !== rendererGeneration || generation !== pageGeneration) return { documents: [], activeIndex: -1, problems: [] }
        if (legacyExtra?.size && bigQueryStore) {
          const originalById = new Map(originalTargets.map(target => [target.id, target]))
          for (const target of workspace.targets) {
            const extra = legacyExtra.get(target.id)
            if (!extra?.length) continue
            const billing = target.options.provider === 'bigquery' ? target.options.project : ''
            const projects = extra.filter((project, index) => project !== billing && extra.indexOf(project) === index)
            if (!projects.length) continue
            const hadPrincipal = originalById.get(target.id)?.expectedPrincipal !== undefined
            const principal = target.expectedPrincipal?.provider === 'bigquery' ? target.expectedPrincipal.principal : undefined
            if (principal) {
              // Emulator anonymous principals never star projects and must not leak into unclaimed migrated targets.
              if (!principal.startsWith('bigquery:anonymous:')) {
                await bigQueryStore.migrateTargetStarredProjects(principal, target.id, projects).catch(() => {})
              }
            } else if (!hadPrincipal) {
              // Only migrate per originating targetId when the target genuinely had no principal — never when seal verification stripped it.
              await bigQueryStore.addMigratedTargetProjects(target.id, projects).catch(() => {})
            }
          }
          if (generation !== rendererGeneration || generation !== pageGeneration) return { documents: [], activeIndex: -1, problems: [] }
        }
        connectionAuthentication.restore(workspace)
      }
      record = { ...record, workspace: checkpoint.kind === 'disk' ? unprovenWithoutAccount(workspace, connectionAuthentication.project(workspace)) : connectionAuthentication.project(workspace) }
    }
    const restoreFiles = files
    const targets = restoreFiles.targets()
    const { documents: reopened, activeIndex, places, problems } = await restoreSessionDocuments({
      documents: record?.documents ?? [],
      activeIndex: record?.activeIndex ?? -1,
      reopen: document => reopenDocument(document, targets, restoreFiles),
      changedOnDisk: fileId => restoreFiles.changedAtRestore(fileId),
      resumeReloaded: checkpoint.kind === 'reload'
        ? async (index, restored) => {
          const recoveryId = checkpoint.recoveryIds[index]
          if (!recoveryId) return undefined
          return await recovery.resumeReloaded(recoveryId, checkpoint.sourceGeneration, generation, restored) ? recoveryId : undefined
        }
        : undefined,
      loadJobs: () => jobRecords.load().then(() => true, () => false),
      jobsForKey: jobKey => restoredJobs(jobRecords.forKeys([jobKey])),
      cancelled: () => generation !== rendererGeneration
    })
    const documents = await recovery.bindSession(reopened, generation)
    // The editor groups follow the tabs that reopened; a group whose files are all gone goes.
    const groups = record?.groups ? remapEditorGroups(record.groups, index => places.get(index)) : undefined
    let ssisRestoreToken: string | undefined
    let ssisRestoreName: string | undefined
    let ssisWorkspaces: RestoredSsisWorkspace[] | undefined
    let ssisActiveWorkspaceIndex: number | undefined
    let ssisDocuments: RestoredSsisDocument[] | undefined
    let ssisActiveIndex: number | undefined
    let ssisGroups: EditorGroupsLayout | undefined
    const ssisProblems: string[] = []
    if (record?.ssisWorkspaces?.length && !pathsRefused && ssisStudioSession && generation === rendererGeneration && generation === pageGeneration) {
      const batchEpoch = ssisStudioSession.getReplaceEpoch()
      const batchUserOpenEpoch = ssisStudioSession.getUserOpenEpoch()
      const preparedWorkspaces: {
        readonly token: string
        readonly handle: RegisteredSsisHandle
        readonly name: string
        readonly kind: RestoredSsisWorkspace['kind']
      }[] = []
      const wsIndexMap = new Map<number, number>()
      let aborted = false

      for (let i = 0; i < record.ssisWorkspaces.length; i++) {
        if (generation !== rendererGeneration || generation !== pageGeneration) { aborted = true; break }
        const ws = record.ssisWorkspaces[i]!
        try {
          const handle = await ssisStudioSession.prepareSessionRestoreHandle(ws.kind, ws.path)
          if (generation !== rendererGeneration || generation !== pageGeneration) {
            ssisStudioSession.discardPreparedHandle(handle.id)
            aborted = true
            break
          }
          wsIndexMap.set(i, preparedWorkspaces.length)
          preparedWorkspaces.push({
            token: randomUUID(),
            handle,
            name: basename(handle.canonicalPath) || ws.kind,
            kind: ws.kind
          })
        } catch {
          if (ssisProblems.length < 32) {
            ssisProblems.push(basename(ws.path) || ws.kind)
          }
        }
      }

      const validatedDocs: RestoredSsisDocument[] = []
      const docIndexMap = new Map<number, number>()
      if (!aborted && preparedWorkspaces.length > 0 && record.ssisDocuments?.length) {
        for (let i = 0; i < record.ssisDocuments.length; i++) {
          if (generation !== rendererGeneration || generation !== pageGeneration) { aborted = true; break }
          const doc = record.ssisDocuments[i]!
          const newWsIdx = wsIndexMap.get(doc.workspaceIndex)
          if (newWsIdx === undefined) continue
          const wsEntry = preparedWorkspaces[newWsIdx]!
          const valid = await ssisStudioSession.validateRestoredDocument(wsEntry.handle, doc)
          if (generation !== rendererGeneration || generation !== pageGeneration) { aborted = true; break }
          if (!valid) {
            if (ssisProblems.length < 32) {
              ssisProblems.push(doc.relativePath ?? doc.projectRelativePath ?? wsEntry.name)
            }
            continue
          }
          docIndexMap.set(i, validatedDocs.length)
          validatedDocs.push({
            workspaceIndex: newWsIdx,
            kind: doc.kind,
            ...(doc.projectRelativePath !== undefined ? { projectRelativePath: doc.projectRelativePath } : {}),
            ...(doc.relativePath !== undefined ? { relativePath: doc.relativePath } : {}),
            ...(doc.scriptTarget ? { scriptTarget: doc.scriptTarget } : {}),
            ...(doc.pinned ? { pinned: true } : {})
          })
        }
      }

      if (aborted || generation !== rendererGeneration || generation !== pageGeneration) {
        ssisProblems.length = 0
        for (const ws of preparedWorkspaces) {
          ssisStudioSession.discardPreparedHandle(ws.handle.id)
        }
      } else if (preparedWorkspaces.length > 0) {
        for (const ws of preparedWorkspaces) {
          pendingSsisSessionRestores.set(ws.token, { handle: ws.handle, batchEpoch, batchUserOpenEpoch })
          if (pendingSsisSessionRestores.size > 64) {
            const oldestKey = pendingSsisSessionRestores.keys().next().value
            if (oldestKey !== undefined) {
              const evicted = pendingSsisSessionRestores.get(oldestKey)
              pendingSsisSessionRestores.delete(oldestKey)
              if (evicted) ssisStudioSession.discardPreparedHandle(evicted.handle.id)
            }
          }
        }
        ssisWorkspaces = preparedWorkspaces.map(({ token, name, kind }) => ({ token, name, kind }))
        ssisRestoreToken = ssisWorkspaces[0]?.token
        ssisRestoreName = ssisWorkspaces[0]?.name
        if (record.ssisActiveWorkspaceIndex !== undefined) {
          ssisActiveWorkspaceIndex = wsIndexMap.get(record.ssisActiveWorkspaceIndex) ?? 0
        }
        if (validatedDocs.length > 0) {
          ssisDocuments = validatedDocs
          if (record.ssisActiveIndex !== undefined) {
            ssisActiveIndex = docIndexMap.get(record.ssisActiveIndex) ?? -1
          }
          if (record.ssisGroups) {
            ssisGroups = remapEditorGroups(record.ssisGroups, index => docIndexMap.get(index))
          }
        }
      }
    }
    return {
      documents,
      activeIndex,
      ...groups ? { groups } : {},
      ...record?.workspace ? { workspace: record.workspace } : {},
      ...record?.activeWorkspace ? { activeWorkspace: record.activeWorkspace } : {},
      ...ssisRestoreToken ? { ssisRestoreToken } : {},
      ...ssisRestoreName ? { ssisRestoreName } : {},
      ...ssisWorkspaces?.length ? { ssisWorkspaces } : {},
      ...ssisActiveWorkspaceIndex !== undefined ? { ssisActiveWorkspaceIndex } : {},
      ...ssisDocuments?.length ? { ssisDocuments } : {},
      ...ssisActiveIndex !== undefined ? { ssisActiveIndex } : {},
      ...ssisGroups ? { ssisGroups } : {},
      ...ssisProblems.length ? { ssisProblems } : {},
      problems,
      restoreGeneration: generation
    }
  })
  handle('varia:session-restored', value => {
    const generation = z.int().parse(value)
    if (generation !== pageGeneration || generation !== rendererGeneration) return
    if (sessionCheckpoint?.generation !== generation) return
    if (sessionCheckpoint.kind === 'disk') openSession.restored()
    sessionCheckpoint = undefined
  })
  handle('varia:session-settle-document', value => {
    const { recoveryId, fileId, query } = z.object({
      recoveryId: recoveryTakeSchema.shape.id, fileId: z.uuid().optional(), query: sessionQueryBindingSchema.optional()
    }).strict().parse(value)
    if (pageGeneration !== rendererGeneration || !recovery.reserved(recoveryId, pageGeneration)) return
    return openSession.settleDocument(recoveryId, fileId ? files.get(fileId) : undefined, query)
  })
  // A tab's BigQuery job records go when no tab will re-attach to them: it closed, or its job was left running or cancelled.
  handle('varia:job-records-drop', value => { jobRecords.drop(jobKeySchema.parse(value)) })
  // A quit keeps these tabs: their records stay until it ends, and bigquery.endIdleSessions leaves their open sessions.
  // session.cancelRestoredJobs: the tabs' running jobs from their records, cancelled through their saved profiles.
  handle('varia:jobs-cancel-restored', async value => {
    const keys = z.array(jobKeySchema).min(1).max(jobLimits.keys).parse(value)
    await jobRecords.load().catch(() => {})
    // Only the records read now go: a job the tab starts while the cancel waits for DONE keeps its record.
    const records = jobRecords.forKeys(keys)
    const cancel = await cancelRecordedJobs(records.filter(record => record.state === 'running' && !record.auxiliary))
    jobRecords.dropJobs(records.map(record => record.jobId))
    return cancel
  })
  // After a restore: running jobs no open tab will re-attach to are asked about once (a decision, so main's box).
  handle('varia:jobs-without-tab', async value => {
    const { keys, liveProjects } = jobsWithoutTabRequestSchema.parse(value)
    // Only jobs from before this review: one a tab started meanwhile has a tab the page's list did not have yet.
    const asked = Date.now(), generation = rendererGeneration
    // Records unread decide nothing: a Keep dropped from memory alone would come back with the file at the next write.
    if (!(await jobRecords.load().then(() => true, () => false))) return null
    // Nothing to ask without a running job no open tab names: the recovery copies are not read for nothing.
    if (!jobRecords.withoutTab(keys).some(record => record.state === 'running' && !record.auxiliary && record.createdAt < asked)) return null
    // A query AutoRecover kept (offered, or left for a later start) may still reopen and re-attach: its jobs are not asked about.
    const kept = await recovery.jobKeys().catch(() => undefined)
    if (!kept) return null
    // A page replaced meanwhile asks again itself, with its own tabs.
    if (generation !== rendererGeneration) return null
    const orphans = jobRecords.withoutTab([...keys, ...kept]).filter(record => record.createdAt < asked)
    // A finished job without a tab has nothing to decide: its result table expires by itself.
    jobRecords.dropJobs(orphans.filter(record => record.state !== 'running' || record.auxiliary).map(record => record.jobId))
    const running = orphans.filter(record => record.state === 'running' && !record.auxiliary)
    if (!running.length) return null
    const shown = running.slice(0, 10).map(record => `• ${record.jobId} (started ${agoText(Date.now() - record.createdAt)})`)
    if (running.length > shown.length) shown.push(`… and ${running.length - shown.length} more`)
    const one = running.length === 1
    // Show in Job History opens a project the page is connected to, or connects the saved connection that started its jobs;
    // with neither for any project it is not offered, and the box says why.
    const profiles = await (bigQueryStore ? bigQueryStore.peek().then(store => new Map(store.library.profiles.map(profile => [profile.id, profile.options.project] as const))) : Promise.resolve(new Map<string, string>())).catch(() => null)
    const show = jobsByProject(running, profiles, new Set(liveProjects))
    const showable = show.some(item => !item.unavailable)
    const keepText = `Keep leaves ${one ? 'it' : 'them'} running; Job History lists ${one ? 'it' : 'them'}, and a kept job's session, with its temporary tables billed as storage, ends 24 hours after the job finishes.`
    const showText = showable ? `Show in Job History lists ${one ? 'it' : 'them'} in Job History, where Re-attach opens ${one ? 'it' : 'each'} in a new tab. ` : ''
    const noShow = showable ? '' : `\n\nShow in Job History is not offered: ${profiles === null ? 'Varia could not read the saved connections' : `the saved connection that started ${one ? 'this job' : 'these jobs'} was removed`}. Connect to ${one ? 'its' : 'their'} project to see ${one ? 'it' : 'them'} in Job History.`
    const buttons = showable ? [one ? 'Cancel Job' : 'Cancel Jobs', 'Show in Job History', 'Keep'] : [one ? 'Cancel Job' : 'Cancel Jobs', 'Keep']
    const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, {
      type: 'question', title: 'BigQuery jobs without a tab', message: one ? '1 BigQuery job from the last session has no tab.' : `${running.length} BigQuery jobs from the last session have no tab.`,
      detail: `${shown.join('\n')}\n\nCancel Jobs stops ${one ? 'it' : 'them'} in BigQuery. ${showText}${keepText}${noShow}`,
      buttons, defaultId: buttons.length - 1, cancelId: buttons.length - 1, noLink: true, signal
    }), { response: -1, checkboxChecked: false }, true)
    // A box a reload, crash or close took away decided nothing: the records stay for the next page's review.
    if (response < 0) return null
    const jobIds = running.map(record => record.jobId)
    // Show in Job History hands the jobs (by project, each with the saved connection that opens it) to Job History; their
    // records go as Keep's do, since the jobs are the user's to find there now.
    if (showable && response === 1) { jobRecords.dropJobs(jobIds); return { answer: 'show' as const, jobIds, show } }
    if (response !== 0) { jobRecords.dropJobs(jobIds); return { answer: 'keep' as const, jobIds } }
    const cancel = await cancelRecordedJobs(running)
    // What could not be cancelled stays in BigQuery's job history; no tab will ask about it again.
    jobRecords.dropJobs(jobIds)
    return { answer: 'cancel' as const, jobIds, cancel }
  })
  handle('varia:quit-keep-jobs', value => {
    const keys = z.array(jobKeySchema).max(jobLimits.keys).parse(value)
    quitKeepJobKeys = keys
    jobRecords.holdDrops(keys)
  })
  handle('varia:recent-files', () => recentFiles())
  handle('varia:recent-files-open', value => openRecent(z.uuid().parse(value)))
  handle('varia:recent-files-clear', () => recent.clear())
  handle('varia:files-release', value => { files.release(z.uuid().parse(value)) })
  handle('varia:files-reveal', value => { shell.showItemInFolder(files.get(z.uuid().parse(value)).path) })
  // Write only (the page's one path to clipboard contents is the Paste role, gated above); the length is bounded like
  // a full results grid copy.
  handle('varia:clipboard-write', value => { const text = z.string().max(maxClipboardText).parse(value); jobs.supersedeCopy(); return clipboard.writeText(text) })
  // Raises one of the page's own popouts. Only an explicitly requested editor window can take activation.
  handle('varia:popout-raise', value => {
    if (typeof value !== 'string') {
      const { activateEditor } = z.object({ activateEditor: z.string().regex(editorPopoutWindowName) }).strict().parse(value)
      popouts.activateEditor(activateEditor)
      return
    }
    const name = z.string().refine(anyPopoutWindowName, 'Invalid popout window name.').parse(value)
    const previous = activeWindow()?.window ?? mainWindow
    popouts.raise(name, () => { if (previous && !previous.isDestroyed() && !previous.isFocused()) previous.focus() })
  })
  // Restores and activates the main window for a query prompt notice's Show; takes no argument.
  handle('varia:main-raise', () => {
    const window = mainWindow
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    if (!window.isVisible()) window.show()
    window.focus()
  })
  // Programmatically closes one of the page's own popouts (panel or query editor), bypassing holdClose during close prompts.
  handle('varia:popout-close', value => {
    const name = z.string().refine(anyPopoutWindowName, 'Invalid popout window name.').parse(value)
    popouts.closeByName(name)
  })
  // Toggles maximize/restore on one of the page's own maximizable dialog windows (`varia-dialog-<kind>-<uuid>`).
  handle('varia:dialog-toggle-maximize', value => {
    const name = z.string().refine(text => dialogWindowName.test(text), 'Invalid dialog window name.').parse(value)
    return popouts.toggleDialogMaximize(name) ?? { maximized: false }
  })
  // Read-only geometry of visible Varia windows in top-to-bottom MRU z-order, plus Wayland/mixed-DPI metadata for cross-window drag & drop.
  handle('varia:window-rects', () => {
    const displays = screen.getAllDisplays()
    const mixedDpi = displays.length > 1 && new Set(displays.map(display => display.scaleFactor)).size > 1
    const wayland = onWayland(process.platform, { ozonePlatform: app.commandLine.getSwitchValue('ozone-platform'), ozonePlatformHint: app.commandLine.getSwitchValue('ozone-platform-hint') }, process.env)
    let cursor: { x: number; y: number } | undefined
    if (!wayland) {
      try { const pt = screen.getCursorScreenPoint(); cursor = { x: pt.x, y: pt.y } } catch {}
    }
    return {
      windows: popouts.windowRects(
        mainWindow && !mainWindow.isDestroyed() ? { window: mainWindow, zSeq: mainZSeq } : undefined,
        { includeHidden: testSeams }
      ),
      wayland,
      mixedDpi,
      ...cursor ? { cursor } : {}
    }
  })
  handle('varia:confirm-close', async value => {
    const name = z.string().min(1).max(512).parse(value)
    const response = await pageDialog((window, signal) => dialog.showMessageBox(window, { type: 'question', title: 'Unsaved query', message: `Save changes to ${name}?`, buttons: ['Save', "Don't Save", 'Cancel'], defaultId: 0, cancelId: 2, noLink: true, signal }), { response: 2, checkboxChecked: false }, true)
    return (['save', 'discard', 'cancel'] as const)[response.response]
  })
  // Open transactions and running queries in sessions about to end. Main writes the prompt from validated facts, and a page
  // that reloads or crashes while it is open gets Cancel (its sessions ended with it), so a dead page cannot hold it open.
  handle('varia:confirm-sessions', async value => {
    const request = sessionPromptRequestSchema.parse(value)
    // BigQuery jobs (docs/bigquery.md, The prompt): a remembered choice answers a box that would ask only about them.
    const values = (await settings.load().catch(() => ({ values: settings.current() }))).values, closeRunningJob = values['queryExecution.bigQuery.closeRunningJob']
    const remembered = rememberedJobAnswer(request, closeRunningJob)
    if (remembered) return remembered
    const prompt = sessionPrompt(request, closeRunningJob, values['queryExecution.bigQuery.showCost'] !== 'bytes')
    if (!prompt) return 'proceed'
    const { response, checkboxChecked } = await pageDialog((window, signal) => dialog.showMessageBox(window, { type: 'warning', title: prompt.title, message: prompt.message, detail: prompt.detail, buttons: prompt.buttons.map(button => button.label), defaultId: prompt.defaultId, cancelId: prompt.cancelId, noLink: true, signal,
      ...prompt.checkbox ? { checkboxLabel: prompt.checkbox.label, checkboxChecked: prompt.checkbox.checked } : {} }), { response: prompt.cancelId, checkboxChecked: false }, true)
    const { answer, remember } = jobPromptAnswer(prompt, response, checkboxChecked)
    if (remember) await settings.update({ 'queryExecution.bigQuery.closeRunningJob': remember }).catch(() => {})
    return answer
  })
  // Close Results while a BigQuery job runs: the same three choices and remembered setting, but the tab's session stays.
  handle('varia:confirm-running-job', async value => {
    const request = runningJobRequestSchema.parse(value)
    const values = (await settings.load().catch(() => ({ values: settings.current() }))).values, closeRunningJob = values['queryExecution.bigQuery.closeRunningJob']
    if (closeRunningJob !== 'ask') return closeRunningJob === 'cancel' ? 'proceed' : 'leave'
    const prompt = runningJobPrompt(request, values['queryExecution.bigQuery.showCost'] !== 'bytes')
    const { response, checkboxChecked } = await pageDialog((window, signal) => dialog.showMessageBox(window, { type: 'warning', title: prompt.title, message: prompt.message, detail: prompt.detail, buttons: prompt.buttons.map(button => button.label), defaultId: prompt.defaultId, cancelId: prompt.cancelId, noLink: true, signal,
      checkboxLabel: prompt.checkbox!.label, checkboxChecked: false }), { response: prompt.cancelId, checkboxChecked: false }, true)
    const { answer, remember } = jobPromptAnswer(prompt, response, checkboxChecked)
    if (remember) await settings.update({ 'queryExecution.bigQuery.closeRunningJob': remember }).catch(() => {})
    return answer
  })
  // An object action's confirmation (Rename Database's Open Connections, Disable Login): main writes the box from the
  // catalogue and validated facts; a page that reloads or crashes while it is open gets the prompt's cancel answer.
  handle('varia:confirm-action', async value => {
    const box = confirmActionBox(value)
    const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, actionMessageBox(box, signal)), { response: box.cancelId, checkboxChecked: false }, true)
    return actionPromptAnswer(box, response)
  })
  // The page's long runs, which the reload prompt names. A reload or crash resets them (resetRendererState).
  handle('varia:long-runs', value => { longRuns = parseLongRuns(value) })
  // Database Properties' Open Connections prompt; a page that reloads or crashes while it is open gets No.
  handle('varia:confirm-open-connections', async value => {
    confirmOpenConnectionsSchema.parse(value)
    const { response } = await pageDialog((window, signal) => dialog.showMessageBox(window, openConnectionsBox(signal)), { response: 1, checkboxChecked: false }, true)
    return openConnectionsAnswer(response)
  })
  // The page has handled every unsaved query. On macOS a window close leaves the app running, as macOS apps do.
  ipcMain.handle('varia:close-window', async event => {
    if (!trusted(event)) return
    const generation = pageGeneration
    connectionSession.assertCurrent(generation)
    closeApproved = true
    // Clear any unkept session and re-verify close eligibility before discarding AutoRecover copies, so an aborted
    // close (failed session clear or concurrent pin/page change) never loses AutoRecover files.
    try {
      if (!connectionSession.holds(generation)) {
        // This page's own file without a current capture holds pins main no longer has: the close waits until it is gone.
        if (openSession.keptBy(generation)) await openSession.clear()
        else await openSession.clear().catch(() => {})
      }
      connectionSession.assertCurrent(generation)
      if (generation !== pageGeneration || generation !== rendererGeneration) throw new Error('The workbench changed while closing.')
      await recovery.discardOwned(generation).catch(() => {})
      if (generation !== pageGeneration || generation !== rendererGeneration) throw new Error('The workbench changed while closing.')
      if (closeAction(process.platform, closeIntent) === 'closeWindow') mainWindow?.close()
      else app.quit()
    } catch (error) { closeApproved = false; throw error }
  })
  buildMenu()
  windowTracker = new WindowStateTracker({ platform: process.platform, canPosition: canPositionWindow(), save: state => windowStates.save(state) }, await windowStateRead)
  createWindow()
  started = true
  // The full catalogue only feeds the menu, so it loads after the window is on its way.
  void appearance.scan()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
}).catch(error => { dialog.showErrorBox('Varia startup failed', error instanceof Error ? error.message : 'Unknown error'); app.quit() })

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('before-quit', event => {
  if (!closeApproved && mainWindow && !mainWindow.isDestroyed()) {
    if (rendererCanConfirm(mainWindow)) { event.preventDefault(); requestClose('quit'); return }
    if (rendererUnresponsive) { event.preventDefault(); confirmUnresponsiveClose(mainWindow, true); return }
  }
  quitting = true
})
// A window can still cancel the quit (e.g. 'Wait' for a hung workbench), so the backend stops only once quitting is
// certain. Electron exits as soon as will-quit returns, so the exit waits for the bounded stop (stdin end, 2 s, then
// kill): a backend that cannot act on EOF would otherwise outlive the app, holding its sessions and their locks.
app.on('will-quit', event => {
  if (quitShutdown) { event.preventDefault(); return }
  ssisExecution?.scrubDataViewers()
  ssisDiff?.reset()
  ssisDeployCoordinator?.clear()
  ssisScriptEditorHost?.reset()
  ssisStudioSession?.dispose()
  // Stop Varia.SsisHost, Varia.Ssis.Runner, Varia.Ssis.ScriptLangHost and any active ScriptBuildRunner child trees unconditionally (even when backendStopped || !backend) before Varia.Updater swaps files.
  quitShutdown = runWillQuitShutdown({
    stopBackend: !backendStopped && backend ? () => backend.stop().then(() => jobRecords.flush()) : undefined,
    stopSsisHost: !ssisHostStopped && ssisHost ? () => ssisHost!.stop() : undefined,
    stopSsisRunner: !ssisRunnerStopped && ssisRunner ? () => ssisRunner!.stop() : undefined,
    stopScriptLang: !scriptLangStopped && scriptLang ? () => scriptLang!.stop() : undefined,
    stopScriptBuilds: !scriptBuildsStopped && (ssisScriptBuildRunner || gitDiffRunner)
      ? () => Promise.allSettled([ssisScriptBuildRunner?.killAll(true), gitDiffRunner?.killAll()]).then(() => {})
      : undefined,
    stopRemoteHosts: !remoteHostsStopped && (ssisRemoteHostRegistry || ssisExecutionRouterRef || ssisRemoteWinFormsClient)
      ? () => {
        const providers = ssisExecutionRouterRef?.listProviders() ?? []
        return shutdownRemoteSsisResources({
          hybridProviders: providers.filter((p): p is HybridExecutionCoordinator => p instanceof HybridExecutionCoordinator),
          remoteWinForms: ssisRemoteWinFormsClient,
          remoteProviders: providers.filter(p => p.kind === 'remoteWindows'),
          tunnels: ssisRemoteHostRegistry?.tunnels
        })
      }
      : undefined,
    preventDefault: () => event.preventDefault(),
    releaseSingleInstanceLock: () => app.releaseSingleInstanceLock(),
    flushWindowTracker: () => Promise.allSettled([windowTracker.flush(), queryHistoryStoreRef?.dispose()]),
    markStopped: () => { backendStopped = true; ssisHostStopped = true; ssisRunnerStopped = true; scriptLangStopped = true; scriptBuildsStopped = true; remoteHostsStopped = true },
    installArmedUpdate,
    exit: code => app.exit(code)
  })
})

/** Main's record of a release that could not be staged or swapped in (update-staging.ts), in the profile. */
const stagingRecord = () => join(app.getPath('userData'), 'update-failed.json')

function requireUpdater(): Updater {
  if (!updater) throw new Error('Updates are not available yet.')
  return updater
}

/** Help › Check for Updates, and the automatic checks once settings have loaded (they may be off). */
function startUpdater(settingsLoaded: Promise<unknown>): void {
  const userData = app.getPath('userData')
  const target = updateTarget = testUpdateFeed ? testUpdateTarget(process.env.VARIA_TEST_UPDATE_KIND, userData)
    : installTargetFor({ packaged: app.isPackaged, platform: process.platform, execPath: process.execPath, env: process.env, userData })
  // Its own in-memory session: the system proxy and certificate store, no cookies or cache, and none of the page's rules.
  const network = session.fromPartition('varia-updates', { cache: false })
  network.setUserAgent(`Varia-SQL-Manager/${app.getVersion()} (${process.platform}; ${process.arch})`)
  // Options › Environment › Network's route for update checks; a check waits for the latest one to be set.
  let proxyKey = '', proxySet: Promise<unknown> = Promise.resolve()
  const applyProxy = () => {
    const config = updaterProxyConfig(settings.current()), key = JSON.stringify(config)
    if (key === proxyKey) return
    proxyKey = key
    proxySet = proxySet.then(() => network.setProxy(config)).then(() => network.closeAllConnections()).catch(() => {})
  }
  applyProxy()
  void settingsLoaded.then(applyProxy, () => {})
  // A read that succeeds after a failed first one is a load, not a change.
  settings.onDidLoad(applyProxy)
  settings.onDidChange(applyProxy)
  const feed = testUpdateFeed
  const secureOnly = !feed
  const requestGuard = createUpdateRequestGuard(secureOnly)
  network.webRequest.onBeforeRequest((details, callback) => {
    callback(requestGuard.beforeRequest(details.url, details.id))
  })
  const rawFirstCheckMs = feed ? process.env.VARIA_TEST_UPDATE_FIRST_CHECK_MS?.trim() : undefined
  const testFirstCheckMs = rawFirstCheckMs && /^\d+$/.test(rawFirstCheckMs) ? Number(rawFirstCheckMs) : NaN
  const firstCheckMs = Number.isInteger(testFirstCheckMs) && testFirstCheckMs >= 0 && testFirstCheckMs <= updateLimits.firstCheckMs ? testFirstCheckMs : undefined
  updater = new Updater({
    currentVersion: app.getVersion(), kind: target.kind, arch: process.arch, enabled: app.isPackaged || !!feed,
    feedUrl: feed ? new URL(updateManifestName, feed).href : updateFeedUrl,
    assetUrl: feed ? (version, name) => new URL(`download/v${encodeURIComponent(version)}/${encodeURIComponent(name)}`, feed).href : assetUrl,
    fetch: async (url, init) => {
      await proxySet
      const attempt = requestGuard.begin()
      try {
        return await network.fetch(url, { ...init, cache: 'no-store', redirect: 'follow' })
      } catch (error) {
        const blocked = attempt.consumeBlocked()
        if (blocked) throw new UpdateFailure('blocked', blocked)
        throw error
      } finally {
        attempt.end()
      }
    },
    secureOnly,
    ...(firstCheckMs !== undefined ? { firstCheckMs } : {}),
    downloadDir: target.downloadDir, privateDir: target.privateDir,
    ...(target.staging ? { staging: helperStaging(target.staging, { env: process.env, record: stagingRecord() }) } : {}),
    settings: () => ({ checkAutomatically: settings.current()['environment.updates.checkAutomatically'], downloadAutomatically: settings.current()['environment.updates.downloadAutomatically'] }),
    publish: state => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('varia:updates-changed', state) }
  })
  if (!feed) void removeReplaced(target.kind, process.env)
  void settingsLoaded.catch(() => {}).finally(() => updater?.start())
}

/** At exit, after the backend stopped: the update Restart to Update armed. A failure says where to get it instead. */
async function installArmedUpdate(): Promise<void> {
  const armed = updater?.takeArmed(), kind: InstallKind | undefined = updateTarget?.kind
  updater?.dispose()
  if (!armed || !kind) return
  try {
    if (testUpdateFeed) await writeFile(join(app.getPath('userData'), 'update-applied.json'), JSON.stringify({ kind, version: armed.version, file: basename(armed.file), staged: armed.staged }))
    else if (armed.staged && updateTarget?.staging) {
      // The swap could not be started: Restart to Update still restarts, into this version, which reports the failure
      // and installs the release with the installer instead (applyStaged left the record).
      try { await applyStaged(updateTarget.staging, { version: armed.version, currentVersion: app.getVersion(), pid: process.pid, sha512: armed.sha512 }, { env: relaunchEnv(process.env), record: stagingRecord() }) }
      catch { app.relaunch() }
    }
    else await applyUpdate(kind, armed.file, armed.version, { env: process.env, currentVersion: app.getVersion() })
  } catch {
    dialog.showErrorBox('Varia SQL Manager update', `${updateErrors.install.message} ${updateErrors.install.hint}\n\n${releasesPageUrl}`)
  }
}
