import {
  emptyPluginsSnapshot,
  type SsisPluginEntry,
  type SsisPluginsInstallInput,
  type SsisPluginsPinInput,
  type SsisPluginsProbeToolsInput,
  type SsisPluginsRemoveInput,
  type SsisPluginsSnapshot
} from '../../../shared/ssis-studio/plugins'
import type {
  SsisRemoteExtApplyInput,
  SsisRemoteExtInspectInput,
  SsisRemoteExtensionInspectResponse,
  SsisRemoteHostPairInput,
  SsisRemoteHostProfileView,
  SsisRemoteHostsSnapshot,
  SsisRemoteHostTestResult
} from '../../../shared/ssis-studio/remote-hosts'
import type { SsisRemoteWinFormsMode } from '../../../shared/ssis-studio/portability'
import type {
  SsisRemoteWinFormsClipboardInput,
  SsisRemoteWinFormsClipboardResult,
  SsisRemoteWinFormsInputCommand,
  SsisRemoteWinFormsInputResult,
  SsisRemoteWinFormsResizeInput,
  SsisRemoteWinFormsResizeResult
} from '../../../shared/ssis-studio/remote-winforms'
import { applyRemoteWinFormsEvent, type RemoteWinFormsSessionView } from './RemoteWinFormsModal'
import type { ApiResult, OpenSsisLaunchFile, SsisStudioApi, VariaApi } from '../../../shared/contracts'
import type {
  SsisCreatePackageInput,
  SsisCreateProjectInput,
  SsisDuplicatePackageInput,
  SsisPickedFolder,
  SsisProjectSummary,
  SsisRecentView,
  SsisRenamePackageInput,
  SsisSetSecretInput,
  SsisUnlockProjectInput,
  SsisUnlockProjectResult,
  SsisVaultListResult,
  SsisWorkspaceSnapshot
} from '../../../shared/ssis-studio/contracts'
import type {
  SsisEvaluateExpressionInput,
  SsisEvaluateExpressionResult,
  SsisPackageVariablesSnapshot,
  SsisProjectParamsSnapshot,
  SsisSavePackageVariablesInput,
  SsisSaveProjectParamsInput
} from '../../../shared/ssis-studio/expressions'
import type {
  SsisConnectionManagerView,
  SsisConnectionScope,
  SsisDeleteConnectionManagerInput,
  SsisMoveConnectionScopeInput,
  SsisOpenInSqlWorkbenchInput,
  SsisSaveConnectionManagerInput,
  SsisSqlWorkbenchBridgePlan,
  SsisTestConnectionInput,
  SsisTestConnectionResult
} from '../../../shared/ssis-studio/connections'
import type {
  SsisExecutableDto,
  SsisPackageGraphDto,
  SsisSavePackageGraphInput,
  SsisSavePackageGraphResult,
  SsisSavePackageLayoutInput,
  SsisSavePackageLayoutResult
} from '../../../shared/ssis-studio/graph'
import type {
  SsisOpenWinFormsInput,
  SsisWinFormsActiveSession,
  SsisWinFormsBringToFrontResult,
  SsisWinFormsForceCloseResult,
  SsisWinFormsOpenResult
} from '../../../shared/ssis-studio/winforms'
import type {
  SsisExtensionsCatalogResult,
  SsisListExtensionsInput
} from '../../../shared/ssis-studio/extensions'
import type {
  SsisDiagnosticItem,
  SsisLintPackageResult,
  SsisValidatePackageResult
} from '../../../shared/ssis-studio/diagnostics'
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
} from '../../../shared/ssis-studio/dataflow'
import type {
  SsisActiveExecutionSnapshot,
  SsisDataViewerAttachSpec,
  SsisDataViewerControlInput,
  SsisDataViewerControlResult,
  SsisDataViewerExportInput,
  SsisDataViewerExportResult,
  SsisExecutionEvent,
  SsisExecutionLogEntry,
  SsisExecutionScope,
  SsisExecutionSpan,
  SsisExecutionStatus,
  SsisNodeExecutionStatus,
  SsisNodePerfStat,
  SsisPathRowCountUpdate,
  SsisResumeExecutionResult,
  SsisStartExecutionInput,
  SsisStartExecutionResult,
  SsisStopExecutionResult
} from '../../../shared/ssis-studio/execution'
import { ssisDataViewerLimits, ssisExecutionLimits } from '../../../shared/ssis-studio/execution'
import type { SsisLiveDataViewerState } from './DataViewerPanel'
import type { SsisHostTargetBand } from '../../../shared/ssis-host/methods'
import type { LongRunService } from '../services/long-runs'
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
} from '../../../shared/ssis-studio/deploy'
import { getExpressionEditorHook, openExpressionEditor } from '../../../shared/ssis-studio/expression-hook'
import type {
  ScriptLangDiagnosticItem,
  SsisScriptCreateFileInput,
  SsisScriptCreateFileResult,
  SsisScriptEditorSession,
  SsisScriptListCSharpLibrariesInput,
  SsisScriptListCSharpLibrariesResult,
  SsisScriptOpenInput,
  SsisScriptTierABuildOutcome,
  SsisScriptUpdateManifestRefsInput,
  SsisScriptUpdateManifestRefsResult,
  SsisScriptVerifyNuGetInput,
  SsisScriptVerifyNuGetResult
} from '../../../shared/ssis-studio/script-lang'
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
  SsisSharedScriptIndexEntry
} from '../../../shared/ssis-studio/scripts'
import type {
  SsisFindReferencesInput,
  SsisSearchCategory,
  SsisSearchJumpTarget,
  SsisSolutionSearchInput,
  SsisSolutionSearchMatch,
  SsisSolutionSearchResult,
  SsisSymbolKind
} from '../../../shared/ssis-studio/search'
import type {
  SsisEnvApplySyncInput,
  SsisEnvApplySyncView,
  SsisEnvGenerateSyncScriptInput,
  SsisEnvGenerateSyncScriptView,
  SsisEnvMatrixLoadInput,
  SsisEnvMatrixLoadView
} from '../../../shared/ssis-studio/env-matrix'
import type { SsisProjectEnvPreview } from './env-matrix-merge'
import type {
  SsisBlueprintCheckUpdatesInput,
  SsisBlueprintCheckUpdatesResult,
  SsisBlueprintDeleteInput,
  SsisBlueprintDeleteResult,
  SsisBlueprintGetResult,
  SsisBlueprintInstantiateInput,
  SsisBlueprintInstantiateResult,
  SsisBlueprintPreviewReapplyInput,
  SsisBlueprintPreviewReapplyResult,
  SsisBlueprintReapplyInput,
  SsisBlueprintReapplyResult,
  SsisBlueprintSaveInput,
  SsisBlueprintSaveResult,
  SsisBlueprintSummaryView,
  SsisInsertSharedScriptInput,
  SsisInsertSharedScriptResult
} from '../../../shared/ssis-studio/blueprints'
import type {
  SsisBranchDiffListResult,
  SsisDiffCompareInput,
  SsisDiffContextInput,
  SsisDiffListBranchFilesInput,
  SsisDiffLoadPrInput,
  SsisDiffMode,
  SsisDiffPickedFile,
  SsisGitDiffContextResult,
  SsisPrDiffResolution,
  SsisSemanticDiffResultDto
} from '../../../shared/ssis-studio/diff'
import type {
  SsisLivePerfSpanInput,
  SsisPerfListRunsInput,
  SsisPerfListRunsView,
  SsisPerfLoadRunInput,
  SsisPerfSnapshot
} from '../../../shared/ssis-studio/perf'
import {
  buildLiveLocalPerfSnapshot,
  buildLocalPerfSnapshot,
  buildSsisDbPerfSnapshot,
  ssisPerfLimits
} from '../../../shared/ssis-studio/perf'
import type {
  SsisExecutionTargetsSnapshot,
  SsisPortabilityReport,
  SsisTierBMigrationApplyInput,
  SsisTierBMigrationApplyResult,
  SsisTierBMigrationPreview,
  SsisTierBMigrationPreviewInput
} from '../../../shared/ssis-studio/portability'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore, WorkbenchEvent } from '../core/types'
import type { SsisDirtyCloseGuard, SsisDirtyDocument } from '../services/files'
import type { WorkspaceService } from '../services/workspace'

export interface SsisStudioContextState {
  readonly solutionOpen: boolean
  readonly trusted: boolean
}

export interface SsisConnectionEditorState {
  readonly mode: 'create' | 'edit'
  readonly projectId: string
  readonly initialScope?: SsisConnectionScope
  readonly connection?: SsisConnectionManagerView
}

export interface SsisOpenPackageRef {
  readonly id: string
  readonly name: string
  readonly projectId?: string
}

export interface SsisPackageExecutionState {
  readonly runId: string
  readonly packageId: string
  readonly packageName: string
  readonly scope: SsisExecutionScope
  readonly status: SsisExecutionStatus
  readonly targetBand?: SsisHostTargetBand
  readonly startedAtMs: number
  readonly finishedAtMs?: number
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
  readonly summary?: string
}

export interface SsisPackageDiagnosticsState {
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

export interface SsisStudioSnapshot {
  readonly workspace: SsisWorkspaceSnapshot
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
  readonly packageActivationSeq: number
  readonly unlockModalProjectId: string | null
  readonly vaultModalOpen: boolean
  readonly remoteHostsModalOpen: boolean
  readonly remoteHosts: SsisRemoteHostsSnapshot
  readonly pluginsModalOpen: boolean
  readonly plugins: SsisPluginsSnapshot
  readonly remoteExtensionEditor: {
    readonly input: SsisRemoteExtInspectInput
    readonly data: SsisRemoteExtensionInspectResponse
  } | null
  readonly remoteWinFormsSession: RemoteWinFormsSessionView | null
  readonly newProjectModalOpen: boolean
  readonly newProjectMode: 'newSolution' | 'addToSolution'
  readonly packageNameModal: {
    readonly mode: 'create' | 'rename'
    readonly projectId: string
    readonly packageId?: string
    readonly initialName: string
  } | null
  readonly deleteConfirmModal: (
    | { readonly kind: 'package'; readonly projectId: string; readonly packageId: string; readonly name: string }
    | { readonly kind: 'connection'; readonly input: SsisDeleteConnectionManagerInput; readonly name: string }
  ) | null
  readonly folderToggleRequest: { readonly seq: number; readonly key: string } | null
  readonly openVariablesRequest: { readonly seq: number; readonly projectId?: string; readonly packageId: string; readonly packageName: string } | null
  readonly dirtyDocuments: readonly SsisDirtyDocument[]
  readonly activeTab: 'overview' | 'connections'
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
  readonly sharedScripts: readonly SsisSharedScriptIndexEntry[]
  readonly blueprints: readonly SsisBlueprintSummaryView[]
  readonly blueprintUpdateModalOpen: boolean
  readonly blueprintUpdateFilter: SsisBlueprintCheckUpdatesInput | null
  readonly packageReloadSeqByPackage: Readonly<Record<string, number>>
  readonly winFormsSession: SsisWinFormsActiveSession | null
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
  readonly searchProjectId: string | null
  readonly searchCaseSensitive: boolean
  readonly searchWholeWord: boolean
  readonly searchUseRegex: boolean
  readonly searchSymbolKind: SsisSymbolKind
  readonly searchLoading: boolean
  readonly searchError: string
  readonly searchResult: SsisSolutionSearchResult | null
  readonly searchExecutedQuery: string
  readonly searchExecutedMode: 'search' | 'references'
  readonly searchFocusToken: number
  readonly pendingNavigationTarget: {
    readonly seq: number
    readonly target: SsisSearchJumpTarget
    readonly match?: SsisSolutionSearchMatch
    readonly openEditor?: boolean
  } | null
  readonly envMatrixByProject: Readonly<Record<string, SsisEnvMatrixLoadView>>
  readonly envPreviewColumnByProject: Readonly<Record<string, string>>
  readonly envPreviewByProject: Readonly<Record<string, SsisProjectEnvPreview>>
  readonly semanticDiffOpen: boolean
  readonly semanticDiffSeq: number
  readonly semanticDiffTarget: {
    readonly projectId?: string
    readonly packageId?: string
    readonly relativePath?: string
    readonly initialMode?: SsisDiffMode
  } | null
}

export function emptySsisWorkspace(platform: string = 'win32'): SsisWorkspaceSnapshot {
  return {
    kind: 'none',
    name: '',
    displayLocation: '',
    trusted: false,
    projects: [],
    vaultAvailable: false,
    hostState: { supported: platform === 'win32', status: platform === 'win32' ? 'standby' : 'unsupported' }
  }
}

const emptyVault: SsisVaultListResult = { available: false, entries: [] }
const emptyRemoteHosts: SsisRemoteHostsSnapshot = { hosts: [], secretStorageAvailable: true }

type SsisStudioConfirmApi = Pick<VariaApi, 'confirmClose'> & { readonly confirmAction?: VariaApi['confirmAction']; readonly ssisStudio?: SsisStudioApi; readonly platform?: string }

interface DirtyEntry {
  readonly doc: SsisDirtyDocument
  readonly onSave: () => Promise<boolean>
}

interface LiveNodeMeta {
  readonly nodeId: string
  readonly parentNodeId: string | null
  readonly executableId: string | null
  readonly executableName: string
  readonly executablePath: string | null
  readonly kind: string
}

interface MutableLiveSpan {
  readonly spanId: string
  readonly nodeId: string
  readonly parentNodeId: string | null
  readonly executableId: string | null
  readonly executableName: string
  readonly executablePath: string | null
  readonly kind: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'
  startedAtMs: number
  endedAtMs: number | null
  durationMs: number | null
  readonly iterationIndex: number
  rowsProcessed: number | null
  hostOrigin: string | null
}

interface LivePerfRunTracker {
  readonly runId: string
  readonly packageId: string
  packageName: string
  readonly startedAtMs: number
  status: 'starting' | 'paused' | 'running'
  readonly spans: MutableLiveSpan[]
  readonly activeByNodeKey: Map<string, MutableLiveSpan[]>
  readonly iterCountByNodeKey: Map<string, number>
  totalSpanCount: number
  spansTruncated: boolean
}

function deriveLiveParentPath(refId: string | null | undefined): string | null {
  if (!refId) return null
  const trimmed = refId.trim().replace(/^\\+|\\+$/g, '')
  const idx = trimmed.lastIndexOf('\\')
  return idx > 0 ? trimmed.slice(0, idx) : null
}

function inferLiveKind(refId: string | null | undefined, name: string): string {
  const normRef = refId?.trim().replace(/^\\+|\\+$/g, '').toLowerCase() ?? ''
  if (normRef === 'package') return 'Package'
  const lowerName = name.toLowerCase()
  if (lowerName.startsWith('dft_') || lowerName.includes('data flow')) return 'DataFlow'
  if (lowerName.startsWith('seq_') || lowerName.includes('sequence')) return 'Sequence'
  if (lowerName.startsWith('fel_') || lowerName.includes('foreach')) return 'ForEachLoop'
  if (lowerName.startsWith('flc_') || lowerName.includes('for loop')) return 'ForLoop'
  if (lowerName.startsWith('sql_') || lowerName.includes('execute sql')) return 'ExecuteSql'
  if (lowerName.startsWith('scr_') || lowerName.includes('script')) return 'ScriptTask'
  return 'Task'
}

function indexPackageExecutablesMeta(
  executables: readonly SsisExecutableDto[],
  pkgMeta?: { readonly dtsId?: string; readonly refId?: string; readonly packageName?: string }
): ReadonlyMap<string, LiveNodeMeta> {
  const map = new Map<string, LiveNodeMeta>()
  const addAliases = (meta: LiveNodeMeta, keys: readonly (string | null | undefined)[]) => {
    for (const raw of keys) {
      if (!raw) continue
      const trimmed = raw.trim().toLowerCase()
      if (!trimmed) continue
      if (!map.has(trimmed)) map.set(trimmed, meta)
      const stripped = trimmed.replace(/^\\+|\\+$/g, '')
      if (stripped && !map.has(stripped)) map.set(stripped, meta)
    }
  }
  let rootNodeId: string | null = null
  if (pkgMeta?.dtsId || pkgMeta?.refId) {
    rootNodeId = pkgMeta.dtsId || pkgMeta.refId || 'Package'
    const rootMeta: LiveNodeMeta = {
      nodeId: rootNodeId,
      parentNodeId: null,
      executableId: pkgMeta.dtsId ?? null,
      executableName: pkgMeta.packageName || 'Package',
      executablePath: pkgMeta.refId || 'Package',
      kind: 'Package'
    }
    addAliases(rootMeta, [pkgMeta.dtsId, pkgMeta.refId, 'Package'])
  }
  const walk = (list: readonly SsisExecutableDto[], parentId: string | null) => {
    for (const exec of list) {
      const canonical = exec.dtsId || exec.id
      const meta: LiveNodeMeta = {
        nodeId: canonical,
        parentNodeId: parentId,
        executableId: exec.dtsId || exec.id,
        executableName: exec.objectName,
        executablePath: exec.refId || null,
        kind: exec.kind
      }
      addAliases(meta, [exec.dtsId, exec.id, exec.refId, exec.objectName])
      if (exec.executables.length > 0) walk(exec.executables, canonical)
    }
  }
  walk(executables, rootNodeId)
  return map
}

function unwrap<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(result.error)
  return result.value
}

/**
 * Deterministic fingerprint of the workspace fields that govern connection, shared-script,
 * and blueprint refreshes. Prevents duplicate post-open refreshes when Main pushes
 * `onWorkspaceChanged` right before the IPC invoke resolves with the identical snapshot.
 */
function workspaceRefreshSignature(workspace: SsisWorkspaceSnapshot): string {
  if (workspace.kind === 'none') return 'none'
  const stand = workspace.standalonePackage
    ? `${workspace.standalonePackage.id}:${workspace.standalonePackage.protectionLevel}`
    : ''
  const projects = (workspace.projects ?? []).map(p => (
    `${p.id}:${p.state}:${p.trusted ? 1 : 0}:${p.vaultUnlocked ? 1 : 0}:`
    + `${(p.packages ?? []).map(pkg => pkg.id).join(',')}:`
    + `${(p.connectionManagers ?? []).map(cm => cm.id).join(',')}:`
    + `${(p.externalScripts ?? []).map(s => s.id).join(',')}`
  )).join('|')
  return `${workspace.kind}|${workspace.solutionId ?? ''}|${workspace.trusted ? 1 : 0}|${stand}|${projects}`
}

/** Yields until Chromium finishes painting the current frame (and queues a macrotask) so heavy startup I/O never blocks first paint. */
function waitForNextPaint(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') {
    return Promise.resolve()
  }
  return new Promise(resolve => {
    requestAnimationFrame(() => {
      setTimeout(resolve, 0)
    })
  })
}

class SsisContextStore extends SnapshotStore<SsisStudioContextState> {
  set(next: SsisStudioContextState): void { this.publish(next) }
  dispose(): void { this.clearListeners() }
}

/**
 * Renderer store for SSIS Studio's Solution Explorer, Workspace Trust, OS-encrypted Vault modals,
 * recent solutions/projects, and dirty SSIS document close guards. Never holds plaintext passwords.
 */
export class SsisStudioService extends SnapshotStore<SsisStudioSnapshot> implements Disposable {
  private disposed = false
  private workspaceEverOpened = false
  private busyCount = 0
  private restoreSeq = 0
  private lastRefreshSignature: string | null = null
  private connectionsRefreshSeq = 0
  private extensionsSeq = 0
  private searchSeq = 0
  private activeSearchRequestId: string | null = null
  private navigationSeq = 0
  private openingScriptKey: string | null = null
  private readonly lintGenByPackage = new Map<string, number>()
  private readonly validateGenByPackage = new Map<string, number>()
  private readonly portabilityGenByPackage = new Map<string, number>()
  private readonly packageNodeMetaByPackage = new Map<string, ReadonlyMap<string, LiveNodeMeta>>()
  private readonly livePerfRunsByPackage = new Map<string, LivePerfRunTracker>()
  private readonly tombstonedViewers = new Set<string>()
  private readonly tombstonedRunPackages = new Set<string>()
  private readonly pendingExecEvents: SsisExecutionEvent[] = []
  private pendingExecFlushHandle: { readonly kind: 'raf' | 'timeout'; readonly id: number | ReturnType<typeof setTimeout> } | null = null
  private pendingExecNotify = false
  private readonly unsubscribers: (() => void)[] = []
  private readonly dirtyMap = new Map<string, DirtyEntry>()
  private readonly contextStore: SsisContextStore
  private longRunsService: Pick<LongRunService, 'begin'> | undefined
  private readonly activeLocalLongRuns = new Map<string, Disposable>()
  private stagedLaunchIspac: SsisPickedIspacFile | null = null
  private panelCloseHandler: ((panelId: string) => Promise<boolean> | boolean) | null = null

  readonly context: ExternalStore<SsisStudioContextState>

  readonly dirtyCloseGuard: SsisDirtyCloseGuard = {
    dirtyDocuments: () => this.getSnapshot().dirtyDocuments,
    saveDocument: async id => {
      const entry = this.dirtyMap.get(id)
      if (!entry) return true
      const saved = await entry.onSave()
      if (saved && this.dirtyMap.get(id) === entry) {
        this.dirtyMap.delete(id)
        this.syncDirtyList()
      }
      return saved
    },
    documentRevision: id => this.dirtyMap.get(id)?.doc.revision
  }

  constructor(
    private readonly api: SsisStudioConfirmApi,
    private readonly workspace?: Pick<WorkspaceService, 'switchTo'> & { readonly ssisEnabled?: boolean },
    private readonly events?: { emit(event: WorkbenchEvent): void }
  ) {
    const initialWorkspace = emptySsisWorkspace(api.platform)
    super({
      workspace: initialWorkspace,
      recent: [],
      vault: emptyVault,
      busy: false,
      restoringWorkspaceName: null,
      error: '',
      notice: '',
      filter: '',
      selectedNodeKey: null,
      nodeActivationSeq: 0,
      packageActivationSeq: 0,
      unlockModalProjectId: null,
      vaultModalOpen: false,
      remoteHostsModalOpen: false,
      remoteHosts: emptyRemoteHosts,
      pluginsModalOpen: false,
      plugins: emptyPluginsSnapshot,
      remoteExtensionEditor: null,
      remoteWinFormsSession: null,
      newProjectModalOpen: false,
      newProjectMode: 'newSolution',
      packageNameModal: null,
      deleteConfirmModal: null,
      folderToggleRequest: null,
      openVariablesRequest: null,
      dirtyDocuments: [],
      activeTab: 'overview',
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
      sharedScripts: [],
      blueprints: [],
      blueprintUpdateModalOpen: false,
      blueprintUpdateFilter: null,
      packageReloadSeqByPackage: {},
      winFormsSession: null,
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
      searchProjectId: null,
      searchCaseSensitive: false,
      searchWholeWord: false,
      searchUseRegex: false,
      searchSymbolKind: 'auto',
      searchLoading: false,
      searchError: '',
      searchResult: null,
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
    })
    this.contextStore = new SsisContextStore({ solutionOpen: false, trusted: false })
    this.context = this.contextStore
    // Ensure synchronous snapshot reads immediately observe any coalesced execution events without dropping frame batching for subscribers.
    const rawGetSnapshot = this.getSnapshot
    this.rawGetSnapshotFn = rawGetSnapshot
    this.getSnapshot = (): SsisStudioSnapshot => {
      if (this.pendingExecEvents.length > 0 && !this.disposed) {
        const base = this.shadowSnapshot ?? rawGetSnapshot()
        const batch = this.pendingExecEvents.splice(0)
        this.shadowSnapshot = this.reduceExecutionEventBatch(base, batch)
        this.pendingExecNotify = true
        this.schedulePendingExecFlush()
      }
      return this.shadowSnapshot ?? rawGetSnapshot()
    }

    const ssis = this.api.ssisStudio
    if (ssis) {
      this.unsubscribers.push(ssis.onWorkspaceChanged(next => {
        if (this.disposed) return
        this.applyWorkspace(next)
      }))
      this.unsubscribers.push(ssis.onRecentChanged(recent => {
        if (this.disposed) return
        this.patch({ recent })
      }))
      if (ssis.onWinFormsChanged) {
        this.unsubscribers.push(ssis.onWinFormsChanged(winFormsSession => {
          if (this.disposed) return
          this.patch({ winFormsSession })
        }))
      }
      if (ssis.onExecutionEvent) {
        this.unsubscribers.push(ssis.onExecutionEvent(event => {
          if (this.disposed) return
          this.enqueueExecutionEvent(event)
        }))
      }
      if (ssis.onExecutionTargetsChanged) {
        this.unsubscribers.push(ssis.onExecutionTargetsChanged(executionTargets => {
          if (this.disposed) return
          this.applyExecutionTargets(executionTargets)
        }))
      }
      if (ssis.onRemoteHostsChanged) {
        this.unsubscribers.push(ssis.onRemoteHostsChanged(remoteHosts => {
          if (this.disposed) return
          this.patch({ remoteHosts })
        }))
      }
      if (ssis.onRemoteWinFormsEvent) {
        this.unsubscribers.push(ssis.onRemoteWinFormsEvent(event => {
          if (this.disposed) return
          const cur = this.getSnapshot().remoteWinFormsSession
          if (!cur) return
          this.patch({ remoteWinFormsSession: applyRemoteWinFormsEvent(cur, event) })
        }))
      }
      void this.hydrate()
      void this.refreshExecutionTargets()
      void this.refreshRemoteHosts()
    }
  }

  private patch(update: Partial<SsisStudioSnapshot>): void {
    if (this.disposed) return
    const base = this.drainPendingBase()
    this.shadowSnapshot = null
    this.pendingExecNotify = false
    this.cancelPendingExecFlush()
    const next = { ...base, ...update }
    this.publish(next)
    if (
      next.dirtyDocuments !== base.dirtyDocuments
      || next.activePackageId !== base.activePackageId
      || next.activePanelId !== base.activePanelId
      || next.activeScriptSession !== base.activeScriptSession
      || next.semanticDiffOpen !== base.semanticDiffOpen
      || next.selectedNodeKey !== base.selectedNodeKey
    ) {
      this.contextStore.set({ ...this.contextStore.getSnapshot() })
    }
  }

  private shadowSnapshot: SsisStudioSnapshot | null = null
  private rawGetSnapshotFn!: () => SsisStudioSnapshot

  private cancelPendingExecFlush(): void {
    if (!this.pendingExecFlushHandle) return
    const handle = this.pendingExecFlushHandle
    this.pendingExecFlushHandle = null
    if (handle.kind === 'raf' && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(handle.id as number)
    } else {
      clearTimeout(handle.id as ReturnType<typeof setTimeout>)
    }
  }

  private schedulePendingExecFlush(): void {
    if (this.pendingExecFlushHandle || this.disposed) return
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(() => {
        this.pendingExecFlushHandle = null
        this.flushPendingExecutionEvents()
      })
      this.pendingExecFlushHandle = { kind: 'raf', id }
    } else {
      const id = setTimeout(() => {
        this.pendingExecFlushHandle = null
        this.flushPendingExecutionEvents()
      }, 16)
      this.pendingExecFlushHandle = { kind: 'timeout', id }
    }
  }

  private drainPendingBase(): SsisStudioSnapshot {
    const base = this.shadowSnapshot ?? this.rawGetSnapshotFn()
    if (this.pendingExecEvents.length === 0) return base
    const batch = this.pendingExecEvents.splice(0)
    return this.reduceExecutionEventBatch(base, batch)
  }

  flushPendingExecutionEvents(): void {
    if (this.disposed) return
    this.cancelPendingExecFlush()
    if (this.pendingExecEvents.length === 0 && !this.pendingExecNotify) return
    const next = this.drainPendingBase()
    this.shadowSnapshot = null
    this.pendingExecNotify = false
    this.publish(next)
  }

  private enqueueExecutionEvent(event: SsisExecutionEvent): void {
    if (this.disposed) return
    if (event.type === 'nodeStatus' || event.type === 'rowCounts' || event.type === 'log') {
      this.pendingExecEvents.push(event)
      this.schedulePendingExecFlush()
      return
    }
    this.pendingExecEvents.push(event)
    this.flushPendingExecutionEvents()
  }

  private applyWorkspace(workspace: SsisWorkspaceSnapshot): void {
    if (workspace.kind !== 'none') this.workspaceEverOpened = true
    const current = this.getSnapshot()
    const unlockStillValid = current.unlockModalProjectId && workspace.projects.some(p => p.id === current.unlockModalProjectId && p.state === 'locked')
      ? current.unlockModalProjectId
      : null
    const workspaceCleared = workspace.kind === 'none'
    const solutionChanged = workspaceCleared
      || (current.workspace.kind !== 'none'
        && (current.workspace.kind !== workspace.kind || current.workspace.solutionId !== workspace.solutionId))
    const validLoadedProjectIds = new Set<string>()
    if (workspace.kind === 'standalone') {
      const standId = workspace.standalonePackage?.id ?? workspace.solutionId
      if (standId) validLoadedProjectIds.add(standId)
    } else {
      for (const p of workspace.projects) {
        if (p.state === 'loaded') validLoadedProjectIds.add(p.id)
      }
    }
    const validPackageIds = new Set<string>()
    if (workspace.standalonePackage) validPackageIds.add(workspace.standalonePackage.id)
    for (const p of workspace.projects) {
      if (p.state === 'loaded') {
        for (const pkg of p.packages) validPackageIds.add(pkg.id)
      }
    }
    if (solutionChanged) {
      this.tombstonedViewers.clear()
    }
    const openPackages = current.openPackages.filter(pkg => validPackageIds.has(pkg.id))
    const activePackageId = current.activePackageId && validPackageIds.has(current.activePackageId)
      ? current.activePackageId
      : openPackages[0]?.id ?? null
    let nextScriptSession = current.activeScriptSession
    let nextScriptDiagnostics = current.activeScriptDiagnostics
    let nextScriptBuildOutcome = current.activeScriptBuildOutcome
    if (nextScriptSession) {
      const scriptProject = workspace.projects.find(p => p.id === nextScriptSession!.projectId)
      const invalid = workspaceCleared
        || (workspace.kind === 'solution' && (!scriptProject || scriptProject.state !== 'loaded'))
      if (invalid) {
        const closingId = nextScriptSession.sessionId
        nextScriptSession = null
        nextScriptDiagnostics = []
        nextScriptBuildOutcome = null
        if (this.api.ssisStudio?.closeScriptSession) {
          void this.api.ssisStudio.closeScriptSession({ sessionId: closingId }).catch(() => {})
        }
      } else {
        const nextTrusted = scriptProject ? scriptProject.trusted : workspace.trusted
        if (nextTrusted !== nextScriptSession.trusted) {
          nextScriptSession = { ...nextScriptSession, trusted: nextTrusted }
        }
      }
    }
    // Prune stale package execution state (and release matching local LongRuns) on workspace close/unload.
    let nextExecutions = current.executionsByPackage
    let executionsChanged = false
    if (workspaceCleared) {
      if (Object.keys(current.executionsByPackage).length > 0) {
        for (const [pkgId, exec] of Object.entries(current.executionsByPackage)) {
          this.tombstonedRunPackages.add(`${exec.runId}\0${pkgId}`)
          this.releaseLocalLongRun(exec.runId)
        }
        nextExecutions = {}
        executionsChanged = true
      }
    } else if (Object.keys(current.executionsByPackage).length > 0) {
      const pruned: Record<string, SsisPackageExecutionState> = {}
      for (const [pkgId, exec] of Object.entries(current.executionsByPackage)) {
        if (validPackageIds.has(pkgId) && !solutionChanged) {
          pruned[pkgId] = exec
        } else {
          this.tombstonedRunPackages.add(`${exec.runId}\0${pkgId}`)
          this.releaseLocalLongRun(exec.runId)
          executionsChanged = true
        }
      }
      if (executionsChanged) nextExecutions = pruned
    }
    let nextAttachedViewers = current.attachedViewersByPackage
    let nextLiveViewers = current.liveViewersByPackage
    if (workspaceCleared) {
      if (Object.keys(current.attachedViewersByPackage).length > 0) nextAttachedViewers = {}
      if (Object.keys(current.liveViewersByPackage).length > 0) nextLiveViewers = {}
    } else {
      if (Object.keys(current.attachedViewersByPackage).length > 0) {
        const prunedAttached: Record<string, readonly SsisDataViewerAttachSpec[]> = {}
        let changed = false
        for (const [pkgId, specs] of Object.entries(current.attachedViewersByPackage)) {
          if (validPackageIds.has(pkgId)) prunedAttached[pkgId] = specs
          else changed = true
        }
        if (changed) nextAttachedViewers = prunedAttached
      }
      if (Object.keys(current.liveViewersByPackage).length > 0) {
        const prunedLive: Record<string, Readonly<Record<string, SsisLiveDataViewerState>>> = {}
        let changed = false
        for (const [pkgId, map] of Object.entries(current.liveViewersByPackage)) {
          if (validPackageIds.has(pkgId)) prunedLive[pkgId] = map
          else changed = true
        }
        if (changed) nextLiveViewers = prunedLive
      }
    }
    let nextDiagnostics = current.diagnosticsByPackage
    let diagnosticsChanged = false
    if (workspaceCleared) {
      this.lintGenByPackage.clear()
      this.validateGenByPackage.clear()
      if (Object.keys(current.diagnosticsByPackage).length > 0) {
        nextDiagnostics = {}
        diagnosticsChanged = true
      }
    } else {
      for (const pkgId of [...this.lintGenByPackage.keys()]) {
        if (!validPackageIds.has(pkgId)) this.lintGenByPackage.delete(pkgId)
      }
      for (const pkgId of [...this.validateGenByPackage.keys()]) {
        if (!validPackageIds.has(pkgId)) this.validateGenByPackage.delete(pkgId)
      }
      if (Object.keys(current.diagnosticsByPackage).length > 0) {
        const prunedDiag: Record<string, SsisPackageDiagnosticsState> = {}
        for (const [pkgId, diag] of Object.entries(current.diagnosticsByPackage)) {
          if (validPackageIds.has(pkgId)) prunedDiag[pkgId] = diag
          else diagnosticsChanged = true
        }
        if (diagnosticsChanged) nextDiagnostics = prunedDiag
      }
    }
    let nextPortability = current.portabilityByPackage
    let portabilityChanged = false
    if (workspaceCleared) {
      this.portabilityGenByPackage.clear()
      if (Object.keys(current.portabilityByPackage).length > 0) {
        nextPortability = {}
        portabilityChanged = true
      }
    } else {
      for (const pkgId of [...this.portabilityGenByPackage.keys()]) {
        if (!validPackageIds.has(pkgId)) this.portabilityGenByPackage.delete(pkgId)
      }
      if (Object.keys(current.portabilityByPackage).length > 0) {
        const prunedPort: Record<string, SsisPackagePortabilityState> = {}
        for (const [pkgId, entry] of Object.entries(current.portabilityByPackage)) {
          if (validPackageIds.has(pkgId)) prunedPort[pkgId] = entry
          else portabilityChanged = true
        }
        if (portabilityChanged) nextPortability = prunedPort
      }
    }
    let nextPerf = current.perfByPackage
    let perfChanged = false
    let nextHeatMap = current.heatMapEnabledByPackage
    let heatMapChanged = false
    if (workspaceCleared) {
      this.livePerfRunsByPackage.clear()
      this.packageNodeMetaByPackage.clear()
      if (Object.keys(current.perfByPackage).length > 0) {
        nextPerf = {}
        perfChanged = true
      }
      if (Object.keys(current.heatMapEnabledByPackage).length > 0) {
        nextHeatMap = {}
        heatMapChanged = true
      }
    } else {
      for (const pkgId of [...this.livePerfRunsByPackage.keys()]) {
        if (!validPackageIds.has(pkgId)) this.livePerfRunsByPackage.delete(pkgId)
      }
      for (const pkgId of [...this.packageNodeMetaByPackage.keys()]) {
        if (!validPackageIds.has(pkgId)) this.packageNodeMetaByPackage.delete(pkgId)
      }
      if (Object.keys(current.perfByPackage).length > 0) {
        const prunedPerf: Record<string, SsisPerfSnapshot> = {}
        for (const [pkgId, snap] of Object.entries(current.perfByPackage)) {
          if (validPackageIds.has(pkgId)) prunedPerf[pkgId] = snap
          else perfChanged = true
        }
        if (perfChanged) nextPerf = prunedPerf
      }
      if (Object.keys(current.heatMapEnabledByPackage).length > 0) {
        const prunedHeat: Record<string, boolean> = {}
        for (const [pkgId, enabled] of Object.entries(current.heatMapEnabledByPackage)) {
          if (validPackageIds.has(pkgId)) prunedHeat[pkgId] = enabled
          else heatMapChanged = true
        }
        if (heatMapChanged) nextHeatMap = prunedHeat
      }
    }
    // Prune per-project maps on solution switch or single-project unload/lock (P1-17).
    const pruneByProject = <T,>(map: Readonly<Record<string, T>>): { readonly map: Readonly<Record<string, T>>; readonly changed: boolean } => {
      const keys = Object.keys(map)
      if (keys.length === 0) return { map, changed: false }
      if (solutionChanged) return { map: {}, changed: true }
      const next: Record<string, T> = {}
      let changed = false
      for (const [k, v] of Object.entries(map)) {
        if (validLoadedProjectIds.has(k)) next[k] = v
        else changed = true
      }
      return { map: changed ? next : map, changed }
    }
    const prunedConns = pruneByProject(current.connectionsByProject)
    const prunedEnvMatrix = pruneByProject(current.envMatrixByProject)
    const prunedEnvPreviewCol = pruneByProject(current.envPreviewColumnByProject)
    const prunedEnvPreview = pruneByProject(current.envPreviewByProject)
    let nextTestResults = current.testResults
    let testResultsChanged = false
    if (solutionChanged && Object.keys(current.testResults).length > 0) {
      nextTestResults = {}
      testResultsChanged = true
    } else if (prunedConns.changed && Object.keys(current.testResults).length > 0) {
      const remainingConnIds = new Set<string>()
      for (const list of Object.values(prunedConns.map)) {
        for (const c of list) remainingConnIds.add(c.id)
      }
      const nextTests: Record<string, SsisTestConnectionResult> = {}
      for (const [cid, res] of Object.entries(current.testResults)) {
        if (remainingConnIds.has(cid)) nextTests[cid] = res
        else testResultsChanged = true
      }
      if (testResultsChanged) nextTestResults = nextTests
    }
    const nextConnectionEditor = current.connectionEditor && !solutionChanged && validLoadedProjectIds.has(current.connectionEditor.projectId)
      ? current.connectionEditor
      : null
    const nextSearchProjectId = current.searchProjectId && !solutionChanged && validLoadedProjectIds.has(current.searchProjectId)
      ? current.searchProjectId
      : null
    const nextDeployModalProjectId = current.deployModalProjectId && !solutionChanged && validLoadedProjectIds.has(current.deployModalProjectId)
      ? current.deployModalProjectId
      : null
    const nextDeployModalOpen = current.deployModalOpen && !solutionChanged && (nextDeployModalProjectId !== null || validLoadedProjectIds.size > 0)
    let nextReloadSeq = current.packageReloadSeqByPackage
    let reloadSeqChanged = false
    if (solutionChanged && Object.keys(current.packageReloadSeqByPackage).length > 0) {
      nextReloadSeq = {}
      reloadSeqChanged = true
    } else if (Object.keys(current.packageReloadSeqByPackage).length > 0) {
      const prunedSeq: Record<string, number> = {}
      for (const [pkgId, seq] of Object.entries(current.packageReloadSeqByPackage)) {
        if (validPackageIds.has(pkgId)) prunedSeq[pkgId] = seq
        else reloadSeqChanged = true
      }
      if (reloadSeqChanged) nextReloadSeq = prunedSeq
    }
    this.patch({
      workspace,
      unlockModalProjectId: unlockStillValid,
      openPackages,
      activePackageId,
      activeScriptSession: nextScriptSession,
      activeScriptDiagnostics: nextScriptDiagnostics,
      activeScriptBuildOutcome: nextScriptBuildOutcome,
      ...(executionsChanged ? { executionsByPackage: nextExecutions } : {}),
      ...(perfChanged ? { perfByPackage: nextPerf } : {}),
      ...(heatMapChanged ? { heatMapEnabledByPackage: nextHeatMap } : {}),
      ...(nextAttachedViewers !== current.attachedViewersByPackage ? { attachedViewersByPackage: nextAttachedViewers } : {}),
      ...(nextLiveViewers !== current.liveViewersByPackage ? { liveViewersByPackage: nextLiveViewers } : {}),
      ...(diagnosticsChanged ? { diagnosticsByPackage: nextDiagnostics } : {}),
      ...(portabilityChanged ? { portabilityByPackage: nextPortability } : {}),
      ...(prunedConns.changed ? { connectionsByProject: prunedConns.map } : {}),
      ...(prunedEnvMatrix.changed ? { envMatrixByProject: prunedEnvMatrix.map } : {}),
      ...(prunedEnvPreviewCol.changed ? { envPreviewColumnByProject: prunedEnvPreviewCol.map } : {}),
      ...(prunedEnvPreview.changed ? { envPreviewByProject: prunedEnvPreview.map } : {}),
      ...(testResultsChanged ? { testResults: nextTestResults } : {}),
      ...(nextConnectionEditor !== current.connectionEditor ? { connectionEditor: nextConnectionEditor } : {}),
      ...(nextSearchProjectId !== current.searchProjectId ? { searchProjectId: nextSearchProjectId } : {}),
      ...(nextDeployModalProjectId !== current.deployModalProjectId ? { deployModalProjectId: nextDeployModalProjectId } : {}),
      ...(nextDeployModalOpen !== current.deployModalOpen ? { deployModalOpen: nextDeployModalOpen } : {}),
      ...(reloadSeqChanged ? { packageReloadSeqByPackage: nextReloadSeq } : {}),
      ...(solutionChanged ? {
        filter: '',
        selectedNodeKey: null,
        activePanelId: null,
        activeTab: 'overview',
        testingConnectionIds: [],
        sharedScripts: [],
        blueprints: [],
        blueprintUpdateModalOpen: false,
        blueprintUpdateFilter: null,
        searchDockOpen: false,
        searchLoading: false,
        searchError: '',
        searchResult: null,
        searchExecutedQuery: '',
        searchExecutedMode: 'search',
        pendingNavigationTarget: null,
        semanticDiffOpen: false,
        semanticDiffTarget: null
      } : {}),
      ...(!workspaceCleared && current.restoringWorkspaceName !== null ? { restoringWorkspaceName: null } : {})
    })
    const solutionOpen = workspace.kind !== 'none'
    const trusted = workspace.trusted
    const prevContext = this.contextStore.getSnapshot()
    if (prevContext.solutionOpen !== solutionOpen || prevContext.trusted !== trusted) {
      this.contextStore.set({ solutionOpen, trusted })
    }
    if (workspaceCleared) {
      this.lastRefreshSignature = null
      return
    }
    const refreshSig = workspaceRefreshSignature(workspace)
    if (refreshSig === this.lastRefreshSignature) {
      return
    }
    this.lastRefreshSignature = refreshSig
    if (this.api.ssisStudio?.listConnections) {
      void this.refreshConnectionsForWorkspace(workspace)
    }
    if (this.api.ssisStudio?.listSharedScripts) {
      void this.refreshSharedScripts()
    }
    if (this.api.ssisStudio?.listBlueprints) {
      void this.refreshBlueprints()
    }
  }

  private async hydrate(): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    try {
      const [ws, recent, vault, wf, execs] = await Promise.all([
        ssis.getWorkspace(),
        ssis.listRecent(),
        ssis.listVault(),
        ssis.getWinFormsState ? ssis.getWinFormsState() : Promise.resolve({ ok: true as const, value: null }),
        ssis.getExecutionState ? ssis.getExecutionState() : Promise.resolve({ ok: true as const, value: [] as readonly SsisActiveExecutionSnapshot[] })
      ])
      if (this.disposed) return
      if (ws.ok) this.applyWorkspace(ws.value)
      if (recent.ok) this.patch({ recent: recent.value })
      if (vault.ok) this.patch({ vault: vault.value })
      if (wf.ok) this.patch({ winFormsSession: wf.value })
      if (execs.ok && execs.value.length > 0) this.hydrateActiveExecutions(execs.value)
    } catch {
      // Initial hydration is best-effort; user actions report errors directly.
    }
  }

  private async runBusy<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (this.disposed) return undefined
    this.busyCount += 1
    this.patch({ busy: true, error: '' })
    try {
      return await action()
    } catch (error) {
      this.patch({ error: error instanceof Error ? error.message : 'The SSIS Studio operation failed.' })
      return undefined
    } finally {
      this.busyCount = Math.max(0, this.busyCount - 1)
      if (!this.disposed) this.patch({ busy: this.busyCount > 0 })
    }
  }

  private async confirmDirtyDocs(docs: readonly SsisDirtyDocument[], options?: { readonly commitDiscard?: boolean }): Promise<boolean> {
    const commitDiscard = options?.commitDiscard ?? true
    const discardedIds: string[] = []
    for (const doc of docs) {
      const decision = unwrap(await this.api.confirmClose(doc.name))
      if (this.disposed || decision === 'cancel') return false
      if (decision === 'save') {
        const saved = await this.dirtyCloseGuard.saveDocument(doc.id)
        if (!saved || this.disposed) return false
        if (this.dirtyMap.get(doc.id)?.doc.revision !== undefined) {
          throw new Error(`${doc.name} changed while saving. Review the latest changes before closing.`)
        }
      } else {
        const current = this.dirtyMap.get(doc.id)
        if (current && current.doc.revision !== doc.revision) {
          throw new Error(`${doc.name} changed while confirming close. Review the latest changes before closing.`)
        }
        discardedIds.push(doc.id)
      }
    }
    if (commitDiscard) {
      // Only strip discarded docs from dirtyMap once every prompt succeeded (cancelling a later doc keeps earlier docs dirty).
      for (const id of discardedIds) {
        this.markDocumentClean(id)
      }
    }
    return true
  }

  /** Confirms active package runs and all dirty SSIS documents (used before disabling SSIS Studio; deactivate() clears dirtyMap once disabling commits). */
  async confirmAllDirty(): Promise<boolean> {
    try {
      if (!await this.confirmActiveExecutions()) return false
      return await this.confirmDirty(undefined, { commitDiscard: false })
    } catch (error) {
      this.patch({ error: error instanceof Error ? error.message : 'Could not confirm unsaved SSIS Studio changes.' })
      return false
    }
  }

  /** Resets transient UI modals, active script session, search, active runs, and live data viewer buffers before SSIS Studio disables/unmounts (P0-03). */
  async deactivate(): Promise<void> {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.stagedLaunchIspac = null
    if (this.activeSearchRequestId) {
      void this.cancelRequest(this.activeSearchRequestId)
      this.activeSearchRequestId = null
    }
    await this.stopActiveExecutions()
    for (const pkgId of Object.keys(snap.liveViewersByPackage)) {
      this.detachActiveDataViewers(pkgId)
      this.scrubDataViewers(pkgId)
    }
    const closingScript = snap.activeScriptSession
    this.dirtyMap.clear()
    this.patch({
      dirtyDocuments: [],
      activePanelId: null,
      unlockModalProjectId: null,
      vaultModalOpen: false,
      remoteHostsModalOpen: false,
      pluginsModalOpen: false,
      remoteExtensionEditor: null,
      remoteWinFormsSession: null,
      newProjectModalOpen: false,
      connectionEditor: null,
      deployModalOpen: false,
      deployModalProjectId: null,
      importModalOpen: false,
      blueprintUpdateModalOpen: false,
      blueprintUpdateFilter: null,
      searchDockOpen: false,
      searchLoading: false,
      semanticDiffOpen: false,
      semanticDiffTarget: null,
      activeScriptSession: null,
      activeScriptDiagnostics: [],
      activeScriptBuildOutcome: null,
      error: '',
      notice: ''
    })
    if (closingScript && this.api.ssisStudio?.closeScriptSession) {
      await this.api.ssisStudio.closeScriptSession({ sessionId: closingScript.sessionId }).catch(() => {})
    }
  }

  private async confirmDirty(projectId?: string, options?: { readonly commitDiscard?: boolean }): Promise<boolean> {
    const docs = this.getSnapshot().dirtyDocuments.filter(doc => !projectId || doc.projectId === projectId)
    return this.confirmDirtyDocs(docs, options)
  }

  private async confirmDirtyScript(sessionId: string): Promise<boolean> {
    const prefix = `ssis-script:${sessionId}:`
    const docs = this.getSnapshot().dirtyDocuments.filter(doc => doc.id.startsWith(prefix))
    return this.confirmDirtyDocs(docs)
  }

  registerDirtyDocument(doc: SsisDirtyDocument, onSave: () => Promise<boolean>): Disposable {
    this.dirtyMap.set(doc.id, { doc, onSave })
    this.syncDirtyList()
    return {
      dispose: () => {
        if (this.dirtyMap.get(doc.id)?.doc === doc) {
          this.dirtyMap.delete(doc.id)
          this.syncDirtyList()
        }
      }
    }
  }

  markDocumentClean(id: string): void {
    if (this.dirtyMap.delete(id)) this.syncDirtyList()
  }

  async confirmDirtyDocument(docId: string): Promise<boolean> {
    const entry = this.dirtyMap.get(docId)
    if (!entry) return true
    const { doc } = entry
    const decision = unwrap(await this.api.confirmClose(doc.name))
    if (this.disposed || decision === 'cancel') return false
    if (decision === 'save') {
      const saved = await this.dirtyCloseGuard.saveDocument(doc.id)
      if (!saved || this.disposed) return false
      if (this.dirtyMap.get(doc.id)?.doc.revision !== undefined) {
        this.patch({ error: `${doc.name} changed while saving. Review the latest changes before closing.` })
        return false
      }
    } else {
      const current = this.dirtyMap.get(doc.id)
      if (current && current.doc.revision !== doc.revision) {
        this.patch({ error: `${doc.name} changed while confirming close. Review the latest changes before closing.` })
        return false
      }
      this.markDocumentClean(doc.id)
    }
    return true
  }

  private syncDirtyList(): void {
    this.patch({ dirtyDocuments: [...this.dirtyMap.values()].map(entry => entry.doc) })
  }

  private packageIdsForProject(projectId: string): Set<string> {
    const proj = this.getSnapshot().workspace.projects.find(p => p.id === projectId)
    return new Set(proj?.packages.map(pkg => pkg.id) ?? [])
  }

  private activeExecutionEntries(projectId?: string): [string, SsisPackageExecutionState][] {
    const snap = this.getSnapshot()
    const targetPackages = projectId ? this.packageIdsForProject(projectId) : null
    return Object.entries(snap.executionsByPackage).filter(([pkgId, exec]) => (
      (!targetPackages || targetPackages.has(pkgId))
      && (exec.status === 'running' || exec.status === 'paused' || exec.status === 'starting')
    ))
  }

  private packageDisplayName(packageId: string): string {
    const snap = this.getSnapshot()
    const open = snap.openPackages.find(p => p.id === packageId)
    if (open) return open.name
    if (snap.workspace.standalonePackage?.id === packageId) return snap.workspace.standalonePackage.name
    for (const proj of snap.workspace.projects) {
      const found = proj.packages.find(p => p.id === packageId)
      if (found) return found.name
    }
    return packageId
  }

  /** Prompts before stopping running/paused SSIS packages on close, unload, or workspace switch. */
  private async confirmActiveExecutions(projectId?: string): Promise<boolean> {
    const active = this.activeExecutionEntries(projectId)
    if (active.length === 0) return true
    if (!this.api.confirmAction) return true
    const names: string[] = []
    for (const [pkgId] of active) {
      const label = this.packageDisplayName(pkgId)
      if (label && !names.includes(label)) names.push(label)
      if (names.length >= 5) break
    }
    const result = await this.api.confirmAction({ prompt: 'ssisStopRuns', facts: { count: active.length, names } })
    return !this.disposed && result.ok && result.value === 'stop'
  }

  /** Stops running/paused local or remote SSIS executions (for all packages or one project), tombstones them, scrubs viewers, and releases LongRun handles. */
  private async stopActiveExecutions(projectId?: string): Promise<void> {
    const toStop = this.activeExecutionEntries(projectId)
    if (toStop.length === 0) return
    const stopCalls: Promise<unknown>[] = []
    for (const [pkgId, exec] of toStop) {
      this.tombstonedRunPackages.add(`${exec.runId}\0${pkgId}`)
      this.detachActiveDataViewers(pkgId)
      this.scrubDataViewers(pkgId)
      this.releaseLocalLongRun(exec.runId)
      if (this.api.ssisStudio?.stopExecution) {
        stopCalls.push(this.api.ssisStudio.stopExecution({ runId: exec.runId }).catch(() => {}))
      }
    }
    if (stopCalls.length > 0) await Promise.allSettled(stopCalls)
  }

  /** Updates the active Dockview panel id so File › Save and File › Close Tab act on the actual active tab. */
  setActivePanel(panelId: string | null): void {
    const cur = this.getSnapshot()
    const nextPkgId = panelId?.startsWith('ssis-pkg-')
      ? panelId.slice('ssis-pkg-'.length)
      : cur.activePackageId
    const validPkgId = nextPkgId && cur.openPackages.some(p => p.id === nextPkgId) ? nextPkgId : cur.activePackageId
    if (cur.activePanelId === panelId && cur.activePackageId === validPkgId) return
    this.patch({ activePanelId: panelId, activePackageId: validPkgId })
  }

  /** Registers the shell's panel-close callback for Dockview-only tabs (Project.params, Env Matrix, Variables dock). */
  registerPanelCloseHandler(handler: (panelId: string) => Promise<boolean> | boolean): Disposable {
    this.panelCloseHandler = handler
    return {
      dispose: () => {
        if (this.panelCloseHandler === handler) this.panelCloseHandler = null
      }
    }
  }

  private activeDirtyIds(): string[] {
    const snap = this.getSnapshot()
    const panelId = snap.activePanelId
    if (panelId) {
      if (
        panelId === 'ssis-start'
        || panelId === 'ssis-explorer'
        || panelId === 'ssis-search-dock'
        || panelId === 'ssis-semantic-diff'
        || panelId.startsWith('ssis-env-matrix-')
      ) {
        return []
      }
      if (panelId === 'ssis-script') {
        if (!snap.activeScriptSession) return []
        const prefix = `ssis-script:${snap.activeScriptSession.sessionId}:`
        return snap.dirtyDocuments.filter(doc => doc.id.startsWith(prefix)).map(doc => doc.id)
      }
      if (panelId.startsWith('ssis-pkg-')) {
        const pkgId = panelId.slice('ssis-pkg-'.length)
        const dfPrefix = `df:${pkgId}:`
        return snap.dirtyDocuments.filter(doc => doc.id === `pkg:${pkgId}` || doc.id.startsWith(dfPrefix)).map(doc => doc.id)
      }
      if (panelId.startsWith('ssis-params-')) {
        const projectId = panelId.slice('ssis-params-'.length)
        return snap.dirtyDocuments.filter(doc => doc.id === `ssis-params:${projectId}`).map(doc => doc.id)
      }
      if (panelId === 'ssis-variables-dock') {
        const varDocs = snap.dirtyDocuments.filter(doc => doc.id.startsWith('ssis-vars:'))
        if (snap.activePackageId) {
          const matched = varDocs.filter(doc => doc.id === `ssis-vars:${snap.activePackageId}`)
          if (matched.length > 0) return matched.map(doc => doc.id)
        }
        return varDocs.map(doc => doc.id)
      }
    }
    const ids: string[] = []
    if (snap.activeScriptSession) {
      const prefix = `ssis-script:${snap.activeScriptSession.sessionId}:`
      for (const doc of snap.dirtyDocuments) if (doc.id.startsWith(prefix)) ids.push(doc.id)
      return ids
    }
    if (snap.activePackageId) {
      const pkgId = snap.activePackageId
      const dfPrefix = `df:${pkgId}:`
      for (const doc of snap.dirtyDocuments) {
        if (doc.id === `pkg:${pkgId}` || doc.id.startsWith(dfPrefix) || doc.id === `ssis-vars:${pkgId}`) ids.push(doc.id)
      }
      if (ids.length > 0) return ids
    }
    if (snap.selectedNodeKey) {
      const key = snap.selectedNodeKey
      for (const doc of snap.dirtyDocuments) {
        if (doc.projectId && key.includes(doc.projectId)) ids.push(doc.id)
      }
      if (ids.length > 0) return ids
    }
    return snap.dirtyDocuments.length === 1 ? [snap.dirtyDocuments[0].id] : []
  }

  canSaveActive(): boolean {
    return this.activeDirtyIds().length > 0
  }

  async saveActive(): Promise<boolean> {
    const ids = this.activeDirtyIds()
    if (ids.length === 0) return false
    let allSaved = true
    for (const id of ids) {
      if (!await this.dirtyCloseGuard.saveDocument(id)) allSaved = false
    }
    return allSaved
  }

  hasDirtyDocuments(): boolean {
    return this.getSnapshot().dirtyDocuments.length > 0
  }

  async saveAllDirty(): Promise<boolean> {
    const docs = [...this.getSnapshot().dirtyDocuments]
    if (docs.length === 0) return false
    let allSaved = true
    for (const doc of docs) {
      if (!await this.dirtyCloseGuard.saveDocument(doc.id)) allSaved = false
    }
    return allSaved
  }

  canCloseActive(): boolean {
    const snap = this.getSnapshot()
    const panelId = snap.activePanelId
    if (panelId) {
      if (panelId === 'ssis-start' || panelId === 'ssis-explorer') return false
      if (panelId === 'ssis-script') return !!snap.activeScriptSession
      if (panelId === 'ssis-semantic-diff') return snap.semanticDiffOpen
      if (panelId === 'ssis-search-dock') return snap.searchDockOpen
      if (panelId.startsWith('ssis-pkg-')) return snap.openPackages.some(p => p.id === panelId.slice('ssis-pkg-'.length))
      return panelId.startsWith('ssis-params-') || panelId.startsWith('ssis-env-matrix-') || panelId === 'ssis-variables-dock'
    }
    return !!(snap.activeScriptSession || snap.semanticDiffOpen || snap.activePackageId)
  }

  async closeActiveTab(): Promise<boolean> {
    const snap = this.getSnapshot()
    const panelId = snap.activePanelId
    if (panelId) {
      if (panelId === 'ssis-start' || panelId === 'ssis-explorer') return false
      if (panelId === 'ssis-script') return snap.activeScriptSession ? this.closeScript() : false
      if (panelId === 'ssis-semantic-diff') {
        if (!snap.semanticDiffOpen) return false
        this.closeSemanticDiff()
        return true
      }
      if (panelId === 'ssis-search-dock') {
        if (!snap.searchDockOpen) return false
        this.closeSearchDock()
        return true
      }
      if (panelId.startsWith('ssis-pkg-')) return this.closePackageGuarded(panelId.slice('ssis-pkg-'.length))
      if (panelId.startsWith('ssis-params-') || panelId.startsWith('ssis-env-matrix-') || panelId === 'ssis-variables-dock') {
        if (this.panelCloseHandler) return await this.panelCloseHandler(panelId)
        if (panelId.startsWith('ssis-params-')) {
          return this.confirmDirtyDocument(`ssis-params:${panelId.slice('ssis-params-'.length)}`)
        }
        if (panelId === 'ssis-variables-dock') {
          const docs = snap.dirtyDocuments.filter(doc => doc.id.startsWith('ssis-vars:'))
          return this.confirmDirtyDocs(docs)
        }
        return true
      }
      return false
    }
    if (snap.activeScriptSession) return this.closeScript()
    if (snap.semanticDiffOpen) { this.closeSemanticDiff(); return true }
    if (snap.activePackageId) return this.closePackageGuarded(snap.activePackageId)
    return false
  }

  setFilter(filter: string): void { this.patch({ filter }) }
  selectNode(selectedNodeKey: string | null): void {
    const cur = this.getSnapshot()
    const opensConnections = !!selectedNodeKey && (selectedNodeKey.includes(':connections') || selectedNodeKey.startsWith('conn:'))
    this.patch({
      selectedNodeKey,
      nodeActivationSeq: cur.nodeActivationSeq + 1,
      ...(opensConnections ? { activeTab: 'connections' } : {})
    })
  }
  clearError(): void { this.patch({ error: '' }) }
  clearNotice(): void { this.patch({ notice: '' }) }
  showNotice(notice: string): void { this.patch({ notice }) }
  setActiveTab(activeTab: 'overview' | 'connections'): void { this.patch({ activeTab }) }

  openNewPackageModal(projectId: string): void {
    this.workspace?.switchTo('ssis')
    this.patch({
      packageNameModal: { mode: 'create', projectId, initialName: '' },
      error: ''
    })
  }

  openRenamePackageModal(projectId: string, packageId: string, currentName: string): void {
    this.workspace?.switchTo('ssis')
    this.patch({
      packageNameModal: { mode: 'rename', projectId, packageId, initialName: currentName },
      error: ''
    })
  }

  closePackageNameModal(): void {
    this.patch({ packageNameModal: null })
  }

  requestDeletePackage(projectId: string, packageId: string, name: string): void {
    this.workspace?.switchTo('ssis')
    this.patch({ deleteConfirmModal: { kind: 'package', projectId, packageId, name }, error: '' })
  }

  requestDeleteConnection(input: SsisDeleteConnectionManagerInput, name: string): void {
    this.workspace?.switchTo('ssis')
    this.patch({ deleteConfirmModal: { kind: 'connection', input, name }, error: '' })
  }

  closeDeleteConfirmModal(): void {
    this.patch({ deleteConfirmModal: null })
  }

  async confirmDeleteModal(): Promise<void> {
    const modal = this.getSnapshot().deleteConfirmModal
    if (!modal) return
    this.patch({ deleteConfirmModal: null })
    if (modal.kind === 'package') {
      await this.deletePackage(modal.projectId, modal.packageId, modal.name)
    } else {
      await this.deleteConnection(modal.input)
    }
  }

  requestToggleFolder(key: string): void {
    const prev = this.getSnapshot().folderToggleRequest
    this.patch({ folderToggleRequest: { seq: (prev?.seq ?? 0) + 1, key } })
  }

  requestOpenPackageVariables(projectId: string | undefined, packageId: string, packageName: string): void {
    const prev = this.getSnapshot().openVariablesRequest
    this.workspace?.switchTo('ssis')
    this.patch({
      openVariablesRequest: {
        seq: (prev?.seq ?? 0) + 1,
        ...(projectId ? { projectId } : {}),
        packageId,
        packageName
      }
    })
  }

  async refreshProject(projectId: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.refreshProject) return
    await this.runBusy(async () => {
      const workspace = unwrap(await ssis.refreshProject!(projectId))
      this.applyWorkspace(workspace)
      await this.refreshConnections(projectId)
      this.patch({ notice: 'Refreshed project items.' })
    })
  }

  async createPackage(input: SsisCreatePackageInput): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.createPackage) return
    await this.runBusy(async () => {
      const res = unwrap(await ssis.createPackage!(input))
      this.applyWorkspace(res.workspace)
      this.patch({
        packageNameModal: null,
        deleteConfirmModal: null,
        selectedNodeKey: `pkg:${input.projectId}:${res.packageId}`,
        notice: `Created package "${res.packageName}".`
      })
      this.openPackage({ id: res.packageId, name: res.packageName, projectId: input.projectId })
    })
  }

  async addExistingPackage(projectId: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.addExistingPackageDialog) return
    await this.runBusy(async () => {
      const res = unwrap(await ssis.addExistingPackageDialog!(projectId))
      if (!res) return
      this.applyWorkspace(res.workspace)
      this.patch({
        selectedNodeKey: `pkg:${projectId}:${res.packageId}`,
        notice: `Added package "${res.packageName}".`
      })
      this.openPackage({ id: res.packageId, name: res.packageName, projectId })
    })
  }

  async renamePackage(input: SsisRenamePackageInput): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.renamePackage) return
    const wasOpen = this.getSnapshot().openPackages.some(p => p.id === input.packageId)
    await this.runBusy(async () => {
      const res = unwrap(await ssis.renamePackage!(input))
      this.applyWorkspace(res.workspace)
      this.patch({
        packageNameModal: null,
        deleteConfirmModal: null,
        selectedNodeKey: `pkg:${input.projectId}:${res.packageId}`,
        notice: `Renamed package to "${res.packageName}".`
      })
      if (wasOpen) {
        this.openPackage({ id: res.packageId, name: res.packageName, projectId: input.projectId })
      }
    })
  }

  async duplicatePackage(input: SsisDuplicatePackageInput): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.duplicatePackage) return
    await this.runBusy(async () => {
      const res = unwrap(await ssis.duplicatePackage!(input))
      this.applyWorkspace(res.workspace)
      this.patch({
        selectedNodeKey: `pkg:${input.projectId}:${res.packageId}`,
        notice: `Duplicated package as "${res.packageName}".`
      })
    })
  }

  async deletePackage(projectId: string, packageId: string, packageName: string): Promise<boolean> {
    const ssis = this.api.ssisStudio
    if (!ssis?.deletePackage) return false
    let deleted = false
    await this.runBusy(async () => {
      const res = unwrap(await ssis.deletePackage!({ projectId, packageId }))
      this.applyWorkspace(res.workspace)
      this.patch({ notice: `Deleted package "${packageName}".` })
      deleted = true
    })
    return deleted
  }

  async setEntryPointPackage(projectId: string, packageId: string, packageName?: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.setEntryPointPackage) return
    await this.runBusy(async () => {
      const workspace = unwrap(await ssis.setEntryPointPackage!({ projectId, packageId }))
      this.applyWorkspace(workspace)
      this.patch({ notice: packageName ? `Set "${packageName}" as project entry point.` : 'Updated project entry point.' })
    })
  }

  async resolveConnectionView(projectId: string, connectionSummaryId: string): Promise<SsisConnectionManagerView | undefined> {
    const matchFromList = (list: readonly SsisConnectionManagerView[]): SsisConnectionManagerView | undefined => {
      const direct = list.find(c => c.id === connectionSummaryId)
      if (direct) return direct
      const project = this.projectById(projectId)
      const summary = project?.connectionManagers.find(c => c.id === connectionSummaryId)
      if (!summary) return undefined
      const relLower = summary.relativePath.replaceAll('\\', '/').toLowerCase()
      return list.find(c =>
        c.scope === 'project' && (
          (c.relativePath && c.relativePath.replaceAll('\\', '/').toLowerCase() === relLower)
          || c.name.toLowerCase() === summary.name.toLowerCase()
        )
      )
    }
    const existing = this.getSnapshot().connectionsByProject[projectId]
    if (existing) {
      const found = matchFromList(existing)
      if (found) return found
    }
    await this.refreshConnections(projectId)
    const refreshed = this.getSnapshot().connectionsByProject[projectId] ?? []
    return matchFromList(refreshed)
  }

  openConnectionsTab(): void {
    this.workspace?.switchTo('ssis')
    this.patch({ activeTab: 'connections', error: '' })
    void this.refreshConnections()
  }

  openConnectionEditor(state: SsisConnectionEditorState): void {
    this.workspace?.switchTo('ssis')
    this.patch({ connectionEditor: state, error: '' })
  }

  closeConnectionEditor(): void {
    this.patch({ connectionEditor: null })
  }

  activeProjectId(): string | undefined {
    const { workspace, selectedNodeKey } = this.getSnapshot()
    if (workspace.kind === 'standalone') return workspace.standalonePackage?.id ?? workspace.solutionId
    if (selectedNodeKey) {
      const parts = selectedNodeKey.split(':')
      if (parts.length >= 2) {
        const match = workspace.projects.find(p => p.id === parts[1] && p.state === 'loaded')
        if (match) return match.id
      }
    }
    const startup = workspace.startupProjectId
      ? workspace.projects.find(p => p.id === workspace.startupProjectId && p.state === 'loaded')
      : undefined
    return startup?.id ?? workspace.projects.find(p => p.state === 'loaded')?.id
  }

  async refreshConnections(projectId?: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.listConnections || this.disposed) return
    const targetIds = projectId
      ? [projectId]
      : this.getSnapshot().workspace.kind === 'standalone'
        ? [this.getSnapshot().workspace.standalonePackage?.id ?? this.getSnapshot().workspace.solutionId].filter((id): id is string => !!id)
        : this.getSnapshot().workspace.projects.filter(p => p.state === 'loaded').map(p => p.id)
    if (targetIds.length === 0) return

    const seq = ++this.connectionsRefreshSeq
    this.patch({ connectionsLoading: true })
    try {
      const results = await Promise.all(targetIds.map(async id => ({ id, res: await ssis.listConnections!(id) })))
      if (this.disposed || seq !== this.connectionsRefreshSeq) return
      const fetched: Record<string, readonly SsisConnectionManagerView[]> = {}
      for (const { id, res } of results) {
        if (res.ok) fetched[id] = res.value
      }
      this.patch({ connectionsByProject: { ...this.getSnapshot().connectionsByProject, ...fetched } })
    } finally {
      if (!this.disposed && seq === this.connectionsRefreshSeq) this.patch({ connectionsLoading: false })
    }
  }

  private async refreshConnectionsForWorkspace(workspace: SsisWorkspaceSnapshot): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.listConnections || this.disposed) return
    const ids = workspace.kind === 'standalone'
      ? [workspace.standalonePackage?.id ?? workspace.solutionId].filter((id): id is string => !!id)
      : workspace.projects.filter(p => p.state === 'loaded').map(p => p.id)
    if (ids.length === 0) return
    const seq = ++this.connectionsRefreshSeq
    const results = await Promise.all(ids.map(async id => ({ id, res: await ssis.listConnections!(id) })))
    if (this.disposed || seq !== this.connectionsRefreshSeq) return
    const nextMap: Record<string, readonly SsisConnectionManagerView[]> = {}
    for (const { id, res } of results) {
      if (res.ok) nextMap[id] = res.value
    }
    this.patch({ connectionsByProject: nextMap })
  }

  async discardDraftConnectionSecret(projectId: string, ownerId: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.setSecret || this.disposed) return
    await ssis.setSecret({
      projectId,
      slotKind: 'connectionPassword',
      ownerId,
      secretName: 'Password',
      value: ''
    }).catch(() => {})
  }

  async saveConnection(input: SsisSaveConnectionManagerInput, pendingPassword?: string): Promise<SsisConnectionManagerView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.saveConnection) throw new Error('SSIS Studio IPC is unavailable.')
    if (pendingPassword && pendingPassword.length > 0 && !input.clearPassword && input.secretSlotOwnerId) {
      unwrap(await ssis.setSecret({
        projectId: input.projectId,
        slotKind: 'connectionPassword',
        ownerId: input.secretSlotOwnerId,
        secretName: 'Password',
        value: pendingPassword
      }))
    }
    const saved = unwrap(await ssis.saveConnection(input))
    if (!this.disposed) {
      await this.refreshConnections(input.projectId)
      this.patch({ notice: `Saved connection manager "${saved.name}".` })
    }
    return saved
  }

  async deleteConnection(input: SsisDeleteConnectionManagerInput): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.deleteConnection) return
    await this.runBusy(async () => {
      unwrap(await ssis.deleteConnection!(input))
      const nextTests = { ...this.getSnapshot().testResults }
      delete nextTests[input.connectionManagerId]
      this.patch({ testResults: nextTests })
      await this.refreshConnections(input.projectId)
    })
  }

  async moveConnectionScope(input: SsisMoveConnectionScopeInput): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.moveConnectionScope) return
    await this.runBusy(async () => {
      const moved = unwrap(await ssis.moveConnectionScope!(input))
      await this.refreshConnections(input.projectId)
      this.patch({
        notice: moved.scope === 'project'
          ? `Promoted "${moved.name}" to Project scope (.conmgr).`
          : `Demoted "${moved.name}" to Package scope (${moved.packageName ?? 'package'}).`
      })
    })
  }

  async testConnection(input: SsisTestConnectionInput, pendingPassword?: string): Promise<SsisTestConnectionResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.testConnection) throw new Error('SSIS Studio IPC is unavailable.')
    if (pendingPassword && pendingPassword.length > 0 && input.draft && !input.draft.clearPassword && input.draft.secretSlotOwnerId) {
      unwrap(await ssis.setSecret({
        projectId: input.projectId,
        slotKind: 'connectionPassword',
        ownerId: input.draft.secretSlotOwnerId,
        secretName: 'Password',
        value: pendingPassword
      }))
    }
    const id = input.connectionManagerId
    if (id) {
      this.patch({ testingConnectionIds: [...new Set([...this.getSnapshot().testingConnectionIds, id])] })
    }
    try {
      const result = unwrap(await ssis.testConnection(input))
      if (!this.disposed && id) {
        this.patch({ testResults: { ...this.getSnapshot().testResults, [id]: result } })
      }
      return result
    } finally {
      if (!this.disposed && id) {
        this.patch({ testingConnectionIds: this.getSnapshot().testingConnectionIds.filter(item => item !== id) })
      }
    }
  }

  async testAllConnections(projectId?: string, subset?: readonly SsisConnectionManagerView[]): Promise<void> {
    const targetId = projectId ?? this.activeProjectId()
    const list = subset ?? (targetId ? (this.getSnapshot().connectionsByProject[targetId] ?? []) : [])
    for (const conn of list) {
      if (this.disposed) return
      await this.testConnection({
        projectId: conn.projectId,
        scope: conn.scope,
        ...(conn.packageId ? { packageId: conn.packageId } : {}),
        connectionManagerId: conn.id
      }).catch(() => {})
    }
  }

  async editConnectionExpression(conn: SsisConnectionManagerView, propertyName: string, currentExpression: string): Promise<void> {
    const hook = getExpressionEditorHook()
    if (!hook) {
      this.openConnectionEditor({ mode: 'edit', projectId: conn.projectId, connection: conn })
      return
    }
    const res = await openExpressionEditor({
      projectId: conn.projectId,
      ...(conn.packageId ? { packageId: conn.packageId } : {}),
      targetLabel: conn.name,
      propertyName,
      initialExpression: currentExpression
    })
    if (this.disposed || !res.accepted) return
    const trimmed = res.expression.trim()
    const nextExpressions = [
      ...conn.propertyExpressions.filter(item => item.name !== propertyName),
      ...(trimmed ? [{ name: propertyName, expression: trimmed }] : [])
    ]
    try {
      await this.saveConnection({
        projectId: conn.projectId,
        scope: conn.scope,
        ...(conn.packageId ? { packageId: conn.packageId } : {}),
        originalId: conn.id,
        name: conn.name,
        creationName: conn.creationName,
        ...(conn.description ? { description: conn.description } : {}),
        delayValidation: conn.delayValidation,
        retainSameConnection: conn.retainSameConnection,
        connectionString: conn.sanitizedConnectionString,
        secretSlotOwnerId: conn.secretSlotOwnerId,
        propertyExpressions: nextExpressions
      })
    } catch (error) {
      if (!this.disposed) {
        this.patch({ error: error instanceof Error ? error.message : 'Failed to save connection expression.' })
      }
    }
  }

  async openInSqlWorkbench(input: SsisOpenInSqlWorkbenchInput): Promise<SsisSqlWorkbenchBridgePlan | undefined> {
    const openBridge = this.api.ssisStudio?.openInSqlWorkbench
    if (!openBridge) return undefined
    return this.runBusy(async () => {
      const plan = unwrap(await openBridge(input))
      this.workspace?.switchTo('sql')
      this.events?.emit({ type: 'ssis.openInSqlWorkbench', plan })
      return plan
    })
  }

  openPackage(pkg: SsisOpenPackageRef): void {
    this.workspace?.switchTo('ssis')
    const cur = this.getSnapshot()
    const existing = cur.openPackages.find(item => item.id === pkg.id)
    const openPackages = existing
      ? (existing.name === pkg.name && existing.projectId === pkg.projectId
          ? cur.openPackages
          : cur.openPackages.map(item => (item.id === pkg.id ? pkg : item)))
      : [...cur.openPackages, pkg]
    this.patch({
      openPackages,
      activePackageId: pkg.id,
      activePanelId: `ssis-pkg-${pkg.id}`,
      packageActivationSeq: cur.packageActivationSeq + 1
    })
  }

  /** Updates activePackageId when Dockview switches active panels without forcing panel re-activation. */
  syncActivePackageFromDock(packageId: string | null): void {
    const cur = this.getSnapshot()
    if (cur.activePackageId === packageId) return
    if (packageId && !cur.openPackages.some(p => p.id === packageId)) return
    this.patch({ activePackageId: packageId })
  }

  closePackage(packageId: string): void {
    this.detachActiveDataViewers(packageId)
    this.scrubDataViewers(packageId)
    const cur = this.getSnapshot()
    const openPackages = cur.openPackages.filter(item => item.id !== packageId)
    const activePackageId = cur.activePackageId === packageId ? (openPackages[openPackages.length - 1]?.id ?? null) : cur.activePackageId
    const activePanelId = cur.activePanelId === `ssis-pkg-${packageId}`
      ? (activePackageId ? `ssis-pkg-${activePackageId}` : null)
      : cur.activePanelId
    this.patch({ openPackages, activePackageId, activePanelId })
  }

  async closePackageGuarded(packageId: string): Promise<boolean> {
    const dfPrefix = `df:${packageId}:`
    const docs = this.getSnapshot().dirtyDocuments.filter(doc => doc.id === `pkg:${packageId}` || doc.id.startsWith(dfPrefix))
    try {
      const ok = await this.confirmDirtyDocs(docs)
      if (!ok || this.disposed) return false
    } catch (error) {
      this.patch({ error: error instanceof Error ? error.message : 'Could not close package.' })
      return false
    }
    this.closePackage(packageId)
    return true
  }

  async loadPackageGraph(packageId: string): Promise<SsisPackageGraphDto> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const loaded = unwrap(await ssis.loadPackageGraph(packageId))
    if (!this.disposed) {
      this.packageNodeMetaByPackage.set(
        packageId,
        indexPackageExecutablesMeta(loaded.executables, {
          dtsId: loaded.dtsId,
          refId: loaded.refId,
          packageName: loaded.packageName
        })
      )
    }
    return loaded
  }

  async savePackageGraph(input: SsisSavePackageGraphInput): Promise<SsisSavePackageGraphResult> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const saved = unwrap(await ssis.savePackageGraph(input))
    if (!this.disposed) {
      const existingRoot = this.packageNodeMetaByPackage.get(input.packageId)?.get('package')
      this.packageNodeMetaByPackage.set(
        input.packageId,
        indexPackageExecutablesMeta(input.executables, existingRoot ? {
          dtsId: existingRoot.executableId ?? undefined,
          refId: existingRoot.executablePath ?? undefined,
          packageName: existingRoot.executableName
        } : undefined)
      )
      this.markValidationStale(input.packageId)
    }
    return saved
  }

  private markValidationStale(packageId: string): void {
    const existing = this.getSnapshot().diagnosticsByPackage[packageId]
    if (!existing) return
    if (existing.validationDiagnostics.length === 0 && existing.validationStatus === 'idle') return
    if (existing.validationStale) return
    this.patchPackageDiagnostics(packageId, { validationStale: true })
  }

  async savePackageLayout(input: SsisSavePackageLayoutInput): Promise<SsisSavePackageLayoutResult> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.savePackageLayout(input))
  }

  async loadDataFlow(input: SsisLoadDataFlowInput): Promise<SsisDataFlowGraphDto> {
    const ssis = this.api.ssisStudio
    if (!ssis?.loadDataFlow) throw new Error('SSIS Studio Data Flow IPC is unavailable.')
    return unwrap(await ssis.loadDataFlow(input))
  }

  async saveDataFlow(input: SsisSaveDataFlowInput): Promise<SsisSaveDataFlowResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.saveDataFlow) throw new Error('SSIS Studio Data Flow IPC is unavailable.')
    const saved = unwrap(await ssis.saveDataFlow(input))
    if (!this.disposed) this.markValidationStale(input.packageId)
    return saved
  }

  async refreshMetadata(input: SsisRefreshMetadataInput): Promise<SsisRefreshMetadataResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.refreshMetadata) throw new Error('SSIS Studio Metadata Refresh IPC is unavailable.')
    return unwrap(await ssis.refreshMetadata(input))
  }

  async planSchemaPropagation(input: SsisPlanSchemaPropagationInput): Promise<SsisPlanSchemaPropagationResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.planSchemaPropagation) throw new Error('SSIS Studio Schema Propagation IPC is unavailable.')
    return unwrap(await ssis.planSchemaPropagation(input))
  }

  async applySchemaPropagation(input: SsisApplySchemaPropagationInput): Promise<SsisApplySchemaPropagationResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.applySchemaPropagation) throw new Error('SSIS Studio Schema Propagation IPC is unavailable.')
    return unwrap(await ssis.applySchemaPropagation(input))
  }

  openUnlockModal(projectId: string): void {
    this.workspace?.switchTo('ssis')
    this.patch({ unlockModalProjectId: projectId, error: '' })
  }
  closeUnlockModal(): void { this.patch({ unlockModalProjectId: null }) }

  openVaultModal(): void {
    this.workspace?.switchTo('ssis')
    this.patch({ vaultModalOpen: true, error: '' })
    void this.refreshVault()
  }
  closeVaultModal(): void { this.patch({ vaultModalOpen: false }) }

  openNewProjectModal(mode?: 'newSolution' | 'addToSolution'): void {
    this.workspace?.switchTo('ssis')
    const hasSolution = this.getSnapshot().workspace.kind === 'solution'
    const resolved = mode === 'addToSolution' && hasSolution ? 'addToSolution' : (mode ?? (hasSolution ? 'addToSolution' : 'newSolution'))
    this.patch({ newProjectModalOpen: true, newProjectMode: resolved, error: '' })
  }
  closeNewProjectModal(): void { this.patch({ newProjectModalOpen: false }) }

  projectById(projectId: string): SsisProjectSummary | undefined {
    return this.getSnapshot().workspace.projects.find(project => project.id === projectId)
  }

  async openSolution(): Promise<SsisWorkspaceSnapshot | undefined> {
    const ssis = this.api.ssisStudio
    if (!ssis) return undefined
    this.workspace?.switchTo('ssis')
    return this.runBusy(async () => {
      if (this.getSnapshot().workspace.kind !== 'none') {
        if (!await this.confirmActiveExecutions()) return undefined
        if (!await this.confirmDirty(undefined, { commitDiscard: false })) return undefined
      }
      const opened = unwrap(await ssis.openSolutionDialog())
      if (opened) {
        this.dirtyMap.clear()
        this.syncDirtyList()
        this.applyWorkspace(opened)
        await this.refreshSideLists()
      }
      return opened ?? undefined
    })
  }

  async openStandalone(): Promise<SsisWorkspaceSnapshot | undefined> {
    const ssis = this.api.ssisStudio
    if (!ssis) return undefined
    this.workspace?.switchTo('ssis')
    return this.runBusy(async () => {
      if (this.getSnapshot().workspace.kind !== 'none') {
        if (!await this.confirmActiveExecutions()) return undefined
        if (!await this.confirmDirty(undefined, { commitDiscard: false })) return undefined
      }
      const opened = unwrap(await ssis.openStandaloneDialog())
      if (opened) {
        this.dirtyMap.clear()
        this.syncDirtyList()
        this.applyWorkspace(opened)
        await this.refreshSideLists()
      }
      return opened ?? undefined
    })
  }

  async openRecent(id: string): Promise<SsisWorkspaceSnapshot | undefined> {
    const ssis = this.api.ssisStudio
    if (!ssis) return undefined
    this.workspace?.switchTo('ssis')
    return this.runBusy(async () => {
      if (this.getSnapshot().workspace.kind !== 'none') {
        if (!await this.confirmActiveExecutions()) return undefined
        if (!await this.confirmDirty(undefined, { commitDiscard: false })) return undefined
      }
      const opened = unwrap(await ssis.openRecent(id))
      if (opened) {
        this.dirtyMap.clear()
        this.syncDirtyList()
        this.applyWorkspace(opened)
        await this.refreshSideLists()
      }
      return opened ?? undefined
    })
  }

  /**
   * Opens SSIS files received from OS drag-and-drop, CLI arguments, second-instance launch, or macOS open-file.
   * Always routes through active-run + dirty guards BEFORE switching workspaces (Option A), and discards unused main tokens.
   */
  async openLaunchFiles(files: readonly OpenSsisLaunchFile[]): Promise<void> {
    if (this.disposed || files.length === 0) return
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio is unavailable in this session.')
    const discardUnused = (keepToken?: string) => {
      const tokens = files.filter(f => f.kind !== 'ispac' && f.token !== keepToken).map(f => f.token)
      if (tokens.length > 0 && ssis.discardLaunchFiles) void ssis.discardLaunchFiles(tokens).catch(() => {})
    }
    if (this.workspace && this.workspace.ssisEnabled === false) {
      discardUnused()
      throw new Error('Enable SSIS Studio in Tools › Options to open SSIS files.')
    }
    const priority: Readonly<Record<OpenSsisLaunchFile['kind'], number>> = { solution: 0, project: 1, package: 2, ispac: 3 }
    const primary = [...files].sort((a, b) => priority[a.kind] - priority[b.kind])[0]
    if (!primary) return
    if (primary.kind === 'ispac') {
      // Opening ImportSsisdbModal is non-destructive; importProject() guards dirty docs and active runs on commit.
      if (this.workspace && !this.workspace.switchTo('ssis')) {
        discardUnused()
        throw new Error('Enable SSIS Studio in Tools › Options to open SSIS files.')
      }
      discardUnused()
      this.stagedLaunchIspac = { fileId: primary.token, displayName: primary.name, sizeBytes: primary.byteLength ?? 0 }
      this.openImportModal()
      this.patch({ notice: `Staged ${primary.name} for import — choose Local .ispac File and click Choose .ispac… in Import Project.` })
      return
    }
    if (!ssis.openLaunchFile) {
      discardUnused()
      throw new Error('SSIS Studio launch handoff is unavailable in this session.')
    }
    await this.runBusy(async () => {
      if (this.getSnapshot().workspace.kind !== 'none') {
        if (!await this.confirmActiveExecutions() || !await this.confirmDirty(undefined, { commitDiscard: false })) {
          discardUnused()
          return
        }
      }
      if (this.workspace && !this.workspace.switchTo('ssis')) {
        discardUnused()
        throw new Error('Enable SSIS Studio in Tools › Options to open SSIS files.')
      }
      discardUnused(primary.token)
      const opened = unwrap(await ssis.openLaunchFile!(primary.token))
      if (opened) {
        this.dirtyMap.clear()
        this.syncDirtyList()
        this.applyWorkspace(opened)
        await this.refreshSideLists()
      }
    })
  }

  /** Reopens the previously open SSIS solution/project/package from a Hot-Exit opaque token validated by Main. */
  async restoreSessionWorkspace(token: string, displayName?: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis || this.disposed || !token) return
    const discard = () => {
      if (ssis.discardSessionRestore) void ssis.discardSessionRestore(token).catch(() => {})
    }
    if (this.workspace && this.workspace.ssisEnabled === false) {
      discard()
      return
    }
    if (this.getSnapshot().workspace.kind !== 'none') {
      discard()
      return
    }
    if (!ssis.restoreSessionWorkspace) {
      discard()
      return
    }
    const seq = ++this.restoreSeq
    const label = displayName?.trim() || 'SSIS workspace'
    this.patch({ restoringWorkspaceName: label })
    try {
      // Yield until the first frame paints the app shell and restoring banner before starting disk/XML work.
      await waitForNextPaint()
      if (this.disposed || this.restoreSeq !== seq || this.getSnapshot().workspace.kind !== 'none') {
        discard()
        return
      }
      const res = await ssis.restoreSessionWorkspace(token)
      if (this.disposed) return
      if (!res.ok) {
        this.patch({ error: res.error })
        return
      }
      if (res.value) {
        this.dirtyMap.clear()
        this.syncDirtyList()
        this.applyWorkspace(res.value)
        await this.refreshSideLists()
      }
    } catch {
      // Lightweight Hot-Exit restore failures degrade cleanly without blocking startup.
    } finally {
      if (!this.disposed && this.restoreSeq === seq && this.getSnapshot().restoringWorkspaceName !== null) {
        this.patch({ restoringWorkspaceName: null })
      }
    }
  }

  async pinRecent(id: string, pinned: boolean): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      const next = unwrap(await ssis.pinRecent(id, pinned))
      this.patch({ recent: next })
    })
  }

  async removeRecent(id: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      const next = unwrap(await ssis.removeRecent(id))
      this.patch({ recent: next })
    })
  }

  async closeSolution(): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis || this.getSnapshot().workspace.kind === 'none') return
    await this.runBusy(async () => {
      if (!await this.confirmActiveExecutions()) return
      if (!await this.confirmDirty(undefined, { commitDiscard: false })) return
      await this.stopActiveExecutions()
      const next = unwrap(await ssis.closeSolution())
      this.dirtyMap.clear()
      this.syncDirtyList()
      this.applyWorkspace(next)
      this.patch({
        filter: '',
        selectedNodeKey: null,
        activePanelId: null,
        activeScriptSession: null,
        activeScriptDiagnostics: [],
        activeScriptBuildOutcome: null,
        perfByPackage: {},
        heatMapEnabledByPackage: {}
      })
    })
  }

  async loadProject(projectId: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      const next = unwrap(await ssis.loadProject(projectId))
      this.applyWorkspace(next)
      await this.refreshVault()
    })
  }

  async unloadProject(projectId: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      if (!await this.confirmActiveExecutions(projectId)) return
      if (!await this.confirmDirty(projectId, { commitDiscard: false })) return
      await this.stopActiveExecutions(projectId)
      const next = unwrap(await ssis.unloadProject(projectId))
      for (const [id, entry] of [...this.dirtyMap.entries()]) {
        if (entry.doc.projectId === projectId) this.dirtyMap.delete(id)
      }
      this.syncDirtyList()
      this.applyWorkspace(next)
    })
  }

  async unlockProject(input: SsisUnlockProjectInput): Promise<SsisUnlockProjectResult> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const result = unwrap(await ssis.unlockProject(input))
    if (!this.disposed) {
      this.applyWorkspace(result.workspace)
      if (result.warning) this.patch({ notice: result.warning })
      await this.refreshVault()
    }
    return result
  }

  async setStartupProject(projectId: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      const next = unwrap(await ssis.setStartupProject(projectId))
      this.applyWorkspace(next)
    })
  }

  async trustWorkspace(projectId?: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      const next = unwrap(await ssis.trustWorkspace(projectId))
      this.applyWorkspace(next)
    })
  }

  async revokeTrust(projectId?: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      const next = unwrap(await ssis.revokeTrust(projectId))
      this.applyWorkspace(next)
    })
  }

  async pickProjectFolder(): Promise<SsisPickedFolder | null> {
    const ssis = this.api.ssisStudio
    if (!ssis) return null
    return unwrap(await ssis.pickProjectFolder())
  }

  async createProject(input: SsisCreateProjectInput): Promise<SsisWorkspaceSnapshot> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const replacesWorkspace = input.mode === 'newSolution' && this.getSnapshot().workspace.kind !== 'none'
    if (replacesWorkspace && !await this.confirmActiveExecutions()) {
      throw new Error('Cancelled: stop running SSIS packages first.')
    }
    if (replacesWorkspace && !await this.confirmDirty(undefined, { commitDiscard: false })) {
      throw new Error('Cancelled: save or discard unsaved SSIS Studio changes first.')
    }
    const next = unwrap(await ssis.createProject(input))
    if (!this.disposed) {
      if (replacesWorkspace) {
        this.dirtyMap.clear()
        this.syncDirtyList()
      }
      this.applyWorkspace(next)
      this.patch({ newProjectModalOpen: false })
      await this.refreshSideLists()
    }
    return next
  }

  async refreshVault(): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    const result = await ssis.listVault()
    if (!this.disposed && result.ok) this.patch({ vault: result.value })
  }

  async forgetProjectPassword(entryId: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      const snap = this.getSnapshot()
      const vaultEntry = snap.vault.entries.find(e => e.id === entryId)
      const matchingProject = vaultEntry
        ? snap.workspace.projects.find(p => p.projectKey === vaultEntry.projectKey || p.name === vaultEntry.projectName)
        : undefined
      // Only confirm active runs & dirty docs for the affected open project (do not prompt for unrelated open workspaces when forgetting a closed solution's vault entry).
      if (matchingProject && !await this.confirmActiveExecutions(matchingProject.id)) return
      if (matchingProject && !await this.confirmDirty(matchingProject.id, { commitDiscard: false })) return
      if (matchingProject) await this.stopActiveExecutions(matchingProject.id)
      const next = unwrap(await ssis.forgetProjectPassword(entryId))
      if (matchingProject) {
        for (const [id, entry] of [...this.dirtyMap.entries()]) {
          if (entry.doc.projectId === matchingProject.id) this.dirtyMap.delete(id)
        }
        this.syncDirtyList()
      }
      this.applyWorkspace(next)
      await this.refreshVault()
    })
  }

  async clearVault(): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      if (!await this.confirmActiveExecutions()) return
      if (!await this.confirmDirty(undefined, { commitDiscard: false })) return
      await this.stopActiveExecutions()
      const next = unwrap(await ssis.clearVault())
      this.dirtyMap.clear()
      this.syncDirtyList()
      this.applyWorkspace(next)
      await this.refreshVault()
    })
  }

  async setSecret(input: SsisSetSecretInput): Promise<boolean> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const res = unwrap(await ssis.setSecret(input))
    return res.stored
  }

  async getProjectParams(projectId: string): Promise<SsisProjectParamsSnapshot> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.getProjectParams(projectId))
  }

  async saveProjectParams(input: SsisSaveProjectParamsInput): Promise<SsisProjectParamsSnapshot> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.saveProjectParams(input))
  }

  async getPackageVariables(projectId: string | undefined, packageId: string): Promise<SsisPackageVariablesSnapshot> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.getPackageVariables({ ...(projectId ? { projectId } : {}), packageId }))
  }

  async savePackageVariables(input: SsisSavePackageVariablesInput): Promise<SsisPackageVariablesSnapshot> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.savePackageVariables(input))
  }

  async evaluateExpression(input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.evaluateExpression(input))
  }

  async openScript(
    input: SsisScriptOpenInput,
    options?: { readonly forceReopen?: boolean }
  ): Promise<SsisScriptEditorSession | undefined> {
    const ssis = this.api.ssisStudio
    if (!ssis?.openScript) return undefined
    this.workspace?.switchTo('ssis')
    const ownerKey = input.projectId ?? input.packageId ?? ''
    const current = this.getSnapshot().activeScriptSession
    const sameSession = Boolean(
      current
      && current.projectId === ownerKey
      && current.sourcePath === input.sourcePath
      && (!input.targetId || current.targetId === input.targetId)
    )
    if (!options?.forceReopen && sameSession && current) {
      if (this.getSnapshot().activePanelId !== 'ssis-script') {
        this.patch({ activePanelId: 'ssis-script' })
      }
      return current
    }
    const targetKey = `${ownerKey}\0${input.sourcePath}`
    if (this.openingScriptKey === targetKey) return undefined
    this.openingScriptKey = targetKey
    try {
      return await this.runBusy(async () => {
        const prev = this.getSnapshot().activeScriptSession
        if (prev) {
          const prevMatches = prev.projectId === ownerKey
            && prev.sourcePath === input.sourcePath
            && (!input.targetId || prev.targetId === input.targetId)
          if (!options?.forceReopen && prevMatches) {
            if (this.getSnapshot().activePanelId !== 'ssis-script') {
              this.patch({ activePanelId: 'ssis-script' })
            }
            return prev
          }
          if (!await this.confirmDirtyScript(prev.sessionId)) return undefined
          if (ssis.closeScriptSession) {
            await ssis.closeScriptSession({ sessionId: prev.sessionId }).catch(() => {})
          }
        }
        const opened = unwrap(await ssis.openScript!(input))
        this.patch({ activeScriptSession: opened, activeScriptDiagnostics: [], activeScriptBuildOutcome: null, activePanelId: 'ssis-script' })
        return opened
      })
    } finally {
      if (this.openingScriptKey === targetKey) this.openingScriptKey = null
    }
  }

  setActiveScriptSession(
    session: SsisScriptEditorSession | null,
    diagnostics: readonly ScriptLangDiagnosticItem[] = [],
    buildOutcome: SsisScriptTierABuildOutcome | null = null
  ): void {
    const cur = this.getSnapshot()
    const activePanelId = session ? 'ssis-script' : (cur.activePanelId === 'ssis-script' ? (cur.activePackageId ? `ssis-pkg-${cur.activePackageId}` : null) : cur.activePanelId)
    this.patch({ activeScriptSession: session, activeScriptDiagnostics: diagnostics, activeScriptBuildOutcome: buildOutcome, activePanelId })
  }

  async closeScript(): Promise<boolean> {
    const prev = this.getSnapshot().activeScriptSession
    if (!prev) return true
    if (!await this.confirmDirtyScript(prev.sessionId)) return false
    const ssis = this.api.ssisStudio
    const cur = this.getSnapshot()
    const activePanelId = cur.activePanelId === 'ssis-script' ? (cur.activePackageId ? `ssis-pkg-${cur.activePackageId}` : null) : cur.activePanelId
    this.patch({ activeScriptSession: null, activeScriptDiagnostics: [], activeScriptBuildOutcome: null, activePanelId })
    if (ssis?.closeScriptSession) {
      await ssis.closeScriptSession({ sessionId: prev.sessionId }).catch(() => {})
    }
    return true
  }

  /** Connects LongRunService so active local SSIS runs register `ssis.localRun` (scope: 'local'), guarding window close/reload without blocking Restart SQL Backend. */
  useLongRuns(longRuns: Pick<LongRunService, 'begin'>): Disposable {
    this.longRunsService = longRuns
    return {
      dispose: () => {
        if (this.longRunsService === longRuns) this.longRunsService = undefined
        this.releaseAllLocalLongRuns()
      }
    }
  }

  private trackLocalLongRun(runId: string, packageName: string): void {
    if (!this.longRunsService || this.activeLocalLongRuns.has(runId)) return
    const handle = this.longRunsService.begin({
      kind: 'ssis.localRun',
      connectionId: '',
      server: packageName || 'SSIS Package',
      scope: 'local'
    })
    this.activeLocalLongRuns.set(runId, handle)
  }

  private releaseLocalLongRun(runId: string): void {
    const handle = this.activeLocalLongRuns.get(runId)
    if (!handle) return
    this.activeLocalLongRuns.delete(runId)
    handle.dispose()
  }

  private releaseAllLocalLongRuns(): void {
    for (const handle of this.activeLocalLongRuns.values()) handle.dispose()
    this.activeLocalLongRuns.clear()
  }

  private ensureLivePerfTracker(
    packageId: string,
    runId: string,
    packageName: string,
    startedAtMs: number,
    status: 'starting' | 'paused' | 'running'
  ): LivePerfRunTracker {
    const existing = this.livePerfRunsByPackage.get(packageId)
    if (existing && existing.runId === runId) {
      if (packageName) existing.packageName = packageName
      existing.status = status
      return existing
    }
    const created: LivePerfRunTracker = {
      runId,
      packageId,
      packageName,
      startedAtMs,
      status,
      spans: [],
      activeByNodeKey: new Map(),
      iterCountByNodeKey: new Map(),
      totalSpanCount: 0,
      spansTruncated: false
    }
    this.livePerfRunsByPackage.set(packageId, created)
    return created
  }

  private resolveLiveNodeMeta(packageId: string, keys: readonly (string | undefined)[]): LiveNodeMeta | undefined {
    const table = this.packageNodeMetaByPackage.get(packageId)
    if (!table) return undefined
    for (const raw of keys) {
      if (!raw) continue
      const trimmed = raw.trim().toLowerCase()
      if (!trimmed) continue
      const direct = table.get(trimmed)
      if (direct) return direct
      const stripped = trimmed.replace(/^\\+|\\+$/g, '')
      const byStripped = table.get(stripped)
      if (byStripped) return byStripped
    }
    return undefined
  }

  private buildLiveSnapshotFromTracker(
    tracker: LivePerfRunTracker,
    pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>,
    nowMs = Date.now()
  ): SsisPerfSnapshot {
    const spanInputs: SsisLivePerfSpanInput[] = tracker.spans.map(s => ({
      spanId: s.spanId,
      nodeId: s.nodeId,
      parentNodeId: s.parentNodeId,
      executableId: s.executableId,
      executableName: s.executableName,
      executablePath: s.executablePath,
      kind: s.kind,
      status: s.status,
      startedAtMs: s.startedAtMs,
      endedAtMs: s.endedAtMs,
      durationMs: s.durationMs,
      iterationIndex: s.iterationIndex,
      rowsProcessed: s.rowsProcessed,
      ...(s.hostOrigin ? { hostOrigin: s.hostOrigin } : {})
    }))
    return buildLiveLocalPerfSnapshot({
      packageId: tracker.packageId,
      packageName: tracker.packageName,
      runId: tracker.runId,
      status: tracker.status,
      startedAtMs: tracker.startedAtMs,
      nowMs,
      spans: spanInputs,
      spansTruncated: tracker.spansTruncated,
      totalSpanCount: tracker.totalSpanCount,
      pathRowCounts
    })
  }

  private buildFinalFallbackPerfSnapshot(
    tracker: LivePerfRunTracker,
    status: 'succeeded' | 'failed' | 'cancelled',
    elapsedMs: number,
    pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>
  ): SsisPerfSnapshot {
    const finalSpans: SsisExecutionSpan[] = []
    const aggByNode = new Map<string, {
      nodeId: string
      parentNodeId?: string
      executableId?: string
      executableName: string
      executablePath?: string
      kind: string
      status: 'succeeded' | 'failed' | 'cancelled'
      minStartMs: number
      maxEndMs: number
      totalDurationMs: number
      executionCount: number
      hostOrigin?: string
    }>()

    for (const s of tracker.spans) {
      if (s.status === 'skipped') continue
      const finalStatus: 'succeeded' | 'failed' | 'cancelled' = s.status === 'running' ? status : s.status
      const start = Math.max(0, Math.round(s.startedAtMs))
      const end = s.status === 'running'
        ? Math.max(start, Math.round(elapsedMs))
        : Math.max(start, Math.round(s.endedAtMs ?? (start + (s.durationMs ?? 0))))
      const dur = s.status === 'running'
        ? Math.max(0, end - start)
        : Math.max(0, Math.round(s.durationMs ?? (end - start)))
      finalSpans.push({
        spanId: s.spanId,
        nodeId: s.nodeId,
        ...(s.parentNodeId ? { parentNodeId: s.parentNodeId } : {}),
        ...(s.executableId ? { executableId: s.executableId } : {}),
        executableName: s.executableName,
        ...(s.executablePath ? { executablePath: s.executablePath } : {}),
        kind: s.kind,
        status: finalStatus,
        startedAtMs: start,
        endedAtMs: end,
        durationMs: dur,
        iterationIndex: s.iterationIndex,
        ...(s.hostOrigin ? { hostOrigin: s.hostOrigin } : {})
      })
      const key = s.nodeId.toLowerCase()
      const existing = aggByNode.get(key)
      if (!existing) {
        aggByNode.set(key, {
          nodeId: s.nodeId,
          ...(s.parentNodeId ? { parentNodeId: s.parentNodeId } : {}),
          ...(s.executableId ? { executableId: s.executableId } : {}),
          executableName: s.executableName,
          ...(s.executablePath ? { executablePath: s.executablePath } : {}),
          kind: s.kind,
          status: finalStatus,
          minStartMs: start,
          maxEndMs: end,
          totalDurationMs: dur,
          executionCount: 1,
          ...(s.hostOrigin ? { hostOrigin: s.hostOrigin } : {})
        })
      } else {
        if (start < existing.minStartMs) existing.minStartMs = start
        if (end > existing.maxEndMs) existing.maxEndMs = end
        existing.totalDurationMs += dur
        existing.executionCount += 1
        if (s.hostOrigin && (!existing.hostOrigin || s.hostOrigin.startsWith('Remote:'))) existing.hostOrigin = s.hostOrigin
        if (finalStatus === 'failed') existing.status = 'failed'
        else if (existing.status !== 'failed') existing.status = finalStatus
      }
    }

    const nodeStats: SsisNodePerfStat[] = [...aggByNode.values()]
    return buildLocalPerfSnapshot({
      packageId: tracker.packageId,
      packageName: tracker.packageName,
      runId: tracker.runId,
      status,
      elapsedMs,
      spans: finalSpans,
      nodeStats,
      spansTruncated: tracker.spansTruncated,
      totalSpanCount: tracker.totalSpanCount,
      pathRowCounts
    })
  }

  private hydrateActiveExecutions(active: readonly SsisActiveExecutionSnapshot[]): void {
    const curSnap = this.getSnapshot()
    const nextMap = { ...curSnap.executionsByPackage }
    const nextPerf = { ...curSnap.perfByPackage }
    let perfUpdated = false
    for (const snap of active) {
      const startedAtMs = Date.parse(snap.startedAt) || Date.now()
      nextMap[snap.packageId] = {
        runId: snap.runId,
        packageId: snap.packageId,
        packageName: snap.packageName,
        scope: snap.scope,
        status: snap.status,
        targetBand: snap.targetBand,
        startedAtMs,
        ...(snap.ssisHostPid !== undefined ? { ssisHostPid: snap.ssisHostPid } : {}),
        ...(snap.scriptProxyPid !== undefined ? { scriptProxyPid: snap.scriptProxyPid } : {}),
        ...(snap.pauseMessage ? { pauseMessage: snap.pauseMessage } : {}),
        nodeStatuses: {},
        pathRowCounts: {},
        logs: [],
        errorCount: 0,
        warningCount: 0,
        droppedCount: 0
      }
      if (snap.status === 'starting' || snap.status === 'paused' || snap.status === 'running') {
        this.trackLocalLongRun(snap.runId, snap.packageName)
        const tracker = this.ensureLivePerfTracker(snap.packageId, snap.runId, snap.packageName, startedAtMs, snap.status)
        nextPerf[snap.packageId] = this.buildLiveSnapshotFromTracker(tracker)
        perfUpdated = true
      }
    }
    this.patch({
      executionsByPackage: nextMap,
      ...(perfUpdated ? { perfByPackage: nextPerf } : {})
    })
  }

  async startLocalExecution(input: SsisStartExecutionInput, packageName: string): Promise<SsisStartExecutionResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.startExecution) {
      return {
        supported: false,
        reason: 'host-unavailable',
        message: 'Local SSIS execution bridge is unavailable in this session.'
      }
    }
    const attached = input.dataViewers ?? this.getSnapshot().attachedViewersByPackage[input.packageId]
    const effectiveInput: SsisStartExecutionInput = attached && attached.length > 0
      ? { ...input, dataViewers: attached }
      : input
    // Scrub previous run's renderer viewer buffers for this package on new run start.
    const prevLive = this.getSnapshot().liveViewersByPackage
    if (prevLive[input.packageId]) {
      const nextLive = { ...prevLive }
      delete nextLive[input.packageId]
      this.patch({ liveViewersByPackage: nextLive })
    }
    const result = unwrap(await ssis.startExecution(effectiveInput))
    if (this.disposed) return result
    if (result.supported) {
      const curSnap = this.getSnapshot()
      const existing = curSnap.executionsByPackage[input.packageId]
      const alreadyTerminal = !!existing
        && existing.runId === result.runId
        && (existing.status === 'succeeded' || existing.status === 'failed' || existing.status === 'cancelled')
      // Guard against fast completion where `completed` arrived over onExecutionEvent before invoke resolved.
      if (!alreadyTerminal) {
        this.trackLocalLongRun(result.runId, result.packageName || packageName)
      }
      // Preserve early events if main already emitted them before the invoke promise resolved.
      if (!existing || existing.runId !== result.runId) {
        const startedAtMs = Date.now()
        const effectiveName = result.packageName || packageName
        const tracker = this.ensureLivePerfTracker(input.packageId, result.runId, effectiveName, startedAtMs, 'starting')
        const livePerfSnapshot = this.buildLiveSnapshotFromTracker(tracker, undefined, startedAtMs)
        this.patch({
          executionsByPackage: {
            ...curSnap.executionsByPackage,
            [input.packageId]: {
              runId: result.runId,
              packageId: input.packageId,
              packageName: effectiveName,
              scope: result.scope,
              status: 'starting',
              targetBand: result.targetBand,
              startedAtMs,
              nodeStatuses: {},
              pathRowCounts: {},
              logs: [],
              errorCount: 0,
              warningCount: 0,
              droppedCount: 0
            }
          },
          perfByPackage: {
            ...curSnap.perfByPackage,
            [input.packageId]: livePerfSnapshot
          }
        })
      }
    }
    return result
  }

  async resumeLocalExecution(runId: string): Promise<SsisResumeExecutionResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.resumeExecution) return { runId, resumed: false, found: false }
    return unwrap(await ssis.resumeExecution({ runId }))
  }

  async stopLocalExecution(runId: string): Promise<SsisStopExecutionResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.stopExecution) return { runId, stopped: false, found: false }
    return unwrap(await ssis.stopExecution({ runId }))
  }

  toggleAttachedDataViewer(packageId: string, spec: SsisDataViewerAttachSpec): boolean {
    const cur = this.getSnapshot().attachedViewersByPackage[packageId] ?? []
    const existing = cur.find(item => item.pathId === spec.pathId && item.taskId === spec.taskId)
    let next: readonly SsisDataViewerAttachSpec[]
    let attached: boolean
    if (existing) {
      next = cur.filter(item => !(item.pathId === spec.pathId && item.taskId === spec.taskId))
      attached = false
    } else {
      if (cur.length >= ssisDataViewerLimits.maxViewersPerRun) {
        this.patch({ error: `At most ${ssisDataViewerLimits.maxViewersPerRun} Data Viewers may be attached per package run.` })
        return false
      }
      next = [...cur, spec]
      attached = true
    }
    this.patch({
      attachedViewersByPackage: {
        ...this.getSnapshot().attachedViewersByPackage,
        [packageId]: next
      }
    })
    return attached
  }

  detachAttachedDataViewer(packageId: string, pathId: string): void {
    const cur = this.getSnapshot().attachedViewersByPackage[packageId]
    if (!cur) return
    const next = cur.filter(item => item.pathId !== pathId)
    this.patch({
      attachedViewersByPackage: {
        ...this.getSnapshot().attachedViewersByPackage,
        [packageId]: next
      }
    })
  }

  async controlDataViewer(input: SsisDataViewerControlInput): Promise<SsisDataViewerControlResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.controlDataViewer) {
      return { runId: input.runId, viewerId: input.viewerId, action: input.action, applied: false, found: false, state: 'unsupported' }
    }
    return unwrap(await ssis.controlDataViewer(input))
  }

  /**
   * Detaches every non-detached, non-completed live Data Viewer for `packageId` while execution is
   * active so closing the panel while paused unblocks `DataViewerSession.WaitBeforeBuffer()` in `< 100 ms`.
   */
  detachActiveDataViewers(packageId: string): void {
    const snap = this.getSnapshot()
    const exec = snap.executionsByPackage[packageId]
    const active = exec?.status === 'starting' || exec?.status === 'paused' || exec?.status === 'running'
    if (!active) return
    const pkgViewers = snap.liveViewersByPackage[packageId]
    if (!pkgViewers) return
    for (const viewer of Object.values(pkgViewers)) {
      if (viewer.runId && viewer.state !== 'detached' && viewer.state !== 'completed') {
        void this.controlDataViewer({
          runId: viewer.runId,
          viewerId: viewer.viewerId,
          action: 'detach'
        }).catch(() => {})
      }
    }
  }

  private rememberViewerTombstone(runId: string, viewerId?: string, packageId?: string): void {
    if (!runId) return
    if (this.tombstonedViewers.size > 2000) this.tombstonedViewers.clear()
    if (this.tombstonedRunPackages.size > 500) this.tombstonedRunPackages.clear()
    if (viewerId) {
      this.tombstonedViewers.add(`${runId}\0${viewerId}`)
    } else if (packageId) {
      this.tombstonedRunPackages.add(`${runId}\0${packageId}`)
    }
  }

  private isViewerTombstoned(runId: string, viewerId: string, packageId: string): boolean {
    return this.tombstonedViewers.has(`${runId}\0${viewerId}`) || this.tombstonedRunPackages.has(`${runId}\0${packageId}`)
  }

  scrubDataViewers(packageId: string, viewerId?: string): void {
    const snap = this.getSnapshot()
    const cur = snap.liveViewersByPackage
    const pkgMap = cur[packageId]
    const activeRunId = snap.executionsByPackage[packageId]?.runId
    if (viewerId) {
      const existing = pkgMap?.[viewerId]
      if (existing?.runId) this.rememberViewerTombstone(existing.runId, viewerId)
      if (activeRunId) this.rememberViewerTombstone(activeRunId, viewerId)
    } else {
      if (pkgMap) {
        for (const viewer of Object.values(pkgMap)) {
          if (viewer.runId) this.rememberViewerTombstone(viewer.runId, viewer.viewerId)
        }
      }
      if (activeRunId) this.rememberViewerTombstone(activeRunId, undefined, packageId)
    }
    if (pkgMap) {
      const nextAll = { ...cur }
      if (viewerId) {
        const nextPkg = { ...pkgMap }
        delete nextPkg[viewerId]
        nextAll[packageId] = nextPkg
      } else {
        delete nextAll[packageId]
      }
      this.patch({ liveViewersByPackage: nextAll })
    }
    if (this.api.ssisStudio?.scrubDataViewers) {
      void this.api.ssisStudio.scrubDataViewers({
        packageId,
        ...(viewerId ? { viewerId } : {})
      }).catch(() => {})
    }
  }

  async exportDataViewer(input: SsisDataViewerExportInput): Promise<SsisDataViewerExportResult | null> {
    const ssis = this.api.ssisStudio
    if (!ssis?.exportDataViewer) {
      throw new Error('Data Viewer export is unavailable in this session.')
    }
    return unwrap(await ssis.exportDataViewer(input))
  }

  clearExecutionOutput(packageId: string): void {
    const current = this.getSnapshot().executionsByPackage[packageId]
    if (!current) return
    this.patch({
      executionsByPackage: {
        ...this.getSnapshot().executionsByPackage,
        [packageId]: { ...current, logs: [], errorCount: 0, warningCount: 0, droppedCount: 0 }
      }
    })
  }

  applyExecutionEvent(event: SsisExecutionEvent): void {
    if (this.disposed) return
    const committed = this.rawGetSnapshotFn()
    const base = this.drainPendingBase()
    this.shadowSnapshot = null
    this.pendingExecNotify = false
    this.cancelPendingExecFlush()
    const next = this.reduceExecutionEventBatch(base, [event])
    if (next !== committed) this.publish(next)
  }

  private reduceExecutionEventBatch(initialSnap: SsisStudioSnapshot, events: readonly SsisExecutionEvent[]): SsisStudioSnapshot {
    const validPackageIds = new Set<string>()
    if (initialSnap.workspace.standalonePackage) validPackageIds.add(initialSnap.workspace.standalonePackage.id)
    for (const proj of initialSnap.workspace.projects) {
      if (proj.state === 'loaded') for (const pkg of proj.packages) validPackageIds.add(pkg.id)
    }
    let execMap: Record<string, SsisPackageExecutionState> | null = null
    let perfMap: Record<string, SsisPerfSnapshot> | null = null
    let liveViewersMap: Record<string, Readonly<Record<string, SsisLiveDataViewerState>>> | null = null
    const dirtyPerfPackages = new Set<string>()
    const getExecMap = () => execMap ?? (execMap = { ...initialSnap.executionsByPackage })
    const getPerfMap = () => perfMap ?? (perfMap = { ...initialSnap.perfByPackage })
    const getLiveViewersMap = () => liveViewersMap ?? (liveViewersMap = { ...initialSnap.liveViewersByPackage })

    for (const event of events) {
      const stalePackage = initialSnap.workspace.kind !== 'none'
        ? !validPackageIds.has(event.packageId)
        : this.workspaceEverOpened
      const tombstonedRun = this.tombstonedRunPackages.has(`${event.runId}\0${event.packageId}`)
      if (stalePackage || tombstonedRun) {
        if (event.type === 'completed') this.releaseLocalLongRun(event.runId)
        continue
      }
      if (event.type === 'viewerMeta' || event.type === 'viewerBatch' || event.type === 'viewerStatus') {
        if (this.isViewerTombstoned(event.runId, event.viewerId, event.packageId)) continue
        const liveAll = getLiveViewersMap()
        const pkgViewers = liveAll[event.packageId] ?? {}
        const prevViewer = pkgViewers[event.viewerId]
        if (event.type === 'viewerMeta') {
          const nextViewer: SsisLiveDataViewerState = {
            runId: event.runId,
            viewerId: event.viewerId,
            taskId: event.taskId,
            pathId: event.pathId,
            pathName: event.pathName,
            state: event.paused ? 'paused' : 'streaming',
            iterationIndex: event.iterationIndex,
            columns: event.columns,
            rows: prevViewer && prevViewer.runId === event.runId ? prevViewer.rows : [],
            totalRowsSeen: prevViewer && prevViewer.runId === event.runId ? prevViewer.totalRowsSeen : 0,
            rowsSampled: prevViewer && prevViewer.runId === event.runId ? prevViewer.rowsSampled : 0,
            truncatedCells: prevViewer && prevViewer.runId === event.runId ? prevViewer.truncatedCells : 0,
            optimizedOutCount: event.optimizedOutCount,
            columnsTruncated: event.columnsTruncated,
            rowsCapped: prevViewer && prevViewer.runId === event.runId ? prevViewer.rowsCapped : false,
            bytesCapped: prevViewer && prevViewer.runId === event.runId ? prevViewer.bytesCapped : false,
            paused: event.paused,
            endOfRowset: false,
            lastSeq: prevViewer && prevViewer.runId === event.runId ? prevViewer.lastSeq : 0
          }
          liveAll[event.packageId] = { ...pkgViewers, [event.viewerId]: nextViewer }
        } else if (event.type === 'viewerBatch') {
          const existingRows = prevViewer && prevViewer.runId === event.runId ? prevViewer.rows : []
          const remaining = Math.max(0, ssisDataViewerLimits.maxRowsPerViewer - existingRows.length)
          const appended = remaining > 0
            ? (event.rows.length <= remaining ? [...existingRows, ...event.rows] : [...existingRows, ...event.rows.slice(0, remaining)])
            : existingRows
          const nextViewer: SsisLiveDataViewerState = {
            runId: event.runId,
            viewerId: event.viewerId,
            taskId: prevViewer?.taskId ?? '',
            pathId: prevViewer?.pathId ?? event.viewerId,
            pathName: prevViewer?.pathName ?? event.viewerId,
            state: event.paused ? 'paused' : (prevViewer?.state === 'detached' ? 'detached' : 'streaming'),
            iterationIndex: event.iterationIndex,
            columns: prevViewer?.columns ?? [],
            rows: appended,
            totalRowsSeen: event.totalRowsSeen,
            rowsSampled: event.rowsSampled,
            truncatedCells: event.truncatedCells,
            optimizedOutCount: prevViewer?.optimizedOutCount ?? 0,
            columnsTruncated: prevViewer?.columnsTruncated ?? false,
            rowsCapped: event.rowsCapped || appended.length >= ssisDataViewerLimits.maxRowsPerViewer,
            bytesCapped: event.bytesCapped,
            paused: event.paused,
            endOfRowset: event.endOfRowset,
            lastSeq: event.seq
          }
          liveAll[event.packageId] = { ...pkgViewers, [event.viewerId]: nextViewer }
        } else {
          if (!prevViewer || prevViewer.runId !== event.runId) continue
          const nextViewer: SsisLiveDataViewerState = {
            ...prevViewer,
            state: event.state,
            paused: event.state === 'paused',
            iterationIndex: Math.max(prevViewer.iterationIndex, event.iterationIndex),
            totalRowsSeen: Math.max(prevViewer.totalRowsSeen, event.totalRowsSeen),
            rowsSampled: Math.max(prevViewer.rowsSampled, event.rowsSampled)
          }
          liveAll[event.packageId] = { ...pkgViewers, [event.viewerId]: nextViewer }
        }
        continue
      }

      const curMap = getExecMap()
      const prev = curMap[event.packageId]
      const base: SsisPackageExecutionState = prev && prev.runId === event.runId ? prev : {
        runId: event.runId,
        packageId: event.packageId,
        packageName: event.type === 'started' ? event.packageName : (prev?.packageName ?? ''),
        scope: event.type === 'started' || event.type === 'paused' ? event.scope : (prev?.scope ?? 'package'),
        status: 'running',
        startedAtMs: Date.now(),
        nodeStatuses: {},
        pathRowCounts: {},
        logs: [],
        errorCount: 0,
        warningCount: 0,
        droppedCount: 0
      }

      let next: SsisPackageExecutionState = base
      switch (event.type) {
        case 'started': {
          this.tombstonedRunPackages.delete(`${event.runId}\0${event.packageId}`)
          this.trackLocalLongRun(event.runId, event.packageName)
          const skippedMap: Record<string, SsisNodeExecutionStatus> = { ...base.nodeStatuses }
          for (const id of event.skippedExecutableIds) {
            skippedMap[id] = 'skipped'
            skippedMap[id.toLowerCase()] = 'skipped'
          }
          next = {
            ...base,
            packageName: event.packageName,
            scope: event.scope,
            targetBand: event.targetBand,
            status: 'running',
            ssisHostPid: event.ssisHostPid,
            nodeStatuses: skippedMap
          }
          this.ensureLivePerfTracker(event.packageId, event.runId, event.packageName, next.startedAtMs, 'running')
          dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'paused': {
          this.trackLocalLongRun(event.runId, base.packageName)
          next = {
            ...base,
            status: 'paused',
            targetBand: event.targetBand,
            scope: event.scope,
            ssisHostPid: event.ssisHostPid,
            ...(event.scriptProxyPid !== undefined ? { scriptProxyPid: event.scriptProxyPid } : {}),
            pauseMessage: event.message
          }
          this.ensureLivePerfTracker(event.packageId, event.runId, next.packageName, next.startedAtMs, 'paused')
          dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'resumed': {
          next = {
            ...base,
            status: 'running',
            ssisHostPid: event.ssisHostPid,
            pauseMessage: undefined
          }
          this.ensureLivePerfTracker(event.packageId, event.runId, next.packageName, next.startedAtMs, 'running')
          dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'scriptProxy':
          next = {
            ...base,
            ssisHostPid: event.ssisHostPid,
            scriptProxyPid: event.scriptProxyPid
          }
          break
        case 'nodeStatus': {
          const updated: Record<string, SsisNodeExecutionStatus> = { ...base.nodeStatuses }
          const tracker = this.ensureLivePerfTracker(
            event.packageId,
            event.runId,
            base.packageName,
            base.startedAtMs,
            base.status === 'paused' ? 'paused' : 'running'
          )
          const nowMs = Date.now()
          const nowRelMs = Math.max(0, Math.round(nowMs - tracker.startedAtMs))

          for (const u of event.updates) {
            for (const key of [u.executableId, u.refId, u.name]) {
              if (key) {
                updated[key] = u.status
                updated[key.toLowerCase()] = u.status
              }
            }

            if (u.status === 'pending' || u.status === 'skipped') continue
            const meta = this.resolveLiveNodeMeta(event.packageId, [u.executableId, u.refId, u.name])
            const canonicalNodeId = (meta?.nodeId ?? u.executableId ?? u.refId ?? u.name ?? '').trim()
            if (!canonicalNodeId) continue
            const nodeKey = canonicalNodeId.toLowerCase()
            const execName = meta?.executableName ?? (u.name?.trim() || canonicalNodeId)
            const execPath = meta?.executablePath ?? (u.refId?.trim() || null)
            const parentNodeId = meta?.parentNodeId ?? deriveLiveParentPath(execPath)
            const kind = meta?.kind ?? inferLiveKind(execPath, execName)

            if (u.status === 'running') {
              let stack = tracker.activeByNodeKey.get(nodeKey)
              const startedAtMs = u.startedAtMs !== undefined ? Math.max(0, Math.round(u.startedAtMs)) : nowRelMs
              const top = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
              if (top && top.startedAtMs === startedAtMs) continue

              const iter = (tracker.iterCountByNodeKey.get(nodeKey) ?? 0) + 1
              tracker.iterCountByNodeKey.set(nodeKey, iter)
              const span: MutableLiveSpan = {
                spanId: `${canonicalNodeId}#${iter}`,
                nodeId: canonicalNodeId,
                parentNodeId,
                executableId: meta?.executableId ?? (u.executableId?.trim() || null),
                executableName: execName,
                executablePath: execPath,
                kind,
                status: 'running',
                startedAtMs,
                endedAtMs: null,
                durationMs: null,
                iterationIndex: iter,
                rowsProcessed: null,
                hostOrigin: u.hostOrigin ?? null
              }
              if (!stack) {
                stack = []
                tracker.activeByNodeKey.set(nodeKey, stack)
              }
              stack.push(span)
              tracker.totalSpanCount += 1
              if (tracker.spans.length < ssisPerfLimits.maxSpans) {
                tracker.spans.push(span)
              } else {
                tracker.spansTruncated = true
              }
            } else {
              const stack = tracker.activeByNodeKey.get(nodeKey)
              const popped = stack && stack.length > 0 ? stack.pop() : undefined
              if (popped) {
                popped.status = u.status
                if (u.startedAtMs !== undefined) popped.startedAtMs = Math.max(0, Math.round(u.startedAtMs))
                const end = u.endedAtMs !== undefined
                  ? Math.max(popped.startedAtMs, Math.round(u.endedAtMs))
                  : u.durationMs !== undefined
                    ? popped.startedAtMs + Math.max(0, Math.round(u.durationMs))
                    : Math.max(popped.startedAtMs, nowRelMs)
                popped.endedAtMs = end
                popped.durationMs = u.durationMs !== undefined ? Math.max(0, Math.round(u.durationMs)) : Math.max(0, end - popped.startedAtMs)
                if (u.hostOrigin) popped.hostOrigin = u.hostOrigin
              } else {
                const iter = (tracker.iterCountByNodeKey.get(nodeKey) ?? 0) + 1
                tracker.iterCountByNodeKey.set(nodeKey, iter)
                const dur = u.durationMs !== undefined
                  ? Math.max(0, Math.round(u.durationMs))
                  : (u.startedAtMs !== undefined && u.endedAtMs !== undefined
                    ? Math.max(0, Math.round(u.endedAtMs - u.startedAtMs))
                    : 0)
                const end = u.endedAtMs !== undefined ? Math.max(0, Math.round(u.endedAtMs)) : nowRelMs
                const start = u.startedAtMs !== undefined ? Math.max(0, Math.round(u.startedAtMs)) : Math.max(0, end - dur)
                const span: MutableLiveSpan = {
                  spanId: `${canonicalNodeId}#${iter}`,
                  nodeId: canonicalNodeId,
                  parentNodeId,
                  executableId: meta?.executableId ?? (u.executableId?.trim() || null),
                  executableName: execName,
                  executablePath: execPath,
                  kind,
                  status: u.status,
                  startedAtMs: start,
                  endedAtMs: Math.max(start, end),
                  durationMs: dur,
                  iterationIndex: iter,
                  rowsProcessed: null,
                  hostOrigin: u.hostOrigin ?? null
                }
                tracker.totalSpanCount += 1
                if (tracker.spans.length < ssisPerfLimits.maxSpans) {
                  tracker.spans.push(span)
                } else {
                  tracker.spansTruncated = true
                }
              }
            }
          }

          next = { ...base, nodeStatuses: updated }
          dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'rowCounts': {
          const updated: Record<string, SsisPathRowCountUpdate> = { ...base.pathRowCounts }
          for (const u of event.updates) {
            const keys = [
              u.pathId,
              u.pathName,
              u.sourceName && u.destName ? `${u.sourceName}->${u.destName}` : undefined,
              !u.pathId && !u.destName ? u.sourceName : undefined
            ].filter((k): k is string => !!k)
            for (const key of keys) {
              updated[key] = u
              updated[key.toLowerCase()] = u
            }
          }
          next = { ...base, pathRowCounts: updated }
          const tracker = this.livePerfRunsByPackage.get(event.packageId)
          if (tracker && tracker.runId === event.runId) {
            dirtyPerfPackages.add(event.packageId)
          }
          break
        }
        case 'log': {
          const combined = base.logs.length + event.entries.length > ssisExecutionLimits.maxLogEntries
            ? [...base.logs, ...event.entries].slice(-ssisExecutionLimits.maxLogEntries)
            : [...base.logs, ...event.entries]
          let addedErrors = 0
          let addedWarnings = 0
          for (const e of event.entries) {
            if (e.level === 'error') addedErrors++
            else if (e.level === 'warning') addedWarnings++
          }
          next = {
            ...base,
            logs: combined,
            errorCount: base.errorCount + addedErrors,
            warningCount: base.warningCount + addedWarnings,
            droppedCount: event.droppedCount !== undefined ? Math.max(base.droppedCount, event.droppedCount) : base.droppedCount
          }
          break
        }
        case 'completed': {
          this.releaseLocalLongRun(event.runId)
          const tracker = this.livePerfRunsByPackage.get(event.packageId)
          const matchingTracker = tracker && tracker.runId === event.runId ? tracker : undefined
          if (matchingTracker) this.livePerfRunsByPackage.delete(event.packageId)
          dirtyPerfPackages.delete(event.packageId)

          const settledNodes: Record<string, SsisNodeExecutionStatus> = {}
          for (const [k, v] of Object.entries(base.nodeStatuses)) {
            settledNodes[k] = v === 'running' ? event.status : v
          }
          const settledRowCounts: Record<string, SsisPathRowCountUpdate> = {}
          for (const [k, v] of Object.entries(base.pathRowCounts)) {
            settledRowCounts[k] = v.active ? { ...v, active: false } : v
          }
          next = {
            ...base,
            status: event.status,
            finishedAtMs: Date.now(),
            elapsedMs: event.elapsedMs,
            ...(event.ssisHostPid !== undefined ? { ssisHostPid: event.ssisHostPid } : {}),
            ...(event.scriptProxyPid !== undefined ? { scriptProxyPid: event.scriptProxyPid } : {}),
            pauseMessage: undefined,
            nodeStatuses: settledNodes,
            pathRowCounts: settledRowCounts,
            errorCount: Math.max(base.errorCount, event.errorCount),
            warningCount: Math.max(base.warningCount, event.warningCount),
            droppedCount: Math.max(base.droppedCount, event.droppedEvents),
            summary: event.message
          }
          const hasPerf = (event.spans && event.spans.length > 0) || (event.nodeStats && event.nodeStats.length > 0)
          const nextPerfSnapshot = hasPerf
            ? buildLocalPerfSnapshot({
                packageId: event.packageId,
                packageName: base.packageName,
                runId: event.runId,
                status: event.status,
                elapsedMs: event.elapsedMs,
                spans: event.spans ?? [],
                nodeStats: event.nodeStats ?? [],
                spansTruncated: event.spansTruncated === true,
                totalSpanCount: event.totalSpanCount ?? (event.spans?.length ?? 0),
                pathRowCounts: settledRowCounts
              })
            : matchingTracker
              ? this.buildFinalFallbackPerfSnapshot(matchingTracker, event.status, event.elapsedMs, settledRowCounts)
              : undefined
          if (nextPerfSnapshot) {
            getPerfMap()[event.packageId] = nextPerfSnapshot
          }
          break
        }
      }
      curMap[event.packageId] = next
    }

    // Build coalesced live perf snapshots ONCE per touched package at the end of the batch (P1-31).
    if (dirtyPerfPackages.size > 0) {
      const nowMs = Date.now()
      for (const packageId of dirtyPerfPackages) {
        const tracker = this.livePerfRunsByPackage.get(packageId)
        const exec = (execMap ?? initialSnap.executionsByPackage)[packageId]
        if (tracker && exec && tracker.runId === exec.runId) {
          getPerfMap()[packageId] = this.buildLiveSnapshotFromTracker(tracker, exec.pathRowCounts, nowMs)
        }
      }
    }

    if (!execMap && !perfMap && !liveViewersMap) return initialSnap
    return {
      ...initialSnap,
      ...(execMap ? { executionsByPackage: execMap } : {}),
      ...(perfMap ? { perfByPackage: perfMap } : {}),
      ...(liveViewersMap ? { liveViewersByPackage: liveViewersMap } : {})
    }
  }

  async openWinFormsEditor(input: SsisOpenWinFormsInput): Promise<SsisWinFormsOpenResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.openWinFormsEditor) {
      return {
        supported: false,
        reason: 'host-unavailable',
        message: 'Native Windows WinForms editor bridge is unavailable in this session.'
      }
    }
    return unwrap(await ssis.openWinFormsEditor(input))
  }

  async bringWinFormsToFront(): Promise<SsisWinFormsBringToFrontResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.bringWinFormsToFront) {
      return { focused: false, active: false, hasWindow: false }
    }
    return unwrap(await ssis.bringWinFormsToFront())
  }

  async forceCloseWinFormsHost(): Promise<SsisWinFormsForceCloseResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.forceCloseWinFormsHost) {
      this.patch({ winFormsSession: null })
      return { closed: false, hadActiveSession: false }
    }
    try {
      return unwrap(await ssis.forceCloseWinFormsHost())
    } finally {
      if (!this.disposed) this.patch({ winFormsSession: null })
    }
  }

  openDeployModal(projectId?: string): void {
    this.workspace?.switchTo('ssis')
    const snap = this.getSnapshot()
    const resolved = projectId
      ?? snap.workspace.projects.find(p => p.state === 'loaded' && p.startup)?.id
      ?? snap.workspace.projects.find(p => p.state === 'loaded')?.id
      ?? null
    this.patch({ deployModalOpen: true, deployModalProjectId: resolved, error: '' })
  }

  closeDeployModal(): void {
    this.patch({ deployModalOpen: false, deployModalProjectId: null })
  }

  openImportModal(): void {
    this.workspace?.switchTo('ssis')
    this.patch({ importModalOpen: true, error: '' })
  }

  closeImportModal(): void {
    this.stagedLaunchIspac = null
    this.patch({ importModalOpen: false })
  }

  async buildIspac(input: SsisBuildIspacInput): Promise<SsisBuildIspacView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.buildIspac) throw new Error('SSIS .ispac builder is unavailable in this session.')
    return unwrap(await ssis.buildIspac(input))
  }

  async listCatalog(input: SsisListCatalogInput): Promise<SsisDiffDeployView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.listCatalog) throw new Error('SSISDB catalog browser is unavailable in this session.')
    return unwrap(await ssis.listCatalog(input))
  }

  async diffDeploy(input: SsisDiffDeployInput): Promise<SsisDiffDeployView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.diffDeploy) throw new Error('Pre-Deploy Diff is unavailable in this session.')
    return unwrap(await ssis.diffDeploy(input))
  }

  async deployProject(input: SsisDeployProjectInput): Promise<SsisDeployProjectView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.deployProject) throw new Error('SSISDB deployment is unavailable in this session.')
    return unwrap(await ssis.deployProject(input))
  }

  async pickIspacFile(): Promise<SsisPickedIspacFile | null> {
    if (this.stagedLaunchIspac) {
      const staged = this.stagedLaunchIspac
      this.stagedLaunchIspac = null
      return staged
    }
    const ssis = this.api.ssisStudio
    if (!ssis?.pickIspacFile) throw new Error('Local .ispac picker is unavailable in this session.')
    return unwrap(await ssis.pickIspacFile())
  }

  async importProject(input: SsisImportProjectInput): Promise<SsisImportProjectView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.importProject) throw new Error('SSIS project importer is unavailable in this session.')
    const replacesWorkspace = input.openAfterImport !== false && this.getSnapshot().workspace.kind !== 'none'
    if (replacesWorkspace && !await this.confirmActiveExecutions()) {
      throw new Error('Import cancelled: stop running SSIS packages first.')
    }
    if (replacesWorkspace && !await this.confirmDirty(undefined, { commitDiscard: false })) {
      throw new Error('Import cancelled: save or discard unsaved SSIS Studio changes first.')
    }
    const res = unwrap(await ssis.importProject(input))
    if (res.workspace) {
      if (replacesWorkspace) {
        this.dirtyMap.clear()
        this.syncDirtyList()
      }
      this.applyWorkspace(res.workspace)
      void this.refreshSideLists()
    }
    return res
  }

  resolveExtensionsTargetKey(input?: Pick<SsisListExtensionsInput, 'projectId' | 'targetBand'>): string {
    if (input?.targetBand) return `band:${input.targetBand}`
    if (input?.projectId) {
      const proj = this.getSnapshot().workspace.projects.find(p => p.id === input.projectId)
      if (proj?.targetServerVersion) return `version:${proj.targetServerVersion}`
      return `project:${input.projectId}`
    }
    return 'default'
  }

  async listExtensions(input?: SsisListExtensionsInput): Promise<SsisExtensionsCatalogResult> {
    const seq = ++this.extensionsSeq
    const targetKey = this.resolveExtensionsTargetKey(input)
    const ssis = this.api.ssisStudio
    if (!ssis?.listExtensions) {
      const unsupported: SsisExtensionsCatalogResult = {
        supported: false,
        installed: false,
        tasks: [],
        components: [],
        connections: [],
        truncated: false,
        cached: false,
        reason: 'windows-only',
        message: 'Installed SSIS component discovery is unavailable in this session.'
      }
      if (!this.disposed && seq === this.extensionsSeq) {
        this.patch({ extensions: unsupported, extensionsLoading: false, extensionsError: '', extensionsTargetKey: targetKey })
      }
      return unsupported
    }
    this.patch({ extensionsLoading: true, extensionsError: '' })
    try {
      const result = unwrap(await ssis.listExtensions(input))
      if (!this.disposed && seq === this.extensionsSeq) {
        this.patch({ extensions: result, extensionsLoading: false, extensionsError: '', extensionsTargetKey: targetKey })
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not scan installed SSIS extensions.'
      if (!this.disposed && seq === this.extensionsSeq) {
        this.patch({ extensionsLoading: false, extensionsError: message })
      }
      throw error
    }
  }

  openSearchDock(initial?: {
    readonly mode?: 'search' | 'references'
    readonly query?: string
    readonly symbolKind?: SsisSymbolKind
    readonly categories?: readonly SsisSearchCategory[]
    readonly projectId?: string | null
    readonly autoRun?: boolean
  }): void {
    this.workspace?.switchTo('ssis')
    const cur = this.getSnapshot()
    const nextMode = initial?.mode ?? cur.searchMode
    const nextQuery = initial?.query !== undefined ? initial.query : cur.searchQuery
    this.patch({
      searchDockOpen: true,
      activePanelId: 'ssis-search-dock',
      searchMode: nextMode,
      searchQuery: nextQuery,
      ...(initial?.symbolKind !== undefined ? { searchSymbolKind: initial.symbolKind } : {}),
      ...(initial?.categories !== undefined ? { searchCategories: initial.categories } : {}),
      ...(initial?.projectId !== undefined ? { searchProjectId: initial.projectId } : {}),
      searchFocusToken: cur.searchFocusToken + 1,
      searchError: ''
    })
    if (initial?.autoRun && nextQuery.trim().length > 0) {
      void this.runSolutionSearch()
    }
  }

  closeSearchDock(): void {
    if (this.activeSearchRequestId) {
      void this.cancelRequest(this.activeSearchRequestId)
      this.activeSearchRequestId = null
    }
    const cur = this.getSnapshot()
    const activePanelId = cur.activePanelId === 'ssis-search-dock'
      ? (cur.activePackageId ? `ssis-pkg-${cur.activePackageId}` : null)
      : cur.activePanelId
    this.patch({ searchDockOpen: false, searchLoading: false, activePanelId })
  }

  setSearchOptions(patch: {
    readonly mode?: 'search' | 'references'
    readonly query?: string
    readonly categories?: readonly SsisSearchCategory[]
    readonly projectId?: string | null
    readonly caseSensitive?: boolean
    readonly wholeWord?: boolean
    readonly useRegex?: boolean
    readonly symbolKind?: SsisSymbolKind
  }): void {
    this.patch({
      ...(patch.mode !== undefined ? { searchMode: patch.mode } : {}),
      ...(patch.query !== undefined ? { searchQuery: patch.query } : {}),
      ...(patch.categories !== undefined ? { searchCategories: patch.categories } : {}),
      ...(patch.projectId !== undefined ? { searchProjectId: patch.projectId } : {}),
      ...(patch.caseSensitive !== undefined ? { searchCaseSensitive: patch.caseSensitive } : {}),
      ...(patch.wholeWord !== undefined ? { searchWholeWord: patch.wholeWord } : {}),
      ...(patch.useRegex !== undefined ? { searchUseRegex: patch.useRegex } : {}),
      ...(patch.symbolKind !== undefined ? { searchSymbolKind: patch.symbolKind } : {})
    })
  }

  clearSearchResults(): void {
    this.patch({ searchResult: null, searchExecutedQuery: '', searchError: '' })
  }

  async searchSolution(input: SsisSolutionSearchInput): Promise<SsisSolutionSearchResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.searchSolution) throw new Error('SSIS Studio solution search IPC is unavailable.')
    return unwrap(await ssis.searchSolution(input))
  }

  async findAllReferences(input: SsisFindReferencesInput): Promise<SsisSolutionSearchResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.findAllReferences) throw new Error('SSIS Studio Find All References IPC is unavailable.')
    return unwrap(await ssis.findAllReferences(input))
  }

  async runSolutionSearch(options?: { readonly forceRefresh?: boolean; readonly query?: string }): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis?.searchSolution || !ssis?.findAllReferences || this.disposed) return

    const cur = this.getSnapshot()
    const queryText = (options?.query !== undefined ? options.query : cur.searchQuery).trim()
    if (options?.query !== undefined && options.query !== cur.searchQuery) {
      this.patch({ searchQuery: options.query })
    }
    if (!queryText) {
      this.patch({ searchResult: null, searchExecutedQuery: '', searchExecutedMode: cur.searchMode, searchError: '', searchLoading: false })
      return
    }

    if (this.activeSearchRequestId) {
      void this.cancelRequest(this.activeSearchRequestId)
    }
    const seq = ++this.searchSeq
    const requestId = `ssis-search-${seq}-${Date.now()}`
    this.activeSearchRequestId = requestId
    this.patch({ searchLoading: true, searchError: '' })

    try {
      const snap = this.getSnapshot()
      const executedMode = snap.searchMode
      const result = executedMode === 'references'
        ? await this.findAllReferences({
          symbolName: queryText,
          symbolKind: snap.searchSymbolKind,
          ...(snap.searchProjectId ? { projectId: snap.searchProjectId } : {}),
          ...(options?.forceRefresh ? { forceRefresh: true } : {}),
          requestId
        })
        : await this.searchSolution({
          pattern: queryText,
          ...(snap.searchCategories.length > 0 ? { categories: snap.searchCategories } : {}),
          ...(snap.searchProjectId ? { projectId: snap.searchProjectId } : {}),
          caseSensitive: snap.searchCaseSensitive,
          wholeWord: snap.searchWholeWord,
          useRegex: snap.searchUseRegex,
          ...(options?.forceRefresh ? { forceRefresh: true } : {}),
          requestId
        })
      if (this.disposed || seq !== this.searchSeq) return
      this.patch({
        searchResult: result,
        searchExecutedQuery: queryText,
        searchExecutedMode: executedMode,
        searchLoading: false,
        searchError: ''
      })
    } catch (error) {
      if (this.disposed || seq !== this.searchSeq) return
      const message = error instanceof Error ? error.message : 'SSIS solution search failed.'
      this.patch({ searchLoading: false, searchError: message })
    } finally {
      if (this.activeSearchRequestId === requestId) {
        this.activeSearchRequestId = null
      }
    }
  }

  async runFindAllReferences(symbolName: string, symbolKind: SsisSymbolKind = 'auto'): Promise<void> {
    this.openSearchDock({
      mode: 'references',
      query: symbolName,
      symbolKind,
      autoRun: true
    })
  }

  navigateToSearchTarget(target: SsisSearchJumpTarget, match?: SsisSolutionSearchMatch): void {
    this.workspace?.switchTo('ssis')
    this.patch({
      pendingNavigationTarget: {
        seq: ++this.navigationSeq,
        target,
        ...(match ? { match } : {})
      }
    })
  }

  openScriptTargetSettings(opts: {
    readonly projectId?: string
    readonly packageId: string
    readonly targetId: string
    readonly kind: 'scriptTask' | 'scriptComponent'
    readonly dataFlowTaskId?: string
  }): void {
    this.workspace?.switchTo('ssis')
    this.patch({
      pendingNavigationTarget: {
        seq: ++this.navigationSeq,
        target: {
          surface: opts.kind === 'scriptComponent' ? 'dataFlow' : 'controlFlow',
          ...(opts.projectId ? { projectId: opts.projectId } : {}),
          packageId: opts.packageId,
          nodeId: opts.targetId,
          ...(opts.dataFlowTaskId ? { parentTaskId: opts.dataFlowTaskId } : {})
        },
        openEditor: true
      }
    })
  }

  async cancelRequest(requestId: string): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await ssis.cancel([requestId]).catch(() => {})
  }

  async refreshSharedScripts(): Promise<readonly SsisSharedScriptIndexEntry[]> {
    const ssis = this.api.ssisStudio
    if (!ssis?.listSharedScripts || this.disposed) return []
    const res = await ssis.listSharedScripts().catch(() => null)
    if (!res || !res.ok || this.disposed) return this.getSnapshot().sharedScripts
    this.patch({ sharedScripts: res.value.sharedScripts })
    return res.value.sharedScripts
  }

  async scanScriptContract(input: SsisScriptScanContractInput): Promise<SsisScriptScanContractView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.scanScriptContract) throw new Error('Script contract scanner is unavailable in this session.')
    return unwrap(await ssis.scanScriptContract(input))
  }

  async updateScriptBindings(input: SsisScriptUpdateBindingsInput): Promise<SsisScriptUpdateBindingsView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.updateScriptBindings) throw new Error('Script binding editor is unavailable in this session.')
    const updated = unwrap(await ssis.updateScriptBindings(input))
    void this.refreshSharedScripts()
    return updated
  }

  async detachSharedScript(input: SsisScriptDetachInput): Promise<SsisScriptDetachView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.detachSharedScript) throw new Error('Detach to Local Copy is unavailable in this session.')
    const detached = unwrap(await ssis.detachSharedScript(input))
    void this.refreshSharedScripts()
    return detached
  }

  async inspectScriptTarget(input: SsisScriptInspectTargetInput): Promise<SsisScriptInspectTargetView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.inspectScriptTarget) throw new Error('Script target inspection is unavailable in this session.')
    return unwrap(await ssis.inspectScriptTarget(input))
  }

  async ensureScriptExternalized(input: SsisScriptEnsureExternalizedInput): Promise<SsisScriptEnsureExternalizedView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.ensureScriptExternalized) throw new Error('Script externalization is unavailable in this session.')
    const result = unwrap(await ssis.ensureScriptExternalized(input))
    void this.refreshSharedScripts()
    return result
  }

  async updateScriptConfig(input: SsisScriptUpdateConfigInput): Promise<SsisScriptUpdateConfigView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.updateScriptConfig) throw new Error('Script configuration update is unavailable in this session.')
    return unwrap(await ssis.updateScriptConfig(input))
  }

  async syncScriptWrappers(input: SsisScriptSyncWrappersInput): Promise<SsisScriptSyncWrappersView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.syncScriptWrappers) throw new Error('Script wrapper sync is unavailable in this session.')
    return unwrap(await ssis.syncScriptWrappers(input))
  }

  async linkSharedScript(input: SsisScriptLinkSharedInput): Promise<SsisScriptLinkSharedView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.linkSharedScript) throw new Error('Link Shared Script is unavailable in this session.')
    const result = unwrap(await ssis.linkSharedScript(input))
    void this.refreshSharedScripts()
    return result
  }

  async promoteScriptToShared(input: SsisScriptPromoteToSharedInput): Promise<SsisScriptPromoteToSharedView> {
    const ssis = this.api.ssisStudio
    if (!ssis?.promoteScriptToShared) throw new Error('Promote to Shared Script is unavailable in this session.')
    const result = unwrap(await ssis.promoteScriptToShared(input))
    void this.refreshSharedScripts()
    return result
  }

  async updateScriptManifestReferences(input: SsisScriptUpdateManifestRefsInput): Promise<SsisScriptUpdateManifestRefsResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.updateScriptManifestReferences) throw new Error('Script reference editor is unavailable in this session.')
    return unwrap(await ssis.updateScriptManifestReferences(input))
  }

  async createScriptFile(input: SsisScriptCreateFileInput): Promise<SsisScriptCreateFileResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.createScriptFile) throw new Error('Script file creation is unavailable in this session.')
    return unwrap(await ssis.createScriptFile(input))
  }

  async listSolutionCSharpLibraries(input: SsisScriptListCSharpLibrariesInput): Promise<SsisScriptListCSharpLibrariesResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.listSolutionCSharpLibraries) throw new Error('Solution C# library discovery is unavailable in this session.')
    return unwrap(await ssis.listSolutionCSharpLibraries(input))
  }

  async verifyNuGetPackage(input: SsisScriptVerifyNuGetInput): Promise<SsisScriptVerifyNuGetResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.verifyNuGetPackage) throw new Error('NuGet package verification is unavailable in this session.')
    return unwrap(await ssis.verifyNuGetPackage(input))
  }

  async refreshBlueprints(): Promise<readonly SsisBlueprintSummaryView[]> {
    const ssis = this.api.ssisStudio
    if (!ssis?.listBlueprints || this.disposed) return []
    const res = await ssis.listBlueprints().catch(() => null)
    if (!res || !res.ok || this.disposed) return this.getSnapshot().blueprints
    this.patch({ blueprints: res.value.blueprints })
    return res.value.blueprints
  }

  async getBlueprint(name: string): Promise<SsisBlueprintGetResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.getBlueprint) throw new Error('Blueprint viewer is unavailable in this session.')
    return unwrap(await ssis.getBlueprint(name))
  }

  async saveBlueprint(input: SsisBlueprintSaveInput): Promise<SsisBlueprintSaveResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.saveBlueprint) throw new Error('Save as Blueprint is unavailable in this session.')
    const saved = unwrap(await ssis.saveBlueprint(input))
    void this.refreshBlueprints()
    return saved
  }

  async instantiateBlueprint(input: SsisBlueprintInstantiateInput): Promise<SsisBlueprintInstantiateResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.instantiateBlueprint) throw new Error('Blueprint instantiation is unavailable in this session.')
    const result = unwrap(await ssis.instantiateBlueprint(input))
    void this.refreshSharedScripts()
    return result
  }

  async deleteBlueprint(input: SsisBlueprintDeleteInput): Promise<SsisBlueprintDeleteResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.deleteBlueprint) throw new Error('Delete Blueprint is unavailable in this session.')
    const result = unwrap(await ssis.deleteBlueprint(input))
    void this.refreshBlueprints()
    return result
  }

  async insertSharedScript(input: SsisInsertSharedScriptInput): Promise<SsisInsertSharedScriptResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.insertSharedScript) throw new Error('Insert Shared Script is unavailable in this session.')
    const result = unwrap(await ssis.insertSharedScript(input))
    void this.refreshSharedScripts()
    return result
  }

  openBlueprintUpdateModal(filter?: SsisBlueprintCheckUpdatesInput): void {
    this.workspace?.switchTo('ssis')
    this.patch({
      blueprintUpdateModalOpen: true,
      blueprintUpdateFilter: filter && (filter.packageId || filter.blueprintName) ? filter : null
    })
  }

  closeBlueprintUpdateModal(): void {
    if (!this.getSnapshot().blueprintUpdateModalOpen) return
    this.patch({ blueprintUpdateModalOpen: false, blueprintUpdateFilter: null })
  }

  async checkBlueprintUpdates(input?: SsisBlueprintCheckUpdatesInput): Promise<SsisBlueprintCheckUpdatesResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.checkBlueprintUpdates) throw new Error('Check for Blueprint Updates is unavailable in this session.')
    return unwrap(await ssis.checkBlueprintUpdates(input))
  }

  async previewBlueprintReapply(input: SsisBlueprintPreviewReapplyInput): Promise<SsisBlueprintPreviewReapplyResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.previewBlueprintReapply) throw new Error('Blueprint update preview is unavailable in this session.')
    return unwrap(await ssis.previewBlueprintReapply(input))
  }

  hasDirtyPackageEdits(packageId: string): boolean {
    if (this.dirtyMap.has(`pkg:${packageId}`) || this.dirtyMap.has(`ssis-vars:${packageId}`)) return true
    const dfPrefix = `df:${packageId}:`
    for (const key of this.dirtyMap.keys()) {
      if (key.startsWith(dfPrefix)) return true
    }
    return false
  }

  async reapplyBlueprint(input: SsisBlueprintReapplyInput): Promise<SsisBlueprintReapplyResult> {
    if (this.hasDirtyPackageEdits(input.packageId)) {
      throw new Error('Save or discard unsaved changes in this package before re-applying a blueprint.')
    }
    const ssis = this.api.ssisStudio
    if (!ssis?.reapplyBlueprint) throw new Error('Blueprint re-apply is unavailable in this session.')
    const result = unwrap(await ssis.reapplyBlueprint(input))
    if (result.applied && !this.disposed) {
      const cur = this.getSnapshot()
      this.patch({
        packageReloadSeqByPackage: {
          ...cur.packageReloadSeqByPackage,
          [input.packageId]: (cur.packageReloadSeqByPackage[input.packageId] ?? 0) + 1
        }
      })
    }
    void this.refreshBlueprints()
    void this.refreshSharedScripts()
    return result
  }

  private emptyDiagnosticsState(packageId: string): SsisPackageDiagnosticsState {
    return {
      packageId,
      linterDiagnostics: [],
      validationDiagnostics: [],
      linting: false,
      validating: false,
      lintConfigLoaded: false,
      lintTruncated: false,
      validationTruncated: false,
      validationStatus: 'idle'
    }
  }

  private patchPackageDiagnostics(packageId: string, update: Partial<SsisPackageDiagnosticsState>): void {
    if (this.disposed) return
    const cur = this.getSnapshot().diagnosticsByPackage
    const existing = cur[packageId] ?? this.emptyDiagnosticsState(packageId)
    this.patch({
      diagnosticsByPackage: {
        ...cur,
        [packageId]: { ...existing, ...update }
      }
    })
  }

  async lintPackage(packageId: string): Promise<SsisLintPackageResult | undefined> {
    const ssis = this.api.ssisStudio
    if (!ssis?.lintPackage || this.disposed) return undefined
    const gen = (this.lintGenByPackage.get(packageId) ?? 0) + 1
    this.lintGenByPackage.set(packageId, gen)
    this.patchPackageDiagnostics(packageId, { linting: true, lintError: undefined })
    try {
      const result = unwrap(await ssis.lintPackage({ packageId }))
      if (!this.disposed && this.lintGenByPackage.get(packageId) === gen) {
        this.patchPackageDiagnostics(packageId, {
          linting: false,
          lintError: undefined,
          linterDiagnostics: result.diagnostics,
          lintConfigLoaded: result.configLoaded,
          lintTruncated: result.truncated,
          lintRanAt: result.ranAt
        })
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not run offline SSIS linter.'
      if (!this.disposed && this.lintGenByPackage.get(packageId) === gen) {
        this.patchPackageDiagnostics(packageId, { linting: false, lintError: message })
      }
      return undefined
    }
  }

  async validatePackage(packageId: string): Promise<SsisValidatePackageResult> {
    const ssis = this.api.ssisStudio
    const gen = (this.validateGenByPackage.get(packageId) ?? 0) + 1
    this.validateGenByPackage.set(packageId, gen)
    if (!ssis?.validatePackage) {
      const unsupported: SsisValidatePackageResult = {
        supported: false,
        reason: 'host-unavailable',
        packageId,
        message: 'Live SSIS package validation bridge is unavailable in this session.'
      }
      this.patchPackageDiagnostics(packageId, {
        validating: false,
        validationStatus: 'unsupported',
        validationSummary: unsupported.message
      })
      return unsupported
    }
    this.patchPackageDiagnostics(packageId, { validating: true, validationSummary: undefined })
    try {
      const result = unwrap(await ssis.validatePackage({ packageId }))
      if (!this.disposed && this.validateGenByPackage.get(packageId) === gen) {
        if (!result.supported) {
          this.patchPackageDiagnostics(packageId, {
            validating: false,
            validationStatus: 'unsupported',
            validationSummary: result.message
          })
        } else {
          this.patchPackageDiagnostics(packageId, {
            validating: false,
            validationDiagnostics: result.diagnostics,
            validationTruncated: result.truncated,
            validationStatus: result.status,
            validationMode: result.mode,
            validationElapsedMs: result.elapsedMs,
            validationSummary: result.message,
            validationStale: false,
            validateRanAt: result.ranAt
          })
        }
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not validate SSIS package.'
      if (!this.disposed && this.validateGenByPackage.get(packageId) === gen) {
        this.patchPackageDiagnostics(packageId, {
          validating: false,
          validationStatus: 'failed',
          validationSummary: message
        })
      }
      throw error
    }
  }

  clearValidationDiagnostics(packageId: string): void {
    this.validateGenByPackage.set(packageId, (this.validateGenByPackage.get(packageId) ?? 0) + 1)
    this.patchPackageDiagnostics(packageId, {
      validationDiagnostics: [],
      validationTruncated: false,
      validationStatus: 'idle',
      validationMode: undefined,
      validationElapsedMs: undefined,
      validationSummary: undefined,
      validateRanAt: undefined
    })
  }

  async loadEnvMatrix(input: SsisEnvMatrixLoadInput): Promise<SsisEnvMatrixLoadView> {
    const fn = this.api.ssisStudio?.loadEnvMatrix
    if (!fn) throw new Error('SSISDB Environment Matrix bridge is unavailable.')
    const view = unwrap(await fn(input))
    if (!this.disposed) {
      const current = this.getSnapshot()
      const existingPreview = current.envPreviewColumnByProject[input.projectId]
      const hasMultiServerPreview = Boolean(existingPreview?.includes('::') || current.envPreviewByProject[input.projectId])
      const validPreview = hasMultiServerPreview
        ? existingPreview
        : (existingPreview && view.columns.some(c => c.columnId === existingPreview)
          ? existingPreview
          : (view.columns.find(c => c.isReferenced)?.columnId ?? view.columns[0]?.columnId))
      this.patch({
        envMatrixByProject: { ...current.envMatrixByProject, [input.projectId]: view },
        ...(validPreview ? { envPreviewColumnByProject: { ...current.envPreviewColumnByProject, [input.projectId]: validPreview } } : {})
      })
    }
    return view
  }

  setEnvPreviewColumn(projectId: string, columnId: string): void {
    const current = this.getSnapshot()
    if (current.envPreviewColumnByProject[projectId] === columnId) return
    this.patch({
      envPreviewColumnByProject: { ...current.envPreviewColumnByProject, [projectId]: columnId }
    })
  }

  setProjectEnvPreview(projectId: string, preview: SsisProjectEnvPreview): void {
    const current = this.getSnapshot()
    this.patch({
      envPreviewColumnByProject: { ...current.envPreviewColumnByProject, [projectId]: preview.columnKey },
      envPreviewByProject: { ...current.envPreviewByProject, [projectId]: preview }
    })
  }

  async generateEnvSyncScript(input: SsisEnvGenerateSyncScriptInput): Promise<SsisEnvGenerateSyncScriptView> {
    const fn = this.api.ssisStudio?.generateEnvSyncScript
    if (!fn) throw new Error('SSISDB Environment Sync script bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async applyEnvSync(input: SsisEnvApplySyncInput): Promise<SsisEnvApplySyncView> {
    const fn = this.api.ssisStudio?.applyEnvSync
    if (!fn) throw new Error('SSISDB Environment Sync apply bridge is unavailable.')
    return unwrap(await fn(input))
  }

  openSemanticDiff(target?: { readonly projectId?: string; readonly packageId?: string; readonly relativePath?: string; readonly initialMode?: SsisDiffMode }): void {
    this.workspace?.switchTo('ssis')
    const current = this.getSnapshot()
    this.patch({
      semanticDiffOpen: true,
      semanticDiffSeq: current.semanticDiffSeq + 1,
      semanticDiffTarget: target ?? null,
      activePanelId: 'ssis-semantic-diff'
    })
  }

  closeSemanticDiff(): void {
    const current = this.getSnapshot()
    if (!current.semanticDiffOpen) return
    const activePanelId = current.activePanelId === 'ssis-semantic-diff'
      ? (current.activePackageId ? `ssis-pkg-${current.activePackageId}` : null)
      : current.activePanelId
    this.patch({ semanticDiffOpen: false, semanticDiffTarget: null, activePanelId })
  }

  async getDiffContext(input?: SsisDiffContextInput): Promise<SsisGitDiffContextResult> {
    const fn = this.api.ssisStudio?.getDiffContext
    if (!fn) throw new Error('Semantic SSIS Git Diff bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async listBranchDiffFiles(input: SsisDiffListBranchFilesInput): Promise<SsisBranchDiffListResult> {
    const fn = this.api.ssisStudio?.listBranchDiffFiles
    if (!fn) throw new Error('Semantic SSIS Git Diff bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async loadPrDiff(input: SsisDiffLoadPrInput): Promise<SsisPrDiffResolution> {
    const fn = this.api.ssisStudio?.loadPrDiff
    if (!fn) throw new Error('Semantic SSIS Git Diff bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async pickDiffLocalFile(): Promise<SsisDiffPickedFile | null> {
    const fn = this.api.ssisStudio?.pickDiffLocalFile
    if (!fn) throw new Error('Semantic SSIS Git Diff bridge is unavailable.')
    return unwrap(await fn())
  }

  async computeSemanticDiff(input: SsisDiffCompareInput): Promise<SsisSemanticDiffResultDto> {
    const fn = this.api.ssisStudio?.computeSemanticDiff
    if (!fn) throw new Error('Semantic SSIS Git Diff bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async listPerfRuns(input: SsisPerfListRunsInput): Promise<SsisPerfListRunsView> {
    const fn = this.api.ssisStudio?.listPerfRuns
    if (!fn) throw new Error('SSISDB Performance History bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async loadPerfRun(
    input: SsisPerfLoadRunInput,
    meta?: { readonly serverLabel?: string }
  ): Promise<SsisPerfSnapshot> {
    const fn = this.api.ssisStudio?.loadPerfRun
    if (!fn) throw new Error('SSISDB Performance History bridge is unavailable.')
    const loaded = unwrap(await fn(input))
    if (!loaded.catalogAvailable) {
      throw new Error(loaded.error || 'Could not load SSISDB execution telemetry.')
    }
    const snapshot = buildSsisDbPerfSnapshot(input.packageId, loaded, {
      connectionId: input.connectionId,
      ...(meta?.serverLabel ? { serverLabel: meta.serverLabel } : {})
    })
    if (!this.disposed) {
      const cur = this.getSnapshot()
      this.patch({
        perfByPackage: {
          ...cur.perfByPackage,
          [input.packageId]: snapshot
        },
        heatMapEnabledByPackage: {
          ...cur.heatMapEnabledByPackage,
          [input.packageId]: true
        }
      })
    }
    return snapshot
  }

  setHeatMapEnabled(packageId: string, enabled: boolean): void {
    const cur = this.getSnapshot()
    if (cur.heatMapEnabledByPackage[packageId] === enabled) return
    this.patch({
      heatMapEnabledByPackage: {
        ...cur.heatMapEnabledByPackage,
        [packageId]: enabled
      }
    })
  }

  setPerfSnapshot(packageId: string, snapshot: SsisPerfSnapshot | null, enableHeatMap?: boolean): void {
    const cur = this.getSnapshot()
    const nextPerf = { ...cur.perfByPackage }
    const nextHeat = { ...cur.heatMapEnabledByPackage }
    if (snapshot) {
      nextPerf[packageId] = snapshot
      if (enableHeatMap !== undefined) nextHeat[packageId] = enableHeatMap
    } else {
      this.livePerfRunsByPackage.delete(packageId)
      delete nextPerf[packageId]
      nextHeat[packageId] = false
    }
    this.patch({
      perfByPackage: nextPerf,
      heatMapEnabledByPackage: nextHeat
    })
  }

  private applyExecutionTargets(snapshot: SsisExecutionTargetsSnapshot): void {
    const prev = this.getSnapshot().executionTargets
    const prevResolved = prev?.resolvedTargetId ?? prev?.selectedTargetId
    const nextResolved = snapshot.resolvedTargetId ?? snapshot.selectedTargetId
    this.patch({ executionTargets: snapshot })
    if (prevResolved && nextResolved && prevResolved !== nextResolved) {
      const openPkgs = this.getSnapshot().openPackages
      for (const pkg of openPkgs) {
        if (this.getSnapshot().portabilityByPackage[pkg.id]) {
          void this.analyzePortability(pkg.id, nextResolved)
        }
      }
    }
  }

  async refreshExecutionTargets(forceRefresh = false): Promise<SsisExecutionTargetsSnapshot | null> {
    const fn = this.api.ssisStudio?.listExecutionTargets
    if (!fn || this.disposed) return null
    try {
      const res = await fn({ forceRefresh })
      if (this.disposed || !res.ok) return null
      this.applyExecutionTargets(res.value)
      return res.value
    } catch {
      return null
    }
  }

  async selectExecutionTarget(targetId: string): Promise<SsisExecutionTargetsSnapshot | null> {
    const fn = this.api.ssisStudio?.selectExecutionTarget
    if (!fn || this.disposed) return null
    const snapshot = unwrap(await fn({ targetId }))
    if (this.disposed) return snapshot
    this.applyExecutionTargets(snapshot)
    return snapshot
  }

  async analyzePortability(packageId: string, targetId?: string): Promise<SsisPortabilityReport | null> {
    const fn = this.api.ssisStudio?.analyzePortability
    if (!fn || this.disposed) return null
    const gen = (this.portabilityGenByPackage.get(packageId) ?? 0) + 1
    this.portabilityGenByPackage.set(packageId, gen)
    const cur = this.getSnapshot()
    const effectiveTargetId = targetId ?? cur.executionTargets?.resolvedTargetId ?? cur.executionTargets?.selectedTargetId
    const prev = cur.portabilityByPackage[packageId]
    const prevMatchesTarget = !effectiveTargetId || prev?.report?.resolvedTargetId === effectiveTargetId
    this.patch({
      portabilityByPackage: {
        ...cur.portabilityByPackage,
        [packageId]: {
          packageId,
          ...(effectiveTargetId ? { targetId: effectiveTargetId } : {}),
          report: prevMatchesTarget ? (prev?.report ?? null) : null,
          loading: true
        }
      }
    })
    try {
      const res = await fn({ packageId, ...(targetId ? { targetId } : {}) })
      if (this.disposed || this.portabilityGenByPackage.get(packageId) !== gen) return null
      if (!res.ok) {
        const latest = this.getSnapshot()
        const latestEntry = latest.portabilityByPackage[packageId]
        const keepPrev = !effectiveTargetId || latestEntry?.report?.resolvedTargetId === effectiveTargetId
        this.patch({
          portabilityByPackage: {
            ...latest.portabilityByPackage,
            [packageId]: {
              packageId,
              ...(effectiveTargetId ? { targetId: effectiveTargetId } : {}),
              report: keepPrev ? (latestEntry?.report ?? null) : null,
              loading: false,
              error: res.error
            }
          }
        })
        return null
      }
      const latest = this.getSnapshot()
      const resolvedId = res.value.resolvedTargetId ?? effectiveTargetId
      this.patch({
        portabilityByPackage: {
          ...latest.portabilityByPackage,
          [packageId]: {
            packageId,
            ...(resolvedId ? { targetId: resolvedId } : {}),
            report: res.value,
            loading: false
          }
        }
      })
      return res.value
    } catch (error) {
      if (this.disposed || this.portabilityGenByPackage.get(packageId) !== gen) return null
      const latest = this.getSnapshot()
      const latestEntry = latest.portabilityByPackage[packageId]
      const keepPrev = !effectiveTargetId || latestEntry?.report?.resolvedTargetId === effectiveTargetId
      this.patch({
        portabilityByPackage: {
          ...latest.portabilityByPackage,
          [packageId]: {
            packageId,
            ...(effectiveTargetId ? { targetId: effectiveTargetId } : {}),
            report: keepPrev ? (latestEntry?.report ?? null) : null,
            loading: false,
            error: error instanceof Error ? error.message : 'Could not analyze package portability.'
          }
        }
      })
      return null
    }
  }

  async previewTierBMigration(input: SsisTierBMigrationPreviewInput): Promise<SsisTierBMigrationPreview> {
    const fn = this.api.ssisStudio?.previewTierBMigration
    if (!fn) throw new Error('Tier A -> Tier B migration preview bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async applyTierBMigration(input: SsisTierBMigrationApplyInput): Promise<SsisTierBMigrationApplyResult> {
    const fn = this.api.ssisStudio?.applyTierBMigration
    if (!fn) throw new Error('Tier A -> Tier B migration apply bridge is unavailable.')
    return unwrap(await fn(input))
  }

  openRemoteHostsModal(): void {
    this.workspace?.switchTo('ssis')
    this.patch({ remoteHostsModalOpen: true })
    void this.refreshRemoteHosts()
  }

  closeRemoteHostsModal(): void {
    this.patch({ remoteHostsModalOpen: false })
  }

  async refreshRemoteHosts(): Promise<SsisRemoteHostsSnapshot | null> {
    const fn = this.api.ssisStudio?.listRemoteHosts
    if (!fn || this.disposed) return null
    try {
      const res = await fn()
      if (this.disposed || !res.ok) return null
      this.patch({ remoteHosts: res.value })
      return res.value
    } catch {
      return null
    }
  }

  async pairRemoteHost(input: SsisRemoteHostPairInput): Promise<SsisRemoteHostProfileView> {
    const fn = this.api.ssisStudio?.pairRemoteHost
    if (!fn) throw new Error('Remote execution host pairing bridge is unavailable.')
    const created = unwrap(await fn(input))
    await this.refreshRemoteHosts()
    await this.refreshExecutionTargets()
    return created
  }

  async testRemoteHost(hostId: string): Promise<SsisRemoteHostTestResult> {
    const fn = this.api.ssisStudio?.testRemoteHost
    if (!fn) throw new Error('Remote execution host test bridge is unavailable.')
    const res = unwrap(await fn(hostId))
    await this.refreshRemoteHosts()
    return res
  }

  async probeRemoteHost(hostId: string): Promise<SsisRemoteHostProfileView> {
    const fn = this.api.ssisStudio?.probeRemoteHost
    if (!fn) throw new Error('Remote execution host probe bridge is unavailable.')
    const res = unwrap(await fn(hostId))
    await this.refreshRemoteHosts()
    await this.refreshExecutionTargets()
    return res
  }

  async renewRemoteHostCert(hostId: string): Promise<SsisRemoteHostProfileView> {
    const fn = this.api.ssisStudio?.renewRemoteHostCert
    if (!fn) throw new Error('Remote execution host renew bridge is unavailable.')
    const res = unwrap(await fn(hostId))
    await this.refreshRemoteHosts()
    return res
  }

  async removeRemoteHost(hostId: string): Promise<void> {
    const fn = this.api.ssisStudio?.removeRemoteHost
    if (!fn) throw new Error('Remote execution host remove bridge is unavailable.')
    unwrap(await fn(hostId))
    await this.refreshRemoteHosts()
    await this.refreshExecutionTargets()
  }

  private pluginsRefreshSeq = 0

  openPluginsModal(): void {
    this.workspace?.switchTo('ssis')
    this.patch({ pluginsModalOpen: true })
    void this.refreshPlugins()
  }

  closePluginsModal(): void {
    this.patch({ pluginsModalOpen: false })
  }

  async refreshPlugins(options?: { readonly throwOnError?: boolean }): Promise<SsisPluginsSnapshot | null> {
    const fn = this.api.ssisStudio?.listPlugins
    if (!fn || this.disposed) return null
    const seq = ++this.pluginsRefreshSeq
    try {
      const res = await fn()
      if (this.disposed || this.pluginsRefreshSeq !== seq) return null
      if (!res.ok) {
        if (options?.throwOnError) throw new Error(res.error || 'Could not refresh installed SSIS plugins.')
        return null
      }
      // Preserve existing externalToolProbes across refreshes if workspace remains trusted.
      const prevProbes = new Map<string, SsisPluginEntry['externalToolProbes']>()
      const current = this.getSnapshot()
      if (res.value.workspaceTrusted) {
        for (const p of current.plugins.plugins) {
          if (p.externalToolProbes) prevProbes.set(`${p.id}@${p.version}`, p.externalToolProbes)
        }
      }
      const merged: SsisPluginsSnapshot = {
        ...res.value,
        plugins: res.value.plugins.map(p => {
          const prev = prevProbes.get(`${p.id}@${p.version}`)
          return p.externalToolProbes || !prev ? p : { ...p, externalToolProbes: prev }
        })
      }
      this.patch({ plugins: merged })
      return merged
    } catch (err) {
      if (options?.throwOnError) throw err
      return null
    }
  }

  async installPlugin(input?: SsisPluginsInstallInput): Promise<SsisPluginEntry | null> {
    const fn = this.api.ssisStudio?.installPlugin
    if (!fn) throw new Error('SSIS plugin installation bridge is unavailable.')
    const res = unwrap(await fn(input))
    if (!res) return null
    await this.refreshPlugins()
    return res.plugin
  }

  async pinPlugin(input: SsisPluginsPinInput): Promise<SsisPluginEntry> {
    const fn = this.api.ssisStudio?.pinPlugin
    if (!fn) throw new Error('SSIS plugin pinning bridge is unavailable.')
    const res = unwrap(await fn(input))
    await this.refreshPlugins()
    return res.plugin
  }

  async removePlugin(input: SsisPluginsRemoveInput): Promise<void> {
    const fn = this.api.ssisStudio?.removePlugin
    if (!fn) throw new Error('SSIS plugin removal bridge is unavailable.')
    unwrap(await fn(input))
    await this.refreshPlugins()
  }

  async probePluginTools(input?: SsisPluginsProbeToolsInput): Promise<void> {
    const fn = this.api.ssisStudio?.probePluginTools
    if (!fn) throw new Error('SSIS plugin external tool probe bridge is unavailable.')
    const probed = unwrap(await fn(input))
    if (this.disposed) return
    const byKey = new Map(probed.results.map(r => [`${r.id}@${r.version}`, r.tools]))
    const currentPlugins = this.getSnapshot().plugins
    const nextPlugins: SsisPluginsSnapshot = {
      ...currentPlugins,
      plugins: currentPlugins.plugins.map(p => {
        const tools = byKey.get(`${p.id}@${p.version}`)
        return tools ? { ...p, externalToolProbes: tools } : p
      })
    }
    this.patch({ plugins: nextPlugins })
  }

  private remoteExtInspectSeq = 0

  async openRemoteExtensionEditor(input: SsisRemoteExtInspectInput): Promise<void> {
    const fn = this.api.ssisStudio?.inspectRemoteExtension
    if (!fn) throw new Error('Custom extension inspection bridge is unavailable.')
    const seq = ++this.remoteExtInspectSeq
    this.patch({ busy: true, error: '' })
    try {
      const data = unwrap(await fn(input))
      if (!this.disposed && this.remoteExtInspectSeq === seq) {
        this.patch({ busy: false, remoteExtensionEditor: { input, data } })
      }
    } catch (error) {
      if (!this.disposed && this.remoteExtInspectSeq === seq) {
        this.patch({ busy: false, error: error instanceof Error ? error.message : 'Could not inspect custom extension.' })
      }
      throw error
    }
  }

  async applyRemoteExtensionUpdates(
    updates: readonly SsisRemoteExtApplyInput['updates'][number][]
  ): Promise<{
    readonly ok: boolean
    readonly message: string
    readonly diagnostics: readonly { readonly code: string; readonly severity: 'error' | 'warning' | 'info'; readonly message: string; readonly propertyName?: string }[]
  }> {
    const fn = this.api.ssisStudio?.applyRemoteExtension
    const active = this.getSnapshot().remoteExtensionEditor
    if (!fn || !active) throw new Error('Custom extension apply bridge is unavailable.')
    const res = unwrap(await fn({
      packageId: active.input.packageId,
      targetKind: active.input.targetKind,
      ...(active.input.taskId ? { taskId: active.input.taskId } : {}),
      ...(active.input.taskRefId ? { taskRefId: active.input.taskRefId } : {}),
      ...(active.input.taskName ? { taskName: active.input.taskName } : {}),
      ...(active.input.componentId ? { componentId: active.input.componentId } : {}),
      ...(active.input.componentName ? { componentName: active.input.componentName } : {}),
      ...(active.input.targetId ? { targetId: active.input.targetId } : {}),
      updates: [...updates]
    }))
    if (res.apply.ok && res.apply.changed) {
      const cur = this.getSnapshot()
      const pkgId = active.input.packageId
      this.patch({
        packageReloadSeqByPackage: {
          ...cur.packageReloadSeqByPackage,
          [pkgId]: (cur.packageReloadSeqByPackage[pkgId] ?? 0) + 1
        }
      })
    }
    return {
      ok: res.apply.ok,
      message: res.apply.message,
      diagnostics: res.apply.diagnostics
    }
  }

  closeRemoteExtensionEditor(): void {
    this.patch({ remoteExtensionEditor: null })
  }

  private remoteWinFormsOrigin: {
    readonly input: SsisRemoteExtInspectInput
    readonly targetLabel: string
    readonly targetName: string
    readonly availableModes: readonly SsisRemoteWinFormsMode[]
  } | null = null
  private activeRemoteWinFormsPromise: Promise<void> | null = null

  async openRemoteWinFormsFromExtension(mode: SsisRemoteWinFormsMode): Promise<void> {
    const active = this.getSnapshot().remoteExtensionEditor
    if (!active) return
    const origin = {
      input: active.input,
      targetLabel: active.data.targetLabel,
      targetName: active.data.inspect.targetName,
      availableModes: active.data.remoteWinFormsModes
    }
    this.remoteWinFormsOrigin = origin
    await this.launchRemoteWinFormsSession(origin, mode)
  }

  async switchRemoteWinFormsMode(mode: SsisRemoteWinFormsMode): Promise<void> {
    const origin = this.remoteWinFormsOrigin
    const current = this.getSnapshot().remoteWinFormsSession
    if (!origin || !current || current.mode === mode) return
    // M7: Await prior cancel AND prior openRemoteWinForms settlement before starting the next mode
    // so the new session never races WinFormsModalTracker (BUSY).
    const prior = this.activeRemoteWinFormsPromise
    await this.cancelRemoteWinFormsSession().catch(() => {})
    if (prior) {
      await prior.catch(() => {})
    }
    await this.launchRemoteWinFormsSession(origin, mode)
  }

  private launchRemoteWinFormsSession(
    origin: {
      readonly input: SsisRemoteExtInspectInput
      readonly targetLabel: string
      readonly targetName: string
      readonly availableModes: readonly SsisRemoteWinFormsMode[]
    },
    mode: SsisRemoteWinFormsMode
  ): Promise<void> {
    const run = this.executeRemoteWinFormsSession(origin, mode)
    this.activeRemoteWinFormsPromise = run
    return run.finally(() => {
      if (this.activeRemoteWinFormsPromise === run) {
        this.activeRemoteWinFormsPromise = null
      }
    })
  }

  private async executeRemoteWinFormsSession(
    origin: {
      readonly input: SsisRemoteExtInspectInput
      readonly targetLabel: string
      readonly targetName: string
      readonly availableModes: readonly SsisRemoteWinFormsMode[]
    },
    mode: SsisRemoteWinFormsMode
  ): Promise<void> {
    const fn = this.api.ssisStudio?.openRemoteWinForms
    if (!fn) throw new Error('Remote WinForms bridge is unavailable.')

    const sessionId = crypto.randomUUID()
    this.patch({
      remoteWinFormsSession: {
        sessionId,
        mode,
        availableModes: origin.availableModes,
        targetLabel: origin.targetLabel,
        targetName: origin.targetName,
        status: 'connecting',
        width: 960,
        height: 640,
        dpi: 96,
        dpiScale: typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1,
        virtualOriginX: 0,
        virtualOriginY: 0,
        frameCount: 0,
        hostDesktopVisibleWarning: 'The native WinForms dialog is currently visible on the interactive Windows host desktop.',
        pendingTiles: [],
        tilesRevision: 0,
        tileQueue: []
      }
    })

    try {
      const res = unwrap(await fn({
        sessionId,
        packageId: origin.input.packageId,
        targetKind: origin.input.targetKind,
        ...(origin.input.taskId ? { taskId: origin.input.taskId } : {}),
        ...(origin.input.taskRefId ? { taskRefId: origin.input.taskRefId } : {}),
        ...(origin.input.taskName ? { taskName: origin.input.taskName } : {}),
        ...(origin.input.componentId ? { componentId: origin.input.componentId } : {}),
        ...(origin.input.componentName ? { componentName: origin.input.componentName } : {}),
        ...(origin.input.targetId ? { targetId: origin.input.targetId } : {}),
        mode,
        viewportWidth: 960,
        viewportHeight: 640,
        clientDpiScale: typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
      }))
      if (!this.disposed) {
        const cur = this.getSnapshot()
        if (res.changed) {
          const pkgId = origin.input.packageId
          this.patch({
            packageReloadSeqByPackage: {
              ...cur.packageReloadSeqByPackage,
              [pkgId]: (cur.packageReloadSeqByPackage[pkgId] ?? 0) + 1
            }
          })
        }
        const live = this.getSnapshot().remoteWinFormsSession
        if (live && live.sessionId === sessionId) {
          this.patch({
            remoteWinFormsSession: {
              ...live,
              status: res.supported ? 'completed' : 'error',
              statusMessage: res.changed
                ? 'Saved changes from native WinForms editor.'
                : (res.message ?? (res.cancelled ? 'Native WinForms editor was cancelled.' : 'Native WinForms session finished.')),
              ...(!res.supported && res.message ? { errorMessage: res.message } : {})
            }
          })
        }
      }
    } catch (error) {
      if (!this.disposed) {
        const live = this.getSnapshot().remoteWinFormsSession
        if (live && live.sessionId === sessionId) {
          this.patch({
            remoteWinFormsSession: {
              ...live,
              status: 'error',
              errorMessage: error instanceof Error ? error.message : 'Remote WinForms session failed.'
            }
          })
        }
      }
    }
  }

  async sendRemoteWinFormsInput(input: SsisRemoteWinFormsInputCommand): Promise<SsisRemoteWinFormsInputResult> {
    const fn = this.api.ssisStudio?.sendRemoteWinFormsInput
    if (!fn) return { accepted: false, active: false }
    const res = await fn(input)
    return res.ok ? res.value : { accepted: false, active: false }
  }

  async remoteWinFormsClipboard(input: SsisRemoteWinFormsClipboardInput): Promise<SsisRemoteWinFormsClipboardResult> {
    const fn = this.api.ssisStudio?.remoteWinFormsClipboard
    if (!fn) return { ok: false, active: false, action: input.action }
    return unwrap(await fn(input))
  }

  async resizeRemoteWinForms(input: SsisRemoteWinFormsResizeInput): Promise<SsisRemoteWinFormsResizeResult> {
    const fn = this.api.ssisStudio?.resizeRemoteWinForms
    if (!fn) return { resized: false, active: false, width: input.width, height: input.height }
    const res = await fn(input)
    return res.ok ? res.value : { resized: false, active: false, width: input.width, height: input.height }
  }

  async cancelRemoteWinFormsSession(): Promise<void> {
    const cur = this.getSnapshot().remoteWinFormsSession
    const fn = this.api.ssisStudio?.cancelRemoteWinForms
    if (!cur || !fn) return
    await fn(cur.sessionId).catch(() => {})
  }

  closeRemoteWinFormsModal(): void {
    this.patch({ remoteWinFormsSession: null })
  }

  private async refreshSideLists(): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis || this.disposed) return
    const [recent, vault] = await Promise.all([ssis.listRecent(), ssis.listVault()])
    if (this.disposed) return
    if (recent.ok) this.patch({ recent: recent.value })
    if (vault.ok) this.patch({ vault: vault.value })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.restoreSeq += 1
    this.lastRefreshSignature = null
    this.cancelPendingExecFlush()
    this.pendingExecEvents.length = 0
    this.shadowSnapshot = null
    this.pendingExecNotify = false
    this.tombstonedViewers.clear()
    this.tombstonedRunPackages.clear()
    this.stagedLaunchIspac = null
    this.panelCloseHandler = null
    this.releaseAllLocalLongRuns()
    this.livePerfRunsByPackage.clear()
    this.packageNodeMetaByPackage.clear()
    this.unsubscribers.splice(0).forEach(stop => stop())
    this.dirtyMap.clear()
    this.contextStore.dispose()
    this.clearListeners()
  }
}
