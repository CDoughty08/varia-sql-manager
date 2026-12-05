import type { ApiResult, SsisStudioApi, VariaApi } from '../../../shared/contracts'
import type {
  SsisCreateProjectInput,
  SsisPickedFolder,
  SsisProjectSummary,
  SsisRecentView,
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
  SsisDataFlowGraphDto,
  SsisLoadDataFlowInput,
  SsisRefreshMetadataInput,
  SsisRefreshMetadataResult,
  SsisSaveDataFlowInput,
  SsisSaveDataFlowResult
} from '../../../shared/ssis-studio/dataflow'
import { getExpressionEditorHook, openExpressionEditor } from '../../../shared/ssis-studio/expression-hook'
import type {
  ScriptLangDiagnosticItem,
  SsisScriptEditorSession,
  SsisScriptOpenInput,
  SsisScriptTierABuildOutcome
} from '../../../shared/ssis-studio/script-lang'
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

export interface SsisStudioSnapshot {
  readonly workspace: SsisWorkspaceSnapshot
  readonly recent: readonly SsisRecentView[]
  readonly vault: SsisVaultListResult
  readonly busy: boolean
  readonly error: string
  readonly notice: string
  readonly filter: string
  readonly selectedNodeKey: string | null
  readonly unlockModalProjectId: string | null
  readonly vaultModalOpen: boolean
  readonly newProjectModalOpen: boolean
  readonly newProjectMode: 'newSolution' | 'addToSolution'
  readonly dirtyDocuments: readonly SsisDirtyDocument[]
  readonly activeTab: 'overview' | 'connections'
  readonly connectionsByProject: Readonly<Record<string, readonly SsisConnectionManagerView[]>>
  readonly connectionsLoading: boolean
  readonly testResults: Readonly<Record<string, SsisTestConnectionResult>>
  readonly testingConnectionIds: readonly string[]
  readonly connectionEditor: SsisConnectionEditorState | null
  readonly openPackages: readonly SsisOpenPackageRef[]
  readonly activePackageId: string | null
  readonly activeScriptSession: SsisScriptEditorSession | null
  readonly activeScriptDiagnostics: readonly ScriptLangDiagnosticItem[]
  readonly activeScriptBuildOutcome: SsisScriptTierABuildOutcome | null
  readonly winFormsSession: SsisWinFormsActiveSession | null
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

type SsisStudioConfirmApi = Pick<VariaApi, 'confirmClose'> & { readonly ssisStudio?: SsisStudioApi; readonly platform?: string }

interface DirtyEntry {
  readonly doc: SsisDirtyDocument
  readonly onSave: () => Promise<boolean>
}

function unwrap<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(result.error)
  return result.value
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
  private connectionsRefreshSeq = 0
  private openingScriptKey: string | null = null
  private readonly unsubscribers: (() => void)[] = []
  private readonly dirtyMap = new Map<string, DirtyEntry>()
  private readonly contextStore: SsisContextStore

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
    private readonly workspace?: Pick<WorkspaceService, 'switchTo'>,
    private readonly events?: { emit(event: WorkbenchEvent): void }
  ) {
    const initialWorkspace = emptySsisWorkspace(api.platform)
    super({
      workspace: initialWorkspace,
      recent: [],
      vault: emptyVault,
      busy: false,
      error: '',
      notice: '',
      filter: '',
      selectedNodeKey: null,
      unlockModalProjectId: null,
      vaultModalOpen: false,
      newProjectModalOpen: false,
      newProjectMode: 'newSolution',
      dirtyDocuments: [],
      activeTab: 'overview',
      connectionsByProject: {},
      connectionsLoading: false,
      testResults: {},
      testingConnectionIds: [],
      connectionEditor: null,
      openPackages: [],
      activePackageId: null,
      activeScriptSession: null,
      activeScriptDiagnostics: [],
      activeScriptBuildOutcome: null,
      winFormsSession: null
    })
    this.contextStore = new SsisContextStore({ solutionOpen: false, trusted: false })
    this.context = this.contextStore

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
      void this.hydrate()
    }
  }

  private patch(update: Partial<SsisStudioSnapshot>): void {
    if (this.disposed) return
    this.publish({ ...this.getSnapshot(), ...update })
  }

  private applyWorkspace(workspace: SsisWorkspaceSnapshot): void {
    const current = this.getSnapshot()
    const unlockStillValid = current.unlockModalProjectId && workspace.projects.some(p => p.id === current.unlockModalProjectId && p.state === 'locked')
      ? current.unlockModalProjectId
      : null
    const workspaceCleared = workspace.kind === 'none'
    const validPackageIds = new Set<string>()
    if (workspace.standalonePackage) validPackageIds.add(workspace.standalonePackage.id)
    for (const p of workspace.projects) {
      if (p.state === 'loaded') {
        for (const pkg of p.packages) validPackageIds.add(pkg.id)
      }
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
    this.patch({
      workspace,
      unlockModalProjectId: unlockStillValid,
      openPackages,
      activePackageId,
      activeScriptSession: nextScriptSession,
      activeScriptDiagnostics: nextScriptDiagnostics,
      activeScriptBuildOutcome: nextScriptBuildOutcome,
      ...(workspaceCleared ? {
        activeTab: 'overview',
        connectionsByProject: {},
        testResults: {},
        testingConnectionIds: [],
        connectionEditor: null
      } : {})
    })
    const solutionOpen = workspace.kind !== 'none'
    const trusted = workspace.trusted
    const prevContext = this.contextStore.getSnapshot()
    if (prevContext.solutionOpen !== solutionOpen || prevContext.trusted !== trusted) {
      this.contextStore.set({ solutionOpen, trusted })
    }
    if (!workspaceCleared && this.api.ssisStudio?.listConnections) {
      void this.refreshConnectionsForWorkspace(workspace)
    }
  }

  private async hydrate(): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    try {
      const [ws, recent, vault, wf] = await Promise.all([
        ssis.getWorkspace(),
        ssis.listRecent(),
        ssis.listVault(),
        ssis.getWinFormsState ? ssis.getWinFormsState() : Promise.resolve({ ok: true as const, value: null })
      ])
      if (this.disposed) return
      if (ws.ok) this.applyWorkspace(ws.value)
      if (recent.ok) this.patch({ recent: recent.value })
      if (vault.ok) this.patch({ vault: vault.value })
      if (wf.ok) this.patch({ winFormsSession: wf.value })
    } catch {
      // Initial hydration is best-effort; user actions report errors directly.
    }
  }

  private async runBusy<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (this.disposed) return undefined
    this.patch({ busy: true, error: '' })
    try {
      return await action()
    } catch (error) {
      this.patch({ error: error instanceof Error ? error.message : 'The SSIS Studio operation failed.' })
      return undefined
    } finally {
      if (!this.disposed) this.patch({ busy: false })
    }
  }

  private async confirmDirtyDocs(docs: readonly SsisDirtyDocument[]): Promise<boolean> {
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
      }
    }
    return true
  }

  private async confirmDirty(projectId?: string): Promise<boolean> {
    const docs = this.getSnapshot().dirtyDocuments.filter(doc => !projectId || doc.projectId === projectId)
    return this.confirmDirtyDocs(docs)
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

  setFilter(filter: string): void { this.patch({ filter }) }
  selectNode(selectedNodeKey: string | null): void {
    const opensConnections = !!selectedNodeKey && (selectedNodeKey.includes(':connections') || selectedNodeKey.startsWith('conn:'))
    this.patch({ selectedNodeKey, ...(opensConnections ? { activeTab: 'connections' } : {}) })
  }
  clearError(): void { this.patch({ error: '' }) }
  clearNotice(): void { this.patch({ notice: '' }) }
  showNotice(notice: string): void { this.patch({ notice }) }
  setActiveTab(activeTab: 'overview' | 'connections'): void { this.patch({ activeTab }) }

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
      const fetched: Record<string, readonly SsisConnectionManagerView[]> = {}
      for (const id of targetIds) {
        const res = await ssis.listConnections(id)
        if (this.disposed || seq !== this.connectionsRefreshSeq) return
        if (res.ok) fetched[id] = res.value
      }
      if (seq !== this.connectionsRefreshSeq) return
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
    const nextMap: Record<string, readonly SsisConnectionManagerView[]> = {}
    for (const id of ids) {
      const res = await ssis.listConnections(id)
      if (this.disposed || seq !== this.connectionsRefreshSeq) return
      if (res.ok) nextMap[id] = res.value
    }
    if (seq !== this.connectionsRefreshSeq) return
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
    const exists = cur.openPackages.some(item => item.id === pkg.id)
    this.patch({
      openPackages: exists ? cur.openPackages : [...cur.openPackages, pkg],
      activePackageId: pkg.id
    })
  }

  closePackage(packageId: string): void {
    const cur = this.getSnapshot()
    const openPackages = cur.openPackages.filter(item => item.id !== packageId)
    const activePackageId = cur.activePackageId === packageId ? (openPackages[openPackages.length - 1]?.id ?? null) : cur.activePackageId
    this.patch({ openPackages, activePackageId })
  }

  async closePackageGuarded(packageId: string): Promise<boolean> {
    const ok = await this.confirmDirtyDocument(`pkg:${packageId}`)
    if (!ok || this.disposed) return false
    this.closePackage(packageId)
    return true
  }

  async loadPackageGraph(packageId: string): Promise<SsisPackageGraphDto> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.loadPackageGraph(packageId))
  }

  async savePackageGraph(input: SsisSavePackageGraphInput): Promise<SsisSavePackageGraphResult> {
    const ssis = this.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    return unwrap(await ssis.savePackageGraph(input))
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
    return unwrap(await ssis.saveDataFlow(input))
  }

  async refreshMetadata(input: SsisRefreshMetadataInput): Promise<SsisRefreshMetadataResult> {
    const ssis = this.api.ssisStudio
    if (!ssis?.refreshMetadata) throw new Error('SSIS Studio Metadata Refresh IPC is unavailable.')
    return unwrap(await ssis.refreshMetadata(input))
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
      if (this.getSnapshot().workspace.kind !== 'none' && !await this.confirmDirty()) return undefined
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
      if (this.getSnapshot().workspace.kind !== 'none' && !await this.confirmDirty()) return undefined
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
      if (this.getSnapshot().workspace.kind !== 'none' && !await this.confirmDirty()) return undefined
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
      if (!await this.confirmDirty()) return
      const next = unwrap(await ssis.closeSolution())
      this.dirtyMap.clear()
      this.syncDirtyList()
      this.applyWorkspace(next)
      this.patch({ filter: '', selectedNodeKey: null, activeScriptSession: null, activeScriptDiagnostics: [], activeScriptBuildOutcome: null })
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
      if (!await this.confirmDirty(projectId)) return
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
    const next = unwrap(await ssis.createProject(input))
    if (!this.disposed) {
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
      const next = unwrap(await ssis.forgetProjectPassword(entryId))
      this.applyWorkspace(next)
      await this.refreshVault()
    })
  }

  async clearVault(): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    await this.runBusy(async () => {
      const next = unwrap(await ssis.clearVault())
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

  async openScript(input: SsisScriptOpenInput): Promise<SsisScriptEditorSession | undefined> {
    const ssis = this.api.ssisStudio
    if (!ssis?.openScript) return undefined
    this.workspace?.switchTo('ssis')
    const current = this.getSnapshot().activeScriptSession
    if (current && current.projectId === input.projectId && current.sourcePath === input.sourcePath) {
      return current
    }
    const targetKey = `${input.projectId}\0${input.sourcePath}`
    if (this.openingScriptKey === targetKey) return undefined
    this.openingScriptKey = targetKey
    try {
      return await this.runBusy(async () => {
        const prev = this.getSnapshot().activeScriptSession
        if (prev) {
          if (prev.projectId === input.projectId && prev.sourcePath === input.sourcePath) return prev
          if (!await this.confirmDirtyScript(prev.sessionId)) return undefined
          if (ssis.closeScriptSession) {
            await ssis.closeScriptSession({ sessionId: prev.sessionId }).catch(() => {})
          }
        }
        const opened = unwrap(await ssis.openScript!(input))
        this.patch({ activeScriptSession: opened, activeScriptDiagnostics: [], activeScriptBuildOutcome: null })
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
    this.patch({ activeScriptSession: session, activeScriptDiagnostics: diagnostics, activeScriptBuildOutcome: buildOutcome })
  }

  async closeScript(): Promise<void> {
    const prev = this.getSnapshot().activeScriptSession
    if (!prev) return
    if (!await this.confirmDirtyScript(prev.sessionId)) return
    const ssis = this.api.ssisStudio
    this.patch({ activeScriptSession: null, activeScriptDiagnostics: [], activeScriptBuildOutcome: null })
    if (ssis?.closeScriptSession) {
      await ssis.closeScriptSession({ sessionId: prev.sessionId }).catch(() => {})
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
    this.unsubscribers.splice(0).forEach(stop => stop())
    this.dirtyMap.clear()
    this.contextStore.dispose()
    this.clearListeners()
  }
}
