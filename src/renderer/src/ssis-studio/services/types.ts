import {
  emptyPluginsSnapshot,
  type SsisPluginsSnapshot
} from '../../../../shared/ssis-studio/plugins'
import type {
  SsisRemoteExtInspectInput,
  SsisRemoteExtensionInspectResponse,
  SsisRemoteHostsSnapshot
} from '../../../../shared/ssis-studio/remote-hosts'
import type { ApiResult, ErrorDetails, SsisStudioApi, VariaApi } from '../../../../shared/contracts'
import type {
  SsisProjectSummary,
  SsisRecentView,
  SsisVaultListResult,
  SsisWorkspaceSnapshot
} from '../../../../shared/ssis-studio/contracts'
import type {
  SsisConnectionManagerView,
  SsisConnectionScope,
  SsisDeleteConnectionManagerInput,
  SsisTestConnectionResult
} from '../../../../shared/ssis-studio/connections'
import type { SsisWinFormsActiveSession } from '../../../../shared/ssis-studio/winforms'
import type { SsisExtensionsCatalogResult } from '../../../../shared/ssis-studio/extensions'
import type { SsisDiagnosticItem } from '../../../../shared/ssis-studio/diagnostics'
import type {
  SsisDataViewerAttachSpec,
  SsisExecutionLogEntry,
  SsisExecutionScope,
  SsisExecutionStatus,
  SsisNodeExecutionStatus,
  SsisPathRowCountUpdate
} from '../../../../shared/ssis-studio/execution'
import type { SsisHostTargetBand } from '../../../../shared/ssis-host/methods'
import type {
  ScriptLangDiagnosticItem,
  SsisScriptEditorSession,
  SsisScriptTierABuildOutcome
} from '../../../../shared/ssis-studio/script-lang'
import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import type {
  SsisSearchCategory,
  SsisSearchJumpTarget,
  SsisSolutionSearchMatch,
  SsisSolutionSearchResult,
  SsisSymbolKind
} from '../../../../shared/ssis-studio/search'
import type { SsisEnvMatrixLoadView } from '../../../../shared/ssis-studio/env-matrix'
import type {
  SsisBlueprintCheckUpdatesInput,
  SsisBlueprintDeleteInput,
  SsisBlueprintSummaryView
} from '../../../../shared/ssis-studio/blueprints'
import type { SsisDiffMode } from '../../../../shared/ssis-studio/diff'
import type { SsisPerfSnapshot } from '../../../../shared/ssis-studio/perf'
import type {
  SsisExecutionTargetKind,
  SsisExecutionTargetsSnapshot,
  SsisPortabilityReport
} from '../../../../shared/ssis-studio/portability'
import type { Disposable, WorkbenchEvent } from '../../core/types'
import type { SsisDirtyDocument } from '../../services/files'
import type { WorkspaceService } from '../../services/workspace'
import type { SsisLiveDataViewerState } from '../DataViewerPanel'
import type { SsisProjectEnvPreview } from '../env-matrix-merge'
import type { RemoteWinFormsSessionView } from '../RemoteWinFormsModal'
import type { PackageChangeGuard } from './changed-files'
import type { PackageLinkLock } from './package-link-lock'

export interface SsisStudioContextState {
  readonly solutionOpen: boolean
  readonly trusted: boolean
  readonly hasDirty: boolean
}

export interface SsisConnectionEditorState {
  readonly mode: 'create' | 'edit'
  readonly projectId: string
  readonly initialScope?: SsisConnectionScope
  readonly initialPackageId?: string
  readonly connection?: SsisConnectionManagerView
}

export interface SsisOpenPackageRef {
  readonly id: string
  readonly name: string
  readonly projectId?: string
  readonly solutionId?: string
}

export interface SsisSolutionAppearanceTarget {
  readonly solutionId?: string
  readonly recentId?: string
  readonly name: string
  readonly displayLocation?: string
  readonly alias?: string
  readonly color?: string
  readonly favorite?: boolean
}

export interface SsisSolutionClosedEvent {
  readonly solutionId: string
  readonly projectIds: readonly string[]
  readonly packageIds: readonly string[]
  readonly remainingSolutions: number
}

export interface SsisPackageExecutionState {
  readonly runId: string
  readonly packageId: string
  readonly packageName: string
  readonly scope: SsisExecutionScope
  readonly status: SsisExecutionStatus
  readonly targetBand?: SsisHostTargetBand
  readonly targetKind?: SsisExecutionTargetKind
  /** When the runner said that the run started: zero on the engine's clock, which task times and `elapsedMs` count from. */
  readonly startedAtMs: number
  /** When the run was asked for here, before its runner started: the Run Bar's clock counts from it. */
  readonly requestedAtMs?: number
  /** Set by `started`: a run that is stopped before it has no time of its own. */
  readonly engineStarted?: boolean
  readonly finishedAtMs?: number
  /** The duration that the runner reports. */
  readonly elapsedMs?: number
  readonly ssisHostPid?: number
  readonly scriptProxyPid?: number
  readonly pauseMessage?: string
  readonly nodeStatuses: Readonly<Record<string, SsisNodeExecutionStatus>>
  readonly pathRowCounts: Readonly<Record<string, SsisPathRowCountUpdate>>
  readonly logs: readonly SsisExecutionLogEntry[]
  readonly errorCount: number
  readonly warningCount: number
  readonly droppedCount: number
  /** Older lines left out of `logs` to keep it within its limit. */
  readonly trimmedCount?: number
  readonly summary?: string
}

/**
 * The Run Bar's clock for a run. It counts from the request, so launching the runner is in it, and its last figure is no
 * less than the clock showed. `engineMs` is what the runner reports, as in the Timeline; a run that never started has none.
 */
export function runBarClock(exec: Pick<SsisPackageExecutionState, 'startedAtMs' | 'requestedAtMs' | 'finishedAtMs' | 'elapsedMs' | 'engineStarted'>): { readonly startedAtMs: number; readonly elapsedMs?: number; readonly engineMs?: number } {
  const startedAtMs = exec.requestedAtMs ?? exec.startedAtMs
  if (exec.elapsedMs === undefined) return { startedAtMs }
  const shown = exec.finishedAtMs === undefined ? 0 : exec.finishedAtMs - startedAtMs
  return { startedAtMs, elapsedMs: Math.max(exec.elapsedMs, shown), ...(exec.engineStarted ? { engineMs: exec.elapsedMs } : {}) }
}

/** Whether a package's latest run is still going, also while it starts or is paused. */
export const isExecutionActive = (exec: Pick<SsisPackageExecutionState, 'status'> | undefined): boolean =>
  exec?.status === 'running' || exec?.status === 'paused' || exec?.status === 'starting'

export interface SsisPackageDiagnosticsState {
  readonly buildFailure?: { readonly items: readonly SsisDiagnosticItem[]; readonly timestamp: string; readonly outputCleared?: boolean }
  readonly packageId: string
  readonly linterDiagnostics: readonly SsisDiagnosticItem[]
  readonly validationDiagnostics: readonly SsisDiagnosticItem[]
  readonly linting: boolean
  readonly validating: boolean
  readonly lintError?: string
  readonly lintConfigLoaded: boolean
  readonly lintTruncated: boolean
  readonly validationTruncated: boolean
  readonly validationStatus: 'idle' | 'succeeded' | 'failed' | 'cancelled' | 'unsupported'
  readonly validationMode?: 'package' | 'project'
  readonly validationElapsedMs?: number
  readonly validationSummary?: string
  readonly validationStale?: boolean
  readonly lintRanAt?: string
  readonly validateRanAt?: string
}

export interface SsisPackagePortabilityState {
  readonly packageId: string
  readonly targetId?: string
  readonly report: SsisPortabilityReport | null
  readonly loading: boolean
  readonly error?: string
}

export interface SsisSkippedProject {
  readonly id: string
  readonly name: string
}

export interface SsisStudioSnapshot {
  /** Active open solution snapshot (or `emptySsisWorkspace` when 0 solutions are open). */
  readonly workspace: SsisWorkspaceSnapshot
  /** All currently open SSIS solutions/projects/standalone packages in open order. */
  readonly workspaces: readonly SsisWorkspaceSnapshot[]
  /** Active solution handle ID in `workspaces`, or `null` when none are open. */
  readonly activeSolutionId: string | null
  readonly recent: readonly SsisRecentView[]
  readonly vault: SsisVaultListResult
  readonly busy: boolean
  /** Display name of the SSIS workspace currently being restored via Hot Exit, or null when idle. */
  readonly restoringWorkspaceName: string | null
  readonly error: string
  readonly notice: string
  readonly filter: string
  readonly selectedNodeKey: string | null
  readonly nodeActivationSeq: number
  /** Rises when the selected node's document is to open, not only its properties. */
  readonly nodeOpenSeq: number
  readonly packageActivationSeq: number
  readonly unlockModalProjectId: string | null
  readonly vaultModalOpen: boolean
  readonly remoteHostsModalOpen: boolean
  readonly remoteHosts: SsisRemoteHostsSnapshot
  readonly pluginsModalOpen: boolean
  readonly pluginsSolutionId: string | null
  readonly plugins: SsisPluginsSnapshot
  readonly solutionAppearanceModal: SsisSolutionAppearanceTarget | null
  readonly remoteExtensionEditor: {
    readonly input: SsisRemoteExtInspectInput
    readonly data: SsisRemoteExtensionInspectResponse
  } | null
  readonly remoteWinFormsSession: RemoteWinFormsSessionView | null
  readonly newProjectModalOpen: boolean
  readonly newProjectMode: 'newSolution' | 'addToSolution'
  readonly newProjectSolutionId: string | null
  readonly packageNameModal: {
    readonly mode: 'create' | 'rename'
    readonly projectId: string
    readonly packageId?: string
    readonly initialName: string
  } | null
  readonly deleteConfirmModal: (
    | { readonly kind: 'package'; readonly projectId: string; readonly packageId: string; readonly name: string }
    | { readonly kind: 'connection'; readonly input: SsisDeleteConnectionManagerInput; readonly name: string }
    | { readonly kind: 'blueprint'; readonly input: SsisBlueprintDeleteInput; readonly name: string }
  ) | null
  readonly folderToggleRequest: { readonly seq: number; readonly key: string } | null
  readonly openVariablesRequest: { readonly seq: number; readonly projectId?: string; readonly packageId: string; readonly packageName: string; /** Namespace::Name of the variable to show. */ readonly variable?: string } | null
  readonly dirtyDocuments: readonly SsisDirtyDocument[]
  readonly activeTab: 'overview' | 'connections'
  readonly connectionsTabSeq: number
  readonly connectionsByProject: Readonly<Record<string, readonly SsisConnectionManagerView[]>>
  readonly connectionsLoading: boolean
  readonly testResults: Readonly<Record<string, SsisTestConnectionResult>>
  readonly testingConnectionIds: readonly string[]
  readonly connectionEditor: SsisConnectionEditorState | null
  readonly openPackages: readonly SsisOpenPackageRef[]
  readonly activePackageId: string | null
  readonly activePanelId: string | null
  readonly activeScriptSession: SsisScriptEditorSession | null
  readonly activeScriptDiagnostics: readonly ScriptLangDiagnosticItem[]
  readonly activeScriptBuildOutcome: SsisScriptTierABuildOutcome | null
  /** Solutions just opened whose shared scripts and blueprints are still being listed: their tree waits, so it appears whole. */
  readonly librariesLoading: readonly string[]
  /** Active solution's shared scripts (kept for backward-compatible callers). */
  readonly sharedScripts: readonly SsisSharedScriptIndexEntry[]
  /** Per-solution shared scripts keyed by `solutionId`. */
  readonly sharedScriptsBySolution: Readonly<Record<string, readonly SsisSharedScriptIndexEntry[]>>
  /** Active solution's blueprints (kept for backward-compatible callers). */
  readonly blueprints: readonly SsisBlueprintSummaryView[]
  /** Per-solution blueprints keyed by `solutionId`. */
  readonly blueprintsBySolution: Readonly<Record<string, readonly SsisBlueprintSummaryView[]>>
  readonly blueprintUpdateModalOpen: boolean
  readonly blueprintUpdateFilter: SsisBlueprintCheckUpdatesInput | null
  readonly packageReloadSeqByPackage: Readonly<Record<string, number>>
  readonly winFormsSession: SsisWinFormsActiveSession | null
  readonly winFormsSessions?: readonly SsisWinFormsActiveSession[]
  readonly executionsByPackage: Readonly<Record<string, SsisPackageExecutionState>>
  readonly perfByPackage: Readonly<Record<string, SsisPerfSnapshot>>
  readonly heatMapEnabledByPackage: Readonly<Record<string, boolean>>
  readonly attachedViewersByPackage: Readonly<Record<string, readonly SsisDataViewerAttachSpec[]>>
  readonly liveViewersByPackage: Readonly<Record<string, Readonly<Record<string, SsisLiveDataViewerState>>>>
  readonly diagnosticsByPackage: Readonly<Record<string, SsisPackageDiagnosticsState>>
  readonly executionTargets: SsisExecutionTargetsSnapshot | null
  readonly portabilityByPackage: Readonly<Record<string, SsisPackagePortabilityState>>
  readonly deployModalOpen: boolean
  readonly deployModalProjectId: string | null
  readonly importModalOpen: boolean
  readonly extensions: SsisExtensionsCatalogResult | null
  readonly extensionsLoading: boolean
  readonly extensionsError: string
  readonly extensionsTargetKey: string | null
  readonly searchDockOpen: boolean
  readonly searchMode: 'search' | 'references'
  readonly searchQuery: string
  readonly searchCategories: readonly SsisSearchCategory[]
  /** `null` searches all open solutions; a solutionId scopes search to that solution. */
  readonly searchSolutionId: string | null
  readonly searchProjectId: string | null
  readonly searchCaseSensitive: boolean
  readonly searchWholeWord: boolean
  readonly searchUseRegex: boolean
  readonly searchSymbolKind: SsisSymbolKind
  readonly searchLoading: boolean
  readonly searchError: string
  readonly searchResult: SsisSolutionSearchResult | null
  /** The projects that were unloaded, so not searched, when the search behind `searchResult` started. */
  readonly searchUnloadedProjects: readonly SsisSkippedProject[]
  readonly searchExecutedQuery: string
  readonly searchExecutedMode: 'search' | 'references'
  readonly searchFocusToken: number
  readonly pendingNavigationTarget: {
    readonly seq: number
    readonly target: SsisSearchJumpTarget
    readonly match?: SsisSolutionSearchMatch
    readonly openEditor?: boolean
    readonly openTimeline?: boolean
  } | null
  readonly envMatrixByProject: Readonly<Record<string, SsisEnvMatrixLoadView & { readonly connectionId: string }>>
  readonly envPreviewColumnByProject: Readonly<Record<string, string>>
  readonly envPreviewByProject: Readonly<Record<string, SsisProjectEnvPreview>>
  readonly semanticDiffOpen: boolean
  readonly semanticDiffSeq: number
  readonly semanticDiffTarget: {
    readonly solutionId?: string
    readonly projectId?: string
    readonly packageId?: string
    readonly relativePath?: string
    readonly initialMode?: SsisDiffMode
  } | null
}

export type SsisStudioConfirmApi = Pick<VariaApi, 'confirmClose'> & {
  readonly confirmAction?: VariaApi['confirmAction']
  readonly ssisStudio?: SsisStudioApi
  readonly platform?: string
}

export interface RegisterDirtyDocumentOptions {
  /** Called when the user cancels a close confirmation for this dirty document (e.g. to focus its editor window). */
  readonly onCancel?: () => void
  /** Called when a close stops after Don't Save was answered for this dirty document, which therefore stays open. */
  readonly onStay?: () => void
  /** Called before the user is asked about this dirty document, to commit a field still being typed in. */
  readonly onPrepare?: () => void
  /** Called once Don't Save is answered for this dirty document, before the close is certain: stops what is being applied, and ends when that has. */
  readonly onLeave?: () => Promise<void>
}

export interface DirtyEntry {
  readonly doc: SsisDirtyDocument
  readonly onSave: () => Promise<boolean>
  readonly onCancel?: () => void
  readonly onStay?: () => void
  readonly onPrepare?: () => void
  readonly onLeave?: () => Promise<void>
}

export interface SsisServiceHost {
  readonly api: SsisStudioConfirmApi
  readonly workspace?: Pick<WorkspaceService, 'switchTo'> & { readonly ssisEnabled?: boolean }
  readonly events?: { emit(event: WorkbenchEvent): void }
  readonly dirtyMap: Map<string, DirtyEntry>
  isDisposed(): boolean
  getSnapshot(): SsisStudioSnapshot
  patch(update: Partial<SsisStudioSnapshot>): void
  runBusy<T>(action: () => Promise<T>): Promise<T | undefined>
  applyWorkspace(workspace: SsisWorkspaceSnapshot, options?: { readonly fromSessionRestore?: boolean; readonly preserveRestoreSeq?: boolean }): void
  bumpRestoreSeq(): void
  syncDirtyList(): void
  syncContextStore(solutionOpen?: boolean, trusted?: boolean, hasDirty?: boolean): void
  /** Tools › Options: whether files are compared with their disk version when the window gets focus and on Save. */
  detectExternalChanges(): boolean
  discardDirtyDocument(docId: string): void
  emitPackageReload(packageId: string): void
  /** Says that something other than their designers wrote these packages: open tabs read them again, and what Validate found in the earlier versions goes, open or not. */
  raisePackageReload(packageIds: readonly string[]): void
  /** Runs a native editor of a package, and applies what the user answered if another program had changed the file. */
  readonly nativeEditor: PackageChangeGuard['native']
  /** Which packages are locked, because a shared script is being linked in them. */
  readonly packageLinks: PackageLinkLock
  confirmDirty(scope?: string | ReadonlySet<string>, options?: { readonly commitDiscard?: boolean; readonly packageIds?: ReadonlySet<string> }): Promise<boolean>
  confirmDirtyDocs(docs: readonly SsisDirtyDocument[], options?: { readonly commitDiscard?: boolean }): Promise<boolean>
  confirmActiveExecutions(scope?: { readonly projectId?: string; readonly projectIds?: ReadonlySet<string>; readonly packageIds?: ReadonlySet<string> }): Promise<boolean>
  stopActiveExecutions(scope?: { readonly projectId?: string; readonly projectIds?: ReadonlySet<string>; readonly packageIds?: ReadonlySet<string> }): Promise<void>
  detachActiveDataViewers(packageId: string): void
  scrubDataViewers(packageId: string, viewerId?: string): void
  releaseLocalLongRun(runId: string): void
  indexPackageExecutablesMeta(packageId: string, loaded: { readonly executables: readonly import('../../../../shared/ssis-studio/graph').SsisExecutableDto[]; readonly dtsId?: string; readonly refId?: string; readonly packageName?: string }): void
  markValidationStale(packageId: string): void
  setBuildDiagnostics(packageId: string, items?: readonly SsisDiagnosticItem[]): void
  openPackage(pkg: SsisOpenPackageRef): void
  projectById(projectId: string): SsisProjectSummary | undefined
  solutionById(solutionId?: string): SsisWorkspaceSnapshot | undefined
  solutionForProject(projectId: string): SsisWorkspaceSnapshot | undefined
  solutionForPackage(packageId: string): SsisWorkspaceSnapshot | undefined
  activeProjectId(): string | undefined
  refreshConnections(projectId?: string): Promise<void>
  refreshSharedScripts(solutionId?: string): Promise<readonly SsisSharedScriptIndexEntry[]>
  refreshBlueprints(solutionId?: string): Promise<readonly SsisBlueprintSummaryView[]>
  refreshVault(): Promise<void>
  refreshSideLists(): Promise<void>
  refreshExecutionTargets(forceRefresh?: boolean): Promise<SsisExecutionTargetsSnapshot | null>
  cancelRequest(requestId: string): Promise<void>
  openImportModal(): void
  setStagedLaunchIspac(file: import('../../../../shared/ssis-studio/deploy').SsisPickedIspacFile | null): void
  takeStagedLaunchIspac(): import('../../../../shared/ssis-studio/deploy').SsisPickedIspacFile | null
  emitSolutionClosed(event: SsisSolutionClosedEvent): void
}

export function emptySsisWorkspace(platform: string = 'win32'): SsisWorkspaceSnapshot {
  return {
    kind: 'none',
    name: '',
    displayLocation: '',
    trusted: false,
    projects: [],
    vaultAvailable: false,
    hostState: { supported: platform === 'win32', status: platform === 'win32' ? 'standby' : 'unsupported' },
    workspaces: []
  }
}

export const emptyVault: SsisVaultListResult = { available: false, entries: [] }
export const emptyRemoteHosts: SsisRemoteHostsSnapshot = { hosts: [], secretStorageAvailable: true }

export const deactivatedSsisStudioPatch: Partial<SsisStudioSnapshot> = {
  dirtyDocuments: [], activePanelId: null, unlockModalProjectId: null, vaultModalOpen: false,
  remoteHostsModalOpen: false, pluginsModalOpen: false, pluginsSolutionId: null, solutionAppearanceModal: null,
  remoteExtensionEditor: null, remoteWinFormsSession: null, newProjectModalOpen: false, newProjectSolutionId: null,
  connectionEditor: null, deployModalOpen: false, deployModalProjectId: null, importModalOpen: false,
  blueprintUpdateModalOpen: false, blueprintUpdateFilter: null, searchDockOpen: false, searchLoading: false,
  semanticDiffOpen: false, semanticDiffTarget: null, activeScriptSession: null, activeScriptDiagnostics: [],
  activeScriptBuildOutcome: null, error: '', notice: ''
}

export function initialSsisStudioSnapshot(platform?: string): SsisStudioSnapshot {
  return {
    workspace: emptySsisWorkspace(platform),
    workspaces: [],
    activeSolutionId: null,
    recent: [],
    vault: emptyVault,
    busy: false,
    restoringWorkspaceName: null,
    error: '',
    notice: '',
    filter: '',
    selectedNodeKey: null,
    nodeActivationSeq: 0,
    nodeOpenSeq: 0,
    packageActivationSeq: 0,
    unlockModalProjectId: null,
    vaultModalOpen: false,
    remoteHostsModalOpen: false,
    remoteHosts: emptyRemoteHosts,
    pluginsModalOpen: false,
    pluginsSolutionId: null,
    plugins: emptyPluginsSnapshot,
    solutionAppearanceModal: null,
    remoteExtensionEditor: null,
    remoteWinFormsSession: null,
    newProjectModalOpen: false,
    newProjectMode: 'newSolution',
    newProjectSolutionId: null,
    packageNameModal: null,
    deleteConfirmModal: null,
    folderToggleRequest: null,
    openVariablesRequest: null,
    dirtyDocuments: [],
    activeTab: 'overview',
    connectionsTabSeq: 0,
    connectionsByProject: {},
    connectionsLoading: false,
    testResults: {},
    testingConnectionIds: [],
    connectionEditor: null,
    openPackages: [],
    activePackageId: null,
    activePanelId: null,
    activeScriptSession: null,
    activeScriptDiagnostics: [],
    activeScriptBuildOutcome: null,
    librariesLoading: [],
    sharedScripts: [],
    sharedScriptsBySolution: {},
    blueprints: [],
    blueprintsBySolution: {},
    blueprintUpdateModalOpen: false,
    blueprintUpdateFilter: null,
    packageReloadSeqByPackage: {},
    winFormsSession: null,
    winFormsSessions: [],
    executionsByPackage: {},
    perfByPackage: {},
    heatMapEnabledByPackage: {},
    attachedViewersByPackage: {},
    liveViewersByPackage: {},
    diagnosticsByPackage: {},
    executionTargets: null,
    portabilityByPackage: {},
    deployModalOpen: false,
    deployModalProjectId: null,
    importModalOpen: false,
    extensions: null,
    extensionsLoading: false,
    extensionsError: '',
    extensionsTargetKey: null,
    searchDockOpen: false,
    searchMode: 'search',
    searchQuery: '',
    searchCategories: [],
    searchSolutionId: null,
    searchProjectId: null,
    searchCaseSensitive: false,
    searchWholeWord: false,
    searchUseRegex: false,
    searchSymbolKind: 'auto',
    searchLoading: false,
    searchError: '',
    searchResult: null,
    searchUnloadedProjects: [],
    searchExecutedQuery: '',
    searchExecutedMode: 'search',
    searchFocusToken: 0,
    pendingNavigationTarget: null,
    envMatrixByProject: {},
    envPreviewColumnByProject: {},
    envPreviewByProject: {},
    semanticDiffOpen: false,
    semanticDiffSeq: 0,
    semanticDiffTarget: null
  }
}

export function unwrap<T>(result: ApiResult<T>): T {
  if (!result.ok) {
    const err = new Error(result.error) as Error & { code?: string; details?: ErrorDetails }
    if (result.code) err.code = result.code
    if (result.details) err.details = result.details
    throw err
  }
  return result.value
}

/** Yields until Chromium finishes painting the current frame so heavy startup I/O never blocks first paint. */
export function waitForNextPaint(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') {
    return Promise.resolve()
  }
  return new Promise(resolve => {
    requestAnimationFrame(() => {
      setTimeout(resolve, 0)
    })
  })
}

export type { Disposable }
