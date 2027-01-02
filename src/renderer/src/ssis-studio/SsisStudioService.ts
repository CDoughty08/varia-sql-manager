import type { OpenSsisLaunchFile } from '../../../shared/contracts'
import type {
  SsisCloseSolutionInput, SsisCreatePackageInput, SsisCreateProjectInput, SsisDuplicatePackageInput,
  SsisPickedFolder, SsisProjectSummary, SsisRenamePackageInput, SsisSetSecretInput, SsisUnlockProjectInput,
  SsisUnlockProjectResult, SsisUpdateSolutionMetaInput, SsisUpdateSolutionMetaResult, SsisWorkspaceOpenMode,
  SsisWorkspaceSnapshot
} from '../../../shared/ssis-studio/contracts'
import type { SsisConnectionManagerView, SsisDeleteConnectionManagerInput, SsisMoveConnectionScopeInput, SsisOpenInSqlWorkbenchInput, SsisSaveConnectionManagerInput, SsisTestConnectionInput } from '../../../shared/ssis-studio/connections'
import type { SsisApplySchemaPropagationInput, SsisLoadDataFlowInput, SsisPlanSchemaPropagationInput, SsisRefreshMetadataInput, SsisSaveDataFlowInput } from '../../../shared/ssis-studio/dataflow'
import type { SsisBuildIspacInput, SsisDeployProjectInput, SsisDiffDeployInput, SsisImportProjectInput, SsisListCatalogInput, SsisPickedIspacFile } from '../../../shared/ssis-studio/deploy'
import type { SsisDiffCompareInput, SsisDiffContextInput, SsisDiffListBranchFilesInput, SsisDiffLoadPrInput, SsisDiffMode } from '../../../shared/ssis-studio/diff'
import type { SsisEnvApplySyncInput, SsisEnvGenerateSyncScriptInput, SsisEnvMatrixLoadInput } from '../../../shared/ssis-studio/env-matrix'
import type { SsisActiveExecutionSnapshot, SsisDataViewerAttachSpec, SsisDataViewerControlInput, SsisDataViewerExportInput, SsisExecutionEvent, SsisStartExecutionInput } from '../../../shared/ssis-studio/execution'
import type { SsisExpressionEditorRequest } from '../../../shared/ssis-studio/expression-hook'
import type { SsisScopeItem } from '../../../shared/ssis-studio/expression-scope'
import type { SsisEvaluateExpressionInput, SsisSavePackageVariablesInput, SsisSaveProjectParamsInput } from '../../../shared/ssis-studio/expressions'
import type { SsisSavePackagePropertiesInput, SsisSaveProjectPropertiesInput } from '../../../shared/ssis-studio/properties'
import type { SsisListExtensionsInput } from '../../../shared/ssis-studio/extensions'
import type { SsisSavePackageGraphInput, SsisSavePackageLayoutInput } from '../../../shared/ssis-studio/graph'
import type { SsisPerfListRunsInput, SsisPerfLoadRunInput, SsisPerfSnapshot } from '../../../shared/ssis-studio/perf'
import type { SsisPluginsInstallInput, SsisPluginsPinInput, SsisPluginsProbeToolsInput, SsisPluginsRemoveInput } from '../../../shared/ssis-studio/plugins'
import type { SsisRemoteWinFormsMode, SsisTierBMigrationApplyInput, SsisTierBMigrationPreviewInput } from '../../../shared/ssis-studio/portability'
import type { SsisRemoteExtApplyInput, SsisRemoteExtInspectInput, SsisRemoteHostPairInput } from '../../../shared/ssis-studio/remote-hosts'
import type { SsisRemoteWinFormsClipboardInput, SsisRemoteWinFormsInputCommand, SsisRemoteWinFormsResizeInput } from '../../../shared/ssis-studio/remote-winforms'
import type {
  ScriptLangDiagnosticItem, SsisScriptCreateFileInput, SsisScriptEditorSession, SsisScriptListCSharpLibrariesInput,
  SsisScriptOpenInput, SsisScriptTierABuildOutcome, SsisScriptUpdateManifestRefsInput, SsisScriptVerifyNuGetInput
} from '../../../shared/ssis-studio/script-lang'
import type {
  SsisScriptDetachInput, SsisScriptEnsureExternalizedInput, SsisScriptInspectTargetInput, SsisScriptLinkSharedInput,
  SsisScriptPromoteToSharedInput, SsisScriptScanContractInput, SsisScriptSyncWrappersInput,
  SsisScriptUpdateBindingsInput, SsisScriptUpdateConfigInput
} from '../../../shared/ssis-studio/scripts'
import type { SsisFindReferencesInput, SsisSearchCategory, SsisSearchJumpTarget, SsisSolutionSearchInput, SsisSolutionSearchMatch, SsisSymbolKind } from '../../../shared/ssis-studio/search'
import type { SsisBlueprintCheckUpdatesInput, SsisBlueprintDeleteInput, SsisBlueprintInstantiateInput, SsisBlueprintPreviewReapplyInput, SsisBlueprintReapplyInput, SsisBlueprintSaveInput, SsisInsertSharedScriptInput } from '../../../shared/ssis-studio/blueprints'
import {
  normalizeWinFormsSessions,
  type SsisOpenWinFormsInput,
  type SsisWinFormsStatePayload
} from '../../../shared/ssis-studio/winforms'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore, WorkbenchEvent } from '../core/types'
import type { SsisDirtyCloseGuard, SsisDirtyDocument } from '../services/files'
import type { LongRunService } from '../services/long-runs'
import type { WorkspaceService } from '../services/workspace'
import type { SsisProjectEnvPreview } from './env-matrix-merge'
import { isSsisEditorDirtyDoc, type SsisEditorKind } from './services/changed-files'
import { SsisConnectionsAndPackagesController } from './services/connections-and-packages'
import { SsisDiagnosticsAndDiffController } from './services/diagnostics-and-diff'
import { SsisDirtyAndPanelsController } from './services/dirty-and-panels'
import { SsisExecutionEventBatcher, subscribeSsisStudioApiEvents } from './services/exec-batcher'
import { SsisExecutionController, type ExecutionScopeFilter } from './services/execution-controller'
import { indexPackageExecutablesMeta, SsisExecutionEventReducer } from './services/execution-reducer'
import { getExpressionScope } from './services/expression-scope'
import { PackageLinkLock } from './services/package-link-lock'
import { confirmScriptSaves } from './services/script-saves'
import { SsisProjectSaves } from './services/project-saves'
import { SsisRemoteAndPluginsController } from './services/remote-and-plugins'
import { SsisSearchAndLibrariesController } from './services/search-and-libraries'
import {
  deactivatedSsisStudioPatch, emptySsisWorkspace, initialSsisStudioSnapshot,
  type DirtyEntry, type RegisterDirtyDocumentOptions, type SsisConnectionEditorState, type SsisOpenPackageRef, type SsisPackageDiagnosticsState,
  type SsisPackageExecutionState, type SsisPackagePortabilityState, type SsisServiceHost,
  type SsisSolutionAppearanceTarget, type SsisSolutionClosedEvent, type SsisStudioConfirmApi,
  type SsisStudioContextState, type SsisStudioSnapshot
} from './services/types'
import { activeProjectIdInSnapshot, activeWorkspacesFromSnapshot, multiWorkspaceRefreshSignature, projectByIdInWorkspaces, solutionById, solutionForPackage, solutionForProject } from './services/workspace-collection'
import { SsisWorkspaceLifecycleController } from './services/workspace-lifecycle'
import { reconcileWorkspaceApply } from './services/workspace-reconcile'

export {
  emptySsisWorkspace, type SsisConnectionEditorState, type SsisOpenPackageRef, type SsisPackageDiagnosticsState,
  type SsisPackageExecutionState, type SsisPackagePortabilityState, type SsisSolutionAppearanceTarget,
  type SsisSolutionClosedEvent, type SsisStudioContextState, type SsisStudioSnapshot
}

class SsisContextStore extends SnapshotStore<SsisStudioContextState> {
  set(next: SsisStudioContextState): void { this.publish(next) }
  dispose(): void { this.clearListeners() }
}

/**
 * Multi-solution renderer store facade for SSIS Studio, coordinating cohesive controller modules
 * under `src/renderer/src/ssis-studio/services/` while preserving the full public API.
 */
export class SsisStudioService extends SnapshotStore<SsisStudioSnapshot> implements Disposable {
  private disposed = false
  private workspaceEverOpened = false
  private busyCount = 0
  private lastRefreshSignature: string | null = null
  private readonly execBatcher: SsisExecutionEventBatcher
  private readonly unsubscribers: (() => void)[] = []
  private readonly dirtyMap = new Map<string, DirtyEntry>()
  private readonly contextStore: SsisContextStore
  private stagedLaunchIspac: SsisPickedIspacFile | null = null
  private readonly deactivateListeners = new Set<() => void>()
  private readonly packageReloadListeners = new Set<(packageId: string) => void>()
  private readonly solutionClosedListeners = new Set<(event: SsisSolutionClosedEvent) => void>()

  private readonly execReducer: SsisExecutionEventReducer
  private readonly executionCtrl: SsisExecutionController
  private readonly lifecycleCtrl: SsisWorkspaceLifecycleController
  private readonly connPkgCtrl: SsisConnectionsAndPackagesController
  private readonly searchLibCtrl: SsisSearchAndLibrariesController
  private readonly diagDiffCtrl: SsisDiagnosticsAndDiffController
  private readonly remotePluginsCtrl: SsisRemoteAndPluginsController
  private readonly dirtyPanelsCtrl: SsisDirtyAndPanelsController
  private readonly projectSaves: SsisProjectSaves

  readonly context: ExternalStore<SsisStudioContextState>
  readonly dirtyCloseGuard: SsisDirtyCloseGuard
  readonly confirmScriptSaves: (packageId: string, action: 'run' | 'validate', current: () => boolean) => Promise<boolean>
  readonly packageLinks = new PackageLinkLock(notice => this.showNotice(notice), (packageId, link) => this.connPkgCtrl.savingPackage(packageId, link))

  constructor(
    private readonly api: SsisStudioConfirmApi,
    private readonly workspace?: Pick<WorkspaceService, 'switchTo'> & { readonly ssisEnabled?: boolean },
    private readonly events?: { emit(event: WorkbenchEvent): void },
    options: { readonly detectExternalChanges?: () => boolean } = {}
  ) {
    super(initialSsisStudioSnapshot(api.platform))
    this.contextStore = new SsisContextStore({ solutionOpen: false, trusted: false, hasDirty: false })
    this.context = this.contextStore

    const host: SsisServiceHost = {
      api: this.api,
      workspace: this.workspace,
      events: this.events,
      dirtyMap: this.dirtyMap,
      isDisposed: () => this.disposed,
      getSnapshot: () => this.getSnapshot(),
      patch: update => this.patch(update),
      runBusy: action => this.runBusy(action),
      applyWorkspace: (ws, opts) => this.applyWorkspace(ws, opts),
      bumpRestoreSeq: () => this.lifecycleCtrl.bumpRestoreSeq(),
      syncDirtyList: () => this.syncDirtyList(),
      syncContextStore: (open, trusted, dirty) => this.syncContextStore(open, trusted, dirty),
      detectExternalChanges: options.detectExternalChanges ?? (() => true),
      discardDirtyDocument: id => this.dirtyPanelsCtrl.discardDirtyDocument(id),
      emitPackageReload: id => { for (const listener of [...this.packageReloadListeners]) listener(id) },
      raisePackageReload: all => {
        for (const id of all) if (this.packageLinks.isLocked(id)) void this.packageLinks.whenFree(id).then(() => { if (!host.isDisposed()) host.raisePackageReload([id]) })
        const ids = all.filter(id => !this.packageLinks.isLocked(id))
        for (const id of ids) this.diagDiffCtrl.clearValidationDiagnostics(id)
        const seqs = { ...this.getSnapshot().packageReloadSeqByPackage }
        for (const id of ids) seqs[id] = (seqs[id] ?? 0) + 1
        this.patch({ packageReloadSeqByPackage: seqs })
      },
      nativeEditor: (packageId, run) => this.connPkgCtrl.nativeEditor(packageId, run),
      packageLinks: this.packageLinks,
      confirmDirty: (scope, opts) => this.dirtyPanelsCtrl.confirmDirty(scope, opts),
      confirmDirtyDocs: (docs, opts) => this.dirtyPanelsCtrl.confirmDirtyDocs(docs, opts),
      confirmActiveExecutions: scope => this.executionCtrl.confirmActiveExecutions(scope),
      stopActiveExecutions: scope => this.executionCtrl.stopActiveExecutions(scope),
      detachActiveDataViewers: pkgId => this.executionCtrl.detachActiveDataViewers(pkgId),
      scrubDataViewers: (pkgId, viewerId) => this.executionCtrl.scrubDataViewers(pkgId, viewerId),
      releaseLocalLongRun: runId => this.executionCtrl.releaseLocalLongRun(runId),
      indexPackageExecutablesMeta: (pkgId, loaded) => {
        const root = this.execReducer.packageNodeMetaByPackage.get(pkgId)?.get('package')
        const pkgMeta = loaded.dtsId || loaded.refId || loaded.packageName
          ? { dtsId: loaded.dtsId, refId: loaded.refId, packageName: loaded.packageName }
          : root ? { dtsId: root.executableId ?? undefined, refId: root.executablePath ?? undefined, packageName: root.executableName } : undefined
        this.execReducer.packageNodeMetaByPackage.set(pkgId, indexPackageExecutablesMeta(loaded.executables, pkgMeta))
      },
      markValidationStale: pkgId => this.diagDiffCtrl.markValidationStale(pkgId),
      setBuildDiagnostics: (pkgId, items) => this.diagDiffCtrl.setBuildDiagnostics(pkgId, items),
      openPackage: pkg => this.dirtyPanelsCtrl.openPackage(pkg),
      projectById: id => this.projectById(id),
      solutionById: id => this.solutionById(id),
      solutionForProject: id => this.solutionForProject(id),
      solutionForPackage: id => this.solutionForPackage(id),
      activeProjectId: () => this.activeProjectId(),
      refreshConnections: id => this.connPkgCtrl.refreshConnections(id),
      refreshSharedScripts: id => this.searchLibCtrl.refreshSharedScripts(id),
      refreshBlueprints: id => this.searchLibCtrl.refreshBlueprints(id),
      refreshVault: () => this.lifecycleCtrl.refreshVault(),
      refreshSideLists: () => this.lifecycleCtrl.refreshSideLists(),
      refreshExecutionTargets: force => this.executionCtrl.refreshExecutionTargets(force),
      cancelRequest: id => this.cancelRequest(id),
      openImportModal: () => this.searchLibCtrl.openImportModal(),
      setStagedLaunchIspac: file => { this.stagedLaunchIspac = file },
      takeStagedLaunchIspac: () => { const f = this.stagedLaunchIspac; this.stagedLaunchIspac = null; return f },
      emitSolutionClosed: event => { for (const listener of [...this.solutionClosedListeners]) listener(event) }
    }

    this.confirmScriptSaves = (packageId, action, current) => confirmScriptSaves(host, packageId, action, current)
    this.execReducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => this.workspaceEverOpened,
      trackLocalLongRun: (runId, pkgName) => this.executionCtrl.trackLocalLongRun(runId, pkgName),
      releaseLocalLongRun: runId => this.executionCtrl.releaseLocalLongRun(runId)
    })
    this.executionCtrl = new SsisExecutionController(host, this.execReducer)
    this.lifecycleCtrl = new SsisWorkspaceLifecycleController(host, this.executionCtrl.packageRuns)
    this.connPkgCtrl = new SsisConnectionsAndPackagesController(host)
    this.searchLibCtrl = new SsisSearchAndLibrariesController(host)
    this.diagDiffCtrl = new SsisDiagnosticsAndDiffController(host)
    this.remotePluginsCtrl = new SsisRemoteAndPluginsController(host)
    this.dirtyPanelsCtrl = new SsisDirtyAndPanelsController(
      host,
      () => this.searchLibCtrl.closeSearchDock(),
      () => this.diagDiffCtrl.closeSemanticDiff(),
      packageId => this.executionCtrl.packageRuns.confirmPackageRunClose(packageId)
    )
    this.dirtyCloseGuard = this.dirtyPanelsCtrl.dirtyCloseGuard
    this.projectSaves = new SsisProjectSaves(host, this.dirtyCloseGuard)

    const rawGetSnapshot = this.getSnapshot
    this.execBatcher = new SsisExecutionEventBatcher(
      this.execReducer,
      rawGetSnapshot,
      next => this.publish(next),
      () => this.disposed
    )
    this.getSnapshot = (): SsisStudioSnapshot => this.execBatcher.readSnapshot()

    if (this.api.ssisStudio) {
      this.unsubscribers.push(...subscribeSsisStudioApiEvents(this.api, {
        isDisposed: () => this.disposed,
        getSnapshot: () => this.getSnapshot(),
        applyWorkspace: next => this.applyWorkspace(next, { onlyBumpOnNewSolution: true }),
        patch: update => this.patch(update),
        onRecent: recent => this.patch({ recent }),
        onWinForms: payload => { this.winFormsEventReceived = true; this.applyWinFormsState(payload) },
        onExecutionEvent: event => this.execBatcher.enqueue(event),
        onExecutionTargets: targets => this.executionCtrl.applyExecutionTargets(targets),
        onRemoteHosts: remoteHosts => this.patch({ remoteHosts })
      }))
      void this.hydrate()
      void this.refreshExecutionTargets()
      void this.refreshRemoteHosts()
    }
  }

  onDidDeactivate(listener: () => void): Disposable {
    this.deactivateListeners.add(listener)
    return { dispose: () => { this.deactivateListeners.delete(listener) } }
  }

  onSolutionClosed(listener: (event: SsisSolutionClosedEvent) => void): Disposable {
    this.solutionClosedListeners.add(listener)
    return { dispose: () => { this.solutionClosedListeners.delete(listener) } }
  }

  private patch(update: Partial<SsisStudioSnapshot>): void {
    if (this.disposed) return
    const base = this.execBatcher.drainBase()
    this.execBatcher.resetPending()
    const next = { ...base, ...update }
    if (next.activeSolutionId && next.activeSolutionId !== base.activeSolutionId) {
      void this.executionCtrl.selectExecutionTarget({ restoreSolutionId: next.activeSolutionId }).catch(error => {
        if (this.getSnapshot().activeSolutionId === next.activeSolutionId) {
          this.patch({ error: error instanceof Error ? error.message : 'Could not restore the SSIS execution target.' })
        }
      })
    }
    this.publish(next)
    if (
      next.dirtyDocuments !== base.dirtyDocuments || next.activePackageId !== base.activePackageId
      || next.activePanelId !== base.activePanelId || next.activeScriptSession !== base.activeScriptSession
      || next.semanticDiffOpen !== base.semanticDiffOpen || next.selectedNodeKey !== base.selectedNodeKey
      || next.activeSolutionId !== base.activeSolutionId
    ) {
      this.contextStore.set({ ...this.contextStore.getSnapshot() })
    }
  }

  flushPendingExecutionEvents(): void { this.execBatcher.flush() }

  applyExecutionEvent(event: SsisExecutionEvent): void { this.execBatcher.applyImmediate(event) }

  private applyWorkspace(
    workspace: SsisWorkspaceSnapshot,
    options?: { readonly fromSessionRestore?: boolean; readonly preserveRestoreSeq?: boolean; readonly onlyBumpOnNewSolution?: boolean }
  ): void {
    const restoreCb = this.lifecycleCtrl.inFlightRestoreHandler()
    if (restoreCb) restoreCb(workspace)
    const current = this.getSnapshot()
    const reconciled = reconcileWorkspaceApply(current, workspace, this.api.platform, {
      invalidateSearch: () => this.searchLibCtrl.invalidateSearch(),
      tombstonedViewers: this.execReducer.tombstonedViewers,
      rememberRunPackageTombstone: (runId, pkgId) => this.execReducer.rememberRunPackageTombstone(runId, pkgId),
      lintGenByPackage: this.diagDiffCtrl.lintGenByPackage,
      validateGenByPackage: this.diagDiffCtrl.validateGenByPackage,
      portabilityGenByPackage: this.executionCtrl.portabilityGenByPackage,
      livePerfRunsByPackage: this.execReducer.livePerfRunsByPackage,
      packageNodeMetaByPackage: this.execReducer.packageNodeMetaByPackage,
      releaseLocalLongRun: runId => this.executionCtrl.releaseLocalLongRun(runId),
      closeScriptSession: this.api.ssisStudio?.closeScriptSession
        ? sid => { void this.api.ssisStudio!.closeScriptSession!({ sessionId: sid }).catch(() => {}) }
        : undefined
    })

    const hasOpen = workspace.kind !== 'none' || (workspace.workspaces && workspace.workspaces.length > 0)
    if (hasOpen) {
      this.workspaceEverOpened = true
      const shouldBump = !options?.fromSessionRestore
        && !options?.preserveRestoreSeq
        && !restoreCb
        && (!options?.onlyBumpOnNewSolution || reconciled.addedSolutionIds.length > 0)
      if (shouldBump) this.lifecycleCtrl.bumpRestoreSeq()
    }

    const refreshSig = reconciled.workspaceCleared ? null : multiWorkspaceRefreshSignature(reconciled.workspaces)
    const refresh = refreshSig !== null && refreshSig !== this.lastRefreshSignature
    const listsLibraries = Boolean(this.api.ssisStudio?.listSharedScripts || this.api.ssisStudio?.listBlueprints)
    const opened = refresh && listsLibraries ? reconciled.addedSolutionIds : []
    for (const closed of reconciled.closedEvents) this.executionCtrl.packageRuns.cancelStarts(new Set(closed.packageIds))
    this.patch(opened.length > 0 ? { ...reconciled.patch, librariesLoading: [...current.librariesLoading, ...opened] } : reconciled.patch)
    this.syncContextStore(!reconciled.workspaceCleared, reconciled.activeWorkspace.trusted, this.dirtyMap.size > 0)
    for (const closed of reconciled.closedEvents) {
      for (const listener of [...this.solutionClosedListeners]) listener(closed)
    }
    this.lastRefreshSignature = refreshSig
    if (!refresh) return
    if (this.api.ssisStudio?.listConnections) void this.connPkgCtrl.refreshConnectionsForWorkspaces(reconciled.workspaces)
    if (listsLibraries) void this.searchLibCtrl.refreshLibraries(opened)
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
      // Do not overwrite an already-opened workspace or bump restoreSeq from passive startup hydration.
      if (ws.ok && !this.workspaceEverOpened) this.applyWorkspace(ws.value, { preserveRestoreSeq: true })
      if (recent.ok) this.patch({ recent: recent.value })
      if (vault.ok) this.patch({ vault: vault.value })
      if (wf.ok && !this.winFormsEventReceived) this.applyWinFormsState(wf.value)
      if (execs.ok && execs.value.length > 0) this.patch(this.execReducer.hydrateActiveExecutions(this.getSnapshot(), execs.value))
    } catch { /* Initial hydration is best-effort. */ }
  }

  private winFormsEventReceived = false

  private applyWinFormsState(payload: SsisWinFormsStatePayload): void {
    const sessions = normalizeWinFormsSessions(payload)
    this.patch({
      winFormsSessions: sessions,
      winFormsSession: sessions.length > 0 ? sessions[sessions.length - 1]! : null
    })
  }

  private async runBusy<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (this.disposed) return undefined
    this.busyCount += 1
    this.patch({ busy: true, error: '' })
    try { return await action() }
    catch (error) { this.patch({ error: error instanceof Error ? error.message : 'The SSIS Studio operation failed.' }); return undefined }
    finally { this.busyCount = Math.max(0, this.busyCount - 1); if (!this.disposed) this.patch({ busy: this.busyCount > 0 }) }
  }

  private syncContextStore(solutionOpen?: boolean, trusted?: boolean, hasDirty?: boolean): void {
    const prev = this.contextStore.getSnapshot()
    const nextOpen = solutionOpen ?? prev.solutionOpen
    const nextTrusted = trusted ?? prev.trusted
    const nextDirty = hasDirty ?? prev.hasDirty
    if (prev.solutionOpen !== nextOpen || prev.trusted !== nextTrusted || prev.hasDirty !== nextDirty) {
      this.contextStore.set({ solutionOpen: nextOpen, trusted: nextTrusted, hasDirty: nextDirty })
    }
  }

  private syncDirtyList(): void {
    const editors: SsisDirtyDocument[] = []
    const rest: SsisDirtyDocument[] = []
    for (const { doc } of this.dirtyMap.values()) {
      if (isSsisEditorDirtyDoc(doc.id)) editors.push(doc)
      else rest.push(doc)
    }
    this.patch({ dirtyDocuments: editors.length === 0 ? rest : [...editors, ...rest] })
    this.projectSaves.invalidateDirty()
    this.syncContextStore(undefined, undefined, this.dirtyMap.size > 0)
  }

  async confirmAllDirty(): Promise<boolean> {
    try {
      if (!await this.executionCtrl.confirmActiveExecutions()) return false
      return await this.dirtyPanelsCtrl.confirmDirty(undefined, { commitDiscard: false })
    } catch (error) {
      this.patch({ error: error instanceof Error ? error.message : 'Could not confirm unsaved SSIS Studio changes.' })
      return false
    }
  }

  async deactivate(): Promise<void> {
    if (this.disposed) return
    const snap = this.getSnapshot()
    this.stagedLaunchIspac = null
    this.searchLibCtrl.closeSearchDock()
    await this.executionCtrl.stopActiveExecutions()
    for (const pkgId of Object.keys(snap.liveViewersByPackage)) {
      this.executionCtrl.detachActiveDataViewers(pkgId)
      this.executionCtrl.scrubDataViewers(pkgId)
    }
    const closingScript = snap.activeScriptSession
    this.dirtyMap.clear()
    this.syncContextStore(undefined, undefined, false)
    this.patch(deactivatedSsisStudioPatch)
    if (closingScript && this.api.ssisStudio?.closeScriptSession) {
      await this.api.ssisStudio.closeScriptSession({ sessionId: closingScript.sessionId }).catch(() => {})
    }
    for (const listener of [...this.deactivateListeners]) listener()
  }

  // Multi-solution selectors & UI state
  solutionById(solutionId?: string): SsisWorkspaceSnapshot | undefined { return solutionById(activeWorkspacesFromSnapshot(this.getSnapshot()), solutionId ?? this.getSnapshot().activeSolutionId) }
  solutionForProject(projectId: string): SsisWorkspaceSnapshot | undefined { return solutionForProject(activeWorkspacesFromSnapshot(this.getSnapshot()), projectId) }
  solutionForPackage(packageId: string): SsisWorkspaceSnapshot | undefined { return solutionForPackage(activeWorkspacesFromSnapshot(this.getSnapshot()), packageId) }
  projectById(projectId: string): SsisProjectSummary | undefined { return projectByIdInWorkspaces(activeWorkspacesFromSnapshot(this.getSnapshot()), projectId) }
  activeProjectId(): string | undefined { return activeProjectIdInSnapshot(this.getSnapshot()) }

  setFilter(filter: string): void { this.patch({ filter }) }
  /** Selects a tree node, which Properties then shows. It never opens a document. */
  selectNode(selectedNodeKey: string | null): void { this.patch({ selectedNodeKey, nodeActivationSeq: this.getSnapshot().nodeActivationSeq + 1 }) }
  /** Selects a tree node and opens its document (double-click, Enter, a command). */
  openNode(selectedNodeKey: string): void {
    const cur = this.getSnapshot()
    this.patch({ selectedNodeKey, nodeActivationSeq: cur.nodeActivationSeq + 1, nodeOpenSeq: cur.nodeOpenSeq + 1 })
  }
  clearError(): void { this.patch({ error: '' }) }
  clearNotice(): void { this.patch({ notice: '' }) }
  showNotice(notice: string): void { this.patch({ notice }) }
  setActiveTab(activeTab: 'overview' | 'connections'): void { this.patch({ activeTab }) }
  openNewPackageModal(projectId: string): void { this.workspace?.switchTo('ssis'); this.patch({ packageNameModal: { mode: 'create', projectId, initialName: '' }, error: '' }) }
  openRenamePackageModal(projectId: string, packageId: string, currentName: string): void { this.workspace?.switchTo('ssis'); this.patch({ packageNameModal: { mode: 'rename', projectId, packageId, initialName: currentName }, error: '' }) }
  closePackageNameModal(): void { this.patch({ packageNameModal: null, error: '' }) }
  requestDeletePackage(projectId: string, packageId: string, name: string): void { this.workspace?.switchTo('ssis'); this.patch({ deleteConfirmModal: { kind: 'package', projectId, packageId, name }, error: '' }) }
  requestDeleteConnection(input: SsisDeleteConnectionManagerInput, name: string): void { this.workspace?.switchTo('ssis'); this.patch({ deleteConfirmModal: { kind: 'connection', input, name }, error: '' }) }
  requestDeleteBlueprint(input: SsisBlueprintDeleteInput): void { this.workspace?.switchTo('ssis'); this.patch({ deleteConfirmModal: { kind: 'blueprint', input, name: input.name }, error: '' }) }
  closeDeleteConfirmModal(): void { this.patch({ deleteConfirmModal: null }) }
  async confirmDeleteModal(): Promise<void> {
    const modal = this.getSnapshot().deleteConfirmModal
    if (!modal) return
    this.patch({ deleteConfirmModal: null })
    if (modal.kind === 'package') await this.deletePackage(modal.projectId, modal.packageId, modal.name)
    else if (modal.kind === 'connection') await this.deleteConnection(modal.input)
    else await this.runBusy(async () => { await this.deleteBlueprint(modal.input) })
  }
  requestToggleFolder(key: string): void { const prev = this.getSnapshot().folderToggleRequest; this.patch({ folderToggleRequest: { seq: (prev?.seq ?? 0) + 1, key } }) }
  requestOpenPackageVariables(projectId: string | undefined, packageId: string, packageName: string, variable?: string): void {
    const prev = this.getSnapshot().openVariablesRequest
    this.workspace?.switchTo('ssis')
    this.patch({ openVariablesRequest: { seq: (prev?.seq ?? 0) + 1, ...(projectId ? { projectId } : {}), packageId, packageName, ...(variable ? { variable } : {}) } })
  }
  async cancelRequest(requestId: string): Promise<void> {
    this.projectSaves.cancel(requestId)
    if (this.api.ssisStudio) await this.api.ssisStudio.cancel([requestId]).catch(() => {})
  }

  // Delegations: Dirty & Panels
  registerDirtyDocument(doc: SsisDirtyDocument, onSave: () => Promise<boolean>, options?: RegisterDirtyDocumentOptions): Disposable { return this.dirtyPanelsCtrl.registerDirtyDocument(doc, onSave, options) }
  markDocumentClean(id: string): void { this.dirtyPanelsCtrl.markDocumentClean(id) }
  confirmDirtyDocument(docId: string): Promise<boolean> { return this.dirtyPanelsCtrl.confirmDirtyDocument(docId) }
  confirmPackageEditorsDirty(packageId: string, kinds?: readonly SsisEditorKind[]): Promise<boolean> { return this.dirtyPanelsCtrl.confirmPackageEditorsDirty(packageId, kinds) }
  confirmPackageDirty(packageId: string): Promise<boolean> { return this.dirtyPanelsCtrl.confirmPackageDirty(packageId) }
  setActivePanel(panelId: string | null): void { this.dirtyPanelsCtrl.setActivePanel(panelId) }
  registerPanelCloseHandler(handler: (panelId: string) => Promise<boolean> | boolean): Disposable { return this.dirtyPanelsCtrl.registerPanelCloseHandler(handler) }
  registerPackageTabProvider(provider: (packageId: string) => boolean): Disposable { return this.dirtyPanelsCtrl.registerPackageTabProvider(provider) }
  registerVariablesPackageProvider(provider: () => string | undefined): Disposable { return this.dirtyPanelsCtrl.registerVariablesPackageProvider(provider) }
  registerActivePropertiesTargetProvider(provider: () => { readonly dirtyDocId?: string; readonly livePackageId?: string } | null): Disposable { return this.dirtyPanelsCtrl.registerActivePropertiesTargetProvider(provider) }
  /** Fires when an open package is to be read from disk again, before its designer reloads. */
  onDidReloadPackage(listener: (packageId: string) => void): Disposable {
    this.packageReloadListeners.add(listener)
    return { dispose: () => { this.packageReloadListeners.delete(listener) } }
  }
  checkExternalChanges(...args: Parameters<SsisConnectionsAndPackagesController['checkExternalChanges']>) { return this.connPkgCtrl.checkExternalChanges(...args) }
  onDidDiscardDirtyDocument(listener: (docId: string) => void): Disposable { return this.dirtyPanelsCtrl.onDidDiscardDirtyDocument(listener) }
  canSaveActive(): boolean { return this.dirtyPanelsCtrl.canSaveActive() }
  saveActive(): Promise<boolean> { return this.dirtyPanelsCtrl.saveActive() }
  hasDirtyDocuments(): boolean { return this.dirtyPanelsCtrl.hasDirtyDocuments() }
  saveAllDirty(): Promise<boolean> { return this.dirtyPanelsCtrl.saveAllDirty() }
  canCloseActive(): boolean { return this.dirtyPanelsCtrl.canCloseActive() }
  closeActiveTab(): Promise<boolean> { return this.dirtyPanelsCtrl.closeActiveTab() }
  openPackage(pkg: SsisOpenPackageRef, opened?: () => void): void { this.dirtyPanelsCtrl.openPackage(pkg, opened) }
  syncActivePackageFromDock(packageId: string | null): void { this.dirtyPanelsCtrl.syncActivePackageFromDock(packageId) }
  closePackage(packageId: string): void { this.dirtyPanelsCtrl.closePackage(packageId) }
  closePackageGuarded(packageId: string): Promise<boolean> { return this.dirtyPanelsCtrl.closePackageGuarded(packageId) }
  openScript(input: SsisScriptOpenInput, options?: { readonly forceReopen?: boolean }): Promise<SsisScriptEditorSession | undefined> { return this.dirtyPanelsCtrl.openScript(input, options) }
  setActiveScriptSession(session: SsisScriptEditorSession | null, diagnostics: readonly ScriptLangDiagnosticItem[] = [], buildOutcome: SsisScriptTierABuildOutcome | null = null): void { this.dirtyPanelsCtrl.setActiveScriptSession(session, diagnostics, buildOutcome) }
  closeScript(): Promise<boolean> { return this.dirtyPanelsCtrl.closeScript() }

  // Delegations: Workspace Lifecycle
  openUnlockModal(projectId: string): void { this.lifecycleCtrl.openUnlockModal(projectId) }
  closeUnlockModal(): void { this.lifecycleCtrl.closeUnlockModal() }
  openVaultModal(): void { this.lifecycleCtrl.openVaultModal() }
  closeVaultModal(): void { this.lifecycleCtrl.closeVaultModal() }
  openNewProjectModal(mode?: 'newSolution' | 'addToSolution', solutionId?: string): void { this.lifecycleCtrl.openNewProjectModal(mode, solutionId) }
  closeNewProjectModal(): void { this.lifecycleCtrl.closeNewProjectModal() }
  openSolutionAppearanceModal(target: SsisSolutionAppearanceTarget): void { this.lifecycleCtrl.openSolutionAppearanceModal(target) }
  closeSolutionAppearanceModal(): void { this.lifecycleCtrl.closeSolutionAppearanceModal() }
  setActiveSolution(solutionId: string): void { this.lifecycleCtrl.setActiveSolution(solutionId) }
  updateSolutionMeta(input: SsisUpdateSolutionMetaInput): Promise<SsisUpdateSolutionMetaResult | undefined> { return this.lifecycleCtrl.updateSolutionMeta(input) }
  openSolution(mode?: SsisWorkspaceOpenMode): Promise<SsisWorkspaceSnapshot | undefined> { return this.lifecycleCtrl.openSolution(mode) }
  openStandalone(mode?: SsisWorkspaceOpenMode): Promise<SsisWorkspaceSnapshot | undefined> { return this.lifecycleCtrl.openStandalone(mode) }
  openRecent(id: string, mode?: SsisWorkspaceOpenMode): Promise<SsisWorkspaceSnapshot | undefined> { return this.lifecycleCtrl.openRecent(id, mode) }
  openLaunchFiles(files: readonly OpenSsisLaunchFile[]): Promise<void> { return this.lifecycleCtrl.openLaunchFiles(files) }
  restoreSessionWorkspace(token: string, displayName?: string): Promise<SsisWorkspaceSnapshot | null> { return this.lifecycleCtrl.restoreSessionWorkspace(token, displayName) }
  restoreSessionToken(token: string, options?: { readonly beforeApply?: (snapshot: SsisWorkspaceSnapshot) => void }) { return this.lifecycleCtrl.restoreSessionToken(token, options) }
  setRestoringWorkspaceName(name: string | null): void { this.lifecycleCtrl.setRestoringWorkspaceName(name) }
  refreshSideLists(): Promise<void> { return this.lifecycleCtrl.refreshSideLists() }
  getRestoreSeq(): number { return this.lifecycleCtrl.getRestoreSeq() }
  bumpRestoreSeq(): void { this.lifecycleCtrl.bumpRestoreSeq() }
  pinRecent(id: string, pinned: boolean): Promise<void> { return this.lifecycleCtrl.pinRecent(id, pinned) }
  removeRecent(id: string): Promise<void> { return this.lifecycleCtrl.removeRecent(id) }
  closeSolution(options?: SsisCloseSolutionInput): Promise<void> { return this.lifecycleCtrl.closeSolution(options) }
  loadProject(projectId: string): Promise<void> { return this.lifecycleCtrl.loadProject(projectId) }
  unloadProject(projectId: string): Promise<void> { return this.lifecycleCtrl.unloadProject(projectId) }
  unlockProject(input: SsisUnlockProjectInput): Promise<SsisUnlockProjectResult> { return this.lifecycleCtrl.unlockProject(input) }
  setStartupProject(projectId: string): Promise<void> { return this.lifecycleCtrl.setStartupProject(projectId) }
  trustWorkspace(target?: string | { readonly projectId?: string; readonly solutionId?: string }): Promise<void> { return this.lifecycleCtrl.trustWorkspace(target) }
  revokeTrust(target?: string | { readonly projectId?: string; readonly solutionId?: string }): Promise<void> { return this.lifecycleCtrl.revokeTrust(target) }
  pickProjectFolder(): Promise<SsisPickedFolder | null> { return this.lifecycleCtrl.pickProjectFolder() }
  createProject(input: SsisCreateProjectInput): Promise<SsisWorkspaceSnapshot> { return this.lifecycleCtrl.createProject(input) }
  refreshVault(): Promise<void> { return this.lifecycleCtrl.refreshVault() }
  forgetProjectPassword(entryId: string): Promise<void> { return this.lifecycleCtrl.forgetProjectPassword(entryId) }
  clearVault(): Promise<void> { return this.lifecycleCtrl.clearVault() }

  // Delegations: Connections & Packages
  refreshProject(projectId: string) { return this.connPkgCtrl.refreshProject(projectId) }
  createPackage(input: SsisCreatePackageInput) { return this.connPkgCtrl.createPackage(input) }
  addExistingPackage(projectId: string) { return this.connPkgCtrl.addExistingPackage(projectId) }
  canChangePackageIdentity(packageId: string) { return this.executionCtrl.packageRuns.canChangePackageIdentity(packageId) }
  renamePackage(input: SsisRenamePackageInput) {
    return this.executionCtrl.packageRuns.changePackageIdentity(input.packageId, undefined, () => this.connPkgCtrl.renamePackage(input))
  }
  duplicatePackage(input: SsisDuplicatePackageInput) { return this.connPkgCtrl.duplicatePackage(input) }
  deletePackage(projectId: string, packageId: string, packageName: string) {
    return this.executionCtrl.packageRuns.changePackageIdentity(packageId, false, () =>
      this.packageLinks.after(packageId, () => this.connPkgCtrl.deletePackage(projectId, packageId, packageName)))
  }
  setEntryPointPackage(projectId: string, packageId: string, packageName?: string) { return this.connPkgCtrl.setEntryPointPackage(projectId, packageId, packageName) }
  resolveConnectionView(projectId: string, connectionSummaryId: string) { return this.connPkgCtrl.resolveConnectionView(projectId, connectionSummaryId) }
  openConnectionsTab() { this.connPkgCtrl.openConnectionsTab() }
  openConnectionEditor(state: SsisConnectionEditorState) { this.connPkgCtrl.openConnectionEditor(state) }
  closeConnectionEditor() { this.connPkgCtrl.closeConnectionEditor() }
  refreshConnections(projectId?: string) { return this.connPkgCtrl.refreshConnections(projectId) }
  discardDraftConnectionSecret(projectId: string, ownerId: string) { return this.connPkgCtrl.discardDraftConnectionSecret(projectId, ownerId) }
  saveConnection(input: SsisSaveConnectionManagerInput, pendingPassword?: string) {
    const save = () => this.connPkgCtrl.saveConnection(input, pendingPassword)
    return input.scope === 'package' ? this.packageLinks.after(input.packageId, save) : save()
  }
  deleteConnection(input: SsisDeleteConnectionManagerInput) { return this.packageLinks.after(input.packageId, () => this.connPkgCtrl.deleteConnection(input)) }
  moveConnectionScope(input: SsisMoveConnectionScopeInput) { return this.packageLinks.after(undefined, () => this.connPkgCtrl.moveConnectionScope(input)) }
  testConnection(input: SsisTestConnectionInput, pendingPassword?: string) { return this.connPkgCtrl.testConnection(input, pendingPassword) }
  testAllConnections(projectId?: string, subset?: readonly SsisConnectionManagerView[]) { return this.connPkgCtrl.testAllConnections(projectId, subset) }
  editConnectionExpression(conn: SsisConnectionManagerView, propertyName: string, currentExpression: string) { return this.connPkgCtrl.editConnectionExpression(conn, propertyName, currentExpression) }
  openInSqlWorkbench(input: SsisOpenInSqlWorkbenchInput) { return this.connPkgCtrl.openInSqlWorkbench(input) }
  loadPackageGraph(packageId: string) { return this.connPkgCtrl.loadPackageGraph(packageId) }
  savePackageGraph(input: SsisSavePackageGraphInput) { return this.connPkgCtrl.savePackageGraph(input) }
  savePackageLayout(input: SsisSavePackageLayoutInput) { return this.connPkgCtrl.savePackageLayout(input) }
  packageChangedOutside(packageId: string, held: string | undefined) { return this.connPkgCtrl.packageChangedOutside(packageId, held) }
  loadDataFlow(input: SsisLoadDataFlowInput) { return this.connPkgCtrl.loadDataFlow(input) }
  saveDataFlow(input: SsisSaveDataFlowInput) { return this.connPkgCtrl.saveDataFlow(input) }
  refreshMetadata(input: SsisRefreshMetadataInput) { return this.connPkgCtrl.refreshMetadata(input) }
  planSchemaPropagation(input: SsisPlanSchemaPropagationInput) { return this.connPkgCtrl.planSchemaPropagation(input) }
  applySchemaPropagation(input: SsisApplySchemaPropagationInput) { return this.connPkgCtrl.applySchemaPropagation(input) }
  setSecret(input: SsisSetSecretInput) { return this.connPkgCtrl.setSecret(input) }
  getProjectParams(projectId: string) { return this.connPkgCtrl.getProjectParams(projectId) }
  saveProjectParams(input: SsisSaveProjectParamsInput) { return this.connPkgCtrl.saveProjectParams(input) }
  getPackageVariables(projectId: string | undefined, packageId: string) { return this.packageLinks.after(packageId, () => this.connPkgCtrl.getPackageVariables(projectId, packageId)) }
  savePackageVariables(input: SsisSavePackageVariablesInput) { return this.packageLinks.after(input.packageId, () => this.connPkgCtrl.savePackageVariables(input)) }
  getExpressionScope(request: SsisExpressionEditorRequest, items?: readonly SsisScopeItem[]) { return getExpressionScope(this.api.ssisStudio, request, items) }
  evaluateExpression(input: SsisEvaluateExpressionInput) { return this.connPkgCtrl.evaluateExpression(input) }
  getProjectProperties(projectId: string) { return this.connPkgCtrl.getProjectProperties(projectId) }
  saveProjectProperties(input: SsisSaveProjectPropertiesInput) { return this.connPkgCtrl.saveProjectProperties(input) }
  getPackageProperties(packageId: string) { return this.connPkgCtrl.getPackageProperties(packageId) }
  savePackageProperties(input: SsisSavePackagePropertiesInput) { return this.packageLinks.after(input.packageId, () => this.connPkgCtrl.savePackageProperties(input)) }

  // Delegations: Execution, Data Viewers, Perf & Portability
  useLongRuns(longRuns: Pick<LongRunService, 'begin'>): Disposable { return this.executionCtrl.useLongRuns(longRuns) }
  restartFailedHost() { return this.executionCtrl.restartFailedHost() }
  startLocalExecution(input: SsisStartExecutionInput, packageName: string, requestedAtMs?: number) { return this.executionCtrl.startLocalExecution(input, packageName, requestedAtMs) }
  resumeLocalExecution(runId: string) { return this.executionCtrl.resumeLocalExecution(runId) }
  stopPackageRun(packageId: string, runId: string) { return this.executionCtrl.packageRuns.stopPackageRun(packageId, runId) }
  stopLocalExecution(runId: string) { return this.executionCtrl.packageRuns.stopLocalExecution(runId) }
  toggleAttachedDataViewer(packageId: string, spec: SsisDataViewerAttachSpec) { return this.executionCtrl.toggleAttachedDataViewer(packageId, spec) }
  detachAttachedDataViewer(packageId: string, pathId: string) { return this.executionCtrl.detachAttachedDataViewer(packageId, pathId) }
  controlDataViewer(input: SsisDataViewerControlInput) { return this.executionCtrl.controlDataViewer(input) }
  detachActiveDataViewers(packageId: string) { this.executionCtrl.detachActiveDataViewers(packageId) }
  scrubDataViewers(packageId: string, viewerId?: string) { this.executionCtrl.scrubDataViewers(packageId, viewerId) }
  dataViewersClosed(packageId: string) { return this.executionCtrl.dataViewersClosed(packageId) }
  exportDataViewer(input: SsisDataViewerExportInput) { return this.executionCtrl.exportDataViewer(input) }
  clearExecutionOutput(packageId: string) { this.diagDiffCtrl.clearExecutionOutput(packageId) }
  listPerfRuns(input: SsisPerfListRunsInput) { return this.executionCtrl.listPerfRuns(input) }
  loadPerfRun(input: SsisPerfLoadRunInput, meta?: { readonly serverLabel?: string }) { return this.executionCtrl.loadPerfRun(input, meta) }
  setHeatMapEnabled(packageId: string, enabled: boolean) { this.executionCtrl.setHeatMapEnabled(packageId, enabled) }
  setPerfSnapshot(packageId: string, snapshot: SsisPerfSnapshot | null, enableHeatMap?: boolean) { this.executionCtrl.setPerfSnapshot(packageId, snapshot, enableHeatMap) }
  refreshExecutionTargets(forceRefresh = false) { return this.executionCtrl.refreshExecutionTargets(forceRefresh) }
  selectExecutionTarget(targetId: string, packageId?: string) {
    const solutionId = packageId ? this.solutionForPackage(packageId)?.solutionId : this.getSnapshot().activeSolutionId
    return this.executionCtrl.selectExecutionTarget({ targetId, ...(solutionId ? { solutionId } : {}) })
  }
  analyzePortability(packageId: string, targetId?: string) { return this.executionCtrl.analyzePortability(packageId, targetId) }
  previewTierBMigration(input: SsisTierBMigrationPreviewInput) { return this.executionCtrl.previewTierBMigration(input) }
  applyTierBMigration(input: SsisTierBMigrationApplyInput) { return this.packageLinks.after(undefined, () => this.executionCtrl.applyTierBMigration(input)) }
  activeExecutionEntries(scope?: ExecutionScopeFilter) { return this.executionCtrl.activeExecutionEntries(scope) }

  // Delegations: Search, Libraries, Deploy & Import
  openDeployModal(projectId?: string, solutionId?: string) { this.searchLibCtrl.openDeployModal(projectId, solutionId) }
  closeDeployModal() { this.projectSaves.clearBuilds(); this.searchLibCtrl.closeDeployModal() }
  openImportModal() { this.searchLibCtrl.openImportModal() }
  closeImportModal() { this.searchLibCtrl.closeImportModal() }
  buildIspac(input: SsisBuildIspacInput) { return this.projectSaves.build(input, () => this.searchLibCtrl.buildIspac(input)) }
  listCatalog(input: SsisListCatalogInput) { return this.searchLibCtrl.listCatalog(input) }
  diffDeploy(input: SsisDiffDeployInput) { return this.projectSaves.project(input, 'compare', saved => this.searchLibCtrl.diffDeploy(saved)) }
  deployProject(input: SsisDeployProjectInput) { return this.projectSaves.project(input, 'deploy', saved => this.searchLibCtrl.deployProject(saved)) }
  pickIspacFile() { return this.searchLibCtrl.pickIspacFile() }
  importProject(input: SsisImportProjectInput) { return this.searchLibCtrl.importProject(input) }
  openSearchDock(initial?: { readonly mode?: 'search' | 'references'; readonly query?: string; readonly symbolKind?: SsisSymbolKind; readonly categories?: readonly SsisSearchCategory[]; readonly solutionId?: string | null; readonly projectId?: string | null; readonly autoRun?: boolean }) { this.searchLibCtrl.openSearchDock(initial) }
  /** A layout can restore Search behind another tab. Only an explicit open requests activation and focus. */
  restoreSearchDock(): void {
    if (!this.getSnapshot().searchDockOpen) this.patch({ searchDockOpen: true, searchFocusToken: 0 })
  }
  closeSearchDock() { this.searchLibCtrl.closeSearchDock() }
  setSearchOptions(patch: { readonly mode?: 'search' | 'references'; readonly query?: string; readonly categories?: readonly SsisSearchCategory[]; readonly solutionId?: string | null; readonly projectId?: string | null; readonly caseSensitive?: boolean; readonly wholeWord?: boolean; readonly useRegex?: boolean; readonly symbolKind?: SsisSymbolKind }) { this.searchLibCtrl.setSearchOptions(patch) }
  loadSkippedProjects() { return this.searchLibCtrl.loadSkippedProjects(id => this.lifecycleCtrl.readProject(id)) }
  clearSearchResults() { this.searchLibCtrl.clearSearchResults() }
  searchSolution(input: SsisSolutionSearchInput) { return this.searchLibCtrl.searchSolution(input) }
  findAllReferences(input: SsisFindReferencesInput) { return this.searchLibCtrl.findAllReferences(input) }
  runSolutionSearch(options?: { readonly forceRefresh?: boolean; readonly query?: string }) { return this.searchLibCtrl.runSolutionSearch(options) }
  runFindAllReferences(symbolName: string, symbolKind: SsisSymbolKind = 'auto') { return this.searchLibCtrl.runFindAllReferences(symbolName, symbolKind) }
  navigateToSearchTarget(target: SsisSearchJumpTarget, match?: SsisSolutionSearchMatch, options?: { readonly openTimeline?: boolean }) { this.searchLibCtrl.navigateToSearchTarget(target, match, options) }
  openScriptTargetSettings(opts: { readonly projectId?: string; readonly packageId: string; readonly targetId: string; readonly kind: 'scriptTask' | 'scriptComponent'; readonly dataFlowTaskId?: string }) { this.searchLibCtrl.openScriptTargetSettings(opts) }
  refreshSharedScripts(solutionId?: string) { return this.searchLibCtrl.refreshSharedScripts(solutionId) }
  scanScriptContract(input: SsisScriptScanContractInput) { return this.searchLibCtrl.scanScriptContract(input) }
  updateScriptBindings(input: SsisScriptUpdateBindingsInput) { return this.packageLinks.after(input.packageId, () => this.searchLibCtrl.updateScriptBindings(input)) }
  detachSharedScript(input: SsisScriptDetachInput) { return this.packageLinks.after(input.packageId, () => this.searchLibCtrl.detachSharedScript(input)) }
  inspectScriptTarget(input: SsisScriptInspectTargetInput) { return this.dirtyPanelsCtrl.inspectScriptTarget(input) }
  ensureScriptExternalized(input: SsisScriptEnsureExternalizedInput) { return this.packageLinks.after(input.packageId, () => this.dirtyPanelsCtrl.ensureScriptExternalized(input)) }
  updateScriptConfig(input: SsisScriptUpdateConfigInput) { return this.packageLinks.after(undefined, () => this.dirtyPanelsCtrl.updateScriptConfig(input)) }
  syncScriptWrappers(input: SsisScriptSyncWrappersInput) { return this.packageLinks.after(undefined, () => this.dirtyPanelsCtrl.syncScriptWrappers(input)) }
  linkSharedScript(input: SsisScriptLinkSharedInput) { return this.dirtyPanelsCtrl.linkSharedScript(input) }
  promoteScriptToShared(input: SsisScriptPromoteToSharedInput) { return this.packageLinks.after(input.packageId, () => this.dirtyPanelsCtrl.promoteScriptToShared(input)) }
  updateScriptManifestReferences(input: SsisScriptUpdateManifestRefsInput) { return this.dirtyPanelsCtrl.updateScriptManifestReferences(input) }
  createScriptFile(input: SsisScriptCreateFileInput) { return this.dirtyPanelsCtrl.createScriptFile(input) }
  listSolutionCSharpLibraries(input: SsisScriptListCSharpLibrariesInput) { return this.dirtyPanelsCtrl.listSolutionCSharpLibraries(input) }
  verifyNuGetPackage(input: SsisScriptVerifyNuGetInput) { return this.dirtyPanelsCtrl.verifyNuGetPackage(input) }
  refreshBlueprints(solutionId?: string) { return this.searchLibCtrl.refreshBlueprints(solutionId) }
  getBlueprint(name: string, solutionId?: string) { return this.searchLibCtrl.getBlueprint(name, solutionId) }
  saveBlueprint(input: SsisBlueprintSaveInput) { return this.searchLibCtrl.saveBlueprint(input) }
  instantiateBlueprint(input: SsisBlueprintInstantiateInput) { return this.searchLibCtrl.instantiateBlueprint(input) }
  deleteBlueprint(input: SsisBlueprintDeleteInput) { return this.searchLibCtrl.deleteBlueprint(input) }
  insertSharedScript(input: SsisInsertSharedScriptInput) { return this.searchLibCtrl.insertSharedScript(input) }
  openBlueprintUpdateModal(filter?: SsisBlueprintCheckUpdatesInput) { this.searchLibCtrl.openBlueprintUpdateModal(filter) }
  closeBlueprintUpdateModal() { this.searchLibCtrl.closeBlueprintUpdateModal() }
  checkBlueprintUpdates(input?: SsisBlueprintCheckUpdatesInput) { return this.searchLibCtrl.checkBlueprintUpdates(input) }
  previewBlueprintReapply(input: SsisBlueprintPreviewReapplyInput) { return this.searchLibCtrl.previewBlueprintReapply(input) }
  hasDirtyPackageEdits(packageId: string) { return this.searchLibCtrl.hasDirtyPackageEdits(packageId) }
  reapplyBlueprint(input: SsisBlueprintReapplyInput) { return this.packageLinks.after(input.packageId, () => this.searchLibCtrl.reapplyBlueprint(input)) }

  // Delegations: Diagnostics, Diff, EnvMatrix & Extensions
  lintPackage(packageId: string) { return this.diagDiffCtrl.lintPackage(packageId) }
  validatePackage(packageId: string) { return this.diagDiffCtrl.validatePackage(packageId) }
  clearValidationDiagnostics(packageId: string) { this.diagDiffCtrl.clearValidationDiagnostics(packageId) }
  openSemanticDiff(target?: { readonly solutionId?: string; readonly projectId?: string; readonly packageId?: string; readonly relativePath?: string; readonly initialMode?: SsisDiffMode }) { this.diagDiffCtrl.openSemanticDiff(target) }
  closeSemanticDiff() { this.diagDiffCtrl.closeSemanticDiff() }
  getDiffContext(input?: SsisDiffContextInput) { return this.diagDiffCtrl.getDiffContext(input) }
  listBranchDiffFiles(input: SsisDiffListBranchFilesInput) { return this.diagDiffCtrl.listBranchDiffFiles(input) }
  loadPrDiff(input: SsisDiffLoadPrInput) { return this.diagDiffCtrl.loadPrDiff(input) }
  pickDiffLocalFile() { return this.diagDiffCtrl.pickDiffLocalFile() }
  computeSemanticDiff(input: SsisDiffCompareInput) { return this.projectSaves.git(input, () => this.diagDiffCtrl.computeSemanticDiff(input)) }
  loadEnvMatrix(input: SsisEnvMatrixLoadInput) { return this.diagDiffCtrl.loadEnvMatrix(input) }
  setEnvPreviewColumn(projectId: string, columnId: string) { this.diagDiffCtrl.setEnvPreviewColumn(projectId, columnId) }
  setProjectEnvPreview(projectId: string, preview: SsisProjectEnvPreview) { this.diagDiffCtrl.setProjectEnvPreview(projectId, preview) }
  generateEnvSyncScript(input: SsisEnvGenerateSyncScriptInput) { return this.diagDiffCtrl.generateEnvSyncScript(input) }
  applyEnvSync(input: SsisEnvApplySyncInput) { return this.diagDiffCtrl.applyEnvSync(input) }
  resolveExtensionsTargetKey(input?: Pick<SsisListExtensionsInput, 'projectId' | 'targetBand'>) { return this.diagDiffCtrl.resolveExtensionsTargetKey(input) }
  listExtensions(input?: SsisListExtensionsInput) { return this.diagDiffCtrl.listExtensions(input) }

  // Delegations: WinForms, Remote Hosts & Plugins
  /** Stays open for as long as the user likes, so a link does not wait for its end: what it saved is read again after the link. */
  async openWinFormsEditor(input: SsisOpenWinFormsInput) {
    while (this.packageLinks.runs(input.packageId)) await this.packageLinks.whenFree(input.packageId)
    return this.remotePluginsCtrl.openWinFormsEditor(input)
  }
  bringWinFormsToFront(sessionId?: string) { return this.remotePluginsCtrl.bringWinFormsToFront(sessionId) }
  forceCloseWinFormsHost(sessionId?: string) { return this.remotePluginsCtrl.forceCloseWinFormsHost(sessionId) }
  openRemoteHostsModal() { this.remotePluginsCtrl.openRemoteHostsModal() }
  closeRemoteHostsModal() { this.remotePluginsCtrl.closeRemoteHostsModal() }
  refreshRemoteHosts() { return this.remotePluginsCtrl.refreshRemoteHosts() }
  pairRemoteHost(input: SsisRemoteHostPairInput) { return this.remotePluginsCtrl.pairRemoteHost(input) }
  testRemoteHost(hostId: string) { return this.remotePluginsCtrl.testRemoteHost(hostId) }
  probeRemoteHost(hostId: string) { return this.remotePluginsCtrl.probeRemoteHost(hostId) }
  renewRemoteHostCert(hostId: string) { return this.remotePluginsCtrl.renewRemoteHostCert(hostId) }
  removeRemoteHost(hostId: string) { return this.remotePluginsCtrl.removeRemoteHost(hostId) }
  openPluginsModal(solutionId?: string) { this.remotePluginsCtrl.openPluginsModal(solutionId) }
  closePluginsModal() { this.remotePluginsCtrl.closePluginsModal() }
  refreshPlugins(options?: { readonly throwOnError?: boolean; readonly solutionId?: string }) { return this.remotePluginsCtrl.refreshPlugins(options) }
  installPlugin(input?: SsisPluginsInstallInput) { return this.remotePluginsCtrl.installPlugin(input) }
  pinPlugin(input: SsisPluginsPinInput) { return this.remotePluginsCtrl.pinPlugin(input) }
  removePlugin(input: SsisPluginsRemoveInput) { return this.remotePluginsCtrl.removePlugin(input) }
  probePluginTools(input?: SsisPluginsProbeToolsInput) { return this.remotePluginsCtrl.probePluginTools(input) }
  openRemoteExtensionEditor(input: SsisRemoteExtInspectInput) { return this.remotePluginsCtrl.openRemoteExtensionEditor(input) }
  applyRemoteExtensionUpdates(updates: readonly SsisRemoteExtApplyInput['updates'][number][]) { return this.packageLinks.after(this.getSnapshot().remoteExtensionEditor?.input.packageId, () => this.remotePluginsCtrl.applyRemoteExtensionUpdates(updates)) }
  closeRemoteExtensionEditor() { this.remotePluginsCtrl.closeRemoteExtensionEditor() }
  openRemoteWinFormsFromExtension(mode: SsisRemoteWinFormsMode) { return this.remotePluginsCtrl.openRemoteWinFormsFromExtension(mode) }
  switchRemoteWinFormsMode(mode: SsisRemoteWinFormsMode) { return this.remotePluginsCtrl.switchRemoteWinFormsMode(mode) }
  sendRemoteWinFormsInput(input: SsisRemoteWinFormsInputCommand) { return this.remotePluginsCtrl.sendRemoteWinFormsInput(input) }
  remoteWinFormsClipboard(input: SsisRemoteWinFormsClipboardInput) { return this.remotePluginsCtrl.remoteWinFormsClipboard(input) }
  resizeRemoteWinForms(input: SsisRemoteWinFormsResizeInput) { return this.remotePluginsCtrl.resizeRemoteWinForms(input) }
  cancelRemoteWinFormsSession() { return this.remotePluginsCtrl.cancelRemoteWinFormsSession() }
  closeRemoteWinFormsModal() { this.remotePluginsCtrl.closeRemoteWinFormsModal() }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycleCtrl.bumpRestoreSeq()
    this.lastRefreshSignature = null
    this.execBatcher.dispose()
    this.execReducer.clearAll()
    this.stagedLaunchIspac = null
    this.dirtyPanelsCtrl.clearPanelCloseHandler()
    this.packageLinks.dispose()
    this.deactivateListeners.clear()
    this.solutionClosedListeners.clear()
    this.executionCtrl.releaseAllLocalLongRuns()
    this.unsubscribers.splice(0).forEach(stop => stop())
    this.dirtyMap.clear()
    this.contextStore.dispose()
    this.clearListeners()
  }
}
