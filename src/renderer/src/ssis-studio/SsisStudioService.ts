import type { ApiResult, SsisStudioApi, VariaApi } from '../../../shared/contracts'
import type {
  SsisCreateProjectInput,
  SsisPickedFolder,
  SsisProjectSummary,
  SsisRecentView,
  SsisUnlockProjectInput,
  SsisUnlockProjectResult,
  SsisVaultListResult,
  SsisWorkspaceSnapshot
} from '../../../shared/ssis-studio/contracts'
import type {
  ScriptLangDiagnosticItem,
  SsisScriptEditorSession,
  SsisScriptOpenInput,
  SsisScriptTierABuildOutcome
} from '../../../shared/ssis-studio/script-lang'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { SsisDirtyCloseGuard, SsisDirtyDocument } from '../services/files'
import type { WorkspaceService } from '../services/workspace'

export interface SsisStudioContextState {
  readonly solutionOpen: boolean
  readonly trusted: boolean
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
  readonly activeScriptSession: SsisScriptEditorSession | null
  readonly activeScriptDiagnostics: readonly ScriptLangDiagnosticItem[]
  readonly activeScriptBuildOutcome: SsisScriptTierABuildOutcome | null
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

  constructor(private readonly api: SsisStudioConfirmApi, private readonly workspace?: Pick<WorkspaceService, 'switchTo'>) {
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
      activeScriptSession: null,
      activeScriptDiagnostics: [],
      activeScriptBuildOutcome: null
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
    let nextScriptSession = current.activeScriptSession
    let nextScriptDiagnostics = current.activeScriptDiagnostics
    let nextScriptBuildOutcome = current.activeScriptBuildOutcome
    if (nextScriptSession) {
      const scriptProject = workspace.projects.find(p => p.id === nextScriptSession!.projectId)
      const invalid = workspace.kind === 'none'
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
      activeScriptSession: nextScriptSession,
      activeScriptDiagnostics: nextScriptDiagnostics,
      activeScriptBuildOutcome: nextScriptBuildOutcome
    })
    const solutionOpen = workspace.kind !== 'none'
    const trusted = workspace.trusted
    const prevContext = this.contextStore.getSnapshot()
    if (prevContext.solutionOpen !== solutionOpen || prevContext.trusted !== trusted) {
      this.contextStore.set({ solutionOpen, trusted })
    }
  }

  private async hydrate(): Promise<void> {
    const ssis = this.api.ssisStudio
    if (!ssis) return
    try {
      const [ws, recent, vault] = await Promise.all([ssis.getWorkspace(), ssis.listRecent(), ssis.listVault()])
      if (this.disposed) return
      if (ws.ok) this.applyWorkspace(ws.value)
      if (recent.ok) this.patch({ recent: recent.value })
      if (vault.ok) this.patch({ vault: vault.value })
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

  private syncDirtyList(): void {
    this.patch({ dirtyDocuments: [...this.dirtyMap.values()].map(entry => entry.doc) })
  }

  setFilter(filter: string): void { this.patch({ filter }) }
  selectNode(selectedNodeKey: string | null): void { this.patch({ selectedNodeKey }) }
  clearError(): void { this.patch({ error: '' }) }
  clearNotice(): void { this.patch({ notice: '' }) }
  showNotice(notice: string): void { this.patch({ notice }) }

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

  async openScript(input: SsisScriptOpenInput): Promise<SsisScriptEditorSession | undefined> {
    const ssis = this.api.ssisStudio
    if (!ssis?.openScript) return undefined
    this.workspace?.switchTo('ssis')
    return this.runBusy(async () => {
      const prev = this.getSnapshot().activeScriptSession
      if (prev) {
        if (!await this.confirmDirtyScript(prev.sessionId)) return undefined
        if (ssis.closeScriptSession) {
          await ssis.closeScriptSession({ sessionId: prev.sessionId }).catch(() => {})
        }
      }
      const opened = unwrap(await ssis.openScript!(input))
      this.patch({ activeScriptSession: opened, activeScriptDiagnostics: [], activeScriptBuildOutcome: null })
      return opened
    })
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
