import type {
  SsisCreatePackageInput,
  SsisDuplicatePackageInput,
  SsisRenamePackageInput,
  SsisSetSecretInput,
  SsisWorkspaceSnapshot
} from '../../../../shared/ssis-studio/contracts'
import type {
  SsisConnectionManagerView,
  SsisDeleteConnectionManagerInput,
  SsisMoveConnectionScopeInput,
  SsisOpenInSqlWorkbenchInput,
  SsisSaveConnectionManagerInput,
  SsisSqlWorkbenchBridgePlan,
  SsisTestConnectionInput,
  SsisTestConnectionResult
} from '../../../../shared/ssis-studio/connections'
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
} from '../../../../shared/ssis-studio/dataflow'
import { getExpressionEditorHook, openExpressionEditor } from '../../../../shared/ssis-studio/expression-hook'
import type {
  SsisEvaluateExpressionInput,
  SsisEvaluateExpressionResult,
  SsisPackageVariablesSnapshot,
  SsisProjectParamsSnapshot,
  SsisSavePackageVariablesInput,
  SsisSaveProjectParamsInput
} from '../../../../shared/ssis-studio/expressions'
import type {
  SsisPackageGraphDto,
  SsisSavePackageGraphInput,
  SsisSavePackageGraphResult,
  SsisSavePackageLayoutInput,
  SsisSavePackageLayoutResult
} from '../../../../shared/ssis-studio/graph'
import type {
  SsisPackagePropertiesSnapshot,
  SsisProjectPropertiesDto,
  SsisSavePackagePropertiesInput,
  SsisSavePackagePropertiesResult,
  SsisSaveProjectPropertiesInput,
  SsisSaveProjectPropertiesResult
} from '../../../../shared/ssis-studio/properties'
import { isPackageDirtyDoc, PackageChangeGuard, SsisSaveDeclinedError } from './changed-files'
import { isMissingFrom, isOutsideDataFlows, refreshAfterRename } from './shared-script-usages'
import { unwrap, type SsisConnectionEditorState, type SsisServiceHost } from './types'
import { activeWorkspacesFromSnapshot, connectionViewFor } from './workspace-collection'

/**
 * Handles package CRUD, package/dataflow graph persistence, connection manager operations,
 * and Project.params / package variables / expressions across all open solutions.
 */
export class SsisConnectionsAndPackagesController {
  private connectionsSeq = 0
  /** The newest listing of each project: an older one that ends later must not overwrite it. */
  private readonly newestConnectionsLoad = new Map<string, number>()
  private connectionLoads = 0
  private readonly changes: PackageChangeGuard

  constructor(private readonly host: SsisServiceHost) {
    this.changes = new PackageChangeGuard(host, projectId => { void this.refreshConnections(projectId) })
  }

  packageChangedOutside(packageId: string, held: string | undefined): Promise<boolean> { return this.changes.changedOutside(packageId, held) }
  checkExternalChanges(...args: Parameters<PackageChangeGuard['check']>): Promise<void> { return this.changes.check(...args) }

  /** Runs a native editor of a package, whose save main makes. */
  nativeEditor: PackageChangeGuard['native'] = (packageId, run) => this.changes.native(packageId, run)

  savingPackage: PackageChangeGuard['saving'] = (packageId, save) => this.changes.saving(packageId, save)

  async refreshProject(projectId: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.refreshProject) return
    await this.host.runBusy(async () => {
      const workspace = unwrap(await ssis.refreshProject!(projectId))
      this.host.applyWorkspace(workspace, { preserveRestoreSeq: true })
      await this.refreshConnections(projectId)
      this.host.patch({ notice: 'Refreshed project items.' })
    })
  }

  async createPackage(input: SsisCreatePackageInput): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.createPackage) return
    await this.host.runBusy(async () => {
      const res = unwrap(await ssis.createPackage!(input))
      this.host.applyWorkspace(res.workspace)
      this.host.patch({
        packageNameModal: null,
        deleteConfirmModal: null,
        selectedNodeKey: `pkg:${input.projectId}:${res.packageId}`,
        notice: `Created package "${res.packageName}".`
      })
      const ownerSol = this.host.solutionForProject(input.projectId)
      this.host.openPackage({
        id: res.packageId,
        name: res.packageName,
        projectId: input.projectId,
        ...(ownerSol?.solutionId ? { solutionId: ownerSol.solutionId } : {})
      })
    })
  }

  async addExistingPackage(projectId: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.addExistingPackageDialog) return
    await this.host.runBusy(async () => {
      const res = unwrap(await ssis.addExistingPackageDialog!(projectId))
      if (!res) return
      this.host.applyWorkspace(res.workspace)
      this.host.patch({
        selectedNodeKey: `pkg:${projectId}:${res.packageId}`,
        notice: `Added package "${res.packageName}".`
      })
      const ownerSol = this.host.solutionForProject(projectId)
      this.host.openPackage({
        id: res.packageId,
        name: res.packageName,
        projectId,
        ...(ownerSol?.solutionId ? { solutionId: ownerSol.solutionId } : {})
      })
    })
  }

  async renamePackage(input: SsisRenamePackageInput): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.renamePackage) return
    const wasOpen = this.host.getSnapshot().openPackages.some(p => p.id === input.packageId)
    await this.host.runBusy(async () => {
      // The file's new name makes it another package here: the tab and every editor of the old one close.
      if (!await this.host.confirmDirty(undefined, { commitDiscard: false, packageIds: new Set([input.packageId]) })) return
      const res = unwrap(await this.host.packageLinks.after(input.packageId, () => ssis.renamePackage!(input)))
      if (res.packageId !== input.packageId) {
        for (const { doc } of [...this.host.dirtyMap.values()]) if (isPackageDirtyDoc(doc, input.packageId)) this.host.discardDirtyDocument(doc.id)
      }
      this.host.applyWorkspace(res.workspace)
      this.host.patch({
        packageNameModal: null,
        deleteConfirmModal: null,
        selectedNodeKey: `pkg:${input.projectId}:${res.packageId}`,
        notice: `Renamed package to "${res.packageName}".`
      })
      if (wasOpen) {
        const ownerSol = this.host.solutionForProject(input.projectId)
        this.host.openPackage({
          id: res.packageId,
          name: res.packageName,
          projectId: input.projectId,
          ...(ownerSol?.solutionId ? { solutionId: ownerSol.solutionId } : {})
        })
      }
    })
  }

  async duplicatePackage(input: SsisDuplicatePackageInput): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.duplicatePackage) return
    await this.host.runBusy(async () => {
      const res = unwrap(await ssis.duplicatePackage!(input))
      this.host.applyWorkspace(res.workspace)
      this.host.patch({
        selectedNodeKey: `pkg:${input.projectId}:${res.packageId}`,
        notice: `Duplicated package as "${res.packageName}". Local scripts are independent. Solution Library links still share edits.`
      })
    })
  }

  async deletePackage(projectId: string, packageId: string, packageName: string): Promise<boolean> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.deletePackage) return false
    let deleted = false
    await this.host.runBusy(async () => {
      const res = unwrap(await ssis.deletePackage!({ projectId, packageId }))
      this.host.applyWorkspace(res.workspace)
      this.host.patch({ notice: `Deleted package "${packageName}".` })
      deleted = true
    })
    return deleted
  }

  async setEntryPointPackage(projectId: string, packageId: string, packageName?: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.setEntryPointPackage) return
    await this.host.runBusy(async () => {
      const workspace = unwrap(await ssis.setEntryPointPackage!({ projectId, packageId }))
      this.host.applyWorkspace(workspace, { preserveRestoreSeq: true })
      this.host.patch({ notice: packageName ? `Set "${packageName}" as project entry point.` : 'Updated project entry point.' })
    })
  }

  async resolveConnectionView(projectId: string, connectionSummaryId: string): Promise<SsisConnectionManagerView | undefined> {
    const matchFromList = (list: readonly SsisConnectionManagerView[]) => connectionViewFor(list, this.host.projectById(projectId), connectionSummaryId)
    const existing = this.host.getSnapshot().connectionsByProject[projectId]
    if (existing) {
      const found = matchFromList(existing)
      if (found) return found
    }
    await this.refreshConnections(projectId)
    return matchFromList(this.host.getSnapshot().connectionsByProject[projectId] ?? [])
  }

  openConnectionsTab(): void {
    this.host.workspace?.switchTo('ssis')
    this.host.patch({ activeTab: 'connections', connectionsTabSeq: this.host.getSnapshot().connectionsTabSeq + 1, error: '' })
    void this.refreshConnections()
  }

  openConnectionEditor(state: SsisConnectionEditorState): void {
    const { connectionEditor, activePackageId } = this.host.getSnapshot()
    // A second New from another window must not replace an open draft or change its target.
    if (state.mode === 'create' && connectionEditor?.mode === 'create' && connectionEditor.projectId === state.projectId) return
    // A designer tray knows its package. Other launchers use the active package at the time of New.
    const initialPackageId = state.initialPackageId ?? activePackageId
    this.host.workspace?.switchTo('ssis')
    this.host.patch({ connectionEditor: state.mode === 'create' && initialPackageId ? { ...state, initialPackageId } : state, error: '' })
  }

  closeConnectionEditor(): void {
    this.host.patch({ connectionEditor: null })
  }

  private collectAllConnectionTargetIds(workspaces: readonly SsisWorkspaceSnapshot[]): readonly string[] {
    const ids: string[] = []
    for (const ws of workspaces) {
      if (ws.kind === 'standalone') {
        const standId = ws.standalonePackage?.id ?? ws.solutionId
        if (standId) ids.push(standId)
      } else {
        for (const p of ws.projects) {
          if (p.state === 'loaded') ids.push(p.id)
        }
      }
    }
    return ids
  }

  async refreshConnections(projectId?: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.listConnections || this.host.isDisposed()) return
    const targetIds = projectId
      ? [projectId]
      : this.collectAllConnectionTargetIds(activeWorkspacesFromSnapshot(this.host.getSnapshot()))
    if (targetIds.length === 0) return

    await this.loadConnections(targetIds)
  }

  async refreshConnectionsForWorkspaces(workspaces: readonly SsisWorkspaceSnapshot[]): Promise<void> {
    if (!this.host.api.ssisStudio?.listConnections || this.host.isDisposed()) return
    await this.loadConnections(this.collectAllConnectionTargetIds(workspaces), id =>
      this.collectAllConnectionTargetIds(activeWorkspacesFromSnapshot(this.host.getSnapshot())).includes(id))
  }

  private async loadConnections(ids: readonly string[], stillOpen: (id: string) => boolean = () => true): Promise<void> {
    if (ids.length === 0) return
    const seq = ++this.connectionsSeq
    for (const id of ids) this.newestConnectionsLoad.set(id, seq)
    this.connectionLoads += 1
    this.host.patch({ connectionsLoading: true })
    try {
      const results = await Promise.all(ids.map(async id => ({ id, res: await this.host.api.ssisStudio!.listConnections!(id) })))
      if (this.host.isDisposed()) return
      const fetched: Record<string, readonly SsisConnectionManagerView[]> = {}
      for (const { id, res } of results) {
        if (!res.ok || this.newestConnectionsLoad.get(id) !== seq || !stillOpen(id)) continue
        fetched[id] = res.value
        for (const connection of res.value) this.changes.give(connection.packageId, connection.fileSha256)
      }
      this.host.patch({ connectionsByProject: { ...this.host.getSnapshot().connectionsByProject, ...fetched } })
    } finally {
      this.connectionLoads -= 1
      for (const id of ids) if (this.newestConnectionsLoad.get(id) === seq) this.newestConnectionsLoad.delete(id)
      if (!this.host.isDisposed()) this.host.patch({ connectionsLoading: this.connectionLoads > 0 })
    }
  }

  async discardDraftConnectionSecret(projectId: string, ownerId: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.setSecret || this.host.isDisposed()) return
    await ssis.setSecret({
      projectId,
      slotKind: 'connectionPassword',
      ownerId,
      secretName: 'Password',
      value: ''
    }).catch(() => {})
  }

  async saveConnection(input: SsisSaveConnectionManagerInput, pendingPassword?: string): Promise<SsisConnectionManagerView> {
    const ssis = this.host.api.ssisStudio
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
    const saved = await this.changes.saveConnection(input, next => ssis.saveConnection!(next), () => this.closeConnectionEditor())
    if (!this.host.isDisposed()) {
      await this.refreshConnections(input.projectId)
      this.host.patch({ notice: `Saved connection manager "${saved.name}".` })
    }
    return saved
  }

  async deleteConnection(input: SsisDeleteConnectionManagerInput): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.deleteConnection) return
    await this.host.runBusy(async () => {
      unwrap(await ssis.deleteConnection!(input))
      const nextTests = { ...this.host.getSnapshot().testResults }
      delete nextTests[input.connectionManagerId]
      this.host.patch({ testResults: nextTests })
      await this.refreshConnections(input.projectId)
    })
  }

  async moveConnectionScope(input: SsisMoveConnectionScopeInput): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.moveConnectionScope) return
    await this.host.runBusy(async () => {
      const moved = unwrap(await ssis.moveConnectionScope!(input))
      await this.refreshConnections(input.projectId)
      this.host.patch({
        notice: moved.scope === 'project'
          ? `Promoted "${moved.name}" to Project scope (.conmgr).`
          : `Demoted "${moved.name}" to Package scope (${moved.packageName ?? 'package'}).`
      })
    })
  }

  async testConnection(input: SsisTestConnectionInput, pendingPassword?: string): Promise<SsisTestConnectionResult> {
    const ssis = this.host.api.ssisStudio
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
      this.host.patch({ testingConnectionIds: [...new Set([...this.host.getSnapshot().testingConnectionIds, id])] })
    }
    try {
      const result = unwrap(await ssis.testConnection(input))
      if (!this.host.isDisposed() && id) {
        this.host.patch({ testResults: { ...this.host.getSnapshot().testResults, [id]: result } })
      }
      return result
    } finally {
      if (!this.host.isDisposed() && id) {
        this.host.patch({ testingConnectionIds: this.host.getSnapshot().testingConnectionIds.filter(item => item !== id) })
      }
    }
  }

  async testAllConnections(projectId?: string, subset?: readonly SsisConnectionManagerView[]): Promise<void> {
    const targetId = projectId ?? this.host.activeProjectId()
    const list = subset ?? (targetId ? (this.host.getSnapshot().connectionsByProject[targetId] ?? []) : [])
    for (const conn of list) {
      if (this.host.isDisposed()) return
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
    if (this.host.isDisposed() || !res.accepted) return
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
        propertyExpressions: nextExpressions,
        ...(conn.fileSha256 ? { baseSha256: conn.fileSha256 } : {})
      })
    } catch (error) {
      if (!this.host.isDisposed() && !(error instanceof SsisSaveDeclinedError)) {
        this.host.patch({ error: error instanceof Error ? error.message : 'Failed to save connection expression.' })
      }
    }
  }

  async openInSqlWorkbench(input: SsisOpenInSqlWorkbenchInput): Promise<SsisSqlWorkbenchBridgePlan | undefined> {
    const openBridge = this.host.api.ssisStudio?.openInSqlWorkbench
    if (!openBridge) return undefined
    return this.host.runBusy(async () => {
      const plan = unwrap(await openBridge(input))
      this.host.workspace?.switchTo('sql')
      this.host.events?.emit({ type: 'ssis.openInSqlWorkbench', plan })
      return plan
    })
  }

  async loadPackageGraph(packageId: string): Promise<SsisPackageGraphDto> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const loaded = unwrap(await ssis.loadPackageGraph(packageId))
    this.changes.give(packageId, loaded.fileSha256)
    if (!this.host.isDisposed()) {
      this.host.indexPackageExecutablesMeta(packageId, loaded)
    }
    return loaded
  }

  async savePackageGraph(input: SsisSavePackageGraphInput): Promise<SsisSavePackageGraphResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const saved = await this.changes.save(input, next => ssis.savePackageGraph(next))
    if (!this.host.isDisposed()) {
      this.host.indexPackageExecutablesMeta(input.packageId, { executables: input.executables })
      this.host.markValidationStale(input.packageId)
      refreshAfterRename(this.host, input.packageId, isOutsideDataFlows(input))
    }
    return saved
  }

  async savePackageLayout(input: SsisSavePackageLayoutInput): Promise<SsisSavePackageLayoutResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.savePackageLayout(input))
  }

  async loadDataFlow(input: SsisLoadDataFlowInput): Promise<SsisDataFlowGraphDto> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.loadDataFlow) throw new Error('SSIS Studio Data Flow IPC is unavailable.')
    const loaded = unwrap(await ssis.loadDataFlow(input))
    this.changes.give(input.packageId, loaded.fileSha256)
    return loaded
  }

  async saveDataFlow(input: SsisSaveDataFlowInput): Promise<SsisSaveDataFlowResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.saveDataFlow) throw new Error('SSIS Studio Data Flow IPC is unavailable.')
    const saved = await this.changes.save(input, next => ssis.saveDataFlow!(next))
    if (!this.host.isDisposed()) {
      this.host.markValidationStale(input.packageId)
      refreshAfterRename(this.host, input.packageId, isMissingFrom(saved.dataFlow))
    }
    return saved
  }

  async refreshMetadata(input: SsisRefreshMetadataInput): Promise<SsisRefreshMetadataResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.refreshMetadata) throw new Error('SSIS Studio Metadata Refresh IPC is unavailable.')
    return unwrap(await ssis.refreshMetadata(input))
  }

  async planSchemaPropagation(input: SsisPlanSchemaPropagationInput): Promise<SsisPlanSchemaPropagationResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.planSchemaPropagation) throw new Error('SSIS Studio Schema Propagation IPC is unavailable.')
    return unwrap(await ssis.planSchemaPropagation(input))
  }

  async applySchemaPropagation(input: SsisApplySchemaPropagationInput): Promise<SsisApplySchemaPropagationResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.applySchemaPropagation) throw new Error('SSIS Studio Schema Propagation IPC is unavailable.')
    return unwrap(await ssis.applySchemaPropagation(input))
  }

  async setSecret(input: SsisSetSecretInput): Promise<boolean> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.setSecret(input)).stored
  }

  async getProjectParams(projectId: string): Promise<SsisProjectParamsSnapshot> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.getProjectParams(projectId))
  }

  async saveProjectParams(input: SsisSaveProjectParamsInput): Promise<SsisProjectParamsSnapshot> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.saveProjectParams(input))
  }

  async getPackageVariables(projectId: string | undefined, packageId: string): Promise<SsisPackageVariablesSnapshot> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const loaded = unwrap(await ssis.getPackageVariables({ ...(projectId ? { projectId } : {}), packageId }))
    this.changes.give(packageId, loaded.fileSha256)
    return loaded
  }

  async savePackageVariables(input: SsisSavePackageVariablesInput): Promise<SsisPackageVariablesSnapshot> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return this.changes.save(input, next => ssis.savePackageVariables(next))
  }

  async evaluateExpression(input: SsisEvaluateExpressionInput): Promise<SsisEvaluateExpressionResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.evaluateExpression(input))
  }

  async getProjectProperties(projectId: string): Promise<SsisProjectPropertiesDto> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.getProjectProperties) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.getProjectProperties(projectId))
  }

  async saveProjectProperties(input: SsisSaveProjectPropertiesInput): Promise<SsisSaveProjectPropertiesResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.saveProjectProperties) throw new Error('SSIS Studio IPC is unavailable.')
    const willCascade = Boolean(input.cascadeProtectionLevel || input.protectionLevel !== undefined || (input.password && input.password.length > 0))
    if (willCascade) {
      const pkgIds = new Set(this.host.projectById(input.projectId)?.packages.map(p => p.id) ?? [])
      const dirtyMemberDocs = [...this.host.dirtyMap.values()].map(e => e.doc).filter(doc =>
        doc.id === `ssis-params:${input.projectId}`
        || doc.id.startsWith(`ssis-props:conn:${input.projectId}:`)
        || [...pkgIds].some(id => isPackageDirtyDoc(doc, id))
      )
      if (dirtyMemberDocs.length > 0) {
        const ok = await this.host.confirmDirtyDocs(dirtyMemberDocs, { commitDiscard: true })
        if (!ok || this.host.isDisposed()) throw new Error('Save or discard unsaved member packages before cascading ProtectionLevel.')
      }
    }
    const saved = unwrap(await this.host.packageLinks.after(undefined, () => ssis.saveProjectProperties!(input)))
    if (!this.host.isDisposed() && (saved.cascadedPackages > 0 || saved.cascadedConnections > 0)) {
      void this.refreshConnections(input.projectId)
      if (saved.cascadedPackages > 0) this.host.raisePackageReload(this.host.projectById(input.projectId)?.packages.map(pkg => pkg.id) ?? [])
    }
    return saved
  }

  async getPackageProperties(packageId: string): Promise<SsisPackagePropertiesSnapshot> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.getPackageProperties) throw new Error('SSIS Studio IPC is unavailable.')
    const loaded = unwrap(await ssis.getPackageProperties(packageId))
    this.changes.give(packageId, loaded.fileSha256)
    return loaded
  }

  /**
   * Writes a closed package's root properties straight to its `.dtsx`. A package open in a designer is never written
   * behind the designer's back: its properties are edited through the live model and saved with the package (Ctrl+S).
   */
  async savePackageProperties(input: SsisSavePackagePropertiesInput): Promise<SsisSavePackagePropertiesResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.savePackageProperties) throw new Error('SSIS Studio IPC is unavailable.')
    const snap = this.host.getSnapshot()
    const open = snap.openPackages.find(p => p.id === input.packageId)
    if (open || this.host.dirtyMap.has(`pkg:${input.packageId}`)) {
      throw new Error(`${open?.name ?? 'This package'} is open in a designer. Edit its properties there and save the package with Ctrl+S.`)
    }
    return this.changes.save(input, next => ssis.savePackageProperties!(next))
  }
}
