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
import { isPackageDirtyDoc, saveUnlessChanged } from './changed-files'
import { unwrap, type SsisConnectionEditorState, type SsisServiceHost } from './types'
import { activeWorkspacesFromSnapshot } from './workspace-collection'

/**
 * Handles package CRUD, package/dataflow graph persistence, connection manager operations,
 * and Project.params / package variables / expressions across all open solutions.
 */
export class SsisConnectionsAndPackagesController {
  private connectionsRefreshSeq = 0
  /** The outside version of a package the user last answered about, and whether a save may replace it. */
  private readonly answeredVersions = new Map<string, { readonly sha256: string; readonly overwrite: boolean }>()
  /** Packages already reported as deleted, so each focus does not repeat the notice. */
  private readonly missingPackages = new Set<string>()

  constructor(private readonly host: SsisServiceHost) {}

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
      const res = unwrap(await ssis.renamePackage!(input))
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
        notice: `Duplicated package as "${res.packageName}".`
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
    const matchFromList = (list: readonly SsisConnectionManagerView[]): SsisConnectionManagerView | undefined => {
      const direct = list.find(c => c.id === connectionSummaryId)
      if (direct) return direct
      const project = this.host.projectById(projectId)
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
    this.host.workspace?.switchTo('ssis')
    this.host.patch({ connectionEditor: state, error: '' })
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

    const seq = ++this.connectionsRefreshSeq
    this.host.patch({ connectionsLoading: true })
    try {
      const results = await Promise.all(targetIds.map(async id => ({ id, res: await ssis.listConnections!(id) })))
      if (this.host.isDisposed() || seq !== this.connectionsRefreshSeq) return
      const fetched: Record<string, readonly SsisConnectionManagerView[]> = {}
      for (const { id, res } of results) {
        if (res.ok) fetched[id] = res.value
      }
      this.host.patch({ connectionsByProject: { ...this.host.getSnapshot().connectionsByProject, ...fetched } })
    } finally {
      if (!this.host.isDisposed() && seq === this.connectionsRefreshSeq) this.host.patch({ connectionsLoading: false })
    }
  }

  async refreshConnectionsForWorkspaces(workspaces: readonly SsisWorkspaceSnapshot[]): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.listConnections || this.host.isDisposed()) return
    const ids = this.collectAllConnectionTargetIds(workspaces)
    if (ids.length === 0) return
    const seq = ++this.connectionsRefreshSeq
    const results = await Promise.all(ids.map(async id => ({ id, res: await ssis.listConnections!(id) })))
    if (this.host.isDisposed() || seq !== this.connectionsRefreshSeq) return
    const nextMap: Record<string, readonly SsisConnectionManagerView[]> = {}
    for (const { id, res } of results) {
      if (res.ok) nextMap[id] = res.value
    }
    this.host.patch({ connectionsByProject: nextMap })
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
    const { baseSha256, ...edit } = input
    const file = edit.scope === 'package' && edit.packageId
      ? { packageId: edit.packageId }
      : { projectId: edit.projectId, connectionManagerId: edit.originalId ?? '' }
    const saved = await saveUnlessChanged(this.host, file, baseSha256, base => ssis.saveConnection!({ ...edit, ...base }), {
      ...this.changeActions(edit.packageId),
      reload: () => {
        this.closeConnectionEditor()
        if (edit.packageId) this.reloadPackage(edit.packageId)
        else {
          if (edit.originalId) this.host.discardDirtyDocument(`ssis-props:conn:${edit.projectId}:${edit.originalId}`)
          void this.refreshConnections(edit.projectId)
        }
      }
    })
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
        propertyExpressions: nextExpressions
      })
    } catch (error) {
      if (!this.host.isDisposed()) {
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
    this.answeredVersions.delete(packageId)
    if (!this.host.isDisposed()) {
      this.host.indexPackageExecutablesMeta(packageId, loaded)
    }
    return loaded
  }

  async savePackageGraph(input: SsisSavePackageGraphInput): Promise<SsisSavePackageGraphResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const { baseSha256, ...graph } = input
    const saved = await saveUnlessChanged(this.host, { packageId: input.packageId }, baseSha256, base => ssis.savePackageGraph({ ...graph, ...base }), this.changeActions(input.packageId))
    if (!this.host.isDisposed()) {
      this.host.indexPackageExecutablesMeta(input.packageId, { executables: input.executables })
      this.host.markValidationStale(input.packageId)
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
    return unwrap(await ssis.loadDataFlow(input))
  }

  async saveDataFlow(input: SsisSaveDataFlowInput): Promise<SsisSaveDataFlowResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.saveDataFlow) throw new Error('SSIS Studio Data Flow IPC is unavailable.')
    const { baseSha256, ...edit } = input
    const saved = await saveUnlessChanged(this.host, { packageId: input.packageId }, baseSha256, base => ssis.saveDataFlow!({ ...edit, ...base }), this.changeActions(input.packageId))
    if (!this.host.isDisposed()) this.host.markValidationStale(input.packageId)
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
    return unwrap(await ssis.getPackageVariables({ ...(projectId ? { projectId } : {}), packageId }))
  }

  async savePackageVariables(input: SsisSavePackageVariablesInput): Promise<SsisPackageVariablesSnapshot> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const { baseSha256, ...edit } = input
    return saveUnlessChanged(this.host, { packageId: input.packageId }, baseSha256, base => ssis.savePackageVariables({ ...edit, ...base }), this.changeActions(input.packageId))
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
        || [...pkgIds].some(id => doc.id === `pkg:${id}` || doc.id === `ssis-vars:${id}` || doc.id === `ssis-props:package:${id}` || doc.id.startsWith(`df:${id}:`))
      )
      if (dirtyMemberDocs.length > 0) {
        const ok = await this.host.confirmDirtyDocs(dirtyMemberDocs, { commitDiscard: true })
        if (!ok || this.host.isDisposed()) throw new Error('Save or discard unsaved member packages before cascading ProtectionLevel.')
      }
    }
    const saved = unwrap(await ssis.saveProjectProperties(input))
    if (!this.host.isDisposed() && (saved.cascadedPackages > 0 || saved.cascadedConnections > 0)) {
      void this.refreshConnections(input.projectId)
      if (saved.cascadedPackages > 0) this.bumpPackageReloads(input.projectId)
    }
    return saved
  }

  async getPackageProperties(packageId: string): Promise<SsisPackagePropertiesSnapshot> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.getPackageProperties) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.getPackageProperties(packageId))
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
    const { baseSha256, ...edit } = input
    return saveUnlessChanged(this.host, { packageId: input.packageId }, baseSha256, base => ssis.savePackageProperties!({ ...edit, ...base }), this.changeActions(input.packageId))
  }

  private changeActions(packageId: string | undefined): Parameters<typeof saveUnlessChanged>[4] {
    return {
      reload: () => { if (packageId) this.reloadPackage(packageId) },
      accepted: () => {
        const answered = packageId ? this.answeredVersions.get(packageId) : undefined
        return answered?.overwrite ? answered.sha256 : undefined
      },
      overwritten: sha256 => { if (packageId) this.answeredVersions.set(packageId, { sha256, overwrite: true }) }
    }
  }

  /** Reads a package again in every open editor, losing their unsaved edits to it. */
  reloadPackage(packageId: string): void {
    this.answeredVersions.delete(packageId)
    for (const { doc } of [...this.host.dirtyMap.values()]) {
      if (isPackageDirtyDoc(doc.id, packageId)) this.host.discardDirtyDocument(doc.id)
    }
    this.host.emitPackageReload(packageId)
    const seqs = this.host.getSnapshot().packageReloadSeqByPackage
    this.host.patch({ packageReloadSeqByPackage: { ...seqs, [packageId]: (seqs[packageId] ?? 0) + 1 } })
    const owner = this.host.solutionForPackage(packageId)
    void this.refreshConnections(owner?.projects.find(project => project.packages.some(pkg => pkg.id === packageId))?.id ?? packageId)
  }

  /**
   * Visual Studio's check when the window gets focus: asks about each open package another program changed, or reloads
   * it silently when it has no unsaved edits and `autoReload` is on. A package kept as it is is asked about again only
   * when its file changes again, and its next save asks first.
   */
  async checkExternalChanges(
    open: readonly { readonly packageId: string; readonly name: string; readonly known: readonly string[] }[],
    options: { readonly autoReload: boolean; readonly deleted: (name: string) => void }
  ): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.checkPackageFiles || !ssis.confirmPackageReload || open.length === 0) return
    const checks = unwrap(await ssis.checkPackageFiles({
      packages: open.map(({ packageId, known }) => {
        const answered = this.answeredVersions.get(packageId)
        return { packageId, known: answered ? [answered.sha256] : known }
      })
    }))
    const names = new Map(open.map(item => [item.packageId, item.name]))
    for (const check of checks) {
      if (check.state !== 'missing') this.missingPackages.delete(check.packageId)
      else if (!this.missingPackages.has(check.packageId)) {
        this.missingPackages.add(check.packageId)
        options.deleted(names.get(check.packageId) ?? 'The package')
      }
    }
    const isDirty = (packageId: string) => [...this.host.dirtyMap.keys()].some(id => isPackageDirtyDoc(id, packageId))
    const silent = (packageId: string) => options.autoReload && !isDirty(packageId)
    const changed = checks.filter(check => check.state === 'changed')
    let all: 'yes' | 'no' | undefined
    for (const [index, { packageId, fileSha256 }] of changed.entries()) {
      if (this.host.isDisposed()) return
      let reload = silent(packageId) || all === 'yes'
      if (!reload && !all) {
        const more = changed.slice(index + 1).some(later => !silent(later.packageId))
        const ask = async (dirty: boolean) => {
          const answer = unwrap(await ssis.confirmPackageReload!({ packageId, dirty, more: more && !all }))
          if (answer === 'yesToAll') all = 'yes'
          if (answer === 'noToAll') all = 'no'
          return answer === 'yes' || answer === 'yesToAll'
        }
        const dirty = isDirty(packageId)
        reload = await ask(dirty)
        // An edit made in another window while the question was open was not part of it.
        if (reload && !dirty && isDirty(packageId)) reload = await ask(true)
      }
      if (reload) this.reloadPackage(packageId)
      else if (fileSha256) this.answeredVersions.set(packageId, { sha256: fileSha256, overwrite: false })
    }
  }

  /** Asks open designers of a project's packages to reload after a cascade rewrote their files. */
  private bumpPackageReloads(projectId: string): void {
    const snap = this.host.getSnapshot()
    const project = this.host.projectById(projectId)
    if (!project) return
    const ids = new Set(project.packages.map(p => p.id))
    const open = snap.openPackages.filter(p => ids.has(p.id))
    if (open.length === 0) return
    const next = { ...snap.packageReloadSeqByPackage }
    for (const pkg of open) next[pkg.id] = (next[pkg.id] ?? 0) + 1
    this.host.patch({ packageReloadSeqByPackage: next })
  }
}
